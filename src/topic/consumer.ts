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
  // A reader may register its abort listener only after the signal has already
  // fired (stop lands while the handler runs), so iteration is raced against
  // the signal instead of relying on the reader to observe it.
  let abortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => {
      reject(
        mergedSignal.reason instanceof Error
          ? mergedSignal.reason
          : new Error('Consumer aborted.'),
      );
    };
    if (mergedSignal.aborted) {
      fail();
      return;
    }
    abortListener = fail;
    mergedSignal.addEventListener('abort', fail, { once: true });
  });
  // The loop may finish without the signal firing; keep the rejection handled.
  void aborted.catch(() => undefined);
  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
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

  void (async () => {
    let iterator: AsyncIterator<SdkMessageLike[]> | undefined;
    try {
      iterator = deps.reader
        .read({
          limit: options.batchSize ?? 1,
          waitMs: options.waitMs ?? 1000,
          signal: mergedSignal,
        })
        [Symbol.asyncIterator]();
      for (;;) {
        const step = await Promise.race([iterator.next(), aborted]);
        if (step.done) break;
        const sdkBatch = step.value;
        if (stopRequested || mergedSignal.aborted) break;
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
          await handler(batch, ctx);
          stats.messages += batch.length;
          stats.lastSuccessAt = new Date();
          await commitBySession(sdkBatch);
        } finally {
          busy = false;
          if (stopRequested) controller.abort();
        }
      }
      if (!stopRequested)
        throw new TopicConsumerError(
          'read',
          'Topic read stream ended unexpectedly.',
        );
      stats.state = 'stopped';
      resolveDone();
    } catch (error) {
      if (stopRequested || mergedSignal.aborted) {
        stats.state = 'stopped';
        resolveDone();
        return;
      }
      const phase = error instanceof TopicConsumerError ? error.phase : 'read';
      stats.state = 'failed';
      notify({
        phase,
        error,
        connectionName: ctx.connectionName,
        topicPath: ctx.topicPath,
        consumer: ctx.consumer,
        attempt: ctx.attempt,
      });
      rejectDone(error);
    } finally {
      if (abortListener)
        mergedSignal.removeEventListener('abort', abortListener);
      const finalized = iterator?.return?.();
      if (finalized) void finalized.catch(() => undefined);
      stats.state = stats.state === 'failed' ? 'failed' : 'stopped';
      await deps.reader.close().catch(() => undefined);
    }
  })();

  return {
    started,
    done,
    stats,
    stop(stopOptions = {}) {
      if (stopping) return stopping;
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
