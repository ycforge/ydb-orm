import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import { YdbTekKeyCache, buildTekCacheKey } from '../src/index.js';
import type { YdbTekCacheKey } from '../src/index.js';

const TENANT_PK =
  '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]';

function key(overrides: Partial<YdbTekCacheKey> = {}): YdbTekCacheKey {
  return {
    scopeName: 'scope-a',
    tenantName: 'org',
    tenantPkValue: TENANT_PK,
    tekId: 'tek-01',
    tekVersion: '1',
    dataProviderId: 'acme.data:v1',
    keyFormatId: 'ycforge.raw-aes-256:v1',
    ...overrides,
  };
}

function material(seed: number): Uint8Array {
  return new Uint8Array([seed, seed + 1, seed + 2, seed + 3]);
}

describe('YdbTekKeyCache', () => {
  it('builds the contract cache key', () => {
    expect(buildTekCacheKey(key())).toBe(
      `enc:tek:scope-a:org:${TENANT_PK}:tek-01:1:acme.data:v1:ycforge.raw-aes-256:v1`,
    );
  });

  it('singleflights concurrent misses (one loader call)', async () => {
    const cache = new YdbTekKeyCache();
    const loader = jest.fn(() => Promise.resolve(material(1)));
    const [a, b, c] = await Promise.all([
      cache.getOrLoad(key(), loader),
      cache.getOrLoad(key(), loader),
      cache.getOrLoad(key(), loader),
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(Array.from(a)).toEqual([1, 2, 3, 4]);
    expect(Array.from(b)).toEqual([1, 2, 3, 4]);
    expect(Array.from(c)).toEqual([1, 2, 3, 4]);
    // Every waiter gets an independent copy, not the cache-owned buffer.
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
    expect(cache.size).toBe(1);
  });

  it('does not cache after a loader failure', async () => {
    const cache = new YdbTekKeyCache();
    const loader = jest.fn(() => Promise.reject(new Error('unavailable')));
    await expect(cache.getOrLoad(key(), loader)).rejects.toThrow('unavailable');
    await expect(cache.getOrLoad(key(), loader)).rejects.toThrow('unavailable');
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it('keys by exact TEK version, provider and key format', async () => {
    const cache = new YdbTekKeyCache({ maxEntries: 10 });
    const loader = jest.fn((seed: number) => Promise.resolve(material(seed)));
    await cache.getOrLoad(key(), () => loader(1));
    await cache.getOrLoad(key({ tekVersion: '2' }), () => loader(2));
    await cache.getOrLoad(key({ dataProviderId: 'acme.data:v2' }), () =>
      loader(3),
    );
    await cache.getOrLoad(key({ keyFormatId: 'other:v1' }), () => loader(4));
    expect(loader).toHaveBeenCalledTimes(4);
    expect(cache.size).toBe(4);
  });

  it('evicts the least recently used entry at maxEntries', async () => {
    const cache = new YdbTekKeyCache({ maxEntries: 2 });
    const first = material(1);
    await cache.getOrLoad(key({ tekVersion: '1' }), () =>
      Promise.resolve(first),
    );
    await cache.getOrLoad(key({ tekVersion: '2' }), () =>
      Promise.resolve(material(2)),
    );
    // Touch version 1 so version 2 becomes the LRU candidate.
    expect(Array.from(cache.peek(key({ tekVersion: '1' }))!)).toEqual([
      1, 2, 3, 4,
    ]);
    await cache.getOrLoad(key({ tekVersion: '3' }), () =>
      Promise.resolve(material(3)),
    );
    expect(cache.size).toBe(2);
    expect(Array.from(cache.peek(key({ tekVersion: '1' }))!)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(cache.peek(key({ tekVersion: '2' }))).toBeUndefined();
    expect(Array.from(first)).toEqual([1, 2, 3, 4]);
  });

  it('expires entries at the absolute TTL', async () => {
    let now = 0;
    const cache = new YdbTekKeyCache({ ttlMs: 100, now: () => now });
    const loader = jest.fn(() => Promise.resolve(material(1)));
    await cache.getOrLoad(key(), loader);
    expect(cache.peek(key())).toBeInstanceOf(Uint8Array);
    now = 99;
    await cache.getOrLoad(key(), loader);
    expect(loader).toHaveBeenCalledTimes(1);
    now = 100;
    expect(cache.peek(key())).toBeUndefined();
    await cache.getOrLoad(key(), loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('passes through when disabled', async () => {
    const cache = new YdbTekKeyCache({ enabled: false });
    const loader = jest.fn(() => Promise.resolve(material(1)));
    await cache.getOrLoad(key(), loader);
    await cache.getOrLoad(key(), loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
    expect(cache.peek(key())).toBeUndefined();
  });

  it('purges by tenant, exact TEK and version', async () => {
    const cache = new YdbTekKeyCache({ maxEntries: 10 });
    const v1 = material(1);
    const v2 = material(2);
    const other = material(3);
    await cache.getOrLoad(key({ tekVersion: '1' }), () => Promise.resolve(v1));
    await cache.getOrLoad(key({ tekVersion: '2' }), () => Promise.resolve(v2));
    await cache.getOrLoad(
      key({ tenantName: 'other', tenantPkValue: 'other-pk' }),
      () => Promise.resolve(other),
    );
    expect(cache.purge({ tenantName: 'org', tekVersion: '1' })).toBe(1);
    expect(cache.size).toBe(2);
    expect(cache.purgeTenant('org')).toBe(1);
    expect(cache.size).toBe(1);
    expect(cache.purge({ tenantName: 'org' })).toBe(0);
  });

  it('isolates caches of different ORM scopes', async () => {
    const left = new YdbTekKeyCache();
    const right = new YdbTekKeyCache();
    const leftMaterial = material(1);
    await left.getOrLoad(key(), () => Promise.resolve(leftMaterial));
    expect(Array.from(left.peek(key())!)).toEqual([1, 2, 3, 4]);
    expect(right.peek(key())).toBeUndefined();
  });

  it('never mutates a caller-held copy when an entry is evicted or purged', async () => {
    const cache = new YdbTekKeyCache({ maxEntries: 1 });
    const held = await cache.getOrLoad(key({ tekVersion: '1' }), () =>
      Promise.resolve(material(10)),
    );
    await cache.getOrLoad(key({ tekVersion: '2' }), () =>
      Promise.resolve(material(20)),
    );
    expect(Array.from(held)).toEqual([10, 11, 12, 13]);
    expect(cache.peek(key({ tekVersion: '1' }))).toBeUndefined();

    const heldPurged = await cache.getOrLoad(key({ tekVersion: '2' }), () =>
      Promise.resolve(material(30)),
    );
    cache.purgeTenant('org');
    expect(Array.from(heldPurged)).toEqual([20, 21, 22, 23]);
  });

  it('discards an in-flight load invalidated by purge or dispose', async () => {
    let resolveLoader: (value: Uint8Array) => void = () => undefined;
    const deferred = new Promise<Uint8Array>((resolve) => {
      resolveLoader = resolve;
    });
    const cache = new YdbTekKeyCache();
    const loading = cache.getOrLoad(key(), () => deferred);
    cache.purgeAll();
    resolveLoader(material(1));
    expect(Array.from(await loading)).toEqual([1, 2, 3, 4]);
    // The invalidated result must not repopulate the cache.
    expect(cache.size).toBe(0);

    const db = new YdbTekKeyCache();
    const loadingAfterDispose = db.getOrLoad(key(), () => deferred);
    await db.dispose();
    resolveLoader(material(2));
    expect(Array.from(await loadingAfterDispose)).toEqual([1, 2, 3, 4]);
    expect(db.size).toBe(0);
  });

  it('does not let a request started after purge join the invalidated loader', async () => {
    let resolveFirst: (value: Uint8Array) => void = () => undefined;
    let resolveSecond: (value: Uint8Array) => void = () => undefined;
    const firstMaterial = new Promise<Uint8Array>((resolve) => {
      resolveFirst = resolve;
    });
    const secondMaterial = new Promise<Uint8Array>((resolve) => {
      resolveSecond = resolve;
    });
    const cache = new YdbTekKeyCache();
    const firstLoader = jest.fn(() => firstMaterial);
    const secondLoader = jest.fn(() => secondMaterial);

    const first = cache.getOrLoad(key(), firstLoader);
    cache.purgeAll();
    const second = cache.getOrLoad(key(), secondLoader);
    expect(secondLoader).toHaveBeenCalledTimes(1);

    resolveFirst(material(1));
    expect(Array.from(await first)).toEqual([1, 2, 3, 4]);
    // The stale in-flight result must not repopulate the cache.
    expect(cache.size).toBe(0);

    resolveSecond(material(2));
    expect(Array.from(await second)).toEqual([2, 3, 4, 5]);
    expect(cache.size).toBe(1);
    expect(Array.from(cache.peek(key())!)).toEqual([2, 3, 4, 5]);
  });

  it('targeted purge does not restart an unrelated pending load', async () => {
    let resolveA: (value: Uint8Array) => void = () => undefined;
    let resolveB: (value: Uint8Array) => void = () => undefined;
    const pendingA = new Promise<Uint8Array>((resolve) => {
      resolveA = resolve;
    });
    const pendingB = new Promise<Uint8Array>((resolve) => {
      resolveB = resolve;
    });
    const cache = new YdbTekKeyCache();
    const loaderA = jest.fn(() => pendingA);
    const loaderB = jest.fn(() => pendingB);

    const a = cache.getOrLoad(key({ tekVersion: '1' }), loaderA);
    const b = cache.getOrLoad(key({ tekVersion: '2' }), loaderB);
    cache.purge({
      tenantName: 'org',
      tenantPkValue: TENANT_PK,
      tekId: 'tek-01',
      tekVersion: '1',
    });

    // An unrelated request still joins the original singleflight.
    const bAgain = cache.getOrLoad(key({ tekVersion: '2' }), loaderB);
    expect(loaderB).toHaveBeenCalledTimes(1);

    resolveA(material(1));
    resolveB(material(2));
    expect(Array.from(await a)).toEqual([1, 2, 3, 4]);
    expect(Array.from(await b)).toEqual([2, 3, 4, 5]);
    expect(Array.from(await bAgain)).toEqual([2, 3, 4, 5]);
    // A was invalidated and must not be cached; B installed normally.
    expect(cache.peek(key({ tekVersion: '1' }))).toBeUndefined();
    expect(cache.peek(key({ tekVersion: '2' }))).not.toBeUndefined();
  });

  it('dispose never mutates caller-held material and never throws', async () => {
    const cache = new YdbTekKeyCache();
    const held = await cache.getOrLoad(key({ tekVersion: '1' }), () =>
      Promise.resolve(material(10)),
    );
    await cache.dispose();
    expect(Array.from(held)).toEqual([10, 11, 12, 13]);
    expect(cache.size).toBe(0);
    await expect(cache.dispose()).resolves.toBeUndefined();
  });
});
