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
    expect(a).toBe(b);
    expect(b).toBe(c);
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
    expect(cache.peek(key({ tekVersion: '1' }))).toBe(first);
    await cache.getOrLoad(key({ tekVersion: '3' }), () =>
      Promise.resolve(material(3)),
    );
    expect(cache.size).toBe(2);
    expect(cache.peek(key({ tekVersion: '1' }))).toBe(first);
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
    expect(left.peek(key())).toBe(leftMaterial);
    expect(right.peek(key())).toBeUndefined();
  });

  it('zeroizes buffers on dispose and never throws', async () => {
    const cache = new YdbTekKeyCache();
    const materialA = material(10);
    await cache.getOrLoad(key({ tekVersion: '1' }), () =>
      Promise.resolve(materialA),
    );
    await cache.dispose();
    expect(Array.from(materialA)).toEqual([0, 0, 0, 0]);
    expect(cache.size).toBe(0);
    await expect(cache.dispose()).resolves.toBeUndefined();
  });
});
