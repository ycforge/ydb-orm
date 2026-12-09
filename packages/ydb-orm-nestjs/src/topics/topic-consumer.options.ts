import type {
  YdbConsumedMessage,
  YdbConsumeContext,
  YdbConsumeOptions,
  YdbConsumerFailure,
  YdbConsumerHandle,
  YdbConsumerStats,
  YdbExecutor,
  YdbInvalidMessage,
  YdbRetryPolicyInput,
} from '@ycforge/ydb-orm';

/** Event name on a consumer class (@OnTopicEvent). */
export type YdbTopicConsumerEventName = 'started' | 'idle' | 'error' | 'stop';
/** Event name on a connection-level listener. */
export type YdbTopicListenerEventName =
  'consumer-started' | 'consumer-stopped' | 'consumer-failed';

/**
 * Restart policy of one logical consumer (NestJS-owned lifecycle). A consumer
 * that fails terminally is restarted with exponential backoff until
 * `maxAttempts` consecutive attempts are exhausted; then the circuit breaker
 * opens (`failed`) until a manual `manager.start()`.
 */
export interface YdbConsumerRestartOptions {
  /** Attempts before the circuit breaker opens. Default 5; 0 disables restarts. */
  maxAttempts?: number;
  /** Base backoff. Default 500 ms. */
  backoffMs?: number;
  /** Backoff ceiling. Default 30_000 ms. */
  maxBackoffMs?: number;
  /** Stable run time that resets attempts. Default 60_000 ms. */
  resetAfterMs?: number;
}

export interface YdbTopicConsumerOptions {
  /**
   * Consumer name (the required core `YdbConsumeOptions.consumer`). Defaults
   * to the class name. Unique within one configuration.
   */
  consumer?: string;
  /**
   * Configuration name (#199). Defaults to the second argument of
   * YdbTopicsModule.forFeature; an option lets one service consume topics of
   * two configurations.
   */
  connection?: string;
  /**
   * Raw mode: the decorator's first argument is an absolute topic path and the
   * handler receives value = Uint8Array (no codec/schema).
   */
  raw?: boolean;
  /**
   * Transactional consumer: a batch is read and handled inside one
   * runInTransaction, and the offsets are committed by that transaction.
   */
  transactional?: boolean;
  /**
   * Read batch size. Single delivery always uses batchSize = 1; the batch mode
   * defaults to the core value (1). Transactional mode is capped at 100.
   */
  batchSize?: number;
  /**
   * Read window in milliseconds. Single/batch mode defaults to the core value
   * (1000). Transactional mode requires 0.
   */
  waitMs?: number;
  /** Do not start on bootstrap; start explicitly with manager.start(). */
  manualRegistration?: boolean;
  /**
   * Behavior on an invalid message (codec/schema). Default 'throw'.
   *
   * - 'throw' — the consumer fails terminally and nothing commits.
   * - 'skip' — the message is dropped and the offset advances with the batch.
   * - 'dead-letter' — `deadLetterInvalid` runs before the commit; the batch
   *   commits only after the handler and every hook call succeed.
   */
  onInvalidMessage?: 'throw' | 'skip' | 'dead-letter';
  /**
   * Dead-letter hook for an undecodable/unvalidatable message. Runs before the
   * batch commit; a rejection prevents the commit and fails the delivery with
   * the message phase, its offset and `commitCertainty: 'not-applied'`.
   *
   * A hook failure is wrapped twice: the core returns a `TopicConsumerError`
   * (`phase` = message phase, core message) whose `cause` is this manager's
   * deterministic `Topic consumer "<name>" deadLetterInvalid failed for ...`
   * error, whose own `cause` is the hook error.
   *
   * Required by `onInvalidMessage: 'dead-letter'`. For a transactional
   * consumer the hook runs inside the delivery transaction: a DLQ write joins
   * it only with ambient transactions enabled.
   */
  deadLetterInvalid?(
    invalid: YdbInvalidMessage,
    failure: YdbConsumerFailure,
  ): void | Promise<void>;
  /** Error policy. Default 'log'. */
  onError?: 'log' | 'stop' | ((failure: YdbConsumerFailure) => void);
  /**
   * Dead-letter hook: called on a terminal 'handler' phase failure with the
   * decoded batch. It does not swallow the failure and does not commit.
   */
  deadLetter?(
    messages: readonly YdbConsumedMessage<unknown>[],
    failure: YdbConsumerFailure,
  ): void | Promise<void>;
  /**
   * Batch handlers only: a commit failure of one partition is not terminal for
   * the other partitions of the batch (the only honest partial form — YDB
   * commits offsets as independent per-partition watermarks).
   */
  partialFailure?: 'per-partition';
  /** Forwards the core readerOptions (from/maxLag/partitionIds). */
  readerOptions?: YdbConsumeOptions['readerOptions'];
  /**
   * Restart policy of this logical consumer. Default: enabled with
   * `{ maxAttempts: 5, backoffMs: 500, maxBackoffMs: 30_000, resetAfterMs:
   * 60_000 }`. `false` (or `maxAttempts: 0`) fails the consumer immediately.
   */
  restart?: YdbConsumerRestartOptions | false;
  /**
   * Readiness: a `failed` (circuit breaker open) critical consumer is counted
   * in `healthSummary().criticalDown`. A transient `restarting` state never
   * flaps readiness.
   */
  critical?: boolean;
  // ---- transactional: true only ----
  /** Transaction isolation. The only allowed value is 'serializableReadWrite'. */
  isolation?: 'serializableReadWrite';
  /** Per-attempt transaction timeout in milliseconds. Default 5000. */
  timeout?: number;
  /** ORM retry policy (#27) for the transaction body. Default { maxAttempts: 3 }. */
  retry?: YdbRetryPolicyInput;
  /** Non-transactional pause after an empty transactional window. Default 250ms. */
  transactionalIdleBackoffMs?: number;
}

export type YdbTopicMessageHandler<T> = (
  msg: YdbConsumedMessage<T>,
  ctx: YdbConsumeContext & { trx?: YdbExecutor },
) => void | Promise<void>;

export type YdbTopicBatchHandler<T> = (
  messages: readonly YdbConsumedMessage<T>[],
  ctx: YdbConsumeContext & { trx?: YdbExecutor },
) => void | Promise<void>;

/** Payload of a connection-level listener event. */
export interface YdbTopicConsumerEvent {
  readonly connectionName: string;
  readonly consumer: string;
  readonly topicPath: string;
  /** Present once a handle exists (absent on a bootstrap start failure). */
  readonly handle?: YdbConsumerHandle;
  /** Only for consumer-failed. */
  readonly failure?: YdbConsumerFailure;
  readonly stats?: Readonly<YdbConsumerStats>;
}
