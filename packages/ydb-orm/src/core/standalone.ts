import type { YdbExecutor } from './interfaces.js';
import type {
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
} from '../encryption/ydb-encryption-provider.interface.js';
import type { YdbValidationProvider } from '../validation/ydb-validate.interface.js';
import type { YdbQueryCacheProvider } from '../core/query-cache.js';
import type { AadFormat } from '../encryption/aad.js';
import { YdbBaseEntity } from '../entity/base-entity.js';
import {
  getEntityRuntime,
  restoreEntityRuntime,
  snapshotEntityRuntime,
  type EntityRuntime,
} from '../entity/entity-runtime.js';
import { getOrCreateRepository } from '../repository/repository-resolver.js';
import {
  validateEntityMetadataIssues,
  validationIssuesToMessages,
} from '../metadata/validate-entity.js';
import {
  claimEntitiesForScopeWithTracking,
  getDefaultOrmScope,
  releaseEntitiesFromScope,
  type YdbOrmScope,
} from './orm-scope.js';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';
import type { YdbEncryptionOptions } from '../encryption/config/ydb-encryption-options.js';
import type { ResolvedEntityEncryptionConfig } from '../encryption/config/effective-config.js';
import {
  attachEncryptionRuntime,
  createEncryptionRuntime,
} from '../encryption/runtime/encryption-runtime.js';
import {
  createEncryptionManager,
  detachEncryptionManager,
  type YdbEncryptionRotationStrategies,
  type YdbEncryptionSchemaInspector,
} from '../encryption/runtime/ydb-encryption-manager.js';
import { validateEncryptionNamespaces } from '../encryption/config/bootstrap.js';
import { buildExpectedSchemas } from '../schema/schema-sync.js';
import { validateTablePrefix } from './table-names.js';
import { getReferencedTenantDescriptors } from '../encryption/metadata/tenant-metadata.js';

/**
 * Entity configuration for programmatic use without NestJS.
 * Validates each entity's metadata, sets the executor,
 * UUID generator (uuidVersion), encryption and validation providers
 * on each provided entity, and creates a YdbRepository for it.
 *
 * Repeated calls fully replace the configuration: if providers
 * are not passed, previous ones are reset (relevant for tests and hot-restart).
 *
 * @example
 * ```ts
 * import { configureEntities, createDriver, createExecutor } from '@ycforge/ydb-orm';
 *
 * const driver = await createDriver({ endpoint: '...', auth: createAuth({ type: 'metadata' }) });
 * const executor = createExecutor(driver, { endpoint: '...', auth: createAuth({ type: 'metadata' }) });
 * configureEntities([UserEntity, PostEntity], { executor });
 * ```
 */
export function configureEntities(
  entities: (new (...args: any[]) => any)[],
  options: {
    executor: YdbExecutor;
    encryptionProvider?: YdbEncryptionProvider;
    blindIndexProvider?: YdbBlindIndexProvider;
    validationProvider?: YdbValidationProvider;
    /**
     * Read-through query cache provider. Takes precedence over
     * `cache.provider` when both are set.
     */
    cacheProvider?: YdbQueryCacheProvider;
    /** Read-through query cache settings. Precedence: `cacheProvider ?? cache.provider`. */
    cache?: { provider: YdbQueryCacheProvider };
    /** Version of generated UUIDs for PK: v7 (default) or v4. */
    uuidVersion?: 'v4' | 'v7';
    /**
     * Security AAD serialization format (#165): 'v2' (default) or
     * 'legacy' — only for the transition period (decryption of old ciphertext).
     */
    aadFormat?: AadFormat;
    /**
     * Automatic AAD format detection on read (#165): true (by
     * default) — on primary format failure the second is tried, legacy rows
     * remain readable after upgrade to v2; false — strict mode after
     * re-encryption.
     */
    aadReadFallback?: boolean;
    /**
     * Three-level envelope encryption configuration (spec §7). Absent ⇒
     * `mode: 'legacy'` and the top-level providers behave exactly as before.
     * When present, `mode` is required and providers are validated before any
     * entity is bound to the scope.
     */
    encryption?: YdbEncryptionOptions;
    /** Rotation/move strategies attached to the scope's manager (WS4b2). */
    encryptionStrategies?: YdbEncryptionRotationStrategies;
    /** Authoritative schema inspector used by the manager's `init()`. */
    encryptionSchemaInspector?: YdbEncryptionSchemaInspector;
    /**
     * Scope of an independent ORM configuration (#199), created via
     * createOrmScope(). Defaults to the process-wide 'default' scope
     * (legacy single-configuration behavior). An entity class can belong
     * to only one active scope: registration in a foreign scope is an error.
     */
    scope?: YdbOrmScope;
  },
): void {
  if (!options?.executor) {
    throw new Error(
      'configureEntities() requires "options.executor". ' +
        'Create it via createExecutor(driver, opts).',
    );
  }

  const scope = options.scope ?? getDefaultOrmScope();

  // Effective Legacy providers may be supplied top-level or through
  // `encryption.legacy`. The runtime normalizes/validates the sources, and the
  // entity runtime must install the same resolved instances (otherwise a
  // legacy-only configuration through `encryption.legacy` saves without a
  // provider).
  const legacyEncryptionProvider =
    options.encryptionProvider ??
    options.encryption?.legacy?.encryptionProvider;
  const legacyBlindIndexProvider =
    options.blindIndexProvider ??
    options.encryption?.legacy?.blindIndexProvider;

  // 1. Validate all entities AND the encryption bootstrap BEFORE binding to
  // scope: an invalid entity does not receive the executor/providers and
  // leaves no ownership or attached runtime behind.
  const encryptionRuntime = createEncryptionRuntime(scope, options.encryption, {
    encryptionProvider: options.encryptionProvider,
    blindIndexProvider: options.blindIndexProvider,
  });
  const encryptionConfigs = new Map<
    typeof YdbBaseEntity,
    ResolvedEntityEncryptionConfig
  >();
  try {
    for (const entity of entities) {
      assertEntityClass(entity);
    }
    validateTablePrefix(scope.prefix);
    validateEncryptionNamespaces(
      entities as unknown as (typeof YdbBaseEntity)[],
      options.encryption,
      scope.prefix,
    );
    if (scope.prefix !== undefined) {
      const encryptionSchema = options.encryption
        ? {
            mode: options.encryption.mode,
            tenantDescriptors: getReferencedTenantDescriptors(entities),
            ...(options.encryption.jobs?.tableName !== undefined
              ? { jobTableName: options.encryption.jobs.tableName }
              : {}),
            ...(options.encryption.audit?.tableName !== undefined
              ? { auditTableName: options.encryption.audit.tableName }
              : {}),
          }
        : undefined;
      buildExpectedSchemas(entities, {
        ...(encryptionSchema ? { encryption: encryptionSchema } : {}),
        prefix: scope.prefix,
      });
    }
    for (const entity of entities) {
      const entityClass = entity as unknown as typeof YdbBaseEntity;
      const resolvedEncryptionConfig =
        encryptionRuntime.getEntityConfig(entityClass);
      encryptionConfigs.set(entityClass, resolvedEncryptionConfig);
      const issues = validateEntityMetadataIssues(entityClass, {
        encryptionProviderConfigured: Boolean(
          options.encryptionProvider ??
          options.encryption?.legacy?.encryptionProvider,
        ),
        blindIndexProviderConfigured: Boolean(
          options.blindIndexProvider ??
          options.encryption?.legacy?.blindIndexProvider,
        ),
        resolvedEncryptionConfig,
      });
      if (issues.length) {
        throw new Error(
          `configureEntities(): metadata validation failed for ${entity.name}:\n` +
            validationIssuesToMessages(issues)
              .map((i) => `  - ${i}`)
              .join('\n'),
        );
      }
    }
  } catch (error) {
    void encryptionRuntime.dispose().catch(() => undefined);
    throw error;
  }

  // 2. Bind entities to scope (idempotently) and remember
  // which ones were newly claimed — for rollback on configuration error.
  const newlyClaimed = claimEntitiesForScopeWithTracking(scope, entities);

  // 3. Apply runtime configuration. Take a snapshot of each entity
  // class state before applying, so that on error mid-loop we can
  // roll back all mutations (executor, providers, uuidGenerator,
  // aadFormat, scope, transactions, repository) and leave entities
  // in exactly the same state as before configureEntities.
  const runtimeSnapshots = new Map<typeof YdbBaseEntity, EntityRuntime>();
  for (const entity of entities) {
    const entityClass = entity as unknown as typeof YdbBaseEntity;
    runtimeSnapshots.set(entityClass, snapshotEntityRuntime(entityClass));
  }

  try {
    for (const entity of entities) {
      const entityClass = entity as unknown as typeof YdbBaseEntity;
      const runtime = getEntityRuntime(entityClass);
      runtime.uuidGenerator = options.uuidVersion === 'v4' ? uuidv4 : uuidv7;
      runtime.scope = scope;
      runtime.transactions = scope.transactions;

      entityClass.setExecutor(options.executor);
      entityClass.setEncryptionProvider(legacyEncryptionProvider);
      entityClass.setBlindIndexProvider(legacyBlindIndexProvider);
      entityClass.setValidationProvider(options.validationProvider);
      entityClass.setCacheProvider(
        options.cacheProvider ?? options.cache?.provider,
      );
      entityClass.setAadFormat(options.aadFormat);
      entityClass.setAadReadFallback(options.aadReadFallback);

      const encryptionConfig = encryptionConfigs.get(entityClass);
      if (encryptionConfig) {
        runtime.encryption = {
          runtime: encryptionRuntime,
          config: encryptionConfig,
        };
      }

      getOrCreateRepository(entityClass);
    }
    // Attach only after every entity was configured: a failed bootstrap leaves
    // the scope without a runtime attached (nothing to reuse or dispose).
    attachEncryptionRuntime(scope, encryptionRuntime);
    if (options.encryption !== undefined) {
      // Scope-owned manager (contract K.1): shares the executor, runtime,
      // registry, key cache and configured table names built above. A
      // legacy-only configuration has no envelope providers, so no manager is
      // attached (there is no key hierarchy to manage).
      const envelopeMode = encryptionRuntime.options?.mode;
      const hasEnvelopeProviders =
        envelopeMode !== undefined &&
        envelopeMode !== 'legacy' &&
        encryptionRuntime.registry.masterWriteId !== undefined &&
        encryptionRuntime.registry.dataWriteId !== undefined;
      if (hasEnvelopeProviders) {
        createEncryptionManager({
          executor: options.executor,
          scope,
          runtime: encryptionRuntime,
          entities: entities as unknown as readonly (typeof YdbBaseEntity)[],
          ...(options.encryptionStrategies !== undefined
            ? { strategies: options.encryptionStrategies }
            : {}),
          ...(options.encryptionSchemaInspector !== undefined
            ? { schemaInspector: options.encryptionSchemaInspector }
            : {}),
        });
      } else {
        // Reconfiguring without envelope encryption must not leave the previous
        // manager (old executor/runtime) reachable through the scope.
        detachEncryptionManager(scope);
      }
    } else {
      // A legacy-only reconfiguration replaces the attached runtime as well, so
      // a manager from an earlier envelope configuration is stale.
      detachEncryptionManager(scope);
    }
  } catch (e) {
    for (const entity of entities) {
      const entityClass = entity as unknown as typeof YdbBaseEntity;
      const snapshot = runtimeSnapshots.get(entityClass);
      if (snapshot) {
        restoreEntityRuntime(entityClass, snapshot);
      }
    }
    releaseEntitiesFromScope(scope, newlyClaimed);
    void encryptionRuntime.dispose().catch(() => undefined);
    throw e;
  }
}

function assertEntityClass(entity: unknown): void {
  if (
    typeof entity !== 'function' ||
    !(entity.prototype instanceof YdbBaseEntity)
  ) {
    throw new Error(
      `configureEntities(): ${(entity as any)?.name ?? String(entity)} ` +
        `is not a YdbBaseEntity subclass. ` +
        `Only entities extending YdbBaseEntity can be configured.`,
    );
  }
}
