import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  createExecutor,
  YdbTransactionManager,
  type YdbServerTimeExecutor,
} from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

let ctx: E2eContext | null = null;
let executor: YdbServerTimeExecutor | null = null;

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  executor = createExecutor(ctx.driver, {
    endpoint: process.env.YDB_ENDPOINT ?? 'grpc://localhost:2240/local',
  });
});

afterAll(() => {
  if (ctx) closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

function expectRecentServerDate(value: unknown): Date {
  expect(value).toBeInstanceOf(Date);
  const date = value as Date;
  expect(Number.isNaN(date.getTime())).toBe(false);
  expect(Math.abs(date.getTime() - Date.now())).toBeLessThan(120_000);
  return date;
}

describeE2e()('serverTime() e2e (#326)', () => {
  it('returns a real Date outside a transaction and round-trips CurrentUtcTimestamp()', async () => {
    const exec = executor!;
    const outside = expectRecentServerDate(await exec.serverTime());

    const result = (await exec([
      'SELECT CurrentUtcTimestamp() AS ts',
    ] as unknown as TemplateStringsArray)) as unknown as Array<
      Array<{ ts: unknown }>
    >;
    const roundTrip = expectRecentServerDate(result[0]?.[0]?.ts);
    expect(Math.abs(roundTrip.getTime() - outside.getTime())).toBeLessThan(
      120_000,
    );
  }, 30_000);

  it('returns a real Date inside createExecutor().transaction().execute()', async () => {
    const exec = executor!;
    const inTx = await exec.transaction().execute(async (trx) => {
      const value = expectRecentServerDate(await trx.serverTime());
      const rows = (await trx([
        'SELECT CurrentUtcTimestamp() AS ts',
      ] as unknown as TemplateStringsArray)) as unknown as Array<
        Array<{ ts: unknown }>
      >;
      const rd = expectRecentServerDate(rows[0]?.[0]?.ts);
      return { value, rd };
    });
    expect(Math.abs(inTx.value.getTime() - inTx.rd.getTime())).toBeLessThan(
      120_000,
    );
  }, 30_000);

  it('returns a real Date inside YdbTransactionManager.runInTransaction()', async () => {
    const exec = executor!;
    const manager = new YdbTransactionManager(exec);
    const inTx = await manager.runInTransaction(async (trx) => {
      return expectRecentServerDate(await trx.serverTime());
    });
    expect(Math.abs(inTx.getTime() - Date.now())).toBeLessThan(120_000);
  }, 30_000);
});
