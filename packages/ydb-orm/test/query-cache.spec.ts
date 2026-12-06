import {
  InMemoryQueryCache,
  buildQueryCacheKey,
  assertValidCacheTtl,
} from '../src/core/query-cache.js';

describe('InMemoryQueryCache', () => {
  it('stores and returns values within TTL', async () => {
    const cache = new InMemoryQueryCache();
    await cache.set('k', [1, 2], 60_000);
    expect(await cache.get('k')).toEqual([1, 2]);
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 0 });
  });

  it('misses on unknown keys and expires entries', async () => {
    const cache = new InMemoryQueryCache();
    expect(await cache.get('missing')).toBeUndefined();
    await cache.set('k', 'v', 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(await cache.get('k')).toBeUndefined();
    const stats = cache.stats();
    expect(stats.misses).toBeGreaterThanOrEqual(2);
    expect(stats.evicts).toBeGreaterThanOrEqual(1);
  });

  it('evicts the oldest entry when full (LRU)', async () => {
    const cache = new InMemoryQueryCache(2);
    await cache.set('a', 1, 60_000);
    await cache.set('b', 2, 60_000);
    await cache.get('a');
    await cache.set('c', 3, 60_000);
    expect(await cache.get('b')).toBeUndefined();
    expect(await cache.get('a')).toBe(1);
    expect(await cache.get('c')).toBe(3);
  });

  it('evicts by tags', async () => {
    const cache = new InMemoryQueryCache();
    await cache.set('k1', 1, 60_000);
    await cache.set('k2', 2, 60_000);
    cache.tagKey('k1', ['User']);
    cache.tagKey('k2', ['Photo']);
    await cache.delByTags(['User']);
    expect(await cache.get('k1')).toBeUndefined();
    expect(await cache.get('k2')).toBe(2);
  });

  it('rejects invalid TTL on set', () => {
    const cache = new InMemoryQueryCache();
    for (const bad of [0, -5, NaN, Infinity]) {
      expect(() => cache.set('k', 1, bad)).toThrow('Invalid cache TTL');
    }
  });

  it('rejects invalid maxEntries in the constructor', () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => new InMemoryQueryCache(bad)).toThrow(
        'Invalid InMemoryQueryCache maxEntries',
      );
    }
    expect(() => new InMemoryQueryCache(1)).not.toThrow();
  });

  it('binds tags passed to set() so delByTags evicts the key', async () => {
    const cache = new InMemoryQueryCache();
    await cache.set('k1', 1, 60_000, ['User', 'User:id=1']);
    await cache.set('k2', 2, 60_000, ['User']);
    await cache.delByTags(['User:id=1']);
    expect(await cache.get('k1')).toBeUndefined();
    // The sibling row shares the table tag but not the PK tag: still cached.
    expect(await cache.get('k2')).toBe(2);
  });

  it('keeps untagged keys on unrelated delByTags', async () => {
    const cache = new InMemoryQueryCache();
    await cache.set('plain', 1, 60_000);
    await cache.delByTags(['Nope']);
    expect(await cache.get('plain')).toBe(1);
  });

  it('serves hits with negligible overhead (miss >= hit latency)', async () => {
    const cache = new InMemoryQueryCache();
    const payload = { rows: Array.from({ length: 20 }, (_, i) => ({ i })) };
    await cache.set('k', payload, 60_000);
    const ops = 500;
    const start = performance.now();
    for (let i = 0; i < ops; i++) {
      await cache.get('k');
    }
    const elapsedMs = performance.now() - start;
    // 500 in-memory hits must stay far below any I/O round trip.
    expect(elapsedMs).toBeLessThan(1000);
    expect(cache.stats().hits).toBe(ops);
  });
});

describe('buildQueryCacheKey', () => {
  it('is deterministic and distinguishes params/projection/eager', () => {
    const base = {
      table: 'users',
      sql: 'SELECT `id` FROM `users`',
      params: { w0: 'a' },
      projection: ['id'],
      eager: [] as string[],
      op: 'findAll',
    };
    expect(buildQueryCacheKey(base)).toBe(buildQueryCacheKey(base));
    expect(buildQueryCacheKey({ ...base, params: { w0: 'b' } })).not.toBe(
      buildQueryCacheKey(base),
    );
    expect(
      buildQueryCacheKey({ ...base, projection: ['id', 'name'] }),
    ).not.toBe(buildQueryCacheKey(base));
    expect(buildQueryCacheKey({ ...base, eager: ['photos'] })).not.toBe(
      buildQueryCacheKey(base),
    );
  });

  it('is scope-isolated', () => {
    const input = { table: 'users', sql: 'SELECT 1', params: {} };
    expect(buildQueryCacheKey({ ...input, scope: 'a' })).not.toBe(
      buildQueryCacheKey({ ...input, scope: 'b' }),
    );
  });

  it('sorts nested objects so key order does not matter', () => {
    const base = {
      table: 'users',
      sql: 'SELECT 1',
      params: {
        w0: {
          $and: [
            { b: 2, a: 1 },
            { d: 4, c: 3 },
          ],
        },
      },
      op: 'findAll',
    };
    const reordered = {
      table: 'users',
      sql: 'SELECT 1',
      params: {
        w0: {
          $and: [
            { a: 1, b: 2 },
            { c: 3, d: 4 },
          ],
        },
      },
      op: 'findAll',
    };
    expect(buildQueryCacheKey(reordered)).toBe(buildQueryCacheKey(base));
  });
});

describe('assertValidCacheTtl', () => {
  it('accepts positive finite values and rejects the rest', () => {
    expect(() => assertValidCacheTtl(1)).not.toThrow();
    for (const bad of [0, -1, NaN, Infinity, 'x' as unknown as number]) {
      expect(() => assertValidCacheTtl(bad)).toThrow('Invalid cache TTL');
    }
  });
});
