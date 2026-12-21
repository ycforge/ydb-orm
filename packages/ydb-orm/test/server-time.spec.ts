import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  wrapExecutorWithLogging,
  withRetryPolicy,
  YdbQueryError,
  YdbTransactionManager,
  type QueryLogger,
  type YdbExecutor,
  type YdbServerTimeExecutor,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { installServerTime } from '../src/core/server-time.js';
import { SERVER_TIME_CAPABILITY } from '../src/core/interfaces.js';
import { inheritExecutorIdentity } from '../src/transaction/transaction-context.js';

const SERVER_TIME_SQL = 'SELECT CurrentUtcTimestamp() AS ts';

function recordingLogger(): {
  logger: QueryLogger;
  entries: Array<{ sql: string }>;
} {
  const entries: Array<{ sql: string }> = [];
  return {
    entries,
    logger: {
      log(entry) {
        entries.push({ sql: entry.sql });
      },
    },
  };
}

describe('serverTime() (#326): one round trip, transactions and wrappers', () => {
  it('executes one SELECT CurrentUtcTimestamp() AS ts outside a transaction', async () => {
    const db = createScriptedExecutor();
    const serverDate = new Date('2026-01-02T03:04:05.000Z');
    db.expect(SERVER_TIME_SQL)
      .outsideTransaction()
      .returnsRows({ ts: serverDate });

    const result = await db.executor.serverTime();

    expect(result).toBeInstanceOf(Date);
    expect(result).toBe(serverDate);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toBe(SERVER_TIME_SQL);
    expect(db.calls[0].scope).toBe('base');
    db.assertComplete();
  });

  it('executes inside the transaction when called on the transaction executor', async () => {
    const db = createScriptedExecutor();
    const serverDate = new Date('2026-01-02T03:04:05.000Z');
    db.expect(SERVER_TIME_SQL).inTransaction().returnsRows({ ts: serverDate });

    const manager = new YdbTransactionManager(db.executor);
    const result = await manager.runInTransaction(async (trx) => {
      expect(typeof trx.serverTime).toBe('function');
      return trx.serverTime();
    });

    expect(result).toBe(serverDate);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toBe(SERVER_TIME_SQL);
    expect(db.calls[0].scope).toBe(db.transactionEvents[0].label);
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    db.assertComplete();
  });

  it('legacy executors without serverTime keep the optional contract', async () => {
    const db = createScriptedExecutor({ serverTime: false });
    const legacy: YdbExecutor = db.executor;
    expect(typeof legacy.serverTime).toBe('undefined');

    const manager = new YdbTransactionManager(legacy);
    const result = await manager.runInTransaction((trx) => {
      expect(typeof trx.serverTime).toBe('undefined');
      return Promise.resolve('ok');
    });

    expect(result).toBe('ok');
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    db.assertComplete();
  });

  it('logging wrapper keeps serverTime and routes its query through the logger', async () => {
    const db = createScriptedExecutor();
    const serverDate = new Date('2026-01-02T03:04:05.000Z');
    const { logger, entries } = recordingLogger();
    const logged = wrapExecutorWithLogging(db.executor, logger);

    db.expect(SERVER_TIME_SQL)
      .outsideTransaction()
      .returnsRows({ ts: serverDate });
    expect(await logged.serverTime()).toBe(serverDate);
    expect(entries.map((e) => e.sql)).toEqual([SERVER_TIME_SQL]);

    entries.length = 0;
    db.expect(SERVER_TIME_SQL).inTransaction().returnsRows({ ts: serverDate });
    const manager = new YdbTransactionManager(logged);
    const inTx = await manager.runInTransaction(async (trx) =>
      trx.serverTime(),
    );
    expect(inTx).toBe(serverDate);
    expect(entries.map((e) => e.sql)).toEqual([SERVER_TIME_SQL]);
    expect(db.calls.map((c) => c.sql)).toEqual([
      SERVER_TIME_SQL,
      SERVER_TIME_SQL,
    ]);
    db.assertComplete();
  });

  it('retry wrapper keeps serverTime and executes one policy attempt', async () => {
    const db = createScriptedExecutor();
    const serverDate = new Date('2026-01-02T03:04:05.000Z');
    db.expect(SERVER_TIME_SQL)
      .outsideTransaction()
      .returnsRows({ ts: serverDate });

    const retried = withRetryPolicy(db.executor, {
      maxAttempts: 3,
      sleep: () => Promise.resolve(),
    });
    const result = await retried.serverTime();

    expect(result).toBe(serverDate);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toBe(SERVER_TIME_SQL);
    db.assertComplete();
  });
});

describe('serverTime() (#326): reuse and capability checks', () => {
  it('rejects reuse of a non-capable outer transaction without invoking the callback', async () => {
    const capableDb = createScriptedExecutor();
    const outerDb = createScriptedExecutor({ serverTime: false });
    const { logger } = recordingLogger();
    const capableInner = wrapExecutorWithLogging(capableDb.executor, logger);
    // Both wrappers share one logical DB identity but differ in capability.
    inheritExecutorIdentity(capableDb.executor, outerDb.executor);
    const innerManager = new YdbTransactionManager(capableInner);
    const outerManager = new YdbTransactionManager(outerDb.executor);

    let callbackCalled = false;
    await outerManager.runInTransaction(async (outerTrx) => {
      expect(typeof outerTrx.serverTime).toBe('undefined');
      await expect(
        innerManager.runInTransaction(
          () => {
            callbackCalled = true;
            return Promise.resolve();
          },
          { reuse: true },
        ),
      ).rejects.toMatchObject({
        name: 'YdbQueryError',
        code: 'SERVER_TIME_UNSUPPORTED',
      });
    });

    expect(callbackCalled).toBe(false);
    expect(outerDb.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(outerDb.calls).toHaveLength(0);
    expect(capableDb.calls).toHaveLength(0);
    outerDb.assertComplete();
    capableDb.assertComplete();
  });

  it('gives the capable callback the outer transaction executor on reuse', async () => {
    const db = createScriptedExecutor();
    const serverDate = new Date('2026-01-02T03:04:05.000Z');
    const { logger } = recordingLogger();
    const innerWrapper = wrapExecutorWithLogging(db.executor, logger);
    const innerManager = new YdbTransactionManager(innerWrapper);
    const outerManager = new YdbTransactionManager(db.executor);

    db.expect(SERVER_TIME_SQL).inTransaction().returnsRows({ ts: serverDate });

    await outerManager.runInTransaction(async (outerTrx) => {
      await innerManager.runInTransaction(
        async (trx) => {
          expect(trx).toBe(outerTrx);
          expect(trx).not.toBe(innerWrapper);
          expect(await trx.serverTime()).toBe(serverDate);
        },
        { reuse: true },
      );
    });

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].scope).toBe(db.transactionEvents[0].label);
    db.assertComplete();
  });

  it('checks capability in the ambient reuse branch as well', async () => {
    const db = createScriptedExecutor();
    const serverDate = new Date('2026-01-02T03:04:05.000Z');
    const { logger } = recordingLogger();
    const innerWrapper = wrapExecutorWithLogging(db.executor, logger);
    const innerManager = new YdbTransactionManager(innerWrapper);
    const outerManager = new YdbTransactionManager(db.executor);

    db.expect(SERVER_TIME_SQL).inTransaction().returnsRows({ ts: serverDate });

    await outerManager.runInTransaction(async (outerTrx) => {
      await innerManager.runInTransaction(
        async (trx) => {
          expect(trx).toBe(outerTrx);
          expect(await trx.serverTime()).toBe(serverDate);
        },
        { reuse: true, ambient: true },
      );
    });

    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('rejects a fresh attempt whose transaction executor lacks serverTime before invoking the callback', async () => {
    let transactionCalls = 0;
    let callbackCalled = false;
    const plainTrx = ((..._args: unknown[]) => {
      throw new Error('no queries expected');
    }) as unknown as YdbExecutor;
    const fake = ((..._args: unknown[]) => {
      throw new Error('no queries expected');
    }) as unknown as YdbExecutor & { transaction: unknown };
    fake.transaction = () => {
      transactionCalls += 1;
      return {
        execute: <T>(fn: (trx: YdbExecutor) => Promise<T>) => fn(plainTrx),
      };
    };
    installServerTime(fake);
    const manager = new YdbTransactionManager(fake as YdbServerTimeExecutor);
    const attempt = () =>
      manager.runInTransaction(() => {
        callbackCalled = true;
        return Promise.resolve();
      });

    await expect(attempt()).rejects.toBeInstanceOf(YdbQueryError);
    await expect(attempt()).rejects.toMatchObject({
      code: 'SERVER_TIME_UNSUPPORTED',
    });

    expect(callbackCalled).toBe(false);
    expect(transactionCalls).toBe(2);
  });

  it('rejects a marked root without serverTime() before starting a transaction', async () => {
    let transactionCalls = 0;
    const fake = ((..._args: unknown[]) => {
      throw new Error('no queries expected');
    }) as unknown as YdbExecutor & { transaction: unknown };
    fake.transaction = () => {
      transactionCalls += 1;
      return { execute: <T>() => Promise.resolve(undefined as T) };
    };
    Object.defineProperty(fake, SERVER_TIME_CAPABILITY, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    const manager = new YdbTransactionManager(
      fake as unknown as YdbServerTimeExecutor,
    );

    await expect(
      manager.runInTransaction(() => Promise.resolve(undefined)),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'SERVER_TIME_UNSUPPORTED',
    });
    expect(transactionCalls).toBe(0);
  });
});
