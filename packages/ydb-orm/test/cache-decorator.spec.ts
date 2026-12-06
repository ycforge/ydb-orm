import 'reflect-metadata';
import {
  YdbCache,
  getYdbCacheOptions,
} from '../src/decorators/cache.decorator.js';
import { YdbEntity } from '../src/decorators/entity.decorator.js';
import { YdbPrimaryColumn } from '../src/decorators/column.decorator.js';
import type { Uuid } from '../src/core/types.js';
import { YdbBaseEntity } from '../src/entity/base-entity.js';

@YdbEntity('cache_parent')
@YdbCache(30_000)
class CacheParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

class CacheChildNoDecorator extends CacheParent {}

@YdbEntity('cache_child_own')
@YdbCache({ ttlMs: 5_000, keyPrefix: 'child' })
class CacheChildOwn extends CacheParent {}

describe('@YdbCache', () => {
  it('inherits the parent policy without its own decorator', () => {
    expect(getYdbCacheOptions(CacheChildNoDecorator)).toEqual({
      ttlMs: 30_000,
    });
  });

  it('replaces the parent policy with its own decorator', () => {
    expect(getYdbCacheOptions(CacheChildOwn)).toEqual({
      ttlMs: 5_000,
      keyPrefix: 'child',
    });
    expect(getYdbCacheOptions(CacheParent)).toEqual({ ttlMs: 30_000 });
  });

  it('returns undefined when no policy is declared', () => {
    @YdbEntity('cache_none')
    class NoCache extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare id: Uuid;
    }
    expect(getYdbCacheOptions(NoCache)).toBeUndefined();
  });

  it('rejects invalid TTL values', () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(() => YdbCache(bad)).toThrow('Invalid cache TTL');
    }
  });

  it('lets a grandchild override while the child still inherits', () => {
    @YdbEntity('cache_grandchild')
    @YdbCache({ ttlMs: 1_000, keyPrefix: 'gc' })
    class CacheGrandchild extends CacheChildNoDecorator {}

    expect(getYdbCacheOptions(CacheGrandchild)).toEqual({
      ttlMs: 1_000,
      keyPrefix: 'gc',
    });
    // The intermediate child and the parent are unaffected.
    expect(getYdbCacheOptions(CacheChildNoDecorator)).toEqual({
      ttlMs: 30_000,
    });
    expect(getYdbCacheOptions(CacheParent)).toEqual({ ttlMs: 30_000 });
  });

  it('disables the inherited cache with { disabled: true }', () => {
    @YdbEntity('cache_off')
    @YdbCache({ disabled: true })
    class CacheOff extends CacheParent {}

    class CacheOffGrandchild extends CacheOff {}

    expect(getYdbCacheOptions(CacheOff)).toEqual({ disabled: true });
    // The opt-out is inherited like any other policy.
    expect(getYdbCacheOptions(CacheOffGrandchild)).toEqual({ disabled: true });
    // The parent policy is unaffected.
    expect(getYdbCacheOptions(CacheParent)).toEqual({ ttlMs: 30_000 });
  });

  it('does not require ttlMs when disabled, still requires it otherwise', () => {
    expect(() => YdbCache({ disabled: true })).not.toThrow();
    // @ts-expect-error ttlMs is required unless the policy is disabled.
    expect(() => YdbCache({})).toThrow('Invalid cache TTL');
    // A TTL that is explicitly passed alongside disabled is still validated.
    expect(() => YdbCache({ disabled: true, ttlMs: 0 })).toThrow(
      'Invalid cache TTL',
    );
  });

  it('rejects a non-boolean disabled flag at runtime', () => {
    expect(() => YdbCache({ disabled: 'yes' } as never)).toThrow(
      'Invalid cache "disabled" flag',
    );
  });

  it('deep-copies only/tags arrays so callers cannot mutate the policy', () => {
    @YdbEntity('cache_arrays')
    @YdbCache({ ttlMs: 10_000, only: ['find'], tags: ['a'] })
    class CacheArrays extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare id: Uuid;
    }
    const first = getYdbCacheOptions(CacheArrays)!;
    first.only!.push('count');
    first.tags!.push('b');
    expect(getYdbCacheOptions(CacheArrays)).toEqual({
      ttlMs: 10_000,
      only: ['find'],
      tags: ['a'],
    });
  });
});
