import { describe, expect, it } from '@jest/globals';
import * as core from '../src/index.js';
import * as internal from '../src/internal.js';
import { YDB_CACHE_PROVIDER as coreToken } from '../src/index.js';
import { YDB_CACHE_PROVIDER as directToken } from '../src/core/cache-provider.token.js';

describe('public/internal boundary', () => {
  it('exports the cache provider token from core and keeps one symbol identity', () => {
    expect(coreToken).toBe(directToken);
  });

  it('exposes only the documented integration hooks from /internal', () => {
    expect(typeof internal.getEntityRuntime).toBe('function');
    expect(typeof internal.snapshotEntityRuntime).toBe('function');
    expect(typeof internal.restoreEntityRuntime).toBe('function');
    expect(typeof internal.createEntityScope).toBe('function');
    expect(typeof internal.requestEntitiesForApp).toBe('function');
    expect(typeof internal.claimEntitiesForScopeWithTracking).toBe('function');
  });

  it('does not leak NestJS modules from the core entry point', () => {
    expect('YdbOrmModule' in core).toBe(false);
    expect('YdbCoreModule' in core).toBe(false);
    expect('getEntityRuntime' in core).toBe(false);
  });
});
