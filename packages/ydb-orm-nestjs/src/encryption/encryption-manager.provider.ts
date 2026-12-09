import type { Provider } from '@nestjs/common';
import {
  createEncryptionManager,
  type YdbBlindIndexProvider,
  type YdbEncryptionManager,
  type YdbEncryptionProvider,
  type YdbEncryptionRotationStrategies,
  type YdbExecutor,
  type YdbModuleOptions,
  type YdbOrmScope,
  type YdbSchemaSyncer,
} from '@ycforge/ydb-orm';
import {
  getAttachedEncryptionRuntime,
  getOrCreateEncryptionRuntime,
  type YdbEncryptionRuntime,
} from '@ycforge/ydb-orm/internal';
import {
  DEFAULT_CONNECTION_NAME,
  getScopedToken,
  YDB_BLIND_INDEX_PROVIDER,
  YDB_ENCRYPTION_PROVIDER,
  YDB_OPTIONS,
  YDB_ORM_SCOPE,
  YDB_QUERY,
  YDB_SCHEMA_SYNC,
} from '../constants.js';
import { getEncryptionEntityList } from './encryption-entities.js';
import {
  getEncryptionManagerToken,
  getEncryptionRuntimeToken,
  getEncryptionStrategiesToken,
} from './encryption.tokens.js';

/** Lifecycle hooks of the runtime provider (module state tracking). */
export interface EncryptionRuntimeProviderHooks {
  onCreated?: (runtime: YdbEncryptionRuntime) => void;
  onError?: (error: unknown) => void;
}

/**
 * Scoped encryption runtime of a configuration (contract A.12 / K.2).
 *
 * Provider inputs come from the SCOPED DI tokens — `YDB_ENCRYPTION_PROVIDER` /
 * `YDB_BLIND_INDEX_PROVIDER` (which default to the option fields) — so a
 * supported DI override reaches the runtime, the resolved per-entity config and
 * the bootstrap validation instead of only the entity setters. Validation
 * (mode, legacy/provider coexistence, `readFallback`) runs here, and the driver
 * provider depends on this token: invalid encryption options fail before any
 * driver work.
 *
 * This provider reuses the attached runtime (same options and provider
 * references), so `forFeature` and the manager observe one instance per named
 * configuration.
 */
export function createEncryptionRuntimeProvider(
  connectionName: string = DEFAULT_CONNECTION_NAME,
  hooks: EncryptionRuntimeProviderHooks = {},
): Provider {
  return {
    provide: getEncryptionRuntimeToken(connectionName),
    useFactory: (
      opts: YdbModuleOptions,
      scope: YdbOrmScope,
      legacyEncryptionProvider?: YdbEncryptionProvider,
      legacyBlindIndexProvider?: YdbBlindIndexProvider,
    ): YdbEncryptionRuntime => {
      try {
        const runtime = getOrCreateEncryptionRuntime(scope, opts.encryption, {
          encryptionProvider:
            legacyEncryptionProvider ?? opts.encryptionProvider,
          blindIndexProvider:
            legacyBlindIndexProvider ?? opts.blindIndexProvider,
        });
        hooks.onCreated?.(runtime);
        return runtime;
      } catch (error) {
        hooks.onError?.(error);
        throw error;
      }
    },
    inject: [
      getScopedToken(YDB_OPTIONS, connectionName),
      getScopedToken(YDB_ORM_SCOPE, connectionName),
      {
        token: getScopedToken(YDB_ENCRYPTION_PROVIDER, connectionName),
        optional: true,
      },
      {
        token: getScopedToken(YDB_BLIND_INDEX_PROVIDER, connectionName),
        optional: true,
      },
    ],
  };
}

/**
 * Scoped `YdbEncryptionManager` of a configuration (contract K.1 / K.2).
 *
 * - legacy-only configuration (no `encryption`, or `mode: 'legacy'`) has no
 *   key hierarchy: the token resolves to `undefined` instead of failing
 *   bootstrap for every existing application;
 * - `YdbSchemaSyncer.describeTable` is the authoritative schema inspector
 *   required by `init()`;
 * - rotation/move strategies come from the optional
 *   `YDB_ENCRYPTION_STRATEGIES` provider. Without them those methods fail
 *   closed exactly as in the core manager.
 *
 * The manager is built through the core `createEncryptionManager` factory, so
 * it shares the scope's executor, registry, key cache and table names and is
 * also reachable through the core `getEncryptionManager(scope)` accessor.
 */
export function createEncryptionManagerProvider(
  connectionName: string = DEFAULT_CONNECTION_NAME,
): Provider {
  return {
    provide: getEncryptionManagerToken(connectionName),
    useFactory: (
      executor: YdbExecutor,
      opts: YdbModuleOptions,
      runtime: YdbEncryptionRuntime,
      scope: YdbOrmScope,
      schemaSyncer: YdbSchemaSyncer,
      strategies?: YdbEncryptionRotationStrategies,
    ): YdbEncryptionManager | undefined => {
      if (opts.encryption === undefined || opts.encryption.mode === 'legacy') {
        return undefined;
      }
      // Defensive: the registry builder already rejects an envelope mode
      // without write providers during runtime creation.
      if (!runtime.registry.masterWriteId || !runtime.registry.dataWriteId) {
        return undefined;
      }
      // A cleanup may have detached the runtime while the container was still
      // instantiating providers (for example after an invalid `forFeature`
      // entity). Do not resurrect a manager for a torn-down configuration —
      // the original bootstrap error propagates instead.
      if (getAttachedEncryptionRuntime(scope) !== runtime) {
        return undefined;
      }
      return createEncryptionManager({
        executor,
        scope,
        runtime,
        entities: getEncryptionEntityList(scope),
        schemaInspector: schemaSyncer,
        // `null` explicitly disables the core built-ins: without a DI-provided
        // strategy set, rotation/move methods fail closed (K.2).
        strategies: strategies ?? null,
      }).manager;
    },
    inject: [
      getScopedToken(YDB_QUERY, connectionName),
      getScopedToken(YDB_OPTIONS, connectionName),
      getEncryptionRuntimeToken(connectionName),
      getScopedToken(YDB_ORM_SCOPE, connectionName),
      getScopedToken(YDB_SCHEMA_SYNC, connectionName),
      {
        token: getEncryptionStrategiesToken(connectionName),
        optional: true,
      },
    ],
  };
}
