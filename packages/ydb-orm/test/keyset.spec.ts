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
  YdbSecurityAAD,
  YdbIndex,
  configureEntities,
  getOrCreateRepository,
} from '../src/index.js';
import type { Uuid, Utf8 as Utf8Type, KeysetOptions } from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';
import { OrderLine } from './fixtures/relation_shadow/order-line.entity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

@YdbEntity('ks_items')
class KsItemEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8Type;

  @YdbColumn('Timestamp')
  declare created_at: Date;

  @YdbColumn('Int32')
  declare score: number;

  @YdbColumn('Int64')
  declare big: number;

  @YdbColumn('Utf8')
  declare label: Utf8Type;
}

@YdbEntity('ks_floats')
class KsFloatEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Double')
  declare rating: number;

  @YdbColumn('Float')
  declare ratio: number;
}

@YdbEntity('ks_float_pk')
class KsFloatPkEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Double')
  declare id: number;

  @YdbColumn('Utf8')
  declare name: Utf8Type;
}

@YdbEntity('ks_articles')
@YdbIndex({ columns: ['slug'] })
@YdbIndex({
  columns: ['author', 'created_at'],
  name: 'ks_articles__author_date',
})
class KsArticleEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare slug: Utf8Type;

  @YdbColumn('Utf8')
  declare author: Utf8Type;

  @YdbColumn('Datetime')
  declare created_at: Date;
}

@YdbEntity('ks_legacy_secrets')
class KsLegacySecretEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8Type;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('ks_envelopes')
class KsEnvelopeEntity extends YdbBaseEntity {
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

@YdbEntity('ks_aad')
class KsAadEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbPrimaryColumn('Utf8')
  @YdbSecurityAAD()
  declare tenant: Utf8Type;

  @YdbColumn('Utf8')
  declare name: Utf8Type;
}

function configureEnvelope(
  db: ReturnType<typeof createScriptedExecutor>,
): void {
  const stack = authenticatedStubEncryptionStack('ks');
  configureEntities([KsEnvelopeEntity], {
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

describe('Keyset pagination (#325)', () => {
  afterEach(() => {
    for (const entity of [
      KsItemEntity,
      KsFloatEntity,
      KsFloatPkEntity,
      KsArticleEntity,
      KsLegacySecretEntity,
      KsEnvelopeEntity,
      KsAadEntity,
      OrderLine,
      Organization,
    ]) {
      entity.setExecutor(undefined);
    }
    KsLegacySecretEntity.setEncryptionProvider(undefined);
  });

  it('builds NULL-last ordering with appended physical PK and lookahead', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect(
      /^SELECT `id`, `status`, `created_at`, `score`, `big`, `label` FROM `ks_items` ORDER BY CASE WHEN `status` IS NULL THEN 1 ELSE 0 END ASC, `status` ASC, CASE WHEN `id` IS NULL THEN 1 ELSE 0 END ASC, `id` ASC LIMIT 3$/,
    ).returnsRows(
      { id: UUID_1, status: 'a', label: 'one' },
      { id: UUID_2, status: 'a', label: 'two' },
      { id: UUID_3, status: 'b', label: 'three' },
    );
    const page = await KsItemEntity.keyset({
      orderBy: ['status'],
      limit: 2,
    });
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toBeInstanceOf(KsItemEntity);
    expect(page.items.map((item) => item.label)).toEqual(['one', 'two']);
    expect(page.nextAfter).toEqual(['a', UUID_2]);
    db.assertComplete();
  });

  it('supports repository facade equally', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows({ id: UUID_1, status: 'a' });
    const page = await getOrCreateRepository(KsItemEntity).keyset({
      orderBy: ['status'],
      limit: 1,
    });
    expect(page.items).toHaveLength(1);
    expect(page.nextAfter).toBeNull();
    db.assertComplete();
  });

  it('builds ASC/DESC cursor terms with NULL-last alternatives and binds non-null components', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows();
    await KsItemEntity.keyset({
      orderBy: [
        ['status', 'DESC'],
        ['score', 'ASC'],
      ],
      after: ['active', 10, UUID_1],
      limit: 5,
    });
    const sql = db.calls[0].sql;
    expect(sql).toContain(
      'ORDER BY CASE WHEN `status` IS NULL THEN 1 ELSE 0 END ASC, `status` DESC, CASE WHEN `score` IS NULL THEN 1 ELSE 0 END ASC, `score` ASC, CASE WHEN `id` IS NULL THEN 1 ELSE 0 END ASC, `id` ASC LIMIT 6',
    );
    expect(sql).toContain(
      'WHERE ((`status` < $p0 OR `status` IS NULL) OR (`status` = $p0 AND (`score` > $p1 OR `score` IS NULL)) OR (`status` = $p0 AND `score` = $p1 AND (`id` > $p2 OR `id` IS NULL)))',
    );
    expect(db.calls[0].params.w0).toBeUndefined();
    expect(db.calls[0].params.p0).toBeInstanceOf(Utf8);
    expect(db.calls[0].params.p1).toBeDefined();
    expect(db.calls[0].params.p1).not.toBeInstanceOf(Utf8);
    expect(db.calls[0].params.p2).toBeDefined();
    db.assertComplete();
  });

  it('handles NULL cursor components and all-NULL full cursor explicitly', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows();
    await KsItemEntity.keyset({
      orderBy: ['status'],
      after: [null, UUID_1],
      limit: 2,
    });
    expect(db.calls[0].sql).toContain(
      'WHERE (`status` IS NULL AND (`id` > $p1 OR `id` IS NULL)) ORDER BY',
    );
    expect(db.calls[0].params.p0).toBeUndefined();
    expect(db.calls[0].params.p1).toBeDefined();

    db.expect('SELECT').returnsRows();
    const page = await KsItemEntity.keyset({
      orderBy: ['status'],
      after: [null, null],
      where: { label: 'x' },
      limit: 2,
    });
    expect(page).toEqual({ items: [], nextAfter: null });
    expect(db.calls[1].sql).toContain(
      'WHERE (`label` = $w0) AND 1 = 0 ORDER BY',
    );
    expect(db.calls[1].sql).not.toContain('$p0');
    expect(db.calls[1].params.p0).toBeUndefined();
    expect(db.calls[1].params.p1).toBeUndefined();
    expect(db.calls[1].params.w0).toBeInstanceOf(Utf8);
    db.assertComplete();
  });

  it('returns early for limit zero after validating order and cursor', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    const after = ['a', UUID_1];
    await expect(
      KsItemEntity.keyset({ orderBy: ['status'], limit: 0 }),
    ).resolves.toEqual({ items: [], nextAfter: null });
    await expect(
      KsItemEntity.keyset({ orderBy: ['status'], limit: 0, after }),
    ).resolves.toEqual({ items: [], nextAfter: after });
    await expect(
      KsItemEntity.keyset({
        orderBy: ['status'],
        limit: 0,
        after: [null, null],
      }),
    ).resolves.toEqual({ items: [], nextAfter: [null, null] });
    await expect(
      KsItemEntity.keyset({ orderBy: ['status'], limit: 0, after: ['a'] }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_CURSOR' });
    await expect(
      KsItemEntity.keyset({
        orderBy: ['status'],
        limit: 0,
        after: ['a', 'not-a-uuid-object'],
      }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_CURSOR' });
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('validates limit boundaries, default and invalid limits before SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect(/LIMIT 101$/).returnsRows();
    await expect(KsItemEntity.keyset({ orderBy: ['status'] })).resolves.toEqual(
      { items: [], nextAfter: null },
    );
    db.expect(/LIMIT 1000$/).returnsRows();
    await expect(
      KsItemEntity.keyset({ orderBy: ['status'], limit: 999 }),
    ).resolves.toEqual({ items: [], nextAfter: null });
    for (const bad of [1000, 1500]) {
      await expect(
        KsItemEntity.keyset({ orderBy: ['status'], limit: bad }),
      ).rejects.toMatchObject({ code: 'KEYSET_LIMIT_EXCEEDED' });
    }
    for (const bad of [-1, 1.5, Number.NaN, Infinity]) {
      await expect(
        KsItemEntity.keyset({ orderBy: ['status'], limit: bad }),
      ).rejects.toThrow(/Invalid LIMIT/);
    }
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });

  it('rejects malformed cursor components with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    const badCursors: unknown[] = [
      'not-an-array',
      ['a'],
      ['a', UUID_1, 'extra'],
      ['a', undefined],
      [123, UUID_1],
      ['a', 'not-a-uuid'],
      [9007199254740992, UUID_1],
      ['a', { id: UUID_1 }],
    ];
    for (const after of badCursors) {
      await expect(
        KsItemEntity.keyset({
          orderBy: ['status'],
          after: after as any,
        }),
      ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_CURSOR' });
    }
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('validates wide Int64 cursor values and binds exact bigint', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows();
    await KsItemEntity.keyset({
      orderBy: ['big'],
      after: [9223372036854775807n, UUID_1],
      limit: 1,
    });
    expect(db.calls[0].sql).toContain(
      'WHERE ((`big` > $p0 OR `big` IS NULL) OR (`big` = $p0 AND (`id` > $p1 OR `id` IS NULL)))',
    );
    const bound = db.calls[0].params.p0 as { encode?: unknown };
    expect(typeof bound.encode).toBe('function');
    for (const bad of [9223372036854775808n, -9223372036854775809n]) {
      await expect(
        KsItemEntity.keyset({
          orderBy: ['big'],
          after: [bad, UUID_1],
        }),
      ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_CURSOR' });
    }
    await expect(
      KsItemEntity.keyset({
        orderBy: ['created_at'],
        after: ['not-a-date', null],
      }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_CURSOR' });
    await expect(
      KsItemEntity.keyset({
        orderBy: ['status'],
        after: [42, UUID_1],
      }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_INVALID_CURSOR' });
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('preserves user WHERE and binds only where plus non-null cursor parameters', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows();
    await KsItemEntity.keyset({
      orderBy: ['status'],
      after: ['a', UUID_1],
      where: { label: 'x' },
      limit: 2,
    });
    expect(db.calls[0].sql).toContain(
      'WHERE (`label` = $w0) AND ((`status` > $p0 OR `status` IS NULL) OR (`status` = $p0 AND (`id` > $p1 OR `id` IS NULL)))',
    );
    expect(db.calls[0].params.w0).toBeInstanceOf(Utf8);
    expect(db.calls[0].params.p0).toBeInstanceOf(Utf8);
    expect(db.calls[0].params.p1).toBeDefined();
    expect(Object.keys(db.calls[0].params).sort()).toEqual(['p0', 'p1', 'w0']);
    db.assertComplete();
  });

  it('extracts nextAfter from raw row only for approved order/PK columns', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    db.expect('SELECT').returnsRows(
      {
        id: UUID_1,
        status: 'a',
        secret: 'leak',
        _ydb_envelope: new Uint8Array([1, 2, 3]),
        tenant: 't1',
        secret_bi: 'hash',
        extra: 'ignored',
      },
      {
        id: UUID_2,
        status: 'a',
        secret: 'leak2',
        tenant: 't2',
      },
    );
    const page = await KsItemEntity.keyset({
      orderBy: ['status'],
      limit: 1,
    });
    expect(page.items).toHaveLength(1);
    expect(page.nextAfter).toEqual(['a', UUID_1]);
    expect(JSON.stringify(page.nextAfter)).not.toContain('leak');
    expect(JSON.stringify(page.nextAfter)).not.toContain('tenant');
    expect(JSON.stringify(page.nextAfter)).not.toContain('envelope');
    db.assertComplete();
  });

  it('uses a lossless Timestamp cursor projection and keeps it out of hydrated items', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    const date = new Date('2026-01-02T03:04:05.123Z');
    db.expect('SELECT').returnsRows(
      {
        id: UUID_1,
        status: 'a',
        created_at: date,
        __ydb_keyset_cursor_0: 1767323045123456n,
      },
      {
        id: UUID_2,
        status: 'a',
        created_at: new Date('2026-01-02T03:04:06.000Z'),
        __ydb_keyset_cursor_0: 1767323046000000n,
      },
    );
    const page = await KsItemEntity.keyset({
      orderBy: ['created_at'],
      limit: 1,
    });
    expect(db.calls[0].sql).toContain(
      'CAST(`created_at` AS Uint64) AS `__ydb_keyset_cursor_0`',
    );
    expect(page.nextAfter).toEqual([1767323045123456n, UUID_1]);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].created_at).toEqual(date);
    expect(
      (page.items[0] as unknown as Record<string, unknown>)
        .__ydb_keyset_cursor_0,
    ).toBeUndefined();

    db.expect('SELECT').returnsRows();
    await KsItemEntity.keyset({
      orderBy: ['created_at'],
      after: page.nextAfter!,
      limit: 1,
    });
    expect(db.calls[1].sql).toContain(
      'WHERE ((`created_at` > $p0 OR `created_at` IS NULL) OR (`created_at` = $p0 AND (`id` > $p1 OR `id` IS NULL)))',
    );
    const p0 = db.calls[1].params.p0 as { encode?: unknown };
    expect(typeof p0.encode).toBe('function');
    expect(db.calls[1].params.p1).toBeDefined();
    db.assertComplete();
  });

  it('falls back to the raw Date when the lossless Timestamp alias is absent', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    const date = new Date('2026-01-02T03:04:05.123Z');
    db.expect('SELECT').returnsRows(
      { id: UUID_1, created_at: date },
      { id: UUID_2, created_at: date },
    );
    const page = await KsItemEntity.keyset({
      orderBy: ['created_at'],
      limit: 1,
    });
    expect(page.nextAfter).toEqual([date, UUID_1]);
    db.assertComplete();
  });

  it('rejects Float and Double explicit order and appended PK columns with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsFloatEntity, KsFloatPkEntity], {
      executor: db.executor,
    });
    for (const options of [
      { orderBy: ['rating'] },
      { orderBy: ['rating'], after: [1.5, UUID_1] },
      { orderBy: ['ratio'] },
      { orderBy: ['ratio'], limit: 0 },
    ] as const) {
      await expect(
        KsFloatEntity.keyset(options as unknown as KeysetOptions),
      ).rejects.toMatchObject({
        code: 'KEYSET_UNSUPPORTED_ORDER_TYPE',
      });
    }
    for (const options of [
      { orderBy: ['name'] },
      { orderBy: ['name'], after: ['a', 1.5] },
      { orderBy: ['name'], limit: 0 },
      { orderBy: ['id'] },
      { orderBy: ['id'], after: [null] },
    ] as const) {
      await expect(
        KsFloatPkEntity.keyset(options as unknown as KeysetOptions),
      ).rejects.toMatchObject({ code: 'KEYSET_UNSUPPORTED_ORDER_TYPE' });
    }
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('allows non-protected shadow PK tie-breakers and rejects caller-selected shadow columns', async () => {
    const db = createScriptedExecutor();
    configureEntities([OrderLine, Organization], { executor: db.executor });
    db.expect(
      /^SELECT `line_id`, `quantity`, `organizationId`, `organizationRegionId` FROM `shadow_order_lines` ORDER BY CASE WHEN `line_id` IS NULL THEN 1 ELSE 0 END ASC, `line_id` ASC, CASE WHEN `organizationId` IS NULL THEN 1 ELSE 0 END ASC, `organizationId` ASC, CASE WHEN `organizationRegionId` IS NULL THEN 1 ELSE 0 END ASC, `organizationRegionId` ASC LIMIT 2$/,
    ).returnsRows(
      {
        line_id: UUID_1,
        quantity: 2,
        organizationId: UUID_2,
        organizationRegionId: 'r1',
      },
      {
        line_id: UUID_2,
        quantity: 3,
        organizationId: UUID_3,
        organizationRegionId: 'r2',
      },
    );
    const page = await OrderLine.keyset({
      orderBy: ['line_id'],
      limit: 1,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].line_id).toBe(UUID_1);
    expect(page.nextAfter).toEqual([UUID_1, UUID_2, 'r1']);

    for (const orderBy of [['organizationId'], ['line_id', 'organizationId']]) {
      await expect(
        OrderLine.keyset({ orderBy: orderBy as any }),
      ).rejects.toMatchObject({ code: 'KEYSET_PROTECTED_ORDER_COLUMN' });
    }
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('rejects encrypted, envelope/scheme, AAD and binding sources with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsLegacySecretEntity], {
      executor: db.executor,
      encryptionProvider: new TestOnlyEncryptionProvider(),
    });
    for (const orderBy of [['secret'], ['id'], ['status']]) {
      await expect(
        KsLegacySecretEntity.keyset({ orderBy }),
      ).rejects.toMatchObject({ code: 'KEYSET_PROTECTED_ORDER_COLUMN' });
    }

    configureEntities([KsAadEntity], { executor: db.executor });
    for (const orderBy of [['tenant'], ['id'], ['name']]) {
      await expect(KsAadEntity.keyset({ orderBy })).rejects.toMatchObject({
        code: 'KEYSET_PROTECTED_ORDER_COLUMN',
      });
    }

    configureEnvelope(db);
    for (const orderBy of [
      ['secret'],
      ['secret_bi'],
      ['_ydb_envelope'],
      ['_ydb_enc_scheme'],
      ['tenant'],
      ['uuid'],
      ['name'],
    ]) {
      await expect(KsEnvelopeEntity.keyset({ orderBy })).rejects.toMatchObject({
        code: 'KEYSET_PROTECTED_ORDER_COLUMN',
      });
    }
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('rejects unknown columns with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsItemEntity], { executor: db.executor });
    await expect(
      KsItemEntity.keyset({ orderBy: ['missing'] }),
    ).rejects.toMatchObject({ code: 'EXPRESSION_UNKNOWN_COLUMN' });
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('validates views against declared indexes and user ordering', async () => {
    const db = createScriptedExecutor();
    configureEntities([KsArticleEntity], { executor: db.executor });
    db.expect(
      /^SELECT `uuid`, `slug`, `author`, `created_at` FROM `ks_articles` VIEW `ks_articles__slug` ORDER BY CASE WHEN `slug` IS NULL THEN 1 ELSE 0 END ASC, `slug` ASC, CASE WHEN `uuid` IS NULL THEN 1 ELSE 0 END ASC, `uuid` ASC LIMIT 2$/,
    ).returnsRows();
    await KsArticleEntity.keyset({
      orderBy: ['slug'],
      view: 'ks_articles__slug',
      limit: 1,
    });

    db.expect(
      /FROM `ks_articles` VIEW `ks_articles__author_date`/,
    ).returnsRows();
    await KsArticleEntity.keyset({
      orderBy: ['author', ['created_at', 'DESC']],
      view: 'ks_articles__author_date',
      limit: 1,
    });

    db.expect(
      /FROM `ks_articles` VIEW `ks_articles__author_date`/,
    ).returnsRows();
    await KsArticleEntity.keyset({
      orderBy: ['author'],
      view: 'ks_articles__author_date',
      limit: 1,
    });

    for (const options of [
      { orderBy: ['slug'], view: 'missing_view' },
      { orderBy: ['created_at'], view: 'ks_articles__author_date' },
      { orderBy: ['uuid'], view: 'ks_articles__author_date' },
      { orderBy: ['slug', 'author'], view: 'ks_articles__author_date' },
      { orderBy: ['slug'], view: 'bad view' },
      { orderBy: [], view: 'ks_articles__slug' },
    ]) {
      await expect(
        KsArticleEntity.keyset(options as unknown as KeysetOptions),
      ).rejects.toMatchObject({ code: 'KEYSET_INVALID_VIEW' });
    }
    expect(db.calls).toHaveLength(3);
    db.assertComplete();
  });
});
