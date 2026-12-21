import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  EagerLoad,
  InMemoryQueryCache,
  JoinTable,
  ManyToMany,
  ManyToOne,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  createOrmScope,
  getEntityOrmScope,
  getOrCreateRepository,
  releaseOrmScope,
  type YdbQueryCacheProvider,
  type Uuid,
} from '../src/index.js';
import {
  INVALID_TABLE_PREFIX,
  TablePrefixError,
} from '../src/core/table-names.js';
import { getYdbEntityMetadata } from '../src/metadata/entity-metadata.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';

@YdbEntity('own_countries')
class OwnCountry extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare code: string;
  @YdbColumn('Utf8')
  declare title: string;
}

@YdbEntity('own_users')
@EagerLoad(['country'])
class OwnUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
  @YdbColumn('Utf8')
  declare country_code?: string;
  @ManyToOne(() => OwnCountry, (user) => user.country_code)
  declare country?: OwnCountry;
}

@YdbEntity('own_outbox', { ignoreGlobalPrefix: true })
class OwnOutbox extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare payload: string;
}

@YdbEntity('own_cache')
class OwnCache extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('own_scope_cache')
class OwnScopeCacheA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('own_scope_cache')
class OwnScopeCacheB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('own_envelope')
class OwnEnvelope extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbTenantEntity({ name: 'own-tenant' })
@YdbEntity('own_tenants', { ignoreGlobalPrefix: true })
class OwnTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
}

@YdbEntity('own_bound')
class OwnBound extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Uuid')
  @YdbTenantKey(() => OwnTenant, (tenant) => tenant.uuid)
  declare tenant_id: Uuid;
}

@YdbEntity('own_m2m_parents')
class OwnM2MParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @ManyToMany(() => OwnM2MChild, (child) => child.parents)
  @JoinTable('own_m2m_join')
  declare children?: any[];
}

@YdbEntity('own_m2m_children')
class OwnM2MChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @ManyToMany(() => OwnM2MParent, (parent) => parent.children)
  declare parents?: any[];
}

const ALL_CLASSES = [
  OwnCountry,
  OwnUser,
  OwnOutbox,
  OwnCache,
  OwnScopeCacheA,
  OwnScopeCacheB,
  OwnEnvelope,
  OwnTenant,
  OwnBound,
  OwnM2MParent,
  OwnM2MChild,
];

const scopes: ReturnType<typeof createOrmScope>[] = [];

afterEach(() => {
  for (const scope of scopes.splice(0)) releaseOrmScope(scope);
  for (const cls of ALL_CLASSES) {
    const scope = getEntityOrmScope(cls);
    if (scope) releaseOrmScope(scope);
  }
});

const U1 = '11111111-1111-4111-8111-111111111111';

function expectPrefixError(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TablePrefixError);
    expect((error as TablePrefixError).code).toBe(INVALID_TABLE_PREFIX);
    return;
  }
  throw new Error('expected TablePrefixError');
}

function expectUnsupported(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ code: 'PREFIX_UNSUPPORTED' });
    expect((error as Error).message).toContain('PREFIX_UNSUPPORTED');
    return;
  }
  throw new Error('expected PREFIX_UNSUPPORTED');
}

function configureBase(mock: { executor: any }, prefix?: string) {
  const scope = createOrmScope('own-prefix', {
    ...(prefix !== undefined ? { prefix } : {}),
  });
  scopes.push(scope);
  configureEntities([OwnUser, OwnCountry, OwnOutbox, OwnCache], {
    executor: mock.executor,
    scope,
  });
  return scope;
}

describe('own-table prefix repository override (#324)', () => {
  it('returns fresh repositories for plain and ignored tables without mutating metadata or base state', async () => {
    const mock = createMockExecutor([], { sequential: true });
    const scope = configureBase(mock, 'base_');
    const baseRepo = getOrCreateRepository(OwnUser);
    const svcRepo = OwnUser.withPrefix('svc_');
    const altRepo = baseRepo.withPrefix('alt_');

    expect(svcRepo).not.toBe(baseRepo);
    expect(altRepo).not.toBe(baseRepo);
    expect(svcRepo.persistence).not.toBe(baseRepo.persistence);
    expect(getOrCreateRepository(OwnUser)).toBe(baseRepo);
    expect(getYdbEntityMetadata(OwnUser)!.tableName).toBe('own_users');
    expect(getYdbEntityMetadata(OwnOutbox)!.tableName).toBe('own_outbox');
    expect(scope.prefix).toBe('base_');

    await OwnUser.findAll({ name: 'a' });
    await OwnOutbox.findAll();
    await svcRepo.findAll({ name: 'a' });
    await altRepo.findAll({ name: 'a' });
    await OwnOutbox.withPrefix('svc_').findAll();
    await svcRepo.updateBy({ uuid: U1 }, { name: 'changed' });
    await svcRepo.deleteBy({ uuid: U1 });

    const sqls = mock.queries.map((q) => q.sql);
    expect(
      sqls.some(
        (sql) =>
          sql.includes('FROM `base_own_users`') &&
          !sql.includes('svc_own_users'),
      ),
    ).toBe(true);
    expect(
      sqls.some(
        (sql) =>
          sql.includes('FROM `own_outbox`') && !sql.includes('svc_own_outbox'),
      ),
    ).toBe(true);
    expect(
      sqls.some(
        (sql) =>
          sql.includes('FROM `svc_own_users`') &&
          !sql.includes('base_own_users'),
      ),
    ).toBe(true);
    expect(
      sqls.some(
        (sql) =>
          sql.includes('FROM `alt_own_users`') &&
          !sql.includes('base_own_users'),
      ),
    ).toBe(true);
    // The own-table override bypasses ignoreGlobalPrefix.
    expect(
      sqls.some(
        (sql) =>
          sql.includes('FROM `svc_own_outbox`') &&
          !sql.includes('base_svc_own_outbox'),
      ),
    ).toBe(true);
    expect(
      sqls.some((sql) => sql.startsWith('UPDATE `svc_own_users` SET')),
    ).toBe(true);
    expect(
      sqls.some((sql) => sql.startsWith('DELETE FROM `svc_own_users`')),
    ).toBe(true);
  });

  it('keeps configured relation target names while overriding the root table', async () => {
    const mock = createMockExecutor([], { sequential: true });
    configureBase(mock, 'base_');

    await OwnUser.withPrefix('svc_').findAll({
      country: { code: 'kz' },
    });

    expect(mock.queries).toHaveLength(1);
    const sql = mock.queries[0].sql;
    expect(sql).toContain('FROM `svc_own_users`');
    expect(sql).toContain('FROM `base_own_countries`');
    expect(sql).not.toContain('svc_own_countries');
    expect(sql).not.toContain('`own_users`');
  });

  it('rejects the query builder synchronously on an override repository without SQL', async () => {
    const mock = createMockExecutor();
    configureBase(mock, 'base_');
    const overrideRepo = OwnUser.withPrefix('svc_');

    expectUnsupported(() => overrideRepo.query());
    expectUnsupported(() => OwnUser.withPrefix('svc_').query());
    expect(mock.queries).toHaveLength(0);

    // The ordinary repository builder remains unchanged.
    await OwnUser.query().where({ name: 'a' }).getMany();
    expect(mock.queries).toHaveLength(1);
    expect(mock.queries[0].sql).toContain('FROM `base_own_users`');
  });

  it('rejects invalid and overlong own-table prefixes with INVALID_TABLE_PREFIX', () => {
    const mock = createMockExecutor();
    configureBase(mock, 'base_');
    for (const prefix of ['', 'bad prefix', '9_', 12, null, undefined]) {
      expectPrefixError(() => OwnUser.withPrefix(prefix as unknown as string));
    }
    const tooLong = 'p'.repeat(255 - 'own_users'.length + 1);
    expectPrefixError(() => OwnUser.withPrefix(tooLong));
    expect(getYdbEntityMetadata(OwnUser)!.tableName).toBe('own_users');
    expect(mock.queries).toHaveLength(0);
  });

  it('rejects envelope, tenant and many-to-many entities with PREFIX_UNSUPPORTED', () => {
    const mock = createMockExecutor();
    configureBase(mock, 'base_');
    for (const cls of [
      OwnEnvelope,
      OwnTenant,
      OwnBound,
      OwnM2MParent,
      OwnM2MChild,
    ]) {
      expectUnsupported(() => cls.withPrefix('svc_'));
    }
    expect(mock.queries).toHaveLength(0);
  });

  it('rejects a plain entity effectively enrolled by the scope encryption mode', () => {
    const scope = createOrmScope('own-enrolled', { prefix: 'base_' });
    scopes.push(scope);
    const stack = stubEncryptionStack('own-enrolled');
    configureEntities([OwnUser], {
      executor: createMockExecutor().executor,
      scope,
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
    expectUnsupported(() => OwnUser.withPrefix('svc_'));
  });

  it('namespaces explicit cache keys per scope and physical overridden table', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    const setKeys: string[] = [];
    const provider: YdbQueryCacheProvider = {
      get: (key) => cache.get(key),
      set: (key, value, ttl, tags) => {
        setKeys.push(key);
        return cache.set(key, value, ttl, tags);
      },
      delByKeys: (keys) => cache.delByKeys(keys),
      delByTags: (tags) => cache.delByTags(tags),
      clear: () => cache.clear(),
    };
    const scope = createOrmScope('cache-own', { prefix: 'base_' });
    scopes.push(scope);
    configureEntities([OwnCache], {
      executor: db.executor,
      scope,
      cacheProvider: provider,
    });

    const baseRow = { uuid: U1, name: 'base' };
    const svcRow = { uuid: U1, name: 'svc' };
    const altRow = { uuid: U1, name: 'alt' };
    db.expect(/FROM `base_own_cache`/).returnsRows(baseRow);
    db.expect(/FROM `svc_own_cache`/).returnsRows(svcRow);
    db.expect(/FROM `alt_own_cache`/).returnsRows(altRow);

    const baseRepo = getOrCreateRepository(OwnCache);
    const svcRepo = OwnCache.withPrefix('svc_');
    const altRepo = baseRepo.withPrefix('alt_');
    const cacheOptions = { cache: { ttlMs: 10_000, key: 'caller-key' } };

    expect((await baseRepo.find({ uuid: U1 }, cacheOptions))?.name).toBe(
      'base',
    );
    expect((await svcRepo.find({ uuid: U1 }, cacheOptions))?.name).toBe('svc');
    expect((await altRepo.find({ uuid: U1 }, cacheOptions))?.name).toBe('alt');
    // All three second reads are cache hits with the correct row and no SQL.
    expect((await baseRepo.find({ uuid: U1 }, cacheOptions))?.name).toBe(
      'base',
    );
    expect((await svcRepo.find({ uuid: U1 }, cacheOptions))?.name).toBe('svc');
    expect((await altRepo.find({ uuid: U1 }, cacheOptions))?.name).toBe('alt');
    db.assertComplete();

    expect(setKeys).toHaveLength(3);
    expect(setKeys[0]).toBe('caller-key');
    expect(new Set(setKeys).size).toBe(3);
    expect(setKeys[1]).toContain(
      JSON.stringify(['cache-own', 'svc_own_cache', 'caller-key']),
    );
    expect(setKeys[2]).toContain(
      JSON.stringify(['cache-own', 'alt_own_cache', 'caller-key']),
    );
    expect(cache.stats()).toMatchObject({ hits: 3, misses: 3 });
  });

  it('isolates explicit cache keys across named scopes with the same table and key', async () => {
    const cache = new InMemoryQueryCache();
    const setKeys: string[] = [];
    const provider: YdbQueryCacheProvider = {
      get: (key) => cache.get(key),
      set: (key, value, ttl, tags) => {
        setKeys.push(key);
        return cache.set(key, value, ttl, tags);
      },
      delByKeys: (keys) => cache.delByKeys(keys),
      delByTags: (tags) => cache.delByTags(tags),
      clear: () => cache.clear(),
    };
    const dbA = createScriptedExecutor();
    const dbB = createScriptedExecutor();
    const scopeA = createOrmScope('scope-a');
    const scopeB = createOrmScope('scope-b');
    scopes.push(scopeA, scopeB);
    configureEntities([OwnScopeCacheA], {
      executor: dbA.executor,
      scope: scopeA,
      cacheProvider: provider,
    });
    configureEntities([OwnScopeCacheB], {
      executor: dbB.executor,
      scope: scopeB,
      cacheProvider: provider,
    });
    dbA.expect(/FROM `svc_own_scope_cache`/).returnsRows({
      uuid: U1,
      name: 'row-a',
    });
    dbB.expect(/FROM `svc_own_scope_cache`/).returnsRows({
      uuid: U1,
      name: 'row-b',
    });
    const cacheOptions = { cache: { ttlMs: 10_000, key: 'same-key' } };

    const repoA = OwnScopeCacheA.withPrefix('svc_');
    const repoB = OwnScopeCacheB.withPrefix('svc_');
    expect((await repoA.find({ uuid: U1 }, cacheOptions))?.name).toBe('row-a');
    expect((await repoB.find({ uuid: U1 }, cacheOptions))?.name).toBe('row-b');
    expect((await repoA.find({ uuid: U1 }, cacheOptions))?.name).toBe('row-a');
    expect((await repoB.find({ uuid: U1 }, cacheOptions))?.name).toBe('row-b');
    dbA.assertComplete();
    dbB.assertComplete();

    expect(setKeys).toHaveLength(2);
    expect(setKeys[0]).not.toBe(setKeys[1]);
    expect(setKeys[0]).toContain(
      JSON.stringify(['scope-a', 'svc_own_scope_cache', 'same-key']),
    );
    expect(setKeys[1]).toContain(
      JSON.stringify(['scope-b', 'svc_own_scope_cache', 'same-key']),
    );
    expect(cache.stats()).toMatchObject({ hits: 2, misses: 2 });
  });
});
