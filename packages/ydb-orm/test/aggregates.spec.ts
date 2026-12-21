import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import { Utf8 } from '@ydbjs/value/primitive';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbEncrypted,
  configureEntities,
  sum,
  min,
  max,
  avg,
  count,
  now,
} from '../src/index.js';
import type { Uuid, Utf8 as Utf8Type, YdbPrimitive } from '../src/index.js';
import { createExpression } from '../src/query/expression.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

@YdbEntity('agg_metrics')
class MetricEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8Type;

  @YdbColumn('Utf8')
  declare label: Utf8Type;

  @YdbColumn('Int64')
  declare size: number;

  @YdbColumn('Int32')
  declare signed32: number;

  @YdbColumn('Double')
  declare rating: number;

  @YdbColumn('Float')
  declare ratio: number;

  @YdbColumn('Uint64' as unknown as YdbPrimitive)
  declare unsigned: bigint;
}

@YdbEntity('agg_secrets')
class SecretMetricEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8Type;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

describe('Aggregates and grouped raw reads (#321)', () => {
  afterEach(() => {
    MetricEntity.setExecutor(undefined);
    SecretMetricEntity.setExecutor(undefined);
    SecretMetricEntity.setEncryptionProvider(undefined);
  });

  it('builds grouped projection with casts and no implicit limit', async () => {
    const db = createScriptedExecutor();
    configureEntities([MetricEntity], { executor: db.executor });
    const built = await MetricEntity.query()
      .where({ status: 'ok' })
      .groupBy('status')
      .aggregate({
        n: count(),
        m: count('label'),
        total: sum('size'),
        unsignedTotal: sum('unsigned'),
        floatTotal: sum('ratio'),
        average: avg('rating'),
        smallest: min('signed32'),
        largest: max('size'),
      })
      .toYql();
    expect(built.sql).toBe(
      'SELECT `status`, CAST(COUNT(*) AS Uint64) AS `n`, ' +
        'CAST(COUNT(`label`) AS Uint64) AS `m`, ' +
        'CAST(SUM(`size`) AS Int64) AS `total`, ' +
        'CAST(SUM(`unsigned`) AS Uint64) AS `unsignedTotal`, ' +
        'CAST(SUM(`ratio`) AS Double) AS `floatTotal`, ' +
        'CAST(AVG(`rating`) AS Double) AS `average`, ' +
        'CAST(MIN(`signed32`) AS Int32) AS `smallest`, ' +
        'CAST(MAX(`size`) AS Int64) AS `largest` ' +
        'FROM `agg_metrics` WHERE `status` = $w0 GROUP BY `status`',
    );
    expect(built.values).toEqual({ w0: 'ok' });
    expect(built.sql).not.toContain('LIMIT');

    const noGroups = await MetricEntity.query()
      .aggregate({ n: count(), total: sum('size') })
      .toYql();
    expect(noGroups.sql).toBe(
      'SELECT CAST(COUNT(*) AS Uint64) AS `n`, ' +
        'CAST(SUM(`size`) AS Int64) AS `total` FROM `agg_metrics`',
    );

    const limited = await MetricEntity.query()
      .groupBy('status')
      .aggregate({ n: count() })
      .limit(5)
      .toYql();
    expect(limited.sql).toBe(
      'SELECT `status`, CAST(COUNT(*) AS Uint64) AS `n` ' +
        'FROM `agg_metrics` GROUP BY `status` LIMIT 5 OFFSET 0',
    );
    db.assertComplete();
  });

  it('supports multiple group keys and groupBy arrays', async () => {
    const db = createScriptedExecutor();
    configureEntities([MetricEntity], { executor: db.executor });
    const built = await MetricEntity.query()
      .groupBy(['status', 'label'])
      .aggregate({ n: count() })
      .toYql();
    expect(built.sql).toBe(
      'SELECT `status`, `label`, CAST(COUNT(*) AS Uint64) AS `n` ' +
        'FROM `agg_metrics` GROUP BY `status`, `label`',
    );
    db.assertComplete();
  });

  it('decodes Int64/Uint64 as numbers by default and bigint on opt-in', async () => {
    const db = createScriptedExecutor();
    configureEntities([MetricEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows({
      status: 'ok',
      n: 3n,
      total: 10n,
      average: 4.5,
    });
    await expect(
      MetricEntity.query()
        .groupBy('status')
        .aggregate({
          n: count(),
          total: sum('size'),
          average: avg('rating'),
        })
        .getRawMany(),
    ).resolves.toEqual([{ status: 'ok', n: 3, total: 10, average: 4.5 }]);

    db.expect('SELECT').returnsRows({
      status: 'ok',
      n: 9007199254740993n,
      total: 9007199254740995n,
      average: 4.5,
    });
    await expect(
      MetricEntity.query()
        .groupBy('status')
        .aggregate({
          n: count(),
          total: sum('size'),
          average: avg('rating'),
        })
        .getRawMany(),
    ).rejects.toThrow(/safe integer/);

    db.expect('SELECT').returnsRows({
      status: 'ok',
      n: 9007199254740993n,
      total: 9007199254740995n,
      average: 4.5,
    });
    await expect(
      MetricEntity.query()
        .groupBy('status')
        .aggregate({
          n: count(),
          total: sum('size'),
          average: avg('rating'),
        })
        .getRawMany({ int64: 'bigint' }),
    ).resolves.toEqual([
      {
        status: 'ok',
        n: 9007199254740993n,
        total: 9007199254740995n,
        average: 4.5,
      },
    ]);

    db.expect('SELECT').returnsRows({
      n: 7n,
      total: 9007199254740997n,
    });
    await expect(
      MetricEntity.query()
        .aggregate({ n: count(), total: sum('size') })
        .getRawOne({ int64: 'bigint' }),
    ).resolves.toEqual({ n: 7n, total: 9007199254740997n });
    db.assertComplete();
  });

  it('keeps NULL aggregate cells in both modes and distinguishes empty result', async () => {
    const db = createScriptedExecutor();
    configureEntities([MetricEntity], { executor: db.executor });
    const nulls = {
      n: 0n,
      smallest: null,
      largest: null,
      total: null,
      average: null,
    };
    db.expect('SELECT').returnsRows(nulls);
    await expect(
      MetricEntity.query()
        .aggregate({
          n: count(),
          smallest: min('size'),
          largest: max('size'),
          total: sum('size'),
          average: avg('rating'),
        })
        .getRawMany(),
    ).resolves.toEqual([
      {
        n: 0,
        smallest: null,
        largest: null,
        total: null,
        average: null,
      },
    ]);

    db.expect('SELECT').returnsRows(nulls);
    await expect(
      MetricEntity.query()
        .aggregate({
          n: count(),
          smallest: min('size'),
          largest: max('size'),
          total: sum('size'),
          average: avg('rating'),
        })
        .getRawOne({ int64: 'bigint' }),
    ).resolves.toEqual({
      n: 0n,
      smallest: null,
      largest: null,
      total: null,
      average: null,
    });

    db.expect('SELECT').returns([]);
    await expect(
      MetricEntity.query().aggregate({ n: count() }).getRawOne(),
    ).resolves.toBeNull();
    db.assertComplete();
  });

  it('rejects unknown/encrypted columns, invalid aliases, functions and types before SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([MetricEntity, SecretMetricEntity], {
      executor: db.executor,
      encryptionProvider: new TestOnlyEncryptionProvider(),
    });
    await expect(
      MetricEntity.query()
        .groupBy('missing')
        .aggregate({ n: count() })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_UNKNOWN_COLUMN' });
    await expect(
      MetricEntity.query()
        .aggregate({ total: sum('missing') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_UNKNOWN_COLUMN' });
    expect(() =>
      MetricEntity.query().aggregate({ 'bad-alias': count() }),
    ).toThrow(/EXPRESSION_INVALID_IDENTIFIER/);
    await expect(
      MetricEntity.query()
        .aggregate({ total: now() as any })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_OPERATOR' });
    await expect(
      MetricEntity.query()
        .aggregate({
          bad: createExpression({
            kind: 'aggregate',
            fn: 'median' as any,
            operand: { kind: 'column', column: 'size' },
          }),
        })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_OPERATOR' });
    await expect(
      MetricEntity.query()
        .aggregate({ bad: sum('label') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    await expect(
      MetricEntity.query()
        .aggregate({ bad: avg('label') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    await expect(
      SecretMetricEntity.query()
        .groupBy('secret')
        .aggregate({ n: count() })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    await expect(
      SecretMetricEntity.query()
        .aggregate({ s: count('secret') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    await expect(
      SecretMetricEntity.query().aggregate({ n: count() }).getMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    await expect(MetricEntity.query().getRawMany()).rejects.toMatchObject({
      code: 'RAW_PROJECTION_REQUIRED',
    });
    await expect(
      MetricEntity.query()
        .select({ status: 'status' })
        .aggregate({ n: count() })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('executes grouped aggregate with scripted rows and binds where values', async () => {
    const db = createScriptedExecutor();
    configureEntities([MetricEntity], { executor: db.executor });
    db.expect(
      /^SELECT `status`, CAST\(COUNT\(\*\) AS Uint64\) AS `n` FROM `agg_metrics` WHERE `status` = \$w0 GROUP BY `status`$/,
    ).returnsRows({ status: 'ok', n: 2n });
    const rows = await MetricEntity.query()
      .where({ status: 'ok' })
      .groupBy('status')
      .aggregate({ n: count() })
      .getRawMany();
    expect(rows).toEqual([{ status: 'ok', n: 2 }]);
    expect(db.calls[0].params.w0).toBeInstanceOf(Utf8);
    db.assertComplete();
  });
});
