import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  avg,
  configureEntities,
  count,
  max,
  min,
  sum,
} from '../../src/index.js';
import type { Utf8, Uuid } from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const SUFFIX = Date.now();
const TABLE_METRICS = `e2e_agg_metrics_${SUFFIX}`;
const TABLE_BIG = `e2e_agg_big_${SUFFIX}`;
const TABLE_EMPTY = `e2e_agg_empty_${SUFFIX}`;

@YdbEntity(TABLE_METRICS)
class AggMetric extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8;

  @YdbColumn('Utf8')
  declare label: Utf8;

  @YdbColumn('Int64')
  declare size: number | null;

  @YdbColumn('Int32')
  declare signed32: number | null;

  @YdbColumn('Double')
  declare rating: number | null;

  @YdbColumn('Float')
  declare ratio: number | null;
}

@YdbEntity(TABLE_BIG)
class AggBig extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Int64')
  declare size: bigint;
}

@YdbEntity(TABLE_EMPTY)
class AggEmpty extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Int64')
  declare size: number | null;

  @YdbColumn('Double')
  declare rating: number | null;
}

const M1 = '11111111-1111-4111-8111-111111111111';
const M2 = '22222222-2222-4222-8222-222222222222';
const M3 = '33333333-3333-4333-8333-333333333333';
const M4 = '44444444-4444-4444-8444-444444444444';
const B1 = '55555555-5555-4555-8555-555555555555';
const B2 = '66666666-6666-4666-8666-666666666666';

let ctx: E2eContext | null = null;

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of [AggMetric, AggBig, AggEmpty]) {
    await createTableForEntity(ctx.executor, Entity);
  }
  configureEntities([AggMetric, AggBig, AggEmpty], {
    executor: ctx.executor,
  });

  const metric = (
    id: Uuid,
    status: Utf8,
    label: Utf8,
    size: number | null,
    signed32: number | null,
    rating: number | null,
    ratio: number | null,
  ): AggMetric =>
    Object.assign(new AggMetric(), {
      id,
      status,
      label,
      size,
      signed32,
      rating,
      ratio,
    });
  await AggMetric.insertMany([
    metric(M1, 'ok', 'a', 10, -2, 4.0, 1.5),
    metric(M2, 'ok', 'b', 20, 6, 5.0, 2.5),
    metric(M3, 'ok', 'c', null, null, null, null),
    metric(M4, 'err', 'd', null, null, null, null),
  ]);

  await AggBig.insertMany([
    Object.assign(new AggBig(), {
      id: B1,
      size: 9007199254740993n,
    }),
    Object.assign(new AggBig(), { id: B2, size: 2n }),
  ]);
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [AggEmpty, AggBig, AggMetric]) {
    Entity.setExecutor(undefined);
    await dropTableForEntity(ctx.executor, Entity);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('aggregates e2e (#321)', () => {
  it('computes grouped SUM/COUNT/AVG/MIN/MAX on real rows including all-NULL groups', async () => {
    const rows = await AggMetric.query()
      .groupBy('status')
      .aggregate({
        n: count(),
        nSize: count('size'),
        total: sum('size'),
        floatTotal: sum('ratio'),
        average: avg('rating'),
        smallest: min('signed32'),
        largest: max('size'),
      })
      .getRawMany();

    const byStatus = new Map(rows.map((row) => [row.status as string, row]));
    expect(rows).toHaveLength(2);
    expect(byStatus.get('ok')).toEqual({
      status: 'ok',
      n: 3,
      nSize: 2,
      total: 30,
      floatTotal: 4,
      average: 4.5,
      smallest: -2,
      largest: 20,
    });
    expect(byStatus.get('err')).toEqual({
      status: 'err',
      n: 1,
      nSize: 0,
      total: null,
      floatTotal: null,
      average: null,
      smallest: null,
      largest: null,
    });
  }, 30_000);

  it('computes ungrouped aggregates and distinguishes COUNT from NULL SUM/MIN/MAX/AVG', async () => {
    const total = await AggMetric.query()
      .aggregate({
        n: count(),
        nSize: count('size'),
        total: sum('size'),
        average: avg('rating'),
        smallest: min('signed32'),
        largest: max('size'),
      })
      .getRawOne();
    expect(total).toEqual({
      n: 4,
      nSize: 2,
      total: 30,
      average: 4.5,
      smallest: -2,
      largest: 20,
    });

    const allNull = await AggMetric.query()
      .where({ status: 'err' })
      .aggregate({
        n: count(),
        nSize: count('size'),
        total: sum('size'),
        average: avg('rating'),
        smallest: min('size'),
        largest: max('size'),
      })
      .getRawOne();
    expect(allNull).toEqual({
      n: 1,
      nSize: 0,
      total: null,
      average: null,
      smallest: null,
      largest: null,
    });

    const allNullBigint = await AggMetric.query()
      .where({ status: 'err' })
      .aggregate({
        n: count(),
        nSize: count('size'),
        total: sum('size'),
        average: avg('rating'),
        smallest: min('size'),
        largest: max('size'),
      })
      .getRawOne({ int64: 'bigint' });
    expect(allNullBigint).toEqual({
      n: 1n,
      nSize: 0n,
      total: null,
      average: null,
      smallest: null,
      largest: null,
    });
  }, 30_000);

  it('returns NULL aggregate cells and zero COUNT on an empty table in both modes', async () => {
    const empty = await AggEmpty.query()
      .aggregate({
        n: count(),
        total: sum('size'),
        average: avg('rating'),
        smallest: min('size'),
        largest: max('size'),
      })
      .getRawOne();
    expect(empty).toEqual({
      n: 0,
      total: null,
      average: null,
      smallest: null,
      largest: null,
    });

    const emptyBigint = await AggEmpty.query()
      .aggregate({
        n: count(),
        total: sum('size'),
        average: avg('rating'),
        smallest: min('size'),
        largest: max('size'),
      })
      .getRawMany({ int64: 'bigint' });
    expect(emptyBigint).toEqual([
      {
        n: 0n,
        total: null,
        average: null,
        smallest: null,
        largest: null,
      },
    ]);
  }, 30_000);

  it('rejects unsafe integers by default and returns exact bigint on opt-in', async () => {
    await expect(
      AggBig.query()
        .aggregate({ total: sum('size') })
        .getRawOne(),
    ).rejects.toThrow(/safe integer/);

    const exact = await AggBig.query()
      .aggregate({
        n: count(),
        total: sum('size'),
        largest: max('size'),
      })
      .getRawOne({ int64: 'bigint' });
    expect(exact).toEqual({
      n: 2n,
      total: 9007199254740995n,
      largest: 9007199254740993n,
    });

    const rows = await AggBig.query()
      .aggregate({ total: sum('size') })
      .getRawMany({ int64: 'bigint' });
    expect(rows).toEqual([{ total: 9007199254740995n }]);
  }, 30_000);
});
