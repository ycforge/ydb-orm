import { describe, it, expect, jest } from '@jest/globals';
import { defineTopic } from './topic-definition.js';
import {
  startPlainConsumer,
  type SdkReaderLike,
  type SdkMessageLike,
  type YdbConsumedMessage,
  type YdbConsumeContext,
} from './consumer.js';

type Handler = (
  b: readonly YdbConsumedMessage<{ id: string }>[],
  c: YdbConsumeContext,
) => Promise<void>;

function message(offset: bigint, partitionId = 1n): SdkMessageLike {
  return {
    partitionSession: new WeakRef({ partitionId, topicPath: '/local/news' }),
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
});
