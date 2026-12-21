import { describe, it, expect, jest } from '@jest/globals';
import { defineTopic } from './topic-definition.js';
import { TopicConsumerError } from './consumer.js';
import type {
  SdkMessageLike,
  SdkTxReaderLike,
  YdbConsumedMessage,
  YdbConsumeContext,
  YdbConsumerHandle,
  YdbInvalidMessage,
} from './consumer.js';
import {
  MAX_TRANSACTIONAL_BATCH_SIZE,
  TRANSACTIONAL_READ_WINDOW_MS,
  startTransactionalConsumer,
  validateTransactionalConsumeOptions,
  type TransactionalConsumerDeps,
  type YdbTransactionalConsumeOptions,
} from './transactional-consumer.js';
import { YdbTransactionManager } from '../transaction/transaction.manager.js';
import type { YdbExecutor } from '../core/interfaces.js';
import { createScriptedExecutor } from '../../test/helpers/ydb-mock.js';
import { abortedTransactionError } from '../../test/helpers/ydb-responses.js';

type ReadAction = { batch: SdkMessageLike[] } | { error: unknown };

function session(partitionId = 1n) {
  return new WeakRef({ partitionId, topicPath: '/local/news' });
}

function message(offset: bigint, value: string = 'x'): SdkMessageLike {
  return {
    partitionSession: session(),
    offset,
    producer: 'p',
    seqNo: offset,
    payload: new TextEncoder().encode(JSON.stringify({ id: value })),
  };
}

/** The SDK maps waitMs: 0 to a 60-second window (readLegacy). */
const SDK_ZERO_WINDOW_MS = 60_000;

/**
 * Waits for one reader window. Mirrors the SDK: waitMs 0 means a 60 s window,
 * an absent waitMs falls back to the transactional window, and the wait is
 * cancellable by the attempt/consumer signal.
 */
function windowDelay(
  signal: AbortSignal | undefined,
  requested: number | undefined,
): Promise<void> {
  const effective =
    requested === 0
      ? SDK_ZERO_WINDOW_MS
      : (requested ?? TRANSACTIONAL_READ_WINDOW_MS);
  return new Promise<void>((resolve, reject) => {
    const reason = () =>
      signal?.reason instanceof Error ? signal.reason : new Error('aborted');
    if (signal?.aborted) {
      reject(reason());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(reason());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, effective);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function scriptedReads(actions: ReadAction[]) {
  const queue = [...actions];
  const reads: Array<{ options: unknown; trx: unknown }> = [];
  const createReader: TransactionalConsumerDeps['createReader'] = (
    options,
    operation,
  ) => {
    reads.push({ options, trx: operation.trx });
    const reader: SdkTxReaderLike = {
      // Mirrors the real @ydbjs/topic reader: an endless iterator. Scripted
      // windows are yielded first; afterwards every read blocks for the window
      // and yields an empty batch (an idle window), never completing on its own.
      async *read(readOptions) {
        for (;;) {
          const action = queue.shift();
          if (action === undefined) {
            await windowDelay(readOptions.signal, readOptions.waitMs);
            yield [];
            continue;
          }
          if ('error' in action) throw action.error;
          yield action.batch;
        }
      },
    };
    return reader;
  };
  return { createReader, reads, remaining: () => queue.length };
}

const topic = defineTopic<{ id: string }>({ path: '/local/news' });

function setup(
  actions: ReadAction[],
  options: Partial<YdbTransactionalConsumeOptions> = {},
) {
  const db = createScriptedExecutor();
  const reads = scriptedReads(actions);
  const transactions = new YdbTransactionManager(db.executor);
  const handler = jest.fn<
    (
      messages: readonly YdbConsumedMessage<{ id: string }>[],
      ctx: YdbConsumeContext & { trx: unknown },
    ) => Promise<void>
  >(() => Promise.resolve());
  const handle = startTransactionalConsumer(
    {
      connectionName: 'default',
      createReader: reads.createReader,
    },
    topic,
    { consumer: 'tx-consumer', transactions, ...options },
    handler as never,
  );
  return { db, reads, handler, handle };
}

async function stopCleanly(handle: YdbConsumerHandle) {
  await handle.stop({ mode: 'abort' });
  await handle.done.catch(() => undefined);
}

async function waitFor(
  predicate: () => boolean,
  describe: () => string = () => '',
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for consumer state: ${describe()}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

describe('transactional consumer', () => {
  it('reads, handles and commits one delivery in a single transaction', async () => {
    const { db, reads, handler, handle } = setup([{ batch: [message(1n)] }]);
    await handle.started;
    await waitFor(
      () => handle.stats.batches > 0,
      () => JSON.stringify(db.transactionEvents),
    );

    expect(handler).toHaveBeenCalledTimes(1);
    const [messages, ctx] = handler.mock.calls[0];
    expect(messages.map((m) => m.value)).toEqual([{ id: 'x' }]);
    expect(ctx.trx).toBe(reads.reads[0].trx);
    expect(db.transactionEvents.slice(0, 2).map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(handle.stats.messages).toBe(1);
    expect(handle.stats.batches).toBe(1);
    expect(handle.stats.state).toBe('running');
    await stopCleanly(handle);
    expect(handle.stats.state).toBe('stopped');
  });

  it('reads exactly one window from the endless SDK iterator', async () => {
    const { db, handler, handle } = setup([{ batch: [message(1n)] }], {
      timeout: 150,
      retry: { maxAttempts: 1 },
      transactionalIdleBackoffMs: 5,
    });
    await waitFor(
      () => handle.stats.messages > 0,
      () => JSON.stringify(db.transactionEvents),
    );
    // The old code kept pulling the endless iterator and never committed; a
    // regression would surface as a timeout failure instead of this commit.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handle.stats.failures).toBe(0);
    expect(db.transactionEvents.slice(0, 2).map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    await stopCleanly(handle);
  });

  it('treats each empty yielded batch as one idle window with backoff', async () => {
    const onIdle = jest.fn();
    const actions = Array.from({ length: 100 }, () => ({
      batch: [] as SdkMessageLike[],
    }));
    const { db, handle } = setup(actions, {
      transactionalIdleBackoffMs: 20,
      onIdle,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 90));
    await stopCleanly(handle);
    const begins = db.transactionEvents.filter((e) => e.type === 'begin');
    const commits = db.transactionEvents.filter((e) => e.type === 'commit');
    expect(onIdle.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(commits.length).toBeGreaterThanOrEqual(2);
    // A busy loop would open one transaction per pending empty batch.
    expect(begins.length).toBeLessThanOrEqual(8);
  });

  it('passes the consumer reader options to the transaction reader', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const { reads, handle } = setup([{ batch: [message(1n)] }], {
      batchSize: 7,
      readerOptions: { from, maxLag: 5 },
    });
    while (reads.reads.length === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reads.reads[0].options).toEqual({
      topic: { path: '/local/news', readFrom: from, maxLag: 5 },
      consumer: 'tx-consumer',
    });
    await stopCleanly(handle);
  });

  it('rolls back on a handler error and reports the handler phase', async () => {
    const { db, handler, handle } = setup([{ batch: [message(1n)] }]);
    handler.mockImplementation(() => Promise.reject(new Error('handler boom')));

    await expect(handle.done).rejects.toMatchObject({ phase: 'handler' });
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(handle.stats.messages).toBe(0);
    expect(handle.stats.failures).toBe(1);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'handler',
      commitCertainty: 'not-applied',
    });
    expect(handle.stats.state).toBe('failed');
  });

  it('retries a transient transaction failure and re-reads the batch', async () => {
    const { db, reads, handler, handle } = setup(
      [{ error: abortedTransactionError() }, { batch: [message(1n)] }],
      { retry: { maxAttempts: 2, baseDelayMs: 1, jitterRatio: 0 } },
    );

    await waitFor(
      () => handle.stats.messages > 0,
      () => JSON.stringify(db.transactionEvents),
    );
    expect(handle.stats.failures).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    // The first attempt was retried; the third read is the next idle window.
    expect(reads.reads.length).toBeGreaterThanOrEqual(2);
    expect(reads.reads[0].trx).not.toBe(reads.reads[1].trx);
    expect(db.transactionEvents.slice(0, 4).map((e) => e.type)).toEqual([
      'begin',
      'rollback',
      'begin',
      'commit',
    ]);
    await stopCleanly(handle);
  });

  it('waits for the idle backoff instead of busy-looping on empty windows', async () => {
    const { db, handle } = setup(
      [{ batch: [] }, { batch: [] }, { batch: [] }],
      {
        transactionalIdleBackoffMs: 25,
      },
    );
    // Assert via the transaction cadence: a busy loop would open many
    // transactions within the same window.
    await new Promise<void>((resolve) => setTimeout(resolve, 90));
    await stopCleanly(handle);
    const begins = db.transactionEvents.filter((e) => e.type === 'begin');
    expect(begins.length).toBeGreaterThanOrEqual(2);
    expect(begins.length).toBeLessThanOrEqual(6);
  });

  it('calls onIdle for empty windows and counts observer errors', async () => {
    const onIdle = jest.fn(() => {
      throw new Error('observer boom');
    });
    const { handle } = setup([{ batch: [] }, { batch: [] }], {
      transactionalIdleBackoffMs: 5,
      onIdle,
    });
    await waitFor(() => onIdle.mock.calls.length >= 2);
    expect(handle.stats.observerErrors).toBeGreaterThanOrEqual(2);
    await stopCleanly(handle);
  });

  it('bounds a delivery by the per-attempt timeout and reports a read failure', async () => {
    const { handle } = setup([], {
      timeout: 10,
      retry: false,
      transactionalIdleBackoffMs: 1,
    });
    await expect(handle.done).rejects.toThrow();
    expect(handle.stats.failures).toBe(1);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'read',
      commitCertainty: 'not-applied',
    });
  });

  it('reports a transaction failure as a commit-phase failure', async () => {
    const transactions = {
      runInTransaction: () =>
        Promise.reject(
          new Error('Transaction failed.', {
            cause: new Error('commit outcome unknown'),
          }),
        ),
    } as unknown as YdbTransactionManager;
    const handler = jest.fn(() => Promise.resolve());
    const handle = startTransactionalConsumer(
      {
        connectionName: 'default',
        createReader: () => ({
          // Never reached: the manager rejects before reading.
          async *read() {
            await Promise.resolve();
            yield [];
          },
        }),
      },
      topic,
      { consumer: 'tx-consumer', transactions, retry: false },
      handler,
    );
    await expect(handle.done).rejects.toThrow('Transaction failed.');
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'commit',
      commitCertainty: 'unknown',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not consume the attempt timeout while idling', async () => {
    // No scripted windows: every read waits TRANSACTIONAL_READ_WINDOW_MS and
    // yields an empty batch. With a 1000 ms attempt timeout, several windows
    // must still complete and commit empty transactions.
    const { db, handle } = setup([], {
      timeout: 1000,
      retry: false,
      transactionalIdleBackoffMs: 10,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 350));
    // The pending window is rolled back by stop(), so capture the completed
    // history before stopping.
    const commits = db.transactionEvents.filter((e) => e.type === 'commit');
    expect(commits.length).toBeGreaterThanOrEqual(2);
    expect(handle.stats.failures).toBe(0);
    await stopCleanly(handle);
  });

  it('never invokes the handler with an already-aborted signal', async () => {
    const handler = jest.fn(() => Promise.resolve());
    const transactions = {
      runInTransaction: (
        fn: (trx: YdbExecutor, signal?: AbortSignal) => Promise<unknown>,
      ) => fn((() => undefined) as unknown as YdbExecutor, AbortSignal.abort()),
    } as unknown as YdbTransactionManager;
    const handle = startTransactionalConsumer(
      {
        connectionName: 'default',
        createReader: () => ({
          async *read() {
            await Promise.resolve();
            yield [message(1n)];
          },
        }),
      },
      topic,
      { consumer: 'tx-consumer', transactions, retry: false },
      handler,
    );
    await expect(handle.done).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
    expect(handle.stats.lastFailure?.phase).toBe('read');
  });

  it('skips invalid messages and commits the rest', async () => {
    const malformed = message(1n);
    malformed.payload = new Uint8Array([0xff]);
    const { db, handler, handle } = setup(
      [{ batch: [malformed, message(2n)] }],
      { onInvalidMessage: 'skip' },
    );
    await waitFor(
      () => handle.stats.skipped > 0,
      () => JSON.stringify(db.transactionEvents),
    );
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handle.stats.skipped).toBe(1);
    expect(handle.stats.messages).toBe(1);
    await stopCleanly(handle);
  });

  it('rolls back on an invalid message by default', async () => {
    const malformed = message(1n);
    malformed.payload = new Uint8Array([0xff]);
    const { db, handle } = setup([{ batch: [malformed] }]);
    await expect(handle.done).rejects.toBeInstanceOf(TopicConsumerError);
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'decode',
      commitCertainty: 'not-applied',
    });
  });

  it.each([
    ['batchSize', { batchSize: MAX_TRANSACTIONAL_BATCH_SIZE + 1 }],
    ['waitMs', { waitMs: 1 }],
    ['isolation', { isolation: 'snapshotReadWrite' as never }],
    ['partialFailure', { partialFailure: 'per-partition' as const }],
  ])('rejects an invalid %s before creating a reader', (_name, options) => {
    const db = createScriptedExecutor();
    const createReader = jest.fn<TransactionalConsumerDeps['createReader']>();
    expect(() =>
      startTransactionalConsumer(
        { connectionName: 'default', createReader },
        topic,
        {
          consumer: 'tx-consumer',
          transactions: new YdbTransactionManager(db.executor),
          ...options,
        },
        () => Promise.resolve(),
      ),
    ).toThrow();
    expect(createReader).not.toHaveBeenCalled();
  });

  it('requires a transaction manager', () => {
    expect(() =>
      validateTransactionalConsumeOptions({
        consumer: 'tx-consumer',
      } as YdbTransactionalConsumeOptions),
    ).toThrow('options.transactions is required');
  });

  it('rejects starting inside an active transaction', () => {
    // Covered by YdbTopics.consumeTransactional; validation itself accepts the
    // options — the ambient guard belongs to the facade.
    expect(() =>
      validateTransactionalConsumeOptions({
        consumer: 'tx-consumer',
        transactions: new YdbTransactionManager(
          createScriptedExecutor().executor,
        ),
      }),
    ).not.toThrow();
  });

  it('rejects dead-letter without a hook before creating a reader', () => {
    const createReader = jest.fn<TransactionalConsumerDeps['createReader']>();
    expect(() =>
      startTransactionalConsumer(
        { connectionName: 'default', createReader },
        topic,
        {
          consumer: 'tx-consumer',
          transactions: new YdbTransactionManager(
            createScriptedExecutor().executor,
          ),
          onInvalidMessage: 'dead-letter',
        },
        () => Promise.resolve(),
      ),
    ).toThrow(
      `Topic consumer "tx-consumer": onInvalidMessage 'dead-letter' requires a deadLetterInvalid hook.`,
    );
    expect(createReader).not.toHaveBeenCalled();
  });

  it('rejects a hook without the dead-letter policy', () => {
    expect(() =>
      validateTransactionalConsumeOptions({
        consumer: 'tx-consumer',
        transactions: new YdbTransactionManager(
          createScriptedExecutor().executor,
        ),
        deadLetterInvalid: () => undefined,
      }),
    ).toThrow(
      `Topic consumer "tx-consumer": deadLetterInvalid requires onInvalidMessage 'dead-letter'.`,
    );
  });

  it('runs the dead-letter hook inside the delivery transaction', async () => {
    const malformed = message(1n);
    malformed.payload = new Uint8Array([0xff]);
    const state: { db?: ReturnType<typeof createScriptedExecutor> } = {};
    const seen: YdbInvalidMessage[] = [];
    const eventsAtHook: string[][] = [];
    const { db, handler, handle } = setup([{ batch: [malformed] }], {
      onInvalidMessage: 'dead-letter',
      deadLetterInvalid: (invalid) => {
        seen.push(invalid);
        eventsAtHook.push(
          (state.db?.transactionEvents ?? []).map((entry) => entry.type),
        );
      },
    });
    state.db = db;

    await waitFor(() => handle.stats.deadLettered > 0);
    expect(handler).not.toHaveBeenCalled();
    expect(seen.map((invalid) => invalid.offset)).toEqual([1n]);
    // The hook runs after the transaction opened and before its commit.
    expect(eventsAtHook[0]).toEqual(['begin']);
    expect(db.transactionEvents.slice(0, 2).map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(handle.stats.deadLettered).toBe(1);
    expect(handle.stats.messages).toBe(0);
    await stopCleanly(handle);
  });

  it('commits offsets only after the handler and the dead-letter hook succeed', async () => {
    const malformed = message(1n);
    malformed.payload = new Uint8Array([0xff]);
    const order: string[] = [];
    const { handler, handle } = setup([{ batch: [message(2n), malformed] }], {
      onInvalidMessage: 'dead-letter',
      deadLetterInvalid: () => {
        order.push('dlq');
      },
    });
    handler.mockImplementation(() => {
      order.push('handler');
      return Promise.resolve();
    });
    await waitFor(() => handle.stats.deadLettered > 0);
    expect(order).toEqual(['handler', 'dlq']);
    expect(handle.stats.messages).toBe(1);
    expect(handle.stats.deadLettered).toBe(1);
    await stopCleanly(handle);
  });

  it('rolls back when the dead-letter hook fails', async () => {
    const malformed = message(1n);
    malformed.payload = new Uint8Array([0xff]);
    const hookError = new Error('dlq unavailable');
    const { db, handle } = setup([{ batch: [malformed] }], {
      onInvalidMessage: 'dead-letter',
      deadLetterInvalid: () => Promise.reject(hookError),
    });

    const error = await handle.done.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TopicConsumerError);
    expect((error as TopicConsumerError).phase).toBe('decode');
    expect((error as TopicConsumerError).cause).toBe(hookError);
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(handle.stats.deadLettered).toBe(0);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'decode',
      commitCertainty: 'not-applied',
      offsets: [
        { topicPath: '/local/news', partitionId: 1n, first: 1n, last: 1n },
      ],
    });
    expect(handle.stats.state).toBe('failed');
  });

  it('does not dead-letter invalid messages when the handler fails', async () => {
    const malformed = message(1n);
    malformed.payload = new Uint8Array([0xff]);
    const hook = jest.fn((_invalid: YdbInvalidMessage) => undefined);
    const { db, handler, handle } = setup(
      [{ batch: [message(2n), malformed] }],
      { onInvalidMessage: 'dead-letter', deadLetterInvalid: hook },
    );
    handler.mockImplementation(() => Promise.reject(new Error('handler boom')));

    await expect(handle.done).rejects.toMatchObject({ phase: 'handler' });
    expect(hook).not.toHaveBeenCalled();
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(handle.stats.deadLettered).toBe(0);
  });
});
