import { describe, it, expect, jest } from '@jest/globals';
import { defineTopic } from './topic-definition.js';
import {
  TopicConsumerError,
  startPlainConsumer,
  validateConsumeOptions,
  type SdkReaderLike,
  type SdkMessageLike,
  type YdbConsumedMessage,
  type YdbConsumeContext,
  type YdbConsumeOptions,
  type YdbConsumerFailure,
  type YdbInvalidMessage,
} from './consumer.js';

type Handler = (
  b: readonly YdbConsumedMessage<{ id: string }>[],
  c: YdbConsumeContext,
) => Promise<void>;

type Session = WeakRef<{ partitionId: bigint; topicPath: string }>;

function session(partitionId = 1n): Session {
  return new WeakRef({ partitionId, topicPath: '/local/news' });
}

function message(offset: bigint, partitionId = 1n): SdkMessageLike {
  return messageIn(session(partitionId), offset);
}

function messageIn(partitionSession: Session, offset: bigint): SdkMessageLike {
  return {
    partitionSession,
    offset,
    producer: 'p',
    seqNo: offset,
    payload: new TextEncoder().encode('{"id":"x"}'),
  };
}

function fakeReader(batches: SdkMessageLike[][]) {
  const commits: SdkMessageLike[][] = [];
  let closed = false;
  let markRead!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    markRead = resolve;
  });
  const reader: SdkReaderLike = {
    async *read({ signal }) {
      for (const batch of batches) {
        markRead();
        yield batch;
      }
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    },
    commit(messages) {
      commits.push([...messages]);
      return Promise.resolve();
    },
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
  return { reader, commits, isClosed: () => closed, firstRead };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stallingReader(close: () => Promise<void> = () => Promise.resolve()) {
  let pulls = 0;
  const readStarted = deferred();
  const reader: SdkReaderLike = {
    read: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pulls++;
          readStarted.resolve();
          return new Promise<IteratorResult<SdkMessageLike[]>>(() => undefined);
        },
      }),
    }),
    commit: () => Promise.resolve(),
    close,
  };
  return { reader, pulls: () => pulls, readStarted: readStarted.promise };
}

function oneBatchThenStall(
  batch: SdkMessageLike[],
  commit: () => Promise<void> = () => Promise.resolve(),
) {
  let pulls = 0;
  const reader: SdkReaderLike = {
    read: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pulls++;
          return pulls === 1
            ? Promise.resolve<IteratorResult<SdkMessageLike[]>>({
                done: false,
                value: batch,
              })
            : new Promise<IteratorResult<SdkMessageLike[]>>(() => undefined);
        },
      }),
    }),
    commit,
    close: () => Promise.resolve(),
  };
  return { reader, pulls: () => pulls };
}

/**
 * Bounded reader: every read() yields one batch and then completes, like the
 * SDK returning after `limit` messages or one `waitMs` window. Once the
 * configured batches are consumed, reads wait for abort.
 */ function boundedReader(batches: SdkMessageLike[][]) {
  const commits: SdkMessageLike[][] = [];
  let reads = 0;
  let closed = false;
  const idle = deferred();
  const reader: SdkReaderLike = {
    read({ signal }) {
      const batch = batches[reads++];
      if (batch === undefined) idle.resolve();
      let served = false;
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (batch !== undefined && !served) {
              served = true;
              return Promise.resolve<IteratorResult<SdkMessageLike[]>>({
                done: false,
                value: batch,
              });
            }
            if (batch !== undefined)
              return Promise.resolve<IteratorResult<SdkMessageLike[]>>({
                done: true,
                value: undefined,
              });
            return new Promise<IteratorResult<SdkMessageLike[]>>(
              (_, reject) => {
                const onAbort = () => reject(new Error('aborted'));
                if (signal?.aborted) onAbort();
                else signal?.addEventListener('abort', onAbort, { once: true });
              },
            );
          },
        }),
      };
    },
    commit(messages) {
      commits.push([...messages]);
      return Promise.resolve();
    },
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
  return {
    reader,
    commits,
    reads: () => reads,
    isClosed: () => closed,
    idle: idle.promise,
  };
}

async function nextTick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Completes `fruitless` reads immediately without yielding data, then stalls
 * until the consumer aborts. Models an SDK read that returns done at once.
 */
function fruitlessReader(fruitless: number) {
  let reads = 0;
  const stalled = deferred();
  const reader: SdkReaderLike = {
    read: () => {
      const immediate = reads < fruitless;
      reads++;
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (immediate)
              return Promise.resolve<IteratorResult<SdkMessageLike[]>>({
                done: true,
                value: undefined,
              });
            stalled.resolve();
            return new Promise<IteratorResult<SdkMessageLike[]>>(
              () => undefined,
            );
          },
        }),
      };
    },
    commit: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  return { reader, reads: () => reads, stalled: stalled.promise };
}

const topic = defineTopic<{ id: string }>({ path: '/local/news' });

describe('plain consumer', () => {
  it('decodes, calls the handler once and commits per partition session', async () => {
    const db = fakeReader([[message(1n, 1n), message(2n, 2n)]]);
    let processed!: () => void;
    const done = new Promise<void>((resolve) => (processed = resolve));
    const handler = jest.fn<Handler>(() => {
      processed();
      return Promise.resolve();
    });
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c', batchSize: 10 },
      handler,
    );
    await handle.started;
    await done;
    await handle.stop({ mode: 'abort' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].map((m) => m.value)).toEqual([
      { id: 'x' },
      { id: 'x' },
    ]);
    expect(db.commits).toHaveLength(2);
    expect(db.isClosed()).toBe(true);
  });

  it('treats an empty yield as idle and does not call the handler', async () => {
    const db = fakeReader([[]]);
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      handler,
    );
    await db.firstRead;
    await handle.stop({ mode: 'abort' });
    expect(handler).not.toHaveBeenCalled();
    expect(db.commits).toHaveLength(0);
  });

  it('commits each partition session as its own group', async () => {
    const sessionA = session(1n);
    const sessionB = session(2n);
    const db = fakeReader([
      [
        messageIn(sessionA, 2n),
        messageIn(sessionA, 1n),
        messageIn(sessionB, 3n),
      ],
    ]);
    const processed = deferred();
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => {
        processed.resolve();
        return Promise.resolve();
      },
    );
    await processed.promise;
    await handle.stop({ mode: 'abort' });
    expect(db.commits.map((group) => group.map((m) => m.offset))).toEqual([
      [1n, 2n],
      [3n],
    ]);
  });

  it.each([false, true])(
    'skips invalid messages and commits the SDK batch (all invalid: %s)',
    async (allInvalid) => {
      const partitionSession = session();
      const malformed = messageIn(partitionSession, 1n);
      malformed.payload = new Uint8Array([0xff]);
      const rejected = messageIn(partitionSession, 2n);
      rejected.payload = new TextEncoder().encode('{"id":0}');
      const original = [malformed, rejected];
      if (!allInvalid) original.push(messageIn(partitionSession, 3n));
      const validatedTopic = defineTopic<{ id: string }>({
        path: topic.path,
        schema: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: (value) =>
              typeof value === 'object' &&
              value !== null &&
              'id' in value &&
              typeof value.id === 'string'
                ? { value: { id: value.id } }
                : { issues: [{ message: 'Expected a string id' }] },
          },
        },
      });
      const db = fakeReader([original]);
      const handler = jest.fn<Handler>(() => Promise.resolve());
      const handle = startPlainConsumer(
        { reader: db.reader, connectionName: 'default' },
        validatedTopic,
        { consumer: 'c', onInvalidMessage: 'skip' },
        handler,
      );
      await nextTick();
      await handle.stop();
      await handle.done;
      expect(
        handler.mock.calls.map(([batch]) => batch.map((m) => m.offset)),
      ).toEqual(allInvalid ? [] : [[3n]]);
      expect(db.commits).toEqual([original]);
      expect(handle.stats.skipped).toBe(2);
    },
  );

  it('rejects invalid messages by default without committing', async () => {
    const bad = message(1n);
    bad.payload = new Uint8Array([0xff]);
    const db = fakeReader([[bad]]);
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      handler,
    );
    await expect(handle.done).rejects.toMatchObject({ phase: 'decode' });
    expect(handler).not.toHaveBeenCalled();
    expect(db.commits).toHaveLength(0);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'decode',
      commitCertainty: 'not-applied',
      offsets: [
        { topicPath: '/local/news', partitionId: 1n, first: 1n, last: 1n },
      ],
    });
  });

  it('deduplicates within a batch, not across batches or partitions', async () => {
    const partitionA = session(1n);
    const partitionB = session(2n);
    const first = messageIn(partitionA, 1n);
    const duplicate = messageIn(partitionA, 1n);
    const other = messageIn(partitionB, 1n);
    const db = fakeReader([[first, duplicate, other], [first]]);
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      handler,
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    expect(
      handler.mock.calls.map(([batch]) => batch.map((m) => m.partitionId)),
    ).toEqual([[1n, 2n], [1n]]);
    expect(db.commits).toEqual([[first], [other], [first]]);
    expect(handle.stats.deduplicated).toBe(1);
  });

  it('reports only the attempted but unconfirmed commit group', async () => {
    const uncertain = session(2n);
    const db = fakeReader([
      [
        message(1n, 1n),
        messageIn(uncertain, 4n),
        messageIn(uncertain, 2n),
        message(3n, 3n),
      ],
    ]);
    const commitError = new Error('commit failed');
    const commit = jest
      .fn<SdkReaderLike['commit']>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(commitError);
    db.reader.commit = commit;
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => Promise.resolve(),
    );
    await expect(handle.done).rejects.toMatchObject({ phase: 'commit' });
    expect(
      commit.mock.calls.map(([group]) => group.map((m) => m.offset)),
    ).toEqual([[1n], [2n, 4n]]);
    expect(handle.stats.failures).toBe(1);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'commit',
      commitCertainty: 'unknown',
      offsets: [
        { topicPath: '/local/news', partitionId: 2n, first: 2n, last: 4n },
      ],
    });
  });

  it('does not replay a confirmed batch when reader cleanup fails', async () => {
    const db = fakeReader([[message(1n)]]);
    db.reader.close = () => Promise.reject(new Error('close failed'));
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      handler,
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(db.commits).toHaveLength(1);
    expect(handle.stats.state).toBe('stopped');
  });

  it('aborts a pending read and settles the handle', async () => {
    const { reader, pulls, readStarted } = stallingReader();
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => Promise.resolve(),
    );
    await readStarted;
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
    expect(handle.stats.failures).toBe(0);
    await nextTick();
    expect(pulls()).toBe(1);
  });

  it('does not start another read after abort', async () => {
    const gate = deferred();
    const handlerStarted = deferred();
    const { reader, pulls } = oneBatchThenStall([message(1n)]);
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => {
        handlerStarted.resolve();
        return gate.promise;
      },
    );
    await handlerStarted.promise;
    const stopping = handle.stop({ mode: 'abort' });
    gate.resolve();
    await stopping;
    await handle.done;
    await nextTick();
    expect(pulls()).toBe(1);
    expect(handle.stats.state).toBe('stopped');
  });

  it('settles done and stop only after reader cleanup finishes', async () => {
    const closeGate = deferred();
    const closeStarted = deferred();
    const { reader, readStarted } = stallingReader(() => {
      closeStarted.resolve();
      return closeGate.promise;
    });
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => Promise.resolve(),
    );
    await readStarted;
    let doneSettled = false;
    void handle.done.then(
      () => (doneSettled = true),
      () => (doneSettled = true),
    );
    let stopSettled = false;
    const stopping = handle.stop({ mode: 'abort' }).then(() => {
      stopSettled = true;
    });
    await closeStarted.promise;
    await nextTick();
    expect(doneSettled).toBe(false);
    expect(stopSettled).toBe(false);
    closeGate.resolve();
    await stopping;
    await handle.done;
    expect(doneSettled).toBe(true);
  });

  it('still closes the reader when iterator.return throws', async () => {
    let closed = false;
    const readStarted = deferred();
    const reader: SdkReaderLike = {
      read: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            readStarted.resolve();
            return new Promise<IteratorResult<SdkMessageLike[]>>(
              () => undefined,
            );
          },
          return: () => {
            throw new Error('return boom');
          },
        }),
      }),
      commit: () => Promise.resolve(),
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    };
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => Promise.resolve(),
    );
    await readStarted.promise;
    await handle.stop({ mode: 'abort' });
    expect(closed).toBe(true);
  });

  it('reports in-flight commit failures during shutdown', async () => {
    const gate = deferred();
    const handlerStarted = deferred();
    const failures: YdbConsumerFailure[] = [];
    const { reader } = oneBatchThenStall([message(1n)], () =>
      Promise.reject(new Error('commit boom')),
    );
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', onError: (failure) => failures.push(failure) },
      () => {
        handlerStarted.resolve();
        return gate.promise;
      },
    );
    await handlerStarted.promise;
    const stopping = handle.stop({ mode: 'drain' });
    gate.resolve();
    await stopping;
    await expect(handle.done).rejects.toThrow(
      'Failed to commit topic offsets.',
    );
    expect(failures.map((failure) => failure.phase)).toEqual(['commit']);
    expect(handle.stats.state).toBe('failed');
  });

  it('reports in-flight handler failures during shutdown', async () => {
    const gate = deferred();
    const handlerStarted = deferred();
    const failures: YdbConsumerFailure[] = [];
    const { reader } = oneBatchThenStall([message(1n)]);
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', onError: (failure) => failures.push(failure) },
      () => {
        handlerStarted.resolve();
        return gate.promise.then(() => {
          throw new Error('handler boom');
        });
      },
    );
    await handlerStarted.promise;
    const stopping = handle.stop({ mode: 'drain' });
    gate.resolve();
    await stopping;
    const failure = await handle.done.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TopicConsumerError);
    expect(failure).toMatchObject({ phase: 'handler' });
    expect(failures.map((entry) => entry.phase)).toEqual(['handler']);
    expect(handle.stats.lastFailure).toMatchObject({
      commitCertainty: 'not-applied',
    });
  });

  it('honours the stop timeout when cleanup started before stop is called', async () => {
    const controller = new AbortController();
    const closeGate = deferred();
    const closeStarted = deferred();
    const { reader, readStarted } = stallingReader(() => {
      closeStarted.resolve();
      return closeGate.promise;
    });
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', signal: controller.signal },
      () => Promise.resolve(),
    );
    await readStarted;
    controller.abort();
    await closeStarted.promise;
    expect(handle.stats.state).toBe('running');
    await expect(handle.stop({ timeoutMs: 10 })).rejects.toThrow(
      'Consumer stop timed out after 10ms',
    );
    expect(handle.stats.state).toBe('stopping');
    closeGate.resolve();
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
  });

  it('retries stop after a timeout instead of returning the cached rejection', async () => {
    const controller = new AbortController();
    const closeGate = deferred();
    const closeStarted = deferred();
    const { reader, readStarted } = stallingReader(() => {
      closeStarted.resolve();
      return closeGate.promise;
    });
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', signal: controller.signal },
      () => Promise.resolve(),
    );
    await readStarted;
    controller.abort();
    await closeStarted.promise;

    await expect(handle.stop({ timeoutMs: 5 })).rejects.toThrow(
      'Consumer stop timed out after 5ms',
    );

    // The stale rejection is not cached: a fresh attempt gets its own deadline.
    const retry = handle.stop({ timeoutMs: 1000 });
    closeGate.resolve();
    await expect(retry).resolves.toBeUndefined();
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
  });

  it('treats a pre-aborted signal as a clean stop even if reader setup throws', async () => {
    const controller = new AbortController();
    controller.abort();
    let closed = false;
    let readCalls = 0;
    const failures: YdbConsumerFailure[] = [];
    const reader: SdkReaderLike = {
      read() {
        readCalls++;
        throw new Error('reader boom');
      },
      commit: () => Promise.resolve(),
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    };
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        signal: controller.signal,
        onError: (f) => failures.push(f),
      },
      () => Promise.resolve(),
    );
    await handle.done;
    expect(readCalls).toBe(0);
    expect(failures).toHaveLength(0);
    expect(handle.stats.state).toBe('stopped');
    expect(closed).toBe(true);
  });

  it('keeps stats terminal when close throws synchronously', async () => {
    const failures: YdbConsumerFailure[] = [];
    const reader: SdkReaderLike = {
      read: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new Error('reader disposed')),
        }),
      }),
      commit: () => Promise.resolve(),
      close: () => {
        throw new Error('close boom');
      },
    };
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', onError: (failure) => failures.push(failure) },
      () => Promise.resolve(),
    );
    await expect(handle.done).rejects.toThrow('reader disposed');
    expect(handle.stats.state).toBe('failed');
    expect(failures.map((failure) => failure.phase)).toEqual(['read']);
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it('restarts a bounded read after a normal completion', async () => {
    const db = boundedReader([[message(1n, 1n)], [message(2n, 2n)]]);
    const seen: bigint[] = [];
    const handler = jest.fn<Handler>((batch) => {
      seen.push(...batch.map((m) => m.offset));
      return Promise.resolve();
    });
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c', batchSize: 1 },
      handler,
    );
    await db.idle;
    expect(handler).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1n, 2n]);
    expect(db.reads()).toBeGreaterThanOrEqual(3);
    expect(handle.stats.state).toBe('running');
    expect(handle.stats.failures).toBe(0);
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
    expect(db.commits).toHaveLength(2);
    expect(db.isClosed()).toBe(true);
  });

  it('uses the configured absolute topic path on consumed messages', async () => {
    const relative = new WeakRef({ partitionId: 5n, topicPath: 'news' });
    const db = fakeReader([[messageIn(relative, 7n)]]);
    const processed = deferred();
    let received: YdbConsumedMessage<{ id: string }> | undefined;
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      (batch) => {
        received = batch[0];
        processed.resolve();
        return Promise.resolve();
      },
    );
    await processed.promise;
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(received?.topicPath).toBe('/local/news');
    expect(received?.partitionId).toBe(5n);
    expect(received?.offset).toBe(7n);
    expect(received?.messageId).toBe('/local/news:5:7');
  });

  it('does not count skipped messages when their batch fails to commit', async () => {
    const partitionSession = session();
    const malformed = messageIn(partitionSession, 1n);
    malformed.payload = new Uint8Array([0xff]);
    const validatedTopic = defineTopic<{ id: string }>({
      path: topic.path,
      schema: {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (value) =>
            typeof value === 'object' &&
            value !== null &&
            'id' in value &&
            typeof value.id === 'string'
              ? { value: { id: value.id } }
              : { issues: [{ message: 'Expected a string id' }] },
        },
      },
    });
    const db = fakeReader([[malformed]]);
    db.reader.commit = () => Promise.reject(new Error('commit boom'));
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      validatedTopic,
      { consumer: 'c', onInvalidMessage: 'skip' },
      () => Promise.resolve(),
    );
    await expect(handle.done).rejects.toThrow(
      'Failed to commit topic offsets.',
    );
    expect(handle.stats.skipped).toBe(0);
    expect(db.commits).toHaveLength(0);
  });

  it('keeps terminal state when stop is called after completion', async () => {
    const controller = new AbortController();
    const { reader, readStarted } = stallingReader();
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', signal: controller.signal },
      () => Promise.resolve(),
    );
    await readStarted;
    controller.abort();
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
    await handle.stop();
    expect(handle.stats.state).toBe('stopped');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects batchSize %s before starting',
    (batchSize) => {
      const { reader } = stallingReader();
      expect(() =>
        startPlainConsumer(
          { reader, connectionName: 'default' },
          topic,
          { consumer: 'c', batchSize },
          () => Promise.resolve(),
        ),
      ).toThrow(RangeError);
    },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 300_001])(
    'rejects waitMs %s before starting',
    (waitMs) => {
      const { reader } = stallingReader();
      expect(() =>
        startPlainConsumer(
          { reader, connectionName: 'default' },
          topic,
          { consumer: 'c', waitMs },
          () => Promise.resolve(),
        ),
      ).toThrow(RangeError);
    },
  );

  it('accepts the boundary waitMs values', () => {
    expect(() =>
      validateConsumeOptions({ consumer: 'c', waitMs: 0 }),
    ).not.toThrow();
    expect(() =>
      validateConsumeOptions({ consumer: 'c', waitMs: 300_000 }),
    ).not.toThrow();
    expect(() =>
      validateConsumeOptions({ consumer: 'c', batchSize: 1 }),
    ).not.toThrow();
  });

  it('scores committed partitions and lists every failed one with partialFailure', async () => {
    const sessionA = session(1n);
    const sessionB = session(2n);
    const sessionC = session(3n);
    const db = fakeReader([
      [
        messageIn(sessionA, 1n),
        messageIn(sessionA, 2n),
        messageIn(sessionB, 1n),
        messageIn(sessionC, 1n),
      ],
    ]);
    db.reader.commit = jest
      .fn<SdkReaderLike['commit']>()
      .mockResolvedValueOnce(undefined) // partition A confirmed
      .mockRejectedValueOnce(new Error('commit B')) // partition B unknown
      .mockRejectedValueOnce(new Error('commit C')); // partition C unknown
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c', partialFailure: 'per-partition' },
      handler,
    );
    await nextTick();
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handle.stats.failures).toBe(1);
    // Only the two messages of the confirmed partition are progress.
    expect(handle.stats.messages).toBe(2);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'commit',
      commitCertainty: 'unknown',
      offsets: [
        { topicPath: '/local/news', partitionId: 2n, first: 1n, last: 1n },
        { topicPath: '/local/news', partitionId: 3n, first: 1n, last: 1n },
      ],
    });
    expect(handle.stats.state).toBe('stopped');
  });

  it('calls onIdle for every empty window and counts observer errors', async () => {
    const db = fruitlessReader(3);
    const onIdle = jest.fn(() => {
      throw new Error('observer boom');
    });
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c', onIdle },
      () => Promise.resolve(),
    );
    await db.stalled;
    expect(onIdle.mock.calls.length).toBeGreaterThanOrEqual(3);
    // A throwing observer callback never breaks the loop and is observable.
    expect(handle.stats.observerErrors).toBeGreaterThanOrEqual(3);
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
  });

  it('reports an empty yielded batch as idle without waiting for done', async () => {
    let reads = 0;
    const reader: SdkReaderLike = {
      read: () => {
        reads++;
        return {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve<IteratorResult<SdkMessageLike[]>>({
                done: false,
                value: [],
              }),
          }),
        };
      },
      commit: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const onIdle = jest.fn();
    const handle = startPlainConsumer(
      { reader, connectionName: 'default' },
      topic,
      { consumer: 'c', onIdle },
      () => Promise.resolve(),
    );
    const deadline = Date.now() + 1000;
    while (onIdle.mock.calls.length < 2 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(onIdle.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(handle.stats.state).toBe('stopped');
    expect(reads).toBeGreaterThanOrEqual(1);
  });

  it('yields to the macrotask queue before restarting a fruitless read', async () => {
    const db = fruitlessReader(3);
    const setImmediateSpy = jest.spyOn(globalThis, 'setImmediate');
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => Promise.resolve(),
    );
    try {
      await db.stalled;
      expect(db.reads()).toBe(4);
      // Without the yield, eager completions would spin through microtasks and
      // starve the timers behind stop() and its deadline.
      expect(setImmediateSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      setImmediateSpy.mockRestore();
    }
    await handle.stop({ mode: 'abort' });
    await handle.done;
    expect(handle.stats.state).toBe('stopped');
  });

  it('counts messages and deduplicated only after a confirmed commit', async () => {
    const db = fakeReader([[message(1n), message(1n)]]);
    db.reader.commit = () => Promise.reject(new Error('commit boom'));
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      { consumer: 'c' },
      () => Promise.resolve(),
    );
    await expect(handle.done).rejects.toThrow(
      'Failed to commit topic offsets.',
    );
    expect(handle.stats.messages).toBe(0);
    expect(handle.stats.deduplicated).toBe(0);
  });
});

describe('invalid message policy', () => {
  const encoder = new TextEncoder();
  const createdAt = new Date('2026-12-09T00:00:00.000Z');
  const metadata = { trace: new Uint8Array([1, 2, 3]) };

  const validatedTopic = defineTopic<{ id: string }>({
    path: topic.path,
    schema: {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value) =>
          typeof value === 'object' &&
          value !== null &&
          'id' in value &&
          typeof value.id === 'string'
            ? { value: { id: value.id } }
            : { issues: [{ message: 'Expected a string id' }] },
      },
    },
  });

  function poisoned(
    offset: bigint,
    partitionId = 1n,
    partitionSession: Session = session(partitionId),
  ): SdkMessageLike {
    return {
      partitionSession,
      offset,
      producer: 'producer-a',
      seqNo: offset,
      createdAt,
      metadataItems: metadata,
      payload: new Uint8Array([0xff, 0xfe]),
    };
  }

  function mismatched(
    offset: bigint,
    partitionId = 1n,
    partitionSession: Session = session(partitionId),
  ): SdkMessageLike {
    return {
      partitionSession,
      offset,
      producer: 'producer-a',
      seqNo: offset,
      createdAt,
      metadataItems: metadata,
      payload: encoder.encode('{"id":0}'),
    };
  }

  it('collects invalid messages instead of throwing and keeps the raw bytes', async () => {
    const bad = poisoned(1n);
    const db = fakeReader([[bad]]);
    const seen: YdbInvalidMessage[] = [];
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: (invalid) => {
          seen.push(invalid);
        },
      },
      handler,
    );
    await nextTick();
    await handle.stop();
    await handle.done;

    expect(handler).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    const invalid = seen[0];
    expect(invalid).toMatchObject({
      topicPath: topic.path,
      partitionId: 1n,
      offset: 1n,
      producer: 'producer-a',
      seqNo: 1n,
      phase: 'decode',
    });
    expect(invalid.createdAt).toEqual(createdAt);
    expect(invalid.metadata).toBe(metadata);
    // Exactly the read bytes: the ORM never re-encodes the payload.
    expect(invalid.payload).toBe(bad.payload);
    expect(invalid.error).toBeInstanceOf(Error);
  });

  it('reports the validate phase for a schema mismatch', async () => {
    const db = fakeReader([[mismatched(1n)]]);
    const seen: YdbInvalidMessage[] = [];
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      validatedTopic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: (invalid) => {
          seen.push(invalid);
        },
      },
      () => Promise.resolve(),
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    expect(seen.map((invalid) => invalid.phase)).toEqual(['validate']);
  });

  it('runs the hook for every invalid message before the commit', async () => {
    const db = fakeReader([[poisoned(1n), mismatched(2n)]]);
    const commitsAtHook: number[] = [];
    let committed = false;
    db.reader.commit = () => {
      committed = true;
      return Promise.resolve();
    };
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      validatedTopic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: () => {
          commitsAtHook.push(committed ? 1 : 0);
        },
      },
      () => Promise.resolve(),
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    expect(commitsAtHook).toEqual([0, 0]);
    expect(committed).toBe(true);
    expect(handle.stats.deadLettered).toBe(2);
    expect(handle.stats.skipped).toBe(0);
  });

  it('handles valid messages and dead-letters invalid ones in one batch', async () => {
    const shared = session();
    const db = fakeReader([
      [
        poisoned(1n, 1n, shared),
        messageIn(shared, 2n),
        mismatched(3n, 1n, shared),
      ],
    ]);
    const seen: YdbInvalidMessage[] = [];
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      validatedTopic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: (invalid) => {
          seen.push(invalid);
        },
      },
      handler,
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    expect(handler.mock.calls[0][0].map((m) => m.offset)).toEqual([2n]);
    expect(seen.map((invalid) => invalid.offset)).toEqual([1n, 3n]);
    expect(db.commits).toHaveLength(1);
    expect(handle.stats.messages).toBe(1);
    expect(handle.stats.deadLettered).toBe(2);
  });

  it('does not commit when the dead-letter hook fails', async () => {
    const db = fakeReader([[poisoned(1n)]]);
    const hookError = new Error('dlq unavailable');
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: () => Promise.reject(hookError),
      },
      () => Promise.resolve(),
    );
    await expect(handle.done).rejects.toMatchObject({ phase: 'decode' });
    expect(db.commits).toHaveLength(0);
    expect(handle.stats.deadLettered).toBe(0);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'decode',
      commitCertainty: 'not-applied',
      offsets: [
        { topicPath: topic.path, partitionId: 1n, first: 1n, last: 1n },
      ],
    });
  });

  it('keeps the hook error as the failure cause', async () => {
    const hookError = new Error('dlq write rejected');
    const db = fakeReader([[poisoned(1n)]]);
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: () => Promise.reject(hookError),
      },
      () => Promise.resolve(),
    );
    const error = await handle.done.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TopicConsumerError);
    const failure = error as TopicConsumerError;
    expect(failure.message).toBe(
      'Topic dead-letter hook failed for /local/news:1:1.',
    );
    expect(failure.cause).toBe(hookError);
  });

  it('does not call the dead-letter hook when the handler fails', async () => {
    const db = fakeReader([[poisoned(1n), message(2n)]]);
    const hook = jest.fn((_invalid: YdbInvalidMessage) => undefined);
    const handler = jest.fn<Handler>(() =>
      Promise.reject(new Error('handler boom')),
    );
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: hook,
      },
      handler,
    );
    await expect(handle.done).rejects.toMatchObject({ phase: 'handler' });
    expect(hook).not.toHaveBeenCalled();
    expect(db.commits).toHaveLength(0);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'handler',
      commitCertainty: 'not-applied',
    });
  });

  it('counts deadLettered only for committed partitions under partialFailure', async () => {
    const db = fakeReader([
      [poisoned(1n, 1n), poisoned(2n, 2n), poisoned(3n, 1n)],
    ]);
    db.reader.commit = jest
      .fn<SdkReaderLike['commit']>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('partition 2 commit failed'));
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        partialFailure: 'per-partition',
        deadLetterInvalid: () => Promise.resolve(),
      },
      () => Promise.resolve(),
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    // Partition 1 was confirmed (two invalid messages), partition 2 was not.
    expect(handle.stats.deadLettered).toBe(2);
    expect(handle.stats.lastFailure).toMatchObject({ phase: 'commit' });
  });

  it('does not count skipped messages as dead-lettered under partialFailure', async () => {
    const partitionA = session(1n);
    const partitionB = session(2n);
    const db = fakeReader([
      [
        poisoned(1n, 1n, partitionA),
        messageIn(partitionA, 2n),
        poisoned(3n, 2n, partitionB),
        messageIn(partitionB, 4n),
      ],
    ]);
    db.reader.commit = jest
      .fn<SdkReaderLike['commit']>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('partition 2 commit failed'));
    const handler = jest.fn<Handler>(() => Promise.resolve());
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'skip',
        partialFailure: 'per-partition',
      },
      handler,
    );
    await nextTick();
    await handle.stop();
    await handle.done;

    // Partition 1 was confirmed: its skipped message counts, but 'skip' is not
    // a dead-letter and must never inflate that counter.
    expect(handle.stats.deadLettered).toBe(0);
    expect(handle.stats.skipped).toBe(1);
    expect(handle.stats.messages).toBe(1);
    expect(handle.stats.lastFailure).toMatchObject({ phase: 'commit' });
  });

  it('counts deadLettered for every invalid message after a full commit', async () => {
    const partitionSession = session();
    const db = fakeReader([
      [
        poisoned(1n, 1n, partitionSession),
        messageIn(partitionSession, 2n),
        mismatched(3n, 1n, partitionSession),
        poisoned(4n, 1n, partitionSession),
      ],
    ]);
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      validatedTopic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: () => Promise.resolve(),
      },
      () => Promise.resolve(),
    );
    await nextTick();
    await handle.stop();
    await handle.done;
    expect(db.commits).toHaveLength(1);
    expect(handle.stats.deadLettered).toBe(3);
    expect(handle.stats.messages).toBe(1);
  });

  it('counts no dead-lettered messages when the commit fails without partialFailure', async () => {
    const partitionSession = session();
    const db = fakeReader([
      [poisoned(1n, 1n, partitionSession), messageIn(partitionSession, 2n)],
    ]);
    const hook = jest.fn((_invalid: YdbInvalidMessage) => undefined);
    db.reader.commit = () => Promise.reject(new Error('commit boom'));
    const handle = startPlainConsumer(
      { reader: db.reader, connectionName: 'default' },
      topic,
      {
        consumer: 'c',
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: hook,
      },
      () => Promise.resolve(),
    );

    await expect(handle.done).rejects.toMatchObject({ phase: 'commit' });
    // The hook ran before the failed commit, but a failed commit is not
    // progress: no counter may move.
    expect(hook).toHaveBeenCalledTimes(1);
    expect(handle.stats.deadLettered).toBe(0);
    expect(handle.stats.messages).toBe(0);
    expect(handle.stats.skipped).toBe(0);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'commit',
      commitCertainty: 'unknown',
    });
  });

  it('rejects dead-letter without a hook before the reader exists', () => {
    const reader = jest.fn();
    expect(() =>
      startPlainConsumer(
        {
          reader: reader as unknown as SdkReaderLike,
          connectionName: 'default',
        },
        topic,
        { consumer: 'dlq-worker', onInvalidMessage: 'dead-letter' },
        () => Promise.resolve(),
      ),
    ).toThrow(
      `Topic consumer "dlq-worker": onInvalidMessage 'dead-letter' requires a deadLetterInvalid hook.`,
    );
    expect(reader).not.toHaveBeenCalled();
  });

  it('rejects a hook without the dead-letter policy', () => {
    expect(() =>
      validateConsumeOptions({
        consumer: 'dlq-worker',
        deadLetterInvalid: () => undefined,
      }),
    ).toThrow(
      `Topic consumer "dlq-worker": deadLetterInvalid requires onInvalidMessage 'dead-letter'.`,
    );
    expect(() =>
      validateConsumeOptions({
        consumer: 'dlq-worker',
        onInvalidMessage: 'skip',
        deadLetterInvalid: () => undefined,
      }),
    ).toThrow(/deadLetterInvalid requires/);
  });

  it('rejects an unknown invalid-message policy', () => {
    expect(() =>
      validateConsumeOptions({
        consumer: 'dlq-worker',
        onInvalidMessage: 'drop' as YdbConsumeOptions['onInvalidMessage'],
      }),
    ).toThrow(
      `Topic consumer "dlq-worker": onInvalidMessage must be 'throw', 'skip' or 'dead-letter', got "drop".`,
    );
  });
});
