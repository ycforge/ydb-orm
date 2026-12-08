import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbBaseEntity,
  YdbCache,
  YdbEncrypted,
  YdbSecurityAAD,
  InMemoryQueryCache,
  configureEntities,
  getEntityOrmScope,
  releaseEntitiesFromScope,
} from '../src/index.js';
import type { Uuid, Utf8 } from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

/**
 * WS0 regression gate (spec §14.2, contract §O "Cache regression gate").
 *
 * Read-through cache entries MUST always hold raw DB-fidelity rows: ciphertext
 * bytes plus the raw columns required to rebuild the binding. A miss must not
 * store the hydrated/decrypted object; a hit must hand `Uint8Array` to the
 * decrypt provider.
 */

@YdbEntity('qc_secrets')
@YdbCache(60_000)
class CachedSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbColumn('Utf8')
  declare name: Utf8;
}

@YdbEntity('qc_lazy_secrets')
@YdbCache(60_000)
class CachedLazySecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  declare secret: string;
}

@YdbEntity('qc_override_secrets')
@YdbCache(60_000)
class CachedOverrideSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbSecurityAAD()
  @YdbColumn('Utf8')
  declare tenant: Utf8;

  @YdbEncrypted({ aadOverride: 'pin', blindIndex: false })
  declare secret: string;
}

/** Instrumented legacy provider: records the exact argument type. */
class RecordingEncryptionProvider {
  readonly decryptArguments: unknown[] = [];

  encrypt(plaintext: string): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode(`enc:${plaintext}`));
  }

  decrypt(ciphertext: Uint8Array): Promise<string> {
    this.decryptArguments.push(ciphertext);
    if (!(ciphertext instanceof Uint8Array)) {
      throw new Error(
        `decrypt() received ${typeof ciphertext} instead of Uint8Array`,
      );
    }
    return Promise.resolve(
      new TextDecoder().decode(ciphertext).replace(/^enc:/, ''),
    );
  }
}

interface CacheEntry {
  value: unknown;
}

function cacheEntries(cache: InMemoryQueryCache): Map<string, CacheEntry> {
  return (
    cache as unknown as {
      entries: Map<string, CacheEntry>;
    }
  ).entries;
}

function rowsOf(entry: CacheEntry): Record<string, unknown>[] {
  return entry.value as Record<string, unknown>[];
}

function entryForRow(
  cache: InMemoryQueryCache,
  uuid: string,
): CacheEntry | undefined {
  for (const entry of cacheEntries(cache).values()) {
    if (rowsOf(entry).some((row) => row.uuid === uuid)) return entry;
  }
  return undefined;
}

const ID = '11111111-1111-4111-8111-111111111111';
const SECRET = 's3cr3t';
const CIPHERTEXT = new TextEncoder().encode(`enc:${SECRET}`);

function configure(executor: unknown, cache: InMemoryQueryCache): void {
  configureEntities([CachedSecret, CachedLazySecret], {
    executor: executor as never,
    encryptionProvider: new RecordingEncryptionProvider(),
    cache: { provider: cache },
  });
}

afterEach(() => {
  for (const entity of [CachedSecret, CachedLazySecret, CachedOverrideSecret]) {
    const scope = getEntityOrmScope(entity);
    if (scope) releaseEntitiesFromScope(scope, [entity]);
    entity.setExecutor(undefined);
    entity.setEncryptionProvider(undefined);
    entity.setBlindIndexProvider(undefined);
    entity.setCacheProvider(undefined);
  }
});

describe('query cache keeps raw ciphertext rows (WS0)', () => {
  it('non-lazy miss caches ciphertext and the hit decrypts Uint8Array with zero queries', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({
      uuid: ID,
      secret: CIPHERTEXT,
      name: 'n',
    });
    const miss = await CachedSecret.find(
      { uuid: ID },
      { cache: { ttlMs: 60_000 } },
    );
    expect(miss?.secret).toBe(SECRET);

    const entry = entryForRow(cache, ID);
    expect(entry).toBeDefined();
    const cachedRow = rowsOf(entry!)[0];
    expect(cachedRow.secret).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(cachedRow.secret as Uint8Array)).toBe(
      'enc:s3cr3t',
    );

    // The hit must not issue SQL: the scripted executor has no pending steps.
    const hit = await CachedSecret.find(
      { uuid: ID },
      { cache: { ttlMs: 60_000 } },
    );
    expect(hit?.secret).toBe(SECRET);
    expect(hit?.name).toBe('n');
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('non-lazy findAll caches ciphertext and returns identical rows on the hit', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    const row = { uuid: ID, secret: CIPHERTEXT, name: 'n' };
    db.expect('SELECT').returnsRows(row);
    const miss = await CachedSecret.findAll({}, { cache: { ttlMs: 60_000 } });
    expect(miss).toHaveLength(1);
    expect(miss[0].secret).toBe(SECRET);

    const cachedRow = rowsOf(entryForRow(cache, ID)!)[0];
    expect(cachedRow.secret).toBeInstanceOf(Uint8Array);
    expect(Object.values(cachedRow)).not.toContain(SECRET);

    const hit = await CachedSecret.findAll({}, { cache: { ttlMs: 60_000 } });
    expect(hit).toHaveLength(1);
    expect(hit[0].secret).toBe(SECRET);
    expect(hit[0].name).toBe('n');
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('query-builder path caches ciphertext and decrypts the hit copy', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({
      uuid: ID,
      secret: CIPHERTEXT,
      name: 'n',
    });
    const miss = await CachedSecret.query()
      .where({ uuid: ID })
      .cache(60_000)
      .execute();
    expect(miss[0].secret).toBe(SECRET);

    const cachedRow = rowsOf(entryForRow(cache, ID)!)[0];
    expect(cachedRow.secret).toBeInstanceOf(Uint8Array);

    const hit = await CachedSecret.query()
      .where({ uuid: ID })
      .cache(60_000)
      .execute();
    expect(hit[0].secret).toBe(SECRET);
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('lazy miss keeps ciphertext in the cache and the hit decrypts it', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({ uuid: ID, secret: CIPHERTEXT });
    const miss = await CachedLazySecret.find(
      { uuid: ID },
      { cache: { ttlMs: 60_000 } },
    );
    expect(miss).toBeDefined();
    expect(miss!.secret).toBeInstanceOf(Uint8Array);

    const cachedRow = rowsOf(entryForRow(cache, ID)!)[0];
    expect(cachedRow.secret).toBeInstanceOf(Uint8Array);

    const hit = await CachedLazySecret.find(
      { uuid: ID },
      { cache: { ttlMs: 60_000 } },
    );
    await hit!.decryptField('secret');
    expect((hit as unknown as Record<string, unknown>).secret).toBe(SECRET);
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('a cache hit whose ciphertext is plaintext fails with ENCRYPTION_CACHE_INVALID', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({
      uuid: ID,
      secret: CIPHERTEXT,
      name: 'n',
    });
    await CachedSecret.find({ uuid: ID }, { cache: { ttlMs: 60_000 } });

    entryForRow(cache, ID)!.value = [
      { uuid: ID, secret: 'plaintext-leak', name: 'n' },
    ];

    await expect(
      CachedSecret.find({ uuid: ID }, { cache: { ttlMs: 60_000 } }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_CACHE_INVALID' });
    db.assertComplete();
  });

  it('a cache hit missing a binding column fails with ENCRYPTION_CACHE_INVALID', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({
      uuid: ID,
      secret: CIPHERTEXT,
      name: 'n',
    });
    await CachedSecret.find({ uuid: ID }, { cache: { ttlMs: 60_000 } });

    // No `uuid` (PK / AAD binding component): the row cannot be authenticated.
    entryForRow(cache, ID)!.value = [{ secret: CIPHERTEXT, name: 'n' }];

    await expect(
      CachedSecret.find({ uuid: ID }, { cache: { ttlMs: 60_000 } }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_CACHE_INVALID' });
    db.assertComplete();
  });
});

describe('query cache binding-column applicability', () => {
  it('count hits on an encrypted entity do not require entity binding columns', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect(/SELECT COUNT\(\*\) AS cnt/).returnsRows({ cnt: 3 });
    await expect(
      CachedSecret.count({}, { cache: { ttlMs: 60_000 } }),
    ).resolves.toBe(3);
    // Hit: a {cnt}-only row must bypass entity-row binding validation.
    await expect(
      CachedSecret.count({}, { cache: { ttlMs: 60_000 } }),
    ).resolves.toBe(3);
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('projections without encrypted columns do not require binding columns', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({ uuid: ID, name: 'n' });
    const miss = await CachedSecret.findAll(
      {},
      { select: ['uuid', 'name'], cache: { ttlMs: 60_000 } },
    );
    expect(miss[0].name).toBe('n');
    expect(miss[0].secret).toBeUndefined();

    const hit = await CachedSecret.findAll(
      {},
      { select: ['uuid', 'name'], cache: { ttlMs: 60_000 } },
    );
    expect(hit[0].name).toBe('n');
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('projected aadOverride field omits AAD columns and still hits the cache', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    // This fixture intentionally uses a non-PK AAD column to prove that
    // `aadOverride` projections do not require it. Validation normally rejects
    // such metadata, so bind the runtime directly instead of configureEntities.
    CachedOverrideSecret.setExecutor(db.executor);
    CachedOverrideSecret.setEncryptionProvider(
      new RecordingEncryptionProvider(),
    );
    CachedOverrideSecret.setCacheProvider(cache);

    // The projection intentionally omits `tenant` (the AAD column) because the
    // field carries an explicit aadOverride; PK identity is still present.
    db.expect('SELECT').returnsRows({ uuid: ID, secret: CIPHERTEXT });
    const miss = await CachedOverrideSecret.find(
      { uuid: ID },
      { select: ['uuid', 'secret'], cache: { ttlMs: 60_000 } },
    );
    expect(miss?.secret).toBe(SECRET);

    const hit = await CachedOverrideSecret.find(
      { uuid: ID },
      { select: ['uuid', 'secret'], cache: { ttlMs: 60_000 } },
    );
    expect(hit?.secret).toBe(SECRET);
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('a corrupt lazy cache hit fails ENCRYPTION_CACHE_INVALID at the boundary', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configure(db.executor, cache);

    db.expect('SELECT').returnsRows({ uuid: ID, secret: CIPHERTEXT });
    await CachedLazySecret.find({ uuid: ID }, { cache: { ttlMs: 60_000 } });

    entryForRow(cache, ID)!.value = [{ uuid: ID, secret: 'plaintext-leak' }];

    await expect(
      CachedLazySecret.find({ uuid: ID }, { cache: { ttlMs: 60_000 } }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_CACHE_INVALID' });
    db.assertComplete();
  });
});
