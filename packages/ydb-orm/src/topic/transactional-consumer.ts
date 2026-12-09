import { getNativeTransaction } from '../core/native-transaction.js';
import type { YdbExecutor } from '../core/interfaces.js';
import type { YdbRetryPolicyInput } from '../core/retry.js';
import type { YdbTransactionManager } from '../transaction/transaction.manager.js';
import type { TopicReaderOptions } from '@ydbjs/topic/reader';
import {
  DEFAULT_CONSUME_BATCH_SIZE,
  TopicConsumerError,
  decodeBatch,
  validateInvalidMessageOptions,
  type SdkMessageLike,
  type SdkTxReaderLike,
  type YdbConsumeContext,
  type YdbConsumeOptions,
  type YdbConsumedMessage,
  type YdbConsumerFailure,
  type YdbConsumerHandle,
  type YdbConsumerStats,
  type YdbInvalidMessage,
} from './consumer.js';
import type { YdbTopicDefinition } from './topic-definition.js';

/** Upper bound of one transactional delivery (bounded transaction size/time). */
export const MAX_TRANSACTIONAL_BATCH_SIZE = 100;
/** Default per-attempt transaction timeout, milliseconds. */
export const DEFAULT_TRANSACTIONAL_TIMEOUT_MS = 5000;
/** Default pause after an empty transactional window, milliseconds. */
export const DEFAULT_TRANSACTIONAL_IDLE_BACKOFF_MS = 250;
/**
 * Internal read window of one transactional delivery, milliseconds.
 *
 * The public `waitMs` option must be 0 (the read holds the session), but the
 * SDK maps `waitMs: 0` to a 60-second window (`readLegacy`: `waitMs === 0 ? 60_000
 * : ...`). Passing 0 to the reader would make the attempt timeout the only bound
 * and turn every idle delivery into a full `timeout` wait, so the loop uses a
 * short explicit window and applies its own non-transactional idle backoff.
 */
export const TRANSACTIONAL_READ_WINDOW_MS = 100;

export interface YdbTransactionalConsumeOptions {
  consumer: string;
  /** Required: the transactional manager that opens the deliveries. */
  transactions: YdbTransactionManager;
  /** Default 1, maximum 100. */
  batchSize?: number;
  /** Must be 0: reading inside a transaction holds the session. */
  waitMs?: number;
  isolation?: 'serializableReadWrite';
  /** Per-attempt timeout in milliseconds. Default 5000. */
  timeout?: number;
  /** ORM retry policy (#27) for the transaction body. Default { maxAttempts: 3 }. */
  retry?: YdbRetryPolicyInput;
  /** Default true: the SDK may replay the transaction body. */
  idempotent?: boolean;
  /**
   * Behavior on an invalid message (codec/schema). Default 'throw'. With
   * 'dead-letter' the hook runs inside the delivery transaction: its write and
   * the offsets commit or roll back together (through ambient transactions) or
   * the write is a separate best-effort call (at-least-once, may duplicate on
   * a retried transaction body).
   */
  onInvalidMessage?: YdbConsumeOptions['onInvalidMessage'];
  /** Required by 'dead-letter'; runs inside the delivery transaction. */
  deadLetterInvalid?: (invalid: YdbInvalidMessage) => void | Promise<void>;
  onError?: (failure: YdbConsumerFailure) => void;
  onIdle?: () => void;
  /** Non-transactional pause after an empty window. Default 250 ms. */
  transactionalIdleBackoffMs?: number;
  readerOptions?: YdbConsumeOptions['readerOptions'];
  /** Not supported: the transaction commit is the only commit unit. */
  partialFailure?: 'per-partition';
}

export interface TransactionalConsumerDeps {
  createReader: (
    options: TopicReaderOptions,
    operation: { trx: YdbExecutor },
  ) => SdkTxReaderLike;
  connectionName: string;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Fail-fast validation of the transactional delivery options: an invalid
 * value would otherwise surface only after a transaction was opened.
 */
export function validateTransactionalConsumeOptions(
  options: YdbTransactionalConsumeOptions,
): void {
  const name = options.consumer;
  if (
    options.transactions === undefined ||
    typeof options.transactions?.runInTransaction !== 'function'
  ) {
    throw new TypeError(
      `Transactional topic consumer "${name}": options.transactions is required.`,
    );
  }
  if (
    options.batchSize !== undefined &&
    (!Number.isInteger(options.batchSize) || options.batchSize < 1)
  ) {
    throw new RangeError(
      `Transactional topic consumer "${name}": batchSize must be a positive ` +
        `integer, got: ${String(options.batchSize)}.`,
    );
  }
  if (
    options.batchSize !== undefined &&
    options.batchSize > MAX_TRANSACTIONAL_BATCH_SIZE
  ) {
    throw new RangeError(
      `Transactional topic consumer "${name}": batchSize ` +
        `${MAX_TRANSACTIONAL_BATCH_SIZE} is the maximum; YDB transactions are ` +
        'bounded in time and size.',
    );
  }
  if (options.waitMs !== undefined && !isNonNegativeInteger(options.waitMs)) {
    throw new RangeError(
      `Transactional topic consumer "${name}": waitMs must be an integer ` +
        `between 0 and 0, got: ${String(options.waitMs)}.`,
    );
  }
  if (options.waitMs !== undefined && options.waitMs > 0) {
    throw new RangeError(
      `Transactional topic consumer "${name}": waitMs must be 0 — reading ` +
        'inside a transaction holds the session; use the idle backoff instead.',
    );
  }
  if (
    options.isolation !== undefined &&
    options.isolation !== 'serializableReadWrite'
  ) {
    throw new RangeError(
      `Transactional topic consumer "${name}": transactions require ` +
        'serializableReadWrite isolation.',
    );
  }
  if (
    options.timeout !== undefined &&
    (typeof options.timeout !== 'number' ||
      !Number.isFinite(options.timeout) ||
      options.timeout <= 0)
  ) {
    throw new RangeError(
      `Transactional topic consumer "${name}": timeout must be a positive ` +
        `number of milliseconds, got: ${String(options.timeout)}.`,
    );
  }
  if (
    options.transactionalIdleBackoffMs !== undefined &&
    !isNonNegativeInteger(options.transactionalIdleBackoffMs)
  ) {
    throw new RangeError(
      `Transactional topic consumer "${name}": transactionalIdleBackoffMs ` +
        `must be a non-negative integer, got: ` +
        `${String(options.transactionalIdleBackoffMs)}.`,
    );
  }
  if (options.partialFailure !== undefined) {
    throw new Error(
      `Transactional topic consumer "${name}": partialFailure is not ` +
        'supported — a transaction has a single commit unit.',
    );
  }
  validateInvalidMessageOptions(options);
}

/**
 * Resolves after exactly one read window. The SDK reader is an endless async
 * iterator: it only ends when the reader closes or the signal aborts, so a
 * `for await` loop without a break would never finish inside a transaction.
 *
 * One yielded batch is the window: an empty batch is a valid idle window, a
 * non-empty one carries at most `limit` messages. The loop always breaks after
 * the first batch (and therefore also when the limit is reached); `for await`
 * closes the iterator on break. Closing the transaction reader releases the
 * flow-control credit for messages pulled but not delivered; the next reader
 * re-reads that tail.
 */
async function readWindow(
  reader: SdkTxReaderLike,
  options: { limit: number; signal: AbortSignal },
): Promise<SdkMessageLike[]> {
  const messages: SdkMessageLike[] = [];
  for await (const batch of reader.read({
    limit: options.limit,
    // Not 0: the SDK interprets waitMs: 0 as a 60-second window, which would
    // let the attempt timeout (not this window) finish every idle delivery.
    waitMs: TRANSACTIONAL_READ_WINDOW_MS,
    signal: options.signal,
  })) {
    messages.push(...batch);
    // The first batch IS the window: an empty batch is a valid idle window,
    // and a non-empty one already carries at most `limit` messages (the SDK
    // enforces the limit). Never pull a second batch — the iterator is endless.
    break;
  }
  return messages;
}

/** Abortable pause; resolves early (cleanly) when the signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) {
      resolve();
      return;
    }
    let finished = false;
    const done = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Detects a transaction-level failure (commit outcome is unknown). */
function isTransactionFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    const message =
      typeof current === 'object' && current !== null
        ? (current as { message?: unknown }).message
        : undefined;
    if (
      typeof message === 'string' &&
      message.startsWith('Transaction failed.')
    )
      return true;
    current =
      typeof current === 'object' && current !== null
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

interface DeliveryOutcome {
  messages: number;
  skipped: number;
  deadLettered: number;
  deduplicated: number;
  counted: boolean;
}

/**
 * Starts a consumer whose every delivery is one YDB transaction: the batch is
 * read through a transaction reader, the handler runs in the same transaction
 * and the commit of the transaction advances the offsets.
 *
 * SDK resources (transaction reader and writer) are owned by the transaction;
 * the loop never closes or tracks them.
 */
export function startTransactionalConsumer<T>(
  deps: TransactionalConsumerDeps,
  topic: YdbTopicDefinition<T>,
  options: YdbTransactionalConsumeOptions,
  handler: (
    messages: readonly YdbConsumedMessage<T>[],
    ctx: YdbConsumeContext & { trx: YdbExecutor },
  ) => void | Promise<void>,
): YdbConsumerHandle {
  validateTransactionalConsumeOptions(options);
  const transactions = options.transactions;
  const controller = new AbortController();
  const stats: YdbConsumerStats = {
    state: 'starting',
    batches: 0,
    messages: 0,
    deduplicated: 0,
    skipped: 0,
    deadLettered: 0,
    observerErrors: 0,
    failures: 0,
  };
  const mergedSignal = controller.signal;
  const batchSize = options.batchSize ?? DEFAULT_CONSUME_BATCH_SIZE;
  const timeout = options.timeout ?? DEFAULT_TRANSACTIONAL_TIMEOUT_MS;
  const retry = options.retry ?? { maxAttempts: 3 };
  const idempotent = options.idempotent ?? true;
  const idleBackoffMs =
    options.transactionalIdleBackoffMs ?? DEFAULT_TRANSACTIONAL_IDLE_BACKOFF_MS;
  const { from, ...readerOptions } = options.readerOptions ?? {};
  const readerTopic = {
    path: topic.path,
    ...(from !== undefined ? { readFrom: from } : {}),
    ...readerOptions,
  };

  let stopRequested = false;
  let busy = false;
  let stopping: Promise<void> | undefined;
  const started = Promise.resolve();
  stats.state = 'running';

  const notify = (failure: YdbConsumerFailure): void => {
    stats.failures++;
    stats.lastFailure = failure;
    if (!options.onError) return;
    try {
      options.onError(failure);
    } catch {
      stats.observerErrors++;
    }
  };

  const countCommitted = (outcome: DeliveryOutcome): void => {
    if (
      outcome.messages === 0 &&
      outcome.skipped === 0 &&
      outcome.deadLettered === 0
    )
      return;
    stats.batches++;
    stats.messages += outcome.messages;
    stats.deduplicated += outcome.deduplicated;
    stats.skipped += outcome.skipped;
    stats.deadLettered += outcome.deadLettered;
    stats.lastSuccessAt = new Date();
  };

  const failureFor = (error: unknown): YdbConsumerFailure => {
    const base = {
      connectionName: deps.connectionName,
      topicPath: topic.path,
      consumer: options.consumer,
      attempt: 1,
    };
    if (error instanceof TopicConsumerError) {
      return {
        ...base,
        phase: error.phase,
        error,
        commitCertainty: 'not-applied',
        ...(error.offsets !== undefined ? { offsets: error.offsets } : {}),
      };
    }
    // A genuine transaction/commit failure is reported as `commit` (the commit
    // outcome may be unknown); everything else surfaced from the transaction
    // body (a read timeout, a reader error) is a `read` failure.
    const transactionFailure = isTransactionFailure(error);
    return {
      ...base,
      phase: transactionFailure ? 'commit' : 'read',
      error,
      commitCertainty: transactionFailure ? 'unknown' : 'not-applied',
    };
  };

  const main = async (): Promise<void> => {
    let failed = false;
    try {
      if (mergedSignal.aborted) return;
      while (!stopRequested && !mergedSignal.aborted) {
        let outcome: DeliveryOutcome;
        try {
          outcome = await transactions.runInTransaction(
            async (trx, txSignal) => {
              const reader = deps.createReader(
                {
                  topic: { ...readerTopic },
                  consumer: options.consumer,
                },
                { trx },
              );
              // Cancel the read on either the consumer stop or the attempt
              // deadline: the SDK signal is per attempt, the consumer owns its
              // own lifetime.
              const signal = txSignal
                ? AbortSignal.any([mergedSignal, txSignal])
                : mergedSignal;
              const sdkMessages = await readWindow(reader, {
                limit: batchSize,
                signal,
              });
              // Never hand the handler an already-aborted signal: the attempt
              // or the consumer was cancelled between the read and dispatch.
              if (signal.aborted) {
                throw signal.reason instanceof Error
                  ? signal.reason
                  : new Error('Consumer aborted.');
              }
              const decoded = decodeBatch(
                sdkMessages,
                topic,
                options.onInvalidMessage,
              );
              if (decoded.messages.length > 0) {
                busy = true;
                try {
                  await handler(decoded.messages, {
                    connectionName: deps.connectionName,
                    topicPath: topic.path,
                    consumer: options.consumer,
                    attempt: 1,
                    signal,
                    trx,
                  });
                } catch (error) {
                  throw new TopicConsumerError(
                    'handler',
                    'Topic handler failed.',
                    error,
                  );
                } finally {
                  busy = false;
                }
              }
              // The hook shares the delivery transaction: with ambient
              // transactions a DLQ write joins it and commits/rolls back with
              // the offsets. It runs only after the handler succeeded.
              if (decoded.invalid.length > 0) {
                const deadLetter = options.deadLetterInvalid;
                if (deadLetter !== undefined) {
                  for (const invalid of decoded.invalid) {
                    try {
                      await deadLetter(invalid);
                    } catch (error) {
                      throw new TopicConsumerError(
                        invalid.phase,
                        'Topic dead-letter hook failed for ' +
                          `${invalid.topicPath}:${invalid.partitionId}:` +
                          `${invalid.offset}.`,
                        error,
                        [
                          {
                            topicPath: invalid.topicPath,
                            partitionId: invalid.partitionId,
                            first: invalid.offset,
                            last: invalid.offset,
                          },
                        ],
                      );
                    }
                  }
                }
              }
              const delivery: DeliveryOutcome = {
                messages: decoded.messages.length,
                skipped: decoded.skipped,
                deadLettered: decoded.invalid.length,
                deduplicated: decoded.deduplicated,
                counted: false,
              };
              // Counters describe committed work: increment only after the
              // transaction actually commits. Without a native binding the
              // counters fall back to the post-commit path below.
              try {
                const native = getNativeTransaction(trx);
                native.onCommit(() => {
                  delivery.counted = true;
                  countCommitted(delivery);
                });
              } catch {
                // The transaction did not expose a native binding.
              }
              return delivery;
            },
            {
              isolation: 'serializableReadWrite',
              timeout,
              retry,
              idempotent,
              signal: mergedSignal,
            },
          );
        } catch (error) {
          // A stop request aborts the in-flight transaction; that cancellation
          // is a clean termination. Real failures (including handler errors)
          // stay terminal even while draining.
          if (
            !(error instanceof TopicConsumerError) &&
            (stopRequested || mergedSignal.aborted)
          )
            return;
          failed = true;
          notify(failureFor(error));
          throw error;
        }

        if (!outcome.counted) countCommitted(outcome);
        if (stopRequested || mergedSignal.aborted) return;
        if (outcome.messages === 0) {
          if (options.onIdle) {
            try {
              options.onIdle();
            } catch {
              stats.observerErrors++;
            }
          }
          await sleep(idleBackoffMs, mergedSignal);
        }
      }
    } finally {
      stats.state = failed ? 'failed' : 'stopped';
    }
  };

  const done = main();
  void done.catch(() => undefined);

  return {
    started,
    done,
    stats,
    stop(stopOptions = {}) {
      if (stopping) return stopping;
      if (stats.state === 'stopped' || stats.state === 'failed')
        return done.catch(() => undefined);
      stopRequested = true;
      stats.state = 'stopping';
      if (stopOptions.mode === 'abort' || !busy) controller.abort();
      const timeoutMs = stopOptions.timeoutMs ?? 30_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Consumer stop timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      });
      const attempt = Promise.race([
        done.catch(() => undefined),
        deadline,
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      stopping = attempt.catch((error: unknown) => {
        stopping = undefined;
        throw error;
      });
      return stopping;
    },
  };
}
