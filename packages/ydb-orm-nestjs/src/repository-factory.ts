import { Provider } from '@nestjs/common';
import {
  YDB_QUERY,
  YDB_OPTIONS,
  YDB_ENCRYPTION_PROVIDER,
  YDB_BLIND_INDEX_PROVIDER,
  YDB_VALIDATION_PROVIDER,
  YDB_CACHE_PROVIDER,
  YDB_CORE_SCOPE,
  YDB_ORM_SCOPE,
  DEFAULT_CONNECTION_NAME,
  getScopedToken,
  getCoreCleanupToken,
} from './constants.js';
import type {
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
  YdbExecutor,
  YdbModuleOptions,
  YdbQueryCacheProvider,
  YdbValidationProvider,
} from '@ycforge/ydb-orm';
import { YdbBaseEntity } from '@ycforge/ydb-orm';
import {
  getEntityRuntime,
  restoreEntityRuntime,
  snapshotEntityRuntime,
  requestEntitiesForApp,
  type YdbEncryptionRuntime,
  type YdbEntityAppScope,
  claimEntitiesForScopeWithTracking,
} from '@ycforge/ydb-orm/internal';
import { getActiveRecordInitToken } from './repository-token.js';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';
import {
  validateEntityMetadataIssues,
  validationIssuesToMessages,
} from '@ycforge/ydb-orm';
import { releaseEntitiesFromScope, type YdbOrmScope } from '@ycforge/ydb-orm';
import { getOrCreateRepository } from '@ycforge/ydb-orm';
import {
  addEncryptionEntity,
  removeEncryptionEntities,
} from './encryption/encryption-entities.js';
import { getEncryptionRuntimeToken } from './encryption/encryption.tokens.js';

/**
 * Provider that, on module initialization, wires the executor and the
 * optional encryption/blind-index providers of ITS OWN configuration (#199)
 * to the Active Record entity (see YdbBaseEntity.setExecutor /
 * setEncryptionProvider). Validates the entity metadata beforehand
 * (validateEntityMetadataIssues). Also creates the `YdbRepository` for the
 * entity and stores it in the entity runtime.
 *
 * connectionName selects the configuration (#199): 'default' — the previous
 * global DI tokens, a named configuration — its own tokens.
 */
export function createActiveRecordEntityProvider(
  entityClass: typeof YdbBaseEntity,
  connectionName: string = DEFAULT_CONNECTION_NAME,
): Provider {
  return {
    provide: getActiveRecordInitToken(entityClass, connectionName),
    useFactory: async (
      db: YdbExecutor,
      opts: YdbModuleOptions,
      encryptionProvider?: YdbEncryptionProvider,
      blindIndexProvider?: YdbBlindIndexProvider,
      validationProvider?: YdbValidationProvider,
      entityScope?: YdbEntityAppScope,
      ormScope?: YdbOrmScope,
      coreCleanup?: () => Promise<void>,
      cacheProvider?: YdbQueryCacheProvider,
      encryptionRuntime?: YdbEncryptionRuntime,
    ) => {
      let runtimeSnapshot: ReturnType<typeof snapshotEntityRuntime> | undefined;
      let newlyClaimed: ReturnType<typeof claimEntitiesForScopeWithTracking> =
        [];
      try {
        // forFeature explicitly declares the entities of THIS application (#142):
        // the @YdbEntity decorator already ran on the first import of the
        // class and won't run again (module cache). The scope arrives through
        // the YDB_CORE_SCOPE DI token from this application's container, so
        // the binding stays correct regardless of provider resolution order
        // and never touches foreign applications.
        if (entityScope) {
          requestEntitiesForApp(entityScope, [entityClass]);
        }

        // Snapshot BEFORE attaching the encryption runtime/config: a failed
        // validation must leave no trace (existing atomic rollback contract).
        runtimeSnapshot = snapshotEntityRuntime(entityClass);

        // Envelope encryption (contract K.2): attach the scope runtime and the
        // entity's resolved effective config before metadata validation, so
        // missing providers/bindings fail bootstrap with the encryption
        // error codes instead of failing later on the first write/read.
        const resolvedEncryptionConfig =
          encryptionRuntime?.getEntityConfig(entityClass);
        if (encryptionRuntime && resolvedEncryptionConfig) {
          getEntityRuntime(entityClass).encryption = {
            runtime: encryptionRuntime,
            config: resolvedEncryptionConfig,
          };
        }

        // Legacy providers supplied through `encryption.legacy.*` are the
        // effective source when no top-level provider is configured (C.1);
        // the runtime already normalized them.
        const effectiveEncryptionProvider =
          encryptionRuntime?.options?.legacy?.encryptionProvider ??
          encryptionProvider;
        const effectiveBlindIndexProvider =
          encryptionRuntime?.options?.legacy?.blindIndexProvider ??
          blindIndexProvider;

        const issues = validateEntityMetadataIssues(entityClass, {
          encryptionProviderConfigured: Boolean(effectiveEncryptionProvider),
          blindIndexProviderConfigured: Boolean(effectiveBlindIndexProvider),
          ...(resolvedEncryptionConfig !== undefined
            ? { resolvedEncryptionConfig }
            : {}),
        });
        if (issues.length) {
          throw new Error(
            `Entity ${entityClass.name} metadata validation failed:\n` +
              validationIssuesToMessages(issues)
                .map((i) => `  - ${i}`)
                .join('\n'),
          );
        }

        // Entity ownership (#199): one class — one active configuration.
        // Registering in a foreign configuration is a deterministic error.
        // Remember newly claimed entities for a rollback on configuration
        // failure.
        if (ormScope) {
          newlyClaimed = claimEntitiesForScopeWithTracking(ormScope, [
            entityClass,
          ]);
          if (encryptionRuntime) {
            // The manager of this configuration receives the entity list by
            // reference; forFeature runs after the manager was constructed.
            addEncryptionEntity(ormScope, entityClass);
          }
        }

        const runtime = getEntityRuntime(entityClass);
        runtime.uuidGenerator = opts.uuidVersion === 'v4' ? uuidv4 : uuidv7;
        // Binding to the configuration (#199): per-scope transaction settings.
        if (ormScope) {
          runtime.scope = ormScope;
          runtime.transactions = ormScope.transactions;
        }

        entityClass.setExecutor(db);
        // Providers are overwritten unconditionally: a repeated bootstrap without
        // them (tests, hot-restart) must not leave the previous
        // configuration's providers behind — undefined resets the previous
        // value.
        entityClass.setEncryptionProvider(effectiveEncryptionProvider);
        entityClass.setBlindIndexProvider(effectiveBlindIndexProvider);
        entityClass.setValidationProvider(validationProvider);
        entityClass.setCacheProvider(
          cacheProvider ?? opts.cacheProvider ?? opts.cache?.provider,
        );
        entityClass.setAadFormat(opts.aadFormat);
        entityClass.setAadReadFallback(opts.aadReadFallback);

        getOrCreateRepository(entityClass as any);
        return entityClass;
      } catch (e) {
        // Roll the entity's runtime configuration back to the pre-change snapshot.
        if (runtimeSnapshot) {
          restoreEntityRuntime(entityClass, runtimeSnapshot);
        }
        if (ormScope && newlyClaimed.length > 0) {
          releaseEntitiesFromScope(ormScope, newlyClaimed);
          removeEncryptionEntities(
            ormScope,
            newlyClaimed as (typeof YdbBaseEntity)[],
          );
        }
        // A forFeature failure happens after the driver and executor already
        // exist and the connection name is claimed. Release the whole
        // configuration so a later bootstrap in the same process is possible
        // (#232); the original error is preserved.
        await coreCleanup?.();
        throw e;
      }
    },
    inject: [
      getScopedToken(YDB_QUERY, connectionName),
      getScopedToken(YDB_OPTIONS, connectionName),
      {
        token: getScopedToken(YDB_ENCRYPTION_PROVIDER, connectionName),
        optional: true,
      },
      {
        token: getScopedToken(YDB_BLIND_INDEX_PROVIDER, connectionName),
        optional: true,
      },
      {
        token: getScopedToken(YDB_VALIDATION_PROVIDER, connectionName),
        optional: true,
      },
      // The scope is optional for robustness against exotic containers without
      // a core: without it binding is impossible, but the executor is
      // absent anyway
      { token: getScopedToken(YDB_CORE_SCOPE, connectionName), optional: true },
      { token: getScopedToken(YDB_ORM_SCOPE, connectionName), optional: true },
      { token: getCoreCleanupToken(connectionName), optional: true },
      {
        token: getScopedToken(YDB_CACHE_PROVIDER, connectionName),
        optional: true,
      },
      {
        token: getEncryptionRuntimeToken(connectionName),
        optional: true,
      },
    ],
  };
}
