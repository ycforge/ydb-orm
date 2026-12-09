import 'reflect-metadata';
import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbBaseEntity,
  YdbCache,
  InMemoryQueryCache,
  configureEntities,
  YdbEncrypted,
} from '../src/index.js';
import type { Uuid, Utf8 } from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  createTransactionContext,
  runWithTransactionContext,
} from '../src/transaction/transaction-context.js';
import { flushCacheEvictsForContext } from '../src/index.js';
import { discardCacheEvictsForContext } from '../src/index.js';

@YdbEntity('cache_widgets')
@YdbCache(60_000)
class CacheWidget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;
}

@YdbEntity('cache_secrets')
class CacheSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  declare secret: string;
}

@YdbEntity('cache_plain_secrets')
class CachePlainSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

/** Counts set() calls: proves a disabled policy never writes to the provider. */
class CountingQueryCache extends InMemoryQueryCache {
  sets = 0;

  override set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags?: string[],
  ): Promise<void> {
    this.sets += 1;
    return super.set(key, value, ttlMs, tags);
  }
}

const memoryProvider = {
  encrypt(plaintext: string): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode(`enc:${plaintext}`));
  },
  decrypt(ciphertext: Uint8Array): Promise<string> {
    const text = new TextDecoder().decode(ciphertext);
    return Promise.resolve(text.replace(/^enc:/, ''));
  },
};

function configure(
  widgetDb: { executor: unknown },
  cache = new InMemoryQueryCache(),
) {
  configureEntities([CacheWidget], {
    executor: widgetDb.executor as never,
    cache: { provider: cache },
  });
  return cache;
}

describe('simple query cache (scripted)', () => {
  it('hit issues zero YDB queries', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const row = { uuid: '11111111-1111-1111-1111-111111111111', name: 'a' };
    db.expect('SELECT').returnsRows(row);
    const first = await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 } });
    expect(first).toHaveLength(1);
    const second = await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 } });
    expect(second).toHaveLength(1);
    expect(second[0].name).toBe('a');
    db.assertComplete();
    expect(cache.stats().hits).toBe(1);
  });

  it('save evicts so the PK case cannot go stale', async () => {
    const db = createScriptedExecutor();
    configure(db);
    const id = '22222222-2222-2222-2222-222222222222';
    db.expect('SELECT').returnsRows({ uuid: id, name: 'old' });
    const before = await CacheWidget.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(before?.name).toBe('old');
    const entity = new CacheWidget();
    (entity as unknown as Record<string, unknown>).uuid = id;
    (entity as unknown as Record<string, unknown>).name = 'new';
    db.expect('UPDATE').returnsRows({ uuid: id });
    await CacheWidget.save(entity);
    db.expect('SELECT').returnsRows({ uuid: id, name: 'new' });
    const after = await CacheWidget.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(after?.name).toBe('new');
    db.assertComplete();
  });

  it('bypasses the cache inside a live transaction', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const row = { uuid: '33333333-3333-3333-3333-333333333333', name: 't' };
    db.expect('SELECT').returnsRows(row);
    db.expect('SELECT').returnsRows(row);
    const ctx = createTransactionContext({
      transactionId: Symbol('tx'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 } });
      await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 } });
    });
    db.assertComplete();
    expect(cache.stats().hits).toBe(0);
  });

  it('non-lazy fields: miss stores ciphertext, hit decrypts without a query', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([CachePlainSecret], {
      executor: db.executor,
      encryptionProvider: memoryProvider,
      cache: { provider: cache },
    });
    const id = '45454545-4545-4545-4545-454545454545';
    const ciphertext = new TextEncoder().encode('enc:plain-miss');
    db.expect('SELECT').returnsRows({ uuid: id, secret: ciphertext });
    const first = await CachePlainSecret.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(first?.secret).toBe('plain-miss');
    const entries = (
      cache as unknown as { entries: Map<string, { value: unknown }> }
    ).entries;
    let cachedRaw: Record<string, unknown> | undefined;
    for (const { value } of entries.values()) {
      cachedRaw = (value as Record<string, unknown>[])[0];
    }
    expect(cachedRaw?.secret).toBeInstanceOf(Uint8Array);
    expect(Object.values(cachedRaw ?? {})).not.toContain('plain-miss');

    // Hit: the decrypt provider receives the cached bytes; zero SQL steps left.
    const second = await CachePlainSecret.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(second?.secret).toBe('plain-miss');
    db.assertComplete();
    expect(cache.stats().hits).toBe(1);
  });

  it('caches ciphertext, never plaintext', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([CacheSecret], {
      executor: db.executor,
      encryptionProvider: memoryProvider,
      cache: { provider: cache },
    });
    const id = '44444444-4444-4444-4444-444444444444';
    const ciphertext = new TextEncoder().encode('enc:s3cr3t');
    db.expect('SELECT').returnsRows({ uuid: id, secret: ciphertext });
    const first = await CacheSecret.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(first).toBeDefined();
    // The cached raw row must hold the ciphertext bytes, not the plaintext.
    const keys = (
      cache as unknown as { entries: Map<string, { value: unknown }> }
    ).entries;
    let foundCiphertext = false;
    for (const { value } of keys.values()) {
      const rows = value as Record<string, unknown>[];
      for (const row of rows) {
        if (row.secret instanceof Uint8Array) {
          foundCiphertext = true;
          expect(new TextDecoder().decode(row.secret)).toBe('enc:s3cr3t');
        } else if (typeof row.secret === 'string') {
          throw new Error(`plaintext leaked into cache: ${String(row.secret)}`);
        }
      }
    }
    expect(foundCiphertext).toBe(true);
    const second = await CacheSecret.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(second).toBeDefined();
    await second!.decryptField('secret');
    expect((second as unknown as Record<string, unknown>).secret).toBe(
      's3cr3t',
    );
    db.assertComplete();
  });

  it('full-PK evict clears only the PK key, sibling rows stay cached', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const idB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    db.expect('SELECT').returnsRows({ uuid: idA, name: 'a' });
    db.expect('SELECT').returnsRows({ uuid: idB, name: 'b' });
    await CacheWidget.find({ uuid: idA }, { cache: { ttlMs: 60_000 } });
    await CacheWidget.find({ uuid: idB }, { cache: { ttlMs: 60_000 } });
    // Full-PK updateBy evicts ONLY the idA PK tag (point-evict, no over-evict).
    db.expect('UPDATE').returnsRows({ uuid: idA });
    await CacheWidget.updateBy({ uuid: idA }, { name: 'a2' });
    // idA misses (fresh SELECT), idB still hits (zero new queries).
    db.expect('SELECT').returnsRows({ uuid: idA, name: 'a2' });
    const reloadedA = await CacheWidget.find(
      { uuid: idA },
      { cache: { ttlMs: 60_000 } },
    );
    expect(reloadedA?.name).toBe('a2');
    const reloadedB = await CacheWidget.find(
      { uuid: idB },
      { cache: { ttlMs: 60_000 } },
    );
    expect(reloadedB?.name).toBe('b');
    db.assertComplete();
    expect(cache.stats().hits).toBe(1);
  });

  it('bypasses the cache on an explicit trx outside ALS', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const row = { uuid: '55555555-5555-5555-5555-555555555555', name: 'x' };
    const trx = db.executor as never;
    db.expect('SELECT').returnsRows(row);
    db.expect('SELECT').returnsRows(row);
    await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 }, trx });
    await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 }, trx });
    db.assertComplete();
    expect(cache.stats().hits).toBe(0);
  });

  it('defers write evict to commit: post-commit reads are fresh', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const id = '66666666-6666-6666-6666-666666666666';
    db.expect('SELECT').returnsRows({ uuid: id, name: 'before' });
    await CacheWidget.find({ uuid: id }, { cache: { ttlMs: 60_000 } });
    const ctx = createTransactionContext({
      transactionId: Symbol('tx-commit'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      // Reads inside the transaction bypass the cache (read-your-writes).
      db.expect('SELECT').returnsRows({ uuid: id, name: 'before' });
      const inside = await CacheWidget.find(
        { uuid: id },
        { cache: { ttlMs: 60_000 } },
      );
      expect(inside?.name).toBe('before');
      // The write queues its evict instead of running it: nothing is
      // evicted before the commit.
      const evictsBefore = cache.stats().evicts;
      db.expect('UPDATE').returnsRows({ uuid: id });
      await CacheWidget.updateBy({ uuid: id }, { name: 'after' });
      expect(cache.stats().evicts).toBe(evictsBefore);
    });
    // Simulate a successful commit: queued evicts run now.
    await flushCacheEvictsForContext(ctx);
    db.expect('SELECT').returnsRows({ uuid: id, name: 'after' });
    const after = await CacheWidget.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(after?.name).toBe('after');
    db.assertComplete();
  });

  it('a cache hit is never slower than a miss (hit overhead)', async () => {
    const db = createScriptedExecutor();
    configure(db);
    const row = { uuid: '77777777-7777-7777-7777-777777777777', name: 't' };
    db.expect('SELECT').returnsRows(row);
    const missStart = performance.now();
    await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 } });
    const missMs = performance.now() - missStart;
    const hitStart = performance.now();
    await CacheWidget.findAll({}, { cache: { ttlMs: 60_000 } });
    const hitMs = performance.now() - hitStart;
    expect(hitMs).toBeLessThanOrEqual(Math.max(missMs, 1));
    db.assertComplete();
  });

  it('mutating a hit row (nested) does not corrupt the cache', async () => {
    const db = createScriptedExecutor();
    configure(db);
    const id = '88888888-8888-8888-8888-888888888888';
    db.expect('SELECT').returnsRows({ uuid: id, name: 'n' });
    const first = await CacheWidget.findAll(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    // Mutate the hydrated instance, including a nested object/array.
    (first[0] as unknown as Record<string, unknown>).name = 'MUTATED';
    (first[0] as unknown as Record<string, unknown>).nested = { a: [1, 2] };
    const second = await CacheWidget.findAll(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect((second[0] as unknown as Record<string, unknown>).name).toBe('n');
    expect(
      (second[0] as unknown as Record<string, unknown>).nested,
    ).toBeUndefined();
    db.assertComplete();
  });

  it('rollback discards queued evicts: the cache stays warm', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const id = '99999999-9999-9999-9999-999999999999';
    db.expect('SELECT').returnsRows({ uuid: id, name: 'v1' });
    await CacheWidget.find({ uuid: id }, { cache: { ttlMs: 60_000 } });
    const ctx = createTransactionContext({
      transactionId: Symbol('tx-rollback'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      db.expect('UPDATE').returnsRows({ uuid: id });
      await CacheWidget.updateBy({ uuid: id }, { name: 'v2' });
    });
    discardCacheEvictsForContext(ctx);
    // No fresh SELECT needed: the pre-tx entry survived the rollback.
    const after = await CacheWidget.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(after?.name).toBe('v1');
    expect(cache.stats().hits).toBe(1);
    db.assertComplete();
  });

  it('query builder getCount() caches and returns a number on hit', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    db.expect('SELECT COUNT').returnsRows({ cnt: 2 });
    const first = await CacheWidget.query()
      .where({ name: 'a' })
      .cache(60_000)
      .getCount();
    expect(first).toBe(2);
    const second = await CacheWidget.query()
      .where({ name: 'a' })
      .cache(60_000)
      .getCount();
    expect(second).toBe(2);
    expect(typeof second).toBe('number');
    db.assertComplete();
    expect(cache.stats().hits).toBe(1);
  });

  it('query and query-count use different keys for the same SQL', async () => {
    const { buildQueryCacheKey } = await import('../src/index.js');
    const base = {
      table: 'cache_widgets',
      sql: 'SELECT COUNT(*) AS cnt FROM `cache_widgets`',
      params: {},
    };
    const selectKey = buildQueryCacheKey({ ...base, op: 'query' });
    const countKey = buildQueryCacheKey({ ...base, op: 'query-count' });
    expect(selectKey).not.toBe(countKey);
  });

  it('repeated writes in one tx flush once on commit', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const id = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';
    db.expect('SELECT').returnsRows({ uuid: id, name: 'orig' });
    await CacheWidget.find({ uuid: id }, { cache: { ttlMs: 60_000 } });
    const ctx = createTransactionContext({
      transactionId: Symbol('tx-multi'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      db.expect('UPDATE').returnsRows({ uuid: id });
      await CacheWidget.updateBy({ uuid: id }, { name: 'w1' });
      db.expect('UPDATE').returnsRows({ uuid: id });
      await CacheWidget.updateBy({ uuid: id }, { name: 'w2' });
    });
    const evictsBefore = cache.stats().evicts;
    await flushCacheEvictsForContext(ctx);
    // Both writes target the same PK, so the queued evicts share one PK tag:
    // +1 eviction total (the queue is NOT deduped — two different PKs would
    // yield +2, see the test below).
    expect(cache.stats().evicts).toBe(evictsBefore + 1);
    db.expect('SELECT').returnsRows({ uuid: id, name: 'w2' });
    const after = await CacheWidget.find(
      { uuid: id },
      { cache: { ttlMs: 60_000 } },
    );
    expect(after?.name).toBe('w2');
    db.assertComplete();
  });

  it('two different PKs in one tx flush two evictions (no dedup)', async () => {
    const db = createScriptedExecutor();
    const cache = configure(db);
    const idA = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb';
    const idB = 'cccccccc-0000-4000-8000-cccccccccccc';
    db.expect('SELECT').returnsRows({ uuid: idA, name: 'a' });
    await CacheWidget.find({ uuid: idA }, { cache: { ttlMs: 60_000 } });
    db.expect('SELECT').returnsRows({ uuid: idB, name: 'b' });
    await CacheWidget.find({ uuid: idB }, { cache: { ttlMs: 60_000 } });
    const ctx = createTransactionContext({
      transactionId: Symbol('tx-two-pk'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(ctx, async () => {
      db.expect('UPDATE').returnsRows({ uuid: idA });
      await CacheWidget.updateBy({ uuid: idA }, { name: 'a2' });
      db.expect('UPDATE').returnsRows({ uuid: idB });
      await CacheWidget.updateBy({ uuid: idB }, { name: 'b2' });
    });
    const evictsBefore = cache.stats().evicts;
    await flushCacheEvictsForContext(ctx);
    // One eviction per PK tag — the queue does not dedupe.
    expect(cache.stats().evicts).toBe(evictsBefore + 2);
    db.assertComplete();
  });

  it("only:['query-count'] covers builder getCount but not findAll", async () => {
    @YdbEntity('cache_counters')
    @YdbCache({ ttlMs: 60_000, only: ['query-count'] })
    class CacheCounter extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare uuid: Uuid;

      @YdbColumn('Utf8')
      declare name: Utf8;
    }
    const db = createScriptedExecutor();
    configureEntities([CacheCounter], {
      executor: db.executor as never,
      cache: { provider: new InMemoryQueryCache() },
    });
    db.expect('SELECT COUNT').returnsRows({ cnt: 3 });
    expect(await CacheCounter.query().cache(60_000).getCount()).toBe(3);
    // Decorator-only call: covered by only:['query-count'].
    expect(await CacheCounter.query().getCount()).toBe(3);
    // findAll is outside only:['query-count'] — bypasses the cache.
    db.expect('SELECT').returnsRows({
      uuid: 'dddddddd-0000-4000-8000-dddddddddddd',
      name: 'x',
    });
    db.expect('SELECT').returnsRows({
      uuid: 'dddddddd-0000-4000-8000-dddddddddddd',
      name: 'x',
    });
    await CacheCounter.findAll({});
    await CacheCounter.findAll({});
    db.assertComplete();
  });

  it('@YdbCache({ disabled: true }) opts the entity out of the default', async () => {
    @YdbEntity('cache_off_widgets')
    @YdbCache({ disabled: true })
    class CacheOffWidget extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare uuid: Uuid;

      @YdbColumn('Utf8')
      declare name: Utf8;
    }
    const db = createScriptedExecutor();
    const cache = new CountingQueryCache();
    configureEntities([CacheOffWidget], {
      executor: db.executor as never,
      cache: { provider: cache },
    });
    const id = 'eeeeeeee-0000-4000-8000-eeeeeeeeeeee';
    db.expect('SELECT').returnsRows({ uuid: id, name: 'x' });
    db.expect('SELECT').returnsRows({ uuid: id, name: 'x' });
    // No decorator default → both reads hit YDB despite the provider.
    await CacheOffWidget.find({ uuid: id }, {});
    await CacheOffWidget.find({ uuid: id }, {});
    expect(cache.stats().hits).toBe(0);
    // The disabled default never writes to the provider either.
    expect(cache.sets).toBe(0);
    // An explicit per-call opt-in still caches a single read.
    db.expect('SELECT').returnsRows({ uuid: id, name: 'x' });
    await CacheOffWidget.find({ uuid: id }, { cache: { ttlMs: 60_000 } });
    await CacheOffWidget.find({ uuid: id }, { cache: { ttlMs: 60_000 } });
    expect(cache.stats().hits).toBe(1);
    expect(cache.sets).toBe(1);
    db.assertComplete();
  });
});
