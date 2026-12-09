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
  type TopicPlan,
} from './topic-consumer.registry.js';
import { startFailure } from './topics.metadata.js';
import type { YdbTopicConsumerEvent } from './topic-consumer.options.js';

type ConsumerState = 'idle' | 'running' | 'stopping' | 'stopped' | 'failed';

interface ConsumerRecord {
  readonly plan: ConsumerPlan;
  state: ConsumerState;
  handle?: YdbConsumerHandle;
  stats?: Readonly<YdbConsumerStats>;
  lastBatch?: readonly YdbConsumedMessage<unknown>[];
}

interface StopOptions {
  mode?: 'drain' | 'abort';
  timeoutMs?: number;
}

function topicError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Owns the declarative topic consumers of one configuration: auto-start on
 * bootstrap, graceful drain on shutdown, start/stop per consumer, statistics
 * and event delivery to consumers and connection-level listeners.
 */
export class YdbTopicsConsumerManager
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger: Logger;
  private readonly records = new Map<Type<unknown>, ConsumerRecord>();
  private readonly activeHandles = new Map<string, YdbConsumerHandle>();
  private readonly releaseRegistration: () => void;
  private plans?: readonly TopicPlan[];
  /** Exceptions thrown by user event/onError callbacks (never fatal). */
  private observerErrors = 0;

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
        // One unavailable topic must not kill the process: record the failure,
        // report it through the policy/events and continue with the rest.
        this.recordStartFailure(plan, record, error);
      }
    }
  }

  /** Graceful drain of every running consumer; a stop failure is logged. */
  async onApplicationShutdown(): Promise<void> {
    const stopping: Promise<void>[] = [];
    for (const record of this.records.values()) {
      if (record.handle === undefined) continue;
      if (record.state !== 'running' && record.state !== 'stopping') continue;
      record.state = 'stopping';
      stopping.push(
        record.handle.stop({ mode: 'drain' }).catch((error: unknown) => {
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

  /** Starts one consumer (by class or name); idempotent while running. */
  async start(target: Type<unknown> | string): Promise<YdbConsumerHandle> {
    const record = this.findRecord(target);
    if (record.handle !== undefined && record.state === 'running')
      return record.handle;
    return this.startPlan(record);
  }

  /** Stops one consumer; options are forwarded to handle.stop(). */
  async stop(
    target: Type<unknown> | string,
    options: StopOptions = {},
  ): Promise<void> {
    const record = this.findRecord(target);
    if (record.handle === undefined) return;
    record.state = 'stopping';
    await record.handle.stop(options);
  }

  /** Active handles keyed by consumer name. */
  handles(): ReadonlyMap<string, YdbConsumerHandle> {
    return new Map(this.activeHandles);
  }

  /** Snapshot of all consumers of this configuration from their last start. */
  stats(): ReadonlyArray<{
    consumer: string;
    topicPath: string;
    connectionName: string;
    stats: Readonly<YdbConsumerStats>;
  }> {
    const result: Array<{
      consumer: string;
      topicPath: string;
      connectionName: string;
      stats: Readonly<YdbConsumerStats>;
    }> = [];
    for (const record of this.records.values()) {
      if (record.plan.kind !== 'consumer' || record.stats === undefined)
        continue;
      result.push({
        consumer: record.plan.consumerName,
        topicPath: record.plan.topicPath,
        connectionName: record.plan.connectionName,
        stats: { ...record.stats },
      });
    }
    return result;
  }

  /** Aggregated state counters for custom admin endpoints. */
  healthSummary(): {
    running: number;
    failed: number;
    stopped: number;
    starting: number;
  } {
    const summary = { running: 0, failed: 0, stopped: 0, starting: 0 };
    for (const record of this.records.values()) {
      if (record.plan.kind !== 'consumer') continue;
      switch (record.state) {
        case 'running':
          summary.running++;
          break;
        case 'failed':
          summary.failed++;
          break;
        case 'stopping':
          summary.starting++;
          break;
        default:
          summary.stopped++;
      }
    }
    return summary;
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
      plan.topics = this.resolveTopics(plan.connectionName);
      if (plan.options.transactional === true)
        plan.transactions = this.resolveTransactions(plan.connectionName);
    }
    this.plans = plans;
    for (const plan of plans) {
      if (plan.kind !== 'consumer') continue;
      this.records.set(plan.cls, { plan, state: 'idle' });
    }
    return plans;
  }

  private findRecord(target: Type<unknown> | string): ConsumerRecord {
    this.ensurePlans();
    if (typeof target === 'string') {
      for (const record of this.records.values())
        if (
          record.plan.kind === 'consumer' &&
          record.plan.consumerName === target
        )
          return record;
      throw new Error(`Unknown topic consumer "${target}".`);
    }
    const record = this.records.get(target);
    if (record !== undefined) return record;
    const listener = this.plans?.find(
      (plan) => plan.kind === 'listener' && plan.cls === target,
    );
    if (listener !== undefined)
      throw cannotStartListenerError(listener.cls.name);
    throw new Error(`Unknown topic consumer "${target.name}".`);
  }

  private async startPlan(record: ConsumerRecord): Promise<YdbConsumerHandle> {
    if (record.plan.kind !== 'consumer')
      throw cannotStartListenerError(record.plan.cls.name);
    const plan = record.plan;
    // A stop is still draining the previous handle: wait for it before
    // installing a new one, so a record never owns two live handles.
    if (record.state === 'stopping' && record.handle !== undefined) {
      await record.handle.done.catch(() => undefined);
    }
    const handle = this.createHandle(plan, record);
    record.handle = handle;
    record.stats = handle.stats;
    record.state = 'running';
    this.activeHandles.set(plan.consumerName, handle);
    void handle.done.then(
      () => this.finish(plan, record, handle, undefined),
      (error: unknown) => this.finish(plan, record, handle, error),
    );
    this.emitConsumerStarted(plan, handle);
    return handle;
  }

  private createHandle(
    plan: ConsumerPlan,
    record: ConsumerRecord,
  ): YdbConsumerHandle {
    const topics = plan.topics;
    if (topics === undefined)
      throw unknownConfigurationError(plan.connectionName);
    const handler = this.createHandler(plan, record);
    const onIdle = (): void => this.handleIdle(plan, record);
    const onError = (failure: YdbConsumerFailure): void => {
      this.handleFailure(plan, record, failure);
    };
    const batchSize = this.effectiveBatchSize(plan);
    const waitMs = this.effectiveWaitMs(plan);
    const options = plan.options;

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
        ...(options.readerOptions !== undefined
          ? { readerOptions: options.readerOptions }
          : {}),
        ...(options.transactionalIdleBackoffMs !== undefined
          ? { transactionalIdleBackoffMs: options.transactionalIdleBackoffMs }
          : {}),
        onError,
        onIdle,
      };
      return topics.consumeTransactional(plan.topic, consumeOptions, handler);
    }

    return topics.consume(
      plan.topic,
      {
        consumer: plan.consumerName,
        batchSize,
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(options.onInvalidMessage !== undefined
          ? { onInvalidMessage: options.onInvalidMessage }
          : {}),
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
    plan: ConsumerPlan,
    record: ConsumerRecord,
  ): (
    messages: readonly YdbConsumedMessage<unknown>[],
    ctx: YdbConsumeContext & { trx?: YdbExecutor },
  ) => void | Promise<void> {
    return async (messages, ctx) => {
      const instance = plan.instance;
      const method = plan.handler.fromHost
        ? instance.process
        : instance[plan.handler.methodName];
      // Keep the decoded batch for a possible deadLetter on a handler failure;
      // it is cleared only after a successful delivery.
      record.lastBatch = messages;
      await (plan.handler.kind === 'message'
        ? method.call(instance, messages[0], ctx)
        : method.call(instance, messages, ctx));
      record.lastBatch = undefined;
    };
  }

  private effectiveBatchSize(plan: ConsumerPlan): number {
    if (plan.handler.kind === 'message') return 1;
    return plan.handler.batchOptions?.batchSize ?? plan.options.batchSize ?? 1;
  }

  private effectiveWaitMs(plan: ConsumerPlan): number | undefined {
    return plan.handler.batchOptions?.waitMs ?? plan.options.waitMs;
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

  private recordStartFailure(
    plan: ConsumerPlan,
    record: ConsumerRecord,
    error: unknown,
  ): void {
    record.state = 'failed';
    this.activeHandles.delete(plan.consumerName);
    const failure = startFailure(error, {
      connectionName: plan.connectionName,
      topicPath: plan.topicPath,
      consumer: plan.consumerName,
    });
    this.handleFailure(plan, record, failure, true);
    this.emitListenerEvent(
      'consumer-failed',
      plan,
      undefined,
      failure,
      undefined,
    );
  }

  private finish(
    plan: ConsumerPlan,
    record: ConsumerRecord,
    handle: YdbConsumerHandle,
    error: unknown,
  ): void {
    // A late completion of an already-replaced handle must not clear the new
    // one or overwrite its state.
    if (record.handle !== handle) return;
    record.handle = undefined;
    this.activeHandles.delete(plan.consumerName);
    if (error === undefined) {
      record.state = 'stopped';
      const stats = record.stats;
      this.emitConsumerEvent(plan, 'stop', stats);
      this.emitHost(plan, 'stop', stats);
      this.emitListenerEvent(
        'consumer-stopped',
        plan,
        handle,
        undefined,
        stats,
      );
      return;
    }
    record.state = 'failed';
    const failure =
      record.stats?.lastFailure ??
      startFailure(error, {
        connectionName: plan.connectionName,
        topicPath: plan.topicPath,
        consumer: plan.consumerName,
      });
    // `stop` fires once when `done` settles, including a terminal failure.
    this.emitConsumerEvent(plan, 'stop', record.stats);
    this.emitHost(plan, 'stop', record.stats);
    this.emitListenerEvent(
      'consumer-failed',
      plan,
      handle,
      failure,
      record.stats,
    );
  }

  private handleIdle(plan: ConsumerPlan, _record: ConsumerRecord): void {
    this.emitConsumerEvent(plan, 'idle', undefined);
    this.emitHost(plan, 'idle', undefined);
  }

  private handleFailure(
    plan: ConsumerPlan,
    record: ConsumerRecord,
    failure: YdbConsumerFailure,
    // The bootstrap start-failure path has no core loop to catch a throwing
    // callback, so it must be absorbed here; the core loop counts runtime
    // callback exceptions itself (observerErrors).
    absorbPolicyError = false,
  ): void {
    this.emitConsumerEvent(plan, 'error', failure);
    this.emitHost(plan, 'error', failure);
    if (failure.phase === 'handler' && record.lastBatch !== undefined) {
      this.emitDeadLetter(plan, record.lastBatch, failure);
    }
    const policy = plan.options.onError ?? 'log';
    if (policy === 'log') {
      this.logger.error(
        `consumer "${plan.consumerName}" failed on "${plan.topicPath}" in ` +
          `phase "${failure.phase}"` +
          (failure.commitCertainty !== undefined
            ? ` (commitCertainty: ${failure.commitCertainty})`
            : ''),
        failure.error instanceof Error ? failure.error.stack : undefined,
      );
      return;
    }
    if (policy === 'stop') {
      const handle = record.handle;
      if (handle !== undefined) {
        void handle.stop({ mode: 'abort' }).catch((error: unknown) => {
          this.logger.error(
            `consumer "${plan.consumerName}" abort-on-error failed: ` +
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
    // A throwing user callback must never escape bootstrap.
    try {
      policy(failure);
    } catch (error) {
      this.observerErrors++;
      this.logger.error(
        `consumer "${plan.consumerName}" onError callback failed: ` +
          `${topicError(error).message}`,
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
    handle: YdbConsumerHandle,
  ): void {
    this.emitConsumerEvent(plan, 'started', handle);
    this.emitHost(plan, 'started', handle);
    this.emitListenerEvent(
      'consumer-started',
      plan,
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
    if (!plan.handler.fromHost) return;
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
    handle: YdbConsumerHandle | undefined,
    failure: YdbConsumerFailure | undefined,
    stats: Readonly<YdbConsumerStats> | undefined,
  ): void {
    const eventPayload: YdbTopicConsumerEvent = {
      connectionName: plan.connectionName,
      consumer: plan.consumerName,
      topicPath: plan.topicPath,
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
