import {
  DEFAULT_ENCRYPTION_KEY_CACHE_MAX_ENTRIES,
  DEFAULT_ENCRYPTION_KEY_CACHE_TTL_MS,
} from '../config/ydb-encryption-options.js';

/** Identity of one cached TEK plaintext (contract F.3). */
export interface YdbTekCacheKey {
  scopeName: string;
  tenantName: string;
  tenantPkValue: string;
  tekId: string;
  tekVersion: string;
  dataProviderId: string;
  keyFormatId: string;
}

/** Reference used by purge operations. */
export interface YdbTekCachePurgeReference {
  tenantName: string;
  tenantPkValue?: string;
  tekId?: string;
  tekVersion?: string;
}

export interface YdbTekKeyCacheOptions {
  /** Default true. When false every operation passes through. */
  enabled?: boolean;
  /** Absolute per-entry TTL in milliseconds. Default 300_000. */
  ttlMs?: number;
  /** LRU bound per ORM scope. Default 1000. */
  maxEntries?: number;
  /** Injectable monotonic clock (tests). */
  now?: () => number;
}

interface InflightEntry {
  promise: Promise<Uint8Array>;
  generation: number;
  tenantName: string;
  tenantPkValue: string;
  tekId: string;
  tekVersion: string;
}

interface CacheEntry {
  key: string;
  tenantName: string;
  tenantPkValue: string;
  tekId: string;
  tekVersion: string;
  /** Internal copy; never handed to callers. */
  material: Uint8Array;
  expiresAt: number;
}

/** Builds the canonical cache key (purpose is implicit: TEK plaintext only). */
export function buildTekCacheKey(key: YdbTekCacheKey): string {
  return (
    `enc:tek:${key.scopeName}:${key.tenantName}:${key.tenantPkValue}:` +
    `${key.tekId}:${key.tekVersion}:${key.dataProviderId}:${key.keyFormatId}`
  );
}

function zeroize(material: Uint8Array): void {
  try {
    material.fill(0);
  } catch {
    // Best effort: a frozen/SharedArrayBuffer view may reject writes.
  }
}

function copy(material: Uint8Array): Uint8Array {
  return new Uint8Array(material);
}

/**
 * In-process, per-ORM-scope bounded LRU cache for plaintext TEK material
 * (spec §14.1, contract F.3).
 *
 * Only TEK plaintext is cached; MEK and EEK plaintext are never stored here.
 * The cache owns an internal copy of every key and returns an independent copy
 * to every caller, so eviction/purge zeroization can never mutate a buffer a
 * caller still holds.
 */
export class YdbTekKeyCache {
  private readonly enabled: boolean;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, InflightEntry>();
  /**
   * Monotonic generation. Purges/dispose bump it; an in-flight load started in
   * an older generation must not repopulate the cache after invalidation.
   */
  private generation = 0;

  constructor(options: YdbTekKeyCacheOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.ttlMs = options.ttlMs ?? DEFAULT_ENCRYPTION_KEY_CACHE_TTL_MS;
    this.maxEntries =
      options.maxEntries ?? DEFAULT_ENCRYPTION_KEY_CACHE_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  /** Current number of stored entries (observability/tests). */
  get size(): number {
    return this.entries.size;
  }

  /** True when the cache is disabled and always passes through. */
  get isEnabled(): boolean {
    return this.enabled;
  }

  private purgeEntry(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      zeroize(entry.material);
      this.entries.delete(key);
    }
  }

  private evictExcess(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) return;
      this.purgeEntry(oldest.value);
    }
  }

  private read(key: string): Uint8Array | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.purgeEntry(key);
      return undefined;
    }
    // LRU touch: reinsert as the newest entry.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return copy(entry.material);
  }

  /** Returns a copy of a cached entry without loading (tests/observability). */
  peek(key: YdbTekCacheKey): Uint8Array | undefined {
    if (!this.enabled) return undefined;
    return this.read(buildTekCacheKey(key));
  }

  /**
   * Returns the cached plaintext or resolves it through `loader` exactly once
   * per concurrent miss. Every caller (including singleflight waiters) gets an
   * independent copy.
   */
  async getOrLoad(
    key: YdbTekCacheKey,
    loader: () => Promise<Uint8Array>,
  ): Promise<Uint8Array> {
    const cacheKey = buildTekCacheKey(key);
    if (!this.enabled) {
      return copy(await loader());
    }
    const cached = this.read(cacheKey);
    if (cached) return cached;

    const pending = this.inflight.get(cacheKey);
    if (pending) {
      // A purge/detach always removes the map entry; the generation check is
      // defense-in-depth against joining a stale promise.
      if (pending.generation === this.generation) {
        return copy(await pending.promise);
      }
      this.inflight.delete(cacheKey);
    }

    const loadGeneration = this.generation;
    const entry = {} as InflightEntry;
    entry.generation = loadGeneration;
    entry.tenantName = key.tenantName;
    entry.tenantPkValue = key.tenantPkValue;
    entry.tekId = key.tekId;
    entry.tekVersion = key.tekVersion;
    const promise = (async () => {
      try {
        const loaded = await loader();
        // Install only if no purge/dispose invalidated this generation while
        // the loader was pending.
        if (entry.generation === this.generation) {
          this.entries.set(cacheKey, {
            key: cacheKey,
            tenantName: key.tenantName,
            tenantPkValue: key.tenantPkValue,
            tekId: key.tekId,
            tekVersion: key.tekVersion,
            material: copy(loaded),
            expiresAt: this.now() + this.ttlMs,
          });
          this.evictExcess();
        }
        return copy(loaded);
      } finally {
        // Never delete a replacement entry started after an invalidation.
        if (this.inflight.get(cacheKey) === entry) {
          this.inflight.delete(cacheKey);
        }
      }
    })();
    entry.promise = promise;
    this.inflight.set(cacheKey, entry);
    return promise;
  }

  /** Purges entries matching a TEK reference (disable/destroy hook). */
  purge(reference: YdbTekCachePurgeReference): number {
    let removed = 0;
    for (const [cacheKey, entry] of this.inflight) {
      if (entry.tenantName !== reference.tenantName) continue;
      if (
        reference.tenantPkValue !== undefined &&
        entry.tenantPkValue !== reference.tenantPkValue
      ) {
        continue;
      }
      if (reference.tekId !== undefined && entry.tekId !== reference.tekId) {
        continue;
      }
      if (
        reference.tekVersion !== undefined &&
        entry.tekVersion !== reference.tekVersion
      ) {
        continue;
      }
      // Invalidate only matching loads: mark the detached entry so its
      // closure cannot install after the purge, without advancing the global
      // generation (unrelated pending loads keep singleflighting).
      entry.generation = -1;
      this.inflight.delete(cacheKey);
    }
    for (const [cacheKey, entry] of this.entries) {
      if (entry.tenantName !== reference.tenantName) continue;
      if (
        reference.tenantPkValue !== undefined &&
        entry.tenantPkValue !== reference.tenantPkValue
      ) {
        continue;
      }
      if (reference.tekId !== undefined && entry.tekId !== reference.tekId) {
        continue;
      }
      if (
        reference.tekVersion !== undefined &&
        entry.tekVersion !== reference.tekVersion
      ) {
        continue;
      }
      this.purgeEntry(cacheKey);
      removed += 1;
    }
    return removed;
  }

  /** Purges every entry of a tenant (optionally one tenant PK tuple). */
  purgeTenant(tenantName: string, tenantPkValue?: string): number {
    return this.purge({
      tenantName,
      ...(tenantPkValue !== undefined ? { tenantPkValue } : {}),
    });
  }

  /** Purges every cached TEK of this scope. */
  purgeAll(): void {
    for (const entry of this.entries.values()) zeroize(entry.material);
    this.entries.clear();
    this.inflight.clear();
    this.generation += 1;
  }

  /**
   * Best-effort zeroization of every key buffer, then clears the cache.
   * Managed-runtime copies (JIT, GC) cannot be guaranteed erased.
   */
  dispose(): Promise<void> {
    try {
      this.purgeAll();
    } catch {
      // dispose() must never throw during shutdown.
      this.entries.clear();
      this.generation += 1;
    }
    return Promise.resolve();
  }
}
