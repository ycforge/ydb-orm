import type { Provider } from '@nestjs/common';
import {
  createEncryptionManager,
  type YdbEncryptionManager,
  type YdbEncryptionRotationStrategies,
  type YdbExecutor,
  type YdbModuleOptions,
  type YdbOrmScope,
  type YdbSchemaSyncer,
} from '@ycforge/ydb-orm';
import {
  getOrCreateEncryptionRuntime,
  type YdbEncryptionRuntime,
} from '@ycforge/ydb-orm/internal';
import {
  DEFAULT_CONNECTION_NAME,
  getScopedToken,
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

/**
 * Scoped encryption runtime of a configuration (contract A.12 / K.2).
 *
 * The runtime is created — and validated, including the legacy/provider
 * coexistence rules — during options resolution, i.e. before any driver work.
 * This provider reuses the attached runtime (same options and provider
 * references), so `forFeature` and the manager observe one instance per named
 * configuration.
 */
export function createEncryptionRuntimeProvider(
  connectionName: string = DEFAULT_CONNECTION_NAME,
): Provider {
  return {
    provide: getEncryptionRuntimeToken(connectionName),
    useFactory: (opts: YdbModuleOptions, scope: YdbOrmScope) =>
      getOrCreateEncryptionRuntime(scope, opts.encryption, {
        encryptionProvider: opts.encryptionProvider,
        blindIndexProvider: opts.blindIndexProvider,
      }),
    inject: [
      getScopedToken(YDB_OPTIONS, connectionName),
      getScopedToken(YDB_ORM_SCOPE, connectionName),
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
      return createEncryptionManager({
        executor,
        scope,
        runtime,
        entities: getEncryptionEntityList(scope),
        schemaInspector: schemaSyncer,
        ...(strategies !== undefined ? { strategies } : {}),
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
