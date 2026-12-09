import type { YdbTopicDefinition } from './topic-definition.js';
import { validateTopicValue } from './topic-definition.js';

export interface YdbConsumedMessage<T> {
  readonly value: T;
  readonly topicPath: string;
  readonly partitionId: bigint;
  readonly offset: bigint;
  readonly producer: string;
  readonly seqNo: bigint;
  readonly createdAt?: Date;
  readonly metadata: Readonly<Record<string, Uint8Array>>;
  readonly messageId: string;
}

export interface YdbConsumeContext {
  connectionName: string;
  topicPath: string;
  consumer: string;
  attempt: number;
  signal: AbortSignal;
}

/** Handler delivery is deduplicated within a batch only, not across batches. */
export interface YdbConsumeOptions {
  consumer: string;
  batchSize?: number;
  waitMs?: number;
  signal?: AbortSignal;
  onInvalidMessage?: 'throw' | 'skip';
  onError?: (failure: YdbConsumerFailure) => void;
  /** Called when a read window completes without data; observer errors are counted. */
  onIdle?: () => void;
  /**
   * Batch handlers only: a commit failure of one partition is not terminal for
   * the other partitions of the batch. YDB commits offsets as independent
   * per-partition watermarks, so this is the only honest partial form.
   */
  partialFailure?: 'per-partition';
  readerOptions?: {
    from?: Date | number;
    maxLag?: number;
    partitionIds?: bigint[];
  };
}

export interface YdbConsumerFailure {
  phase:
    | 'read'
    | 'decode'
    | 'validate'
    | 'handler'
    | 'offset-staging'
    | 'commit'
    | 'cleanup';
  error: unknown;
  connectionName: string;
  topicPath: string;
  consumer: string;
  attempt: number;
  offsets?: ReadonlyArray<{
    topicPath: string;
    partitionId: bigint;
    first: bigint;
    last: bigint;
  }>;
  commitCertainty?: 'not-applied' | 'applied' | 'unknown';
}

export interface YdbConsumerStats {
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  batches: number;
  messages: number;
  deduplicated: number;
  skipped: number;
  observerErrors: number;
  failures: number;
  lastSuccessAt?: Date;
  lastFailure?: YdbConsumerFailure;
}

export interface YdbConsumerHandle {
  readonly started: Promise<void>;
  readonly done: Promise<void>;
  stop(options?: {
    mode?: 'drain' | 'abort';
    timeoutMs?: number;
  }): Promise<void>;
  readonly stats: Readonly<YdbConsumerStats>;
}

export class TopicConsumerError extends Error {
  constructor(
    readonly phase: YdbConsumerFailure['phase'],
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'TopicConsumerError';
  }
}

export interface SdkMessageLike {
  partitionSession: WeakRef<{ partitionId: bigint; topicPath: string }>;
  offset?: bigint;
  producer: string;
  seqNo: bigint;
  createdAt?: Date;
  metadataItems?: Record<string, Uint8Array>;
  payload: Uint8Array;
}

export interface SdkReaderLike {
  read(options: {
    limit?: number;
    waitMs?: number;
    signal?: AbortSignal;
  }): AsyncIterable<SdkMessageLike[]>;
  commit(messages: readonly SdkMessageLike[]): Promise<void>;
  close(): Promise<void>;
}

/**
 * Async-iterable reader surface of a transactional topic read. There is no
 * commit/close: the SDK transaction owns the reader and its offset staging.
 */
export interface SdkTxReaderLike {
  read(options: {
    limit?: number;
    waitMs?: number;
    signal?: AbortSignal;
  }): AsyncIterable<readonly SdkMessageLike[]>;
}

type PartitionSession = NonNullable<
  ReturnType<SdkMessageLike['partitionSession']['deref']>
>;

export const DEFAULT_CONSUME_BATCH_SIZE = 1;
export const DEFAULT_CONSUME_WAIT_MS = 1000;
// A longer waitMs is indistinguishable from a stalled consumer; keep the value
// inside a range that is safe for Node timers.
export const MAX_CONSUME_WAIT_MS = 300_000;

/**
 * Validates the bounded-read options before any SDK resource is created.
 * `limit: -1` completes immediately and `limit: 0` means unlimited in the SDK,
 * so a non-positive batch size would turn the restart loop into a busy loop.
 */
export function validateConsumeOptions(options: YdbConsumeOptions): void {
  const { batchSize, waitMs } = options;
  if (
    batchSize !== undefined &&
    (!Number.isInteger(batchSize) || batchSize < 1)
  ) {
    throw new RangeError(
      `batchSize must be a positive integer, got: ${String(batchSize)}`,
    );
  }
  if (
    waitMs !== undefined &&
    (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_CONSUME_WAIT_MS)
  ) {
    throw new RangeError(
      'waitMs must be an integer between 0 and ' +
        `${MAX_CONSUME_WAIT_MS}, got: ${String(waitMs)}`,
    );
  }
}

interface CommitOutcome {
  partitionId: bigint;
  first: bigint;
  last: bigint;
  outcome: 'confirmed' | 'unknown';
}

class SessionCommitError extends TopicConsumerError {
  declare readonly cause: {
    cause: unknown;
    outcomes: readonly CommitOutcome[];
  };

  constructor(cause: unknown, outcomes: readonly CommitOutcome[]) {
    super('commit', 'Failed to commit topic offsets.', { cause, outcomes });
  }
}

interface SessionCommitResult {
  readonly outcomes: readonly CommitOutcome[];
  /**
   * Present when some partition failed and partialFailure kept the loop alive.
   * `cause.outcomes` carries every partition outcome (confirmed and unknown),
   * so all failed partitions are listed, not only the last one.
   */
  readonly failure?: SessionCommitError;
}

async function commitBySession(
  reader: SdkReaderLike,
  batch: readonly SdkMessageLike[],
  partialFailure = false,
): Promise<SessionCommitResult> {
  // Deduplicate per partition session by offset and keep the original SDK
  // message objects: the real SDK rejects a duplicate offset in one commit.
  const groups = new Map<PartitionSession, Map<bigint, SdkMessageLike>>();
  for (const message of batch) {
    const session = message.partitionSession.deref();
    if (!session || message.offset === undefined) {
      throw new TopicConsumerError(
        'read',
        'Message has no offset or partition session at commit.',
      );
    }
    let group = groups.get(session);
    if (group === undefined) {
      group = new Map<bigint, SdkMessageLike>();
      groups.set(session, group);
    }
    if (!group.has(message.offset)) group.set(message.offset, message);
  }

  const outcomes: CommitOutcome[] = [];
  const failures: unknown[] = [];
  for (const [session, byOffset] of groups) {
    const group = [...byOffset.values()].sort((a, b) =>
      Number(a.offset! - b.offset!),
    );
    const coordinates = {
      partitionId: session.partitionId,
      first: group[0].offset!,
      last: group[group.length - 1].offset!,
    };
    try {
      await reader.commit(group);
      outcomes.push({ ...coordinates, outcome: 'confirmed' });
    } catch (error) {
      outcomes.push({ ...coordinates, outcome: 'unknown' });
      if (!partialFailure) throw new SessionCommitError(error, outcomes);
      // Independent partitions: the other partitions of this batch can still
      // be committed; the unknown one may be redelivered (at-least-once).
      failures.push(error);
    }
  }
  if (failures.length === 0) return { outcomes };
  // Keep every underlying commit error, while the outcome list stays complete.
  const primary =
    failures.length === 1
      ? failures[0]
      : new AggregateError(failures, 'Failed to commit topic offsets.');
  return { outcomes, failure: new SessionCommitError(primary, outcomes) };
}

/**
 * Decodes and validates one SDK batch. Exported for the transactional consumer
 * (same delivery contract); not part of the package public API.
 */
export function decodeBatch<T>(
  batch: readonly SdkMessageLike[],
  topic: YdbTopicDefinition<T>,
  policy: YdbConsumeOptions['onInvalidMessage'],
): {
  messages: YdbConsumedMessage<T>[];
  skipped: number;
  deduplicated: number;
  /** Counts per partition, used to score a partial commit accurately. */
  perPartition: Map<
    bigint,
    { messages: number; skipped: number; deduplicated: number }
  >;
} {
  const decoded: YdbConsumedMessage<T>[] = [];
  const seen = new Set<string>();
  const perPartition = new Map<
    bigint,
    { messages: number; skipped: number; deduplicated: number }
  >();
  const tally = (partitionId: bigint) => {
    let entry = perPartition.get(partitionId);
    if (entry === undefined) {
      entry = { messages: 0, skipped: 0, deduplicated: 0 };
      perPartition.set(partitionId, entry);
    }
    return entry;
  };
  let skipped = 0;
  let deduplicated = 0;
  for (const raw of batch) {
    const session = raw.partitionSession.deref();
    if (!session || raw.offset === undefined) {
      throw new TopicConsumerError(
        'read',
        'Message has no offset or partition session.',
      );
    }
    let value: T;
    let phase: 'decode' | 'validate' = 'decode';
    try {
      value = topic.codec.decode(raw.payload);
      if (topic.schema) {
        phase = 'validate';
        value = validateTopicValue(topic.schema, value);
      }
    } catch (error) {
      if (policy === 'skip') {
        skipped++;
        tally(session.partitionId).skipped++;
        continue;
      }
      throw new TopicConsumerError(
        phase,
        'Failed to decode or validate a topic message.',
        error,
      );
    }
    const key = `${session.partitionId}:${raw.offset}`;
    if (seen.has(key)) {
      deduplicated++;
      tally(session.partitionId).deduplicated++;
      continue;
    }
    seen.add(key);
    tally(session.partitionId).messages++;
    decoded.push({
      value,
      // The SDK session path is DB-relative; the definition path is absolute.
      topicPath: topic.path,
      partitionId: session.partitionId,
      offset: raw.offset,
      producer: raw.producer,
      seqNo: raw.seqNo,
      ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
      metadata: raw.metadataItems ?? {},
      messageId: `${topic.path}:${key}`,
    });
  }
  return { messages: decoded, skipped, deduplicated, perPartition };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Consumer aborted.');
}

/**
 * Pulls the next reader step with cancellation scoped to that single read: the
 * signal is checked before pulling (so no new read starts after abort) and the
 * abort listener is removed as soon as the read settles.
 */
function readNext(
  iterator: AsyncIterator<SdkMessageLike[]>,
  signal: AbortSignal,
): Promise<IteratorResult<SdkMessageLike[]>> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  const pull = iterator.next();
  return new Promise<IteratorResult<SdkMessageLike[]>>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    pull.then(
      (step) => {
        signal.removeEventListener('abort', onAbort);
        resolve(step);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(
          error instanceof Error
            ? error
            : new Error('Topic reader failed.', { cause: error }),
        );
      },
    );
  });
}

export function startPlainConsumer<T>(
  deps: { reader: SdkReaderLike; connectionName: string },
  topic: YdbTopicDefinition<T>,
  options: YdbConsumeOptions,
  handler: (
    batch: readonly YdbConsumedMessage<T>[],
    ctx: YdbConsumeContext,
  ) => void | Promise<void>,
): YdbConsumerHandle {
  validateConsumeOptions(options);
  const controller = new AbortController();
  const stats: YdbConsumerStats = {
    state: 'starting',
    batches: 0,
    messages: 0,
    deduplicated: 0,
    skipped: 0,
    observerErrors: 0,
    failures: 0,
  };
  const mergedSignal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const batchSize = options.batchSize ?? DEFAULT_CONSUME_BATCH_SIZE;
  const waitMs = options.waitMs ?? DEFAULT_CONSUME_WAIT_MS;
  const ctx: YdbConsumeContext = {
    connectionName: deps.connectionName,
    topicPath: topic.path,
    consumer: options.consumer,
    attempt: 1,
    signal: mergedSignal,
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

  const reportIdle = (): void => {
    if (!options.onIdle) return;
    try {
      options.onIdle();
    } catch {
      // An observer callback must never break the read loop.
      stats.observerErrors++;
    }
  };

  const main = async (): Promise<void> => {
    let iterator: AsyncIterator<SdkMessageLike[]> | undefined;
    let failed = false;
    try {
      // A signal that is already aborted must end the consumer cleanly instead
      // of surfacing reader setup as a failure.
      if (mergedSignal.aborted) return;
      // A bounded reader (limit messages or one waitMs window) completes after
      // every window. A normal completion means "no more data right now", so a
      // fresh read is started; only a reader failure stays terminal.
      outer: while (!stopRequested && !mergedSignal.aborted) {
        iterator = deps.reader
          .read({
            limit: batchSize,
            waitMs,
            signal: mergedSignal,
          })
          [Symbol.asyncIterator]();
        let yieldedData = false;
        let idleReported = false;
        for (;;) {
          let step: IteratorResult<SdkMessageLike[]>;
          try {
            step = await readNext(iterator, mergedSignal);
          } catch (error) {
            // Cancellation is suppressed only at the read boundary; everything
            // that fails while a batch is in flight stays observable.
            if (stopRequested || mergedSignal.aborted) return;
            throw error;
          }
          if (step.done) {
            // A bounded read (limit reached or one waitMs window elapsed) ends
            // normally when it produced nothing; restart it. Yield to the
            // macrotask queue first so an immediate empty completion cannot
            // starve the timers that run stop() and its timeout.
            if (!yieldedData) {
              if (!idleReported) {
                reportIdle();
                idleReported = true;
              }
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            continue outer;
          }
          if (stopRequested || mergedSignal.aborted) break outer;
          const sdkBatch = step.value;
          if (sdkBatch.length === 0) {
            // The real SDK reports an idle window as an empty batch and keeps
            // the iterator open; report it once per read window. Yield to the
            // macrotask queue so an endlessly immediate empty batch cannot
            // starve stop() and its deadline.
            // Each empty batch is its own idle window; a following `done` for
            // the same window is suppressed by `idleReported`.
            reportIdle();
            idleReported = true;
            await new Promise<void>((resolve) => setImmediate(resolve));
            continue;
          }
          yieldedData = true;
          stats.batches++;
          const {
            messages: batch,
            skipped,
            deduplicated,
            perPartition,
          } = decodeBatch(sdkBatch, topic, options.onInvalidMessage);
          busy = true;
          try {
            if (batch.length > 0) {
              try {
                await handler(batch, ctx);
              } catch (error) {
                throw new TopicConsumerError(
                  'handler',
                  'Topic handler failed.',
                  error,
                );
              }
            }
            const commit = await commitBySession(
              deps.reader,
              sdkBatch,
              options.partialFailure === 'per-partition',
            );
            if (commit.failure !== undefined) {
              // A failed partition is reported but the consumer keeps running:
              // confirmed partitions stay committed, the unknown ones may be
              // redelivered when the reader restarts.
              const confirmed = new Set(
                commit.outcomes
                  .filter((entry) => entry.outcome === 'confirmed')
                  .map((entry) => entry.partitionId),
              );
              let committedMessages = 0;
              let committedSkipped = 0;
              let committedDeduplicated = 0;
              for (const [partitionId, counts] of perPartition) {
                if (!confirmed.has(partitionId)) continue;
                committedMessages += counts.messages;
                committedSkipped += counts.skipped;
                committedDeduplicated += counts.deduplicated;
              }
              stats.messages += committedMessages;
              stats.skipped += committedSkipped;
              stats.deduplicated += committedDeduplicated;
              if (
                committedMessages > 0 ||
                committedSkipped > 0 ||
                committedDeduplicated > 0
              ) {
                stats.lastSuccessAt = new Date();
              }
              const failed = commit.outcomes.filter(
                (entry) => entry.outcome === 'unknown',
              );
              notify({
                phase: 'commit',
                error: commit.failure,
                connectionName: ctx.connectionName,
                topicPath: ctx.topicPath,
                consumer: ctx.consumer,
                attempt: ctx.attempt,
                commitCertainty: 'unknown',
                offsets: failed.map(({ partitionId, first, last }) => ({
                  topicPath: ctx.topicPath,
                  partitionId,
                  first,
                  last,
                })),
              });
            } else {
              // Counters describe committed work: a skipped, deduplicated or
              // handled batch that never commits is not progress.
              stats.messages += batch.length;
              stats.deduplicated += deduplicated;
              stats.skipped += skipped;
              stats.lastSuccessAt = new Date();
            }
          } finally {
            busy = false;
            if (stopRequested) controller.abort();
          }
        }
      }
    } catch (error) {
      failed = true;
      const phase = error instanceof TopicConsumerError ? error.phase : 'read';
      notify({
        phase,
        error,
        connectionName: ctx.connectionName,
        topicPath: ctx.topicPath,
        consumer: ctx.consumer,
        attempt: ctx.attempt,
        ...(phase === 'handler' ? { commitCertainty: 'not-applied' } : {}),
        ...(error instanceof SessionCommitError
          ? {
              commitCertainty: 'unknown',
              offsets: error.cause.outcomes
                .filter((entry) => entry.outcome === 'unknown')
                .map(({ partitionId, first, last }) => ({
                  topicPath: ctx.topicPath,
                  partitionId,
                  first,
                  last,
                })),
            }
          : {}),
      });
      throw error;
    } finally {
      try {
        const finalized = iterator?.return?.();
        if (finalized) void finalized.catch(() => undefined);
      } catch {
        // A broken iterator must not prevent closing the reader.
      }
      try {
        await deps.reader.close();
      } catch {
        // Cleanup failures are swallowed; the loop outcome stays authoritative.
      } finally {
        // The terminal state is published only once cleanup has finished, so a
        // stop() arriving during a stalled close still races its own timeout.
        stats.state = failed ? 'failed' : 'stopped';
      }
    }
  };

  const done = main();
  // A caller may only observe failures through onError; keep the rejection from
  // surfacing as unhandled while still rejecting for anyone awaiting done.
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
      const timeout = new Promise<void>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Consumer stop timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        // The deadline must not keep an otherwise finished process alive.
        timer.unref?.();
      });
      const attempt = Promise.race([
        done.catch(() => undefined),
        timeout,
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      // A timed-out attempt is not cached: a later stop() must start a fresh
      // race (with a new deadline) instead of returning the stale rejection.
      stopping = attempt.catch((error: unknown) => {
        stopping = undefined;
        throw error;
      });
      return stopping;
    },
  };
}
