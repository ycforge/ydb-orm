import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbBaseEntity,
  YdbCache,
  YdbEncrypted,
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
  for (const entity of [CachedSecret, CachedLazySecret]) {
    const scope = getEntityOrmScope(entity);
    if (scope) releaseEntitiesFromScope(scope, [entity]);
    entity.setExecutor(undefined);
    entity.setEncryptionProvider(undefined);
    entity.setBlindIndexProvider(undefined);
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
