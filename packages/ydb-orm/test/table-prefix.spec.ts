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
  YdbEntity,
  YdbPrimaryColumn,
  configureEntities,
  createOrmScope,
  getEntityOrmScope,
  releaseOrmScope,
  type YdbQueryCacheProvider,
} from '../src/index.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { getEntityRuntime } from '../src/entity/entity-runtime.js';

@YdbEntity('tp_users')
class TpUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
  @YdbColumn('Uuid')
  country_uuid?: string;
  @ManyToOne(() => TpCountry, (user) => user.country_uuid)
  country?: any;
}

@YdbEntity('tp_countries', { ignoreGlobalPrefix: true })
class TpCountry extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  title!: string;
}

@YdbEntity('tp_photos')
@EagerLoad(['tags'])
class TpPhoto extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  title!: string;
  @ManyToMany(() => TpTag, (tag) => tag.photos)
  @JoinTable('tp_photo_tag')
  tags?: any[];
}

@YdbEntity('tp_tags')
@EagerLoad(['photos'])
class TpTag extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
  @ManyToMany(() => TpPhoto, (photo) => photo.tags)
  photos?: any[];
}

@YdbEntity('tp_ignored_photos', { ignoreGlobalPrefix: true })
@EagerLoad(['tags'])
class TpIgnoredPhoto extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @ManyToMany(() => TpIgnoredTag, (tag) => tag.photos)
  @JoinTable('tp_ignored_photo_tag')
  tags?: any[];
}

@YdbEntity('tp_ignored_tags', { ignoreGlobalPrefix: true })
@EagerLoad(['photos'])
class TpIgnoredTag extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @ManyToMany(() => TpIgnoredPhoto, (photo) => photo.tags)
  photos?: any[];
}

@YdbEntity('tp_shared_cache')
class TpSharedCacheA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('tp_shared_cache')
class TpSharedCacheB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('tp_parent')
class TpParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('tp_child')
class TpChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Uuid')
  parent_uuid!: string;
}

@YdbEntity('tp_bound_owner')
class TpBoundOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Uuid')
  target_uuid!: string;
  @ManyToOne(() => TpUnboundTarget, (owner) => owner.target_uuid)
  target?: any;
}

@YdbEntity('tp_unbound_target')
class TpUnboundTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
}

const ALL_CLASSES = [
  TpUser,
  TpCountry,
  TpPhoto,
  TpTag,
  TpIgnoredPhoto,
  TpIgnoredTag,
  TpSharedCacheA,
  TpSharedCacheB,
  TpParent,
  TpChild,
  TpBoundOwner,
  TpUnboundTarget,
];

function cleanupScopes(): void {
  for (const cls of ALL_CLASSES) {
    const scope = getEntityOrmScope(cls);
    if (scope) releaseOrmScope(scope);
  }
}

afterEach(() => cleanupScopes());

describe('standalone prefixed runtime (#315)', () => {
  it('routes CRUD, count, query builder, writes and ignored tables to physical names', async () => {
    const mock = createMockExecutor([], { sequential: true });
    const scope = createOrmScope('billing', { prefix: 'billing_' });
    configureEntities([TpUser, TpCountry], {
      executor: mock.executor,
      scope,
    });

    const U1 = '00000000-0000-4000-8000-000000000101';
    await TpUser.findAll({ name: 'a' });
    await TpUser.find({ uuid: U1 });
    await TpUser.count({ name: 'a' });
    await TpUser.query().where({ name: 'a' }).getMany();
    await TpUser.query().getCount();
    await TpCountry.findAll();

    const sqls = mock.queries.map((q) => q.sql);
    const userQueries = sqls.filter((s) => s.includes('tp_users'));
    expect(userQueries.length).toBeGreaterThan(0);
    for (const sql of userQueries) {
      expect(sql).toContain('`billing_tp_users`');
      expect(sql).not.toMatch(/FROM `tp_users`/);
    }
    const countryQueries = sqls.filter((s) => s.includes('tp_countries'));
    expect(countryQueries.length).toBe(1);
    expect(countryQueries[0]).toContain('`tp_countries`');
    expect(countryQueries[0]).not.toContain('billing_tp_countries');
  });

  it('prefixes insert/upsert/updateBy/deleteBy/delete RETURNING and insertMany', async () => {
    const mock = createMockExecutor([], { sequential: true });
    const scope = createOrmScope('writes', { prefix: 'w_' });
    configureEntities([TpUser], { executor: mock.executor, scope });

    const U1 = '00000000-0000-4000-8000-000000000102';
    const U2 = '00000000-0000-4000-8000-000000000103';
    await TpUser.insertMany([
      Object.assign(new TpUser(), { uuid: U1, name: 'one' }),
      Object.assign(new TpUser(), { uuid: U2, name: 'two' }),
    ]);
    await TpUser.updateBy({ uuid: U1 }, { name: 'changed' });
    await TpUser.deleteBy({ uuid: U1 });
    await TpUser.delete({ uuid: U2 });

    // Force the save pipeline for INSERT/UPDATE SQL as well.
    const saveMock = createMockExecutor(
      [[[{ uuid: '00000000-0000-4000-8000-000000000104', name: 'four' }]]],
      { sequential: true },
    );
    const saveScope = createOrmScope('writes-save', { prefix: 'w_' });
    releaseOrmScope(scope);
    configureEntities([TpUser], {
      executor: saveMock.executor,
      scope: saveScope,
    });
    const inserted = Object.assign(new TpUser(), { name: 'three' });
    await TpUser.save(inserted);
    const updated = Object.assign(new TpUser(), {
      uuid: '00000000-0000-4000-8000-000000000104',
      name: 'four',
    });
    await TpUser.save(updated);
    const sqls = [...mock.queries, ...saveMock.queries].map((q) => q.sql);
    expect(sqls.some((s) => s.startsWith('UPSERT INTO `w_tp_users`'))).toBe(
      true,
    );
    expect(sqls.some((s) => s.startsWith('UPDATE `w_tp_users`'))).toBe(true);
    expect(sqls.some((s) => s.startsWith('DELETE FROM `w_tp_users`'))).toBe(
      true,
    );
    for (const sql of sqls) {
      expect(sql).not.toMatch(/`tp_users`/);
    }
  });

  it('uses prefixed join tables in both directions and keeps logical column names', async () => {
    const P1 = '00000000-0000-4000-8000-000000000001';
    const T1 = '00000000-0000-4000-8000-000000000002';
    const rows = [
      [[{ uuid: P1, title: 'photo' }]],
      [[{ tp_photos_uuid: P1, tp_tags_uuid: T1 }]],
      [[{ uuid: T1, name: 'tag' }]],
      [[{ uuid: T1, name: 'tag' }]],
      [[{ tp_photos_uuid: P1, tp_tags_uuid: T1 }]],
      [[{ uuid: P1, title: 'photo' }]],
    ];
    const mock = createMockExecutor(rows, { sequential: true });
    const scope = createOrmScope('m2m', { prefix: 'm_' });
    configureEntities([TpPhoto, TpTag], {
      executor: mock.executor,
      scope,
    });

    await TpPhoto.findAll();
    await TpTag.findAll();

    const sqls = mock.queries.map((q) => q.sql);
    const joinQueries = sqls.filter((s) => s.includes('m_tp_photo_tag'));
    expect(joinQueries.length).toBe(2);
    for (const sql of joinQueries) {
      expect(sql).toContain('`tp_photos_uuid`');
      expect(sql).toContain('`tp_tags_uuid`');
    }
    expect(joinQueries[0]).toContain('FROM `m_tp_photo_tag`');
    expect(joinQueries[1]).toContain('FROM `m_tp_photo_tag`');
    expect(joinQueries.every((s) => !s.includes('`tp_photo_tag`'))).toBe(true);
  });

  it('prefixes join tables even when both sides ignore the prefix', async () => {
    const P1 = '00000000-0000-4000-8000-000000000011';
    const T1 = '00000000-0000-4000-8000-000000000012';
    const rows = [
      [[{ uuid: P1 }]],
      [[{ tp_ignored_photos_uuid: P1, tp_ignored_tags_uuid: T1 }]],
      [[{ uuid: T1 }]],
      [[{ uuid: T1 }]],
      [[{ tp_ignored_photos_uuid: P1, tp_ignored_tags_uuid: T1 }]],
      [[{ uuid: P1 }]],
    ];
    const mock = createMockExecutor(rows, { sequential: true });
    const scope = createOrmScope('m2m-ignored', { prefix: 'i_' });
    configureEntities([TpIgnoredPhoto, TpIgnoredTag], {
      executor: mock.executor,
      scope,
    });
    await TpIgnoredPhoto.findAll();
    await TpIgnoredTag.findAll();
    const sqls = mock.queries.map((q) => q.sql);
    expect(sqls.some((s) => s.includes('`i_tp_ignored_photo_tag`'))).toBe(true);
    expect(sqls.some((s) => s.includes('`tp_ignored_photos`'))).toBe(true);
    expect(sqls.some((s) => s.includes('`tp_ignored_tags`'))).toBe(true);
    expect(sqls.some((s) => s.includes('i_tp_ignored_photos'))).toBe(false);
    expect(sqls.some((s) => s.includes('i_tp_ignored_tags'))).toBe(false);
  });

  it('uses the target entity ignore flag and source prefix in relation predicates', async () => {
    const mock = createMockExecutor([], { sequential: true });
    const scope = createOrmScope('rel', { prefix: 'r_' });
    configureEntities([TpUser, TpCountry], {
      executor: mock.executor,
      scope,
    });
    await TpUser.findAll({
      country: { uuid: '00000000-0000-4000-8000-000000000099' },
    });
    const sql = mock.queries[0].sql;
    expect(sql).toContain('`r_tp_users`');
    expect(sql).toContain('`tp_countries`');
    expect(sql).not.toContain('r_tp_countries');
    expect(sql).toContain('IN (SELECT');
  });

  it('distinguishes cache keys and tags between prefixed configurations and unprefixed', async () => {
    const cache = new InMemoryQueryCache();
    const setCalls: Array<{ key: string; tags?: string[] }> = [];
    const provider: YdbQueryCacheProvider = {
      get: (key) => cache.get(key),
      set: (key, value, ttl, tags) => {
        setCalls.push({ key, tags });
        return cache.set(key, value, ttl, tags);
      },
      delByKeys: (keys) => cache.delByKeys(keys),
      delByTags: (tags) => cache.delByTags(tags),
      clear: () => cache.clear(),
    };

    const U1 = '00000000-0000-4000-8000-000000000021';
    const mockA = createMockExecutor([[[{ uuid: U1, name: 'one' }]]]);
    const scopeA = createOrmScope('a', { prefix: 'ca_' });
    configureEntities([TpSharedCacheA], {
      executor: mockA.executor,
      scope: scopeA,
      cacheProvider: provider,
    });
    await TpSharedCacheA.findAll({}, { cache: { ttlMs: 10_000 } });

    const mockB = createMockExecutor([[[{ uuid: U1, name: 'one' }]]]);
    const scopeB = createOrmScope('b', { prefix: 'cb_' });
    configureEntities([TpSharedCacheB], {
      executor: mockB.executor,
      scope: scopeB,
      cacheProvider: provider,
    });
    await TpSharedCacheB.findAll({}, { cache: { ttlMs: 10_000 } });

    expect(setCalls).toHaveLength(2);
    expect(setCalls[0].key).not.toBe(setCalls[1].key);
    expect(setCalls[0].key).toContain('ca_tp_shared_cache');
    expect(setCalls[1].key).toContain('cb_tp_shared_cache');
    expect(setCalls[0].tags?.[0]).not.toBe(setCalls[1].tags?.[0]);
    expect(setCalls[0].tags?.[0]).toContain(JSON.stringify(['a', 'ca_']));
    expect(setCalls[1].tags?.[0]).toContain(JSON.stringify(['b', 'cb_']));
  });

  it('rejects relation access to a target bound to a foreign prefixed scope', async () => {
    const mock = createMockExecutor();
    const scopeA = createOrmScope('a', { prefix: 'a_' });
    configureEntities([TpUser], { executor: mock.executor, scope: scopeA });
    const scopeB = createOrmScope('b', { prefix: 'b_' });
    configureEntities([TpCountry], { executor: mock.executor, scope: scopeB });
    await expect(
      TpUser.findAll({
        country: { uuid: '00000000-0000-4000-8000-000000000099' },
      }),
    ).rejects.toThrow(/belongs to another YDB configuration/);
    expect(mock.queries).toHaveLength(0);
  });

  it('validates physical collisions before claiming entities in standalone', () => {
    @YdbEntity('x_tp_users', { ignoreGlobalPrefix: true })
    class TpIgnoredConflict extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
    }
    const scope = createOrmScope('collision', { prefix: 'x_' });
    expect(() =>
      configureEntities([TpUser, TpIgnoredConflict], {
        executor: createMockExecutor().executor,
        scope,
      }),
    ).toThrow(/Duplicate table name "x_tp_users"/);
    expect(getEntityOrmScope(TpUser)).toBeUndefined();
    expect(getEntityOrmScope(TpIgnoredConflict)).toBeUndefined();
  });

  it('leaves existing ownership/runtime intact when a prefixed configuration fails', () => {
    const scopeA = createOrmScope('a', { prefix: 'x_' });
    const executor = createMockExecutor().executor;
    configureEntities([TpUser], { executor, scope: scopeA });

    // Create a conflicting class lazily inside the test to avoid polluting
    // the shared fixture list.
    @YdbEntity('x_tp_users', { ignoreGlobalPrefix: true })
    class TpConflict extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
    }
    const scopeB = createOrmScope('b', { prefix: 'x_' });
    expect(() =>
      configureEntities([TpConflict, TpUser], {
        executor: createMockExecutor().executor,
        scope: scopeB,
      }),
    ).toThrow(/Duplicate table name "x_tp_users"/);

    expect(getEntityOrmScope(TpUser)).toBe(scopeA);
    expect(getEntityRuntime(TpUser).executor).toBe(executor);
    expect(getEntityRuntime(TpUser).scope).toBe(scopeA);
    expect(getEntityRuntime(TpConflict).scope).toBeUndefined();
    expect(getEntityOrmScope(TpConflict)).toBeUndefined();
  });

  it('resolves relation target through an explicit executor namespace when unbound', async () => {
    const mock = createMockExecutor();
    const scope = createOrmScope('unbound-target', { prefix: 'u_' });
    configureEntities([TpBoundOwner], { executor: mock.executor, scope });
    expect(getEntityOrmScope(TpUnboundTarget)).toBeUndefined();
    await TpBoundOwner.findAll({
      target: { name: 'missing' },
    });
    expect(mock.queries).toHaveLength(1);
    expect(mock.queries[0].sql).toContain('FROM `u_tp_bound_owner`');
    expect(mock.queries[0].sql).toContain('FROM `u_tp_unbound_target`');
    expect(mock.queries[0].sql).not.toContain('`tp_unbound_target`');
  });
});
