import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import { Int64, Utf8, Timestamp } from '@ydbjs/value/primitive';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbEncrypted,
  YdbSecurityAAD,
  configureEntities,
  now,
  cast,
  coalesce,
  lte,
  gte,
  eq,
  cmp,
} from '../src/index.js';
import type { Uuid, Utf8 as Utf8Type } from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';

@YdbEntity('wse_items')
class ItemEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8Type;

  @YdbColumn('Utf8')
  declare status: Utf8Type;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Int32')
  declare fencing_token: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;
}

@YdbEntity('wse_envelopes')
class EnvelopeEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Utf8')
  @YdbSecurityAAD()
  declare tenant: Utf8Type;

  @YdbColumn('Utf8')
  declare name: Utf8Type;

  @YdbEncrypted()
  declare secret: string;
}

@YdbEntity('wse_legacy_secrets')
class LegacySecretEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8Type;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

function configureEnvelope(
  db: ReturnType<typeof createScriptedExecutor>,
): void {
  const stack = authenticatedStubEncryptionStack('wse');
  configureEntities([EnvelopeEntity], {
    executor: db.executor,
    encryption: {
      mode: 'per-entity',
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    },
  });
}

describe('WHERE/SELECT expressions (#327)', () => {
  afterEach(() => {
    ItemEntity.setExecutor(undefined);
    EnvelopeEntity.setExecutor(undefined);
    LegacySecretEntity.setExecutor(undefined);
    LegacySecretEntity.setEncryptionProvider(undefined);
  });

  it('builds lte/gte/eq criteria with expression RHS', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    const built = await ItemEntity.query()
      .where({ status: 'pending' })
      .andWhere(lte('next_attempt_at', now()))
      .toYql();
    expect(built.sql).toContain(
      '`status` = $w0 AND `next_attempt_at` <= CurrentUtcTimestamp()',
    );
    expect(built.values).toEqual({ w0: 'pending' });
    const gteSql = await ItemEntity.query()
      .where(gte('next_attempt_at', now()))
      .andWhere(eq('status', 'pending'))
      .toYql();
    expect(gteSql.sql).toContain('`next_attempt_at` >= CurrentUtcTimestamp()');
    expect(gteSql.sql).toContain('`status` = $w0');
    const rhs = await ItemEntity.query()
      .where({
        next_attempt_at: { $lt: now() },
        fencing_token: { $gt: 1 },
        attempts: { $ne: 2 },
      })
      .toYql();
    expect(rhs.sql).toContain('`next_attempt_at` < CurrentUtcTimestamp()');
    expect(rhs.sql).toContain('`fencing_token` > $w0');
    expect(rhs.sql).toContain('`attempts` != $w1');
    db.assertComplete();
  });

  it('emits $expr leaves preserved across criteria merging', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    const built = await ItemEntity.query()
      .where(
        cmp(cast('fencing_token', 'Int64'), '=', cast('attempts', 'Int64')),
      )
      .andWhere(cmp('fencing_token', '<', 10))
      .toYql();
    expect(built.sql).toContain('CAST(`fencing_token` AS Int64)');
    expect(built.sql).toContain('CAST(`attempts` AS Int64)');
    expect(built.sql).toContain('`fencing_token` < $w0');
    expect(built.sql).toContain(' AND ');
    expect(Object.values(built.values)).toContain(10);
    const orSql = await ItemEntity.query()
      .where(cmp('fencing_token', '=', 1))
      .orWhere(cmp('fencing_token', '=', 2))
      .toYql();
    expect(orSql.sql).toContain(' OR ');
    expect(orSql.sql).toContain('(`fencing_token` = $w0)');
    expect(orSql.sql).toContain('(`fencing_token` = $w1)');
    expect(orSql.sql).not.toContain('$expr');
    db.assertComplete();
  });

  it('renders cast and infers coalesce types with bound literals', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    const built = await ItemEntity.query()
      .select({
        n: coalesce('attempts', 0),
        formatted: cast('fencing_token', 'Int64'),
      })
      .toYql();
    expect(built.sql).toContain('COALESCE(`attempts`, $r0) AS `n`');
    expect(built.sql).toContain(
      'CAST(`fencing_token` AS Int64) AS `formatted`',
    );
    expect(built.sql).not.toContain('0 AS');
    db.expect('SELECT').returnsRows({ n: 3 });
    const bind = await ItemEntity.query()
      .select({ n: coalesce('attempts', 0) })
      .where({ status: 'x' })
      .getRawMany();
    expect(bind).toEqual([{ n: 3 }]);
    expect(db.calls[0].params.r0).toBeInstanceOf(Int64);
    db.assertComplete();
  });

  it('rejects invalid cast/operator/coalesce types before SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    expect(() => cast('fencing_token', 'NotAType' as any)).toThrow(
      /EXPRESSION_TYPE_MISMATCH/,
    );
    expect(() => cmp('fencing_token', 'LIKE' as any, 1)).toThrow(
      /EXPRESSION_INVALID_OPERATOR/,
    );
    await expect(
      ItemEntity.query()
        .where(cmp(cast('unknown_col', 'Int64'), '=', 1))
        .toYql(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_UNKNOWN_COLUMN' });
    await expect(
      ItemEntity.query()
        .select({ n: coalesce('attempts', true) })
        .toYql(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    await expect(
      ItemEntity.query()
        .select({ n: coalesce('name', 'fallback') })
        .toYql(),
    ).resolves.toBeDefined();
    expect(db.calls).toHaveLength(0);
  });

  it('raw getters require explicit projection and reject getMany on aliases', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    await expect(ItemEntity.query().getRawMany()).rejects.toMatchObject({
      code: 'RAW_PROJECTION_REQUIRED',
    });
    expect(() => ItemEntity.query().select({ alias: 'name' })).not.toThrow();
    await expect(
      ItemEntity.query().select({ alias: 'name' }).getMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    await expect(
      ItemEntity.query()
        .select({ alias: cast('fencing_token', 'Int64') })
        .getMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    expect(db.calls).toHaveLength(0);
  });

  it('raw projection SQL/binds and decoder keep only aliases and preserve NULL', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    db.expect(
      /^SELECT COALESCE\(`attempts`, \$r0\) AS `n`, CAST\(`fencing_token` AS Int64\) AS `token`, CurrentUtcTimestamp\(\) AS `ts` FROM `wse_items` WHERE `status` = \$w0 LIMIT 7 OFFSET 0$/,
    ).returnsRows({
      n: null,
      token: 12n,
      ts: new Date('2026-01-01T00:00:00.000Z'),
      extra: 'ignored',
    });
    const rows = await ItemEntity.query()
      .select({
        n: coalesce('attempts', 0),
        token: cast('fencing_token', 'Int64'),
        ts: now(),
      })
      .where({ status: 'x' })
      .limit(7)
      .getRawMany();
    expect(rows).toEqual([
      {
        n: null,
        token: 12,
        ts: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);
    expect(Object.keys(rows[0])).toEqual(['n', 'token', 'ts']);
    expect(db.calls[0].params.w0).toBeInstanceOf(Utf8);
    expect(db.calls[0].params.r0).toBeInstanceOf(Int64);
    expect(db.calls[0].params.r0).toBeDefined();
    db.assertComplete();
    const tsParam = db.calls[0].params.w0;
    expect(tsParam).toBeDefined();
    expect(Timestamp).toBeDefined();
  });

  it('raw getRawOne returns null on empty and first row otherwise', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    db.expect('SELECT').returns([]);
    await expect(
      ItemEntity.query().select({ name: 'name' }).getRawOne(),
    ).resolves.toBeNull();
    db.expect('SELECT').returnsRows({ name: 'a' }, { name: 'b' });
    await expect(
      ItemEntity.query().select({ name: 'name' }).getRawOne(),
    ).resolves.toEqual({ name: 'a' });
    db.assertComplete();
  });

  it('raw Int64 overflow throws and does not coerce null', async () => {
    const db = createScriptedExecutor();
    configureEntities([ItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows({ attempts: 9007199254740993n });
    await expect(
      ItemEntity.query().select(['attempts']).getRawMany(),
    ).rejects.toThrow(/safe integer/);
    db.expect('SELECT').returnsRows({ attempts: null });
    await expect(
      ItemEntity.query().select(['attempts']).getRawMany(),
    ).resolves.toEqual([{ attempts: null }]);
    db.expect('SELECT').returnsRows({ attempts: 5n });
    await expect(
      ItemEntity.query().select(['attempts']).getRawMany(),
    ).resolves.toEqual([{ attempts: 5 }]);
    db.assertComplete();
  });

  it('envelope raw reads require explicit plain projection and exclude protected fields', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    await expect(EnvelopeEntity.query().getRawMany()).rejects.toMatchObject({
      code: 'RAW_PROJECTION_REQUIRED',
    });
    for (const projection of [
      ['secret'],
      ['uuid'],
      ['tenant'],
      ['_ydb_envelope'],
      ['_ydb_enc_scheme'],
      ['secret_bi'],
    ]) {
      await expect(
        EnvelopeEntity.query().select(projection).getRawMany(),
      ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    }
    await expect(
      EnvelopeEntity.query().select({ s: 'secret' }).getRawMany(),
    ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    await expect(
      EnvelopeEntity.query()
        .select({ s: cast('secret', 'Utf8') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    expect(db.calls).toHaveLength(0);

    db.expect(
      /^SELECT `name` AS `display` FROM `wse_envelopes` LIMIT 100 OFFSET 0$/,
    ).returnsRows({
      display: 'ok',
      secret: 'leak',
      uuid: UUID_A,
      tenant: 't1',
      _ydb_envelope: new Uint8Array([1, 2]),
    });
    const rows = await EnvelopeEntity.query()
      .select({ display: 'name' })
      .getRawMany();
    expect(rows).toEqual([{ display: 'ok' }]);
    expect(JSON.stringify(rows)).not.toContain('leak');
    expect(db.calls[0].sql).not.toContain('_ydb_');
    expect(db.calls[0].sql).not.toContain('secret');
    db.assertComplete();
  });

  it('rejects expressions referencing encrypted fields before SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([LegacySecretEntity], {
      executor: db.executor,
      encryptionProvider: new TestOnlyEncryptionProvider(),
    });
    await expect(
      LegacySecretEntity.query()
        .where({ secret: now() as any })
        .getMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_ENCRYPTED_FIELD' });
    await expect(
      LegacySecretEntity.query()
        .where(cmp(cast('secret', 'Utf8'), '=', 'x'))
        .getMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_ENCRYPTED_FIELD' });
    await expect(
      LegacySecretEntity.query()
        .select({ s: cast('secret', 'Utf8') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    expect(db.calls).toHaveLength(0);
  });
});
