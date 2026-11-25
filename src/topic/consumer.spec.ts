import { describe, it, expect, jest } from '@jest/globals';
import { defineTopic } from './topic-definition.js';
import {
  TopicConsumerError,
  startPlainConsumer,
  type SdkReaderLike,
  type SdkMessageLike,
  type YdbConsumedMessage,
  type YdbConsumeContext,
  type YdbConsumerFailure,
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

async function nextTick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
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
        messageIn(sessionA, 1n),
        messageIn(sessionA, 2n),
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
          next: () =>
            Promise.resolve<IteratorResult<SdkMessageLike[]>>({
              done: true,
              value: undefined,
            }),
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
    await expect(handle.done).rejects.toThrow(
      'Topic read stream ended unexpectedly.',
    );
    expect(handle.stats.state).toBe('failed');
    expect(failures.map((failure) => failure.phase)).toEqual(['read']);
    await expect(handle.stop()).resolves.toBeUndefined();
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
});
