import type { Driver } from '@ydbjs/core';
import type { YdbExecutor } from '../core/interfaces.js';
import type { YdbTransactionManager } from '../transaction/transaction.manager.js';
import { startPlainConsumer, validateConsumeOptions } from './consumer.js';
import { assertNoPartitionTargeting } from './message-group.js';
import type {
  YdbConsumeContext,
  YdbConsumeOptions,
  YdbConsumedMessage,
  YdbConsumerHandle,
  SdkReaderLike,
} from './consumer.js';
import {
  createPlainWriter,
  publishManyTopic,
  publishManyTopicTrx,
  publishTopic,
  publishTopicTrx,
} from './publisher.js';
import type {
  PlainTopicWriter,
  SdkTxWriterFactory,
  SdkWriterFactory,
  SdkWriterLike,
  YdbAutoEntry,
  YdbManualEntry,
  YdbPublishAggregate,
  YdbPublishOptionsBase,
  YdbPublishResult,
  YdbSequencing,
  YdbStagedPublishResult,
  YdbWriterOptionsPlain,
} from './publisher.js';
import { adaptPlainReader, adaptTxReader } from './reader-adapter.js';
import { YdbTopicSdkFacade } from './sdk-facade.js';
import type { YdbTopicDefinition } from './topic-definition.js';
import {
  startTransactionalConsumer,
  validateTransactionalConsumeOptions,
  type YdbTransactionalConsumeOptions,
} from './transactional-consumer.js';

/** A high-level writer tracked for shutdown. */
type ClosableTopicWriter = {
  close(signal?: AbortSignal): Promise<void>;
  abort(reason?: Error): Promise<void>;
  drain(signal?: AbortSignal): Promise<void>;
  readonly outstanding: number;
};

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
// A slow handler must not hold shutdown for the whole drain budget: the
// consumer stop is bounded separately, so a handler awaiting close() resumes.
const CONSUMER_STOP_TIMEOUT_MS = 5_000;
// Node clamps timer delays above 2^31 - 1 (setTimeout and AbortSignal.timeout).
const MAX_SHUTDOWN_TIMEOUT_MS = 2 ** 31 - 1;

function resolveShutdownTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_SHUTDOWN_TIMEOUT_MS)
    throw new RangeError(
      'shutdownTimeoutMs must be an integer between 0 and ' +
        `${MAX_SHUTDOWN_TIMEOUT_MS}, got: ${value}`,
    );
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves true when the promise settles within the bound, false otherwise. */
function settleWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  return Promise.race([promise.then(() => true), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * High-level topic facade. Publishing is typed and validated, plain consumption
 * owns the reader; `raw` keeps the SDK-level reader/writer surface.
 */
export class YdbTopics implements AsyncDisposable {
  readonly raw: YdbTopicSdkFacade;
  readonly connectionName: string;
  private readonly producer?: string;
  private readonly shutdownTimeoutMs: number;
  private readonly writers = new Set<ClosableTopicWriter>();
  private readonly transientWriters = new Set<ClosableTopicWriter>();
  private readonly consumers = new Set<YdbConsumerHandle>();
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    driver: Driver,
    options: {
      producer?: string;
      transactions?: YdbTransactionManager;
      connectionName?: string;
      /** Upper bound for draining consumers and writers on close. */
      shutdownTimeoutMs?: number;
    } = {},
  ) {
    this.connectionName = options.connectionName ?? 'default';
    this.producer = options.producer;
    this.shutdownTimeoutMs = resolveShutdownTimeout(options.shutdownTimeoutMs);
    this.raw = new YdbTopicSdkFacade(driver, options.transactions);
  }

  /**
   * Plain publishing owns and closes its writer. A transactional writer means
   * the call runs inside an ambient transaction: it has no close() and its
   * messages would be committed with that transaction, so fail closed before
   * any SDK resource is created.
   */
  private readonly createPublishWriter: SdkWriterFactory = (
    options,
  ): SdkWriterLike => {
    this.assertOpen();
    if (this.raw.usesTransaction())
      throw new Error(
        'Plain topic publishing cannot run inside a transaction: ' +
          'publish outside the transaction or use topics.raw.',
      );
    const writer = this.raw.createWriter(options);
    if (!('close' in writer))
      throw new Error(
        'Plain topic publishing cannot run inside a transaction: ' +
          'publish outside the transaction or use topics.raw.',
      );
    return writer;
  };

  /**
   * Publishes one value through a one-shot writer.
   *
   * With `{ trx }` (or an ambient transaction) the message is staged in the
   * transaction writer and committed with the transaction.
   *
   * `messageGroupId` binds the call to a YDB message group: the group has
   * partition affinity, but each call creates its own writer, so consecutive
   * calls are not ordered relative to each other. Use one `writer()` or a
   * single `publishMany()` for ordered delivery of one group.
   *
   * YDB requires `producer` to equal `messageGroupId` in the writer init
   * request (a temporary restriction): an omitted producer defaults to the
   * group, and a mismatched pair is rejected with `TopicMessageGroupError`
   * (`TOPIC_MESSAGE_GROUP_CONFLICT`) before any SDK resource exists.
   *
   * This API has no partition targeting: a JavaScript-provided `partitionId`
   * is rejected (`TopicMessageGroupError`), not dropped. Use
   * `topics.raw.createWriter` to target a partition explicitly.
   */
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { trx: YdbExecutor; seqNo?: never },
  ): Promise<YdbStagedPublishResult>;
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo: bigint; trx?: never },
  ): Promise<YdbPublishResult>;
  // Without explicit options the call may join an ambient transaction and
  // resolve a staged result; discriminate on `status`.
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options?: YdbPublishOptionsBase & { seqNo?: never },
  ): Promise<YdbPublishAggregate | YdbStagedPublishResult>;
  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo?: bigint } = {},
  ): Promise<YdbPublishResult | YdbPublishAggregate | YdbStagedPublishResult> {
    assertNoPartitionTargeting(options);
    const withProducer = {
      ...options,
      producer: options.producer ?? this.producer,
    };
    // An explicit transaction or an ambient one stages the message: it is
    // committed with the transaction instead of the plain writer lifecycle.
    if (options.trx !== undefined || this.raw.usesTransaction()) {
      return publishTopicTrx(
        topic,
        this.createTxWriter(options.trx),
        value,
        withProducer,
      );
    }
    return publishTopic(
      topic,
      this.connectionName,
      this.createPublishWriter,
      value,
      withProducer,
      (writer) => this.registerWriter(writer, true),
    );
  }

  /**
   * Publishes a batch through a single writer and closes it.
   *
   * `messageGroupId` is applied to that one writer, so entries are ordered
   * within the group: this is the supported way to get ordering without a
   * long-lived writer. The batch itself is not atomic outside a transaction.
   *
   * YDB requires `producer` to equal `messageGroupId` in the writer init
   * request (a temporary restriction): an omitted producer defaults to the
   * group, and a mismatched pair is rejected with `TopicMessageGroupError`
   * (`TOPIC_MESSAGE_GROUP_CONFLICT`) before any SDK resource exists.
   */
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
    options: YdbPublishOptionsBase & {
      trx: YdbExecutor;
      sequencing?: YdbSequencing;
    },
  ): Promise<readonly YdbStagedPublishResult[]>;
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbManualEntry<T>[],
    options: YdbPublishOptionsBase & { sequencing: 'manual'; trx?: never },
  ): Promise<readonly YdbPublishResult[]>;
  // Without explicit options the call may join an ambient transaction and
  // resolve staged results; discriminate on the first element's `status`.
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbAutoEntry<T>[],
    options?: YdbPublishOptionsBase & { sequencing?: 'auto' },
  ): Promise<YdbPublishAggregate | readonly YdbStagedPublishResult[]>;
  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly (YdbAutoEntry<T> | YdbManualEntry<T>)[],
    options: YdbPublishOptionsBase & { sequencing?: YdbSequencing } = {},
  ): Promise<
    | readonly YdbPublishResult[]
    | YdbPublishAggregate
    | readonly YdbStagedPublishResult[]
  > {
    assertNoPartitionTargeting(options);
    const withProducer = {
      ...options,
      producer: options.producer ?? this.producer,
    };
    if (options.trx !== undefined || this.raw.usesTransaction()) {
      return publishManyTopicTrx(
        topic,
        this.createTxWriter(options.trx),
        entries,
        withProducer,
      );
    }
    return publishManyTopic(
      topic,
      this.connectionName,
      this.createPublishWriter,
      entries,
      withProducer,
      (writer) => this.registerWriter(writer, true),
    );
  }

  /**
   * Factory of a single-use SDK transaction writer. The transaction owns it:
   * there is no close()/abort() and no producer ownership.
   */
  private createTxWriter(trx?: YdbExecutor): SdkTxWriterFactory {
    return (options) => {
      this.assertOpen();
      const writer = this.raw.createWriter(
        options,
        trx !== undefined ? { trx } : undefined,
      );
      if ('close' in writer) {
        throw new Error(
          'Transactional topic publishing requires an active transaction: ' +
            'pass { trx } or enable ambient transactions.',
        );
      }
      return writer;
    };
  }

  /**
   * Creates a long-lived writer.
   *
   * `messageGroupId` binds the writer to a YDB message group. YDB keeps the
   * write order of the `(producer, messageGroupId)` pair for the lifetime of
   * the writer, so an ordered stream needs one writer per group (or one active
   * writer per producer). A separate `publish()` call with the same group gets
   * partition affinity only.
   *
   * YDB requires `producer` to equal `messageGroupId` in the writer init
   * request (a temporary restriction): an omitted producer defaults to the
   * group, and a mismatched pair is rejected with `TopicMessageGroupError`
   * (`TOPIC_MESSAGE_GROUP_CONFLICT`) before any SDK resource exists.
   *
   * This API has no partition targeting: a JavaScript-provided `partitionId`
   * is rejected (`TopicMessageGroupError`) instead of being dropped silently —
   * `TOPIC_MESSAGE_GROUP_CONFLICT` together with a group,
   * `TOPIC_MESSAGE_GROUP_INVALID` on its own. Use `topics.raw.createWriter` to
   * target a partition explicitly.
   */
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options?: YdbWriterOptionsPlain & { sequencing?: 'auto' },
  ): PlainTopicWriter<T>;
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing: 'manual' },
  ): PlainTopicWriter<T>;
  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing?: YdbSequencing } = {},
  ): PlainTopicWriter<T> {
    // The high-level writer never forwards a partition selector: reject a
    // JavaScript-provided partitionId instead of dropping it.
    assertNoPartitionTargeting(options);
    const writer = createPlainWriter(
      topic,
      this.connectionName,
      this.createPublishWriter,
      {
        ...options,
        producer: options.producer ?? this.producer,
      },
    );
    this.registerWriter(writer);
    return writer;
  }

  consume<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbConsumeOptions,
    handler: (
      batch: readonly YdbConsumedMessage<T>[],
      ctx: YdbConsumeContext,
    ) => void | Promise<void>,
  ): YdbConsumerHandle {
    this.assertOpen();
    // Fail before the SDK reader exists: an invalid bounded-read option would
    // otherwise turn the restart loop into a busy loop.
    validateConsumeOptions(options);
    if (this.raw.usesTransaction())
      throw new Error(
        'Transactional topic readers are not part of the plain consumer.',
      );
    const { from, ...readerOptions } = options.readerOptions ?? {};
    const reader = this.raw.createReader({
      topic: {
        path: topic.path,
        ...(from !== undefined ? { readFrom: from } : {}),
        ...readerOptions,
      },
      consumer: options.consumer,
    });
    let adapted: SdkReaderLike;
    try {
      adapted = adaptPlainReader(reader);
    } catch (error) {
      // The plain reader is owned by the facade; release it right away instead
      // of keeping it open until the facade is closed.
      if ('close' in reader) void reader.close().catch(() => undefined);
      throw error;
    }
    const handle = startPlainConsumer(
      { reader: adapted, connectionName: this.connectionName },
      topic,
      options,
      handler,
    );
    this.registerConsumer(handle);
    return handle;
  }

  /**
   * Starts a consumer whose every delivery is one transaction: the batch is
   * read through a transaction reader, the handler runs inside the same
   * transaction, and the commit advances the offsets.
   *
   * Starting is forbidden inside an already-active transaction: the consumer
   * opens its own transaction per delivery.
   */
  consumeTransactional<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbTransactionalConsumeOptions,
    handler: (
      messages: readonly YdbConsumedMessage<T>[],
      ctx: YdbConsumeContext & { trx: YdbExecutor },
    ) => void | Promise<void>,
  ): YdbConsumerHandle {
    this.assertOpen();
    validateTransactionalConsumeOptions(options);
    if (this.raw.usesTransaction())
      throw new Error(
        'Transactional topic consumer cannot start inside an active ' +
          'transaction: start it outside transactions.',
      );
    const handle = startTransactionalConsumer(
      {
        connectionName: this.connectionName,
        createReader: (readerOptions, operation) => {
          const reader = this.raw.createReader(readerOptions, operation);
          if ('commit' in reader)
            throw new Error(
              'Transactional topic consumer requires an SDK transaction ' +
                'reader.',
            );
          return adaptTxReader(reader);
        },
      },
      topic,
      options,
      handler,
    );
    this.registerConsumer(handle);
    return handle;
  }

  close(): Promise<void> {
    const running = this.closing;
    if (running) return running;
    this.closed = true;
    const closing = this.dispose();
    this.closing = closing;
    const release = (): void => {
      if (this.closing === closing) this.closing = undefined;
    };
    void closing.then(release, release);
    return closing;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * User-held writers keep the default policy: they are drained and closed on
   * shutdown so buffered records are not lost. Writers created by one-shot
   * publish calls are transient: shutdown aborts them so that an in-flight
   * publish keeps ownership of its own flush result.
   */
  private registerWriter<T>(
    writer: PlainTopicWriter<T>,
    transient = false,
  ): void {
    this.writers.add(writer);
    if (transient) this.transientWriters.add(writer);
    const forget = (): void => {
      this.writers.delete(writer);
      this.transientWriters.delete(writer);
    };
    const close = writer.close.bind(writer);
    writer.close = (signal?: AbortSignal) => {
      const closing = close(signal);
      void closing.then(forget, forget);
      return closing;
    };
    const abort = writer.abort.bind(writer);
    writer.abort = (reason?: Error) => {
      const aborting = abort(reason);
      void aborting.then(forget, forget);
      return aborting;
    };
  }

  /**
   * Consumers stay registered until their loop ends: a stop timeout must not
   * drop a still-running consumer, so a later close can retry it.
   */
  private registerConsumer(handle: YdbConsumerHandle): void {
    this.consumers.add(handle);
    void handle.done
      .finally(() => {
        this.consumers.delete(handle);
      })
      .catch(() => undefined);
  }

  /**
   * Stops consumers, releases writer claims, then closes raw SDK resources.
   * Draining is bounded: a slow handler or writer is reported and shutdown
   * continues so that close() cannot deadlock on a handler awaiting close().
   */
  private async dispose(): Promise<void> {
    const errors: unknown[] = [];
    const consumers = [...this.consumers];
    if (consumers.length > 0) {
      const stopping = Promise.all(
        consumers.map(async (handle) => {
          try {
            await handle.stop();
          } catch (error) {
            // The failure is already visible through the handle's statistics
            // and onError; shutdown must not reject because a handler is slow.
            this.warnShutdown(
              `a consumer did not stop gracefully (${errorMessage(error)})`,
            );
          }
        }),
      );
      if (
        !(await settleWithin(
          stopping,
          Math.min(this.shutdownTimeoutMs, CONSUMER_STOP_TIMEOUT_MS),
        ))
      )
        this.warnShutdown(
          'consumers are still stopping after the shutdown timeout',
        );
    }
    const writers = [...this.writers];
    const held = writers.filter((writer) => !this.transientWriters.has(writer));
    const transient = writers.filter((writer) =>
      this.transientWriters.has(writer),
    );
    if (held.length > 0) {
      // Drain, do not abort: a user-held writer may still own buffered records
      // that were never flushed. A drain that misses the deadline is escalated
      // to abort so shutdown stays bounded instead of dropping work silently.
      const deadline = AbortSignal.timeout(this.shutdownTimeoutMs);
      const draining = Promise.all(
        held.map(async (writer) => {
          let drained = false;
          try {
            drained = await settleWithin(
              writer.drain(deadline),
              this.shutdownTimeoutMs,
            );
          } catch (error) {
            errors.push(error);
          }
          if (!drained) {
            this.warnShutdown(
              'a writer was aborted after the drain deadline ' +
                `(${writer.outstanding} outstanding result(s))`,
            );
            try {
              await writer.abort();
            } catch (error) {
              errors.push(error);
            }
            return;
          }
          try {
            await writer.close();
          } catch (error) {
            errors.push(error);
          }
        }),
      );
      if (!(await settleWithin(draining, this.shutdownTimeoutMs)))
        this.warnShutdown(
          'writers are still draining after the shutdown timeout',
        );
    }
    if (transient.length > 0) {
      const aborting = Promise.all(
        transient.map(async (writer) => {
          try {
            // Transient publish writers may still abort: an in-flight publish
            // owns its own flush result and must not have it drained here.
            await writer.abort();
          } catch (error) {
            errors.push(error);
          }
        }),
      );
      if (!(await settleWithin(aborting, this.shutdownTimeoutMs)))
        this.warnShutdown(
          'writers are still aborting after the shutdown timeout',
        );
    }
    try {
      await this.raw.close(AbortSignal.timeout(this.shutdownTimeoutMs));
    } catch (error) {
      // The facade already aggregates per-resource close failures: keep the
      // final aggregate flat instead of nesting one AggregateError in another.
      if (error instanceof AggregateError)
        errors.push(...(error.errors as unknown[]));
      else errors.push(error);
    }
    if (errors.length)
      throw new AggregateError(errors, 'Failed to close topic resources.');
  }

  private warnShutdown(detail: string): void {
    console.warn(
      `[ydb-orm] YdbTopics "${this.connectionName}" shutdown: ${detail}.`,
    );
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('YdbTopics is closed.');
  }
}
