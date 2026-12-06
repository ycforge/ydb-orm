import 'reflect-metadata';
import { assertValidCacheTtl } from '../core/query-cache.js';

export const YDB_CACHE_KEY = 'ydb:cache';

/** Policy fields shared by enabled and disabled variants. */
interface YdbCachePolicyBase {
  /** Prefix prepended to generated cache keys. Inert while `disabled` is set. */
  keyPrefix?: string;
  /**
   * Read operations covered by the policy. 'query' also covers builder-level
   * counts (getCount, keyed separately as 'query-count'); 'count' covers the
   * repository count(). An explicit 'query-count' entry is accepted too.
   * Inert while `disabled` is set.
   */
  only?: Array<'find' | 'findAll' | 'count' | 'query' | 'query-count'>;
  /** Extra cache tags. Inert while `disabled` is set. */
  tags?: string[];
}

/** Cache enabled: a finite TTL > 0 is required. */
export interface YdbCacheEnabledPolicy extends YdbCachePolicyBase {
  /** Cache TTL in milliseconds; validated as a finite number > 0. */
  ttlMs: number;
  disabled?: false;
}

/**
 * Explicit opt-out of the (possibly inherited) decorator-level cache.
 * No TTL is required. `ttlMs`, when present, is still validated but never
 * used: a per-call `{ cache: { ttlMs } }` is the only way to cache reads.
 */
export interface YdbCacheDisabledPolicy extends YdbCachePolicyBase {
  disabled: true;
  ttlMs?: number;
}

/** Class-level default cache policy for reads. */
export type YdbCacheOptions = YdbCacheEnabledPolicy | YdbCacheDisabledPolicy;

/**
 * Runtime guard for plain-JS callers: types already reject a missing TTL and
 * a non-boolean flag, but decorators can be reached from untyped code.
 */
function assertValidCachePolicy(options: YdbCacheOptions): void {
  if (options.disabled !== undefined && typeof options.disabled !== 'boolean') {
    throw new Error(
      `Invalid cache "disabled" flag: ${String(options.disabled)}. Expected a boolean.`,
    );
  }
  if (options.disabled === true) {
    // TTL is optional while disabled, but a provided value must still be valid.
    if (options.ttlMs !== undefined) assertValidCacheTtl(options.ttlMs);
    return;
  }
  assertValidCacheTtl(options.ttlMs);
}

/** Copy-on-write copy: only/tags arrays are never shared with the caller. */
function copyCachePolicy(options: YdbCacheOptions): YdbCacheOptions {
  return {
    ...options,
    ...(options.only ? { only: [...options.only] } : {}),
    ...(options.tags ? { tags: [...options.tags] } : {}),
  };
}

/**
 * Default read-through cache policy for the entity (TTL is required, no default).
 * Inheritance: a child without its own @YdbCache inherits the parent policy;
 * a child with its own @YdbCache fully replaces it — including
 * `@YdbCache({ disabled: true })`, which switches the inherited cache off.
 */
export function YdbCache(ttlMs: number | YdbCacheOptions): ClassDecorator {
  const input: YdbCacheOptions = typeof ttlMs === 'number' ? { ttlMs } : ttlMs;
  assertValidCachePolicy(input);
  const options = copyCachePolicy(input);
  return (target) => {
    Reflect.defineMetadata(YDB_CACHE_KEY, options, target);
  };
}

/** Returns the entity's cache policy (inherited), or undefined when absent. */
export function getYdbCacheOptions(
  target: object,
): YdbCacheOptions | undefined {
  const options = Reflect.getMetadata(YDB_CACHE_KEY, target) as
    YdbCacheOptions | undefined;
  if (!options) return undefined;
  return copyCachePolicy(options);
}
