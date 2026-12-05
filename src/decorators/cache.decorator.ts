import 'reflect-metadata';
import { assertValidCacheTtl } from '../core/query-cache.js';

export const YDB_CACHE_KEY = 'ydb:cache';

/** Class-level default cache policy for reads. */
export interface YdbCacheOptions {
  ttlMs: number;
  keyPrefix?: string;
  only?: Array<'find' | 'findAll' | 'count' | 'query'>;
  tags?: string[];
}

/**
 * Default read-through cache policy for the entity (TTL is required, no default).
 * Inheritance: a child without its own @YdbCache inherits the parent policy;
 * a child with its own @YdbCache fully replaces it.
 */
export function YdbCache(ttlMs: number | YdbCacheOptions): ClassDecorator {
  const options: YdbCacheOptions =
    typeof ttlMs === 'number' ? { ttlMs } : { ...ttlMs };
  assertValidCacheTtl(options.ttlMs);
  return (target) => {
    Reflect.defineMetadata(YDB_CACHE_KEY, { ...options }, target);
  };
}

/** Returns the entity's cache policy (inherited), or undefined when absent. */
export function getYdbCacheOptions(
  target: object,
): YdbCacheOptions | undefined {
  const options = Reflect.getMetadata(YDB_CACHE_KEY, target) as
    YdbCacheOptions | undefined;
  return options ? { ...options } : undefined;
}
