import {
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type Type,
} from '@nestjs/common';
import type { DiscoveryService, ModuleRef } from '@nestjs/core';
import type {
  YdbConsumeContext,
  YdbConsumedMessage,
  YdbConsumerFailure,
  YdbConsumerHandle,
  YdbConsumerStats,
  YdbExecutor,
  YdbInvalidMessage,
  YdbTopics,
  YdbTransactionalConsumeOptions,
  YdbTransactionManager,
} from '@ycforge/ydb-orm';
import { getTopicsToken, getTransactionManagerToken } from '../constants.js';
import {
  cannotStartListenerError,
  unknownConfigurationError,
} from './topics.validation.js';
import {
  resolveTopicPlans,
  registerLiveConsumerList,
  type ConsumerPlan,
  type ConsumerTopicPlan,
  type TopicPlan,
} from './topic-consumer.registry.js';
import { startFailure, invalidFailure } from './topics.metadata.js';
import { backoffDelay } from './consumer-restart.js';
import {
  ConsumerGroupHandle,
  type ConsumerGroupHandleSource,
  type YdbConsumerGroupHandle,
} from './consumer-group-handle.js';
import type { YdbTopicConsumerEvent } from './topic-consumer.options.js';

/** Managed lifecycle state of one logical consumer (and of each topic). */
export type YdbConsumerManagedState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'restarting'
  | 'failed'
  | 'stopping'
  | 'stopped';

type CoreStatsState = YdbConsumerStats['state'];

interface CarriedCounters {
  batches: number;
  messages: number;
  deduplicated: number;
  skipped: number;
  deadLettered: number;
  observerErrors: number;
  failures: number;
}

interface TopicRuntime {
  readonly topicPath: string;
  handle?: YdbConsumerHandle;
  /** Counters folded from finished handles (a restart keeps the totals). */
  readonly carried: CarriedCounters;
  lastSuccessAt?: Date;
  lastFailure?: YdbConsumerFailure;
  lastBatch?: readonly YdbConsumedMessage<unknown>[];
  state: YdbConsumerManagedState;
  restartTimer?: ReturnType<typeof setTimeout>;
  nextRetryAt?: Date;
  generation: number;
}

interface ConsumerRecord {
  readonly plan: ConsumerPlan;
  state: YdbConsumerManagedState;
  readonly topics: Map<string, TopicRuntime>;
  /** Consecutive failed starts/restarts of the logical consumer. */
  attempts: number;
  nextRetryAt?: Date;
  lastFailure?: YdbConsumerFailure;
  stableTimer?: ReturnType<typeof setTimeout>;
  shuttingDown: boolean;
  manuallyStopped: boolean;
  groupHandle?: ConsumerGroupHandle;
}

interface StopOptions {
  mode?: 'drain' | 'abort';
  timeoutMs?: number;
  /** Restrict a name lookup to one configuration. */
  connection?: string;
}

export interface YdbManagedConsumerStats extends YdbConsumerStats {
  readonly attempts: number;
  readonly nextRetryAt?: Date;
}

export interface YdbManagedTopicSnapshot {
  readonly topicPath: string;
  readonly state: YdbConsumerManagedState;
  readonly stats: Readonly<YdbConsumerStats>;
}

export interface YdbManagedConsumerSnapshot {
  readonly consumer: string;
  readonly connectionName: string;
  /** First topic path; unchanged for single-topic consumers. */
  readonly topicPath: string;
  readonly topicPaths: readonly string[];
  readonly state: YdbConsumerManagedState;
  readonly critical: boolean;
  readonly attempts: number;
  readonly nextRetryAt?: Date;
  readonly lastFailure?: YdbConsumerFailure;
  /** Aggregate cumulative counters; lastFailure is the most recent one. */
  readonly stats: Readonly<YdbManagedConsumerStats>;
  readonly topics: readonly YdbManagedTopicSnapshot[];
}

export interface YdbConsumerHealthDetail {
  readonly consumer: string;
  readonly connectionName: string;
  readonly state: YdbConsumerManagedState;
  readonly critical: boolean;
  readonly attempts: number;
  readonly nextRetryAt?: Date;
  readonly lastFailure?: YdbConsumerFailure;
}

export interface YdbConsumerHealthSummary {
  running: number;
  starting: number;
  restarting: number;
  failed: number;
  stopped: number;
  /** Critical consumers whose circuit breaker is open (state 'failed'). */
  criticalDown: number;
  readonly details: readonly YdbConsumerHealthDetail[];
}

/** Upper bound of the wait for a stopping handle before a restart. */
const START_WHILE_STOPPING_TIMEOUT_MS = 30_000;

function compositeName(connectionName: string, consumerName: string): string {
  return `${connectionName}\u0000${consumerName}`;
}

function emptyCounters(): CarriedCounters {
  return {
    batches: 0,
    messages: 0,
    deduplicated: 0,
    skipped: 0,
    deadLettered: 0,
    observerErrors: 0,
    failures: 0,
  };
}

/** Resolves true when the promise settles within the bound. */
function settlesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise.then(() => true), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function topicError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Core stats cannot express 'idle'; the closest honest value is 'stopped'. */
function statsState(state: YdbConsumerManagedState): CoreStatsState {
  return state === 'idle' ? 'stopped' : state;
}

/**
 * Owns the declarative topic consumers of one configuration: auto-start on
 * bootstrap, restart policy, graceful drain on shutdown, start/stop per logical
 * consumer, statistics and event delivery to consumers and connection-level
 * listeners.
 *
 * One logical consumer (connection + consumer name) may read N topics; all
 * aggregation (`handles`, `stats`, `healthSummary`) is per logical consumer,
 * while offsets stay per topic/partition.
 */
export class YdbTopicsConsumerManager
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger: Logger;
  private readonly records = new Map<Type<unknown>, ConsumerRecord>();
  /** Records keyed by `${connectionName}\0${consumerName}`. */
  private readonly recordsByName = new Map<string, ConsumerRecord>();
  /** Active group handles keyed the same way. */
  private readonly groupHandles = new Map<string, ConsumerGroupHandle>();
  private readonly releaseRegistration: () => void;
  private plans?: readonly TopicPlan[];
  /**
   * Upper bound of the start-while-stopping wait. It matches the 30 s stop
   * deadline used by shutdown; a hung drain must not block start() forever.
   */
  startWhileStoppingTimeoutMs = START_WHILE_STOPPING_TIMEOUT_MS;
  /** Jitter seam of the restart backoff (default Math.random). */
  restartJitter: () => number = Math.random;

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly discoveryService: DiscoveryService,
    private readonly specs: readonly Type<unknown>[],
    readonly connectionName: string,
  ) {
    this.logger = new Logger(`YdbTopicsConsumerManager:${this.connectionName}`);
    this.releaseRegistration = registerLiveConsumerList(connectionName, specs);
  }

  /** Starts every non-manualRegistration consumer in forFeature order. */
  async onApplicationBootstrap(): Promise<void> {
    const plans = this.ensurePlans();
    for (const plan of plans) {
      if (plan.kind !== 'consumer') continue;
      const record = this.records.get(plan.cls)!;
      if (plan.options.manualRegistration === true) continue;
      try {
        await this.startPlan(record);
      } catch (error) {
        // A start failure is normally absorbed by the restart policy; this is
        // the last-resort path (e.g. a hung stop). One unavailable topic must
        // not kill the process.
        this.recordStartFailure(plan, record, error);
      }
    }
  }

  /** Cancels restart timers and drains every running consumer. */
  async onApplicationShutdown(): Promise<void> {
    for (const record of this.records.values()) {
      record.shuttingDown = true;
      this.cancelTimers(record);
    }
    const stopping: Promise<void>[] = [];
    for (const record of this.records.values()) {
      if (record.plan.kind !== 'consumer') continue;
      const hasHandle = [...record.topics.values()].some(
        (runtime) => runtime.handle !== undefined,
      );
      if (!hasHandle && record.state === 'idle') continue;
      stopping.push(
        this.stopRecord(record, { mode: 'drain' }).catch((error: unknown) => {
          this.logger.error(
            `consumer "${record.plan.consumerName}" did not stop gracefully: ` +
              `${topicError(error).message}`,
          );
        }),
      );
    }
    await Promise.all(stopping);
    this.releaseRegistration();
  }

  /**
   * Starts one logical consumer (by class or name), i.e. every topic reader of
   * it; idempotent while running.
   *
   * A consumer name is unique per connection, so a name used by consumers of
   * several connections requires the explicit `connection` argument; without
   * it the call fails instead of silently picking one.
   */
  async start(
    target: Type<unknown> | string,
    connection?: string,
  ): Promise<YdbConsumerGroupHandle> {
    const matches = this.findRecords(target, connection);
    if (matches.length > 1) {
      throw new Error(
        `Topic consumer "${String(target)}" exists on several connections ` +
          `(${matches
            .map((record) => `"${record.plan.connectionName}"`)
            .join(', ')}); pass the connection name to manager.start().`,
      );
    }
    const record = matches[0];
    if (record.state === 'running' || record.state === 'starting')
      return this.ensureGroupHandle(record);
    return this.startPlan(record);
  }

  /**
   * Stops a logical consumer by class or name; options are forwarded to the
   * topic handles. A name without `connection` stops every consumer with that
   * name in this configuration (the only safe bulk form).
   */
  async stop(
    target: Type<unknown> | string,
    options: StopOptions = {},
  ): Promise<void> {
    const matches = this.findRecords(target, options.connection);
    await Promise.all(
      matches.map((record) => this.stopRecord(record, options)),
    );
  }

  /**
   * Active group handles keyed by `${connectionName}\0${consumerName}`: a
   * consumer name alone is not unique across configurations.
   */
  handles(): ReadonlyMap<string, YdbConsumerGroupHandle> {
    return new Map(this.groupHandles);
  }

  /** One aggregate snapshot per logical consumer (plus per-topic details). */
  stats(): readonly YdbManagedConsumerSnapshot[] {
    return [...this.records.values()].map((record) => this.snapshot(record));
  }

  /** Aggregated state counters and per-consumer details for readiness. */
  healthSummary(): YdbConsumerHealthSummary {
    const summary: YdbConsumerHealthSummary = {
      running: 0,
      starting: 0,
      restarting: 0,
      failed: 0,
      stopped: 0,
      criticalDown: 0,
      details: [],
    };
    const details: YdbConsumerHealthDetail[] = [];
    for (const record of this.records.values()) {
      const critical = record.plan.options.critical === true;
      switch (record.state) {
        case 'running':
          summary.running++;
          break;
        case 'starting':
          summary.starting++;
          break;
        case 'restarting':
          summary.restarting++;
          break;
        case 'failed':
          summary.failed++;
          if (critical) summary.criticalDown++;
          break;
        case 'stopping':
          // Kept for compatibility with the pre-#303 counters: a stopping
          // consumer was reported as "starting" (still in flight).
          summary.starting++;
          break;
        default:
          summary.stopped++;
      }
      details.push({
        consumer: record.plan.consumerName,
        connectionName: record.plan.connectionName,
        state: record.state,
        critical,
        attempts: record.attempts,
        ...(record.nextRetryAt !== undefined
          ? { nextRetryAt: record.nextRetryAt }
          : {}),
        ...(record.lastFailure !== undefined
          ? { lastFailure: record.lastFailure }
          : {}),
      });
    }
    return { ...summary, details };
  }

  private ensurePlans(): readonly TopicPlan[] {
    if (this.plans !== undefined) return this.plans;
    const plans = resolveTopicPlans({
      moduleRef: this.moduleRef,
      discoveryService: this.discoveryService,
      specs: this.specs,
      connectionName: this.connectionName,
    });
    // Resolve the configuration tokens BEFORE any SDK resource: a missing
    // configuration is a configuration error and must fail bootstrap, not look
    // like a start failure of one consumer.
    for (const plan of plans) {
      if (plan.kind === 'listener') {
        // A listener-only feature module must fail on a typo instead of
        // silently never receiving events.
        this.resolveTopics(plan.connectionName);
        continue;
      }
      plan.topicsFacade = this.resolveTopics(plan.connectionName);
      if (plan.options.transactional === true)
        plan.transactions = this.resolveTransactions(plan.connectionName);
    }
    this.plans = plans;
    for (const plan of plans) {
      if (plan.kind !== 'consumer') continue;
      const topics = new Map<string, TopicRuntime>();
      for (const topic of plan.topics) {
        topics.set(topic.topicPath, {
          topicPath: topic.topicPath,
          carried: emptyCounters(),
          state: 'idle',
          generation: 0,
        });
      }
      const record: ConsumerRecord = {
        plan,
        state: 'idle',
        topics,
        attempts: 0,
        shuttingDown: false,
        manuallyStopped: false,
      };
      this.records.set(plan.cls, record);
      this.recordsByName.set(
        compositeName(plan.connectionName, plan.consumerName),
        record,
      );
    }
    return plans;
  }

  private findRecords(
    target: Type<unknown> | string,
    connection?: string,
  ): ConsumerRecord[] {
    this.ensurePlans();
    if (typeof target === 'string') {
      const matches = [...this.records.values()].filter(
        (record) =>
          record.plan.kind === 'consumer' &&
          record.plan.consumerName === target &&
          (connection === undefined ||
            record.plan.connectionName === connection),
      );
      if (matches.length > 0) return matches;
      const suffix =
        connection !== undefined ? ` on connection "${connection}"` : '';
      throw new Error(`Unknown topic consumer "${target}"${suffix}.`);
    }
    const record = this.records.get(target);
    if (record !== undefined) {
      if (
        connection !== undefined &&
        record.plan.connectionName !== connection
      ) {
        throw new Error(
          `Unknown topic consumer "${target.name}" on connection ` +
            `"${connection}".`,
        );
      }
      return [record];
    }
    const listener = this.plans?.find(
      (plan) => plan.kind === 'listener' && plan.cls === target,
    );
    if (listener !== undefined)
      throw cannotStartListenerError(listener.cls.name);
    throw new Error(`Unknown topic consumer "${target.name}".`);
  }

  private async startPlan(
    record: ConsumerRecord,
  ): Promise<YdbConsumerGroupHandle> {
    const plan = record.plan;
    // A stop is still draining a previous handle: wait for it before
    // installing new ones, so a record never owns two live handles per topic.
    await this.awaitStopping(record);

    this.cancelTimers(record);
    record.attempts = 0;
    record.manuallyStopped = false;
    record.nextRetryAt = undefined;

    let group = record.groupHandle;
    if (
      group === undefined ||
      group.state === 'stopped' ||
      group.state === 'failed'
    ) {
      group = new ConsumerGroupHandle(
        this.groupSource(record),
        plan.topics.map((topic) => topic.topicPath),
      );
      record.groupHandle = group;
      this.groupHandles.set(
        compositeName(plan.connectionName, plan.consumerName),
        group,
      );
      for (const runtime of record.topics.values()) {
        if (runtime.handle === undefined) runtime.state = 'idle';
      }
    }

    record.state = 'starting';
    for (const runtime of record.topics.values()) {
      if (runtime.handle !== undefined) continue;
      try {
        this.startTopic(record, runtime);
      } catch (error) {
        const failure = startFailure(error, {
          connectionName: plan.connectionName,
          topicPath: runtime.topicPath,
          consumer: plan.consumerName,
        });
        this.reportStartFailure(record, runtime, failure);
        this.applyRestartPolicy(record, runtime, failure, error);
      }
    }
    group.markStarted();
    record.state = this.aggregateState(record);
    if (record.state === 'running') this.armStableTimer(record);
    return group;
  }

  private async awaitStopping(record: ConsumerRecord): Promise<void> {
    if (record.state !== 'stopping') return;
    const handles = [...record.topics.values()]
      .map((runtime) => runtime.handle)
      .filter((handle): handle is YdbConsumerHandle => handle !== undefined);
    if (handles.length === 0) return;
    const settled = await settlesWithin(
      Promise.all(handles.map((handle) => handle.done.catch(() => undefined))),
      this.startWhileStoppingTimeoutMs,
    );
    if (!settled) {
      this.logger.error(
        `consumer "${record.plan.consumerName}" is still stopping after ` +
          `${this.startWhileStoppingTimeoutMs}ms; refusing to install a ` +
          'second handle.',
      );
      throw new Error(
        `Topic consumer "${record.plan.consumerName}" is still stopping after ` +
          `${this.startWhileStoppingTimeoutMs}ms; retry manager.start() ` +
          'later.',
      );
    }
  }

  private ensureGroupHandle(record: ConsumerRecord): YdbConsumerGroupHandle {
    let group = record.groupHandle;
    if (group === undefined) {
      group = new ConsumerGroupHandle(
        this.groupSource(record),
        record.plan.topics.map((topic) => topic.topicPath),
      );
      record.groupHandle = group;
      this.groupHandles.set(
        compositeName(record.plan.connectionName, record.plan.consumerName),
        group,
      );
    }
    return group;
  }

  private groupSource(record: ConsumerRecord): ConsumerGroupHandleSource {
    return {
      handles: () => this.topicHandles(record),
      stats: () => this.aggregateStats(record),
      state: () => record.state,
      stop: (options) => this.stopRecord(record, options),
    };
  }

  private topicHandles(
    record: ConsumerRecord,
  ): ReadonlyMap<string, YdbConsumerHandle> {
    const handles = new Map<string, YdbConsumerHandle>();
    for (const runtime of record.topics.values()) {
      if (runtime.handle !== undefined)
        handles.set(runtime.topicPath, runtime.handle);
    }
    return handles;
  }

  private startTopic(record: ConsumerRecord, runtime: TopicRuntime): void {
    const topic = record.plan.topics.find(
      (candidate) => candidate.topicPath === runtime.topicPath,
    );
    if (topic === undefined)
      throw new Error(
        `Topic consumer "${record.plan.consumerName}": unknown topic ` +
          `"${runtime.topicPath}".`,
      );
    const handle = this.createHandle(topic, record, runtime);
    runtime.handle = handle;
    runtime.generation++;
    runtime.state = 'running';
    runtime.nextRetryAt = undefined;
    this.recomputeRetryAt(record);
    void handle.done.then(
      () => this.finishTopic(record, runtime, handle, undefined),
      (error: unknown) => this.finishTopic(record, runtime, handle, error),
    );
    this.emitConsumerStarted(record.plan, runtime.topicPath, handle);
    // A new successful start makes the consumer eligible for the stable-run
    // reset.
    if (this.aggregateState(record) === 'running') this.armStableTimer(record);
  }

  private createHandle(
    topic: ConsumerTopicPlan,
    record: ConsumerRecord,
    runtime: TopicRuntime,
  ): YdbConsumerHandle {
    const plan = record.plan;
    const topics = plan.topicsFacade;
    if (topics === undefined)
      throw unknownConfigurationError(plan.connectionName);
    const handler = this.createHandler(topic, record, runtime);
    const onIdle = (): void => this.handleIdle(record);
    const onError = (failure: YdbConsumerFailure): void => {
      this.handleFailure(record, runtime, failure);
    };
    const batchSize = this.effectiveBatchSize(topic, record);
    const waitMs = this.effectiveWaitMs(topic, record);
    const options = plan.options;
    const deadLetterInvalid =
      options.deadLetterInvalid === undefined
        ? undefined
        : (invalid: YdbInvalidMessage): void | Promise<void> =>
            this.handleInvalid(record, invalid);

    if (options.transactional === true) {
      const transactions = plan.transactions;
      if (transactions === undefined)
        throw unknownConfigurationError(plan.connectionName);
      const consumeOptions: YdbTransactionalConsumeOptions = {
        consumer: plan.consumerName,
        transactions,
        batchSize,
        waitMs: 0,
        isolation: 'serializableReadWrite',
        ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
        ...(options.retry !== undefined ? { retry: options.retry } : {}),
        ...(options.onInvalidMessage !== undefined
          ? { onInvalidMessage: options.onInvalidMessage }
          : {}),
        ...(deadLetterInvalid !== undefined ? { deadLetterInvalid } : {}),
        ...(options.readerOptions !== undefined
          ? { readerOptions: options.readerOptions }
          : {}),
        ...(options.transactionalIdleBackoffMs !== undefined
          ? { transactionalIdleBackoffMs: options.transactionalIdleBackoffMs }
          : {}),
        onError,
        onIdle,
      };
      return topics.consumeTransactional(topic.topic, consumeOptions, handler);
    }

    return topics.consume(
      topic.topic,
      {
        consumer: plan.consumerName,
        batchSize,
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(options.onInvalidMessage !== undefined
          ? { onInvalidMessage: options.onInvalidMessage }
          : {}),
        ...(deadLetterInvalid !== undefined ? { deadLetterInvalid } : {}),
        ...(options.readerOptions !== undefined
          ? { readerOptions: options.readerOptions }
          : {}),
        ...(options.partialFailure !== undefined
          ? { partialFailure: options.partialFailure }
          : {}),
        onError,
        onIdle,
      },
      handler,
    );
  }

  private createHandler(
    topic: ConsumerTopicPlan,
    record: ConsumerRecord,
    runtime: TopicRuntime,
  ): (
    messages: readonly YdbConsumedMessage<unknown>[],
    ctx: YdbConsumeContext & { trx?: YdbExecutor },
  ) => void | Promise<void> {
    return async (messages, ctx) => {
      const instance = record.plan.instance;
      const method = topic.handler.fromHost
        ? instance.process
        : instance[topic.handler.methodName];
      // Keep the decoded batch for a possible deadLetter on a handler failure;
      // it is cleared only after a successful delivery.
      runtime.lastBatch = messages;
      await (topic.handler.kind === 'message'
        ? method.call(instance, messages[0], ctx)
        : method.call(instance, messages, ctx));
      runtime.lastBatch = undefined;
    };
  }

  private effectiveBatchSize(
    topic: ConsumerTopicPlan,
    record: ConsumerRecord,
  ): number {
    if (topic.handler.kind === 'message') return 1;
    return (
      topic.handler.batchOptions?.batchSize ??
      record.plan.options.batchSize ??
      1
    );
  }

  private effectiveWaitMs(
    topic: ConsumerTopicPlan,
    record: ConsumerRecord,
  ): number | undefined {
    return topic.handler.batchOptions?.waitMs ?? record.plan.options.waitMs;
  }

  private resolveTopics(connectionName: string): YdbTopics {
    try {
      const topics = this.moduleRef.get<YdbTopics>(
        getTopicsToken(connectionName),
        { strict: false },
      );
      if (typeof topics?.consume !== 'function')
        throw new Error('not a topics facade');
      return topics;
    } catch {
      throw unknownConfigurationError(connectionName);
    }
  }

  private resolveTransactions(connectionName: string): YdbTransactionManager {
    try {
      const transactions = this.moduleRef.get<YdbTransactionManager>(
        getTransactionManagerToken(connectionName),
        { strict: false },
      );
      if (typeof transactions?.runInTransaction !== 'function')
        throw new Error('not a transaction manager');
      return transactions;
    } catch {
      throw unknownConfigurationError(connectionName);
    }
  }

  private async stopRecord(
    record: ConsumerRecord,
    options: StopOptions = {},
  ): Promise<void> {
    record.manuallyStopped = true;
    this.cancelTimers(record);

    const waits: Promise<void>[] = [];
    let hasHandle = false;
    for (const runtime of record.topics.values()) {
      const handle = runtime.handle;
      if (handle === undefined) {
        if (
          runtime.state === 'restarting' ||
          runtime.state === 'starting' ||
          runtime.state === 'running'
        )
          runtime.state = 'stopped';
        continue;
      }
      hasHandle = true;
      runtime.state = 'stopping';
      waits.push(
        Promise.resolve(handle.stop(options)).catch((error: unknown) => {
          this.logger.error(
            `consumer "${record.plan.consumerName}" did not stop gracefully: ` +
              `${topicError(error).message}`,
          );
        }),
      );
    }
    if (hasHandle) record.state = 'stopping';
    await Promise.all(waits);

    for (const runtime of record.topics.values()) {
      const handle = runtime.handle;
      if (handle === undefined) {
        if (runtime.state !== 'idle') runtime.state = 'stopped';
        continue;
      }
      const state = handle.stats.state;
      if (state === 'stopped' || state === 'failed' || state === 'stopping')
        this.finishTopic(record, runtime, handle, undefined, true);
    }

    record.state = this.aggregateState(record);
    if (
      record.state !== 'failed' &&
      [...record.topics.values()].every(
        (runtime) => runtime.handle === undefined,
      )
    ) {
      record.state = 'stopped';
      this.settleGroup(record, undefined);
    }
  }

  private cancelTimers(record: ConsumerRecord): void {
    if (record.stableTimer !== undefined) {
      clearTimeout(record.stableTimer);
      record.stableTimer = undefined;
    }
    for (const runtime of record.topics.values()) {
      if (runtime.restartTimer !== undefined) {
        clearTimeout(runtime.restartTimer);
        runtime.restartTimer = undefined;
      }
      runtime.nextRetryAt = undefined;
    }
    record.nextRetryAt = undefined;
  }

  private armStableTimer(record: ConsumerRecord): void {
    const policy = record.plan.restart;
    if (!policy.enabled) return;
    if (record.stableTimer !== undefined) {
      clearTimeout(record.stableTimer);
      record.stableTimer = undefined;
    }
    const timer = setTimeout(() => {
      record.stableTimer = undefined;
      if (record.state !== 'running') return;
      record.attempts = 0;
      record.nextRetryAt = undefined;
      for (const runtime of record.topics.values())
        runtime.nextRetryAt = undefined;
    }, policy.resetAfterMs);
    timer.unref?.();
    record.stableTimer = timer;
  }

  private recordStartFailure(
    plan: ConsumerPlan,
    record: ConsumerRecord,
    error: unknown,
  ): void {
    const runtime =
      record.topics.get(plan.topicPath) ?? [...record.topics.values()][0];
    if (runtime === undefined) {
      record.state = 'failed';
      return;
    }
    const failure = startFailure(error, {
      connectionName: plan.connectionName,
      topicPath: runtime.topicPath,
      consumer: plan.consumerName,
    });
    this.reportStartFailure(record, runtime, failure);
    this.applyRestartPolicy(record, runtime, failure, error);
  }

  private finishTopic(
    record: ConsumerRecord,
    runtime: TopicRuntime,
    handle: YdbConsumerHandle,
    error: unknown,
    stopping = false,
  ): void {
    // A late completion of an already-replaced handle must not clear the new
    // one or overwrite its state.
    if (runtime.handle !== handle) return;
    this.foldCarried(runtime, handle.stats);
    runtime.handle = undefined;
    runtime.nextRetryAt = undefined;
    this.recomputeRetryAt(record);
    runtime.generation++;

    const stoppingNow =
      stopping ||
      record.shuttingDown ||
      record.manuallyStopped ||
      record.state === 'stopping';
    const snapshot = { ...handle.stats };

    if (error === undefined || stoppingNow) {
      runtime.state = 'stopped';
      this.emitConsumerEvent(record.plan, 'stop', snapshot);
      this.emitHost(record.plan, 'stop', snapshot);
      this.emitListenerEvent(
        'consumer-stopped',
        record.plan,
        runtime.topicPath,
        handle,
        undefined,
        snapshot,
      );
      record.state = this.aggregateState(record);
      if (record.state === 'stopped') this.settleGroup(record, undefined);
      return;
    }

    const failure =
      snapshot.lastFailure ??
      startFailure(error, {
        connectionName: record.plan.connectionName,
        topicPath: runtime.topicPath,
        consumer: record.plan.consumerName,
      });
    record.lastFailure = failure;
    runtime.lastFailure = failure;
    runtime.state = 'failed';
    // `stop` fires once when the read loop settles, including a terminal
    // failure (the snapshot keeps state 'failed').
    this.emitConsumerEvent(record.plan, 'stop', snapshot);
    this.emitHost(record.plan, 'stop', snapshot);
    this.emitListenerEvent(
      'consumer-failed',
      record.plan,
      runtime.topicPath,
      handle,
      failure,
      snapshot,
    );
    this.applyRestartPolicy(record, runtime, failure, error);
  }

  private foldCarried(
    runtime: TopicRuntime,
    stats: Readonly<YdbConsumerStats>,
  ): void {
    runtime.carried.batches += stats.batches;
    runtime.carried.messages += stats.messages;
    runtime.carried.deduplicated += stats.deduplicated;
    runtime.carried.skipped += stats.skipped;
    runtime.carried.deadLettered += stats.deadLettered;
    runtime.carried.observerErrors += stats.observerErrors;
    runtime.carried.failures += stats.failures;
    if (
      stats.lastSuccessAt !== undefined &&
      (runtime.lastSuccessAt === undefined ||
        stats.lastSuccessAt > runtime.lastSuccessAt)
    )
      runtime.lastSuccessAt = stats.lastSuccessAt;
    if (stats.lastFailure !== undefined)
      runtime.lastFailure = stats.lastFailure;
  }

  private applyRestartPolicy(
    record: ConsumerRecord,
    runtime: TopicRuntime,
    failure: YdbConsumerFailure,
    error: unknown,
  ): void {
    const policy = record.plan.restart;
    const blocked = record.shuttingDown || record.manuallyStopped;

    if (policy.enabled && !blocked) {
      record.attempts++;
      this.clearStableTimer(record);
      if (record.attempts <= policy.maxAttempts) {
        const delay = backoffDelay(record.attempts, policy, this.restartJitter);
        const nextRetryAt = new Date(Date.now() + delay);
        runtime.state = 'restarting';
        runtime.nextRetryAt = nextRetryAt;
        this.recomputeRetryAt(record);
        // `attempts` is the shared consecutive-failure counter of the logical
        // consumer (spec #303), so each failing topic gets its own timer with
        // the delay of the shared attempt level at the moment it failed. An
        // already-armed timer of another topic is intentionally left alone:
        // the next failure moves subsequent delays to the next exponential
        // step without re-arming the earlier topic.
        const timer = setTimeout(() => {
          runtime.restartTimer = undefined;
          runtime.nextRetryAt = undefined;
          this.recomputeRetryAt(record);
          // The timer may race with stop/drain: never restart then.
          if (record.shuttingDown || record.manuallyStopped) return;
          if (runtime.handle !== undefined) return;
          this.restartTopic(record, runtime);
        }, delay);
        timer.unref?.();
        runtime.restartTimer = timer;
        record.state = this.aggregateState(record);
        this.logger.warn(
          `consumer "${record.plan.consumerName}" restarting in ${delay}ms ` +
            `(attempt ${record.attempts}/${policy.maxAttempts}) after a ` +
            `failure in phase "${failure.phase}".`,
        );
        return;
      }
    }

    // Circuit breaker (or restarts disabled): stay failed until a manual
    // manager.start(), which resets the attempts.
    for (const topic of record.topics.values()) {
      if (topic.restartTimer !== undefined) {
        clearTimeout(topic.restartTimer);
        topic.restartTimer = undefined;
      }
      if (topic.state === 'restarting' || topic === runtime)
        topic.state = 'failed';
    }
    runtime.state = 'failed';
    record.state = 'failed';
    record.nextRetryAt = undefined;
    this.recomputeRetryAt(record);
    if (policy.enabled) {
      this.logger.error(
        `consumer "${record.plan.consumerName}" failed after ` +
          `${record.attempts} restart attempt(s); waiting for manager.start().`,
        error instanceof Error ? error.stack : undefined,
      );
    } else {
      // Restarts are disabled (`restart: false` / `maxAttempts: 0`): the
      // counter stays 0 and this is a plain terminal failure.
      this.logger.error(
        `consumer "${record.plan.consumerName}" failed; restart is disabled, ` +
          'waiting for manager.start().',
        error instanceof Error ? error.stack : undefined,
      );
    }
    const reason =
      failure.error instanceof Error
        ? failure.error
        : new Error(String(failure.error));
    this.settleGroup(record, reason);
  }

  private restartTopic(record: ConsumerRecord, runtime: TopicRuntime): void {
    if (record.shuttingDown || record.manuallyStopped) return;
    if (record.state === 'failed') return;
    if (runtime.handle !== undefined) return;
    record.state = 'starting';
    runtime.state = 'starting';
    try {
      this.startTopic(record, runtime);
      record.state = this.aggregateState(record);
      if (record.state === 'running') this.armStableTimer(record);
    } catch (error) {
      const failure = startFailure(error, {
        connectionName: record.plan.connectionName,
        topicPath: runtime.topicPath,
        consumer: record.plan.consumerName,
      });
      this.reportStartFailure(record, runtime, failure);
      this.applyRestartPolicy(record, runtime, failure, error);
    }
  }

  private reportStartFailure(
    record: ConsumerRecord,
    runtime: TopicRuntime,
    failure: YdbConsumerFailure,
  ): void {
    record.lastFailure = failure;
    runtime.lastFailure = failure;
    this.handleFailure(record, runtime, failure, true);
    this.emitListenerEvent(
      'consumer-failed',
      record.plan,
      runtime.topicPath,
      undefined,
      failure,
      undefined,
    );
  }

  private clearStableTimer(record: ConsumerRecord): void {
    if (record.stableTimer === undefined) return;
    clearTimeout(record.stableTimer);
    record.stableTimer = undefined;
  }

  private recomputeRetryAt(record: ConsumerRecord): void {
    let next: Date | undefined;
    for (const runtime of record.topics.values()) {
      if (
        runtime.nextRetryAt !== undefined &&
        (next === undefined || runtime.nextRetryAt < next)
      )
        next = runtime.nextRetryAt;
    }
    record.nextRetryAt = next;
  }

  private aggregateState(record: ConsumerRecord): YdbConsumerManagedState {
    const states = [...record.topics.values()].map((runtime) => runtime.state);
    if (states.includes('failed')) return 'failed';
    if (states.includes('restarting')) return 'restarting';
    if (states.includes('stopping')) return 'stopping';
    if (states.includes('starting')) return 'starting';
    if (states.includes('running')) return 'running';
    if (states.length > 0 && states.every((state) => state === 'idle'))
      return 'idle';
    return 'stopped';
  }

  private aggregateStats(record: ConsumerRecord): YdbManagedConsumerStats {
    const counters = emptyCounters();
    let lastSuccessAt: Date | undefined;
    for (const runtime of record.topics.values()) {
      const live = runtime.handle?.stats;
      counters.batches += runtime.carried.batches + (live?.batches ?? 0);
      counters.messages += runtime.carried.messages + (live?.messages ?? 0);
      counters.deduplicated +=
        runtime.carried.deduplicated + (live?.deduplicated ?? 0);
      counters.skipped += runtime.carried.skipped + (live?.skipped ?? 0);
      counters.deadLettered +=
        runtime.carried.deadLettered + (live?.deadLettered ?? 0);
      counters.observerErrors +=
        runtime.carried.observerErrors + (live?.observerErrors ?? 0);
      counters.failures += runtime.carried.failures + (live?.failures ?? 0);
      const successAt = live?.lastSuccessAt ?? runtime.lastSuccessAt;
      if (
        successAt !== undefined &&
        (lastSuccessAt === undefined || successAt > lastSuccessAt)
      )
        lastSuccessAt = successAt;
    }
    const mostRecent = record.lastFailure;
    return {
      state: statsState(record.state),
      ...counters,
      ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
      ...(mostRecent !== undefined ? { lastFailure: mostRecent } : {}),
      attempts: record.attempts,
      ...(record.nextRetryAt !== undefined
        ? { nextRetryAt: record.nextRetryAt }
        : {}),
    };
  }

  private snapshot(record: ConsumerRecord): YdbManagedConsumerSnapshot {
    const topics = [...record.topics.values()].map((runtime) =>
      this.topicSnapshot(runtime),
    );
    return {
      consumer: record.plan.consumerName,
      connectionName: record.plan.connectionName,
      topicPath: record.plan.topicPath,
      topicPaths: record.plan.topics.map((topic) => topic.topicPath),
      state: record.state,
      critical: record.plan.options.critical === true,
      attempts: record.attempts,
      ...(record.nextRetryAt !== undefined
        ? { nextRetryAt: record.nextRetryAt }
        : {}),
      ...(record.lastFailure !== undefined
        ? { lastFailure: record.lastFailure }
        : {}),
      stats: this.aggregateStats(record),
      topics,
    };
  }

  private topicSnapshot(runtime: TopicRuntime): YdbManagedTopicSnapshot {
    const live = runtime.handle?.stats;
    return {
      topicPath: runtime.topicPath,
      state: runtime.state,
      stats: {
        state: statsState(runtime.state),
        batches: runtime.carried.batches + (live?.batches ?? 0),
        messages: runtime.carried.messages + (live?.messages ?? 0),
        deduplicated: runtime.carried.deduplicated + (live?.deduplicated ?? 0),
        skipped: runtime.carried.skipped + (live?.skipped ?? 0),
        deadLettered: runtime.carried.deadLettered + (live?.deadLettered ?? 0),
        observerErrors:
          runtime.carried.observerErrors + (live?.observerErrors ?? 0),
        failures: runtime.carried.failures + (live?.failures ?? 0),
        ...((live?.lastSuccessAt ?? runtime.lastSuccessAt) !== undefined
          ? { lastSuccessAt: live?.lastSuccessAt ?? runtime.lastSuccessAt }
          : {}),
        ...(runtime.lastFailure !== undefined
          ? { lastFailure: runtime.lastFailure }
          : {}),
      },
    };
  }

  private settleGroup(record: ConsumerRecord, error: unknown): void {
    const group = record.groupHandle;
    if (group === undefined) return;
    group.settle(error);
    if (record.state === 'stopped' || record.state === 'failed')
      this.groupHandles.delete(
        compositeName(record.plan.connectionName, record.plan.consumerName),
      );
  }

  private handleIdle(record: ConsumerRecord): void {
    this.emitConsumerEvent(record.plan, 'idle', undefined);
    this.emitHost(record.plan, 'idle', undefined);
  }

  private handleFailure(
    record: ConsumerRecord,
    runtime: TopicRuntime,
    failure: YdbConsumerFailure,
    // The bootstrap/restart start-failure path has no core loop to catch a
    // throwing callback, so it must be absorbed here; the core loop counts
    // runtime callback exceptions itself (observerErrors).
    absorbPolicyError = false,
  ): void {
    record.lastFailure = failure;
    runtime.lastFailure = failure;
    this.emitConsumerEvent(record.plan, 'error', failure);
    this.emitHost(record.plan, 'error', failure);
    if (failure.phase === 'handler' && runtime.lastBatch !== undefined) {
      this.emitDeadLetter(record.plan, runtime.lastBatch, failure);
    }
    const policy = record.plan.options.onError ?? 'log';
    if (policy === 'log') {
      this.logger.error(
        `consumer "${record.plan.consumerName}" failed on ` +
          `"${runtime.topicPath}" in phase "${failure.phase}"` +
          (failure.commitCertainty !== undefined
            ? ` (commitCertainty: ${failure.commitCertainty})`
            : ''),
        failure.error instanceof Error ? failure.error.stack : undefined,
      );
      return;
    }
    if (policy === 'stop') {
      const handle = runtime.handle;
      if (handle !== undefined) {
        void handle.stop({ mode: 'abort' }).catch((error: unknown) => {
          this.logger.error(
            `consumer "${record.plan.consumerName}" abort-on-error failed: ` +
              `${topicError(error).message}`,
          );
        });
      }
      return;
    }
    if (!absorbPolicyError) {
      policy(failure);
      return;
    }
    // A throwing user callback must never escape bootstrap or a restart timer.
    try {
      policy(failure);
    } catch (error) {
      this.logger.error(
        `consumer "${record.plan.consumerName}" onError callback failed: ` +
          `${topicError(error).message}`,
      );
    }
  }

  /**
   * Builds the invalid-message failure, forwards the poisoned message to the
   * user hook and rethrows a deterministic error so the core loop skips the
   * commit (fail-closed).
   */
  private async handleInvalid(
    record: ConsumerRecord,
    invalid: YdbInvalidMessage,
  ): Promise<void> {
    const options = record.plan.options;
    if (options.deadLetterInvalid === undefined) return;
    const deadLetter = options.deadLetterInvalid.bind(options);
    const failure = invalidFailure(invalid, {
      connectionName: record.plan.connectionName,
      consumer: record.plan.consumerName,
    });
    const coordinates = `${invalid.topicPath}:${invalid.partitionId}:${invalid.offset}`;
    try {
      await deadLetter(invalid, failure);
    } catch (error) {
      this.logger.error(
        `consumer "${record.plan.consumerName}" deadLetterInvalid failed for ` +
          `${coordinates}: ${topicError(error).message}`,
      );
      throw new Error(
        `Topic consumer "${record.plan.consumerName}" deadLetterInvalid failed for ` +
          `${coordinates}.`,
        { cause: error },
      );
    }
  }

  private emitDeadLetter(
    plan: ConsumerPlan,
    messages: readonly YdbConsumedMessage<unknown>[],
    failure: YdbConsumerFailure,
  ): void {
    if (plan.options.deadLetter === undefined) return;
    const deadLetter = plan.options.deadLetter.bind(plan.options);
    try {
      const result = deadLetter(messages, failure);
      if (result !== undefined) {
        void Promise.resolve(result).catch((error: unknown) => {
          this.logger.error(
            `consumer "${plan.consumerName}" deadLetter failed: ` +
              `${topicError(error).message}`,
          );
        });
      }
    } catch (error) {
      this.logger.error(
        `consumer "${plan.consumerName}" deadLetter failed: ` +
          `${topicError(error).message}`,
      );
    }
  }

  private emitConsumerStarted(
    plan: ConsumerPlan,
    topicPath: string,
    handle: YdbConsumerHandle,
  ): void {
    this.emitConsumerEvent(plan, 'started', handle);
    this.emitHost(plan, 'started', handle);
    this.emitListenerEvent(
      'consumer-started',
      plan,
      topicPath,
      handle,
      undefined,
      undefined,
    );
  }

  private emitConsumerEvent(
    plan: ConsumerPlan,
    event: string,
    payload: unknown,
  ): void {
    for (const entry of plan.events) {
      if (entry.event !== event) continue;
      try {
        plan.instance[entry.methodName](payload);
      } catch (error) {
        this.logger.error(
          `consumer "${plan.consumerName}" event "${event}" handler failed: ` +
            `${topicError(error).message}`,
        );
      }
    }
  }

  private emitHost(
    plan: ConsumerPlan,
    event: 'started' | 'idle' | 'error' | 'stop',
    payload: unknown,
  ): void {
    // Host hooks exist only on a YdbTopicConsumerHost subclass; an ordinary
    // consumer may legitimately own methods with the same names.
    if (!plan.topics.some((topic) => topic.handler.fromHost)) return;
    const instance = plan.instance;
    const hook = instance[
      event === 'started'
        ? 'onStarted'
        : event === 'idle'
          ? 'onIdle'
          : event === 'error'
            ? 'onError'
            : 'onStop'
    ] as ((payload: unknown) => void) | undefined;
    if (typeof hook !== 'function') return;
    try {
      hook.call(instance, payload);
    } catch (error) {
      // An idle/error observer exception is left to the core observer counter
      // only for onError/onIdle callbacks; here it must not break the manager.
      this.logger.error(
        `consumer "${plan.consumerName}" host hook "${event}" failed: ` +
          `${topicError(error).message}`,
      );
    }
  }

  private emitListenerEvent(
    event: 'consumer-started' | 'consumer-stopped' | 'consumer-failed',
    plan: ConsumerPlan,
    topicPath: string,
    handle: YdbConsumerHandle | undefined,
    failure: YdbConsumerFailure | undefined,
    stats: Readonly<YdbConsumerStats> | undefined,
  ): void {
    const eventPayload: YdbTopicConsumerEvent = {
      connectionName: plan.connectionName,
      consumer: plan.consumerName,
      topicPath,
      ...(handle !== undefined ? { handle } : {}),
      ...(failure !== undefined ? { failure } : {}),
      ...(stats !== undefined ? { stats } : {}),
    };
    for (const planEntry of this.plans ?? []) {
      if (planEntry.kind !== 'listener') continue;
      if (planEntry.connectionName !== plan.connectionName) continue;
      for (const entry of planEntry.events) {
        if (entry.event !== event) continue;
        try {
          planEntry.instance[entry.methodName](eventPayload);
        } catch (error) {
          this.logger.error(
            `listener "${planEntry.cls.name}" event "${event}" handler ` +
              `failed: ${topicError(error).message}`,
          );
        }
      }
    }
  }
}
