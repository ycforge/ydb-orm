import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import type { Driver } from '@ydbjs/core';
import type { TX } from '@ydbjs/query';
import type { YdbExecutor } from '../core/interfaces.js';
import type { YdbConsumedMessage } from './consumer.js';
import { acquireProducer } from './producer-registry.js';
import { bindTopicTransaction } from './transaction-binding.js';
import {
  createTransactionContext,
  runWithTransactionContext,
} from '../transaction/transaction-context.js';

type FakeWriterOptions = {
  topic?: string;
  producer?: string;
  partitionId?: bigint;
  messageGroupId?: string;
  onAck?: (seqNo: bigint, status?: 'written') => void;
};

function makeWriter(options: FakeWriterOptions = {}) {
  let next = 0n;
  const closeMock = jest.fn((_signal?: AbortSignal) => Promise.resolve());
  const destroyMock = jest.fn();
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
    close: closeMock,
    closeMock,
    destroy: destroyMock,
    destroyMock,
  };
}

const encoder = new TextEncoder();

/** Mimics the SDK message: commit validates `alive` on the original object. */
class FakeSdkMessage {
  // Strong reference: the WeakRef below must stay dereferenceable at commit.
  readonly session = { partitionId: 1n, topicPath: '/local/news' };
  readonly partitionSession = new WeakRef(this.session);
  readonly producer = 'source';
  readonly seqNo = 3n;
  readonly createdAt = Date.now();
  readonly metadataItems = {
    'content-type': encoder.encode('application/json'),
  };

  constructor(
    readonly offset: bigint,
    readonly payload: Uint8Array,
  ) {}

  get alive(): boolean {
    return true;
  }
}

let writers: ReturnType<typeof makeWriter>[] = [];
const client = {
  createReader: jest.fn(),
  createWriter: jest.fn((options: FakeWriterOptions) => {
    const writer = makeWriter(options);
    writers.push(writer);
    return writer;
  }),
  // A transactional writer owns no close(): the SDK finalizes it. The mock
  // keeps the SDK signature so assertions can match the transaction argument.
  createTxWriter: jest.fn((_tx: unknown, _options?: FakeWriterOptions) => ({
    write: jest.fn(() => 1n),
    flush: jest.fn(() => Promise.resolve(undefined)),
  })),
  createTxReader: jest.fn(() => ({ read: jest.fn() })),
};

jest.unstable_mockModule('@ydbjs/topic', () => ({ topic: () => client }));
const { YdbTopics } = await import('./ydb-topics.js');
const { defineTopic } = await import('./topic-definition.js');

const topic = defineTopic<{ id: string }>({ path: '/local/news' });

function idleReader(events: string[] = []) {
  return {
    read: async function* (options: { signal?: AbortSignal }) {
      // An idle batch keeps the loop reading; shutdown is driven by the signal.
      yield [];
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    },
    commit: jest.fn(() => Promise.resolve()),
    close: jest.fn(() => {
      events.push('reader-close');
      return Promise.resolve();
    }),
    destroy: jest.fn(),
  };
}

/** Yields one batch, then stays idle until the consumer signal aborts. */
function batchReader(message: FakeSdkMessage, events: string[] = []) {
  const reader = idleReader(events);
  return {
    ...reader,
    read: async function* (options: { signal?: AbortSignal }) {
      yield [message];
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    },
  };
}

beforeEach(() => {
  writers = [];
  client.createReader.mockReset();
  client.createWriter.mockClear();
  client.createTxWriter.mockClear();
  client.createTxReader.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('YdbTopics: высокоуровневый фасад', () => {
  it('публикует типизированное значение через raw writer и producer по умолчанию', async () => {
    const topics = new YdbTopics({} as Driver, {
      connectionName: 'news-config',
      producer: 'publisher',
    });

    await expect(topics.publish(topic, { id: '1' })).resolves.toEqual({
      status: 'aggregate',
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

  it('пробрасывает readerOptions в SDK и коммитит исходные SDK-сообщения', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const sdkMessage = new FakeSdkMessage(
      7n,
      encoder.encode(JSON.stringify({ id: '42' })),
    );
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
      commit: jest.fn((messages: FakeSdkMessage[]) => {
        for (const message of messages) {
          if (!(message instanceof FakeSdkMessage))
            throw new Error('Cannot commit an adapted wrapper');
          if (!message.alive) throw new Error('Cannot commit dead message');
        }
        return Promise.resolve();
      }),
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
    expect(reader.commit.mock.calls[0][0][0]).toBe(sdkMessage);
    expect(handle.stats.state).toBe('stopped');
  });

  it('в ambient-транзакции publish становится staged, а writer/consume остаются под guard', async () => {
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
    const context = createTransactionContext({
      trx,
      db: trx,
      transactionId: Symbol(),
      ambient: true,
    });

    await runWithTransactionContext(context, async () => {
      await expect(topics.publish(topic, { id: '4' })).resolves.toEqual({
        status: 'staged',
      });
      await expect(
        topics.publishMany(topic, [{ value: { id: '5' } }]),
      ).resolves.toEqual([{ status: 'staged' }]);
      expect(() => topics.writer(topic)).toThrow(
        'cannot run inside a transaction',
      );
      expect(() =>
        topics.consume(topic, { consumer: 'processor' }, () => undefined),
      ).toThrow('plain consumer');
      await Promise.resolve();
    });

    expect(client.createTxWriter).toHaveBeenCalledTimes(2);
    expect(client.createWriter).not.toHaveBeenCalled();
    expect(client.createReader).not.toHaveBeenCalled();
    expect(client.createTxReader).not.toHaveBeenCalled();
  });

  it('в не-ambient транзакции publish требует явный { trx }', async () => {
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
    const context = createTransactionContext({
      trx,
      db: trx,
      transactionId: Symbol(),
      ambient: false,
    });

    await runWithTransactionContext(context, async () => {
      // The facade resolves the transaction synchronously, so the plain-path
      // guard throws before a promise is created.
      expect(() => topics.publish(topic, { id: '4' })).toThrow(
        'escape the active transaction',
      );
      await expect(
        topics.publish(topic, { id: '5' }, { trx }),
      ).resolves.toEqual({ status: 'staged' });
      await Promise.resolve();
    });

    expect(client.createWriter).not.toHaveBeenCalled();
    expect(client.createTxWriter).toHaveBeenCalledTimes(1);
  });

  it('forbids combining an explicit trx with a manual seqNo', () => {
    const call = (topics: InstanceType<typeof YdbTopics>, trx: YdbExecutor) =>
      // @ts-expect-error manual seqNo is not allowed together with { trx }
      topics.publish(topic, { id: '1' }, { trx, seqNo: 1n });
    expect(typeof call).toBe('function');
  });

  it('запрещает запуск транзакционного consumer внутри активной транзакции', async () => {
    const driver = {} as Driver;
    const trx = Object.assign(() => undefined, {
      sessionId: 'session',
      transactionId: 'transaction',
      onCommit: jest.fn(),
      onRollback: jest.fn(),
      onClose: jest.fn(),
    }) as unknown as YdbExecutor & TX;
    bindTopicTransaction(trx, trx, driver);
    const { YdbTransactionManager } =
      await import('../transaction/transaction.manager.js');
    const topics = new YdbTopics(driver);
    const transactions = new YdbTransactionManager(
      (() => undefined) as unknown as YdbExecutor,
    );
    const context = createTransactionContext({
      trx,
      db: trx,
      transactionId: Symbol(),
      ambient: true,
    });

    await runWithTransactionContext(context, async () => {
      expect(() =>
        topics.consumeTransactional(
          topic,
          { consumer: 'processor', transactions },
          () => undefined,
        ),
      ).toThrow('cannot start inside an active transaction');
      await Promise.resolve();
    });
    expect(client.createTxReader).not.toHaveBeenCalled();
    await topics.close();
  });

  it('останавливает consumer до закрытия raw-ресурсов', async () => {
    const events: string[] = [];
    const reader = idleReader(events);
    client.createReader.mockReturnValueOnce(reader);
    const topics = new YdbTopics({} as Driver);
    const handle = topics.consume(
      topic,
      { consumer: 'processor' },
      () => undefined,
    );
    const rawClose = topics.raw.close.bind(topics.raw);
    jest.spyOn(topics.raw, 'close').mockImplementation(async () => {
      events.push('raw-close');
      await rawClose();
    });

    await topics.close();

    expect(events).toEqual(['reader-close', 'raw-close']);
    expect(handle.stats.state).toBe('stopped');
  });

  it('закрывает открытые writer и освобождает producer при shutdown', async () => {
    const topics = new YdbTopics({} as Driver, {
      connectionName: 'shutdown-writers',
    });
    topics.writer(topic, { producer: 'held' });
    expect(() => topics.writer(topic, { producer: 'held' })).toThrow(
      'already owned',
    );

    await topics.close();

    const release = acquireProducer('shutdown-writers', 'held');
    expect(release).toBeInstanceOf(Function);
    release();
  });

  it('сливает буфер user-held writer при shutdown', async () => {
    const topics = new YdbTopics({} as Driver);
    const writer = topics.writer(topic);
    writer.write({ id: 'buffered' });

    await topics.close();

    const sdk = writers[0];
    expect(sdk.flush).toHaveBeenCalled();
    // The graceful path closes the SDK writer; the abort path would only
    // destroy it.
    expect(sdk.closeMock).toHaveBeenCalled();
  });

  it('прерывает writer и логирует остаток, если drain не уложился в таймаут', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const topics = new YdbTopics({} as Driver, { shutdownTimeoutMs: 10 });
    const writer = topics.writer(topic);
    writer.write({ id: 'stuck' });
    const sdk = writers[0];
    sdk.flush = jest.fn(
      (_signal?: AbortSignal): Promise<undefined> =>
        new Promise<undefined>(() => undefined),
    );

    await topics.close();

    expect(sdk.destroyMock).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('1 outstanding result(s)'),
    );
    warn.mockRestore();
  });

  it('отклоняет невалидные параметры consume до создания reader', () => {
    const topics = new YdbTopics({} as Driver);

    expect(() =>
      topics.consume(
        topic,
        { consumer: 'processor', batchSize: 0 },
        () => undefined,
      ),
    ).toThrow(RangeError);
    expect(() =>
      topics.consume(
        topic,
        { consumer: 'processor', waitMs: 300_001 },
        () => undefined,
      ),
    ).toThrow(RangeError);
    expect(client.createReader).not.toHaveBeenCalled();
  });

  it('передаёт signal закрытия writer в SDK', async () => {
    const topics = new YdbTopics({} as Driver);
    const writer = topics.writer(topic);
    const controller = new AbortController();

    await writer.close(controller.signal);

    expect(writers[0].closeMock).toHaveBeenCalledWith(controller.signal);
  });

  it('не теряет consumer, если stop не уложился в shutdown-таймаут', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const topics = new YdbTopics({} as Driver, { shutdownTimeoutMs: 20 });
    client.createReader.mockReturnValueOnce(
      batchReader(
        new FakeSdkMessage(0n, encoder.encode(JSON.stringify({ id: '1' }))),
      ),
    );
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>(
      (resolve) => (releaseHandler = resolve),
    );
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));
    const handle = topics.consume(
      topic,
      { consumer: 'processor' },
      async () => {
        started();
        await handlerGate;
      },
    );
    await startedPromise;
    const stop = jest.spyOn(handle, 'stop');
    let settled = false;
    void handle.done.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await topics.close();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    // Still registered: a later close retries the stop.
    await topics.close();
    expect(stop).toHaveBeenCalledTimes(2);

    releaseHandler();
    await handle.done;
    await Promise.resolve();
    expect(settled).toBe(true);

    // Removed once `done` settles.
    await topics.close();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('закрывает writer in-flight публикации и освобождает producer', async () => {
    const topics = new YdbTopics({} as Driver, {
      connectionName: 'inflight-publish',
    });
    let releaseFirstFlush!: () => void;
    let flushCalls = 0;
    let sdkWriter: ReturnType<typeof makeWriter> | undefined;
    client.createWriter.mockImplementationOnce((options: FakeWriterOptions) => {
      const writer = makeWriter(options);
      writer.flush = jest.fn((): Promise<undefined> => {
        flushCalls += 1;
        if (flushCalls === 1)
          return new Promise<undefined>((resolve) => {
            releaseFirstFlush = () => resolve(undefined);
          });
        return Promise.resolve(undefined);
      });
      sdkWriter = writer;
      return writer;
    });

    const publishing = topics.publish(
      topic,
      { id: 'inflight' },
      { producer: 'live' },
    );
    // The publish is in flight: it is waiting for its first flush.
    expect(flushCalls).toBe(1);

    await topics.close();

    // Shutdown aborts the writer instead of flushing it.
    expect(sdkWriter?.destroyMock).toHaveBeenCalled();
    expect(sdkWriter?.closeMock).not.toHaveBeenCalled();
    const release = acquireProducer('inflight-publish', 'live');
    expect(release).toBeInstanceOf(Function);
    release();

    releaseFirstFlush();
    // The publish still owns its result: the shutdown abort did not drain it.
    await expect(publishing).resolves.toEqual({
      status: 'aggregate',
      acknowledged: 1,
      skipped: 0,
      indeterminate: 0,
    });
  });

  it('ограничивает raw.close по времени и уничтожает зависший ресурс', async () => {
    const topics = new YdbTopics({} as Driver, { shutdownTimeoutMs: 10 });
    const hanging = makeWriter();
    hanging.close = jest.fn(
      (_signal?: AbortSignal): Promise<void> =>
        new Promise<void>(() => undefined),
    );
    client.createWriter.mockReturnValueOnce(hanging);
    topics.raw.createWriter({ topic: '/local/news' });

    await expect(topics.close()).resolves.toBeUndefined();

    expect(hanging.destroyMock).toHaveBeenCalled();
  });

  it('применяет дедлайн, если raw.close уже начат без сигнала', async () => {
    const topics = new YdbTopics({} as Driver, { shutdownTimeoutMs: 10 });
    const hanging = makeWriter();
    hanging.close = jest.fn(
      (_signal?: AbortSignal): Promise<void> =>
        new Promise<void>(() => undefined),
    );
    client.createWriter.mockReturnValueOnce(hanging);
    topics.raw.createWriter({ topic: '/local/news' });

    // The unbounded raw close is already in flight and caches its promise.
    const unbounded = topics.raw.close();
    await Promise.resolve();

    // A later bounded close must still apply the deadline to the shared core.
    await expect(topics.close()).resolves.toBeUndefined();

    expect(hanging.destroyMock).toHaveBeenCalled();
    // The core settled after the deadline aborted its graceful waits.
    await expect(unbounded).resolves.toBeUndefined();
  });

  it('валидирует shutdownTimeoutMs', () => {
    expect(
      () => new YdbTopics({} as Driver, { shutdownTimeoutMs: 1.5 }),
    ).toThrow(RangeError);
    expect(
      () => new YdbTopics({} as Driver, { shutdownTimeoutMs: -1 }),
    ).toThrow(RangeError);
    expect(
      () =>
        new YdbTopics({} as Driver, {
          shutdownTimeoutMs: Number.POSITIVE_INFINITY,
        }),
    ).toThrow(RangeError);
    expect(
      () => new YdbTopics({} as Driver, { shutdownTimeoutMs: Number.NaN }),
    ).toThrow(RangeError);
    // Node clamps timer delays above 2^31 - 1.
    expect(
      () => new YdbTopics({} as Driver, { shutdownTimeoutMs: 2 ** 31 }),
    ).toThrow(RangeError);
    expect(
      () => new YdbTopics({} as Driver, { shutdownTimeoutMs: 0 }),
    ).not.toThrow();
    expect(
      () => new YdbTopics({} as Driver, { shutdownTimeoutMs: 2 ** 31 - 1 }),
    ).not.toThrow();
  });

  it('при уже отменённом сигнале уничтожает ресурсы без graceful close', async () => {
    const topics = new YdbTopics({} as Driver);
    const writer = makeWriter();
    client.createWriter.mockReturnValueOnce(writer);
    topics.raw.createWriter({ topic: '/local/news' });
    const controller = new AbortController();
    controller.abort();

    await expect(topics.raw.close(controller.signal)).resolves.toBeUndefined();

    expect(writer.closeMock).not.toHaveBeenCalled();
    expect(writer.destroyMock).toHaveBeenCalled();
  });

  it('не маскирует ошибку закрытия ресурса дедлайном', async () => {
    const topics = new YdbTopics({} as Driver, { shutdownTimeoutMs: 10 });
    const failure = new Error('close boom');
    const failing = makeWriter();
    failing.close = jest.fn(() => Promise.reject(failure));
    const hanging = makeWriter();
    hanging.close = jest.fn(
      (_signal?: AbortSignal): Promise<void> =>
        new Promise<void>(() => undefined),
    );
    client.createWriter
      .mockReturnValueOnce(failing)
      .mockReturnValueOnce(hanging);
    topics.raw.createWriter({ topic: '/local/news' });
    topics.raw.createWriter({ topic: '/local/processed' });

    let caught: unknown;
    try {
      await topics.close();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toContain(failure);
    expect(hanging.destroyMock).toHaveBeenCalled();
  });

  it('не блокирует close(), если handler ждёт его завершения', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const topics = new YdbTopics({} as Driver, { shutdownTimeoutMs: 20 });
    client.createReader.mockReturnValueOnce(
      batchReader(
        new FakeSdkMessage(0n, encoder.encode(JSON.stringify({ id: '1' }))),
      ),
    );
    let closePromise: Promise<void> | undefined;
    let handlerFinished = false;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => (started = resolve));

    const handle = topics.consume(
      topic,
      { consumer: 'processor' },
      async () => {
        closePromise = topics.close();
        started();
        await closePromise;
        handlerFinished = true;
      },
    );

    await startedPromise;
    await closePromise!;
    await handle.done;

    expect(handlerFinished).toBe(true);
    expect(handle.stats.state).toBe('stopped');
    expect(warn).toHaveBeenCalled();
  });
});

describe('YdbTopics: messageGroupId', () => {
  function boundTransaction(driver: Driver): YdbExecutor & TX {
    const trx = Object.assign(() => undefined, {
      sessionId: 'session',
      transactionId: 'transaction',
      onCommit: jest.fn(),
      onRollback: jest.fn(),
      onClose: jest.fn(),
    }) as unknown as YdbExecutor & TX;
    bindTopicTransaction(trx, trx, driver);
    return trx;
  }

  it('publish forwards the group to the SDK writer', async () => {
    const topics = new YdbTopics({} as Driver);
    await topics.publish(topic, { id: '1' }, { messageGroupId: 'account-42' });
    expect(client.createWriter).toHaveBeenCalledTimes(1);
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({ messageGroupId: 'account-42' }),
    );
  });

  it('publishMany forwards the group once per writer, not per message', async () => {
    const topics = new YdbTopics({} as Driver);
    await topics.publishMany(
      topic,
      [{ value: { id: '1' } }, { value: { id: '2' } }],
      { messageGroupId: 'account-42' },
    );
    expect(client.createWriter).toHaveBeenCalledTimes(1);
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({ messageGroupId: 'account-42' }),
    );
    expect(writers[0].write).toHaveBeenCalledTimes(2);
  });

  it('staged publish forwards the group to the transaction writer', async () => {
    const driver = {} as Driver;
    const trx = boundTransaction(driver);
    const topics = new YdbTopics(driver);
    await expect(
      topics.publish(topic, { id: '1' }, { trx, messageGroupId: 'account-42' }),
    ).resolves.toEqual({ status: 'staged' });
    expect(client.createTxWriter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ messageGroupId: 'account-42' }),
    );
    expect(client.createWriter).not.toHaveBeenCalled();
  });

  it('staged publishMany forwards the group to the transaction writer', async () => {
    const driver = {} as Driver;
    const trx = boundTransaction(driver);
    const topics = new YdbTopics(driver);
    await expect(
      topics.publishMany(
        topic,
        [{ value: { id: '1' } }, { value: { id: '2' } }],
        { trx, messageGroupId: 'account-42' },
      ),
    ).resolves.toEqual([{ status: 'staged' }, { status: 'staged' }]);
    expect(client.createTxWriter).toHaveBeenCalledTimes(1);
    expect(client.createTxWriter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ messageGroupId: 'account-42' }),
    );
  });

  it('raw createWriter forwards the group', () => {
    const topics = new YdbTopics({} as Driver);
    topics.raw.createWriter({
      topic: '/local/news',
      messageGroupId: 'account-42',
    });
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({ messageGroupId: 'account-42' }),
    );
  });

  it('raw createWriter rejects the group together with partitionId before any SDK call', () => {
    const topics = new YdbTopics({} as Driver);
    expect(() =>
      topics.raw.createWriter({
        topic: '/local/news',
        partitionId: 1n,
        messageGroupId: 'account-42',
      }),
    ).toThrow(/TOPIC_MESSAGE_GROUP_CONFLICT/);
    expect(client.createWriter).not.toHaveBeenCalled();
  });

  it('rejects an invalid group before any SDK writer exists', async () => {
    const topics = new YdbTopics({} as Driver);
    await expect(
      topics.publish(topic, { id: '1' }, { messageGroupId: '' }),
    ).rejects.toMatchObject({
      name: 'TopicMessageGroupError',
      code: 'TOPIC_MESSAGE_GROUP_INVALID',
    });
    expect(client.createWriter).not.toHaveBeenCalled();
  });

  it('creates one writer per publish call, each with its own group', async () => {
    const topics = new YdbTopics({} as Driver);
    await topics.publish(topic, { id: '1' }, { messageGroupId: 'group-a' });
    await topics.publish(topic, { id: '2' }, { messageGroupId: 'group-b' });
    expect(client.createWriter).toHaveBeenCalledTimes(2);
    expect(
      client.createWriter.mock.calls.map(([options]) => options.messageGroupId),
    ).toEqual(['group-a', 'group-b']);
  });

  it('keeps one group for the whole writer handle', async () => {
    const topics = new YdbTopics({} as Driver);
    const writer = topics.writer(topic, { messageGroupId: 'account-42' });
    writer.write({ id: '1' });
    writer.write({ id: '2' });
    await writer.flush();
    await writer.close();
    expect(client.createWriter).toHaveBeenCalledTimes(1);
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({ messageGroupId: 'account-42' }),
    );
  });

  it('omits messageGroupId from SDK options when it is not provided', async () => {
    const topics = new YdbTopics({} as Driver);
    await topics.publish(topic, { id: '1' });
    const [options] = client.createWriter.mock.calls[0];
    expect('messageGroupId' in options).toBe(false);
  });

  it('rejects a JS-provided partitionId on the high-level writer', () => {
    const topics = new YdbTopics({} as Driver);
    expect(() => topics.writer(topic, { partitionId: 1n } as never)).toThrow(
      'partitionId is not supported',
    );
    expect(() =>
      topics.writer(topic, {
        partitionId: 1n,
        messageGroupId: 'account-42',
      } as never),
    ).toThrow(/TOPIC_MESSAGE_GROUP_CONFLICT/);
    expect(client.createWriter).not.toHaveBeenCalled();
  });

  it('rejects a JS-provided partitionId in publish and publishMany', () => {
    const topics = new YdbTopics({} as Driver);
    expect(() =>
      topics.publish(topic, { id: '1' }, { partitionId: 1n } as never),
    ).toThrow('partitionId is not supported');
    expect(() =>
      topics.publishMany(topic, [{ value: { id: '1' } }], {
        partitionId: 1n,
      } as never),
    ).toThrow('partitionId is not supported');
    expect(client.createWriter).not.toHaveBeenCalled();
  });

  it('defaults the producer of a grouped writer and publish to the group', async () => {
    const topics = new YdbTopics({} as Driver);
    const writer = topics.writer(topic, { messageGroupId: 'group-high-level' });
    writer.write({ id: '1' });
    await writer.flush();
    await writer.close();
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        producer: 'group-high-level',
        messageGroupId: 'group-high-level',
      }),
    );

    await topics.publish(
      topic,
      { id: '2' },
      {
        messageGroupId: 'group-publish',
      },
    );
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        producer: 'group-publish',
        messageGroupId: 'group-publish',
      }),
    );
  });

  it('raw createWriter defaults the producer to the group', () => {
    const topics = new YdbTopics({} as Driver);
    topics.raw.createWriter({
      topic: '/local/news',
      messageGroupId: 'group-raw',
    });
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        producer: 'group-raw',
        messageGroupId: 'group-raw',
      }),
    );
  });

  it('accepts a constructor default producer equal to the group', async () => {
    const topics = new YdbTopics({} as Driver, { producer: 'group-default' });
    await topics.publish(
      topic,
      { id: '1' },
      {
        messageGroupId: 'group-default',
      },
    );
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        producer: 'group-default',
        messageGroupId: 'group-default',
      }),
    );
  });

  it('lets an explicit producer override the constructor default', async () => {
    const topics = new YdbTopics({} as Driver, {
      producer: 'default-producer',
    });
    await topics.publish(
      topic,
      { id: '1' },
      {
        producer: 'group-explicit',
        messageGroupId: 'group-explicit',
      },
    );
    expect(client.createWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        producer: 'group-explicit',
        messageGroupId: 'group-explicit',
      }),
    );
  });

  it('rejects a constructor default producer that differs from the group', async () => {
    const topics = new YdbTopics({} as Driver, {
      producer: 'default-producer',
    });
    await expect(
      topics.publish(topic, { id: '1' }, { messageGroupId: 'group-other' }),
    ).rejects.toMatchObject({ code: 'TOPIC_MESSAGE_GROUP_CONFLICT' });
    expect(() =>
      topics.writer(topic, { messageGroupId: 'group-writer-other' }),
    ).toThrow(/TOPIC_MESSAGE_GROUP_CONFLICT/);
    expect(client.createWriter).not.toHaveBeenCalled();
  });

  it('defaults the producer of staged publish and publishMany', async () => {
    const driver = {} as Driver;
    const trx = boundTransaction(driver);
    const topics = new YdbTopics(driver);
    await topics.publish(
      topic,
      { id: '1' },
      {
        trx,
        messageGroupId: 'group-staged',
      },
    );
    expect(client.createTxWriter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        producer: 'group-staged',
        messageGroupId: 'group-staged',
      }),
    );

    await topics.publishMany(topic, [{ value: { id: '2' } }], {
      trx,
      messageGroupId: 'group-staged-batch',
    });
    expect(client.createTxWriter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        producer: 'group-staged-batch',
        messageGroupId: 'group-staged-batch',
      }),
    );
  });
});
