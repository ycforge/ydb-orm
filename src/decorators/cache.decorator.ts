import 'reflect-metadata';
import { assertValidCacheTtl } from '../core/query-cache.js';

export const YDB_CACHE_KEY = 'ydb:cache';

/** Class-level default cache policy for reads. */
export interface YdbCacheOptions {
  /**
   * Cache TTL in milliseconds. Required unless `disabled` is set;
   * validated as a finite number > 0.
   */
  ttlMs?: number;
  /**
   * Disables caching for the entity, overriding any inherited policy.
   * When set, the decorator-level default never caches; an explicit
   * per-call `{ cache: { ttlMs } }` still opts a single read in.
   */
  disabled?: boolean;
  keyPrefix?: string;
  /**
   * Read operations covered by the policy. 'query' also covers builder-level
   * counts (getCount, keyed separately as 'query-count'); 'count' covers the
   * repository count(). An explicit 'query-count' entry is accepted too.
   */
  only?: Array<'find' | 'findAll' | 'count' | 'query' | 'query-count'>;
  tags?: string[];
}

/**
 * Default read-through cache policy for the entity (TTL is required, no default).
 * Inheritance: a child without its own @YdbCache inherits the parent policy;
 * a child with its own @YdbCache fully replaces it — including
 * `@YdbCache({ disabled: true })`, which switches the inherited cache off.
 */
export function YdbCache(ttlMs: number | YdbCacheOptions): ClassDecorator {
  const options: YdbCacheOptions =
    typeof ttlMs === 'number'
      ? { ttlMs }
      : {
          ...ttlMs,
          ...(ttlMs.only ? { only: [...ttlMs.only] } : {}),
          ...(ttlMs.tags ? { tags: [...ttlMs.tags] } : {}),
        };
  if (!options.disabled) assertValidCacheTtl(options.ttlMs);
  return (target) => {
    Reflect.defineMetadata(
      YDB_CACHE_KEY,
      {
        ...options,
        ...(options.only ? { only: [...options.only] } : {}),
        ...(options.tags ? { tags: [...options.tags] } : {}),
      },
      target,
    );
  };
}

/** Returns the entity's cache policy (inherited), or undefined when absent. */
export function getYdbCacheOptions(
  target: object,
): YdbCacheOptions | undefined {
  const options = Reflect.getMetadata(YDB_CACHE_KEY, target) as
    YdbCacheOptions | undefined;
  if (!options) return undefined;
  return {
    ...options,
    ...(options.only ? { only: [...options.only] } : {}),
    ...(options.tags ? { tags: [...options.tags] } : {}),
  };
}
