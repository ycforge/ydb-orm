import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbEncrypted,
  YdbSecurityAAD,
  YdbTenant,
  YdbTenantEntity,
  YdbTransactionManager,
  InMemoryQueryCache,
  configureEntities,
  now,
  inc,
  setNull,
  getOrCreateRepository,
  type Uuid,
  type Utf8,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';
import {
  createTransactionContext,
  runWithTransactionContext,
} from '../src/transaction/transaction-context.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { OrderLine } from './fixtures/relation_shadow/order-line.entity.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const ORG_A = '33333333-3333-4333-8333-333333333333';

@YdbEntity('uw_accounts')
class AccountEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8;

  @YdbColumn('Bool')
  declare totp_enabled: boolean;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare updated_at: Date;
}

@YdbEntity('uw_secrets')
class SecretEntity extends YdbBaseEntity {
  @YdbSecurityAAD()
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbSecurityAAD()
  @YdbPrimaryColumn('Utf8')
  declare tenant: Utf8;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbColumn('Utf8')
  declare name: Utf8;
}

@YdbTenantEntity({ name: 'uw-org', keysTable: 'uw_org_tenant_keys' })
@YdbEntity('uw_orgs')
class UwOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('uw_envelope_ops')
class EnvelopeOpsEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  declare revision: number;

  @YdbTenant(() => UwOrg)
  declare organization: UwOrg;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbEncrypted()
  declare secret: string;
}

function configureEnvelope(
  db: ReturnType<typeof createScriptedExecutor>,
): void {
  const stack = authenticatedStubEncryptionStack('uw');
  configureEntities([UwOrg, EnvelopeOpsEntity], {
    executor: db.executor,
    encryption: {
      mode: 'full',
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    },
  });
}

function configureLegacy(db: ReturnType<typeof createScriptedExecutor>): void {
  configureEntities([SecretEntity], {
    executor: db.executor,
    encryptionProvider: new TestOnlyEncryptionProvider(),
  });
}

function configureAccount(
  db: ReturnType<typeof createScriptedExecutor>,
  cache?: InMemoryQueryCache,
): void {
  configureEntities([AccountEntity], {
    executor: db.executor,
    ...(cache ? { cache: { provider: cache } } : {}),
  });
}

describe('updateWhere and encrypted presence (#322)', () => {
  afterEach(() => {
    for (const entity of [
      AccountEntity,
      SecretEntity,
      UwOrg,
      EnvelopeOpsEntity,
      Order,
      Organization,
      OrderLine,
    ]) {
      entity.setExecutor(undefined);
      entity.setEncryptionProvider(undefined);
      entity.setBlindIndexProvider(undefined);
      entity.setCacheProvider(undefined);
    }
  });

  it('builds chained AND factors, applies expression SET and returns only approved fields', async () => {
    const db = createScriptedExecutor();
    configureAccount(db);
    db.expect(
      /^UPDATE `uw_accounts` SET `status` = \$s0, `attempts` = COALESCE\(`attempts`, CAST\(0 AS Int64\)\) \+ \$e0, `updated_at` = CurrentUtcTimestamp\(\) WHERE `uuid` = \$w0 AND `status` = \$w1 RETURNING `uuid`, `status`, `updated_at`$/,
    ).returnsRows({
      uuid: UUID_A,
      status: 'done',
      updated_at: new Date('2026-01-01T00:00:00Z'),
      extra: 'ignored',
    });
    const result = await AccountEntity.updateWhere({ uuid: UUID_A })
      .where({ status: 'pending' })
      .set({
        status: 'done',
        updated_at: now(),
        attempts: inc(1),
      })
      .returning(['status', 'updated_at'])
      .execute();
    expect(result.affected).toBe(1);
    expect(result.rows).toEqual([
      { status: 'done', updated_at: new Date('2026-01-01T00:00:00Z') },
    ]);
    expect(Object.keys(result.rows[0])).toEqual(['status', 'updated_at']);
    expect(db.calls[0].sql).toContain('COALESCE(`attempts`');
    expect(db.calls[0].sql).toContain('CurrentUtcTimestamp()');
    expect(db.calls[0].params.w0).toBeDefined();
    db.assertComplete();
  });

  it('preserves repeated keys across chained where factors with distinct bindings', async () => {
    const db = createScriptedExecutor();
    configureAccount(db);
    db.expect(
      /UPDATE `uw_accounts` SET `attempts` = COALESCE\(`attempts`, CAST\(0 AS Int64\)\) \+ \$e0 WHERE `status` = \$w0 AND `status` = \$w1 RETURNING `uuid`$/,
    ).returns([]);
    const result = await AccountEntity.updateWhere({ status: 'a' })
      .where({ status: 'b' })
      .set({ attempts: inc(1) })
      .execute();
    expect(result).toEqual({ affected: 0, rows: [] });
    expect(db.calls[0].params.w0).not.toBe(db.calls[0].params.w1);
    db.assertComplete();
  });

  it('supports setNull and rejects expression SET type errors with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureAccount(db);
    db.expect(/UPDATE `uw_accounts` SET `status` = NULL/).returnsRows({
      uuid: UUID_A,
    });
    await AccountEntity.updateWhere({ uuid: UUID_A })
      .set({ status: setNull() as any })
      .execute();
    expect(db.calls[0].sql).toContain('`status` = NULL');
    db.assertComplete();

    const db2 = createScriptedExecutor();
    configureAccount(db2);
    await expect(
      AccountEntity.updateWhere({ uuid: UUID_A })
        .set({ status: inc(1) })
        .execute(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    expect(db2.calls).toHaveLength(0);
  });

  it('rejects empty and ineffective filters before SQL', async () => {
    const db = createScriptedExecutor();
    configureAccount(db);
    await expect(
      AccountEntity.updateWhere({}).set({ status: 'x' }).execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_NO_FILTER' });
    await expect(
      AccountEntity.updateWhere({ status: undefined as any })
        .set({ status: 'x' })
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_NO_EFFECTIVE_PREDICATE' });
    expect(db.calls).toHaveLength(0);
  });

  it('validates returning against metadata before SQL', async () => {
    const db = createScriptedExecutor();
    configureAccount(db);
    db.expect('UPDATE').returnsRows({ uuid: UUID_A, status: 'x' });
    const ok = await AccountEntity.updateWhere({ uuid: UUID_A })
      .set({ status: 'x' })
      .returning(['uuid', 'status'])
      .execute();
    expect(ok.rows).toEqual([{ uuid: UUID_A, status: 'x' }]);
    db.assertComplete();

    const db2 = createScriptedExecutor();
    configureLegacy(db2);
    await expect(
      SecretEntity.updateWhere({ uuid: UUID_A, tenant: 't1' })
        .set({ name: 'x' })
        .returning(['name', 'secret'])
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_INVALID_RETURNING_FIELD' });
    await expect(
      SecretEntity.updateWhere({ uuid: UUID_A, tenant: 't1' })
        .set({ name: 'x' })
        .returning(['name', 'uuid'])
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_INVALID_RETURNING_FIELD' });
    await expect(
      SecretEntity.updateWhere({ uuid: UUID_A, tenant: 't1' })
        .set({ name: 'x' })
        .returning(['tenant'])
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_INVALID_RETURNING_FIELD' });
    expect(db2.calls).toHaveLength(0);

    const db3 = createScriptedExecutor();
    configureEnvelope(db3);
    for (const field of [
      'secret',
      'uuid',
      'revision',
      '_ydb_envelope',
      '_ydb_enc_scheme',
      'secret_bi',
    ]) {
      await expect(
        EnvelopeOpsEntity.updateWhere({ uuid: UUID_A, revision: 1 })
          .set({ name: 'x' })
          .returning(['name', field])
          .execute(),
      ).rejects.toMatchObject({
        code: 'UPDATE_WHERE_INVALID_RETURNING_FIELD',
      });
    }
    expect(db3.calls).toHaveLength(0);
  });

  it('rejects encrypted and managed SET fields with zero SQL', async () => {
    const db = createScriptedExecutor();
    configureLegacy(db);
    await expect(
      SecretEntity.updateWhere({ uuid: UUID_A, tenant: 't1' })
        .set({ secret: 'new' })
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_ENCRYPTED_FIELD' });
    expect(db.calls).toHaveLength(0);

    const db2 = createScriptedExecutor();
    configureEnvelope(db2);
    for (const field of [
      '_ydb_envelope',
      '_ydb_enc_scheme',
      'secret_bi',
      'secret',
    ]) {
      await expect(
        EnvelopeOpsEntity.updateWhere({ uuid: UUID_A, revision: 1 })
          .set({ [field]: 'x' })
          .execute(),
      ).rejects.toMatchObject({
        code:
          field === 'secret'
            ? 'UPDATE_WHERE_ENCRYPTED_FIELD'
            : 'UPDATE_WHERE_MANAGED_COLUMN',
      });
    }
    expect(db2.calls).toHaveLength(0);
  });

  it('rejects AAD, PK, adopted AAD FK and shadow primary relation assignments', async () => {
    const db = createScriptedExecutor();
    configureLegacy(db);
    await expect(
      SecretEntity.updateWhere({ uuid: UUID_A, tenant: 't1' })
        .set({ tenant: 't2' })
        .execute(),
    ).rejects.toThrow(/@YdbSecurityAAD/);
    await expect(
      SecretEntity.updateWhere({ uuid: UUID_A, tenant: 't1' })
        .set({ uuid: UUID_B })
        .execute(),
    ).rejects.toThrow(/@YdbSecurityAAD/);
    expect(db.calls).toHaveLength(0);

    const db2 = createScriptedExecutor();
    OrderLine.setExecutor(db2.executor);
    await expect(
      OrderLine.updateWhere({ line_id: UUID_A })
        .set({
          organization: { id: ORG_A, region_id: 'eu' },
        })
        .execute(),
    ).rejects.toThrow(/Cannot update primary relation/);
    expect(db2.calls).toHaveLength(0);
  });

  it('rejects envelope scalar and navigation tenant-binding assignments', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    await expect(
      EnvelopeOpsEntity.updateWhere({ uuid: UUID_A, revision: 1 })
        .set({ organization: { id: ORG_A } })
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_TENANT_BINDING' });
    await expect(
      EnvelopeOpsEntity.updateWhere({ uuid: UUID_A, revision: 1 })
        .set({ organizationId: ORG_A })
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_TENANT_BINDING' });
    expect(db.calls).toHaveLength(0);
  });

  it('validates returning on envelope entities for approved plain fields only', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    db.expect(
      /UPDATE `uw_envelope_ops` SET `name` = \$s0 .* RETURNING `uuid`, `revision`, `name`$/,
    ).returnsRows({
      uuid: UUID_A,
      revision: 1,
      name: 'returned',
      secret: 'leak',
      _ydb_envelope: new Uint8Array([1]),
    });
    const result = await EnvelopeOpsEntity.updateWhere({
      uuid: UUID_A,
      revision: 1,
    })
      .set({ name: 'returned' })
      .returning(['name'])
      .execute();
    expect(result.affected).toBe(1);
    expect(result.rows).toEqual([{ name: 'returned' }]);
    db.assertComplete();
  });

  it('allows ordinary non-binding envelope updates', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    db.expect(
      /^UPDATE `uw_envelope_ops` SET `name` = \$s0 WHERE `uuid` = \$w0 AND `revision` = \$w1 RETURNING `uuid`, `revision`$/,
    ).returnsRows({ uuid: UUID_A, revision: 1 });
    const result = await EnvelopeOpsEntity.updateWhere({
      uuid: UUID_A,
      revision: 1,
    })
      .set({ name: 'updated' })
      .execute();
    expect(result).toEqual({ affected: 1, rows: [] });
    db.assertComplete();
  });

  it('renders legacy encrypted presence as ciphertext IS [NOT] NULL with no bind', async () => {
    const db = createScriptedExecutor();
    configureLegacy(db);
    db.expect(
      /^UPDATE `uw_secrets` SET `name` = \$s0 WHERE `secret` IS NOT NULL RETURNING `uuid`, `tenant`$/,
    ).returnsRows({ uuid: UUID_A, tenant: 't1' });
    const result = await SecretEntity.updateWhere({
      secret: { $isPresent: true },
    })
      .set({ name: 'x' })
      .execute();
    expect(result.affected).toBe(1);
    expect(Object.keys(db.calls[0].params)).toEqual(['s0']);
    db.assertComplete();

    const db2 = createScriptedExecutor();
    configureLegacy(db2);
    db2
      .expect(
        /UPDATE `uw_secrets` SET `name` = \$s0 WHERE `secret` IS NULL RETURNING/,
      )
      .returnsRows({ uuid: UUID_A, tenant: 't1' });
    await SecretEntity.updateWhere({ secret: { $isNull: true } })
      .set({ name: 'x' })
      .execute();
    expect(db2.calls[0].sql).toContain('`secret` IS NULL');
    db2.assertComplete();

    const db3 = createScriptedExecutor();
    configureLegacy(db3);
    await expect(
      SecretEntity.updateWhere({ secret: { $isPresent: 'yes' as any } })
        .set({ name: 'x' })
        .execute(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_TYPE_MISMATCH' });
    expect(db3.calls).toHaveLength(0);
  });

  it('rejects envelope encrypted presence before tenant resolution in nested predicates', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    for (const where of [
      { secret: { $isPresent: true } },
      { secret: { $isNull: true } },
      { uuid: UUID_A, revision: 1, secret: { $isPresent: true } },
      {
        $and: [{ secret: { $isPresent: true } }, { secret: 'lookup-value' }],
      },
      {
        secret: {
          $and: [{ $isPresent: true }, { $eq: 'lookup-value' }],
        },
      },
    ]) {
      await expect(
        EnvelopeOpsEntity.updateWhere(where as any)
          .set({ name: 'x' })
          .execute(),
      ).rejects.toMatchObject({ code: 'EXPRESSION_ENCRYPTED_FIELD' });
    }
    expect(db.calls).toHaveLength(0);
  });

  it('blind-index updateWhere requires a pre-read for complete PK and rejects no-domain predicates', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    await expect(
      EnvelopeOpsEntity.updateWhere({ secret: 'value' })
        .where({ uuid: UUID_A })
        .where({ revision: 1 })
        .set({ name: 'x' })
        .execute(),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
    });
    await expect(
      EnvelopeOpsEntity.updateWhere({ secret: 'value' })
        .where({ uuid: UUID_A })
        .where({ revision: 1 })
        .set({ name: 'x' })
        .execute({ trx: db.executor }),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
    });
    await expect(
      EnvelopeOpsEntity.updateWhere({
        $or: [{ secret: 'value' }, { uuid: UUID_A, revision: 1 }],
      })
        .set({ name: 'x' })
        .execute(),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_UNRESOLVED' });
    expect(db.calls).toHaveLength(0);
  });

  it('single-statement blind-index preflight tracks repeated and nested PK equalities', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    await expect(
      EnvelopeOpsEntity.updateWhere({ secret: 'value' })
        .where({ uuid: UUID_A })
        .where({ uuid: UUID_A })
        .where({ revision: 1 })
        .set({ name: 'x' })
        .execute(),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
    });
    await expect(
      EnvelopeOpsEntity.updateWhere({ secret: 'value' })
        .where({ uuid: UUID_A })
        .where({ uuid: UUID_B })
        .where({ revision: 1 })
        .set({ name: 'x' })
        .execute(),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_UNRESOLVED' });
    await expect(
      EnvelopeOpsEntity.updateWhere({
        $and: [
          { secret: 'value' },
          { $and: [{ uuid: UUID_A }, { revision: 1 }] },
        ],
      })
        .set({ name: 'x' })
        .execute(),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
    });
    expect(db.calls).toHaveLength(0);
  });

  it('blind-index updateWhere proceeds when the tenant domain is fixed by the predicate', async () => {
    const db = createScriptedExecutor();
    configureEnvelope(db);
    db.expect(
      /UPDATE `uw_envelope_ops` SET `name` = \$s0 WHERE .*secret_bi/,
    ).returnsRows({ uuid: UUID_A, revision: 1 });
    const result = await EnvelopeOpsEntity.updateWhere({
      organizationId: ORG_A,
      secret: 'value',
    })
      .set({ name: 'x' })
      .execute();
    expect(result.affected).toBe(1);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain('`secret_bi`');
    db.assertComplete();
  });

  it('guards composite relation probes and allows direct complete composite identity', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);
    OrderLine.setExecutor(db.executor);
    for (const executeOptions of [undefined, { trx: db.executor }]) {
      await expect(
        Order.updateWhere({
          $or: [{ organization: { name: 'Acme' } }, { id: UUID_A }],
        })
          .set({ title: 'x' })
          .execute(executeOptions),
      ).rejects.toMatchObject({
        code: 'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
      });
    }
    expect(db.calls).toHaveLength(0);

    db.expect(
      /^UPDATE `shadow_orders` SET `title` = \$s0 WHERE .*RETURNING `id`$/,
    ).returnsRows({ id: UUID_A });
    const direct = await Order.updateWhere({
      organization: { id: ORG_A, region_id: 'eu' },
    })
      .set({ title: 'x' })
      .execute();
    expect(direct.affected).toBe(1);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).not.toContain('IN (SELECT');
    db.assertComplete();
  });

  it('evicts cache immediately for autocommit and non-ambient outer contexts', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureAccount(db, cache);
    db.expect('SELECT').returnsRows({
      uuid: UUID_A,
      status: 'old',
      attempts: 0,
    });
    await getOrCreateRepository(AccountEntity).find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    db.expect('UPDATE').returnsRows({ uuid: UUID_A });
    await AccountEntity.updateWhere({ uuid: UUID_A })
      .set({ status: 'new' })
      .execute();
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.assertComplete();

    const db2 = createScriptedExecutor();
    const cache2 = new InMemoryQueryCache();
    configureAccount(db2, cache2);
    db2
      .expect('SELECT')
      .returnsRows({ uuid: UUID_A, status: 'old', attempts: 0 });
    await getOrCreateRepository(AccountEntity).find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    const ctx = createTransactionContext({
      transactionId: Symbol('outer-non-ambient'),
      trx: db2.executor,
      db: db2.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      db2.expect('UPDATE').returnsRows({ uuid: UUID_A });
      await AccountEntity.updateWhere({ uuid: UUID_A })
        .set({ status: 'committed' })
        .execute();
      expect(cache2.stats().evicts).toBeGreaterThan(0);
    });
    db2
      .expect('SELECT')
      .returnsRows({ uuid: UUID_A, status: 'committed', attempts: 0 });
    const fresh = await getOrCreateRepository(AccountEntity).find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    expect(fresh?.status).toBe('committed');
    db2.assertComplete();
  });

  it('transaction-bound updateWhere evicts only on commit and not on rollback', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureAccount(db, cache);
    const manager = new YdbTransactionManager(db.executor);
    db.expect('SELECT').returnsRows({
      uuid: UUID_A,
      status: 'old',
      attempts: 0,
    });
    await getOrCreateRepository(AccountEntity).find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    db.expect('UPDATE').inTransaction().returnsRows({ uuid: UUID_A });
    await manager.runInTransaction(async (trx) => {
      await AccountEntity.updateWhere({ uuid: UUID_A })
        .set({ status: 'new' })
        .execute({ trx });
      expect(cache.stats().evicts).toBe(0);
    });
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.assertComplete();

    const db2 = createScriptedExecutor();
    const cache2 = new InMemoryQueryCache();
    configureAccount(db2, cache2);
    const manager2 = new YdbTransactionManager(db2.executor);
    db2
      .expect('SELECT')
      .returnsRows({ uuid: UUID_A, status: 'old', attempts: 0 });
    await getOrCreateRepository(AccountEntity).find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    db2.expect('UPDATE').inTransaction().returnsRows({ uuid: UUID_A });
    await expect(
      manager2.runInTransaction(async (trx) => {
        await AccountEntity.updateWhere({ uuid: UUID_A })
          .set({ status: 'rolled-back' })
          .execute({ trx });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(cache2.stats().evicts).toBe(0);
    // Cache entry survived rollback: a cached read performs no SQL.
    const cached = await getOrCreateRepository(AccountEntity).find(
      { uuid: UUID_A },
      { cache: { ttlMs: 60_000 } },
    );
    expect(cached?.status).toBe('old');
    db2.assertComplete();
  });

  it('rejects cached transactional updateWhere without observable commit before SQL', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureAccount(db, cache);
    await expect(
      AccountEntity.updateWhere({ uuid: UUID_A })
        .set({ status: 'new' })
        .execute({ trx: db.executor }),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_CACHE_COMMIT_UNSUPPORTED',
    });
    expect(db.calls).toHaveLength(0);
  });
});
