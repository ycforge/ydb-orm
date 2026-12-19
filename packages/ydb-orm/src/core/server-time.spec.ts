import 'reflect-metadata';
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import type { YdbModuleOptions } from './interfaces.js';

/**
 * createExecutor() server-time installation (#326): the ORM root callable and
 * each transaction attempt callable expose serverTime() executing one
 * `SELECT CurrentUtcTimestamp() AS ts` through that callable, bound to the
 * transaction when used inside one. @ydbjs/core and @ydbjs/query are mocked
 * before importing ./driver.js — no network.
 */

const BASE_OPTIONS: YdbModuleOptions = {
  endpoint: 'grpc://localhost:2136/local',
};

interface RecordedCall {
  sql: string;
  scope: 'base' | 'tx';
}

const calls: RecordedCall[] = [];
const fixedTime = new Date('2026-03-04T05:06:07.000Z');

function makeQueryable(scope: 'base' | 'tx') {
  return (strings: TemplateStringsArray): unknown => {
    const sql = strings[0];
    calls.push({ sql, scope });
    const query: any = {
      parameter() {
        return query;
      },
      timeout() {
        return query;
      },
      signal() {
        return query;
      },
      cancel() {
        return query;
      },
      idempotent() {
        return query;
      },
      on() {
        return query;
      },
      then(
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        const row = sql.includes('CurrentUtcTimestamp')
          ? { ts: new Date(fixedTime.getTime()) }
          : { ok: 1 };
        return Promise.resolve([[row]]).then(onFulfilled, onRejected);
      },
    };
    return query;
  };
}

const fakeClient = Object.assign(makeQueryable('base'), {
  transaction(
    _options: unknown,
    fn: (tx: unknown, signal?: AbortSignal) => unknown,
  ) {
    const tx = Object.assign(makeQueryable('tx'), {
      sessionId: 'session-1',
      transactionId: 'tx-1',
      onCommit: () => {},
      onRollback: () => {},
      onClose: () => {},
    });
    return Promise.resolve().then(() => fn(tx));
  },
});

class StubDriver {
  identity = 'stub-driver';
  async ready(): Promise<void> {}
  close(): void {}
}

type DriverModule = typeof import('./driver.js');
let mod: DriverModule;

beforeAll(async () => {
  jest.unstable_mockModule('@ydbjs/core', () => ({ Driver: StubDriver }));
  jest.unstable_mockModule('@ydbjs/query', () => ({
    query: () => fakeClient,
  }));
  mod = await import('./driver.js');
});

beforeEach(() => {
  calls.length = 0;
});

describe('createExecutor(): server-time capability (#326)', () => {
  it('installs serverTime() on the root callable and runs one round trip', async () => {
    const executor = mod.createExecutor(new StubDriver() as never, {
      ...BASE_OPTIONS,
    });

    const result = await executor.serverTime();

    expect(result).toBeInstanceOf(Date);
    expect(result).toEqual(fixedTime);
    expect(calls).toEqual([
      { sql: 'SELECT CurrentUtcTimestamp() AS ts', scope: 'base' },
    ]);
  });

  it('installs serverTime() on each transaction attempt callable', async () => {
    const executor = mod.createExecutor(new StubDriver() as never, {
      ...BASE_OPTIONS,
    });

    const result = await executor.transaction().execute(async (trx) => {
      const txTime = await trx.serverTime();
      await trx`SELECT 1`;
      return txTime;
    });

    expect(result).toBeInstanceOf(Date);
    expect(result).toEqual(fixedTime);
    expect(calls).toEqual([
      { sql: 'SELECT CurrentUtcTimestamp() AS ts', scope: 'tx' },
      { sql: 'SELECT 1', scope: 'tx' },
    ]);
  });

  it('keeps serverTime() available through retry and logging wrappers', async () => {
    const entries: string[] = [];
    const executor = mod.createExecutor(new StubDriver() as never, {
      ...BASE_OPTIONS,
      retry: true,
      logQueries: {
        log(entry: { sql: string }) {
          entries.push(entry.sql);
        },
      },
    });

    const result = await executor.serverTime();

    expect(result).toEqual(fixedTime);
    expect(entries).toEqual(['SELECT CurrentUtcTimestamp() AS ts']);
    expect(calls).toEqual([
      { sql: 'SELECT CurrentUtcTimestamp() AS ts', scope: 'base' },
    ]);
  });
});
