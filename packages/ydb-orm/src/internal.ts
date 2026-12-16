/**
 * Internal API for official integrations (currently
 * @ycforge/ydb-orm-nestjs).
 *
 * NOT part of the public semver contract: signatures may change in minor
 * releases. Applications must not import this subpath; use the documented
 * public API of @ycforge/ydb-orm and @ycforge/ydb-orm-nestjs instead.
 */
export {
  getEntityRuntime,
  restoreEntityRuntime,
  snapshotEntityRuntime,
} from './entity/entity-runtime.js';
export type { EntityRuntime } from './entity/entity-runtime.js';
export {
  createEntityScope,
  requestEntitiesForApp,
} from './metadata/entity-registry.js';
export type { YdbEntityAppScope } from './metadata/entity-registry.js';
export { claimEntitiesForScopeWithTracking } from './core/orm-scope.js';
export {
  attachEncryptionRuntime,
  detachEncryptionRuntime,
  getAttachedEncryptionRuntime,
  getOrCreateEncryptionRuntime,
} from './encryption/runtime/encryption-runtime.js';
export type {
  LegacyEncryptionProviders,
  YdbEncryptionRuntime,
} from './encryption/runtime/encryption-runtime.js';
export { detachEncryptionManager } from './encryption/runtime/ydb-encryption-manager.js';
export { validateEncryptionNamespaces } from './encryption/config/bootstrap.js';
export {
  YdbTenantMoveRows,
  decodeTenantMoveStoredValue,
} from './encryption/move/tenant-move.js';
export { createEncryptionRotationStrategies } from './encryption/rotate/rotation-strategies.js';
export type {
  YdbTenantMoveCheckpoint,
  YdbTenantMoveIdentity,
  YdbTenantMovePairResult,
  YdbTenantMoveRowsRequest,
  YdbTenantMoveRowsResult,
} from './encryption/move/tenant-move.js';

/** Minimal structural driver handle for official integrations. */
export interface YdbOwnedDriver {
  close(): void | Promise<void>;
}
