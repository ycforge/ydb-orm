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

export interface YdbConsumeOptions {
  consumer: string;
  batchSize?: number;
  waitMs?: number;
  signal?: AbortSignal;
  onInvalidMessage?: 'throw' | 'skip';
  onError?: (failure: YdbConsumerFailure) => void;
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

  const commitBySession = async (batch: SdkMessageLike[]): Promise<void> => {
    const groups = new Map<object, SdkMessageLike[]>();
    for (const message of batch) {
      const session = message.partitionSession.deref();
      if (!session)
        throw new TopicConsumerError(
          'read',
          'Dead partition session at commit.',
        );
      const group = groups.get(session);
      if (group) group.push(message);
      else groups.set(session, [message]);
    }
    for (const group of groups.values()) await deps.reader.commit(group);
  };

  const withPhase = (
    phase: YdbConsumerFailure['phase'],
    message: string,
    error: unknown,
  ): TopicConsumerError =>
    error instanceof TopicConsumerError
      ? error
      : new TopicConsumerError(phase, message, error);

  const main = async (): Promise<void> => {
    let iterator: AsyncIterator<SdkMessageLike[]> | undefined;
    let failed = false;
    try {
      // A signal that is already aborted must end the consumer cleanly instead
      // of surfacing reader setup as a failure.
      if (mergedSignal.aborted) return;
      iterator = deps.reader
        .read({
          limit: options.batchSize ?? 1,
          waitMs: options.waitMs ?? 1000,
          signal: mergedSignal,
        })
        [Symbol.asyncIterator]();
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
        if (step.done) break;
        if (stopRequested || mergedSignal.aborted) break;
        const sdkBatch = step.value;
        if (sdkBatch.length === 0) continue;
        stats.batches++;
        const batch: YdbConsumedMessage<T>[] = [];
        for (const raw of sdkBatch) {
          const session = raw.partitionSession.deref();
          if (!session || raw.offset === undefined) {
            throw new TopicConsumerError(
              'read',
              'Message has no offset or partition session.',
            );
          }
          let value: T;
          try {
            const decoded = topic.codec.decode(raw.payload);
            value = topic.schema
              ? validateTopicValue(topic.schema, decoded)
              : decoded;
          } catch (error) {
            throw new TopicConsumerError(
              error instanceof Error && error.name === 'SchemaValidationError'
                ? 'validate'
                : 'decode',
              'Failed to decode or validate a topic message.',
              error,
            );
          }
          batch.push({
            value,
            topicPath: session.topicPath,
            partitionId: session.partitionId,
            offset: raw.offset,
            producer: raw.producer,
            seqNo: raw.seqNo,
            ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
            metadata: raw.metadataItems ?? {},
            messageId: `${session.topicPath}:${session.partitionId}:${raw.offset}`,
          });
        }
        busy = true;
        try {
          try {
            await handler(batch, ctx);
          } catch (error) {
            throw withPhase('handler', 'Topic handler failed.', error);
          }
          stats.messages += batch.length;
          stats.lastSuccessAt = new Date();
          try {
            await commitBySession(sdkBatch);
          } catch (error) {
            throw withPhase('commit', 'Failed to commit topic offsets.', error);
          }
        } finally {
          busy = false;
          if (stopRequested) controller.abort();
        }
      }
      if (!stopRequested && !mergedSignal.aborted)
        throw new TopicConsumerError(
          'read',
          'Topic read stream ended unexpectedly.',
        );
    } catch (error) {
      failed = true;
      notify({
        phase: error instanceof TopicConsumerError ? error.phase : 'read',
        error,
        connectionName: ctx.connectionName,
        topicPath: ctx.topicPath,
        consumer: ctx.consumer,
        attempt: ctx.attempt,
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
      });
      stopping = Promise.race([done.catch(() => undefined), timeout]).finally(
        () => {
          if (timer) clearTimeout(timer);
        },
      );
      return stopping;
    },
  };
}
