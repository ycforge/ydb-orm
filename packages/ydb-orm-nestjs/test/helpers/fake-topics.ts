import type {
  YdbConsumeContext,
  YdbConsumedMessage,
  YdbConsumerFailure,
  YdbConsumerHandle,
  YdbConsumerStats,
  YdbExecutor,
  YdbTopicDefinition,
  YdbTopics,
  YdbTransactionalConsumeOptions,
} from '@ycforge/ydb-orm';

export type PlainHandler = (
  messages: readonly YdbConsumedMessage<unknown>[],
  ctx: YdbConsumeContext,
) => void | Promise<void>;

export type TransactionalHandler = (
  messages: readonly YdbConsumedMessage<unknown>[],
  ctx: YdbConsumeContext & { trx: YdbExecutor },
) => void | Promise<void>;

export interface RecordedPlainConsume {
  readonly kind: 'plain';
  readonly topic: YdbTopicDefinition<unknown>;
  readonly options: Record<string, any>;
  readonly handler: PlainHandler;
  readonly handle: FakeConsumerHandle;
}

export interface RecordedTransactionalConsume {
  readonly kind: 'transactional';
  readonly topic: YdbTopicDefinition<unknown>;
  readonly options: YdbTransactionalConsumeOptions;
  readonly handler: TransactionalHandler;
  readonly handle: FakeConsumerHandle;
}

export class FakeConsumerHandle implements YdbConsumerHandle {
  readonly started = Promise.resolve();
  readonly stats: YdbConsumerStats;
  readonly done: Promise<void>;
  readonly stopCalls: Array<{ mode?: string; timeoutMs?: number }> = [];
  private resolveDone!: () => void;
  private rejectDone!: (error: unknown) => void;

  constructor(readonly consumer: string) {
    this.stats = {
      state: 'running',
      batches: 0,
      messages: 0,
      deduplicated: 0,
      skipped: 0,
      deadLettered: 0,
      observerErrors: 0,
      failures: 0,
    };
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    void this.done.catch(() => undefined);
  }

  stop(
    options: { mode?: 'drain' | 'abort'; timeoutMs?: number } = {},
  ): Promise<void> {
    this.stopCalls.push(options);
    if (this.stats.state !== 'failed') this.stats.state = 'stopped';
    this.resolveDone();
    return Promise.resolve();
  }

  /** Simulates a terminal core failure (as the core reports it). */
  fail(
    failure: YdbConsumerFailure = {
      phase: 'handler',
      error: new Error(`${this.consumer} failed`),
      connectionName: 'default',
      topicPath: '/local/topic',
      consumer: this.consumer,
      attempt: 1,
      commitCertainty: 'not-applied',
    },
  ): void {
    this.stats.failures++;
    this.stats.lastFailure = failure;
    this.stats.state = 'failed';
    this.rejectDone(
      failure.error instanceof Error
        ? failure.error
        : new Error(String(failure.error)),
    );
  }

  /** Simulates a clean stop initiated by the consumer itself. */
  finish(): void {
    this.stats.state = 'stopped';
    this.resolveDone();
  }
}

export class FakeTopics {
  readonly plain: RecordedPlainConsume[] = [];
  readonly transactional: RecordedTransactionalConsume[] = [];
  failStart?: Error;
  closed = false;

  get handles(): FakeConsumerHandle[] {
    return [...this.plain, ...this.transactional].map((entry) => entry.handle);
  }

  consume(
    topic: YdbTopicDefinition<unknown>,
    options: Record<string, any>,
    handler: PlainHandler,
  ): YdbConsumerHandle {
    if (this.failStart) {
      const error = this.failStart;
      this.failStart = undefined;
      throw error;
    }
    const handle = new FakeConsumerHandle(String(options.consumer));
    this.plain.push({ kind: 'plain', topic, options, handler, handle });
    return handle;
  }

  consumeTransactional(
    topic: YdbTopicDefinition<unknown>,
    options: YdbTransactionalConsumeOptions,
    handler: TransactionalHandler,
  ): YdbConsumerHandle {
    if (this.failStart) {
      const error = this.failStart;
      this.failStart = undefined;
      throw error;
    }
    const handle = new FakeConsumerHandle(options.consumer);
    this.transactional.push({
      kind: 'transactional',
      topic,
      options,
      handler,
      handle,
    });
    return handle;
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

/** Narrow view accepted where YdbTopics is expected. */
export function asTopics(fake: FakeTopics): YdbTopics {
  return fake as unknown as YdbTopics;
}
