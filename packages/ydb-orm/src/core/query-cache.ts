import { createHash } from 'node:crypto';

/** Single cache entry value with absolute expiry. */
export interface YdbQueryCacheEntry {
  value: unknown;
  expiresAt: number;
}

/**
 * Read-through query cache provider (v1: in-memory; Valkey adapter later).
 *
 * Tag binding travels with set(): every read-through write passes the key's
 * tags as the fourth argument, so remote providers (e.g. over Valkey) can
 * persist the key->tags mapping alongside the value. Providers that predate
 * the tags argument must ignore it.
 */
export interface YdbQueryCacheProvider {
  get(key: string): Promise<unknown>;
  set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags?: string[],
  ): Promise<void>;
  delByKeys(keys: string[]): Promise<void>;
  delByTags(tags: string[]): Promise<void>;
  clear(): Promise<void>;
  stats?(): { hits: number; misses: number; evicts: number };
}

/** Per-call cache control: false disables, object enables with TTL. */
export type QueryCacheOption =
  false | { ttlMs: number; key?: string; tags?: string[] };

/** Validates TTL: finite number > 0, otherwise throws Invalid cache TTL. */
export function assertValidCacheTtl(ttlMs: unknown): asserts ttlMs is number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(
      `Invalid cache TTL: ${String(ttlMs)}. Expected a finite number > 0.`,
    );
  }
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return JSON.stringify(value);
  if (typeof value === 'bigint') return `${String(value)}n`;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return JSON.stringify(value);
  }
  if (value instanceof Uint8Array) {
    return `"bytes:${Buffer.from(value).toString('base64')}"`;
  }
  if (value instanceof Date) return `"date:${value.toISOString()}"`;
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return JSON.stringify(String(value));
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Default cache key: sha256(table + sql + params + projection + eager).
 * Scope name prefixes the key for per-scope isolation (#199).
 */
export function buildQueryCacheKey(input: {
  scope?: string;
  table: string;
  sql: string;
  params?: Record<string, unknown>;
  projection?: string[];
  eager?: string[];
  op?: string;
}): string {
  const payload = stableStringify({
    op: input.op ?? '',
    table: input.table,
    sql: input.sql,
    params: input.params ?? {},
    projection: input.projection ?? [],
    eager: input.eager ?? [],
  });
  const hash = createHash('sha256').update(payload).digest('hex');
  return input.scope
    ? `ydb-cache:${input.scope}:${input.table}:${hash}`
    : `ydb-cache:${input.table}:${hash}`;
}

/**
 * Builds the default tag set for an entity read. Pass the ORM scope name
 * (see YdbOrmScope) so manual tags match the scope-prefixed internal tags;
 * without it the tags only match the default scope.
 */
export function buildQueryCacheTags(
  entityName: string,
  pkFingerprint?: string,
  scope?: string,
): string[] {
  const table = scope ? `${scope}:${entityName}` : entityName;
  return pkFingerprint ? [table, `${table}:${pkFingerprint}`] : [table];
}

interface CacheRecord {
  value: unknown;
  expiresAt: number;
}

/**
 * In-memory LRU query cache with per-entry TTL. No default TTL: every set()
 * requires an explicit finite ttlMs > 0.
 */
export class InMemoryQueryCache implements YdbQueryCacheProvider {
  private readonly entries = new Map<string, CacheRecord>();
  private readonly keyTags = new Map<string, Set<string>>();
  private readonly tagKeys = new Map<string, Set<string>>();
  private hits = 0;
  private misses = 0;
  private evicts = 0;

  constructor(private readonly maxEntries = 1000) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(
        `Invalid InMemoryQueryCache maxEntries: ${String(maxEntries)}. Expected an integer >= 1.`,
      );
    }
  }

  get(key: string): Promise<unknown> {
    const record = this.entries.get(key);
    if (!record) {
      this.misses += 1;
      return Promise.resolve(undefined);
    }
    if (record.expiresAt <= Date.now()) {
      this.removeKey(key);
      this.misses += 1;
      this.evicts += 1;
      return Promise.resolve(undefined);
    }
    // LRU refresh.
    this.entries.delete(key);
    this.entries.set(key, record);
    this.hits += 1;
    return Promise.resolve(record.value);
  }

  set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags?: string[],
  ): Promise<void> {
    assertValidCacheTtl(ttlMs);
    this.removeKey(key);
    while (this.entries.size >= this.maxEntries && this.maxEntries > 0) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.removeKey(oldest);
      this.evicts += 1;
    }
    this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    if (tags?.length) this.tagKey(key, tags);
    return Promise.resolve();
  }

  /** Associates tags with a key for tag-based eviction. */
  tagKey(key: string, tags: string[]): void {
    for (const tag of tags) {
      let keys = this.tagKeys.get(tag);
      if (!keys) {
        keys = new Set();
        this.tagKeys.set(tag, keys);
      }
      keys.add(key);
      let keyTagSet = this.keyTags.get(key);
      if (!keyTagSet) {
        keyTagSet = new Set();
        this.keyTags.set(key, keyTagSet);
      }
      keyTagSet.add(tag);
    }
  }

  delByKeys(keys: string[]): Promise<void> {
    for (const key of keys) {
      if (this.entries.has(key)) {
        this.removeKey(key);
        this.evicts += 1;
      }
    }
    return Promise.resolve();
  }

  delByTags(tags: string[]): Promise<void> {
    // O(tagged keys): the secondary tag->keys index resolves each tag
    // directly, so cost scales with the evicted keys, not the cache size.
    const keys = new Set<string>();
    for (const tag of tags) {
      const tagged = this.tagKeys.get(tag);
      if (tagged) for (const key of tagged) keys.add(key);
    }
    for (const key of keys) {
      this.removeKey(key);
      this.evicts += 1;
    }
    return Promise.resolve();
  }

  clear(): Promise<void> {
    this.entries.clear();
    this.keyTags.clear();
    this.tagKeys.clear();
    return Promise.resolve();
  }

  stats(): { hits: number; misses: number; evicts: number } {
    return { hits: this.hits, misses: this.misses, evicts: this.evicts };
  }

  private removeKey(key: string): void {
    this.entries.delete(key);
    const tags = this.keyTags.get(key);
    if (tags) {
      for (const tag of tags) {
        const keys = this.tagKeys.get(tag);
        if (keys) {
          keys.delete(key);
          if (!keys.size) this.tagKeys.delete(tag);
        }
      }
      this.keyTags.delete(key);
    }
  }
}
