import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Driver } from '@ydbjs/core';
import type { TX } from '@ydbjs/query';
import type { YdbExecutor } from '../core/interfaces.js';
import type { YdbConsumedMessage } from './consumer.js';
import { bindTopicTransaction } from './transaction-binding.js';
import {
  createTransactionContext,
  runWithTransactionContext,
} from '../transaction/transaction-context.js';

type FakeWriterOptions = {
  topic?: string;
  producer?: string;
  onAck?: (seqNo: bigint, status?: 'written') => void;
};

function makeWriter(options: FakeWriterOptions = {}) {
  let next = 0n;
  return {
    write: jest.fn(
      (
        _payload: Uint8Array,
        extra?: {
          seqNo?: bigint;
          createdAt?: Date;
          metadataItems?: Record<string, Uint8Array>;
        },
      ) => {
        const seqNo = extra?.seqNo ?? ++next;
        options.onAck?.(seqNo, 'written');
        return seqNo;
      },
    ),
    flush: jest.fn(() => Promise.resolve(undefined)),
    close: jest.fn(() => Promise.resolve()),
    destroy: jest.fn(),
  };
}

let writers: ReturnType<typeof makeWriter>[] = [];
const client = {
  createReader: jest.fn(),
  createWriter: jest.fn((options: FakeWriterOptions) => {
    const writer = makeWriter(options);
    writers.push(writer);
    return writer;
  }),
  // A transactional writer owns no close(): the SDK finalizes it.
  createTxWriter: jest.fn(() => ({
    write: jest.fn(() => 1n),
    flush: jest.fn(() => Promise.resolve(undefined)),
  })),
};

jest.unstable_mockModule('@ydbjs/topic', () => ({ topic: () => client }));
const { YdbTopics } = await import('./ydb-topics.js');
const { defineTopic } = await import('./topic-definition.js');

const topic = defineTopic<{ id: string }>({ path: '/local/news' });
const encoder = new TextEncoder();

beforeEach(() => {
  writers = [];
  client.createReader.mockReset();
  client.createWriter.mockClear();
  client.createTxWriter.mockClear();
});

describe('YdbTopics: высокоуровневый фасад', () => {
  it('публикует типизированное значение через raw writer и producer по умолчанию', async () => {
    const topics = new YdbTopics({} as Driver, {
      connectionName: 'news-config',
      producer: 'publisher',
    });

    await expect(topics.publish(topic, { id: '1' })).resolves.toEqual({
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });

    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({ topic: '/local/news', producer: 'publisher' }),
    );
    const [payload, extra] = writers[0].write.mock.calls[0];
    expect(JSON.parse(new TextDecoder().decode(payload))).toEqual({ id: '1' });
    expect(extra?.metadataItems?.['content-type']).toEqual(
      encoder.encode('application/json'),
    );
    // Flushed by publish and once more while closing the writer.
    expect(writers[0].flush).toHaveBeenCalledTimes(2);
  });

  it('возвращает результат ручной последовательности из publish и writer', async () => {
    const topics = new YdbTopics({} as Driver);

    await expect(
      topics.publish(topic, { id: '2' }, { seqNo: 5n }),
    ).resolves.toEqual({ seqNo: 5n, status: 'written' });
    expect(writers[0].write.mock.calls[0][1]?.seqNo).toBe(5n);

    const writer = topics.writer(topic, { sequencing: 'manual' });
    writer.write({ id: '3' }, { seqNo: 6n });
    await expect(writer.flush()).resolves.toEqual([
      { seqNo: 6n, status: 'written' },
    ]);
    await writer.close();
  });

  it('пробрасывает readerOptions в SDK и отдаёт декодированные сообщения', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const sdkMessage = {
      partitionSession: new WeakRef({
        partitionId: 1n,
        topicPath: '/local/news',
      }),
      offset: 7n,
      producer: 'source',
      seqNo: 3n,
      createdAt: from.getTime(),
      metadataItems: { 'content-type': encoder.encode('application/json') },
      payload: encoder.encode(JSON.stringify({ id: '42' })),
    };
    const reader = {
      read: async function* (options: { signal?: AbortSignal }) {
        yield [sdkMessage];
        // Idle read: the consumer loop stops only through its own signal.
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) resolve();
          else
            options.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
        });
      },
      commit: jest.fn(() => Promise.resolve()),
      close: jest.fn(() => Promise.resolve()),
      destroy: jest.fn(),
    };
    client.createReader.mockReturnValueOnce(reader);
    const topics = new YdbTopics({} as Driver, {
      connectionName: 'news-config',
    });
    const received: YdbConsumedMessage<{ id: string }>[] = [];
    let handled!: () => void;
    const handledPromise = new Promise<void>((resolve) => (handled = resolve));

    const handle = topics.consume(
      topic,
      {
        consumer: 'processor',
        batchSize: 2,
        readerOptions: { from, maxLag: 10, partitionIds: [1n] },
      },
      (batch, ctx) => {
        received.push(...batch);
        expect(ctx.connectionName).toBe('news-config');
        expect(ctx.topicPath).toBe('/local/news');
        handled();
      },
    );
    await handledPromise;
    await handle.stop();

    expect(client.createReader).toHaveBeenCalledWith({
      topic: {
        path: '/local/news',
        readFrom: from,
        maxLag: 10,
        partitionIds: [1n],
      },
      consumer: 'processor',
    });
    expect(received[0]).toMatchObject({
      value: { id: '42' },
      topicPath: '/local/news',
      partitionId: 1n,
      offset: 7n,
      messageId: '/local/news:1:7',
    });
    expect(received[0].createdAt).toBeInstanceOf(Date);
    expect(reader.commit).toHaveBeenCalledTimes(1);
    expect(handle.stats.state).toBe('stopped');
  });

  it('запрещает plain-публикацию внутри ambient-транзакции', async () => {
    const driver = {} as Driver;
    const trx = Object.assign(() => undefined, {
      sessionId: 'session',
      transactionId: 'transaction',
      onCommit: jest.fn(),
      onRollback: jest.fn(),
      onClose: jest.fn(),
    }) as unknown as YdbExecutor & TX;
    bindTopicTransaction(trx, trx, driver);
    const topics = new YdbTopics(driver);

    await expect(
      runWithTransactionContext(
        createTransactionContext({
          trx,
          db: trx,
          transactionId: Symbol(),
          ambient: true,
        }),
        () => topics.publish(topic, { id: '4' }),
      ),
    ).rejects.toThrow('cannot run inside a transaction');
  });
});
