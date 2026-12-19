import { serializeJson } from '../core/json-value.js';
import type { AadFormat } from '../encryption/aad.js';
import {
  buildAad,
  DEFAULT_AAD_FORMAT,
  toAadString,
} from '../encryption/aad.js';
import type { YdbExecutor, YdbQuery } from '../core/interfaces.js';
import { valueIdentityKey } from '../core/value-identity.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
  type EncryptedFieldMeta,
} from '../metadata/entity-metadata.js';
import { mapToYdb } from '../core/mapper.js';
import { v7 as uuidv7 } from 'uuid';
import type { FindOptions, QueryOptions } from '../core/query-options.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import {
  resolveEntityTableMetadata,
  resolveOverriddenTableName,
  TablePrefixUnsupportedError,
  validateOwnTablePrefixOverride,
} from '../core/table-names.js';
import { DEFAULT_ORM_SCOPE_NAME } from '../core/orm-scope.js';
import {
  assertOwnTablePrefixSupported,
  collectManyToManyParticipants,
  hasEntityTenantMetadata,
} from '../metadata/table-prefix-eligibility.js';
import { getEagerRelations } from '../decorators/eager.decorator.js';
import { getYdbCacheOptions } from '../decorators/cache.decorator.js';
import {
  assertValidCacheTtl,
  buildQueryCacheKey,
  type YdbQueryCacheProvider,
} from '../core/query-cache.js';
import {
  getActiveTransaction,
  getTransactionId,
  type ActiveTransactionContext,
} from '../transaction/transaction-context.js';
import { getNativeTransaction } from '../core/native-transaction.js';
import {
  queueCacheEvict,
  flushCacheEvictsForContext,
  discardCacheEvictsForContext,
} from '../core/cache-tx.js';

/** Guards hookCommitFlush so one transaction subscribes commit/rollback once. */
const flushedTxContexts = new WeakSet<object>();
import {
  BLIND_INDEX_SUFFIX,
  blindIndexColumnName,
} from '../decorators/encryption.decorator.js';
import {
  YdbEncryptionContext,
  YdbEncryptionProvider,
  YdbBlindIndexProvider,
} from '../encryption/ydb-encryption-provider.interface.js';
import {
  YDB_CREATE_DATE_KEY,
  YDB_UPDATE_DATE_KEY,
} from '../decorators/timestamp.decorator.js';
import { getLifecycleHooks } from '../decorators/lifecycle.decorator.js';
import { resolveOperationExecutor } from '../transaction/transaction-context.js';
import { getEntityRuntime } from '../entity/entity-runtime.js';
import {
  chunkInValues,
  dedupeInValues,
  MAX_IN_CLAUSE_VALUES,
  MAX_RETRIEVE_LIMIT,
  RELATION_COMPOSITE_FETCH_CHUNK,
  resolveRetrieveLimit,
  resolveRetrieveOffset,
  UNBOUNDED_RETRIEVE_LIMIT,
} from '../core/query-limits.js';
import { executeYdbQuery } from '../core/execute-query.js';
import {
  conflictInsertKeyword,
  validateInsertManyConflictOptions,
  type InsertManyConflictOptions,
  type InsertManyConflictResult,
  type PkTuple,
} from './insert-conflict.js';
import { toSafeCount } from '../core/safe-count.js';
import {
  registerQueryParamFields,
  resolveExecutorLogger,
} from '../core/query-logger.js';
import type { YdbPrimitive } from '../core/types.js';
import {
  getYdbIndexesMetadata,
  resolveIndexName,
} from '../decorators/index.decorator.js';
import {
  getYdbEnumMetadata,
  type YdbEnumMeta,
} from '../decorators/enum.decorator.js';
import type { YdbValidationProvider } from '../validation/ydb-validate.interface.js';
import { YdbEntityValidationError } from '../validation/validation-error.js';
import { YdbQueryBuilder } from '../query/query-builder.js';
import {
  buildKeysetSql,
  extractKeysetNextAfter,
  planKeyset,
  type KeysetOptions,
  type KeysetPage,
} from '../query/keyset.js';
import { parseOrderClauses } from '../query/order.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import {
  getYdbRelationsMetadata,
  resolveRelationJoinColumn,
  resolvePhysicalPrimaryKey,
  type RelationMetadata,
} from '../decorators/relation.decorators.js';
import { resolveManyToManyJoinTable } from '../relations/resolve-join-table.js';
import { assertRelationTargetScopeCompatible } from '../relations/relation-scope.js';
import {
  getPhysicalPrimaryKeys,
  getShadowJoinColumns,
  resolveRelationJoin,
  type ResolvedRelationJoin,
  type YdbRelationJoinColumn,
} from '../relations/relation-join-columns.js';
import {
  buildRelationWritePlan,
  type RelationWritePlan,
} from './relation-write.js';
import {
  getShadowValue,
  hasShadowValue,
  mergeShadowValues,
  setShadowValues,
} from './relation-shadow-store.js';
import { resolveReadProjection } from './read-projection.js';
import {
  buildPhysicalDefaultSelect,
  getPhysicalDbSchema,
  isEntityEnvelopeEnrolled,
} from './physical-columns.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
  isReservedEncryptionColumn,
} from '../encryption/envelope/columns.js';
import { decodeEnvelope } from '../encryption/envelope/codec.js';
import type { YdbEnvelopeV1 } from '../encryption/envelope/types.js';
import {
  getStoredEnvelopeState,
  setStoredEnvelopeState,
  type StoredEnvelopeState,
} from '../encryption/read/envelope-state.js';
import {
  computeEnvelopeLazyFingerprint,
  YdbEnvelopeReader,
} from '../encryption/read/envelope-read.js';
import {
  YdbEnvelopeWriter,
  type YdbEnvelopeWritePlan,
  type YdbTekLookupCache,
} from '../encryption/write/envelope-persistence.js';
import { createEncryptionKeyService } from '../encryption/keys/key-service-factory.js';
import { isTekClaimConflict } from '../encryption/keys/tek-store.js';
import { readTenantBindingComponents } from '../encryption/metadata/tenant-binding.js';
import { resolveTenantBinding } from '../encryption/metadata/tenant-binding.js';
import {
  analyzeBlindIndexPredicates,
  buildEntityDomainSearchPlan,
  buildTenantDomainSearchPlan,
  hashBlindIndexCandidates,
  type YdbBlindIndexSearchPlan,
  type YdbBlindIndexTenant,
} from '../encryption/blind-index/search.js';
import { rawTenantIdentity } from '../encryption/envelope/identity.js';
import type {
  ResolvedEntityEncryptionConfig,
  ResolvedTenantBinding,
} from '../encryption/config/effective-config.js';
import {
  YdbTenantMoveRows,
  type YdbCallerTransactionGuard,
} from '../encryption/move/tenant-move.js';
import {
  captureStoredState,
  getStoredPhysicalKey,
  getStoredPhysicalKeyRefs,
  getStoredRelationTuple,
  mergeStoredPhysicalKey,
  mergeStoredRelationTuple,
  replaceStoredState,
  cloneStoredValue,
} from './relation-stored-state.js';
import { canonicalStoredValue } from '../core/canonical-value.js';
import { canonicalPkTuple } from '../encryption/envelope/identity.js';
import {
  physicalTupleKey,
  readPhysicalKeyComponents,
  convertEnumToStorage,
} from '../relations/relation-identity.js';
import { YdbRelationError } from '../core/relation-error.js';
import { YdbEncryptionError } from '../encryption/errors.js';
import { isTransientYdbError } from '../core/retry.js';
import { YdbQueryError, type YdbQueryErrorCode } from '../core/query-error.js';
import {
  getExpressionNode,
  isYdbExpression,
  type YdbExpression,
} from '../query/expression.js';
import {
  createExpressionBinder,
  renderExpression,
  type ExpressionParamSink,
} from '../query/expression-sql.js';
import {
  collectWriteExpressionFields,
  renderWriteAssignment,
  type YdbWriteInput,
} from './write-expressions.js';
import {
  assertEnvelopePresenceAllowed,
  isPresenceOperatorObject,
  readPresenceConditions,
} from './where-presence.js';
import type { RawProjectionField } from './raw-projection.js';
import { decodeRawRows, type RawDecodeOptions } from './raw-query.js';
import { classifyProtectedSource } from './protected-sources.js';
import {
  YdbUpdateBuilder,
  type UpdateWhereExecutionInput,
  type UpdateWhereResult,
} from './update-where.js';

/**
 * Entity constructor type compatible with YdbBaseEntity.
 */
export type YdbEntityConstructor<T extends YdbBaseEntity> = {
  new (): T;
} & typeof YdbBaseEntity;

/**
 * Context for a single hydration operation: an identity guard against firing
 * afterFind twice on the same instance (see YdbEntityPersistence.hydrate).
 */
export interface HydrationContext {
  seen: WeakSet<object>;
}

/**
 * Persistence dependencies: the executor plus optional providers.
 */
export interface PersistenceDeps {
  encryptionProvider?: YdbEncryptionProvider;
  blindIndexProvider?: YdbBlindIndexProvider;
  validationProvider?: YdbValidationProvider;
  uuidGenerator?: () => string;
  /**
   * Security AAD serialization format (#165). Defaults to the safe `v2`;
   * `legacy` is intended only for a transition period (decrypting old ciphertext).
   */
  aadFormat?: AadFormat;
  /**
   * Automatic AAD format detection during decryption (#165, default true): if
   * decryption with the primary format fails, retry with the secondary one.
   * Without this, switching the default to `v2` would make rows written with
   * the old `legacy` format unreadable immediately after an upgrade. Once data
   * has been fully re-encrypted, disable it (`false`) for strict mode: format
   * failures are no longer masked, and a superficially wrong AAD throws on the
   * first exception.
   */
  aadReadFallback?: boolean;
  /**
   * @internal Prefix of the executor's ORM configuration (#315). Explicitly
   * forwarded to temporary target persistence instances so relations use the
   * caller's namespace even when the target class is not bound yet.
   */
  prefix?: string;
  /**
   * @internal Explicit own-table prefix override (#324). Replaces the
   * configured prefix and bypasses ignoreGlobalPrefix for this entity's own
   * table only; relation targets keep the configured namespace.
   */
  ownTablePrefixOverride?: string;
  /**
   * @internal Shared hydration context of one read operation.
   * Forwarded to the persistence of related entities when loading relations.
   */
  hydrationContext?: HydrationContext;
}

/**
 * Per-instance lazy-decryption state: field -> ciphertext from the DB.
 * Populated at instantiate(); cleared after decryptField().
 * A WeakMap so it neither blocks garbage collection nor shows up in
 * Object.entries/toJSON.
 */
const lazyPendingCiphertext = new WeakMap<object, Map<string, any>>();
// Authenticate the original location before reusing pending lazy ciphertext.
const lazyOriginalBindings = new WeakMap<object, Map<string, string>>();

/**
 * Binary value detector for #243. The encryption provider contract accepts
 * plaintext only as a string, so a Uint8Array/Buffer reaching updateBy() as a
 * patch value for an @YdbEncrypted field is ciphertext, not plaintext —
 * typically a pending lazy field copied from a fetched entity. save() can
 * recognise that case through instance-associated state
 * (lazyPendingCiphertext), while updateBy() receives an ordinary patch and
 * must reject the raw ciphertext before building/executing the query.
 */
function isBinaryCiphertext(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

/**
 * Returns whether the instance still has any undecrypted lazy fields.
 * Exported for toJSON() in YdbBaseEntity.
 */
export function hasLazyPendingCiphertext(instance: object): boolean {
  const pending = lazyPendingCiphertext.get(instance);
  return (pending?.size ?? 0) > 0;
}

/**
 * Returns the names of the instance's undecrypted lazy fields.
 */
export function getLazyPendingFieldNames(instance: object): string[] {
  const pending = lazyPendingCiphertext.get(instance);
  return pending ? [...pending.keys()] : [];
}

/**
 * Extended schema: entity fields plus synthetic {field}_bi columns.
 */
export function getEntityDbSchema(
  meta: YdbEntityMetadata,
): Record<string, YdbPrimitive> {
  return getPhysicalDbSchema(meta);
}

export interface WhereBuildContext {
  values: Record<string, any>;
  keys: string[];
  dbSchema: Record<string, YdbPrimitive>;
  /** Opaque parameter name -> logical field, for query logging (#168). */
  fields: Record<string, string>;
  nextParam: () => string;
  // Number of genuinely meaningful leaf predicates (#237). Bound parameters
  // are not a measure: `IS NULL` / `IS NOT NULL` produce none, while an empty
  // related filter emits SQL with no condition at all. Incremented only when a
  // leaf condition is emitted (including a related filter with a non-empty
  // inner predicate).
  effectiveConditions: number;
  /** Set when a composite related filter contributed predicates. */
  compositeFilter?: boolean;
  /** Blind-index search plan of the current WHERE (enrolled entities only). */
  blindIndex?: YdbBlindIndexSearchPlan;
}

/** Built, parameterized WHERE predicate reusable across attempts. */
interface YdbWherePredicate {
  whereClause: string;
  values: Record<string, any>;
  keys: string[];
  dbSchema: Record<string, YdbPrimitive>;
  fields: Record<string, string>;
}

/**
 * Monotonic allocator of opaque parameter names (#238): the prefix separates
 * namespaces (WHERE vs SET), the counter guarantees uniqueness. Names carry no
 * column-derived information, so no user column name can alias a parameter.
 */
function createParamAllocator(prefix: string): () => string {
  let counter = 0;
  return () => `${prefix}${counter++}`;
}

/**
 * Upper bound of concurrent encryption-provider calls during insertMany
 * preprocessing (#234). Limits the load on an asynchronous KMS/provider and
 * the retained memory to one SQL batch.
 */
export const INSERT_MANY_ENCRYPTION_CONCURRENCY = 8;

/** Attempts of a full-reload envelope update on a CAS conflict. */
const ENVELOPE_UPDATE_CAS_ATTEMPTS = 3;

/**
 * Internal signal that the CAS guard on the previous `_ydb_envelope` bytes did
 * not match: a concurrent write changed the row, so the whole reload must be
 * retried from a fresh read (contract H.1).
 */
class EnvelopeCasConflictError extends Error {
  constructor() {
    super('envelope CAS conflict');
    this.name = 'EnvelopeCasConflictError';
  }
}

/**
 * Applies an asynchronous mapper to items with a concurrency ceiling (#234).
 * The first error stops scheduling new items; already started calls are
 * awaited, then the error is rethrown.
 */
async function mapWithConcurrency<IN, OUT>(
  items: readonly IN[],
  limit: number,
  mapper: (item: IN, index: number) => Promise<OUT>,
): Promise<OUT[]> {
  const results = new Array<OUT>(items.length);
  let next = 0;
  let failed = false;
  let failure: unknown;

  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        return;
      }
    }
  };

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw failure;
  return results;
}

/**
 * Environment of building a single WHERE node.
 *
 * `forbidEncrypted` is enabled inside related predicates (#17): filtering by
 * related-entity columns is allowed only for non-encrypted columns (the blind
 * index is also forbidden — a subquery against a related table has no access
 * to the root query's hash provider and would complicate the semantics).
 */
export interface WhereBuildEnv {
  forbidEncrypted: boolean;
}

/** Internal mode flags of a WHERE build (#322). */
export interface WhereBuildMode {
  /** updateWhere single-statement preflight: no lookup SQL, no probes. */
  singleStatement?: boolean;
}

/** Rendered expression fragments and bound parameter sink for one write row. */
interface WriteExpressionPreflight {
  expressionKeys: Set<string>;
  fragments: Map<string, string>;
  sink: ExpressionParamSink | undefined;
}

/**
 * Persistence class: all CRUD operations, encryption/decryption,
 * lifecycle hooks, enum conversion, and timestamp auto-fill.
 */
export class YdbEntityPersistence<T extends YdbBaseEntity> {
  /** Per-native-transaction pending eviction state for expression writes. */
  private readonly expressionEvictionStates = new WeakMap<
    object,
    { pending: boolean; registered: boolean; discarded: boolean }
  >();

  constructor(
    public readonly entityClass: YdbEntityConstructor<T>,
    private executor: YdbExecutor | undefined,
    private readonly options: PersistenceDeps = {},
  ) {}

  /** Updates the executor (called from runtime when deps change). */
  setExecutor(executor: YdbExecutor | undefined): void {
    this.executor = executor;
  }

  private getPrefix(): string | undefined {
    if (this.options.prefix !== undefined) return this.options.prefix;
    return getEntityRuntime(this.entityClass).scope?.prefix;
  }

  private getOwnTablePrefixOverride(): string | undefined {
    return this.options.ownTablePrefixOverride;
  }

  private getLogicalMeta(): YdbEntityMetadata {
    const meta = getYdbEntityMetadata(this.entityClass);
    if (!meta) {
      throw new Error(
        `Entity ${this.entityClass.name} is not decorated with @YdbEntity. ` +
          `Add @YdbEntity('table_name') to the class and declare its columns ` +
          `via @YdbColumn/@YdbPrimaryColumn.`,
      );
    }
    return meta;
  }

  private getMeta(): YdbEntityMetadata {
    return resolveEntityTableMetadata(
      this.getLogicalMeta(),
      this.getPrefix(),
      this.getOwnTablePrefixOverride(),
    );
  }

  /**
   * @internal Returns a fresh persistence with an own-table prefix override
   * (#324), sharing the configured dependencies and validating eligibility.
   */
  withOwnTablePrefix(prefix: string): YdbEntityPersistence<T> {
    const validated = validateOwnTablePrefixOverride(prefix);
    const meta = this.getLogicalMeta();
    const participants = collectManyToManyParticipants([this.entityClass]);
    assertOwnTablePrefixSupported(this.entityClass, {
      enrolled: isEntityEnvelopeEnrolled(meta),
      tenant: hasEntityTenantMetadata(this.entityClass),
      manyToMany: participants.has(this.entityClass),
    });
    resolveOverriddenTableName(meta.tableName, validated);
    return new YdbEntityPersistence(this.entityClass, this.executor, {
      ...this.options,
      ownTablePrefixOverride: validated,
    });
  }

  private getExecutor(trx?: YdbExecutor): YdbExecutor {
    // Resolution accounts for the ambient transaction context (#98): auto-join,
    // rejecting mixing with a foreign trx, and warnings outside a transaction.
    // Settings come from the entity's owning configuration (#199).
    const db = resolveOperationExecutor(
      trx,
      this.executor,
      this.entityClass.name,
      getEntityRuntime(this.entityClass).transactions,
      // The configuration's own logger (#206): the warnOutsideTransaction warning
      // goes to the owning configuration's logger, not straight to the console.
      resolveExecutorLogger(this.executor),
    );
    if (!db) {
      throw new Error(
        `YDB executor not set for entity ${this.entityClass.name}. ` +
          `Register the entity via YdbOrmModule.forFeature([${this.entityClass.name}]) (@ycforge/ydb-orm-nestjs) ` +
          `or pass it to configureEntities([${this.entityClass.name}], { executor }) (standalone).`,
      );
    }
    return db;
  }

  private getEncryptionProvider(): YdbEncryptionProvider | undefined {
    return this.options.encryptionProvider;
  }

  /** Envelope configuration attached to this entity, if the effective mode is not legacy. */
  private getEnvelopeAttachment():
    | {
        runtime: import('../encryption/runtime/encryption-runtime.js').YdbEncryptionRuntime;
        config: import('../encryption/config/effective-config.js').ResolvedEntityEncryptionConfig;
      }
    | undefined {
    const attached = getEntityRuntime(this.entityClass).encryption;
    if (!attached) return undefined;
    return attached.config.mode === 'legacy' ? undefined : attached;
  }

  private isEnvelopeEntity(): boolean {
    return this.getEnvelopeAttachment() !== undefined;
  }

  /**
   * True when `exec` is proven to be the caller's transaction executor:
   * an explicit `{ trx }` or the active ambient transaction this operation
   * auto-joined. A non-ambient active context without `{ trx }` leaves `exec`
   * as the plain DB executor and must not be mistaken for a transaction.
   */
  private executorInCallerTransaction(
    exec: YdbExecutor,
    options?: QueryOptions,
  ): boolean {
    if (options?.trx !== undefined) return true;
    const active = getActiveTransaction();
    if (active === undefined || !active.ambient) return false;
    const identity = getTransactionId(exec);
    return (
      identity === getTransactionId(active.trx) ||
      identity === getTransactionId(active.db)
    );
  }
  /**
   * Registers a caller-owned transaction doom guard before the first write.
   * Returns undefined for ORM-owned transactions (which roll back on throw).
   */
  private createCallerTxGuard(
    db: YdbExecutor,
    options: QueryOptions | undefined,
    action: string,
  ): YdbCallerTransactionGuard | undefined {
    if (!this.executorInCallerTransaction(db, options)) return undefined;
    let doomed = false;
    let doomedFailure: unknown;
    try {
      getNativeTransaction(db).onCommit(() => {
        if (doomed) {
          throw doomedFailure instanceof Error
            ? doomedFailure
            : new Error(`${action} failed after the first write`);
        }
      });
    } catch {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `cannot guarantee atomic ${action} for ${this.entityClass.name}: ` +
          'a caller-owned transaction must expose its native commit hook',
        { entity: this.entityClass.name },
      );
    }
    return {
      doom(error: unknown): void {
        doomed = true;
        doomedFailure = error;
      },
    };
  }

  private createEnvelopeWriter(executor: YdbExecutor): YdbEnvelopeWriter {
    const attached = this.getEnvelopeAttachment();
    if (!attached) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `envelope writer requested for legacy entity ${this.entityClass.name}`,
        { entity: this.entityClass.name },
      );
    }
    const meta = this.getMeta();
    return new YdbEnvelopeWriter({
      entityClass: this.entityClass,
      meta,
      config: attached.config,
      keyService: createEncryptionKeyService(executor, attached.runtime),
      buildSupplementaryAad: (source, field) =>
        field.aadOverride ?? this.buildAAD(source, meta.aadFields),
      buildAadFields: (source) => this.buildAadFields(source, false),
    });
  }

  private createEnvelopeReader(executor: YdbExecutor): YdbEnvelopeReader {
    const attached = this.getEnvelopeAttachment();
    if (!attached) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `envelope reader requested for legacy entity ${this.entityClass.name}`,
        { entity: this.entityClass.name },
      );
    }
    const meta = this.getMeta();
    return new YdbEnvelopeReader({
      entityClass: this.entityClass,
      meta,
      config: attached.config,
      keyService: createEncryptionKeyService(executor, attached.runtime),
      supplementaryAad: (source, field, storage) =>
        field.aadOverride ??
        buildAad(
          meta.aadFields,
          (name) => {
            const value = source[name];
            return value === undefined || value === null
              ? value
              : storage
                ? this.canonicalStorageKeyValue(name, value)
                : this.canonicalKeyValue(name, value);
          },
          this.options.aadFormat ?? DEFAULT_AAD_FORMAT,
        ),
      aadFields: (source, storage) => this.buildAadFields(source, storage),
    });
  }

  private buildAadFields(
    source: Record<string, any>,
    storage: boolean,
  ): Record<string, string> {
    const meta = this.getMeta();
    const values: Record<string, string> = {};
    for (const name of meta.aadFields) {
      const value = source[name];
      if (value === undefined || value === null) continue;
      values[name] = storage
        ? this.canonicalStorageKeyValue(name, value)
        : this.canonicalKeyValue(name, value);
    }
    return values;
  }

  private getBlindIndexProvider(): YdbBlindIndexProvider | undefined {
    return this.options.blindIndexProvider;
  }

  private getValidationProvider(): YdbValidationProvider | undefined {
    return this.options.validationProvider;
  }

  private requireEncryptionProvider(): YdbEncryptionProvider {
    const provider = this.getEncryptionProvider();
    if (!provider) {
      throw new Error(
        `Encryption provider is not configured for entity ${this.entityClass.name} ` +
          `but it has @YdbEncrypted fields. Pass "encryptionProvider" ` +
          `in configureEntities() options or YdbOrmModule.forRootAsync() opts (@ycforge/ydb-orm-nestjs).`,
      );
    }
    return provider;
  }

  private requireBlindIndexProvider(): YdbBlindIndexProvider {
    const provider = this.getBlindIndexProvider();
    if (!provider) {
      throw new Error(
        `Blind index provider is not configured for entity ${this.entityClass.name} ` +
          `but it has @YdbEncrypted({ blindIndex: true }) fields. ` +
          `Pass "blindIndexProvider" in configureEntities() options ` +
          `or configureEntities().`,
      );
    }
    return provider;
  }

  private generateUuid(): string {
    return this.options.uuidGenerator?.() ?? uuidv7();
  }

  private getCreateDateColumn(): string | undefined {
    return Reflect.getMetadata(YDB_CREATE_DATE_KEY, this.entityClass) as
      string | undefined;
  }

  private getUpdateDateColumn(): string | undefined {
    return Reflect.getMetadata(YDB_UPDATE_DATE_KEY, this.entityClass) as
      string | undefined;
  }

  private knownFields(meta: YdbEntityMetadata): string {
    return Object.keys(getEntityDbSchema(meta)).join(', ');
  }

  private validateSelectFields(
    select: string[] | undefined,
    meta: YdbEntityMetadata,
  ): void {
    if (!select?.length) return;
    const dbSchema = getEntityDbSchema(meta);
    for (const field of select) {
      if (isReservedEncryptionColumn(field)) {
        throw new Error(
          `Reserved encryption column "${field}" cannot be used in select on entity ${this.entityClass.name}: ` +
            `the "_ydb_*" namespace is managed by the ORM.`,
        );
      }
      if (!Object.hasOwn(dbSchema, field)) {
        throw new Error(
          `Unknown field in select: "${field}" on entity ${this.entityClass.name}. ` +
            `Known fields: ${this.knownFields(meta)}. ` +
            `Check for a typo in the property name.`,
        );
      }
    }
  }

  /**
   * Returns the entity's physical PK fields: declared components first, then
   * relation-owned shadow components. Throws if the resolved physical PK is
   * empty (neither a declared key nor a `{ primary: true }` relation).
   */
  getPkFields(meta: YdbEntityMetadata): string[] {
    const physical = [...getPhysicalPrimaryKeys(meta)];
    if (physical.length === 0) {
      throw new Error(
        `Entity ${this.entityClass.name} must declare at least one primary key via @YdbPrimaryColumn or a primary relation`,
      );
    }
    return physical;
  }

  /**
   * Verifies that every declared PK component is set and returns a physical
   * key filter. Declared components keep the legacy error text; missing
   * shadow PK components raise RELATION_VALUE_REQUIRED with the relation name.
   */
  requirePkValues(
    meta: YdbEntityMetadata,
    source: Record<string, any>,
    action: string,
  ): Record<string, any> {
    return this.resolveKeyValues(meta, source, action);
  }

  /**
   * Resolves and validates the complete physical key and returns its stored
   * representation for SQL binding and eviction.
   */
  private resolveKeyValues(
    meta: YdbEntityMetadata,
    source: Record<string, any>,
    action: string,
  ): Record<string, any> {
    const components = readPhysicalKeyComponents(this.entityClass, source);
    const byField = new Map(
      components.map((component) => [component.field, component]),
    );
    const declaredMissing = meta.primaryKeys.filter((field) => {
      const component = byField.get(field);
      return (
        !component ||
        !component.present ||
        component.value === undefined ||
        component.value === null
      );
    });
    if (declaredMissing.length) {
      throw new Error(
        `Cannot ${action} ${this.entityClass.name}: primary key field(s) ${declaredMissing
          .map((field) => `"${field}"`)
          .join(', ')} must be set`,
      );
    }
    const shadowMissing = components.filter(
      (component) =>
        component.shadow &&
        (!component.present ||
          component.value === undefined ||
          component.value === null),
    );
    if (shadowMissing.length) {
      throw new YdbRelationError(
        'RELATION_VALUE_REQUIRED',
        `${this.entityClass.name}: primary relation component(s) ${shadowMissing
          .map(
            (component) =>
              `"${component.field}"${component.relationProperty ? ` of "${component.relationProperty}"` : ''}`,
          )
          .join(', ')} are not supplied`,
      );
    }

    const stored: Record<string, any> = {};
    for (const field of meta.primaryKeys) {
      const component = byField.get(field);
      stored[field] = component?.stored ?? source[field];
    }
    for (const component of components) {
      if (!component.shadow) continue;
      stored[component.field] = component.stored;
    }
    return stored;
  }

  /**
   * Canonical identity of an ENTITY-FACING value (WHERE input, AAD field on
   * the entity). Numeric enum input is a label, never an already-stored
   * ordinal: it is converted to storage before canonicalization.
   */
  private canonicalKeyValue(field: string, value: unknown): string {
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);
    const enumeration = getYdbEnumMetadata(this.entityClass).find(
      (item) => item.propertyKey === field,
    );
    return canonicalStoredValue(
      dbSchema[field],
      this.convertEnumOut(value, enumeration),
    );
  }

  /**
   * Canonical identity of an already-STORED value (prepared physical key,
   * hydrated row). No enum label interpretation is applied.
   */
  private canonicalStorageKeyValue(field: string, value: unknown): string {
    const dbSchema = getEntityDbSchema(this.getMeta());
    return canonicalStoredValue(dbSchema[field], value);
  }

  /** Canonical `pk:v1` tuple of a raw row, using storage representations. */
  private storagePkValue(
    meta: YdbEntityMetadata,
    row: Record<string, any>,
  ): string | undefined {
    const dbSchema = getEntityDbSchema(meta);
    const fields = this.getPkFields(meta);
    if (
      fields.some((field) => row[field] === undefined || row[field] === null)
    ) {
      return undefined;
    }
    return JSON.stringify([
      'pk:v1',
      fields.map((field) => [
        field,
        dbSchema[field],
        this.canonicalStorageKeyValue(field, row[field]),
      ]),
    ]);
  }

  /**
   * Canonical complete physical PK tuple: declared and shadow components, in
   * physical order. Missing components never yield a partial identity.
   */
  pkValueForContext(
    meta: YdbEntityMetadata,
    source: Record<string, any>,
    override?: Record<string, unknown>,
  ): string | undefined {
    const dbSchema = getEntityDbSchema(meta);
    if (override !== undefined) {
      const fields = this.getPkFields(meta);
      if (fields.some((field) => override[field] === undefined)) {
        return undefined;
      }
      return JSON.stringify([
        'pk:v1',
        fields.map((field) => [
          field,
          dbSchema[field],
          this.canonicalStorageKeyValue(field, override[field]),
        ]),
      ]);
    }
    const components = readPhysicalKeyComponents(
      meta.target as typeof YdbBaseEntity,
      source,
    );
    if (
      components.length === 0 ||
      components.some(
        (component) =>
          !component.present ||
          component.value === undefined ||
          component.value === null,
      )
    ) {
      return undefined;
    }
    return JSON.stringify([
      'pk:v1',
      components.map((component) => [
        component.field,
        component.type,
        canonicalStoredValue(component.type, component.stored),
      ]),
    ]);
  }

  private convertEnumOut(value: any, enumMeta: YdbEnumMeta | undefined): any {
    if (!enumMeta || value === null || value === undefined) return value;
    const str = String(value);
    if (!enumMeta.values.includes(str)) {
      throw new Error(
        `Invalid enum value "${value}" for field "${enumMeta.propertyKey}". Allowed: ${enumMeta.values.join(', ')}`,
      );
    }
    return enumMeta.storage === 'Int32' ? enumMeta.values.indexOf(str) : str;
  }

  private convertEnumIn(value: any, enumMeta: YdbEnumMeta | undefined): any {
    if (!enumMeta || value === null || value === undefined) return value;
    if (enumMeta.storage === 'Int32') {
      const index = Number(value);
      if (
        Number.isInteger(index) &&
        index >= 0 &&
        index < enumMeta.values.length
      ) {
        return enumMeta.values[index];
      }
      return value;
    }
    return value;
  }

  private convertJsonOut(key: string, value: any): any {
    if (value === null || value === undefined) return value;
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);
    const dbType = dbSchema[key];
    if (
      meta.jsonColumns.includes(key) ||
      dbType === 'Json' ||
      dbType === 'JsonDocument'
    ) {
      return dbType === 'Json' || dbType === 'JsonDocument'
        ? value
        : serializeJson(value);
    }
    return value;
  }

  private convertJsonIn(key: string, value: any): any {
    if (value === null || value === undefined) return value;
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);
    const dbType = dbSchema[key];
    if (dbType === 'Json' || dbType === 'JsonDocument') return value;
    if (meta.jsonColumns.includes(key)) {
      return typeof value === 'string' ? JSON.parse(value) : value;
    }
    return value;
  }

  /**
   * Field-keyed binding for write paths (insert/update): one traversal in the
   * exact emitted column order. Planned relation values are already storage-
   * normalized; ordinary columns apply enum/JSON conversion.
   */
  private bindWriteParams(
    query: any,
    data: Record<string, any>,
    keys: readonly string[],
    relationValues: ReadonlyMap<string, unknown>,
    dbSchema: Record<string, YdbPrimitive>,
  ): void {
    const enums = getYdbEnumMetadata(this.entityClass);
    for (const key of keys) {
      const type = dbSchema[key];
      if (!type) throw new Error(`No schema for field: ${key}`);
      if (relationValues.has(key)) {
        query.parameter(key, mapToYdb(type, relationValues.get(key), key));
        continue;
      }
      let value = data[key];
      const enumMeta = enums.find((e) => e.propertyKey === key);
      value = this.convertEnumOut(value, enumMeta);
      value = this.convertJsonOut(key, value);
      query.parameter(key, mapToYdb(type, value, key));
    }
  }

  /**
   * Binds already-normalized parameters (WHERE/SET) by opaque name (#238):
   * enum/JSON conversion happened at build time against the owning field, so
   * only the stored YDB type is applied here. Re-deriving the conversion from
   * the opaque key would let a column literally named `w0`/`s0` hijack the
   * lookup (wrong enum/JSON handling or a silently wrong value).
   */
  private bindNormalizedParams(
    query: any,
    data: Record<string, any>,
    keys: string[],
    dbSchema: Record<string, YdbPrimitive>,
    fields?: Record<string, string>,
  ): void {
    if (fields) registerQueryParamFields(query as object, fields);
    for (const k of keys) {
      const type = dbSchema[k];
      if (!type) throw new Error(`No schema for parameter: ${k}`);
      query.parameter(k, mapToYdb(type, data[k], fields?.[k]));
    }
  }

  private requireEncryptionPk(
    meta: YdbEntityMetadata,
    source: Record<string, any>,
    override?: Record<string, unknown>,
  ): string {
    const value = this.pkValueForContext(meta, source, override);
    if (value === undefined)
      throw new Error(
        `Encryption on ${meta.tableName} requires the complete primary key.`,
      );
    return value;
  }

  private lazyBinding(
    meta: YdbEntityMetadata,
    entity: Record<string, any>,
    field: EncryptedFieldMeta,
    physicalKey?: Record<string, unknown>,
  ): string {
    const stored = getStoredEnvelopeState(entity);
    const attached = getEntityRuntime(this.entityClass).encryption;
    if (
      stored?.scheme !== null &&
      stored?.scheme !== undefined &&
      attached !== undefined &&
      attached.config.mode !== 'legacy'
    ) {
      const pk = this.pkValueForContext(meta, entity, physicalKey);
      if (pk === undefined) {
        throw new Error(
          `Cannot use lazy encrypted field "${field.propertyKey}" without the complete live primary key. Restore the original key before decrypting or saving.`,
        );
      }
      const tenant = this.tenantTupleForGuard(entity);
      const entry = stored.envelope?.fields[field.propertyKey];
      return computeEnvelopeLazyFingerprint({
        mode: stored.scheme,
        format: stored.envelope?.format ?? 'unknown',
        entityPkValue: pk,
        ...(tenant?.primaryKeyValue !== undefined
          ? { tenantPkValue: tenant.primaryKeyValue }
          : {}),
        fieldName: field.propertyKey,
        providerId: entry?.providerId ?? '',
        key: entry?.key ?? { kind: 'eek', eekId: '', eekVersion: '' },
        supplementaryAad:
          field.aadOverride ?? this.buildAAD(entity, meta.aadFields),
      });
    }
    const pk = this.pkValueForContext(meta, entity, physicalKey);
    if (pk === undefined)
      throw new Error(
        `Encrypted field "${field.propertyKey}" requires the complete primary key.`,
      );
    return JSON.stringify([
      meta.tableName,
      field.propertyKey,
      pk,
      field.aadOverride ?? this.buildAAD(entity, meta.aadFields),
    ]);
  }

  /** True when an envelope update changes the row's tenant identity. */
  private isEnvelopeTenantMove(
    entity: Record<string, any>,
    stored: StoredEnvelopeState | undefined,
  ): boolean {
    if (!stored || stored.tenantPkValue === undefined) return false;
    const current = this.tenantTupleForGuard(entity);
    return (
      current !== undefined && current.primaryKeyValue !== stored.tenantPkValue
    );
  }

  /** Tenant tuple of an instance for envelope lazy-binding guards. */
  private tenantTupleForGuard(
    entity: Record<string, any>,
  ): { name: string; primaryKeyValue: string } | undefined {
    const attached = getEntityRuntime(this.entityClass).encryption;
    const binding =
      attached?.config.tenantBinding ??
      (() => {
        try {
          return resolveTenantBinding(this.entityClass);
        } catch {
          return undefined;
        }
      })();
    if (!binding) return undefined;
    try {
      const values = readTenantBindingComponents(this.entityClass, entity);
      if (!values) return undefined;
      return {
        name: binding.descriptor.name,
        primaryKeyValue: canonicalPkTuple(
          binding.columns.map((column) => ({
            property: column.property,
            type: column.type,
          })),
          values.stored,
        ),
      };
    } catch {
      return undefined;
    }
  }

  private buildAAD(
    entity: Record<string, any>,
    aadFieldNames: string[],
  ): string {
    return buildAad(
      aadFieldNames,
      (name) =>
        entity[name] === undefined || entity[name] === null
          ? entity[name]
          : this.canonicalKeyValue(name, entity[name]),
      this.options.aadFormat ?? DEFAULT_AAD_FORMAT,
    );
  }

  /**
   * Decrypts a field with a safe AAD format transition (#165).
   *
   * The primary format comes from `buildAAD` (the `aadFormat` configuration).
   * If decryption with the primary format fails and `aadReadFallback` is
   * enabled (default true), a second attempt is made with the other format:
   * legacy rows written before v2 was introduced stay readable right after an
   * upgrade (the default switched to v2 while the DB data is still old). Fields
   * with `aadOverride` are format-independent, so a fallback is pointless and
   * only a single call is made.
   *
   * If BOTH formats fail, the error of the FIRST (configured) format is
   * returned: a double failure means not "format mismatch" but corrupted
   * ciphertext or a wrong context, so it must fail deterministically.
   */
  private async decryptWithAadFallback(
    provider: YdbEncryptionProvider,
    ciphertext: Uint8Array,
    aadOverride: string | undefined,
    names: readonly string[],
    valueOf: (name: string) => unknown,
    context: YdbEncryptionContext,
    storageValues = false,
  ): Promise<string> {
    const format = this.options.aadFormat ?? DEFAULT_AAD_FORMAT;
    const normalized = (name: string) => {
      const value = valueOf(name);
      return value === undefined || value === null
        ? value
        : storageValues
          ? this.canonicalStorageKeyValue(name, value)
          : this.canonicalKeyValue(name, value);
    };
    const primary = aadOverride ?? buildAad(names, normalized, format);
    try {
      return await provider.decrypt(ciphertext, primary, context);
    } catch (primaryError) {
      const fallbackEnabled = this.options.aadReadFallback ?? true;
      if (aadOverride || !fallbackEnabled) throw primaryError;
      const secondary = format === 'v2' ? 'legacy' : 'v2';
      const fallback = buildAad(names, normalized, secondary);
      try {
        return await provider.decrypt(ciphertext, fallback, context);
      } catch {
        throw primaryError;
      }
    }
  }

  /**
   * Returns a copy of the entity with encrypted fields and _bi columns.
   * The source object is not mutated: it must keep the plaintext, otherwise a
   * repeated save() would re-encrypt the ciphertext.
   * Not encrypted: undefined (the column is omitted) and null (the column is
   * cleared). An explicit null additionally clears the blind index
   * ({field}_bi = null, #175): otherwise the old hash would remain in the row
   * and a lookup of the previous plaintext would return the cleared record.
   *
   * Lazy fields: if the instance came from the DB and the field is unchanged
   * (it still holds ciphertext), it is passed through as-is — no re-encryption
   * or blind-index recalculation is needed. If the user assigned a new value,
   * it is encrypted like regular plaintext.
   */
  async encryptEntity(
    entity: Record<string, any>,
    source?: object,
    physicalKey?: Record<string, unknown>,
    aadSource?: Record<string, any>,
    lazyFields?: ReadonlySet<string>,
  ): Promise<Record<string, any>> {
    const meta = this.getMeta();
    if (!meta.encryptedFields.length) return entity;

    if (this.isEnvelopeEntity()) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `envelope-encrypted entity ${this.entityClass.name} cannot use the legacy ` +
          `encryptEntity path; insert uses the envelope write facade and other write ` +
          `paths are rejected until WS3b`,
        { entity: this.entityClass.name },
      );
    }

    const encryptionProvider = this.requireEncryptionProvider();
    // AAD inputs come from the prepared snapshot, which may carry captured FK
    // values that are not part of the effective SET list (I4).
    const aadEntity = aadSource ?? entity;

    const baseContext: YdbEncryptionContext = {
      entityName: this.entityClass.name,
      tableName: meta.tableName,
      fieldName: '',
      primaryKeyValue: this.requireEncryptionPk(meta, entity, physicalKey),
      aadFields: {},
    };

    const aadFields: Record<string, string> = {};
    for (const aadName of meta.aadFields) {
      const av = aadEntity[aadName];
      if (av !== undefined && av !== null)
        aadFields[aadName] = this.canonicalKeyValue(aadName, av);
    }

    const pendingLazy = source ? lazyPendingCiphertext.get(source) : undefined;

    const encrypted = { ...entity };
    for (const ef of meta.encryptedFields) {
      const value = entity[ef.propertyKey];
      // undefined — the field is not set, so the column is absent from the
      // result entirely (write paths filter by `!== undefined`). Omission, not clearing.
      if (value === undefined) continue;

      const lazyPassThrough =
        lazyFields !== undefined
          ? lazyFields.has(ef.propertyKey)
          : pendingLazy?.get(ef.propertyKey) === value;
      if (ef.lazy && lazyPassThrough) {
        const original = source
          ? lazyOriginalBindings.get(source)?.get(ef.propertyKey)
          : undefined;
        if (original !== this.lazyBinding(meta, aadEntity, ef, physicalKey)) {
          throw new Error(
            `Cannot save lazy encrypted field "${ef.propertyKey}" after changing its primary key or AAD. Decrypt it before changing the binding.`,
          );
        }
        encrypted[ef.propertyKey] = value;
        continue;
      }

      // Explicit null — clearing: the ciphertext (already null in the spread)
      // AND the blind index (#175). Otherwise the old hash in {field}_bi would
      // remain and a lookup of the previous plaintext would return the cleared row.
      if (value === null) {
        if (ef.blindIndex) {
          encrypted[blindIndexColumnName(ef.propertyKey)] = null;
        }
        continue;
      }

      const aad = ef.aadOverride ?? this.buildAAD(aadEntity, meta.aadFields);
      const context: YdbEncryptionContext = {
        ...baseContext,
        fieldName: ef.propertyKey,
        aadFields,
      };

      encrypted[ef.propertyKey] = await encryptionProvider.encrypt(
        String(value),
        aad,
        context,
      );

      if (ef.blindIndex) {
        const provider = this.requireBlindIndexProvider();
        encrypted[blindIndexColumnName(ef.propertyKey)] = await provider.hash(
          String(value),
          {
            ...baseContext,
            fieldName: ef.propertyKey,
          },
        );
      }
    }
    return encrypted;
  }

  /** Decrypts fields in a query result. Null/undefined and lazy fields are skipped. */
  async decryptResult(
    result: Record<string, any> | Record<string, any>[] | null,
    options?: QueryOptions,
  ): Promise<void> {
    if (!result) return;
    const rows: Record<string, any>[] = Array.isArray(result)
      ? result
      : [result];

    const meta = this.getMeta();
    if (!meta.encryptedFields.length) return;
    const envelope = this.getEnvelopeAttachment();
    const encryptionProvider = this.getEncryptionProvider();
    if (!envelope && !encryptionProvider) return;

    const reader = envelope
      ? this.createEnvelopeReader(this.getExecutor(options?.trx))
      : undefined;

    for (const row of rows) {
      const scheme = row[ENVELOPE_SCHEME_COLUMN];
      const isEnvelopeRow = scheme !== null && scheme !== undefined;

      if (!isEnvelopeRow) {
        if (envelope) {
          if (!envelope.config.legacy.readFallback || !encryptionProvider) {
            throw new YdbEncryptionError(
              'ENCRYPTION_LEGACY_DISABLED',
              `row of ${this.entityClass.name} has no envelope (Legacy ciphertext) and ` +
                `legacy.readFallback is disabled or has no provider`,
              { entity: this.entityClass.name },
            );
          }
        }
        if (!encryptionProvider) continue;
        await this.decryptLegacyRowInPlace(row, encryptionProvider, false);
        continue;
      }

      if (!reader) {
        throw new YdbEncryptionError(
          'ENCRYPTION_MODE_INVALID',
          `row of ${this.entityClass.name} carries an envelope but the effective ` +
            `encryption mode is legacy`,
          { entity: this.entityClass.name },
        );
      }
      await reader.decryptRow(row, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    }
  }

  /**
   * Decrypts every encrypted field of a DB-fidelity row through the legacy
   * provider. `includeLazy` also decrypts lazy fields, which is required when a
   * Legacy row is converted to an envelope mode (spec §11.4).
   */
  private async decryptLegacyRowInPlace(
    row: Record<string, any>,
    provider: YdbEncryptionProvider,
    includeLazy: boolean,
  ): Promise<void> {
    const meta = this.getMeta();
    const aadFields: Record<string, string> = {};
    for (const aadName of meta.aadFields) {
      const av = row[aadName];
      if (av !== undefined && av !== null)
        aadFields[aadName] = this.canonicalStorageKeyValue(aadName, av);
    }

    // Row values are storage representations: build the PK override from the
    // physical fields so no entity-label conversion is applied.
    const physicalKey: Record<string, unknown> = {};
    for (const field of this.getPkFields(meta)) {
      if (Object.hasOwn(row, field)) physicalKey[field] = row[field];
    }

    for (const ef of meta.encryptedFields) {
      if (ef.lazy && !includeLazy) continue;
      const ct = row[ef.propertyKey];
      if (ct === null || ct === undefined) continue;
      row[ef.propertyKey] = await this.decryptWithAadFallback(
        provider,
        ct as Uint8Array,
        ef.aadOverride,
        meta.aadFields,
        (name) => row[name],
        {
          entityName: this.entityClass.name,
          tableName: meta.tableName,
          fieldName: ef.propertyKey,
          primaryKeyValue: this.requireEncryptionPk(meta, row, physicalKey),
          aadFields,
        },
        true,
      );
    }
  }

  /**
   * Validates a static JsonPath argument for $jsonExists/$jsonValue.
   *
   * YQL forbids parameters in the JsonPath position ("must be explicitly
   * specified with a string literal"), so the path is interpolated into the
   * query text as a literal. To keep that interpolation injection-proof, the
   * path is validated against a strict whitelist grammar and may only contain
   * segments: `.prop`, `.*`, `[N]`, `[*]`.
   */
  private validateJsonPath(path: string, op: string, field: string): string {
    if (typeof path !== 'string' || path.length === 0 || path[0] !== '$') {
      throw new Error(
        `Operator "${op}" on field "${field}" requires a JsonPath starting with "$" and non-empty, got ${JSON.stringify(path)}.`,
      );
    }
    let rest = path.slice(1);
    const segmentRe = /^(?:\.([A-Za-z_][A-Za-z0-9_]*)|\.\*|\[(?:\*|\d+)\])/;
    while (rest.length > 0) {
      const match = segmentRe.exec(rest);
      if (!match) {
        throw new Error(
          `Operator "${op}" on field "${field}": invalid JsonPath segment in ${JSON.stringify(path)} — ` +
            `allowed after "$": ".prop", ".*", "[digit]", "[*]" — filters, functions, quotes and like_regex are not allowed.`,
        );
      }
      rest = rest.slice(match[0].length);
    }
    return path;
  }

  /**
   * Returns whether the key is a logical WHERE combinator.
   */
  private isLogicalKey(key: string): boolean {
    return key === '$and' || key === '$or';
  }

  /**
   * Returns whether the value is an operator object (at least one key starts with $).
   */
  private isOperatorObject(value: unknown): value is Record<string, any> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const keys = Object.keys(value);
    return keys.some((k) => k.startsWith('$'));
  }

  /**
   * Normalizes a value for WHERE: enum conversion, JSON serialization.
   */
  private normalizeWhereValue(field: string, value: any): any {
    if (value === null || value === undefined) return value;
    const enums = getYdbEnumMetadata(this.entityClass);
    const enumMeta = enums.find((e) => e.propertyKey === field);
    let converted = this.convertEnumOut(value, enumMeta);
    converted = this.convertJsonOut(field, converted);
    return converted;
  }

  /**
   * Extracts a unique scalar for an AAD field from a where predicate (#166).
   * Only a direct scalar equality or { $eq: scalar } is allowed. Anything that
   * does not select exactly one instance ($in, $between, ranges, $ne, $like,
   * logical groups, arrays, null) is rejected before the query: a record is
   * encrypted with a single AAD, while on read the AAD context differs per row
   * — decryption would return garbage or fail.
   */
  private extractUniqueAadValue(
    field: string,
    raw: unknown,
  ): { value: string; rawValue: unknown } | null {
    if (raw === null || raw === undefined) return null;
    let operand = raw;
    if (this.isOperatorObject(raw)) {
      const opKeys = Object.keys(raw).filter((k) => k.startsWith('$'));
      if (opKeys.length === 1 && '$eq' in raw) {
        operand = raw.$eq;
      } else {
        throw new Error(
          `updateBy() on ${this.entityClass.name} cannot resolve a unique AAD predicate ` +
            `for field "${field}": expected a direct scalar equality or { $eq: value }, ` +
            `got ${this.formatWhereValue(raw)}`,
        );
      }
    }
    if (Array.isArray(operand) || operand === null || operand === undefined) {
      throw new Error(
        `updateBy() on ${this.entityClass.name} cannot resolve a unique AAD predicate ` +
          `for field "${field}": expected a direct scalar equality or { $eq: value }, ` +
          `got ${this.formatWhereValue(raw)}`,
      );
    }
    return { value: toAadString(operand), rawValue: operand };
  }

  private formatWhereValue(value: unknown): string {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  /**
   * Returns the legacy blind index hash for an encrypted field. Enrolled
   * entities resolve candidates through `hashBlindIndexCandidates` instead
   * (spec §13.2/§13.3, contract H.3/H.4).
   */
  private async hashBlindIndexForWhere(field: string, value: string) {
    const provider = this.getBlindIndexProvider();
    if (!provider) {
      throw new Error(
        `Blind index provider is not configured for entity ${this.entityClass.name} ` +
          `but it has @YdbEncrypted({ blindIndex: true }) fields. ` +
          `Pass "blindIndexProvider" in configureEntities() options ` +
          `or configureEntities().`,
      );
    }
    const meta = this.getMeta();
    return provider.hash(String(value), {
      entityName: this.entityClass.name,
      tableName: meta.tableName,
      fieldName: field,
      primaryKeyValue: undefined,
      aadFields: {},
    });
  }

  /**
   * Resolves the tenant/domain/provider plan of a blind-index search
   * (spec §13.2, contract H.4). Returns undefined when the predicate has no
   * blind-index leaf, so ordinary reads keep their exact SQL.
   *
   * Tenant resolution order: fixed tenant FK values in `where`, then a
   * projection SELECT by a complete entity PK, else
   * `ENCRYPTION_TENANT_UNRESOLVED` before any mutation/read.
   */
  private async resolveBlindIndexSearchPlan(
    where: Record<string, any>,
    options?: QueryOptions,
    mode?: WhereBuildMode,
  ): Promise<YdbBlindIndexSearchPlan | undefined> {
    const envelope = this.getEnvelopeAttachment();
    if (!envelope) return undefined;
    const meta = this.getMeta();
    if (!meta.encryptedFields.some((field) => field.blindIndex))
      return undefined;

    const config = envelope.config;
    const binding = config.tenantBinding;
    const analysis = analyzeBlindIndexPredicates(meta, binding, where);
    if (!analysis.present) return undefined;

    if (analysis.crossTenant) {
      throw new YdbEncryptionError(
        'ENCRYPTION_TENANT_UNRESOLVED',
        `cross-tenant search is not supported for ${this.entityClass.name}: ` +
          `narrow the predicate to a single fixed tenant`,
        { entity: this.entityClass.name },
      );
    }

    if (config.mode === 'per-entity') {
      return buildEntityDomainSearchPlan({
        entityName: this.entityClass.name,
        tableName: meta.tableName,
        config,
      });
    }

    // Every blind-index leaf must agree on one tenant. A leaf without a fixed
    // tenant (e.g. one unfixed `$or` branch) cannot borrow another branch's
    // domain: either a complete entity PK identifies the single row, or the
    // search is rejected.
    let tenant: YdbBlindIndexTenant | undefined;
    if (!analysis.unresolved && analysis.tenants.length === 1) {
      tenant = analysis.tenants[0];
    } else {
      if (mode?.singleStatement) {
        const complete = this.singleStatementCompletePkOperands(meta, where);
        if (complete) {
          throw new YdbQueryError(
            'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
            `updateWhere() on ${this.entityClass.name} requires a pre-read to resolve the blind-index tenant of this predicate`,
          );
        }
        throw new YdbEncryptionError(
          'ENCRYPTION_TENANT_UNRESOLVED',
          `blind-index search on ${this.entityClass.name} requires every ` +
            `predicate to share one fixed tenant, or the complete entity ` +
            `primary key to be fixed`,
          { entity: this.entityClass.name },
        );
      }
      const operands = this.fullPkOperands(meta, where);
      if (!operands) {
        throw new YdbEncryptionError(
          'ENCRYPTION_TENANT_UNRESOLVED',
          `blind-index search on ${this.entityClass.name} requires every ` +
            `predicate to share one fixed tenant, or the complete entity ` +
            `primary key to be fixed`,
          { entity: this.entityClass.name },
        );
      }
      tenant = await this.selectTenantByPk(operands, options);
      if (!tenant) {
        throw new YdbEncryptionError(
          'ENCRYPTION_TENANT_UNRESOLVED',
          `blind-index search on ${this.entityClass.name} could not resolve the ` +
            `tenant of the primary key (row not found)`,
          { entity: this.entityClass.name },
        );
      }
    }

    return buildTenantDomainSearchPlan({
      entityName: this.entityClass.name,
      tableName: meta.tableName,
      tenant,
      config,
    });
  }

  /** Projection SELECT of the tenant columns by a complete entity PK. */
  private async selectTenantByPk(
    operands: ReadonlyArray<{ field: string; value: unknown }>,
    options?: QueryOptions,
  ): Promise<YdbBlindIndexTenant | undefined> {
    const meta = this.getMeta();
    const envelope = this.getEnvelopeAttachment();
    const binding =
      envelope?.config.tenantBinding ?? resolveTenantBinding(this.entityClass);
    if (!binding) return undefined;
    const exec = this.getExecutor(options?.trx);
    const dbSchema = getEntityDbSchema(meta);
    const projection = [
      ...operands.map((operand) => quoteIdentifier(operand.field)),
      ...binding.columns.map((column) => quoteIdentifier(column.column)),
    ];
    const where = operands
      .map((operand, index) => `${quoteIdentifier(operand.field)} = $t${index}`)
      .join(' AND ');
    const sql =
      `SELECT ${projection.join(', ')} FROM ${quoteIdentifier(meta.tableName)} ` +
      `WHERE ${where} LIMIT 1`;
    const query = exec([sql] as unknown as TemplateStringsArray);
    operands.forEach((operand, index) => {
      query.parameter(
        `t${index}`,
        mapToYdb(
          dbSchema[operand.field],
          this.normalizeWhereValue(operand.field, operand.value),
          operand.field,
        ),
      );
    });
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    const row = rows[0]?.[0];
    if (!row) return undefined;
    const raw = rawTenantIdentity(binding, row);
    if (!raw) return undefined;
    return { name: raw.name, primaryKeyValue: raw.primaryKeyValue };
  }

  /**
   * Recursively builds the SQL condition for a single field.
   */
  private async buildFieldCondition(
    field: string,
    value: any,
    ctx: WhereBuildContext,
    env: WhereBuildEnv,
  ): Promise<string | undefined> {
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);

    if (isReservedEncryptionColumn(field)) {
      throw new Error(
        `Reserved encryption column "${field}" cannot be used in WHERE on entity ${this.entityClass.name}: ` +
          `the "_ydb_*" namespace is managed by the ORM.`,
      );
    }

    if (!Object.hasOwn(dbSchema, field)) {
      throw new Error(
        `Unknown field in WHERE: "${field}" on entity ${this.entityClass.name}. ` +
          `Known fields: ${this.knownFields(meta)}. ` +
          `Check for a typo in the property name.`,
      );
    }

    // Synthetic {field}_bi columns are forbidden in related predicates (#17):
    // they are a derived value of an encrypted field, not a standalone column.
    if (env.forbidEncrypted && isSyntheticColumn(meta, field)) {
      throw new Error(
        `Cannot filter related entity ${this.entityClass.name} by blind index column "${field}": ` +
          `encrypted columns (including their blind indexes) are not allowed in related filters (#17).`,
      );
    }

    const ef = meta.encryptedFields.find((e) => e.propertyKey === field);
    const fieldType = dbSchema[field];

    // Encrypted fields are searchable only via their blind index (equality).
    if (ef) {
      // Inside related predicates encrypted fields are entirely forbidden (#17).
      if (env.forbidEncrypted) {
        throw new Error(
          `Cannot filter related entity ${this.entityClass.name} by encrypted field "${field}": ` +
            `related-column filters support only non-encrypted columns (#17).`,
        );
      }
      if (
        isYdbExpression(value) ||
        (this.isOperatorObject(value) &&
          Object.values(value).some(
            (item) =>
              isYdbExpression(item) ||
              (Array.isArray(item) && item.some(isYdbExpression)),
          ))
      ) {
        throw new YdbQueryError(
          'EXPRESSION_ENCRYPTED_FIELD',
          `Encrypted field "${field}" on entity ${this.entityClass.name} cannot be used with expressions`,
        );
      }
      if (isPresenceOperatorObject(value)) {
        if (isEntityEnvelopeEnrolled(meta)) {
          throw new YdbQueryError(
            'EXPRESSION_ENCRYPTED_FIELD',
            `Presence predicates on encrypted field "${field}" are not supported for envelope-enrolled entity ${this.entityClass.name}`,
          );
        }
        const conditions = readPresenceConditions(
          field,
          value,
          this.entityClass.name,
        );
        const quoted = quoteIdentifier(field);
        const parts = conditions.map(({ operator, expected }) => {
          const isNull = operator === '$isNull' ? expected : !expected;
          return `${quoted} ${isNull ? 'IS NULL' : 'IS NOT NULL'}`;
        });
        return parts.join(' AND ');
      }
      const isEqOperatorObject =
        this.isOperatorObject(value) &&
        Object.keys(value).length === 1 &&
        '$eq' in value;
      if (this.isOperatorObject(value) && !isEqOperatorObject) {
        throw new Error(
          `Cannot use operator object on encrypted field "${field}" on entity ${this.entityClass.name}: ` +
            `only equality is supported via blind index.`,
        );
      }
      if (!ef.blindIndex) {
        throw new Error(
          `Cannot search by encrypted field "${field}" on entity ${this.entityClass.name}: ` +
            `blind index is disabled for it. ` +
            `Use @YdbEncrypted({ blindIndex: true }) to make it searchable.`,
        );
      }
      const operand = isEqOperatorObject ? value.$eq : value;
      if (operand === undefined || operand === null) {
        throw new Error(
          `Cannot search encrypted field "${field}" on entity ${this.entityClass.name} by null or undefined.`,
        );
      }
      const biField = blindIndexColumnName(field);
      const candidates = ctx.blindIndex
        ? await hashBlindIndexCandidates(ctx.blindIndex, field, String(operand))
        : [await this.hashBlindIndexForWhere(field, String(operand))];
      const params = candidates.map((candidate) => {
        const paramName = ctx.nextParam();
        ctx.values[paramName] = candidate;
        ctx.keys.push(paramName);
        ctx.dbSchema[paramName] = 'Utf8';
        ctx.fields[paramName] = biField;
        return `$${paramName}`;
      });
      if (params.length === 1) {
        return `${quoteIdentifier(biField)} = ${params[0]}`;
      }
      return `${quoteIdentifier(biField)} IN (${params.join(', ')})`;
    }

    const quotedField = quoteIdentifier(field);

    if (isYdbExpression(value)) {
      const rendered = this.renderWhereExpression(
        value,
        field,
        fieldType,
        ctx,
        meta,
        dbSchema,
      );
      return `${quotedField} = ${rendered.sql}`;
    }

    if (this.isOperatorObject(value)) {
      const opEntries = Object.entries(value).filter(([k]) =>
        k.startsWith('$'),
      );
      const subConditions: string[] = [];
      for (const [op, operand] of opEntries) {
        const condition = await this.buildSingleOperatorCondition(
          field,
          op,
          operand,
          ctx,
          env,
        );
        if (condition) subConditions.push(condition);
      }
      if (!subConditions.length) return undefined;
      return subConditions.length === 1
        ? subConditions[0]
        : `(${subConditions.join(' AND ')})`;
    }

    // Plain equality
    if (value === null) return `${quotedField} IS NULL`;
    if (value === undefined) return undefined;
    const paramName = ctx.nextParam();
    ctx.values[paramName] = this.normalizeWhereValue(field, value);
    ctx.keys.push(paramName);
    ctx.dbSchema[paramName] = fieldType;
    ctx.fields[paramName] = field;
    return `${quotedField} = $${paramName}`;
  }

  private renderWhereExpression(
    expression: YdbExpression,
    field: string | undefined,
    expectedType: YdbPrimitive | undefined,
    ctx: WhereBuildContext,
    meta: YdbEntityMetadata,
    dbSchema: Record<string, YdbPrimitive>,
  ): { sql: string; type: string } {
    const sink: ExpressionParamSink = {
      values: ctx.values,
      keys: ctx.keys,
      dbSchema: ctx.dbSchema,
      fields: ctx.fields,
      nextParam: ctx.nextParam,
    };
    const binder = createExpressionBinder(sink);
    const rendered = renderExpression(expression, {
      target: 'where',
      entityName: this.entityClass.name,
      schema: dbSchema,
      encryptedFields: new Set(meta.encryptedFields.map((f) => f.propertyKey)),
      checkColumn: this.expressionColumnPolicy(meta),
      bind: binder,
      normalizeLiteral: (value, _type, column) =>
        column ? this.normalizeWhereValue(column, value) : value,
    });
    if (expectedType && rendered.type !== expectedType) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Expression type ${rendered.type} cannot be compared with ${field ? `field "${field}" type` : 'type'} ${expectedType} on entity ${this.entityClass.name}`,
      );
    }
    return rendered;
  }

  /**
   * Returns whether the column is JSON-compatible for JSON_EXISTS/JSON_VALUE.
   */
  private isJsonColumn(
    meta: YdbEntityMetadata,
    field: string,
    fieldType: YdbPrimitive,
  ): boolean {
    return (
      fieldType === 'Json' ||
      fieldType === 'JsonDocument' ||
      meta.jsonColumns.includes(field)
    );
  }

  /**
   * Builds the condition for a single operator over a field. Logical `$and`/`$or`
   * at the field-value level (#201) recursively build nested conditions of the
   * same column — this makes JSON predicates (JSON_EXISTS/JSON_VALUE) composable.
   */
  private async buildSingleOperatorCondition(
    field: string,
    op: string,
    operand: any,
    ctx: WhereBuildContext,
    env: WhereBuildEnv,
  ): Promise<string | undefined> {
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);
    const fieldType = dbSchema[field];
    const quotedField = quoteIdentifier(field);
    const addParam = (name: string, value: any, type: YdbPrimitive) => {
      ctx.values[name] = value;
      ctx.keys.push(name);
      ctx.dbSchema[name] = type;
      ctx.fields[name] = field;
    };

    const comparisonOps = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']);
    if (isYdbExpression(operand)) {
      if (!comparisonOps.has(op)) {
        throw new YdbQueryError(
          'EXPRESSION_INVALID_OPERATOR',
          `Operator "${op}" on field "${field}" does not accept an expression operand on entity ${this.entityClass.name}`,
        );
      }
      const rendered = this.renderWhereExpression(
        operand,
        field,
        fieldType,
        ctx,
        meta,
        dbSchema,
      );
      const sqlOp =
        op === '$eq'
          ? '='
          : op === '$ne'
            ? '!='
            : op === '$gt'
              ? '>'
              : op === '$gte'
                ? '>='
                : op === '$lt'
                  ? '<'
                  : '<=';
      return `${quotedField} ${sqlOp} ${rendered.sql}`;
    }
    if (
      (Array.isArray(operand) && operand.some(isYdbExpression)) ||
      (operand !== null &&
        typeof operand === 'object' &&
        Object.values(operand).some(isYdbExpression))
    ) {
      throw new YdbQueryError(
        'EXPRESSION_INVALID_OPERATOR',
        `Operator "${op}" on field "${field}" does not accept nested expression operands on entity ${this.entityClass.name}`,
      );
    }

    switch (op) {
      case '$and':
      case '$or': {
        if (!Array.isArray(operand) || operand.length === 0) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a non-empty array of conditions.`,
          );
        }
        const combiner = op === '$and' ? 'AND' : 'OR';
        const subs: string[] = [];
        for (const sub of operand) {
          const subSql = await this.buildFieldCondition(field, sub, ctx, env);
          if (subSql) subs.push(subSql);
        }
        if (!subs.length) return undefined;
        return subs.length === 1 ? subs[0] : `(${subs.join(` ${combiner} `)})`;
      }
      case '$eq': {
        if (operand === null) return `${quotedField} IS NULL`;
        if (operand === undefined) return undefined;
        const name = ctx.nextParam();
        addParam(name, this.normalizeWhereValue(field, operand), fieldType);
        return `${quotedField} = $${name}`;
      }
      case '$ne': {
        if (operand === null) return `${quotedField} IS NOT NULL`;
        if (operand === undefined) return undefined;
        const name = ctx.nextParam();
        addParam(name, this.normalizeWhereValue(field, operand), fieldType);
        return `${quotedField} != $${name}`;
      }
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte': {
        if (operand === null || operand === undefined) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a non-null value.`,
          );
        }
        const sqlOp =
          op === '$gt' ? '>' : op === '$gte' ? '>=' : op === '$lt' ? '<' : '<=';
        const name = ctx.nextParam();
        addParam(name, this.normalizeWhereValue(field, operand), fieldType);
        return `${quotedField} ${sqlOp} $${name}`;
      }
      case '$like': {
        if (typeof operand !== 'string') {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a string value.`,
          );
        }
        if (fieldType !== 'Utf8') {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a string column (Utf8), got "${fieldType}".`,
          );
        }
        const name = ctx.nextParam();
        addParam(name, operand, fieldType);
        return `${quotedField} LIKE $${name}`;
      }
      case '$in': {
        if (!Array.isArray(operand) || operand.length === 0) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a non-empty array.`,
          );
        }
        const placeholders: string[] = [];
        operand.forEach((item) => {
          if (item === null || item === undefined) {
            throw new Error(
              `Operator "${op}" on field "${field}" does not support null/undefined values.`,
            );
          }
          const name = ctx.nextParam();
          addParam(name, this.normalizeWhereValue(field, item), fieldType);
          placeholders.push(`$${name}`);
        });
        return `${quotedField} IN (${placeholders.join(', ')})`;
      }
      case '$between': {
        if (
          !Array.isArray(operand) ||
          operand.length !== 2 ||
          operand[0] === null ||
          operand[0] === undefined ||
          operand[1] === null ||
          operand[1] === undefined
        ) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires an array of two non-null values.`,
          );
        }
        const loName = ctx.nextParam();
        const hiName = ctx.nextParam();
        addParam(
          loName,
          this.normalizeWhereValue(field, operand[0]),
          fieldType,
        );
        addParam(
          hiName,
          this.normalizeWhereValue(field, operand[1]),
          fieldType,
        );
        return `${quotedField} BETWEEN $${loName} AND $${hiName}`;
      }
      case '$jsonExists': {
        if (typeof operand !== 'string') {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a string path.`,
          );
        }
        if (!this.isJsonColumn(meta, field, fieldType)) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a JSON column (Json, JsonDocument or @YdbJson), got "${fieldType}".`,
          );
        }
        const path = this.validateJsonPath(operand, op, field);
        // YQL (over YDB) rejects a parameter in the JsonPath position — the
        // path must be a string literal. The grammar whitelist above makes the
        // interpolation injection-proof (no quote/semicolon can survive).
        return `JSON_EXISTS(${quotedField}, "${path}")`;
      }
      case '$jsonValue': {
        const { path, equals } = operand as { path: string; equals: any };
        if (typeof path !== 'string' || path.length === 0) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a non-empty string path.`,
          );
        }
        if (equals === undefined) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires an "equals" value.`,
          );
        }
        if (!this.isJsonColumn(meta, field, fieldType)) {
          throw new Error(
            `Operator "${op}" on field "${field}" requires a JSON column (Json, JsonDocument or @YdbJson), got "${fieldType}".`,
          );
        }
        this.validateJsonPath(path, op, field);
        const valName = ctx.nextParam();
        addParam(valName, equals, 'Utf8');
        return `JSON_VALUE(${quotedField}, "${path}") = $${valName}`;
      }
      default:
        throw new Error(
          `Unsupported WHERE operator "${op}" on field "${field}" on entity ${this.entityClass.name}.`,
        );
    }
  }

  /**
   * Recursively builds the SQL condition from a WHERE object.
   *
   * Keys resolve by priority: logical combinator ($and/$or) -> entity column ->
   * related filter (#17, a relation property holding conditions on the related
   * entity's columns).
   */
  private async buildWhereNode(
    node: Record<string, any>,
    ctx: WhereBuildContext,
    env: WhereBuildEnv,
    options?: QueryOptions,
    mode?: WhereBuildMode,
  ): Promise<string | undefined> {
    const parts: string[] = [];
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);

    for (const [key, value] of Object.entries(node)) {
      if (value === undefined) continue;

      if (key === '$expr') {
        if (!isYdbExpression(value)) {
          throw new YdbQueryError(
            'EXPRESSION_CONTEXT',
            `$expr leaf requires cmp() on entity ${this.entityClass.name}`,
          );
        }
        const nodeKind = getExpressionNode(value).kind;
        if (nodeKind !== 'compare') {
          throw new YdbQueryError(
            'EXPRESSION_CONTEXT',
            `$expr leaf requires a cmp() comparison on entity ${this.entityClass.name}`,
          );
        }
        const rendered = this.renderWhereExpression(
          value,
          undefined,
          undefined,
          ctx,
          meta,
          dbSchema,
        );
        parts.push(rendered.sql);
        ctx.effectiveConditions++;
        continue;
      }

      if (this.isLogicalKey(key)) {
        const combiner = key === '$or' ? 'OR' : 'AND';
        const list = Array.isArray(value) ? value : [value];
        if (!list.length) {
          throw new Error(
            `Logical operator "${key}" on entity ${this.entityClass.name} requires a non-empty array.`,
          );
        }
        const subs: string[] = [];
        for (const sub of list) {
          if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
            throw new Error(
              `Logical operator "${key}" on entity ${this.entityClass.name} expects objects, got ${typeof sub}.`,
            );
          }
          const subSql = await this.buildWhereNode(
            sub as Record<string, any>,
            ctx,
            env,
            options,
            mode,
          );
          if (subSql) subs.push(subSql);
        }
        if (subs.length) {
          const joined = subs.join(` ${combiner} `);
          // Parentheses are needed only for $or: AND is associative and has
          // higher precedence, so extra outer parentheses around $and are not
          // required (#233 — otherwise `(A OR B) AND (C OR D)` would become
          // `((A OR B) AND (C OR D))`). A nested $or always wraps itself.
          parts.push(combiner === 'OR' ? `(${joined})` : joined);
        }
      } else if (!Object.hasOwn(dbSchema, key) && this.findRelation(key)) {
        // Related filter (#17): the key is a relation property and the value is
        // a predicate over the related entity's columns. Columns are checked
        // first, so existing behavior for fields is unchanged. The
        // effectiveness of such a filter is measured by its inner leaf
        // conditions: an empty inner predicate (or one consisting only of empty
        // related filters) produces no increment even though the SQL wrapper is
        // non-empty (#237).
        const sql = await this.buildRelatedCondition(
          key,
          value,
          ctx,
          options,
          mode,
        );
        parts.push(sql);
      } else {
        const sql = await this.buildFieldCondition(key, value, ctx, env);
        if (sql) {
          parts.push(sql);
          ctx.effectiveConditions++;
        }
      }
    }

    if (!parts.length) return undefined;
    return parts.join(' AND ');
  }

  /**
   * Common WHERE pipeline for find/findAll/count/updateBy/deleteBy: recursive
   * support for comparison operators, $in, $like, $between, JSON operators,
   * and the logical groups $and/$or.
   */
  async buildWhere(
    where: Record<string, any>,
    options?: QueryOptions,
    mode?: WhereBuildMode,
  ): Promise<{
    whereClause: string;
    values: Record<string, any>;
    keys: string[];
    dbSchema: Record<string, YdbPrimitive>;
    fields: Record<string, string>;
    effectiveConditions: number;
    compositeFilter?: boolean;
  }> {
    const meta = this.getMeta();
    assertEnvelopePresenceAllowed(
      meta,
      where,
      isEntityEnvelopeEnrolled(meta),
      this.entityClass.name,
    );
    const ctx: WhereBuildContext = {
      values: {},
      keys: [],
      dbSchema: { ...getEntityDbSchema(meta) },
      fields: {},
      nextParam: createParamAllocator('w'),
      effectiveConditions: 0,
    };

    // A blind-index predicate on an enrolled entity resolves its tenant and
    // candidate providers before the main statement (spec §13.2). Entities
    // without such a predicate keep their exact legacy SQL.
    const blindIndexPlan = await this.resolveBlindIndexSearchPlan(
      where,
      options,
      mode,
    );
    if (blindIndexPlan !== undefined) ctx.blindIndex = blindIndexPlan;

    const sql = await this.buildWhereNode(
      where,
      ctx,
      { forbidEncrypted: false },
      options,
      mode,
    );

    if (
      ctx.compositeFilter === true &&
      ctx.keys.length > MAX_IN_CLAUSE_VALUES
    ) {
      throw new YdbRelationError(
        'RELATION_COMPOSITE_UNSUPPORTED',
        `${this.entityClass.name}: the completed WHERE statement uses ${ctx.keys.length} parameters, ` +
          `more than the bounded composite-filter budget (${MAX_IN_CLAUSE_VALUES}); narrow the filter`,
      );
    }

    return {
      whereClause: sql ? `WHERE ${sql}` : '',
      values: ctx.values,
      keys: ctx.keys,
      dbSchema: ctx.dbSchema,
      fields: ctx.fields,
      effectiveConditions: ctx.effectiveConditions,
      compositeFilter: ctx.compositeFilter === true,
    };
  }

  // ---- Related filters (#17): findAll({ relation: { column: value } }) ----

  /** Finds a relation by its property name. */
  private findRelation(propertyKey: string): RelationMetadata | undefined {
    return getYdbRelationsMetadata(this.entityClass).find(
      (r) => r.propertyKey === propertyKey,
    );
  }

  /**
   * @internal Builds a WHERE node of a related-entity predicate into the SHARED
   * parameter context of the parent query (#17). Encrypted columns are
   * forbidden. It is invoked on the persistence instance of the target entity,
   * so enum/JSON value normalization follows the target's metadata.
   */
  async buildRelatedPredicate(
    node: Record<string, any>,
    ctx: WhereBuildContext,
    options?: QueryOptions,
    mode?: WhereBuildMode,
  ): Promise<string | undefined> {
    return this.buildWhereNode(
      node,
      ctx,
      { forbidEncrypted: true },
      options,
      mode,
    );
  }

  /**
   * Condition to filter the root by the columns of a related entity (#17).
   *
   * Strategy: a semi-join via IN with a non-correlated subquery — EXISTS
   * semantics without duplicating root rows. A classic EXISTS is deliberately
   * not generated: the YQL core does not support correlated subqueries (a
   * reference to the outer query), and a non-correlated EXISTS would change the
   * semantics to "at least one row exists at all".
   *
   * Join columns and paths are resolved only from existing relation metadata
   * (@OneToMany/@ManyToOne/@OneToOne/@ManyToMany + @JoinTable); arbitrary SQL
   * fragments are impossible. All values are bound through the shared parameter
   * context (ctx) — there is no interpolation of user values.
   *
   * Supported forms:
   * - one-to-many: `root.pk IN (SELECT child.fk FROM target WHERE pred)`
   * - many-to-one / one-to-one: `root.fk IN (SELECT target.pk FROM target WHERE pred)`
   * - many-to-many: `root.pk IN (SELECT jt.owner FROM jt WHERE jt.inverse IN
   *   (SELECT target.pk FROM target WHERE pred))`
   *
   * Forms the current relation runtime models incorrectly (composite PKs on the
   * join side, undeclared join columns, incompatible types, missing @JoinTable)
   * are rejected with a clear error BEFORE executing the SQL.
   */
  private async buildRelatedCondition(
    relationPropertyKey: string,
    predicate: unknown,
    ctx: WhereBuildContext,
    options?: QueryOptions,
    mode?: WhereBuildMode,
  ): Promise<string> {
    if (
      predicate !== null &&
      (typeof predicate !== 'object' || Array.isArray(predicate))
    ) {
      const got = Array.isArray(predicate) ? 'array' : typeof predicate;
      throw new Error(
        `Invalid filter on relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
          `expected an object with conditions on the related entity columns, got ${got}.`,
      );
    }

    const relation = this.findRelation(relationPropertyKey);
    if (!relation) {
      throw new Error(
        `Unknown relation: "${relationPropertyKey}" on entity ${this.entityClass.name}.`,
      );
    }

    const Target = relation.target();
    const rawTargetMeta = getYdbEntityMetadata(Target);
    if (!rawTargetMeta) {
      throw new Error(
        `Cannot filter by relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
          `target entity ${Target.name} is not decorated with @YdbEntity.`,
      );
    }
    const targetMeta = resolveEntityTableMetadata(
      rawTargetMeta,
      this.getPrefix(),
    );

    assertRelationTargetScopeCompatible(this.entityClass, Target);
    const rootMeta = this.getMeta();
    const relationDesc = `"${relationPropertyKey}" (${relation.type}) of ${this.entityClass.name} -> ${Target.name}`;

    // The predicate over the target's columns is built by the TARGET's
    // persistence instance into the parent's shared parameter context: name
    const targetPersistence = new YdbEntityPersistence(
      Target,
      this.getExecutor(options?.trx),
      { prefix: this.getPrefix() },
    );
    let innerWhere: string | undefined;
    let innerBuilt = false;
    const buildInner = async (): Promise<string | undefined> => {
      if (!innerBuilt) {
        innerWhere = await targetPersistence.buildRelatedPredicate(
          predicate as Record<string, any>,
          ctx,
          options,
          mode,
        );
        innerBuilt = true;
      }
      return innerWhere;
    };
    const innerSubquery = async (selectColumn: string): Promise<string> => {
      const where = await buildInner();
      return (
        `SELECT ${quoteIdentifier(selectColumn)} FROM ${quoteIdentifier(targetMeta.tableName)}` +
        `${where ? ` WHERE ${where}` : ''}`
      );
    };

    if (relation.type === 'many-to-many') {
      if (predicate === null) {
        throw new Error(
          `Invalid filter on relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
            `expected an object with conditions on the related entity columns, got null.`,
        );
      }
      const joinTable = resolveManyToManyJoinTable(
        this.entityClass,
        relation,
        this.getPrefix(),
      );
      if (!joinTable) {
        throw new Error(
          `Cannot filter by many-to-many relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
            `no @JoinTable is declared for it. Filtering through many-to-many relations ` +
            `is supported from the owning side that declares the join table.`,
        );
      }
      // resolveManyToManyJoinTable guarantees single PKs on both sides: a
      // composite PK would have raised a configuration error earlier in the
      // resolution.
      const rootPk = resolvePhysicalPrimaryKey(this.entityClass)[0].property;
      const targetPk = resolvePhysicalPrimaryKey(Target)[0].property;
      const inner = await innerSubquery(targetPk);
      return (
        `${quoteIdentifier(rootPk)} IN (` +
        `SELECT ${quoteIdentifier(joinTable.ownerColumn)} FROM ${quoteIdentifier(joinTable.tableName)} ` +
        `WHERE ${quoteIdentifier(joinTable.inverseColumn)} IN (${inner}))`
      );
    }

    const join = resolveRelationJoin(this.entityClass, relation);
    const directKeys = join.columns.map((column) => column.referencedProperty);
    const legacyExplicit =
      relation.joinColumn !== undefined && relation.inverse === undefined;

    if (
      predicate === null &&
      (legacyExplicit || join.direction === 'inverse')
    ) {
      throw new Error(
        `Invalid filter on relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
          `expected an object with conditions on the related entity columns, got null.`,
      );
    }
    if (!legacyExplicit && join.direction === 'owned') {
      if (this.hasUndefinedIdentityComponent(predicate, directKeys)) {
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `related filter "${relationPropertyKey}" on ${this.entityClass.name}: ` +
            `target primary key component(s) contain undefined (expected tuple: ${directKeys.join(', ')})`,
        );
      }
      const nonScalar = this.nonScalarIdentityComponents(predicate, directKeys);
      if (nonScalar.length) {
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `related filter "${relationPropertyKey}" on ${this.entityClass.name}: ` +
            `target primary key component(s) ${nonScalar
              .map((key) => `"${key}"`)
              .join(
                ', ',
              )} must be scalar values (primitive, Date or Bytes), got a non-scalar value`,
        );
      }
      if (
        this.isAllNullIdentityPredicate(predicate, directKeys, join.direction)
      ) {
        return this.buildNullRelationCondition(join, ctx, relationPropertyKey);
      }
      if (this.isIncompleteIdentityPredicate(predicate, directKeys)) {
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `related filter "${relationPropertyKey}" on ${this.entityClass.name}: ` +
            `target primary key component(s) ` +
            `${directKeys
              .filter((key) => !Object.hasOwn(predicate as object, key))
              .map((key) => `"${key}"`)
              .join(
                ', ',
              )} are missing (expected tuple: ${directKeys.join(', ')})`,
        );
      }
    }

    // Existing explicit declaration: preserve the legacy SQL shape and error
    // messages byte-for-byte (REL-13.1 / §18).
    if (relation.joinColumn !== undefined && relation.inverse === undefined) {
      switch (relation.type) {
        case 'one-to-many': {
          if (rootMeta.primaryKeys.length !== 1) {
            throw new Error(
              `Cannot filter by one-to-many relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
                `the entity has a composite primary key (${rootMeta.primaryKeys.join(', ')}). ` +
                `The current relation model joins children by a single primary key column.`,
            );
          }
          const rootPk = rootMeta.primaryKeys[0];
          const fkColumn = resolveRelationJoinColumn(relation.joinColumn, {
            entityName: this.entityClass.name,
            relationPropertyKey,
          });
          const fkType = targetMeta.schema[fkColumn];
          if (!fkType) {
            throw new Error(
              `Invalid one-to-many relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
                `join column "${fkColumn}" is not declared on target entity ${Target.name}.`,
            );
          }
          this.assertCompatibleJoinTypes(
            relationDesc,
            `${this.entityClass.name}.${rootPk}`,
            rootMeta.schema[rootPk],
            `${Target.name}.${fkColumn}`,
            fkType,
          );
          const inner = await innerSubquery(fkColumn);
          return `${quoteIdentifier(rootPk)} IN (${inner})`;
        }
        case 'many-to-one':
        case 'one-to-one': {
          const fkColumn = resolveRelationJoinColumn(relation.joinColumn, {
            entityName: this.entityClass.name,
            relationPropertyKey,
          });
          const fkType = rootMeta.schema[fkColumn];
          if (!fkType) {
            throw new Error(
              `Invalid ${relation.type} relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
                `join column "${fkColumn}" is not declared on the entity.`,
            );
          }
          if (targetMeta.primaryKeys.length !== 1) {
            throw new Error(
              `Cannot filter by ${relation.type} relation "${relationPropertyKey}" of ${this.entityClass.name}: ` +
                `target entity ${Target.name} has a composite primary key (${targetMeta.primaryKeys.join(', ')}). ` +
                `The current relation model joins parents by a single primary key column.`,
            );
          }
          const targetPk = targetMeta.primaryKeys[0];
          this.assertCompatibleJoinTypes(
            relationDesc,
            `${this.entityClass.name}.${fkColumn}`,
            fkType,
            `${Target.name}.${targetPk}`,
            targetMeta.schema[targetPk],
          );
          const inner = await innerSubquery(targetPk);
          return `${quoteIdentifier(fkColumn)} IN (${inner})`;
        }
        default:
          break;
      }
    }

    if (
      join.direction === 'owned' &&
      join.columns.length > 1 &&
      this.isDirectIdentityPredicate(predicate, directKeys)
    ) {
      return this.buildDirectCompositeCondition(join, predicate, ctx);
    }

    if (join.columns.length === 1) {
      const column = join.columns[0];
      const projection =
        join.direction === 'inverse'
          ? column.databaseName
          : column.referencedProperty;
      const sourceColumn =
        join.direction === 'inverse'
          ? column.referencedProperty
          : column.databaseName;
      const inner = await innerSubquery(projection);
      return `${quoteIdentifier(sourceColumn)} IN (${inner})`;
    }

    return this.buildEvaluatedCompositeCondition(
      join,
      predicate,
      ctx,
      options,
      mode,
    );
  }

  /** A predicate value usable in a direct identity translation. */
  private isDirectIdentityValue(value: unknown): boolean {
    if (value === undefined) return false;
    if (value === null) return true;
    if (typeof value !== 'object') return true;
    if (value instanceof Date || ArrayBuffer.isView(value)) return true;
    if (this.isOperatorObject(value)) {
      const keys = Object.keys(value).filter((key) => key.startsWith('$'));
      if (
        keys.length !== 1 ||
        keys[0] !== '$eq' ||
        !Object.hasOwn(value, '$eq')
      ) {
        return false;
      }
      return this.isDirectIdentityValue((value as Record<string, unknown>).$eq);
    }
    return false;
  }

  /** Identity components that are neither primitives, Date nor Bytes. */
  private nonScalarIdentityComponents(
    predicate: unknown,
    keys: readonly string[],
  ): string[] {
    if (
      predicate === null ||
      typeof predicate !== 'object' ||
      Array.isArray(predicate)
    ) {
      return [];
    }
    const record = predicate as Record<string, unknown>;
    if (!keys.every((key) => Object.hasOwn(record, key))) return [];
    return keys.filter((key) => this.isNonScalarIdentityValue(record[key]));
  }

  private isNonScalarIdentityValue(value: unknown): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) return true;
    if (value instanceof Date || ArrayBuffer.isView(value)) return false;
    if (this.isOperatorObject(value)) {
      const keys = Object.keys(value).filter((key) => key.startsWith('$'));
      if (
        keys.length === 1 &&
        keys[0] === '$eq' &&
        Object.hasOwn(value, '$eq')
      ) {
        return this.isNonScalarIdentityValue(
          (value as Record<string, unknown>).$eq,
        );
      }
      // Other operators are supported target predicates, not identities.
      return false;
    }
    return true;
  }

  private hasUndefinedIdentityComponent(
    predicate: unknown,
    keys: readonly string[],
  ): boolean {
    if (
      predicate === null ||
      typeof predicate !== 'object' ||
      Array.isArray(predicate)
    ) {
      return false;
    }
    const record = predicate as Record<string, unknown>;
    const ownKeys = Object.keys(record);
    if (ownKeys.length === 0) return false;
    if (ownKeys.some((key) => !keys.includes(key))) return false;
    return ownKeys.some((key) => {
      const value = record[key];
      if (value === undefined) return true;
      if (this.isOperatorObject(value)) {
        const operatorKeys = Object.keys(value).filter((name) =>
          name.startsWith('$'),
        );
        return (
          operatorKeys.length === 1 &&
          operatorKeys[0] === '$eq' &&
          Object.hasOwn(value, '$eq') &&
          (value as Record<string, unknown>).$eq === undefined
        );
      }
      return false;
    });
  }

  private isAllNullIdentityPredicate(
    predicate: unknown,
    keys: readonly string[],
    direction: 'owned' | 'inverse',
  ): boolean {
    if (predicate === null) return true;
    if (direction !== 'owned') return false;
    // The object shorthand applies to composite identities; a legacy single-PK
    // `{ pk: null }` predicate keeps its original `IN (SELECT ...)` shape.
    if (keys.length < 2) return false;
    if (typeof predicate !== 'object' || Array.isArray(predicate)) {
      return false;
    }
    const record = predicate as Record<string, unknown>;
    const ownKeys = Object.keys(record);
    if (ownKeys.length !== keys.length) return false;
    if (ownKeys.some((key) => !keys.includes(key))) return false;
    return ownKeys.every((key) => {
      const value = record[key];
      if (value === null) return true;
      if (this.isOperatorObject(value)) {
        const operatorKeys = Object.keys(value);
        return operatorKeys.length === 1 && (value as any).$eq === null;
      }
      return false;
    });
  }

  private isIncompleteIdentityPredicate(
    predicate: unknown,
    keys: readonly string[],
  ): boolean {
    if (
      predicate === null ||
      typeof predicate !== 'object' ||
      Array.isArray(predicate)
    ) {
      return false;
    }
    const ownKeys = Object.keys(predicate);
    if (ownKeys.length === 0 || ownKeys.length >= keys.length) return false;
    if (ownKeys.some((key) => !keys.includes(key))) return false;
    return ownKeys.every((key) =>
      this.isDirectIdentityValue((predicate as Record<string, unknown>)[key]),
    );
  }

  private buildNullRelationCondition(
    join: ResolvedRelationJoin,
    ctx: WhereBuildContext,
    relationPropertyKey: string,
  ): string {
    if (
      join.direction === 'inverse' ||
      join.columns.some((column) => column.primary)
    ) {
      throw new YdbRelationError(
        'RELATION_VALUE_REQUIRED',
        `related filter "${relationPropertyKey}" on ${this.entityClass.name}: a primary relation cannot be null`,
      );
    }
    ctx.effectiveConditions += 1;
    return join.columns
      .map((column) => `${quoteIdentifier(column.databaseName)} IS NULL`)
      .join(' AND ');
  }

  private isDirectIdentityPredicate(
    predicate: unknown,
    keys: readonly string[],
  ): predicate is Record<string, unknown> {
    if (
      predicate === null ||
      typeof predicate !== 'object' ||
      Array.isArray(predicate)
    ) {
      return false;
    }
    const record = predicate as Record<string, unknown>;
    const ownKeys = Object.keys(record);
    if (
      ownKeys.length !== keys.length ||
      ownKeys.some((key) => !keys.includes(key))
    ) {
      return false;
    }
    return keys.every((key) => this.isDirectIdentityValue(record[key]));
  }

  /**
   * Direct composite full-PK filter: parameterized equality predicates on the
   * owning FK columns without fetching the target (REL-13.2).
   */
  private buildDirectCompositeCondition(
    join: ResolvedRelationJoin,
    predicate: Record<string, unknown>,
    ctx: WhereBuildContext,
  ): string {
    ctx.compositeFilter = true;
    const values = join.columns.map((column) => {
      const raw = predicate[column.referencedProperty];
      if (this.isOperatorObject(raw)) {
        return (raw as Record<string, unknown>).$eq;
      }
      return raw;
    });
    const nullCount = values.filter((value) => value === null).length;
    if (nullCount > 0 && nullCount < values.length) {
      throw new YdbRelationError(
        'RELATION_VALUE_INCOMPLETE',
        `related filter "${join.relation.propertyKey}" on ${this.entityClass.name}: ` +
          `target primary key components mix null and non-null values`,
      );
    }
    if (nullCount === values.length) {
      if (
        join.direction === 'inverse' ||
        join.columns.some((column) => column.primary)
      ) {
        throw new YdbRelationError(
          'RELATION_VALUE_REQUIRED',
          `related filter "${join.relation.propertyKey}" on ${this.entityClass.name}: a primary relation cannot be null`,
        );
      }
      ctx.effectiveConditions += 1;
      return join.columns
        .map((column) => `${quoteIdentifier(column.databaseName)} IS NULL`)
        .join(' AND ');
    }

    const components = join.columns.map((column, index) => {
      const paramName = ctx.nextParam();
      ctx.values[paramName] = this.relationComponentStorage(
        join,
        column,
        values[index],
      );
      ctx.keys.push(paramName);
      ctx.dbSchema[paramName] = column.type;
      ctx.fields[paramName] = column.databaseName;
      const sourceColumn =
        join.direction === 'inverse'
          ? column.referencedProperty
          : column.databaseName;
      return `${quoteIdentifier(sourceColumn)} = $${paramName}`;
    });
    ctx.effectiveConditions += 1;
    return components.join(' AND ');
  }

  /** Converts an entity-facing component value to its stored representation. */
  private relationComponentStorage(
    join: ResolvedRelationJoin,
    column: YdbRelationJoinColumn,
    value: unknown,
  ): unknown {
    const sourceEntity =
      join.direction === 'inverse' ? join.owner : join.target;
    const enumMeta = getYdbEnumMetadata(sourceEntity).find(
      (item) => item.propertyKey === column.referencedProperty,
    );
    return convertEnumToStorage(value, enumMeta);
  }

  /**
   * Composite related filter requiring target evaluation: fetch distinct
   * matching target identities, then apply a bounded grouped predicate to the
   * source query (REL-13.3).
   */
  private async buildEvaluatedCompositeCondition(
    join: ResolvedRelationJoin,
    predicate: unknown,
    ctx: WhereBuildContext,
    options?: QueryOptions,
    mode?: WhereBuildMode,
  ): Promise<string> {
    if (mode?.singleStatement) {
      throw new YdbQueryError(
        'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
        `Relation "${join.relation.propertyKey}" on ${this.entityClass.name} requires a target probe before updateWhere`,
      );
    }
    const Target = join.target;
    const rawTargetMeta = getYdbEntityMetadata(Target);
    if (!rawTargetMeta) {
      throw new Error(
        `Cannot filter by relation "${join.relation.propertyKey}" of ${this.entityClass.name}: ` +
          `target entity ${Target.name} is not decorated with @YdbEntity.`,
      );
    }
    const targetMeta = resolveEntityTableMetadata(
      rawTargetMeta,
      this.getPrefix(),
    );
    assertRelationTargetScopeCompatible(this.entityClass, Target);
    const targetPersistence = new YdbEntityPersistence(
      Target,
      this.getExecutor(options?.trx),
      { prefix: this.getPrefix() },
    );
    const innerCtx: WhereBuildContext = {
      values: {},
      keys: [],
      dbSchema: { ...getEntityDbSchema(targetMeta) },
      fields: {},
      nextParam: createParamAllocator('r'),
      effectiveConditions: 0,
    };
    const innerWhere = await targetPersistence.buildRelatedPredicate(
      predicate as Record<string, any>,
      innerCtx,
      options,
    );
    if (innerCtx.keys.length > MAX_IN_CLAUSE_VALUES) {
      throw new YdbRelationError(
        'RELATION_COMPOSITE_UNSUPPORTED',
        `related filter "${join.relation.propertyKey}" on ${this.entityClass.name}: ` +
          `the target probe predicate uses ${innerCtx.keys.length} parameters, ` +
          `more than the bounded probe budget (${MAX_IN_CLAUSE_VALUES}); narrow the filter`,
      );
    }

    const projection =
      join.direction === 'inverse'
        ? join.columns.map((column) => column.databaseName)
        : join.columns.map((column) => column.referencedProperty);
    const notNull = projection.map(
      (column) => `${quoteIdentifier(column)} IS NOT NULL`,
    );
    const joinableWhere = [innerWhere, ...notNull]
      .filter((part): part is string => Boolean(part))
      .join(' AND ');

    const columnCount = join.columns.length;
    const parameterBudget = Math.floor(MAX_IN_CLAUSE_VALUES / columnCount);
    const maxIdentities = parameterBudget;
    if (maxIdentities < 1) {
      throw new YdbRelationError(
        'RELATION_COMPOSITE_UNSUPPORTED',
        `related filter "${join.relation.propertyKey}" on ${this.entityClass.name}: the inner predicate ` +
          `plus a composite identity does not fit the bounded predicate budget; narrow the filter`,
      );
    }
    ctx.compositeFilter = true;
    const effective = innerCtx.effectiveConditions > 0;

    const sql =
      `SELECT DISTINCT ${projection.map(quoteIdentifier).join(', ')} ` +
      `FROM ${quoteIdentifier(targetMeta.tableName)} ` +
      `WHERE ${joinableWhere} ` +
      `LIMIT ${maxIdentities + 1}`;
    const exec = this.getExecutor(options?.trx);
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindNormalizedParams(
      query,
      innerCtx.values,
      innerCtx.keys,
      innerCtx.dbSchema,
      innerCtx.fields,
    );
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );

    const identities: unknown[][] = [];
    const seen = new Set<string>();
    for (const row of rows[0] ?? []) {
      const tuple = projection.map((column) => row[column]);
      const key = valueIdentityKey(tuple);
      if (seen.has(key)) continue;
      seen.add(key);
      identities.push(tuple);
    }

    if (identities.length > maxIdentities) {
      throw new YdbRelationError(
        'RELATION_COMPOSITE_UNSUPPORTED',
        `related filter "${join.relation.propertyKey}" on ${this.entityClass.name} matched ` +
          `more than one bounded predicate can carry (${maxIdentities}); narrow the filter`,
      );
    }

    if (effective) ctx.effectiveConditions += 1;
    if (!identities.length) {
      return '1 = 0';
    }

    const groups = identities.map((tuple) =>
      join.columns
        .map((column, component) => {
          const paramName = ctx.nextParam();
          // Probe tuples come straight from the database (stored values):
          // bind them as-is, without entity-facing enum conversion.
          ctx.values[paramName] = tuple[component];
          ctx.keys.push(paramName);
          ctx.dbSchema[paramName] = column.type;
          ctx.fields[paramName] = column.databaseName;
          const sourceColumn =
            join.direction === 'inverse'
              ? column.referencedProperty
              : column.databaseName;
          return `${quoteIdentifier(sourceColumn)} = $${paramName}`;
        })
        .join(' AND '),
    );

    const rendered =
      identities.length === 1
        ? groups[0]
        : `(${groups.map((group) => `(${group})`).join(' OR ')})`;
    if (rendered.length > 6000) {
      throw new YdbRelationError(
        'RELATION_COMPOSITE_UNSUPPORTED',
        `related filter "${join.relation.propertyKey}" on ${this.entityClass.name} would generate ` +
          `${rendered.length} predicate characters, more than the bounded SQL budget (6000); narrow the filter`,
      );
    }
    return rendered;
  }

  /**
   * Join-column type compatibility for a related filter (#17): comparing
   * different YDB types in an IN (...) would fail only on the server, so we
   * report the relation misconfiguration earlier, with the column names and types.
   */
  private assertCompatibleJoinTypes(
    relationDesc: string,
    outerColumn: string,
    outerType: YdbPrimitive | undefined,
    innerColumn: string,
    innerType: YdbPrimitive | undefined,
  ): void {
    if (!outerType || !innerType) {
      throw new Error(
        `Cannot filter by relation ${relationDesc}: join column type is not declared ` +
          `(${outerColumn}, ${innerColumn}). Declare both columns via @YdbColumn/@YdbPrimaryColumn.`,
      );
    }
    if (outerType !== innerType) {
      throw new Error(
        `Cannot filter by relation ${relationDesc}: join column types differ — ` +
          `${outerColumn} is ${outerType}, ${innerColumn} is ${innerType}. ` +
          `IN (...) between different YDB types would fail at execution.`,
      );
    }
  }

  private async executeQuery<U>(
    query: YdbQuery,
    options?: QueryOptions,
  ): Promise<U> {
    return executeYdbQuery<U>(query, options);
  }

  private getCacheProvider(): YdbQueryCacheProvider | undefined {
    return getEntityRuntime(this.entityClass).cacheProvider;
  }

  private getCacheScope(): string | undefined {
    const scope = getEntityRuntime(this.entityClass).scope;
    if (!scope) return undefined;
    if (scope.prefix === undefined) return scope.name;
    // Unambiguous encoding of the (scope.name, prefix) pair (#315): the cache
    // namespace of a prefixed configuration never collides with an unprefixed
    // one, even for a shared ignored root table.
    return JSON.stringify([scope.name, scope.prefix]);
  }

  private namespaceExplicitCacheKey(callerKey: string): string {
    if (this.getOwnTablePrefixOverride() === undefined) return callerKey;
    const meta = this.getMeta();
    const scopeName =
      getEntityRuntime(this.entityClass).scope?.name ?? DEFAULT_ORM_SCOPE_NAME;
    return `ydb-cache:own-table-prefix:${JSON.stringify([
      scopeName,
      meta.tableName,
      callerKey,
    ])}`;
  }

  /**
   * Full-PK equality operands of a WHERE input, when every component is a
   * direct scalar or `{ $eq: scalar }`. Typed arrays and `Date` are scalar YDB
   * values, not operator objects, so `Bytes`/`Timestamp` keys stay addressable.
   * Returns undefined when the identity cannot be proven.
   */
  private fullPkOperands(
    meta: YdbEntityMetadata,
    where: Record<string, any>,
  ): Array<{ field: string; value: unknown }> | undefined {
    try {
      const operands: Array<{ field: string; value: unknown }> = [];
      for (const field of this.getPkFields(meta)) {
        const raw = where[field];
        if (raw === undefined || raw === null) return undefined;
        let operand: unknown = raw;
        if (this.isOperatorObject(raw)) {
          const opKeys = Object.keys(raw).filter((key) => key.startsWith('$'));
          if (opKeys.length !== 1 || opKeys[0] !== '$eq') return undefined;
          operand = (raw as Record<string, unknown>).$eq;
          if (operand === undefined || operand === null) return undefined;
        }
        if (
          typeof operand === 'object' &&
          operand !== null &&
          !ArrayBuffer.isView(operand) &&
          !(operand instanceof Date)
        ) {
          return undefined;
        }
        operands.push({ field, value: operand });
      }
      return operands;
    } catch {
      return undefined;
    }
  }

  /**
   * updateWhere single-statement preflight (#322): gathers direct scalar and
   * sole-$eq operands for every physical PK component from conjunctively
   * guaranteed nodes (root and recursively nested $and factors). $or, relation
   * predicates and expression nodes are not descended into; conflicting
   * repeats do not establish a single identity.
   */
  private singleStatementCompletePkOperands(
    meta: YdbEntityMetadata,
    where: Record<string, any>,
  ): Array<{ field: string; value: unknown }> | undefined {
    const pkFields = this.getPkFields(meta);
    const pkSet = new Set(pkFields);
    const dbSchema = getEntityDbSchema(meta);
    const seen = new Map<
      string,
      { canonical?: string; value?: unknown; conflict: boolean }
    >();
    const addCandidate = (field: string, raw: unknown): void => {
      const unique = this.uniqueScalarEquality(raw);
      if (!unique) return;
      const entry = seen.get(field) ?? { conflict: false };
      if (entry.conflict) {
        seen.set(field, entry);
        return;
      }
      let canonical: string;
      try {
        canonical = canonicalStoredValue(
          dbSchema[field],
          this.normalizeWhereValue(field, unique.value),
        );
      } catch {
        return;
      }
      if (entry.canonical === undefined) {
        entry.canonical = canonical;
        entry.value = unique.value;
      } else if (entry.canonical !== canonical) {
        entry.conflict = true;
      }
      seen.set(field, entry);
    };
    const visit = (node: Record<string, any>): void => {
      for (const [key, value] of Object.entries(node)) {
        if (value === undefined) continue;
        if (key === '$and') {
          if (Array.isArray(value)) {
            for (const sub of value) {
              if (
                sub !== null &&
                typeof sub === 'object' &&
                !Array.isArray(sub)
              ) {
                visit(sub as Record<string, any>);
              }
            }
          }
          continue;
        }
        if (key === '$or' || key === '$expr') continue;
        if (!pkSet.has(key)) continue;
        addCandidate(key, value);
      }
    };
    visit(where);
    const operands: Array<{ field: string; value: unknown }> = [];
    for (const field of pkFields) {
      const entry = seen.get(field);
      if (!entry || entry.conflict || entry.canonical === undefined) {
        return undefined;
      }
      operands.push({ field, value: entry.value });
    }
    return operands;
  }

  /**
   * Injective fingerprint of a full-PK WHERE input (read-side tag). Operands
   * are canonicalized exactly as the query binds them (entity-facing enum
   * labels become storage ordinals); the encoder never delimiter-joins.
   */
  private fullPkFingerprint(
    meta: YdbEntityMetadata,
    where: Record<string, any>,
  ): string | undefined {
    const operands = this.fullPkOperands(meta, where);
    if (!operands) return undefined;
    return this.identityFingerprint(
      operands.map((operand) => [
        operand.field,
        this.canonicalKeyValue(operand.field, operand.value),
      ]),
    );
  }

  /** Injective, delimiter-free encoding of field/value tag components (I7). */
  private identityFingerprint(
    parts: ReadonlyArray<readonly [string, string]>,
  ): string {
    return valueIdentityKey(parts.flatMap(([field, value]) => [field, value]));
  }

  private cloneCacheValue(value: unknown): unknown {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value))
      return value.map((item) => this.cloneCacheValue(item));
    if (value !== null && typeof value === 'object') {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(
        value as Record<string, unknown>,
      )) {
        copy[key] = this.cloneCacheValue(item);
      }
      return copy;
    }
    return value;
  }

  private cloneCacheRows(rows: Record<string, any>[]): Record<string, any>[] {
    return rows.map((row) => this.cloneCacheValue(row) as Record<string, any>);
  }

  /**
   * Fail-closed validation of a cache-hit row before hydration (WS0, spec
   * §14.2): entries must hold DB-fidelity ciphertext bytes plus every column
   * needed to rebuild the authenticated binding. A plaintext value or a missing
   * PK/AAD column would either hand a string to the decrypt provider or
   * authenticate a different binding, so both are rejected with
   * ENCRYPTION_CACHE_INVALID instead of decrypting a corrupted row.
   */
  /**
   * A cached identity column must be present AND non-null. A present-but-null
   * PK/tenant component cannot authenticate a field binding and must fail at
   * the cache boundary instead of reaching the provider as a fake identity.
   */
  private assertCachedIdentityColumn(
    row: Record<string, any>,
    column: string,
    tableName: string,
    kind: 'binding' | 'tenant binding',
  ): void {
    if (!Object.hasOwn(row, column)) {
      throw new YdbEncryptionError(
        'ENCRYPTION_CACHE_INVALID',
        `cached row for table "${tableName}" is missing the ${kind} column "${column}"`,
        { table: tableName, column },
      );
    }
    if (row[column] === null || row[column] === undefined) {
      throw new YdbEncryptionError(
        'ENCRYPTION_CACHE_INVALID',
        `cached row for table "${tableName}" has a null ${kind} value for column "${column}"`,
        { table: tableName, column },
      );
    }
  }

  private assertCachedRowsDecryptable(rows: Record<string, any>[]): void {
    const meta = this.getMeta();
    if (!meta.encryptedFields.length) return;

    const envelope = this.getEnvelopeAttachment();
    // Legacy-only entities without a configured provider keep their historical
    // behavior; envelope entities never depend on a legacy provider.
    if (!this.getEncryptionProvider() && !envelope) return;

    const pkColumns = this.getPkFields(meta);
    const binding = envelope
      ? (envelope.config.tenantBinding ??
        (() => {
          try {
            return resolveTenantBinding(this.entityClass);
          } catch {
            return undefined;
          }
        })())
      : undefined;

    for (const row of rows) {
      const hasScheme = Object.hasOwn(row, ENVELOPE_SCHEME_COLUMN);
      const scheme = row[ENVELOPE_SCHEME_COLUMN];
      if (envelope) {
        if (!hasScheme || scheme === undefined) {
          throw new YdbEncryptionError(
            'ENCRYPTION_CACHE_INVALID',
            `cached row for enrolled table "${meta.tableName}" is missing the envelope scheme column`,
            { table: meta.tableName, column: ENVELOPE_SCHEME_COLUMN },
          );
        }
        if (scheme !== null && typeof scheme !== 'string') {
          throw new YdbEncryptionError(
            'ENCRYPTION_CACHE_INVALID',
            `cached row for table "${meta.tableName}" has an invalid envelope scheme`,
            { table: meta.tableName },
          );
        }
        if (!Object.hasOwn(row, ENVELOPE_COLUMN)) {
          throw new YdbEncryptionError(
            'ENCRYPTION_CACHE_INVALID',
            `cached row for enrolled table "${meta.tableName}" is missing the envelope column`,
            { table: meta.tableName, column: ENVELOPE_COLUMN },
          );
        }
        const rawEnvelope = row[ENVELOPE_COLUMN];
        if (scheme === null) {
          if (rawEnvelope !== null) {
            throw new YdbEncryptionError(
              'ENCRYPTION_CACHE_INVALID',
              `cached row for table "${meta.tableName}" has envelope bytes without a scheme`,
              { table: meta.tableName },
            );
          }
        } else if (
          !(rawEnvelope instanceof Uint8Array) ||
          rawEnvelope.length === 0
        ) {
          throw new YdbEncryptionError(
            'ENCRYPTION_CACHE_INVALID',
            `cached envelope row for table "${meta.tableName}" has no envelope bytes`,
            { table: meta.tableName },
          );
        } else {
          // The scheme column must name a supported mode AND agree with the
          // decoded envelope; hydration applies the same check, but a corrupted
          // cache entry has to fail at this boundary with its own code.
          if (
            scheme !== 'full' &&
            scheme !== 'per-tenant' &&
            scheme !== 'per-entity'
          ) {
            throw new YdbEncryptionError(
              'ENCRYPTION_CACHE_INVALID',
              `cached row for table "${meta.tableName}" has an unsupported envelope scheme`,
              { table: meta.tableName },
            );
          }
          const decoded = this.decodeCachedEnvelope(
            rawEnvelope,
            meta.tableName,
          );
          if (decoded.mode !== scheme) {
            throw new YdbEncryptionError(
              'ENCRYPTION_CACHE_INVALID',
              `cached envelope for table "${meta.tableName}" has mode ` +
                `"${decoded.mode}" but the scheme column says "${scheme}"`,
              { table: meta.tableName },
            );
          }
        }
      } else if (hasScheme && scheme !== null && typeof scheme !== 'string') {
        throw new YdbEncryptionError(
          'ENCRYPTION_CACHE_INVALID',
          `cached row for table "${meta.tableName}" has an invalid envelope scheme`,
          { table: meta.tableName },
        );
      }
      const envelopeRow = hasScheme && scheme !== null && scheme !== undefined;
      if (envelopeRow) {
        // Envelope rows always need complete record identity, even when the
        // projection carries no ciphertext (e.g. a name-only projection).
        for (const column of pkColumns) {
          this.assertCachedIdentityColumn(
            row,
            column,
            meta.tableName,
            'binding',
          );
        }
        if (binding && scheme !== 'per-entity') {
          for (const column of binding.columns) {
            this.assertCachedIdentityColumn(
              row,
              column.column,
              meta.tableName,
              'tenant binding',
            );
          }
        }
      }

      const present = meta.encryptedFields.filter(
        (ef) =>
          Object.hasOwn(row, ef.propertyKey) &&
          row[ef.propertyKey] !== null &&
          row[ef.propertyKey] !== undefined,
      );
      // A projection with no encrypted value carries no field binding.
      if (!present.length) continue;

      // Complete record identity is required for every cached row that does
      // carry ciphertext: it authenticates every field binding regardless of
      // field-level AAD overrides.
      for (const column of pkColumns) {
        this.assertCachedIdentityColumn(row, column, meta.tableName, 'binding');
      }

      // Ciphertext type is validated for lazy fields too: a lazy hit is still
      // decrypted later from the cached raw row, so a plaintext leak must fail
      // at the cache boundary.
      for (const ef of present) {
        if (!(row[ef.propertyKey] instanceof Uint8Array)) {
          throw new YdbEncryptionError(
            'ENCRYPTION_CACHE_INVALID',
            `cached row for table "${meta.tableName}" has a non-Uint8Array ` +
              `ciphertext for field "${ef.propertyKey}"`,
            {
              table: meta.tableName,
              field: ef.propertyKey,
              actualType: typeof row[ef.propertyKey],
            },
          );
        }
      }

      // Security AAD columns are required only for a present field that does
      // not carry an explicit aadOverride (projections intentionally omit them
      // for overridden fields).
      if (present.some((ef) => ef.aadOverride === undefined)) {
        for (const column of meta.aadFields) {
          if (!Object.hasOwn(row, column)) {
            throw new YdbEncryptionError(
              'ENCRYPTION_CACHE_INVALID',
              `cached row for table "${meta.tableName}" is missing the binding column "${column}"`,
              { table: meta.tableName, column },
            );
          }
        }
      }
    }
  }

  /**
   * Decodes a cached envelope at the cache boundary. Structural damage is a
   * cache-integrity failure, so it must surface as ENCRYPTION_CACHE_INVALID
   * rather than later as ENCRYPTION_ENVELOPE_INVALID during hydration.
   */
  private decodeCachedEnvelope(
    bytes: Uint8Array,
    tableName: string,
  ): YdbEnvelopeV1 {
    try {
      return decodeEnvelope(bytes);
    } catch {
      throw new YdbEncryptionError(
        'ENCRYPTION_CACHE_INVALID',
        `cached envelope for table "${tableName}" is not a valid envelope`,
        { table: tableName },
      );
    }
  }

  private tableTag(): string {
    const scope = this.getCacheScope();
    return scope ? `${scope}:${this.entityClass.name}` : this.entityClass.name;
  }

  private pkTag(fingerprint: string): string {
    const scope = this.getCacheScope();
    return scope
      ? `${scope}:${this.entityClass.name}:${fingerprint}`
      : `${this.entityClass.name}:${fingerprint}`;
  }

  /**
   * Physical key columns owned by a primary relation: shadow components and
   * adopted declared columns. Plain declared PK components are not included —
   * bulk updates of join-table keys keep their legacy behavior.
   */
  private relationPrimaryColumns(): string[] {
    const columns = new Set<string>();
    for (const column of getShadowJoinColumns(this.entityClass)) {
      if (column.primary) columns.add(column.databaseName);
    }
    for (const relation of getYdbRelationsMetadata(this.entityClass)) {
      if (relation.shadow !== true) continue;
      const join = resolveRelationJoin(this.entityClass, relation);
      for (const column of join.columns) {
        if (column.primary && column.sourceProperty !== undefined) {
          columns.add(column.databaseName);
        }
      }
    }
    return [...columns];
  }

  /**
   * Deep-copies a prepared physical key so mutable components cannot alias the
   * live entity or a captured row.
   */
  private clonePhysicalKey(source: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [field, value] of Object.entries(source)) {
      out[field] = cloneStoredValue(value);
    }
    return out;
  }

  /**
   * One prepared entity copy per write: every persisted value is deep-cloned
   * (Date/Bytes/arrays/plain objects, including lazy ciphertext), planned FK
   * columns are applied in the entity-facing representation used by
   * AAD/encryption, and suppressed columns (detached `null` clear) are dropped.
   * Lazy pass-through is tracked by column name, not by object identity.
   */
  private preparedEntity(
    source: Record<string, any>,
    values: ReadonlyMap<string, unknown>,
    suppressed?: ReadonlySet<string>,
  ): Record<string, any> {
    const copy: Record<string, any> = {};
    for (const [key, value] of Object.entries(source)) {
      Object.defineProperty(copy, key, {
        value: cloneStoredValue(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (suppressed) {
      for (const column of suppressed) delete copy[column];
    }
    const enums = getYdbEnumMetadata(this.entityClass);
    for (const [column, value] of values) {
      if (suppressed?.has(column)) continue;
      const enumMeta = enums.find((item) => item.propertyKey === column);
      copy[column] = cloneStoredValue(
        enumMeta ? this.convertEnumIn(value, enumMeta) : value,
      );
    }
    return copy;
  }

  /**
   * Lazy columns whose current value is still the pending ciphertext at
   * preparation time. The prepared snapshot holds a clone of the bytes; this
   * set preserves the pass-through decision independently of identity.
   */
  private lazyPendingFields(source: object): Set<string> {
    const pending = lazyPendingCiphertext.get(source);
    const fields = new Set<string>();
    if (!pending) return fields;
    for (const [field, ciphertext] of pending) {
      if ((source as Record<string, any>)[field] === ciphertext) {
        fields.add(field);
      }
    }
    return fields;
  }

  /** Deep-clones an input record (WHERE/patch snapshots) before any await. */
  private cloneRecord(source: Record<string, any>): Record<string, any> {
    const copy: Record<string, any> = {};
    for (const [key, value] of Object.entries(source)) {
      Object.defineProperty(copy, key, {
        value: cloneStoredValue(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return copy;
  }

  /**
   * AAD inputs prepared independently of the effective SET list: an AAD field
   * supplied only through navigation (or captured on a previous write) must
   * keep its value on an update that does not write it (`I4`).
   */
  private preparedAadValues(
    source: Record<string, any>,
    entityValues: Record<string, any>,
    physicalKey?: Record<string, unknown>,
  ): Record<string, any> {
    const meta = this.getMeta();
    if (!meta.aadFields.length) return entityValues;
    const stored = getStoredPhysicalKey(source);
    const values = { ...entityValues };
    const enums = getYdbEnumMetadata(this.entityClass);
    const pkFields = this.getPkFields(meta);
    for (const field of meta.aadFields) {
      const enumMeta = enums.find((item) => item.propertyKey === field);
      // AAD of a physical PK component must match the prepared key bound in
      // WHERE, never the live (possibly mutated) entity field.
      if (pkFields.includes(field)) {
        const prepared = physicalKey?.[field];
        if (prepared !== undefined) {
          values[field] = cloneStoredValue(
            enumMeta ? this.convertEnumIn(prepared, enumMeta) : prepared,
          );
        }
        continue;
      }
      if (values[field] !== undefined) continue;
      if (!stored) continue;
      let storedValue: unknown;
      if (Object.hasOwn(stored, field)) {
        storedValue = stored[field];
      } else {
        for (const relation of getYdbRelationsMetadata(this.entityClass)) {
          if (
            relation.type !== 'many-to-one' ||
            relation.joinColumn !== undefined
          )
            continue;
          const join = resolveRelationJoin(this.entityClass, relation);
          const column = join.columns.find(
            (candidate) => candidate.sourceProperty === field,
          );
          if (!column) continue;
          const tuple = getStoredRelationTuple(source, relation.propertyKey);
          if (tuple?.has(column.databaseName)) {
            storedValue = tuple.get(column.databaseName);
            break;
          }
        }
      }
      if (storedValue === undefined) continue;
      values[field] = cloneStoredValue(
        enumMeta ? this.convertEnumIn(storedValue, enumMeta) : storedValue,
      );
    }
    return values;
  }

  /** Flattened storage values of relation write plans, keyed by physical column. */
  private collectPlanValues(
    plans: readonly RelationWritePlan[],
  ): Map<string, unknown> {
    const values = new Map<string, unknown>();
    for (const plan of plans) {
      for (const value of plan.values) {
        values.set(value.column.databaseName, cloneStoredValue(value.value));
      }
    }
    return values;
  }

  /** Suppressed FK columns of a detached `null` clear. */
  private collectSuppressed(plans: readonly RelationWritePlan[]): Set<string> {
    const suppressed = new Set<string>();
    for (const plan of plans) {
      for (const column of plan.suppress ?? []) suppressed.add(column);
    }
    return suppressed;
  }

  /**
   * Stable physical-column order (I9): the prepared effective column set
   * filtered through `getEntityDbSchema` key order. Never JavaScript property
   * insertion order, so SQL columns, SET columns and parameter order are
   * deterministic across callers and unrelated relations.
   */
  private orderColumns(effective: Iterable<string>): string[] {
    const set = new Set(effective);
    return Object.keys(getEntityDbSchema(this.getMeta())).filter((column) =>
      set.has(column),
    );
  }

  /** Records the prepared relation values on the instance's shadow store. */
  private applyShadowPlan(
    instance: object,
    values: ReadonlyMap<string, unknown>,
  ): void {
    if (values.size) mergeShadowValues(instance, values);
  }

  /** Refreshes the input instance from a RETURNING row after a write. */
  private refreshAfterWrite(
    entity: object,
    row: Record<string, any>,
    preparedRefs?: Readonly<Record<string, unknown>>,
  ): void {
    const shadow = new Map<string, unknown>();
    for (const column of getShadowJoinColumns(this.entityClass)) {
      if (Object.hasOwn(row, column.databaseName)) {
        shadow.set(column.databaseName, row[column.databaseName]);
      }
    }
    setShadowValues(entity, shadow);
    replaceStoredState(entity, row, this.entityClass, preparedRefs);
  }

  /** Makes the bound/recorded insert PK equal to the prepared relation tuple. */
  private applyPlanPrimaryKey(
    pkFilter: Record<string, any>,
    plans: readonly RelationWritePlan[],
  ): Record<string, any> {
    const merged = this.clonePhysicalKey(pkFilter);
    for (const plan of plans) {
      for (const value of plan.values) {
        if (value.column.primary) {
          merged[value.column.databaseName] = cloneStoredValue(value.value);
        }
      }
    }
    return merged;
  }

  /**
   * Copies the module-private state of a hydrated instance (envelope state and
   * shadow FK values) onto a detached snapshot so binding guards see the same
   * tenant/PK context. Neither map is enumerable, so a spread cannot carry them.
   */
  private mirrorInstanceState(
    target: Record<string, any>,
    source: Record<string, any>,
  ): void {
    const envelopeState = getStoredEnvelopeState(source);
    if (envelopeState) setStoredEnvelopeState(target, envelopeState);
    const shadow = new Map<string, unknown>();
    for (const column of getShadowJoinColumns(this.entityClass)) {
      if (hasShadowValue(source, column.databaseName)) {
        shadow.set(
          column.databaseName,
          getShadowValue(source, column.databaseName),
        );
      }
    }
    if (shadow.size) mergeShadowValues(target, shadow);
  }

  /**
   * Synchronous lazy-binding validation at preparation time (before the rekey
   * guard, the empty-SET check and any await). An in-place mutation of a
   * captured mutable PK component keeps the original binding (I5); replacing
   * the key or AAD keeps the established "decrypt first" error.
   */
  private assertPreparedLazyBindings(
    entity: Record<string, any>,
    storedState: Record<string, unknown> | undefined,
    storedRefs: Record<string, unknown> | undefined,
  ): void {
    const changed = this.pendingLazyBindingChanges(
      entity,
      storedState,
      storedRefs,
    );
    if (!changed.length) return;
    throw new Error(
      `Cannot save lazy encrypted field "${changed[0]}" after changing its primary key or AAD. Decrypt it before changing the binding.`,
    );
  }

  /**
   * Fields whose pending lazy ciphertext is no longer valid under the current
   * binding (PK or supplementary AAD changed).
   */
  private pendingLazyBindingChanges(
    entity: Record<string, any>,
    storedState: Record<string, unknown> | undefined,
    storedRefs: Record<string, unknown> | undefined,
  ): string[] {
    const pending = lazyPendingCiphertext.get(entity);
    if (!pending?.size) return [];
    const meta = this.getMeta();
    const changed: string[] = [];
    for (const [field, ciphertext] of pending) {
      if (entity[field] !== ciphertext) continue;
      const ef = meta.encryptedFields.find(
        (item) => item.propertyKey === field && item.lazy,
      );
      if (!ef) continue;
      const source: Record<string, any> = { ...entity };
      this.mirrorInstanceState(source, entity);
      if (storedState) {
        for (const pkField of this.getPkFields(meta)) {
          const captured = storedState[pkField];
          const ref = storedRefs?.[pkField];
          if (
            captured !== undefined &&
            ref !== undefined &&
            source[pkField] === ref
          ) {
            source[pkField] = captured;
          }
        }
      }
      const original = lazyOriginalBindings.get(entity)?.get(field);
      if (original !== this.lazyBinding(meta, source, ef)) {
        changed.push(field);
      }
    }
    return changed;
  }

  /**
   * True when a declared PK component differs from the captured stored key.
   * Mutable in-place mutations keep the captured value (I5), so only a real
   * replacement counts.
   */
  private physicalKeyValueChanged(
    entity: Record<string, any>,
    meta: YdbEntityMetadata,
    storedState: Record<string, unknown> | undefined,
  ): boolean {
    if (!storedState) return false;
    const components = readPhysicalKeyComponents(this.entityClass, entity);
    const byField = new Map(
      components.map((component) => [component.field, component]),
    );
    const dbSchema = getEntityDbSchema(meta);
    for (const field of this.getPkFields(meta)) {
      const captured = storedState[field];
      if (captured === undefined) continue;
      if (!Object.hasOwn(entity, field)) continue;
      const raw = entity[field];
      if (raw === undefined) continue;
      const component = byField.get(field);
      const type = component?.type ?? dbSchema[field];
      const supplied = component?.stored ?? raw;
      if (
        canonicalStoredValue(type, supplied) !==
        canonicalStoredValue(type, captured)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * I2: prepares the attached-update key synchronously, before the empty-SET
   * check and before encryption. Supplied declared physical components are
   * compared with the captured tuple:
   * - primitive: unequal canonical value → rekey error;
   * - mutable (Date/Bytes): same reference as the captured object → in-place
   *   mutation, bind the captured value (I5); a different reference with a
   *   different canonical value → rekey; an equal canonical value is a no-op;
   * - null/missing supplied component → `RELATION_VALUE_REQUIRED`.
   * The returned key is the prepared physical key used by WHERE/AAD/eviction.
   */
  private prepareAttachedPhysicalKey(
    entity: Record<string, any>,
    meta: YdbEntityMetadata,
    storedState: Record<string, unknown>,
    storedRefs: Record<string, unknown> | undefined,
  ): Record<string, any> {
    const components = readPhysicalKeyComponents(this.entityClass, entity);
    const byField = new Map(
      components.map((component) => [component.field, component]),
    );
    const dbSchema = getEntityDbSchema(meta);
    for (const field of this.getPkFields(meta)) {
      const captured = storedState[field];
      if (captured === undefined) continue;
      if (!Object.hasOwn(entity, field)) continue;
      const raw = entity[field];
      if (raw === undefined) continue;
      if (raw === null) {
        throw new YdbRelationError(
          'RELATION_VALUE_REQUIRED',
          `${this.entityClass.name}: primary key component "${field}" cannot be null`,
        );
      }
      const ref = storedRefs?.[field];
      const mutable = raw instanceof Date || ArrayBuffer.isView(raw);
      if (mutable && ref !== undefined && raw === ref) continue;
      const component = byField.get(field);
      const type = component?.type ?? dbSchema[field];
      const supplied = component?.stored ?? raw;
      if (
        canonicalStoredValue(type, supplied) !==
        canonicalStoredValue(type, captured)
      ) {
        throw new Error(
          `Cannot update ${this.entityClass.name}: primary key columns cannot be changed ` +
            `("${field}" differs from the stored key). Delete and re-insert the row instead.`,
        );
      }
    }
    return this.clonePhysicalKey(storedState);
  }

  /**
   * Captures the physical-key component references as they are at preparation
   * time. These are carried through the async write so post-write capture can
   * distinguish an in-place mutation from a replacement performed later.
   */
  private capturePreparedPhysicalKeyRefs(
    entity: Record<string, any>,
  ): Record<string, unknown> {
    const refs: Record<string, unknown> = {
      ...(getStoredPhysicalKeyRefs(entity) ?? {}),
    };
    for (const field of this.getPkFields(this.getMeta())) {
      if (Object.hasOwn(entity, field)) refs[field] = entity[field];
    }
    return refs;
  }

  /** Updates the stored physical/relation tuple after a successful write. */
  private applyStoredPlan(
    instance: object,
    plans: readonly RelationWritePlan[],
    pkFilter: Record<string, any>,
    relationValues: ReadonlyMap<string, unknown>,
    preparedRefs?: Readonly<Record<string, unknown>>,
  ): void {
    for (const plan of plans) {
      const tuple = new Map<string, unknown>();
      for (const value of plan.values) {
        const column = value.column.databaseName;
        tuple.set(column, relationValues.get(column));
      }
      mergeStoredRelationTuple(instance, plan.relation.propertyKey, tuple);
    }
    mergeStoredPhysicalKey(instance, pkFilter, preparedRefs);
  }

  private resolveReadCache(
    op: 'find' | 'findAll' | 'count' | 'query' | 'query-count',
    sql: string,
    values: Record<string, any>,
    projection: string[] | undefined,
    options?: QueryOptions,
    where?: Record<string, any>,
  ):
    | {
        provider: YdbQueryCacheProvider;
        key: string;
        ttlMs: number;
        tags: string[];
      }
    | undefined {
    // Any live transaction (ALS context or an explicit { trx } passed outside
    // it) bypasses the cache: read-your-writes and retry re-execution (#27).
    if (options?.trx !== undefined || getActiveTransaction() !== undefined)
      return undefined;
    if (options?.cache === false) return undefined;
    const provider = this.getCacheProvider();
    if (!provider) return undefined;
    const meta = this.getMeta();
    const tableTag = this.tableTag();
    // Single-row reads carry the PK fingerprint tag so a full-PK write can
    // evict exactly that key without touching sibling rows.
    let pkTag: string | undefined;
    if (where) {
      const fingerprint = this.fullPkFingerprint(meta, where);
      if (fingerprint) pkTag = this.pkTag(fingerprint);
    }
    const explicit = options?.cache;
    if (explicit !== undefined) {
      assertValidCacheTtl(explicit.ttlMs);
      const scope = this.getCacheScope();
      const key =
        explicit.key !== undefined
          ? this.namespaceExplicitCacheKey(explicit.key)
          : buildQueryCacheKey({
              scope,
              table: meta.tableName,
              sql,
              params: values,
              projection,
              eager: getEagerRelations(this.entityClass),
              op,
            });
      const tags = [
        tableTag,
        ...(pkTag ? [pkTag] : []),
        ...(explicit.tags ?? []),
      ];
      return { provider, key, ttlMs: explicit.ttlMs, tags };
    }
    const policy = getYdbCacheOptions(this.entityClass);
    // @YdbCache({ disabled: true }) switches the (possibly inherited) default
    // off; an explicit per-call { cache } above still opts in.
    if (!policy || policy.disabled === true) return undefined;
    // Builder-level counts (op 'query-count') keep a distinct cache key (see
    // buildQueryCacheKey input below) and are covered by an explicit
    // 'query-count' entry or by the broader 'query' entry.
    if (policy.only) {
      const allowed =
        policy.only.includes(op) ||
        (op === 'query-count' && policy.only.includes('query'));
      if (!allowed) return undefined;
    }
    assertValidCacheTtl(policy.ttlMs);
    const scope = this.getCacheScope();
    const prefix = policy.keyPrefix ? `${policy.keyPrefix}:` : '';
    const key = `${prefix}${buildQueryCacheKey({ scope, table: meta.tableName, sql, params: values, projection, eager: getEagerRelations(this.entityClass), op })}`;
    const tags = [tableTag, ...(pkTag ? [pkTag] : []), ...(policy.tags ?? [])];
    return { provider, key, ttlMs: policy.ttlMs, tags };
  }

  private async readThrough<T>(
    op: 'find' | 'findAll' | 'count' | 'query' | 'query-count',
    sql: string,
    values: Record<string, any>,
    projection: string[] | undefined,
    options: QueryOptions | undefined,
    load: () => Promise<{ rows: Record<string, any>[]; result: T }>,
    where?: Record<string, any>,
  ): Promise<T> {
    const resolved = this.resolveReadCache(
      op,
      sql,
      values,
      projection,
      options,
      where,
    );
    if (!resolved) return (await load()).result;
    const cached = (await resolved.provider.get(resolved.key)) as
      Record<string, any>[] | undefined;
    if (cached !== undefined) {
      const rows = this.cloneCacheRows(cached);
      if (op === 'count' || op === 'query-count') {
        // SELECT COUNT(*) always yields exactly one row; anything else means
        // a corrupt/foreign entry under this key — fail loudly instead of
        // leaking an array through the number-typed API. Count hits never
        // contain entity ciphertext/binding columns, so they are validated
        // before entity-row checks.
        if (rows[0]?.cnt === undefined) {
          throw new Error(
            `Invalid cache entry for ${op} on ${this.entityClass.name}: ` +
              'expected a single row with a cnt column.',
          );
        }
        return rows[0].cnt as T;
      }
      this.assertCachedRowsDecryptable(rows);
      const hydrated = await this.hydrate(rows, options);
      if (op === 'find')
        return ((hydrated as unknown as unknown[])[0] ?? null) as T;
      return hydrated as unknown as T;
    }
    const { rows, result } = await load();
    const stored = this.cloneCacheRows(rows);
    // Tag binding travels with set() so remote providers persist it.
    await resolved.provider.set(
      resolved.key,
      stored,
      resolved.ttlMs,
      resolved.tags,
    );
    return result;
  }

  /**
   * Eviction tag from a PREPARED physical key (storage values, I7). Values are
   * canonicalized as storage; enum labels are never reinterpreted here. The
   * same injective encoder as the read side guarantees tag symmetry.
   */
  private storageFingerprint(
    meta: YdbEntityMetadata,
    key: Record<string, unknown>,
  ): string | undefined {
    const parts: Array<readonly [string, string]> = [];
    for (const field of this.getPkFields(meta)) {
      const value = key[field];
      if (value === undefined) return undefined;
      parts.push([field, this.canonicalStorageKeyValue(field, value)]);
    }
    return this.identityFingerprint(parts);
  }

  private async evictAfterWrite(
    where?: Record<string, any>,
    options?: QueryOptions,
    physicalKey?: Record<string, unknown>,
  ): Promise<void> {
    const provider = this.getCacheProvider();
    if (!provider) return;
    const meta = this.getMeta();
    const tableTag = this.tableTag();
    let tags: string[];
    if (physicalKey !== undefined) {
      const fingerprint = this.storageFingerprint(meta, physicalKey);
      tags = fingerprint ? [this.pkTag(fingerprint)] : [tableTag];
    } else if (!where || !Object.keys(where).length) {
      tags = [tableTag];
    } else {
      const fingerprint = this.fullPkFingerprint(meta, where);
      // Full-PK writes evict ONLY the PK tag: sibling rows stay cached.
      tags = fingerprint ? [this.pkTag(fingerprint)] : [tableTag];
    }
    await this.evictTags(tags, options);
  }

  /**
   * Evicts prepared tags with commit-aware transaction semantics: queued to a
   * successful commit inside a transaction, executed immediately otherwise.
   */
  private async evictTags(
    tags: string[],
    options?: QueryOptions,
  ): Promise<void> {
    const provider = this.getCacheProvider();
    if (!provider) return;
    const task = (): Promise<void> => provider.delByTags(tags);
    const active = getActiveTransaction();
    if (options?.trx !== undefined || active !== undefined) {
      // Inside a transaction the eviction is deferred to a successful commit:
      // the write is invisible to others until then, and a rollback must not
      // evict anything. The native onCommit/onRollback hooks fire on the real
      // commit/rollback; without a binding (mocks) the queued task is flushed
      // explicitly via flushCacheEvictsForContext().
      if (active !== undefined) {
        queueCacheEvict(active, task);
        this.hookCommitFlush(active, options?.trx ?? active.trx);
        return;
      }
      if (this.hookCommitTask(task, options?.trx)) return;
      // Explicit trx outside ALS with no native binding (test doubles):
      // evict now — staying stale would be worse than an early evict.
      await task();
      return;
    }
    await task();
  }

  /** Flushes the ALS context queue on commit, discards it on rollback. */
  private hookCommitFlush(
    active: ActiveTransactionContext,
    trxExec: YdbExecutor | undefined,
  ): void {
    if (!trxExec) return;
    if (flushedTxContexts.has(active)) return;
    flushedTxContexts.add(active);
    try {
      const native = getNativeTransaction(trxExec);
      native.onCommit(() => void flushCacheEvictsForContext(active));
      native.onRollback(() => void discardCacheEvictsForContext(active));
    } catch {
      // No native binding (test doubles): the queued task is flushed
      // explicitly via flushCacheEvictsForContext().
    }
  }

  /** Runs the task on commit for an explicit trx outside ALS. */
  private hookCommitTask(
    task: () => Promise<void>,
    trxExec: YdbExecutor | undefined,
  ): boolean {
    if (!trxExec) return false;
    try {
      getNativeTransaction(trxExec).onCommit(() => void task());
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Captures the immutable original envelope/tenant state of a raw row in
   * module-private instance storage (plan AD-4, contract G.2). This performs no
   * decryption and exposes no enumerable property.
   */
  private captureEnvelopeState(
    instance: T,
    row: Record<string, any>,
    meta: YdbEntityMetadata,
  ): void {
    const state = this.readEnvelopeState(row, meta);
    if (state) setStoredEnvelopeState(instance, state);
  }

  /**
   * Pure variant of `captureEnvelopeState`: returns the stored envelope state
   * of a raw row (or undefined when it carries neither synthetic column).
   */
  private readEnvelopeState(
    row: Record<string, any>,
    meta: YdbEntityMetadata,
  ): StoredEnvelopeState | undefined {
    const hasScheme = Object.hasOwn(row, ENVELOPE_SCHEME_COLUMN);
    const hasEnvelope = Object.hasOwn(row, ENVELOPE_COLUMN);
    if (!hasScheme && !hasEnvelope) return undefined;

    const schemeValue = row[ENVELOPE_SCHEME_COLUMN];
    const scheme = typeof schemeValue === 'string' ? schemeValue : null;
    const rawEnvelope = row[ENVELOPE_COLUMN];
    const envelopeBytes =
      rawEnvelope instanceof Uint8Array
        ? rawEnvelope
        : rawEnvelope === null || rawEnvelope === undefined
          ? null
          : new Uint8Array(rawEnvelope as ArrayLike<number>);

    let envelope: YdbEnvelopeV1 | null = null;
    if (envelopeBytes !== null && envelopeBytes.length > 0) {
      try {
        envelope = decodeEnvelope(envelopeBytes);
      } catch {
        // Validation/decryption is a WS3 read concern; capture keeps the raw
        // bytes so the reader can fail with the exact envelope code.
        envelope = null;
      }
    }

    const entityPkValue = this.storagePkValue(meta, row) ?? '';

    let tenantPkValue: string | undefined;
    let tenantValues: Record<string, unknown> | undefined;
    const attached = getEntityRuntime(this.entityClass).encryption;
    let binding = attached?.config.tenantBinding;
    if (!binding) {
      try {
        binding = resolveTenantBinding(this.entityClass);
      } catch {
        binding = undefined;
      }
    }
    if (binding) {
      const values: Record<string, unknown> = {};
      const tuples: unknown[][] = [];
      let complete = true;
      for (const column of binding.columns) {
        const value = row[column.column];
        if (value === null || value === undefined) {
          complete = false;
          break;
        }
        values[column.property] = value;
        tuples.push([
          column.property,
          column.type,
          canonicalStoredValue(column.type, value),
        ]);
      }
      if (complete) {
        tenantValues = values;
        tenantPkValue = JSON.stringify(['pk:v1', tuples]);
      }
    }

    return {
      scheme,
      envelopeBytes,
      envelope,
      entityPkValue,
      ...(tenantPkValue !== undefined ? { tenantPkValue } : {}),
      ...(tenantValues !== undefined ? { tenantValues } : {}),
    };
  }

  /**
   * Creates an entity instance from a DB row.
   * Synthetic {field}_bi columns (blind index) never end up on the instance.
   */
  instantiate(row: Record<string, any>): T {
    const meta = this.getMeta();
    const Ctor = this.entityClass as new () => T;
    const instance = new Ctor();
    const enums = getYdbEnumMetadata(this.entityClass);
    for (const [key, value] of Object.entries(row)) {
      // Only declared columns. Synthetic {field}_bi and ANY column removed from
      // the metadata (#164) are excluded from the instance — otherwise legacy
      // secrets would leak into toJSON()/JSON.stringify().
      if (!Object.hasOwn(meta.schema, key)) continue;
      const enumMeta = enums.find((e) => e.propertyKey === key);
      let converted = this.convertEnumIn(value, enumMeta);
      converted = this.convertJsonIn(key, converted);
      (instance as any)[key] = converted;
    }

    const shadow = new Map<string, unknown>();
    for (const column of getShadowJoinColumns(this.entityClass)) {
      if (Object.hasOwn(row, column.databaseName)) {
        shadow.set(column.databaseName, row[column.databaseName]);
      }
    }
    if (shadow.size) setShadowValues(instance, shadow);
    for (const relation of getYdbRelationsMetadata(this.entityClass)) {
      if (relation.shadow !== true) continue;
      const descriptor = Object.getOwnPropertyDescriptor(
        instance,
        relation.propertyKey,
      );
      if (
        descriptor &&
        'value' in descriptor &&
        descriptor.value === undefined &&
        descriptor.configurable
      ) {
        delete (instance as any)[relation.propertyKey];
      }
    }
    captureStoredState(instance, row, this.entityClass);
    this.captureEnvelopeState(instance, row, meta);

    const lazyFields = meta.encryptedFields.filter((ef) => ef.lazy);
    if (lazyFields.length) {
      const pending = new Map<string, any>();
      const bindings = new Map<string, string>();
      for (const ef of lazyFields) {
        const value = (instance as any)[ef.propertyKey];
        if (value !== null && value !== undefined) {
          pending.set(ef.propertyKey, value);
          bindings.set(
            ef.propertyKey,
            this.lazyBinding(meta, instance as Record<string, any>, ef),
          );
        }
      }
      if (pending.size) {
        lazyPendingCiphertext.set(instance, pending);
        lazyOriginalBindings.set(instance, bindings);
      }
    }
    return instance;
  }

  private async callHooks(
    phase: keyof ReturnType<typeof getLifecycleHooks>,
    instance: any,
  ): Promise<void> {
    const hooks = getLifecycleHooks(this.entityClass);
    const methods = hooks[phase];
    for (const methodName of methods) {
      const fn = instance[methodName];
      if (typeof fn === 'function') {
        await fn.call(instance);
      }
    }
  }

  /**
   * Unified hydration pipeline for SELECT results: decryption ->
   * instantiate -> [eager relations] -> afterFind.
   *
   * Lifecycle semantics (#83):
   * - afterFind fires exactly once per instance within a read operation and
   *   never on an empty result;
   * - hooks of root entities fire after relations are loaded;
   * - related entities (fetchByColumnIn) go through the same pipeline with
   *   `eager: false`: eager depth stays 1, as before #83, which rules out
   *   infinite recursion on cyclic/self-referencing eager relations.
   *
   * `hydrationContext.seen` is an identity guard: an instance already hydrated
   * by this operation will not receive afterFind again.
   */
  private async hydrate(
    raw: Record<string, any>[],
    options?: QueryOptions,
    opts?: { eager?: boolean; afterFind?: boolean },
  ): Promise<T[]> {
    await this.decryptResult(raw, options);
    const result = raw.map((r) => this.instantiate(r));
    if (!result.length) return result;

    const ctx = this.options.hydrationContext ?? {
      seen: new WeakSet<object>(),
    };

    const fresh = result.filter((inst) => !ctx.seen.has(inst));
    for (const inst of fresh) ctx.seen.add(inst);
    if (!fresh.length) return result;

    if (opts?.eager ?? true) {
      await this.loadEagerRelations(fresh, options, ctx);
    }

    // afterFind can be deferred (#16): intermediate levels of a nested eager
    // path fire in post-order — only after their own children are loaded
    // (see YdbEntityRelations.loadRelationPath / fireAfterFindOn).
    if (
      (opts?.afterFind ?? true) &&
      getLifecycleHooks(this.entityClass).afterFind.length
    ) {
      for (const inst of fresh) {
        await this.callHooks('afterFind', inst);
      }
    }
    return result;
  }

  private async runValidation(
    entity: Record<string, any>,
    excludedProperties?: ReadonlySet<string>,
  ): Promise<void> {
    const provider = this.getValidationProvider();
    if (!provider) return;
    if (excludedProperties && excludedProperties.size > 0) {
      if (provider.supportsSelectiveValidation !== true) {
        throw new YdbQueryError(
          'EXPRESSION_VALIDATION_UNSUPPORTED',
          `Validation provider does not support selective expression validation on entity ${this.entityClass.name}`,
        );
      }
      const errors = await provider.validate(entity, {
        excludeProperties: [...excludedProperties],
      });
      if (errors.length) {
        throw new YdbEntityValidationError(this.entityClass.name, errors);
      }
      return;
    }
    const errors = await provider.validate(entity);
    if (errors.length) {
      throw new YdbEntityValidationError(this.entityClass.name, errors);
    }
  }

  private getTenantBindingColumns(): Set<string> {
    const columns = new Set<string>();
    const attached = this.getEnvelopeAttachment();
    let binding = attached?.config.tenantBinding;
    if (!binding) {
      try {
        binding = resolveTenantBinding(this.entityClass);
      } catch {
        binding = undefined;
      }
    }
    for (const column of binding?.columns ?? []) {
      columns.add(column.column);
    }
    return columns;
  }

  private expressionColumnPolicy(
    meta: YdbEntityMetadata,
  ): (column: string, type: YdbPrimitive) => void {
    const encrypted = new Set(meta.encryptedFields.map((f) => f.propertyKey));
    return (column) => {
      if (
        isReservedEncryptionColumn(column) ||
        isSyntheticColumn(meta, column)
      ) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `Managed column "${column}" cannot be referenced by an expression on entity ${this.entityClass.name}`,
        );
      }
      if (encrypted.has(column)) {
        throw new YdbQueryError(
          'EXPRESSION_ENCRYPTED_FIELD',
          `Encrypted field "${column}" cannot be used in an expression on entity ${this.entityClass.name}`,
        );
      }
    };
  }

  private assertWriteExpressionTarget(
    field: string,
    meta: YdbEntityMetadata,
    action: string,
  ): void {
    const encrypted = meta.encryptedFields.some(
      (item) => item.propertyKey === field,
    );
    if (encrypted) {
      throw new YdbQueryError(
        'EXPRESSION_ENCRYPTED_FIELD',
        `Cannot assign an expression to encrypted field "${field}" via ${action} on ${this.entityClass.name}`,
      );
    }
    const managed =
      isReservedEncryptionColumn(field) || isSyntheticColumn(meta, field);
    if (managed) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Cannot assign an expression to managed column "${field}" via ${action} on ${this.entityClass.name}`,
      );
    }
    if (this.getPkFields(meta).includes(field)) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Cannot assign an expression to primary key column "${field}" via ${action} on ${this.entityClass.name}`,
      );
    }
    if (meta.aadFields.includes(field)) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Cannot assign an expression to AAD column "${field}" via ${action} on ${this.entityClass.name}`,
      );
    }
    if (this.getTenantBindingColumns().has(field)) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Cannot assign an expression to tenant-binding column "${field}" via ${action} on ${this.entityClass.name}`,
      );
    }
  }

  private assertWriteExpressionsAllowed(
    source: Record<string, any>,
    meta: YdbEntityMetadata,
    action: string,
  ): Set<string> {
    const allowed = new Set<string>();
    for (const key of collectWriteExpressionFields(source)) {
      this.assertWriteExpressionTarget(key, meta, action);
      allowed.add(key);
    }
    this.assertRelationWriteExpressionsAllowed(source, action);
    return allowed;
  }

  private assertRelationWriteExpressionsAllowed(
    source: Record<string, any>,
    action: string,
  ): void {
    for (const relation of getYdbRelationsMetadata(this.entityClass)) {
      if (isYdbExpression(source[relation.propertyKey])) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `Cannot assign an expression to relation "${relation.propertyKey}" via ${action} on ${this.entityClass.name}`,
        );
      }
      let join: ResolvedRelationJoin;
      try {
        join = resolveRelationJoin(this.entityClass, relation);
      } catch {
        continue;
      }
      const nav = source[relation.propertyKey];
      for (const column of join.columns) {
        if (column.sourceProperty !== undefined) {
          if (isYdbExpression(source[column.sourceProperty])) {
            throw new YdbQueryError(
              'EXPRESSION_CONTEXT',
              `Cannot assign an expression to relation column "${column.databaseName}" via ${action} on ${this.entityClass.name}`,
            );
          }
        }
        if (
          nav !== null &&
          typeof nav === 'object' &&
          !Array.isArray(nav) &&
          isYdbExpression(
            (nav as Record<string, any>)[column.referencedProperty],
          )
        ) {
          throw new YdbQueryError(
            'EXPRESSION_CONTEXT',
            `Cannot assign an expression to relation column "${column.databaseName}" via ${action} on ${this.entityClass.name}`,
          );
        }
      }
    }
  }

  private assertEffectiveWriteExpressionsAllowed(
    data: Record<string, any>,
    effectiveKeys: readonly string[],
    meta: YdbEntityMetadata,
    action: string,
  ): boolean {
    let hasExpression = false;
    for (const key of effectiveKeys) {
      if (!isYdbExpression(data[key])) continue;
      hasExpression = true;
      this.assertWriteExpressionTarget(key, meta, action);
    }
    return hasExpression;
  }

  private getExpressionEvictionNative(
    exec: YdbExecutor,
    code: YdbQueryErrorCode,
  ): NonNullable<ReturnType<typeof getNativeTransaction>> {
    try {
      return getNativeTransaction(exec);
    } catch {
      throw new YdbQueryError(
        code,
        `Cannot coordinate cache eviction for ${this.entityClass.name}: the transaction executor does not expose native commit/rollback hooks`,
      );
    }
  }

  private assertExpressionEvictionObservable(
    exec: YdbExecutor,
    options: QueryOptions | undefined,
    code: YdbQueryErrorCode,
  ): void {
    if (!this.getCacheProvider()) return;
    if (!this.executorInCallerTransaction(exec, options)) return;
    this.getExpressionEvictionNative(exec, code);
  }

  private async scheduleExpressionTableEviction(
    exec: YdbExecutor,
    inTransaction: boolean,
    code: YdbQueryErrorCode,
  ): Promise<void> {
    const provider = this.getCacheProvider();
    if (!provider) return;
    const tableTag = this.tableTag();
    const task = (): Promise<void> => provider.delByTags([tableTag]);
    if (!inTransaction) {
      await task();
      return;
    }
    const native = this.getExpressionEvictionNative(exec, code);
    let state = this.expressionEvictionStates.get(native);
    if (!state) {
      state = { pending: false, registered: false, discarded: false };
      this.expressionEvictionStates.set(native, state);
    }
    if (state.discarded) return;
    state.pending = true;
    if (state.registered) return;
    state.registered = true;
    const current = state;
    native.onCommit(async () => {
      if (!current.pending || current.discarded) return;
      current.pending = false;
      await task();
    });
    native.onRollback(() => {
      current.pending = false;
      current.discarded = true;
    });
  }

  private applyServerExpressionValues(
    target: Record<string, any>,
    raw: Record<string, any> | null,
    expressionKeys: ReadonlySet<string>,
  ): void {
    for (const key of expressionKeys) {
      if (raw && Object.hasOwn(raw, key)) {
        target[key] = this.normalizeStoredValue(key, raw[key]);
      } else {
        delete target[key];
      }
    }
  }

  /**
   * Default SELECT projection: only the entity's declared (physical) columns
   * (#164). SELECT * would also pull in columns removed from the metadata
   * (e.g. a legacy recovery_token) — they must not reach instances or JSON.
   */
  private buildDefaultSelect(meta: YdbEntityMetadata): string {
    return buildPhysicalDefaultSelect(meta).map(quoteIdentifier).join(', ');
  }

  /**
   * Finds a single entity matching the conditions, or null if none match.
   * Requires at least one non-empty WHERE condition — use findAll() to query
   * without filters.
   * @param where filter conditions (supports operators, relations, $and/$or).
   * @param options query options (limit/offset, transaction, etc.).
   * @returns the first matching entity, or null when nothing matches.
   */
  async find(
    where: Record<string, any>,
    options?: QueryOptions,
  ): Promise<T | null> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    this.validateSelectFields(options?.select, meta);
    const effectiveSelect = resolveReadProjection(meta, options?.select);

    const { whereClause, values, keys, dbSchema, fields } =
      await this.buildWhere(where, options);
    if (!whereClause) {
      throw new Error(
        `find() on ${this.entityClass.name} requires at least one condition. ` +
          `Use findAll() to query without filters.`,
      );
    }

    const selectClause = effectiveSelect?.length
      ? effectiveSelect.map(quoteIdentifier).join(', ')
      : this.buildDefaultSelect(meta);
    const sql = `SELECT ${selectClause} FROM ${quoteIdentifier(meta.tableName)} ${whereClause} LIMIT 1`;

    return this.readThrough<T | null>(
      'find',
      sql,
      values,
      effectiveSelect ?? undefined,
      options,
      async () => {
        const query = exec([sql] as unknown as TemplateStringsArray);
        this.bindNormalizedParams(query, values, keys, dbSchema, fields);
        const rows = await this.executeQuery<Record<string, any>[][]>(
          query,
          options,
        );
        const rawRows = rows[0] ?? [];
        if (!rawRows.length) return { rows: [], result: null };
        // Snapshot DB-fidelity rows BEFORE hydration: hydrate/decrypt mutates
        // its input in place, so caching the hydrated array would store
        // plaintext (WS0 / spec §14.2).
        const cacheRows = this.cloneCacheRows(rawRows);
        const [result] = await this.hydrate(rawRows, options);
        return { rows: cacheRows, result };
      },
      where,
    );
  }

  /**
   * Finds all entities matching the conditions. With no explicit limit it
   * returns all matching rows (no implicit LIMIT).
   * @param where filter conditions (defaults to an empty filter).
   * @param options query options (limit/offset semantics, transaction, etc.).
   * @returns the matching entities.
   */
  async findAll(
    where: Record<string, any> = {},
    options?: FindOptions,
  ): Promise<T[]> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const offset = resolveRetrieveOffset(options?.offset);
    const paged = options?.limit !== undefined || offset > 0;
    const explicitOrder = parseOrderClauses(
      options?.orderBy,
      getEntityDbSchema(meta),
      this.entityClass.name,
      isReservedEncryptionColumn,
    );
    let orderClauses = explicitOrder;
    if (paged) {
      const physicalPk = this.getPkFields(meta);
      if (explicitOrder.length === 0) {
        orderClauses = physicalPk.map((field) => ({
          field,
          direction: 'ASC' as const,
        }));
      } else {
        const ordered = new Set(explicitOrder.map((clause) => clause.field));
        orderClauses = [
          ...explicitOrder,
          ...physicalPk
            .filter((field) => !ordered.has(field))
            .map((field) => ({ field, direction: 'ASC' as const })),
        ];
      }
    }
    this.validateSelectFields(options?.select, meta);
    const effectiveSelect = resolveReadProjection(meta, options?.select);

    const { whereClause, values, keys, dbSchema, fields } =
      await this.buildWhere(where, options);
    const selectClause = effectiveSelect?.length
      ? effectiveSelect.map(quoteIdentifier).join(', ')
      : this.buildDefaultSelect(meta);
    // YDB YQL rejects a bare OFFSET without LIMIT, so the tail is built as:
    // explicit limit → LIMIT n OFFSET m; no limit and no offset → no tail at
    // all; offset without limit → LIMIT 2^53-1 (effectively unbounded, the
    // server accepts it as no effective cap).
    const tail =
      options?.limit !== undefined
        ? `LIMIT ${resolveRetrieveLimit(options.limit)} OFFSET ${offset}`
        : offset > 0
          ? `LIMIT ${UNBOUNDED_RETRIEVE_LIMIT} OFFSET ${offset}`
          : '';
    const orderSql = orderClauses
      .map((clause) => `${quoteIdentifier(clause.field)} ${clause.direction}`)
      .join(', ');
    const sql = orderClauses.length
      ? `SELECT ${selectClause} FROM ${quoteIdentifier(meta.tableName)}${whereClause ? ` ${whereClause}` : ''} ORDER BY ${orderSql}${tail ? ` ${tail}` : ''}`
      : `SELECT ${selectClause} FROM ${quoteIdentifier(meta.tableName)} ${whereClause}${tail ? ` ${tail}` : ''}`;

    return this.readThrough<T[]>(
      'findAll',
      sql,
      values,
      effectiveSelect ?? undefined,
      options,
      async () => {
        const query = exec([sql] as unknown as TemplateStringsArray);
        this.bindNormalizedParams(query, values, keys, dbSchema, fields);
        const rows = await this.executeQuery<Record<string, any>[][]>(
          query,
          options,
        );
        const rawRows = rows[0] ?? [];
        const cacheRows = this.cloneCacheRows(rawRows);
        const result = await this.hydrate(rawRows, options);
        return { rows: cacheRows, result };
      },
      where,
    );
  }

  /**
   * Reads all matching rows in ordered pages. Use a transaction for a consistent snapshot.
   * @deprecated Use findAll() instead.
   */
  async findAllPaged(
    where: Record<string, any> = {},
    options?: QueryOptions & { pageSize?: number },
  ): Promise<T[]> {
    const pageSize = options?.pageSize ?? MAX_RETRIEVE_LIMIT;
    if (
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > MAX_RETRIEVE_LIMIT
    ) {
      throw new Error('pageSize must be an integer between 1 and 1000.');
    }
    if (
      options?.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) || options.limit < 0)
    ) {
      throw new Error('Invalid LIMIT: expected a non-negative safe integer.');
    }
    const meta = this.getMeta();
    const physicalPk = this.getPkFields(meta);
    if (!physicalPk.length)
      throw new Error(
        'findAllPaged() requires a primary key for stable ordering.',
      );
    const result: T[] = [];
    const maximum = options?.limit ?? Infinity;
    let offset = resolveRetrieveOffset(options?.offset);
    const exec = this.getExecutor(options?.trx);
    this.validateSelectFields(options?.select, meta);
    const projection = resolveReadProjection(meta, options?.select);
    const select = projection?.length
      ? projection.map(quoteIdentifier).join(', ')
      : this.buildDefaultSelect(meta);
    const { whereClause, values, keys, dbSchema, fields } =
      await this.buildWhere(where, options);
    const order = physicalPk.map(quoteIdentifier).join(', ');
    while (result.length < maximum) {
      options?.signal?.throwIfAborted();
      const limit = Math.min(pageSize, maximum - result.length);
      const sql = `SELECT ${select} FROM ${quoteIdentifier(meta.tableName)} ${whereClause} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`;
      const query = exec([sql] as unknown as TemplateStringsArray);
      this.bindNormalizedParams(query, values, keys, dbSchema, fields);
      const rows = await this.executeQuery<Record<string, any>[][]>(
        query,
        options,
      );
      const page = rows[0] ?? [];
      result.push(...(await this.hydrate(page, options)));
      if (page.length < limit) break;
      offset += page.length;
    }
    return result;
  }

  /**
   * Counts entities matching the conditions.
   * @param where filter conditions (defaults to an empty filter).
   * @param options query options.
   * @returns the number of matching rows.
   */
  async count(
    where: Record<string, any> = {},
    options?: QueryOptions,
  ): Promise<number> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();

    const { whereClause, values, keys, dbSchema, fields } =
      await this.buildWhere(where, options);
    const sql = `SELECT COUNT(*) AS cnt FROM ${quoteIdentifier(meta.tableName)} ${whereClause}`;

    return this.readThrough<number>(
      'count',
      sql,
      values,
      undefined,
      options,
      async () => {
        const query = exec([sql] as unknown as TemplateStringsArray);
        this.bindNormalizedParams(query, values, keys, dbSchema, fields);
        const rows = await this.executeQuery<Record<string, any>[][]>(
          query,
          options,
        );
        const result = toSafeCount(rows[0]?.[0]?.cnt);
        return { rows: rows[0] ?? [], result };
      },
      where,
    );
  }

  /** Alias for find(). */
  async findOneBy(
    where: Record<string, any>,
    options?: QueryOptions,
  ): Promise<T | null> {
    return this.find(where, options);
  }

  /** Alias for findAll(). */
  async findBy(
    where: Record<string, any>,
    options?: FindOptions,
  ): Promise<T[]> {
    return this.findAll(where, options);
  }

  /** Returns a fluent query builder scoped to this entity. */
  query(): YdbQueryBuilder<T> {
    if (this.getOwnTablePrefixOverride() !== undefined) {
      throw new TablePrefixUnsupportedError(
        `query() is not supported on an own-table prefix repository for ${this.entityClass.name}`,
      );
    }
    return new YdbQueryBuilder<T>(this.entityClass);
  }

  /**
   * Keyset pagination ordered by the requested columns plus the missing
   * physical primary-key tie-breakers (NULL last in either direction).
   */
  async keyset(options: KeysetOptions): Promise<KeysetPage<T>> {
    const meta = this.getMeta();
    const plan = planKeyset(meta, options);
    if (plan.limit === 0) {
      return { items: [], nextAfter: options.after ?? null };
    }
    const whereBuilt = await this.buildWhere(options.where ?? {});
    const sql = buildKeysetSql(plan, whereBuilt.whereClause);
    const exec = this.getExecutor();
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindNormalizedParams(
      query,
      whereBuilt.values,
      whereBuilt.keys,
      whereBuilt.dbSchema,
      whereBuilt.fields,
    );
    for (const binding of plan.cursorBindings) {
      query.parameter(binding.name, binding.value);
    }
    const rows = await this.executeQuery<Record<string, any>[][]>(query);
    const rawRows = rows[0] ?? [];
    const hasMore = rawRows.length > plan.limit;
    const emitted = hasMore ? rawRows.slice(0, plan.limit) : rawRows;
    const nextAfter =
      hasMore && emitted.length
        ? extractKeysetNextAfter(plan, emitted[emitted.length - 1])
        : null;
    const items = await this.hydrate(emitted);
    return { items, nextAfter };
  }

  /** @internal Bridge for YdbQueryBuilder. */
  async executeSelect(
    sql: string,
    values: Record<string, any>,
    keys: string[],
    dbSchema: Record<string, YdbPrimitive>,
    options?: QueryOptions,
    fields?: Record<string, string>,
  ): Promise<T[]> {
    return this.readThrough<T[]>(
      'query',
      sql,
      values,
      undefined,
      options,
      async () => {
        const exec = this.getExecutor(options?.trx);
        const query = exec([sql] as unknown as TemplateStringsArray);
        this.bindNormalizedParams(query, values, keys, dbSchema, fields);
        const rows = await this.executeQuery<Record<string, any>[][]>(
          query,
          options,
        );
        const rawRows = rows[0] ?? [];
        const cacheRows = this.cloneCacheRows(rawRows);
        const result = await this.hydrate(rawRows, options);
        return { rows: cacheRows, result };
      },
    );
  }

  /** @internal Raw projection execution without hydration/decryption. */
  async executeRaw(
    sql: string,
    values: Record<string, any>,
    keys: string[],
    dbSchema: Record<string, YdbPrimitive>,
    options: QueryOptions | undefined,
    fields: Record<string, string> | undefined,
    projection: readonly RawProjectionField[],
    decodeOptions?: RawDecodeOptions,
  ): Promise<Record<string, any>[]> {
    const exec = this.getExecutor(options?.trx);
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindNormalizedParams(query, values, keys, dbSchema, fields);
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    return decodeRawRows(rows[0] ?? [], projection, decodeOptions);
  }

  /** @internal Bridge for YdbQueryBuilder. */
  async executeCount(
    sql: string,
    values: Record<string, any>,
    keys: string[],
    dbSchema: Record<string, YdbPrimitive>,
    options?: QueryOptions,
    fields?: Record<string, string>,
  ): Promise<number> {
    return this.readThrough<number>(
      'query-count',
      sql,
      values,
      undefined,
      options,
      async () => {
        const exec = this.getExecutor(options?.trx);
        const query = exec([sql] as unknown as TemplateStringsArray);
        this.bindNormalizedParams(query, values, keys, dbSchema, fields);
        const rows = await this.executeQuery<Record<string, any>[][]>(
          query,
          options,
        );
        const result = toSafeCount(rows[0]?.[0]?.cnt);
        return { rows: rows[0] ?? [], result };
      },
    );
  }

  /**
   * Upserts an entity: updates it if every PK component is set, otherwise
   * inserts it (auto-filling a `uuid` / timestamp columns as needed).
   * @param entity the entity to persist (mutated by timestamp/uuid fill).
   * @param options query options.
   * @returns the persisted entity.
   */
  async save(entity: T | YdbWriteInput<T>, options?: QueryOptions): Promise<T> {
    const meta = this.getMeta();
    const source = entity as Record<string, any>;
    for (const field of this.getPkFields(meta)) {
      if (isYdbExpression(source[field])) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `Cannot assign an expression to primary key column "${field}" via save on ${this.entityClass.name}`,
        );
      }
    }
    const storedKey = getStoredPhysicalKey(entity);
    const components = readPhysicalKeyComponents(
      this.entityClass,
      entity as Record<string, any>,
    );
    const hasPk =
      (storedKey !== undefined &&
        this.getPkFields(meta).every(
          (field) => storedKey[field] !== undefined,
        )) ||
      (components.length > 0 &&
        components.every(
          (component) =>
            component.present &&
            component.value !== undefined &&
            component.value !== null,
        ));
    if (hasPk) {
      return this.update(entity as T, options);
    }
    return this.insert(entity as T, options);
  }

  /**
   * Reads one row by the resolved physical key. Bypasses public WHERE
   * normalization so stored enum ordinals are bound directly.
   */
  private async findByPhysicalKey(
    filter: Record<string, any>,
    options?: QueryOptions,
  ): Promise<T | null> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);
    const fields = this.getPkFields(meta);
    const whereClause = fields
      .map((field, index) => `${quoteIdentifier(field)} = $pk${index}`)
      .join(' AND ');
    const sql =
      `SELECT ${this.buildDefaultSelect(meta)} FROM ${quoteIdentifier(meta.tableName)} ` +
      `WHERE ${whereClause} LIMIT 1`;
    const query = exec([sql] as unknown as TemplateStringsArray);
    fields.forEach((field, index) => {
      query.parameter(
        `pk${index}`,
        mapToYdb(dbSchema[field], filter[field], field),
      );
    });
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    const raw = rows[0]?.[0] ?? null;
    if (!raw) return null;
    const [entity] = await this.hydrate([raw], options);
    return entity ?? null;
  }

  private async insert(entity: T, options?: QueryOptions): Promise<T> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const { tableName, schema } = meta;
    const dbSchema = getEntityDbSchema(meta);

    if (schema['uuid'] && !(entity as any).uuid) {
      (entity as any).uuid = this.generateUuid();
    }

    const createDateCol = this.getCreateDateColumn();
    const updateDateCol = this.getUpdateDateColumn();
    if (createDateCol && (entity as any)[createDateCol] === undefined) {
      (entity as any)[createDateCol] = new Date();
    }
    if (updateDateCol && (entity as any)[updateDateCol] === undefined) {
      (entity as any)[updateDateCol] = new Date();
    }

    await this.callHooks('beforeInsert', entity);

    // Pipeline order (contract §3): validation may mutate the entity, so it
    // runs before plans/keys are prepared.
    const validationExpressionFields = collectWriteExpressionFields(
      entity as Record<string, any>,
    );
    await this.runValidation(
      entity as Record<string, any>,
      validationExpressionFields,
    );
    const allowedExpressionFields = this.assertWriteExpressionsAllowed(
      entity as Record<string, any>,
      meta,
      'insert',
    );
    if (allowedExpressionFields.size > 0) {
      this.assertExpressionEvictionObservable(
        exec,
        options,
        'SAVE_CACHE_COMMIT_UNSUPPORTED',
      );
    }

    const relationPlans = buildRelationWritePlan(
      this.entityClass,
      entity as Record<string, any>,
      'insert',
    );
    const relationValues = this.collectPlanValues(relationPlans);

    const pkFilter = this.applyPlanPrimaryKey(
      this.requirePkValues(meta, entity as Record<string, any>, 'insert'),
      relationPlans,
    );

    // One prepared snapshot per row BEFORE any SQL/encryption: later mutation
    // of the live entity cannot change the bound columns, the AAD inputs or
    // the stored key (I1).
    const entityValues = this.preparedEntity(
      entity as Record<string, any>,
      relationValues,
    );
    const aadValues = this.preparedAadValues(
      entity as Record<string, any>,
      entityValues,
      pkFilter,
    );
    const preparedRefs = this.capturePreparedPhysicalKeyRefs(
      entity as Record<string, any>,
    );
    const envelopeInsert =
      this.getEnvelopeAttachment() && meta.encryptedFields.length
        ? await this.runEnvelopeInsert(
            entity as Record<string, any>,
            entityValues,
            aadValues,
            pkFilter,
            relationValues,
            dbSchema,
            tableName,
            exec,
            options,
          )
        : undefined;
    const data =
      envelopeInsert?.data ??
      (await this.encryptEntity(
        entityValues,
        entity,
        pkFilter,
        aadValues,
        this.lazyPendingFields(entity),
      ));
    let insertExpressionKeys =
      envelopeInsert?.expressionKeys ?? new Set<string>();
    if (!envelopeInsert) {
      const keys = this.orderColumns([
        ...Object.keys(data).filter(
          (k) =>
            data[k] !== undefined &&
            Object.hasOwn(dbSchema, k) &&
            !relationValues.has(k),
        ),
        ...relationValues.keys(),
      ]);
      insertExpressionKeys = new Set(
        keys.filter((k) => !relationValues.has(k) && isYdbExpression(data[k])),
      );
      const hasWriteExpression = insertExpressionKeys.size > 0;
      if (hasWriteExpression) {
        this.assertExpressionEvictionObservable(
          exec,
          options,
          'SAVE_CACHE_COMMIT_UNSUPPORTED',
        );
      }
      const columns = keys.map(quoteIdentifier).join(', ');
      const usedNames = new Set(keys);
      const sink: ExpressionParamSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const binder = createExpressionBinder(sink, { usedNames });
      const columnPolicy = this.expressionColumnPolicy(meta);
      const values = keys
        .map((k) => {
          if (!insertExpressionKeys.has(k)) return `$${k}`;
          return renderWriteAssignment({
            expression: data[k] as YdbExpression,
            target: 'values',
            column: k,
            entityName: this.entityClass.name,
            schema: dbSchema,
            encryptedFields: new Set(
              meta.encryptedFields.map((f) => f.propertyKey),
            ),
            checkColumn: columnPolicy,
            bind: binder,
            normalizeLiteral: (value, _type, column) =>
              column ? this.normalizeWhereValue(column, value) : value,
          }).sql;
        })
        .join(', ');

      const sql =
        `UPSERT INTO ${quoteIdentifier(tableName)} (${columns}) VALUES (${values})` +
        (hasWriteExpression ? ' RETURNING *' : '');

      const query = exec([sql] as unknown as TemplateStringsArray);
      this.bindWriteParams(
        query,
        data,
        keys.filter((k) => !insertExpressionKeys.has(k)),
        relationValues,
        dbSchema,
      );
      if (hasWriteExpression) {
        this.bindNormalizedParams(
          query,
          sink.values,
          sink.keys,
          sink.dbSchema,
          sink.fields,
        );
      }

      const rows = await this.executeQuery<Record<string, any>[][]>(
        query,
        options,
      );
      if (hasWriteExpression) {
        await this.scheduleExpressionTableEviction(
          exec,
          this.executorInCallerTransaction(exec, options),
          'SAVE_CACHE_COMMIT_UNSUPPORTED',
        );
        this.applyServerExpressionValues(
          entity as Record<string, any>,
          rows?.[0]?.[0] ?? null,
          insertExpressionKeys,
        );
      }
    }

    this.applyShadowPlan(entity, relationValues);
    this.applyStoredPlan(
      entity,
      relationPlans,
      pkFilter,
      relationValues,
      preparedRefs,
    );
    await this.callHooks('afterInsert', entity);
    if (insertExpressionKeys.size === 0) {
      await this.evictAfterWrite(undefined, options, pkFilter);
    }

    return entity;
  }

  /**
   * Envelope insert orchestration (contract G.1/G.3): prepares an immutable
   * plan, writes the data row, and atomically creates missing tenant key state
   * in one `serializableReadWrite` transaction (spec §11.2).
   */
  private async runEnvelopeInsert(
    entitySource: Record<string, any>,
    entityValues: Record<string, any>,
    aadValues: Record<string, any>,
    pkFilter: Record<string, any>,
    relationValues: ReadonlyMap<string, unknown>,
    dbSchema: Record<string, YdbPrimitive>,
    tableName: string,
    exec: YdbExecutor,
    options?: QueryOptions,
  ): Promise<{ data: Record<string, any>; expressionKeys: Set<string> }> {
    const meta = this.getMeta();
    const entityPkValue = this.pkValueForContext(meta, entityValues, pkFilter);
    if (!entityPkValue) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `insert of ${this.entityClass.name} requires the complete entity primary key`,
        { entity: this.entityClass.name },
      );
    }
    const expressionKeys = new Set(
      Object.keys(entityValues).filter(
        (k) =>
          Object.hasOwn(dbSchema, k) &&
          !relationValues.has(k) &&
          isYdbExpression(entityValues[k]),
      ),
    );
    const hasExpression = expressionKeys.size > 0;
    const expressionFragments = new Map<string, string>();
    let expressionSink: ExpressionParamSink | undefined;
    if (hasExpression) {
      this.assertExpressionEvictionObservable(
        exec,
        options,
        'SAVE_CACHE_COMMIT_UNSUPPORTED',
      );
      expressionSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const usedNames = new Set([
        ...Object.keys(dbSchema),
        ...relationValues.keys(),
      ]);
      const binder = createExpressionBinder(expressionSink, { usedNames });
      const columnPolicy = this.expressionColumnPolicy(meta);
      const encryptedSet = new Set(
        meta.encryptedFields.map((f) => f.propertyKey),
      );
      for (const key of expressionKeys) {
        const rendered = renderWriteAssignment({
          expression: entityValues[key] as YdbExpression,
          target: 'values',
          column: key,
          entityName: this.entityClass.name,
          schema: dbSchema,
          encryptedFields: encryptedSet,
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        expressionFragments.set(key, rendered.sql);
      }
    }

    let writer = this.createEnvelopeWriter(exec);
    let attempts = 0;
    for (;;) {
      const plan: YdbEnvelopeWritePlan = await writer.prepareInsert(
        entityValues,
        {
          entityPkValue,
          aadSource: aadValues,
          tenantSource: entitySource,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
      const data: Record<string, any> = { ...entityValues };
      writer.applyToRow(plan, data);

      const keys = this.orderColumns([
        ...Object.keys(data).filter(
          (k) =>
            data[k] !== undefined &&
            Object.hasOwn(dbSchema, k) &&
            !relationValues.has(k),
        ),
        ...relationValues.keys(),
      ]);
      const columns = keys.map(quoteIdentifier).join(', ');
      const values = keys
        .map((k) =>
          expressionKeys.has(k)
            ? (expressionFragments.get(k) as string)
            : `$${k}`,
        )
        .join(', ');
      const sql =
        `INSERT INTO ${quoteIdentifier(tableName)} (${columns}) VALUES (${values})` +
        (hasExpression ? ' RETURNING *' : '');
      const buildQuery = (db: YdbExecutor): YdbQuery => {
        const query = db([sql] as unknown as TemplateStringsArray);
        this.bindWriteParams(
          query,
          data,
          keys.filter((k) => !expressionKeys.has(k)),
          relationValues,
          dbSchema,
        );
        if (hasExpression && expressionSink) {
          this.bindNormalizedParams(
            query,
            expressionSink.values,
            expressionSink.keys,
            expressionSink.dbSchema,
            expressionSink.fields,
          );
        }
        return query;
      };

      const pending = writer.hasPendingKeyFamily(plan);
      const callerOwned = this.executorInCallerTransaction(exec, options);
      let keyRowsWritten = false;
      // `doomedFailure` may itself be `undefined` (a rejection without a
      // reason), so the doomed state is tracked by its own flag.
      let doomed = false;
      let doomedFailure: unknown;
      if (pending && callerOwned) {
        // A caller-owned transaction can be committed by the caller after a
        // failure between the TEK insert and the data insert. Register a
        // before-commit guard: any post-TEK failure dooms the transaction so
        // the SDK rolls it back instead of committing key rows alone.
        try {
          getNativeTransaction(exec).onCommit(() => {
            if (doomed) {
              throw doomedFailure instanceof Error
                ? doomedFailure
                : new Error(
                    'envelope insert failed after key rows were written',
                  );
            }
          });
        } catch {
          throw new YdbEncryptionError(
            'ENCRYPTION_MODE_INVALID',
            `cannot guarantee atomic TEK creation for ${this.entityClass.name}: ` +
              'a caller-owned transaction must expose its native commit hook',
            { entity: this.entityClass.name },
          );
        }
      }
      let raw: Record<string, any> | null = null;
      try {
        if (!pending) {
          const rows = await this.executeQuery<Record<string, any>[][]>(
            buildQuery(exec),
            options,
          );
          if (hasExpression) {
            await this.scheduleExpressionTableEviction(
              exec,
              this.executorInCallerTransaction(exec, options),
              'SAVE_CACHE_COMMIT_UNSUPPORTED',
            );
            raw = rows?.[0]?.[0] ?? null;
          }
        } else if (callerOwned) {
          // Bind the data parameters BEFORE the first mutation: a binding
          // failure must not leave committed TEK rows in a caller transaction
          // that the caller later commits.
          const query = buildQuery(exec);
          options?.signal?.throwIfAborted();
          await writer.insertPendingKeyFamily(plan, exec);
          keyRowsWritten = true;
          const rows = await this.executeQuery<Record<string, any>[][]>(
            query,
            options,
          );
          if (hasExpression) {
            await this.scheduleExpressionTableEviction(
              exec,
              true,
              'SAVE_CACHE_COMMIT_UNSUPPORTED',
            );
            raw = rows?.[0]?.[0] ?? null;
          }
        } else {
          const rows = await exec
            .transaction({ isolation: 'serializableReadWrite' })
            .execute(async (trx) => {
              options?.signal?.throwIfAborted();
              await writer.insertPendingKeyFamily(plan, trx);
              const result = await this.executeQuery<Record<string, any>[][]>(
                buildQuery(trx),
                options,
              );
              if (hasExpression) {
                await this.scheduleExpressionTableEviction(
                  trx,
                  true,
                  'SAVE_CACHE_COMMIT_UNSUPPORTED',
                );
              }
              return result;
            });
          if (hasExpression) raw = rows?.[0]?.[0] ?? null;
        }
      } catch (error) {
        if (pending && callerOwned && keyRowsWritten) {
          doomed = true;
          doomedFailure = error;
        }
        writer.release(plan);
        if (
          pending &&
          !callerOwned &&
          isTekClaimConflict(error) &&
          attempts < 2
        ) {
          // A caller-owned transaction must surface the abort so the caller
          // retries the whole operation in a fresh transaction.
          attempts += 1;
          writer = this.createEnvelopeWriter(exec);
          continue;
        }
        throw error;
      }

      writer.afterWrite(entitySource, plan);
      writer.release(plan);
      if (hasExpression) {
        this.applyServerExpressionValues(entitySource, raw, expressionKeys);
      }
      return { data, expressionKeys };
    }
  }

  private async update(entity: T, options?: QueryOptions): Promise<T> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const { tableName } = meta;
    const dbSchema = getEntityDbSchema(meta);
    const pkFields = this.getPkFields(meta);
    const envelopeUpdate =
      this.isEnvelopeEntity() && meta.encryptedFields.length > 0;

    const entityRecord = entity as Record<string, any>;
    const updateDateCol = this.getUpdateDateColumn();
    if (updateDateCol && !isYdbExpression(entityRecord[updateDateCol])) {
      entityRecord[updateDateCol] = new Date();
    }

    await this.callHooks('beforeUpdate', entity);

    // Pipeline order (contract §3): validate before preparing the write.
    const validationExpressionFields =
      collectWriteExpressionFields(entityRecord);
    await this.runValidation(entityRecord, validationExpressionFields);
    const allowedExpressionFields = this.assertWriteExpressionsAllowed(
      entityRecord,
      meta,
      'update',
    );
    if (allowedExpressionFields.size > 0) {
      this.assertExpressionEvictionObservable(
        exec,
        options,
        'SAVE_CACHE_COMMIT_UNSUPPORTED',
      );
    }

    const storedState = getStoredPhysicalKey(entity);
    const storedRefs = getStoredPhysicalKeyRefs(entity);
    const lazyFields = this.lazyPendingFields(entity);

    // Preparation is synchronous: lazy-binding validation, key validation and
    // the prepared physical key all happen before the empty-SET check and
    // before any await/encryption callback can touch the live entity.
    // A tenant move reloads and rewrites every field, including lazy ones, so
    // the pending-lazy binding guard does not apply to it.
    const envelopeStored = envelopeUpdate
      ? getStoredEnvelopeState(entityRecord)
      : undefined;
    const envelopeTenantMove =
      envelopeUpdate && this.isEnvelopeTenantMove(entityRecord, envelopeStored);
    // An AAD-only binding change (no PK replacement) reloads and rewrites the
    // whole row instead of failing on pending lazy ciphertext; a PK change must
    // still fail, since the row cannot be located under a new key.
    const envelopeForceReload =
      envelopeUpdate &&
      !envelopeTenantMove &&
      this.pendingLazyBindingChanges(entityRecord, storedState, storedRefs)
        .length > 0 &&
      !this.physicalKeyValueChanged(entityRecord, meta, storedState);
    if (!envelopeTenantMove && !envelopeForceReload) {
      this.assertPreparedLazyBindings(entityRecord, storedState, storedRefs);
    }
    const storedKeyComplete =
      storedState !== undefined &&
      pkFields.every((field) => storedState[field] !== undefined);
    const pkFilter = storedKeyComplete
      ? this.prepareAttachedPhysicalKey(
          entityRecord,
          meta,
          storedState,
          storedRefs,
        )
      : this.clonePhysicalKey(
          this.requirePkValues(meta, entityRecord, 'update'),
        );

    const relationPlans = buildRelationWritePlan(
      this.entityClass,
      entityRecord,
      'update',
    );
    const relationValues = this.collectPlanValues(relationPlans);
    const suppressed = this.collectSuppressed(relationPlans);

    // One prepared snapshot per row: SQL, AAD, stored capture and cache
    // eviction all read these values (I1).
    const entityValues = this.preparedEntity(
      entityRecord,
      relationValues,
      suppressed,
    );
    const rawKeys = this.orderColumns(
      Object.keys(entityValues).filter(
        (k) =>
          !pkFields.includes(k) &&
          !suppressed.has(k) &&
          entityValues[k] !== undefined &&
          Object.hasOwn(dbSchema, k),
      ),
    );
    if (!rawKeys.length && !envelopeUpdate) {
      throw new Error(
        `Cannot update ${this.entityClass.name}: no fields to update — ` +
          `entity contains only primary key and/or undefined values`,
      );
    }

    const preparedRefs = this.capturePreparedPhysicalKeyRefs(entityRecord);
    const preparedAadValues = this.preparedAadValues(
      entityRecord,
      entityValues,
      pkFilter,
    );
    if (envelopeUpdate) {
      return this.runEnvelopeUpdate({
        entitySource: entityRecord,
        entityValues,
        aadValues: preparedAadValues,
        stored: envelopeStored,
        lazyPending: lazyFields,
        ...(envelopeForceReload ? { forceReload: true } : {}),
        pkFilter,
        relationValues,
        suppressed,
        dbSchema,
        tableName,
        exec,
        options,
        preparedRefs,
      });
    }
    const data = await this.encryptEntity(
      entityValues,
      entity,
      pkFilter,
      preparedAadValues,
      lazyFields,
    );
    const keys = this.orderColumns([
      ...Object.keys(data).filter(
        (k) =>
          !pkFields.includes(k) &&
          !suppressed.has(k) &&
          data[k] !== undefined &&
          Object.hasOwn(dbSchema, k) &&
          !relationValues.has(k),
      ),
      ...[...relationValues.keys()].filter((k) => !pkFields.includes(k)),
    ]);
    const updateExpressionKeys = new Set(
      keys.filter((k) => !relationValues.has(k) && isYdbExpression(data[k])),
    );
    const hasWriteExpression = updateExpressionKeys.size > 0;
    if (hasWriteExpression) {
      this.assertEffectiveWriteExpressionsAllowed(data, keys, meta, 'update');
    }
    const usedNames = new Set([...keys, ...pkFields]);
    const sink: ExpressionParamSink = {
      values: {},
      keys: [],
      dbSchema: {},
      fields: {},
      nextParam: createParamAllocator('e'),
    };
    const binder = createExpressionBinder(sink, { usedNames });
    const columnPolicy = this.expressionColumnPolicy(meta);
    const setClause = keys
      .map((k) => {
        if (!updateExpressionKeys.has(k)) {
          return `${quoteIdentifier(k)} = $${k}`;
        }
        const rendered = renderWriteAssignment({
          expression: data[k] as YdbExpression,
          target: 'set',
          column: k,
          entityName: this.entityClass.name,
          schema: dbSchema,
          encryptedFields: new Set(
            meta.encryptedFields.map((f) => f.propertyKey),
          ),
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        return `${quoteIdentifier(k)} = ${rendered.sql}`;
      })
      .join(', ');
    const whereClause = pkFields
      .map((f) => `${quoteIdentifier(f)} = $${f}`)
      .join(' AND ');

    if (hasWriteExpression) {
      this.assertExpressionEvictionObservable(
        exec,
        options,
        'SAVE_CACHE_COMMIT_UNSUPPORTED',
      );
    }

    const sql = `
      UPDATE ${quoteIdentifier(tableName)}
      SET ${setClause}
      WHERE ${whereClause}
      RETURNING *
    `;
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindWriteParams(
      query,
      data,
      keys.filter((k) => !updateExpressionKeys.has(k)),
      relationValues,
      dbSchema,
    );
    this.bindNormalizedParams(query, pkFilter, pkFields, dbSchema);
    if (hasWriteExpression) {
      this.bindNormalizedParams(
        query,
        sink.values,
        sink.keys,
        sink.dbSchema,
        sink.fields,
      );
    }

    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    if (hasWriteExpression) {
      await this.scheduleExpressionTableEviction(
        exec,
        this.executorInCallerTransaction(exec, options),
        'SAVE_CACHE_COMMIT_UNSUPPORTED',
      );
    }
    const raw = rows[0]?.[0] ?? null;
    if (!raw) {
      const pkDescription = pkFields
        .map((f) => `${f}=${String(pkFilter[f])}`)
        .join(', ');
      throw new Error(
        `Entity ${this.entityClass.name} with ${pkDescription} not found — nothing to update`,
      );
    }
    await this.decryptResult(raw);
    if (hasWriteExpression) {
      this.applyServerExpressionValues(entityRecord, raw, updateExpressionKeys);
    }
    this.refreshAfterWrite(entity, raw, preparedRefs);
    if (!hasWriteExpression) {
      await this.evictAfterWrite(undefined, options, pkFilter);
    }
    return this.instantiate(raw);
  }

  /**
   * Envelope update orchestration (contract G.3/H.1).
   *
   * An ordinary save is one UPDATE statement: the EEK is reused (rewrapped to
   * the current TEK when needed) and only supplied fields are rewritten. A full
   * reload — mode/tenant change, `per-write` EEK, Legacy conversion or missing
   * captured state — runs read + decrypt + write in one serializableReadWrite
   * transaction guarded by a CAS on the old `_ydb_envelope` bytes.
   */
  private async runEnvelopeUpdate(args: {
    entitySource: Record<string, any>;
    entityValues: Record<string, any>;
    aadValues: Record<string, any>;
    stored: StoredEnvelopeState | undefined;
    lazyPending: ReadonlySet<string>;
    /** Force the full-reload transaction (AAD-only binding change). */
    forceReload?: boolean;
    pkFilter: Record<string, any>;
    relationValues: ReadonlyMap<string, unknown>;
    suppressed: ReadonlySet<string>;
    dbSchema: Record<string, YdbPrimitive>;
    tableName: string;
    exec: YdbExecutor;
    options?: QueryOptions;
    preparedRefs: Readonly<Record<string, unknown>>;
  }): Promise<T> {
    const meta = this.getMeta();
    const entityPkValue = this.pkValueForContext(
      meta,
      args.entityValues,
      args.pkFilter,
    );
    if (!entityPkValue) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `update of ${this.entityClass.name} requires the complete entity primary key`,
        { entity: this.entityClass.name },
      );
    }
    const probe = this.createEnvelopeWriter(args.exec);
    const needsReload =
      args.forceReload === true ||
      probe.requiresFullReload(args.stored, args.entitySource);
    let raw: Record<string, any>;
    if (!needsReload) {
      const writer = this.createEnvelopeWriter(args.exec);
      const plan = await writer.prepareUpdate(args.entityValues, {
        entityPkValue,
        aadSource: args.aadValues,
        tenantSource: args.entitySource,
        ...(args.stored !== undefined ? { stored: args.stored } : {}),
        lazyPending: args.lazyPending,
        ...(args.options?.signal ? { signal: args.options.signal } : {}),
      });
      try {
        raw = await this.executeEnvelopeUpdate({
          writer,
          plan,
          args,
          db: args.exec,
          casOldEnvelope: undefined,
          previousTenantPk: args.stored?.tenantPkValue,
        });
      } finally {
        writer.release(plan);
      }
    } else {
      const reloaded = await this.runEnvelopeReloadUpdate(args, entityPkValue);
      if (!reloaded) {
        throw new Error(
          `Entity ${this.entityClass.name} not found — nothing to update`,
        );
      }
      raw = reloaded;
    }

    const updateExpressionKeys = new Set(
      Object.keys(args.entityValues).filter((key) =>
        isYdbExpression(args.entityValues[key]),
      ),
    );
    await this.decryptResult(raw);
    if (updateExpressionKeys.size > 0) {
      this.applyServerExpressionValues(
        args.entitySource,
        raw,
        updateExpressionKeys,
      );
    }
    this.refreshAfterWrite(args.entitySource, raw, args.preparedRefs);
    if (updateExpressionKeys.size === 0) {
      await this.evictAfterWrite(undefined, args.options, args.pkFilter);
    }
    return this.instantiate(raw);
  }

  /**
   * Full-reload update used by the required-reload paths: one
   * `serializableReadWrite` transaction per attempt, CAS on the previous
   * envelope bytes, retry from a fresh read after a concurrent write.
   */
  private async runEnvelopeReloadUpdate(
    args: {
      entitySource: Record<string, any>;
      entityValues: Record<string, any>;
      aadValues: Record<string, any>;
      stored: StoredEnvelopeState | undefined;
      lazyPending: ReadonlySet<string>;
      pkFilter: Record<string, any>;
      relationValues: ReadonlyMap<string, unknown>;
      suppressed: ReadonlySet<string>;
      dbSchema: Record<string, YdbPrimitive>;
      tableName: string;
      exec: YdbExecutor;
      options?: QueryOptions;
      preparedRefs: Readonly<Record<string, unknown>>;
    },
    entityPkValue: string,
    /** Complete original predicate, re-evaluated on every attempt. */
    guard?: YdbWherePredicate,
  ): Promise<Record<string, any> | null> {
    const callerOwned = this.executorInCallerTransaction(
      args.exec,
      args.options,
    );

    if (callerOwned) {
      try {
        return await this.runEnvelopeReloadOnce(
          args,
          entityPkValue,
          args.exec,
          guard,
        );
      } catch (error) {
        if (error instanceof EnvelopeCasConflictError) {
          throw new YdbEncryptionError(
            'ENCRYPTION_ROTATION_CONFLICT',
            `concurrent write changed ${this.entityClass.name}; retry the operation`,
            { entity: this.entityClass.name },
          );
        }
        throw error;
      }
    }

    for (
      let attempt = 0;
      attempt < ENVELOPE_UPDATE_CAS_ATTEMPTS;
      attempt += 1
    ) {
      try {
        return await args.exec
          .transaction({ isolation: 'serializableReadWrite' })
          .execute((trx) =>
            this.runEnvelopeReloadOnce(args, entityPkValue, trx, guard),
          );
      } catch (error) {
        if (
          error instanceof EnvelopeCasConflictError ||
          isTekClaimConflict(error) ||
          isTransientYdbError(error)
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new YdbEncryptionError(
      'ENCRYPTION_ROTATION_CONFLICT',
      `concurrent write conflict persisted for ${this.entityClass.name} after ` +
        `${ENVELOPE_UPDATE_CAS_ATTEMPTS} attempts`,
      { entity: this.entityClass.name },
    );
  }

  /**
   * One full-reload attempt on the supplied executor. The caller owns the
   * transaction boundary (single-row save or enrolled `updateBy`).
   */
  private async runEnvelopeReloadOnce(
    args: {
      entitySource: Record<string, any>;
      entityValues: Record<string, any>;
      aadValues: Record<string, any>;
      stored: StoredEnvelopeState | undefined;
      lazyPending: ReadonlySet<string>;
      pkFilter: Record<string, any>;
      relationValues: ReadonlyMap<string, unknown>;
      suppressed: ReadonlySet<string>;
      dbSchema: Record<string, YdbPrimitive>;
      tableName: string;
      exec: YdbExecutor;
      options?: QueryOptions;
      preparedRefs: Readonly<Record<string, unknown>>;
    },
    entityPkValue: string,
    db: YdbExecutor,
    guard?: YdbWherePredicate,
  ): Promise<Record<string, any> | null> {
    const writer = this.createEnvelopeWriter(db);
    const row = await this.selectPhysicalRowByPk(
      db,
      args.pkFilter,
      args.dbSchema,
      args.options,
      guard,
    );
    if (!row) {
      if (guard) return null;
      const pkDescription = this.getPkFields(this.getMeta())
        .map((field) => `${field}=${String(args.pkFilter[field])}`)
        .join(', ');
      throw new Error(
        `Entity ${this.entityClass.name} with ${pkDescription} not found — nothing to update`,
      );
    }
    const stored = this.readEnvelopeState(row, this.getMeta());
    if (!stored || stored.scheme === null) {
      const provider = this.getEncryptionProvider();
      if (!provider) {
        throw new YdbEncryptionError(
          'ENCRYPTION_LEGACY_PROVIDER_MISSING',
          `update of ${this.entityClass.name} must convert a Legacy row but no legacy ` +
            `encryption provider is configured`,
          { entity: this.entityClass.name },
        );
      }
      await this.decryptLegacyRowInPlace(row, provider, true);
    } else {
      const reader = this.createEnvelopeReader(db);
      await reader.decryptRow(row, {
        includeLazy: true,
        ...(args.options?.signal ? { signal: args.options.signal } : {}),
      });
    }

    const fullPlaintext: Record<string, string | null> = {};
    for (const ef of this.getMeta().encryptedFields) {
      const value = row[ef.propertyKey];
      fullPlaintext[ef.propertyKey] =
        value === undefined || value === null ? null : String(value);
    }

    // A tenant FK may itself participate in the entity PK. The rewritten row
    // must then be authenticated and keyed by the NEW complete PK tuple, not
    // the key that located it.
    const newPkRow: Record<string, any> = { ...row };
    let pkChanged = false;
    for (const field of this.getPkFields(this.getMeta())) {
      if (!Object.hasOwn(args.entityValues, field)) continue;
      newPkRow[field] = this.normalizeWhereValue(
        field,
        args.entityValues[field],
      );
      pkChanged = true;
    }
    const effectivePkValue = pkChanged
      ? (this.storagePkValue(this.getMeta(), newPkRow) ?? entityPkValue)
      : entityPkValue;

    const aadSource = {
      ...this.normalizeAadSource(row),
      ...args.aadValues,
    };
    if (pkChanged) {
      const meta = this.getMeta();
      const pkFields = this.getPkFields(meta);
      for (const field of meta.aadFields) {
        if (!pkFields.includes(field)) continue;
        if (
          Object.hasOwn(args.entityValues, field) &&
          args.entityValues[field] !== undefined &&
          !isYdbExpression(args.entityValues[field])
        ) {
          aadSource[field] = cloneStoredValue(args.entityValues[field]);
        } else if (Object.hasOwn(newPkRow, field)) {
          aadSource[field] = this.normalizeStoredValue(field, newPkRow[field]);
        }
      }
    }

    const plan = await writer.prepareUpdate(args.entityValues, {
      entityPkValue: effectivePkValue,
      aadSource,
      tenantSource: { ...row, ...args.entityValues },
      ...(stored !== undefined ? { stored } : {}),
      lazyPending: args.lazyPending,
      fullPlaintext,
      ...(args.options?.signal ? { signal: args.options.signal } : {}),
    });
    let callerGuard: YdbCallerTransactionGuard | undefined;
    try {
      // Register/revalidate the guard BEFORE the pending TEK insert: a
      // missing native commit hook must fail closed before any write. Inside
      // the try so a failure still releases the plan.
      callerGuard = this.createCallerTxGuard(
        db,
        args.options,
        `update of ${this.entityClass.name}`,
      );
      if (writer.hasPendingKeyFamily(plan)) {
        await writer.insertPendingKeyFamily(plan, db);
      }
      return await this.executeEnvelopeUpdate({
        writer,
        plan,
        args,
        db,
        casOldEnvelope:
          row[ENVELOPE_COLUMN] instanceof Uint8Array
            ? row[ENVELOPE_COLUMN]
            : null,
        previousTenantPk: stored?.tenantPkValue,
        ...(guard !== undefined ? { guard } : {}),
        sourceRow: row,
        ...(callerGuard !== undefined ? { callerTxGuard: callerGuard } : {}),
        transactionalExecutor: true,
      });
    } catch (error) {
      callerGuard?.doom(error);
      throw error;
    } finally {
      writer.release(plan);
    }
  }

  /**
   * Reads one complete physical row by its resolved primary key, or by the
   * complete guard predicate when one is supplied (re-evaluated every attempt).
   */
  private async selectPhysicalRowByPk(
    db: YdbExecutor,
    pkFilter: Record<string, any>,
    dbSchema: Record<string, YdbPrimitive>,
    options?: QueryOptions,
    guard?: YdbWherePredicate,
  ): Promise<Record<string, any> | null> {
    const meta = this.getMeta();
    const fields = this.getPkFields(meta);
    const where = guard
      ? guard.whereClause.replace(/^WHERE /, '')
      : fields
          .map((field, index) => `${quoteIdentifier(field)} = $pk${index}`)
          .join(' AND ');
    const sql =
      `SELECT ${this.buildDefaultSelect(meta)} FROM ${quoteIdentifier(meta.tableName)} ` +
      `WHERE ${where} LIMIT 1`;
    const query = db([sql] as unknown as TemplateStringsArray);
    if (guard) {
      this.bindNormalizedParams(
        query,
        guard.values,
        guard.keys,
        guard.dbSchema,
        guard.fields,
      );
    } else {
      fields.forEach((field, index) => {
        query.parameter(
          `pk${index}`,
          mapToYdb(dbSchema[field], pkFilter[field], field),
        );
      });
    }
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    return rows[0]?.[0] ?? null;
  }

  /**
   * Applies an update plan as one UPDATE. `casOldEnvelope` guards the write:
   * `undefined` = no guard, `null` = the previous envelope must be NULL, bytes
   * = the previous envelope must equal them. A guarded update that matches no
   * row throws `EnvelopeCasConflictError`.
   */
  private async executeEnvelopeUpdate(input: {
    writer: YdbEnvelopeWriter;
    plan: YdbEnvelopeWritePlan;
    args: {
      entityValues: Record<string, any>;
      pkFilter: Record<string, any>;
      relationValues: ReadonlyMap<string, unknown>;
      suppressed: ReadonlySet<string>;
      dbSchema: Record<string, YdbPrimitive>;
      tableName: string;
      options?: QueryOptions;
    };
    db: YdbExecutor;
    casOldEnvelope: Uint8Array | null | undefined;
    previousTenantPk: string | undefined;
    /** Complete original predicate, enforced atomically with the write. */
    guard?: YdbWherePredicate;
    /** Full source row; required when a rekey must insert the destination. */
    sourceRow?: Record<string, any>;
    /** Doom guard registered before the first write of a caller transaction. */
    callerTxGuard?: YdbCallerTransactionGuard;
    /** True when `db` is a transaction executor owned by the ORM or caller. */
    transactionalExecutor?: boolean;
  }): Promise<Record<string, any>> {
    const meta = this.getMeta();
    const pkFields = this.getPkFields(meta);
    const { plan, args, db } = input;
    const data: Record<string, any> = { ...args.entityValues };
    input.writer.applyToRow(plan, data);

    // A tenant move rewrites the tenant FK columns in the same statement, even
    // when the relation write plan did not observe the navigation change.
    if (
      input.previousTenantPk !== undefined &&
      plan.tenantPkValue !== undefined &&
      plan.tenantPkValue !== input.previousTenantPk
    ) {
      for (const column of plan.tenantColumns ?? []) {
        data[column.column] = column.value;
      }
    }

    // Tenant columns owned by a move may themselves be PK components; those
    // must be written even though an ordinary update never rewrites its key.
    const moveColumns = new Set(
      (plan.tenantColumns ?? []).map((column) => column.column),
    );
    const writablePk = (key: string) =>
      !pkFields.includes(key) || moveColumns.has(key);
    const keys = this.orderColumns([
      ...Object.keys(data).filter(
        (k) =>
          writablePk(k) &&
          !args.suppressed.has(k) &&
          data[k] !== undefined &&
          Object.hasOwn(args.dbSchema, k) &&
          !args.relationValues.has(k),
      ),
      ...[...args.relationValues.keys()].filter(writablePk),
    ]);

    // Distinct opaque parameter namespaces: SET values never share a name with
    // the PK lookup, the guard predicate or the CAS token. No physical column
    // name can collide because SET binds by index, not by column name.
    const setNames = keys.map((_key, index) => `s${index}`);
    const pkNames = pkFields.map((_field, index) => `k${index}`);
    const expressionKeys = new Set(
      keys.filter(
        (key) => !args.relationValues.has(key) && isYdbExpression(data[key]),
      ),
    );
    const hasExpression = expressionKeys.size > 0;
    const transactional =
      input.transactionalExecutor ??
      this.executorInCallerTransaction(db, args.options);
    const expressionFragments = new Map<string, string>();
    let expressionSink: ExpressionParamSink | undefined;
    if (hasExpression) {
      if (this.getCacheProvider() && transactional) {
        this.getExpressionEvictionNative(db, 'SAVE_CACHE_COMMIT_UNSUPPORTED');
      }
      expressionSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const binder = createExpressionBinder(expressionSink, {
        usedNames: new Set(setNames),
      });
      const columnPolicy = this.expressionColumnPolicy(meta);
      const encryptedSet = new Set(
        meta.encryptedFields.map((f) => f.propertyKey),
      );
      for (const key of expressionKeys) {
        const rendered = renderWriteAssignment({
          expression: data[key] as YdbExpression,
          target: 'set',
          column: key,
          entityName: this.entityClass.name,
          schema: args.dbSchema,
          encryptedFields: encryptedSet,
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        expressionFragments.set(key, rendered.sql);
      }
    }
    const setClause = keys
      .map((key, index) =>
        expressionKeys.has(key)
          ? `${quoteIdentifier(key)} = ${expressionFragments.get(key) as string}`
          : `${quoteIdentifier(key)} = $${setNames[index]}`,
      )
      .join(', ');
    const whereClause = pkFields
      .map((field, index) => `${quoteIdentifier(field)} = $${pkNames[index]}`)
      .join(' AND ');

    // A rekey moves a PK-resident tenant FK: reject a destination collision
    // before touching the row.
    const newPkFilter: Record<string, unknown> = { ...args.pkFilter };
    for (const column of plan.tenantColumns ?? []) {
      if (pkFields.includes(column.column)) {
        newPkFilter[column.column] = column.value;
      }
    }
    const rekeyed = pkFields.some(
      (field) =>
        this.canonicalStorageKeyValue(field, newPkFilter[field]) !==
        this.canonicalStorageKeyValue(field, args.pkFilter[field]),
    );
    if (rekeyed) {
      const destinationWhere = pkFields
        .map((field, index) => `${quoteIdentifier(field)} = $d${index}`)
        .join(' AND ');
      const destinationQuery = db([
        `SELECT ${pkFields.map(quoteIdentifier).join(', ')} FROM ` +
          `${quoteIdentifier(args.tableName)} WHERE ${destinationWhere} LIMIT 1`,
      ] as unknown as TemplateStringsArray);
      pkFields.forEach((field, index) => {
        destinationQuery.parameter(
          `d${index}`,
          mapToYdb(args.dbSchema[field], newPkFilter[field], field),
        );
      });
      const collision = await this.executeQuery<Record<string, any>[][]>(
        destinationQuery,
        args.options,
      );
      if (collision[0]?.length) {
        throw new YdbEncryptionError(
          'ENCRYPTION_ROTATION_CONFLICT',
          `tenant move of ${this.entityClass.name} would collide with an ` +
            `existing destination primary key`,
          { entity: this.entityClass.name },
        );
      }
      // YDB cannot UPDATE a primary-key column: move by inserting the
      // destination row and deleting the source, atomically.
      return this.executeEnvelopeRekey(input, data, newPkFilter);
    }

    const guardClause = input.guard
      ? ` AND (${input.guard.whereClause.replace(/^WHERE /, '')})`
      : '';
    let sql = `UPDATE ${quoteIdentifier(args.tableName)} SET ${setClause} WHERE ${whereClause}${guardClause}`;
    if (input.casOldEnvelope === null) {
      sql += ` AND ${quoteIdentifier(ENVELOPE_COLUMN)} IS NULL`;
    } else if (input.casOldEnvelope !== undefined) {
      sql += ` AND ${quoteIdentifier(ENVELOPE_COLUMN)} = $envelope_cas`;
    }
    sql += ' RETURNING *';

    const query = db([sql] as unknown as TemplateStringsArray);
    const enums = getYdbEnumMetadata(this.entityClass);
    keys.forEach((key, index) => {
      if (expressionKeys.has(key)) return;
      let value: unknown;
      if (args.relationValues.has(key)) {
        value = args.relationValues.get(key);
      } else {
        const enumMeta = enums.find((item) => item.propertyKey === key);
        value = this.convertEnumOut(data[key], enumMeta);
        value = this.convertJsonOut(key, value);
      }
      query.parameter(
        setNames[index],
        mapToYdb(args.dbSchema[key], value, key),
      );
    });
    pkFields.forEach((field, index) => {
      query.parameter(
        pkNames[index],
        mapToYdb(args.dbSchema[field], args.pkFilter[field], field),
      );
    });
    if (input.guard) {
      this.bindNormalizedParams(
        query,
        input.guard.values,
        input.guard.keys,
        input.guard.dbSchema,
        input.guard.fields,
      );
    }
    if (input.casOldEnvelope !== undefined && input.casOldEnvelope !== null) {
      query.parameter(
        'envelope_cas',
        mapToYdb('Bytes', input.casOldEnvelope, ENVELOPE_COLUMN),
      );
    }
    if (hasExpression && expressionSink) {
      this.bindNormalizedParams(
        query,
        expressionSink.values,
        expressionSink.keys,
        expressionSink.dbSchema,
        expressionSink.fields,
      );
    }
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      args.options,
    );
    if (hasExpression) {
      await this.scheduleExpressionTableEviction(
        db,
        transactional,
        'SAVE_CACHE_COMMIT_UNSUPPORTED',
      );
    }
    const raw = rows[0]?.[0] ?? null;
    if (!raw) {
      if (input.casOldEnvelope !== undefined) {
        throw new EnvelopeCasConflictError();
      }
      const pkDescription = pkFields
        .map((f) => `${f}=${String(args.pkFilter[f])}`)
        .join(', ');
      throw new Error(
        `Entity ${this.entityClass.name} with ${pkDescription} not found — nothing to update`,
      );
    }
    return raw;
  }

  /**
   * PK-resident tenant move: insert the rewritten destination row and delete
   * the source row under the original predicate and CAS in the caller's
   * transaction (YDB rejects `UPDATE ... SET` on PK columns).
   */
  private async executeEnvelopeRekey(
    input: {
      writer: YdbEnvelopeWriter;
      plan: YdbEnvelopeWritePlan;
      args: {
        entityValues: Record<string, any>;
        pkFilter: Record<string, any>;
        relationValues: ReadonlyMap<string, unknown>;
        suppressed: ReadonlySet<string>;
        dbSchema: Record<string, YdbPrimitive>;
        tableName: string;
        options?: QueryOptions;
      };
      db: YdbExecutor;
      casOldEnvelope: Uint8Array | null | undefined;
      previousTenantPk: string | undefined;
      guard?: YdbWherePredicate;
      sourceRow?: Record<string, any>;
      callerTxGuard?: YdbCallerTransactionGuard;
      /** True when `db` is a transaction executor owned by the ORM or caller. */
      transactionalExecutor?: boolean;
    },
    data: Record<string, any>,
    newPkFilter: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    const meta = this.getMeta();
    const pkFields = this.getPkFields(meta);
    const { args, db, sourceRow } = input;
    if (!sourceRow) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `tenant move rekey of ${this.entityClass.name} requires the complete source row`,
        { entity: this.entityClass.name },
      );
    }

    // The source row carries storage values for untouched columns; encrypted
    // fields come from the immutable plan (every field is re-encrypted by a
    // move). Patched/entity-facing values override the source.
    const encrypted = new Set(
      meta.encryptedFields.map((field) => field.propertyKey),
    );
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sourceRow)) {
      if (encrypted.has(key)) continue;
      merged[key] = value;
    }
    for (const [key, value] of Object.entries(data)) merged[key] = value;
    for (const [key, value] of args.relationValues) merged[key] = value;

    const columns = this.orderColumns(
      Object.keys(merged).filter(
        (key) => Object.hasOwn(args.dbSchema, key) && merged[key] !== undefined,
      ),
    );
    const insertNames = columns.map((_column, index) => `i${index}`);
    const expressionKeys = new Set(
      columns.filter(
        (key) =>
          !args.relationValues.has(key) &&
          Object.hasOwn(data, key) &&
          isYdbExpression(data[key]),
      ),
    );
    const hasExpression = expressionKeys.size > 0;
    const expressionFragments = new Map<string, string>();
    let expressionSink: ExpressionParamSink | undefined;
    if (hasExpression) {
      expressionSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const binder = createExpressionBinder(expressionSink, {
        usedNames: new Set(insertNames),
      });
      const columnPolicy = this.expressionColumnPolicy(meta);
      const encryptedSet = new Set(
        meta.encryptedFields.map((field) => field.propertyKey),
      );
      // YDB forbids table-column references in an INSERT ... VALUES list, so
      // column operands (e.g. inc()'s current value) are bound from the source
      // row instead of quoting the column identifier.
      const columnReference = (column: string, type: string): string => {
        const raw = Object.hasOwn(sourceRow, column) ? sourceRow[column] : null;
        return binder(
          raw === undefined ? null : raw,
          type as Parameters<typeof binder>[1],
        );
      };
      for (const key of expressionKeys) {
        const rendered = renderWriteAssignment({
          expression: data[key] as YdbExpression,
          target: 'set',
          column: key,
          entityName: this.entityClass.name,
          schema: args.dbSchema,
          encryptedFields: encryptedSet,
          checkColumn: columnPolicy,
          bind: binder,
          columnReference,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        expressionFragments.set(key, rendered.sql);
      }
    }
    const insertSql =
      `INSERT INTO ${quoteIdentifier(args.tableName)} ` +
      `(${columns.map(quoteIdentifier).join(', ')}) VALUES ` +
      `(${columns
        .map((key, index) =>
          expressionKeys.has(key)
            ? (expressionFragments.get(key) as string)
            : `$${insertNames[index]}`,
        )
        .join(', ')})`;
    const insert = db([insertSql] as unknown as TemplateStringsArray);
    const enums = getYdbEnumMetadata(this.entityClass);
    columns.forEach((key, index) => {
      if (expressionKeys.has(key)) return;
      let value: unknown;
      if (args.relationValues.has(key)) {
        value = args.relationValues.get(key);
      } else if (Object.hasOwn(data, key)) {
        const enumMeta = enums.find((item) => item.propertyKey === key);
        value = this.convertEnumOut(data[key], enumMeta);
        value = this.convertJsonOut(key, value);
      } else {
        // Raw storage value from the selected source row.
        value = merged[key];
      }
      insert.parameter(
        insertNames[index],
        mapToYdb(args.dbSchema[key], value, key),
      );
    });
    if (hasExpression && expressionSink) {
      this.bindNormalizedParams(
        insert,
        expressionSink.values,
        expressionSink.keys,
        expressionSink.dbSchema,
        expressionSink.fields,
      );
    }
    // The caller-owned guard must already exist before the first write. It is
    // registered by the reload/bulk path (before pending TEK creation) or, as a
    // fallback, here before the destination INSERT.
    const guard =
      input.callerTxGuard ??
      this.createCallerTxGuard(
        db,
        args.options,
        `tenant move of ${this.entityClass.name}`,
      );
    let destinationWritten = false;

    try {
      await this.executeQuery(insert, args.options);
      destinationWritten = true;
      if (hasExpression) {
        const transactional =
          input.transactionalExecutor ??
          this.executorInCallerTransaction(db, args.options);
        if (this.getCacheProvider() && transactional) {
          this.getExpressionEvictionNative(db, 'SAVE_CACHE_COMMIT_UNSUPPORTED');
        }
        await this.scheduleExpressionTableEviction(
          db,
          transactional,
          'SAVE_CACHE_COMMIT_UNSUPPORTED',
        );
      }

      const sourceWhere = input.guard
        ? input.guard.whereClause.replace(/^WHERE /, '')
        : pkFields
            .map((field, index) => `${quoteIdentifier(field)} = $r${index}`)
            .join(' AND ');
      let deleteSql = `DELETE FROM ${quoteIdentifier(args.tableName)} WHERE ${sourceWhere}`;
      if (input.casOldEnvelope === null) {
        deleteSql += ` AND ${quoteIdentifier(ENVELOPE_COLUMN)} IS NULL`;
      } else if (input.casOldEnvelope !== undefined) {
        deleteSql += ` AND ${quoteIdentifier(ENVELOPE_COLUMN)} = $envelope_cas`;
      }
      deleteSql += ` RETURNING ${pkFields.map(quoteIdentifier).join(', ')}`;
      const deletion = db([deleteSql] as unknown as TemplateStringsArray);
      if (input.guard) {
        this.bindNormalizedParams(
          deletion,
          input.guard.values,
          input.guard.keys,
          input.guard.dbSchema,
          input.guard.fields,
        );
      } else {
        pkFields.forEach((field, index) => {
          deletion.parameter(
            `r${index}`,
            mapToYdb(args.dbSchema[field], args.pkFilter[field], field),
          );
        });
      }
      if (input.casOldEnvelope !== undefined && input.casOldEnvelope !== null) {
        deletion.parameter(
          'envelope_cas',
          mapToYdb('Bytes', input.casOldEnvelope, ENVELOPE_COLUMN),
        );
      }
      const deleted = await this.executeQuery<Record<string, any>[][]>(
        deletion,
        args.options,
      );
      if (!deleted[0]?.length) {
        if (input.casOldEnvelope !== undefined) {
          throw new EnvelopeCasConflictError();
        }
        throw new Error(
          `Entity ${this.entityClass.name} not found — nothing to update`,
        );
      }

      const raw = await this.selectPhysicalRowByPk(
        db,
        newPkFilter,
        args.dbSchema,
        args.options,
      );
      if (!raw) {
        throw new Error(
          `Entity ${this.entityClass.name} destination row not found after move`,
        );
      }
      return raw;
    } catch (error) {
      if (destinationWritten) guard?.doom(error);
      throw error;
    }
  }

  /**
   * Inserts many entities in batches (grouped by identical column sets, up to
   * BATCH_SIZE rows per UPSERT). Auto-fills `uuid`/timestamp columns and runs
   * beforeInsert/afterInsert lifecycle hooks for each entity. Encryption
   * preprocessing and the encrypted copies are bounded to the current SQL batch
   * with an explicit concurrency ceiling (#234).
   * @param entities rows to insert.
   * @param options query options.
   * @returns the inserted entities (mutated by uuid/timestamp fill).
   */
  async insertMany(
    entities: T[] | YdbWriteInput<T>[],
    options?: QueryOptions,
  ): Promise<T[]> {
    if (!entities.length) return [];
    const inputs = entities as Array<T | YdbWriteInput<T>>;

    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const { tableName } = meta;
    const dbSchema = getEntityDbSchema(meta);
    const envelopeInsertMany =
      this.isEnvelopeEntity() && meta.encryptedFields.length > 0;

    if (meta.schema['uuid']) {
      for (const e of inputs) {
        if (!(e as any).uuid) (e as any).uuid = this.generateUuid();
      }
    }

    const createDateCol = this.getCreateDateColumn();
    const updateDateCol = this.getUpdateDateColumn();
    if (createDateCol || updateDateCol) {
      for (const e of inputs) {
        if (createDateCol && (e as any)[createDateCol] === undefined) {
          (e as any)[createDateCol] = new Date();
        }
        if (updateDateCol && (e as any)[updateDateCol] === undefined) {
          (e as any)[updateDateCol] = new Date();
        }
      }
    }

    // beforeInsert: as in insert() — before validation, encryption and
    // parameter building; field mutations from the hooks reach the DB.
    for (const e of inputs) {
      await this.callHooks('beforeInsert', e);
    }

    // Validation may mutate the entity: run it before any key/plan is
    // prepared so SQL, encryption and stored state share one key (I1).
    const validationExpressionFields = inputs.map((e) =>
      collectWriteExpressionFields(e as Record<string, any>),
    );
    for (let index = 0; index < inputs.length; index += 1) {
      await this.runValidation(
        inputs[index] as Record<string, any>,
        validationExpressionFields[index],
      );
    }
    for (const e of inputs) {
      this.assertWriteExpressionsAllowed(
        e as Record<string, any>,
        meta,
        'insertMany',
      );
    }

    // The whole batch is prepared BEFORE any SQL: relation plans, normalized
    // FK values, ordinary column values, physical keys and AAD inputs are
    // snapshotted per row, so a mutation during the first statement can never
    // change a later bind, ciphertext input or captured key (I1/§3). A
    // conflict or incomplete tuple still fails the batch without partial SQL.
    const prepared = inputs.map((entity) => {
      const plans = buildRelationWritePlan(
        this.entityClass,
        entity as Record<string, any>,
        'insert',
      );
      const relationValues = this.collectPlanValues(plans);
      const entityValues = this.preparedEntity(
        entity as Record<string, any>,
        relationValues,
      );
      const pkFilter = this.applyPlanPrimaryKey(
        this.requirePkValues(meta, entity as Record<string, any>, 'insert'),
        plans,
      );
      const aadValues = this.preparedAadValues(
        entity as Record<string, any>,
        entityValues,
        pkFilter,
      );
      return {
        plans,
        relationValues,
        entityValues,
        aadValues,
        pkFilter,
        lazyFields: this.lazyPendingFields(entity),
        preparedRefs: this.capturePreparedPhysicalKeyRefs(
          entity as Record<string, any>,
        ),
      };
    });
    const planValues = prepared.map((row) => row.relationValues);
    const pkFilters = prepared.map((row) => row.pkFilter);

    // Preflight all expression assignments before encryption or any write: a
    // late invalid row must leave no writes. Expression params are rendered
    // once per row and reused by the single-row statements.
    const preflightExpressions = prepared.map((row, index) => {
      const relationValues = planValues[index];
      const expressionKeys = new Set(
        Object.keys(row.entityValues).filter(
          (k) =>
            Object.hasOwn(dbSchema, k) &&
            !relationValues.has(k) &&
            isYdbExpression(row.entityValues[k]),
        ),
      );
      if (expressionKeys.size === 0) {
        return {
          expressionKeys,
          fragments: new Map<string, string>(),
          sink: undefined as ExpressionParamSink | undefined,
        };
      }
      const sink: ExpressionParamSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const usedNames = new Set([
        ...Object.keys(dbSchema),
        ...relationValues.keys(),
      ]);
      const binder = createExpressionBinder(sink, { usedNames });
      const columnPolicy = this.expressionColumnPolicy(meta);
      const fragments = new Map<string, string>();
      for (const key of expressionKeys) {
        const rendered = renderWriteAssignment({
          expression: row.entityValues[key] as YdbExpression,
          target: 'values',
          column: key,
          entityName: this.entityClass.name,
          schema: dbSchema,
          encryptedFields: new Set(
            meta.encryptedFields.map((f) => f.propertyKey),
          ),
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        fragments.set(key, rendered.sql);
      }
      return { expressionKeys, fragments, sink };
    });
    const batchHasExpression = preflightExpressions.some(
      (item) => item.expressionKeys.size > 0,
    );
    if (batchHasExpression) {
      this.assertExpressionEvictionObservable(
        exec,
        options,
        'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED',
      );
    }

    const BATCH_SIZE = 100;
    const enums = getYdbEnumMetadata(this.entityClass);

    if (batchHasExpression) {
      if (envelopeInsertMany) {
        // Envelope expression batches use the batch writer path: per-row
        // UPSERT statements inside the existing batch transaction/retry
        // handling, with server readback applied to each original instance.
        for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
          const batchEntities = (entities as T[]).slice(
            start,
            start + BATCH_SIZE,
          );
          await this.runEnvelopeInsertManyBatch(
            batchEntities,
            prepared.slice(start, start + BATCH_SIZE),
            dbSchema,
            tableName,
            exec,
            options,
            preflightExpressions.slice(start, start + BATCH_SIZE),
          );
        }
      } else {
        // Expression batches run row by row in input order. Each expression
        // row returns its own server-evaluated fields directly to its original
        // input instance; eviction is scheduled after every successful mutation.
        const inTransaction = this.executorInCallerTransaction(exec, options);
        for (let index = 0; index < inputs.length; index += 1) {
          const entity = inputs[index];
          const row = prepared[index];
          const relationValues = planValues[index];
          const data = await this.encryptEntity(
            row.entityValues,
            entity,
            pkFilters[index],
            row.aadValues,
            row.lazyFields,
          );
          const keys = this.orderColumns([
            ...Object.keys(data).filter(
              (k) =>
                data[k] !== undefined &&
                Object.hasOwn(dbSchema, k) &&
                !relationValues.has(k),
            ),
            ...relationValues.keys(),
          ]);
          const preflight = preflightExpressions[index];
          const expressionKeys = new Set(
            keys.filter(
              (k) =>
                !relationValues.has(k) &&
                isYdbExpression(data[k]) &&
                preflight.expressionKeys.has(k),
            ),
          );
          const rowHasExpression = expressionKeys.size > 0;
          const columns = keys.map(quoteIdentifier).join(', ');
          const values = keys
            .map((k) =>
              expressionKeys.has(k)
                ? (preflight.fragments.get(k) as string)
                : `$${k}`,
            )
            .join(', ');
          const sql =
            `UPSERT INTO ${quoteIdentifier(tableName)} (${columns}) VALUES (${values})` +
            (rowHasExpression ? ' RETURNING *' : '');
          const query = exec([sql] as unknown as TemplateStringsArray);
          this.bindWriteParams(
            query,
            data,
            keys.filter((k) => !expressionKeys.has(k)),
            relationValues,
            dbSchema,
          );
          if (rowHasExpression && preflight.sink) {
            this.bindNormalizedParams(
              query,
              preflight.sink.values,
              preflight.sink.keys,
              preflight.sink.dbSchema,
              preflight.sink.fields,
            );
          }
          const rows = await this.executeQuery<Record<string, any>[][]>(
            query,
            options,
          );
          await this.scheduleExpressionTableEviction(
            exec,
            inTransaction,
            'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED',
          );
          if (rowHasExpression) {
            this.applyServerExpressionValues(
              entity as Record<string, any>,
              rows?.[0]?.[0] ?? null,
              expressionKeys,
            );
          }
        }
      }
    } else {
      // Preprocessing follows SQL batches (#234): only the current batch is
      // encrypted and retained, not the whole input. An error in a batch breaks
      // the loop, so later batches are never preprocessed. Every row is
      // encrypted from its pre-statement snapshot, never from the live entity.
      for (let start = 0; start < entities.length; start += BATCH_SIZE) {
        const batchEntities = (entities as T[]).slice(
          start,
          start + BATCH_SIZE,
        );
        const preparedBatch = prepared.slice(start, start + BATCH_SIZE);
        if (envelopeInsertMany) {
          await this.runEnvelopeInsertManyBatch(
            batchEntities,
            preparedBatch,
            dbSchema,
            tableName,
            exec,
            options,
          );
          continue;
        }
        const dataList = await mapWithConcurrency(
          batchEntities,
          INSERT_MANY_ENCRYPTION_CONCURRENCY,
          (e, index) =>
            this.encryptEntity(
              prepared[start + index].entityValues,
              e,
              pkFilters[start + index],
              prepared[start + index].aadValues,
              prepared[start + index].lazyFields,
            ),
        );
        const groups = new Map<
          string,
          {
            keys: string[];
            rows: Array<{
              data: Record<string, any>;
              relationValues: Map<string, unknown>;
            }>;
          }
        >();

        dataList.forEach((data, index) => {
          const relationValues = planValues[start + index];
          const keys = this.orderColumns([
            ...Object.keys(data).filter(
              (k) =>
                data[k] !== undefined &&
                Object.hasOwn(dbSchema, k) &&
                !relationValues.has(k),
            ),
            ...relationValues.keys(),
          ]);
          const signature = keys.join(' ');
          const group = groups.get(signature);
          if (group) {
            group.rows.push({ data, relationValues });
          } else {
            groups.set(signature, {
              keys,
              rows: [{ data, relationValues }],
            });
          }
        });

        for (const { keys, rows } of groups.values()) {
          const columns = keys.map(quoteIdentifier).join(', ');
          const valueRows = rows.map(
            (_, i) => `(${keys.map((k) => `$${k}_${i}`).join(', ')})`,
          );

          const sql = `UPSERT INTO ${quoteIdentifier(tableName)} (${columns}) VALUES ${valueRows.join(', ')}`;

          const query = exec([sql] as unknown as TemplateStringsArray);

          rows.forEach((row, i) => {
            for (const k of keys) {
              if (row.relationValues.has(k)) {
                query.parameter(
                  `${k}_${i}`,
                  mapToYdb(dbSchema[k], row.relationValues.get(k), k),
                );
                continue;
              }
              const enumMeta = enums.find((e) => e.propertyKey === k);
              let value = this.convertEnumOut(row.data[k], enumMeta);
              value = this.convertJsonOut(k, value);
              query.parameter(`${k}_${i}`, mapToYdb(dbSchema[k], value, k));
            }
          });

          await this.executeQuery(query, options);
        }
      }
    }

    inputs.forEach((entity, index) => {
      this.applyShadowPlan(entity, planValues[index]);
      this.applyStoredPlan(
        entity,
        prepared[index].plans,
        pkFilters[index],
        planValues[index],
        prepared[index].preparedRefs,
      );
    });

    // afterInsert: only after all write batches have completed successfully.
    for (const e of inputs) {
      await this.callHooks('afterInsert', e);
    }
    if (!batchHasExpression) {
      await this.evictAfterWrite(undefined, options);
    }

    return inputs as T[];
  }

  /**
   * Inserts multiple entities with an explicit conflict mode (#323):
   * fail (INSERT), ignore (filtered plain INSERT) or replace (UPSERT).
   */
  async insertManyWithConflict(
    entities: T[] | YdbWriteInput<T>[],
    options: InsertManyConflictOptions,
  ): Promise<InsertManyConflictResult> {
    const mode = validateInsertManyConflictOptions(options);
    const meta = this.getMeta();
    if (this.isEnvelopeEntity()) {
      throw new YdbQueryError(
        'UNSUPPORTED_ON_ENVELOPE',
        `insertManyWithConflict() is not supported for envelope-enrolled entity ${this.entityClass.name}`,
      );
    }
    if (!entities.length) {
      return { created: 0, updated: 0, skipped: 0, keys: [] };
    }
    const inputs = entities as Array<T | YdbWriteInput<T>>;
    const exec = this.getExecutor(options?.trx);
    const { tableName } = meta;
    const dbSchema = getEntityDbSchema(meta);
    const enums = getYdbEnumMetadata(this.entityClass);
    const keyword = conflictInsertKeyword(mode);
    const cacheCode = 'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED' as const;

    if (meta.schema['uuid']) {
      for (const e of inputs) {
        if (!(e as any).uuid) (e as any).uuid = this.generateUuid();
      }
    }
    const createDateCol = this.getCreateDateColumn();
    const updateDateCol = this.getUpdateDateColumn();
    if (createDateCol || updateDateCol) {
      for (const e of inputs) {
        if (createDateCol && (e as any)[createDateCol] === undefined) {
          (e as any)[createDateCol] = new Date();
        }
        if (updateDateCol && (e as any)[updateDateCol] === undefined) {
          (e as any)[updateDateCol] = new Date();
        }
      }
    }
    for (const e of inputs) {
      await this.callHooks('beforeInsert', e);
    }
    const validationExpressionFields = inputs.map((e) =>
      collectWriteExpressionFields(e as Record<string, any>),
    );
    for (let index = 0; index < inputs.length; index += 1) {
      await this.runValidation(
        inputs[index] as Record<string, any>,
        validationExpressionFields[index],
      );
    }
    for (const e of inputs) {
      this.assertWriteExpressionsAllowed(
        e as Record<string, any>,
        meta,
        'insertManyWithConflict',
      );
    }

    const prepared = inputs.map((entity) => {
      const plans = buildRelationWritePlan(
        this.entityClass,
        entity as Record<string, any>,
        'insert',
      );
      const relationValues = this.collectPlanValues(plans);
      const entityValues = this.preparedEntity(
        entity as Record<string, any>,
        relationValues,
      );
      const pkFilter = this.applyPlanPrimaryKey(
        this.requirePkValues(meta, entity as Record<string, any>, 'insert'),
        plans,
      );
      const aadValues = this.preparedAadValues(
        entity as Record<string, any>,
        entityValues,
        pkFilter,
      );
      return {
        plans,
        relationValues,
        entityValues,
        aadValues,
        pkFilter,
        lazyFields: this.lazyPendingFields(entity),
        preparedRefs: this.capturePreparedPhysicalKeyRefs(
          entity as Record<string, any>,
        ),
      };
    });
    const planValues = prepared.map((row) => row.relationValues);
    const pkFilters = prepared.map((row) => row.pkFilter);
    const physicalPk = this.getPkFields(meta);
    const effectiveValue = (
      row: (typeof prepared)[number],
      column: string,
    ): unknown =>
      row.relationValues.has(column)
        ? row.relationValues.get(column)
        : row.entityValues[column];

    const uniqueIndexes = getYdbIndexesMetadata(this.entityClass)
      .filter((index) => index.unique === true)
      .map((index) => ({
        name: index.name ?? resolveIndexName(tableName, index.columns),
        columns: [...index.columns],
      }));

    // Reject expressions in effective physical PK or unique-index key
    // components before any query, transaction or encryption.
    for (const row of prepared) {
      for (const field of physicalPk) {
        if (isYdbExpression(effectiveValue(row, field))) {
          throw new YdbQueryError(
            'EXPRESSION_CONTEXT',
            `Cannot assign an expression to primary key column "${field}" via insertManyWithConflict on ${this.entityClass.name}`,
          );
        }
      }
      for (const index of uniqueIndexes) {
        for (const column of index.columns) {
          if (isYdbExpression(effectiveValue(row, column))) {
            throw new YdbQueryError(
              'EXPRESSION_CONTEXT',
              `Cannot assign an expression to unique-index column "${column}" via insertManyWithConflict on ${this.entityClass.name}`,
            );
          }
        }
      }
    }

    const preflightExpressions = prepared.map((row, index) => {
      const relationValues = planValues[index];
      const expressionKeys = new Set(
        Object.keys(row.entityValues).filter(
          (k) =>
            Object.hasOwn(dbSchema, k) &&
            !relationValues.has(k) &&
            isYdbExpression(row.entityValues[k]),
        ),
      );
      if (expressionKeys.size === 0) {
        return {
          expressionKeys,
          fragments: new Map<string, string>(),
          sink: undefined as ExpressionParamSink | undefined,
        };
      }
      const sink: ExpressionParamSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const usedNames = new Set([
        ...Object.keys(dbSchema),
        ...relationValues.keys(),
      ]);
      const binder = createExpressionBinder(sink, { usedNames });
      const columnPolicy = this.expressionColumnPolicy(meta);
      const fragments = new Map<string, string>();
      for (const key of expressionKeys) {
        const rendered = renderWriteAssignment({
          expression: row.entityValues[key] as YdbExpression,
          target: 'values',
          column: key,
          entityName: this.entityClass.name,
          schema: dbSchema,
          encryptedFields: new Set(
            meta.encryptedFields.map((f) => f.propertyKey),
          ),
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        fragments.set(key, rendered.sql);
      }
      return { expressionKeys, fragments, sink };
    });

    const pkFingerprint = (pk: Record<string, any>): string =>
      JSON.stringify(
        physicalPk.map((field) => [
          field,
          canonicalStoredValue(
            dbSchema[field],
            pk[field] === undefined ? null : pk[field],
          ),
        ]),
      );
    const pkKeys = pkFilters.map((pk) => pkFingerprint(pk));
    const pkTuples: PkTuple[] = pkFilters.map((pk) =>
      physicalPk.map((field) =>
        cloneStoredValue(this.normalizeStoredValue(field, pk[field])),
      ),
    );

    const callerOwned = this.executorInCallerTransaction(exec, options);
    if (this.getCacheProvider() && callerOwned) {
      this.getExpressionEvictionNative(exec, cacheCode);
    }
    const hasTransactionCapability = (executor: YdbExecutor): boolean =>
      typeof (executor as unknown as { transaction?: unknown }).transaction ===
      'function';

    const keysForData = (
      row: (typeof prepared)[number],
      data: Record<string, any>,
    ): string[] =>
      this.orderColumns([
        ...Object.keys(data).filter(
          (k) =>
            data[k] !== undefined &&
            Object.hasOwn(dbSchema, k) &&
            !row.relationValues.has(k),
        ),
        ...row.relationValues.keys(),
      ]);

    const expressionKeysFor = (
      index: number,
      keys: readonly string[],
      data: Record<string, any>,
    ): Set<string> => {
      const preflight = preflightExpressions[index];
      return new Set(
        keys.filter(
          (k) =>
            !prepared[index].relationValues.has(k) &&
            isYdbExpression(data[k]) &&
            preflight.expressionKeys.has(k),
        ),
      );
    };

    const executePlainRun = async (
      txExec: YdbExecutor,
      rows: Array<{ index: number; data: Record<string, any> }>,
      keys: string[],
      inTransaction: boolean,
    ): Promise<void> => {
      const columns = keys.map(quoteIdentifier).join(', ');
      const valueRows = rows.map(
        (_, i) => `(${keys.map((k) => `$${k}_${i}`).join(', ')})`,
      );
      const sql = `${keyword} INTO ${quoteIdentifier(tableName)} (${columns}) VALUES ${valueRows.join(', ')}`;
      const query = txExec([sql] as unknown as TemplateStringsArray);
      rows.forEach(({ index, data }, i) => {
        const relationValues = planValues[index];
        for (const k of keys) {
          if (relationValues.has(k)) {
            query.parameter(
              `${k}_${i}`,
              mapToYdb(dbSchema[k], relationValues.get(k), k),
            );
            continue;
          }
          const enumMeta = enums.find((e) => e.propertyKey === k);
          let value = this.convertEnumOut(data[k], enumMeta);
          value = this.convertJsonOut(k, value);
          query.parameter(`${k}_${i}`, mapToYdb(dbSchema[k], value, k));
        }
      });
      await this.executeQuery(query, options);
      await this.scheduleExpressionTableEviction(
        txExec,
        inTransaction,
        cacheCode,
      );
    };

    const executeExpressionRow = async (
      txExec: YdbExecutor,
      index: number,
      data: Record<string, any>,
      keys: string[],
      expressionKeys: Set<string>,
      inTransaction: boolean,
    ): Promise<void> => {
      const preflight = preflightExpressions[index];
      const columns = keys.map(quoteIdentifier).join(', ');
      const values = keys
        .map((k) =>
          expressionKeys.has(k)
            ? (preflight.fragments.get(k) as string)
            : `$${k}`,
        )
        .join(', ');
      const sql = `${keyword} INTO ${quoteIdentifier(tableName)} (${columns}) VALUES (${values}) RETURNING *`;
      const query = txExec([sql] as unknown as TemplateStringsArray);
      this.bindWriteParams(
        query,
        data,
        keys.filter((k) => !expressionKeys.has(k)),
        planValues[index],
        dbSchema,
      );
      if (preflight.sink) {
        this.bindNormalizedParams(
          query,
          preflight.sink.values,
          preflight.sink.keys,
          preflight.sink.dbSchema,
          preflight.sink.fields,
        );
      }
      const result = await this.executeQuery<Record<string, any>[][]>(
        query,
        options,
      );
      await this.scheduleExpressionTableEviction(
        txExec,
        inTransaction,
        cacheCode,
      );
      this.applyServerExpressionValues(
        inputs[index] as Record<string, any>,
        result?.[0]?.[0] ?? null,
        expressionKeys,
      );
    };

    const finishWritten = async (writtenIndices: readonly number[]) => {
      for (const index of writtenIndices) {
        this.applyShadowPlan(inputs[index], planValues[index]);
        this.applyStoredPlan(
          inputs[index],
          prepared[index].plans,
          pkFilters[index],
          planValues[index],
          prepared[index].preparedRefs,
        );
      }
      for (const index of writtenIndices) {
        await this.callHooks('afterInsert', inputs[index]);
      }
    };

    const executeOwnedConflictTransaction = async (
      run: (trx: YdbExecutor) => Promise<InsertManyConflictResult>,
    ): Promise<InsertManyConflictResult> => {
      let bodyError: unknown;
      let bodyFailed = false;
      try {
        return await exec
          .transaction({ isolation: 'serializableReadWrite' })
          .execute(async (trx) => {
            bodyError = undefined;
            bodyFailed = false;
            if (this.getCacheProvider()) {
              this.getExpressionEvictionNative(trx, cacheCode);
            }
            try {
              return await run(trx);
            } catch (error) {
              bodyError = error;
              bodyFailed = true;
              throw error;
            }
          });
      } catch (error) {
        if (bodyFailed && bodyError instanceof YdbQueryError) {
          throw bodyError;
        }
        throw error;
      }
    };

    if (mode === 'fail') {
      const failData = await mapWithConcurrency(
        inputs,
        INSERT_MANY_ENCRYPTION_CONCURRENCY,
        (entity, index) =>
          this.encryptEntity(
            prepared[index].entityValues,
            entity,
            pkFilters[index],
            prepared[index].aadValues,
            prepared[index].lazyFields,
          ),
      );
      const failPlan: Array<{
        indices: number[];
        keys: string[];
        expressionRow: boolean;
        expressionKeys: Set<string>;
      }> = [];
      let runIndices: number[] = [];
      let runKeys: string[] = [];
      let runSignature: string | undefined;
      const flushRun = () => {
        if (!runIndices.length) return;
        failPlan.push({
          indices: runIndices,
          keys: runKeys,
          expressionRow: false,
          expressionKeys: new Set(),
        });
        runIndices = [];
        runKeys = [];
        runSignature = undefined;
      };
      for (let index = 0; index < inputs.length; index += 1) {
        if (index > 0 && index % 100 === 0) flushRun();
        const data = failData[index];
        const keys = keysForData(prepared[index], data);
        const expressionKeys = expressionKeysFor(index, keys, data);
        if (expressionKeys.size > 0) {
          flushRun();
          failPlan.push({
            indices: [index],
            keys,
            expressionRow: true,
            expressionKeys,
          });
          continue;
        }
        const signature = keys.join(' ');
        if (runIndices.length && signature !== runSignature) flushRun();
        if (!runIndices.length) {
          runSignature = signature;
          runKeys = keys;
        }
        runIndices.push(index);
      }
      flushRun();

      const runFailPlan = async (
        txExec: YdbExecutor,
        inTransaction: boolean,
      ): Promise<InsertManyConflictResult> => {
        for (const statement of failPlan) {
          if (statement.expressionRow) {
            const index = statement.indices[0];
            await executeExpressionRow(
              txExec,
              index,
              failData[index],
              statement.keys,
              statement.expressionKeys,
              inTransaction,
            );
          } else {
            await executePlainRun(
              txExec,
              statement.indices.map((index) => ({
                index,
                data: failData[index],
              })),
              statement.keys,
              inTransaction,
            );
          }
        }
        await finishWritten(inputs.map((_, index) => index));
        return {
          created: inputs.length,
          updated: 0,
          skipped: 0,
          keys: pkTuples.map((tuple) => [...tuple]),
        };
      };

      if (callerOwned) {
        return runFailPlan(exec, true);
      }
      if (failPlan.length === 1) {
        return runFailPlan(exec, false);
      }
      if (!hasTransactionCapability(exec)) {
        throw new YdbQueryError(
          'INSERT_MANY_TRANSACTION_REQUIRED',
          `insertManyWithConflict() on ${this.entityClass.name} requires a transaction for ${failPlan.length} statements, but the executor has no transaction() capability`,
        );
      }
      return executeOwnedConflictTransaction((trx) => runFailPlan(trx, true));
    }

    // ignore / replace: always one caller-owned or ORM-owned transaction.
    if (!callerOwned && !hasTransactionCapability(exec)) {
      throw new YdbQueryError(
        'INSERT_MANY_TRANSACTION_REQUIRED',
        `insertManyWithConflict() on ${this.entityClass.name} requires a transaction (onConflict="${mode}"), but the executor has no transaction() capability`,
      );
    }

    const executeConflictPlan = async (
      txExec: YdbExecutor,
    ): Promise<InsertManyConflictResult> => {
      if (this.getCacheProvider()) {
        this.getExpressionEvictionNative(txExec, cacheCode);
      }
      const uniqueCols = [
        ...new Set(uniqueIndexes.flatMap((index) => index.columns)),
      ];
      const selectCols = this.orderColumns([...physicalPk, ...uniqueCols]);
      const pkRows = new Map<string, Record<string, any>>();
      const readPks: Array<{ key: string; pk: Record<string, any> }> = [];
      const seenPk = new Set<string>();
      for (let index = 0; index < pkFilters.length; index += 1) {
        if (seenPk.has(pkKeys[index])) continue;
        seenPk.add(pkKeys[index]);
        readPks.push({ key: pkKeys[index], pk: pkFilters[index] });
      }
      const chunkSize = 500;
      for (let start = 0; start < readPks.length; start += chunkSize) {
        const chunk = readPks.slice(start, start + chunkSize);
        const params: Array<[string, unknown]> = [];
        let whereSql: string;
        if (physicalPk.length === 1) {
          const field = physicalPk[0];
          const placeholders = chunk.map((item, idx) => {
            const name = `pk${idx}`;
            params.push([
              name,
              mapToYdb(dbSchema[field], item.pk[field], field),
            ]);
            return `$${name}`;
          });
          whereSql = `${quoteIdentifier(field)} IN (${placeholders.join(', ')})`;
        } else {
          whereSql = chunk
            .map((item, idx) => {
              const terms = physicalPk.map((field, compIdx) => {
                const name = `pk${idx}_${compIdx}`;
                params.push([
                  name,
                  mapToYdb(dbSchema[field], item.pk[field], field),
                ]);
                return `${quoteIdentifier(field)} = $${name}`;
              });
              return `(${terms.join(' AND ')})`;
            })
            .join(' OR ');
        }
        const sql =
          `SELECT ${selectCols.map(quoteIdentifier).join(', ')} FROM ${quoteIdentifier(tableName)} ` +
          `WHERE ${whereSql}`;
        const query = txExec([sql] as unknown as TemplateStringsArray);
        for (const [name, value] of params) query.parameter(name, value);
        const result = await this.executeQuery<Record<string, any>[][]>(
          query,
          options,
        );
        for (const rawRow of result[0] ?? []) {
          const rowKey = JSON.stringify(
            physicalPk.map((field) => [
              field,
              canonicalStoredValue(
                dbSchema[field],
                rawRow[field] === undefined ? null : rawRow[field],
              ),
            ]),
          );
          pkRows.set(rowKey, rawRow);
        }
      }

      const toStoredColumnValue = (col: string, value: unknown): unknown => {
        if (value === undefined || value === null) return null;
        const enumMeta = enums.find((e) => e.propertyKey === col);
        return this.convertJsonOut(col, this.convertEnumOut(value, enumMeta));
      };
      const seedRow = (rawRow: Record<string, any>) => {
        const rowKey = JSON.stringify(
          physicalPk.map((field) => [
            field,
            canonicalStoredValue(
              dbSchema[field],
              rawRow[field] === undefined ? null : rawRow[field],
            ),
          ]),
        );
        pkRows.set(rowKey, rawRow);
      };
      const indexCandidates = uniqueIndexes.map(() => {
        return new Map<string, Array<unknown>>();
      });
      uniqueIndexes.forEach((indexDef, pos) => {
        for (let index = 0; index < prepared.length; index += 1) {
          const row = prepared[index];
          const oldRow = pkRows.get(pkKeys[index]);
          const tuple: unknown[] = indexDef.columns.map((col) => {
            const supplied = effectiveValue(row, col);
            if (supplied !== undefined) {
              return toStoredColumnValue(col, supplied);
            }
            if (oldRow && Object.hasOwn(oldRow, col)) {
              return oldRow[col] === undefined ? null : oldRow[col];
            }
            return null;
          });
          const tupleKey = JSON.stringify(
            indexDef.columns.map((col, cidx) => [
              col,
              canonicalStoredValue(
                dbSchema[col],
                tuple[cidx] === null ? null : tuple[cidx],
              ),
            ]),
          );
          if (!indexCandidates[pos].has(tupleKey)) {
            indexCandidates[pos].set(tupleKey, tuple);
          }
        }
      });
      for (let pos = 0; pos < uniqueIndexes.length; pos += 1) {
        const indexDef = uniqueIndexes[pos];
        const candidates = [...indexCandidates[pos].values()];
        for (let start = 0; start < candidates.length; start += chunkSize) {
          const chunk = candidates.slice(start, start + chunkSize);
          const params: Array<[string, unknown]> = [];
          let whereSql: string;
          if (indexDef.columns.length === 1) {
            const col = indexDef.columns[0];
            const nonNull: unknown[] = [];
            let hasNull = false;
            for (const tuple of chunk) {
              if (tuple[0] === null) hasNull = true;
              else nonNull.push(tuple[0]);
            }
            const terms: string[] = [];
            if (nonNull.length) {
              const placeholders = nonNull.map((value, idx) => {
                const name = `uq${idx}`;
                params.push([name, mapToYdb(dbSchema[col], value, col)]);
                return `$${name}`;
              });
              terms.push(
                `${quoteIdentifier(col)} IN (${placeholders.join(', ')})`,
              );
            }
            if (hasNull) terms.push(`${quoteIdentifier(col)} IS NULL`);
            whereSql = terms.join(' OR ');
          } else {
            whereSql = chunk
              .map((tuple, idx) => {
                const terms = indexDef.columns.map((col, cidx) => {
                  const value = tuple[cidx];
                  if (value === null) {
                    return `${quoteIdentifier(col)} IS NULL`;
                  }
                  const name = `uq${idx}_${cidx}`;
                  params.push([name, mapToYdb(dbSchema[col], value, col)]);
                  return `${quoteIdentifier(col)} = $${name}`;
                });
                return `(${terms.join(' AND ')})`;
              })
              .join(' OR ');
          }
          const sql =
            `SELECT ${selectCols.map(quoteIdentifier).join(', ')} FROM ${quoteIdentifier(tableName)} ` +
            `WHERE ${whereSql}`;
          const query = txExec([sql] as unknown as TemplateStringsArray);
          for (const [name, value] of params) query.parameter(name, value);
          const result = await this.executeQuery<Record<string, any>[][]>(
            query,
            options,
          );
          for (const rawRow of result[0] ?? []) seedRow(rawRow);
        }
      }

      const rowCanon = new Map<string, Map<string, string>>();
      for (const [key, rawRow] of pkRows) {
        const canon = new Map<string, string>();
        for (const col of uniqueCols) {
          const rawVal = Object.hasOwn(rawRow, col) ? rawRow[col] : null;
          canon.set(
            col,
            canonicalStoredValue(
              dbSchema[col],
              rawVal === undefined ? null : rawVal,
            ),
          );
        }
        rowCanon.set(key, canon);
      }
      const tupleKeyFor = (
        indexDef: { columns: string[] },
        canon: ReadonlyMap<string, string>,
      ): string =>
        JSON.stringify(
          indexDef.columns.map((col) => [
            col,
            canon.get(col) ?? canonicalStoredValue(dbSchema[col], null),
          ]),
        );
      const occupied = uniqueIndexes.map(() => new Map<string, string>());
      for (const [key, canon] of rowCanon) {
        uniqueIndexes.forEach((indexDef, pos) => {
          occupied[pos].set(tupleKeyFor(indexDef, canon), key);
        });
      }
      const canonForEntity = (col: string, value: unknown): string => {
        if (value === undefined || value === null) {
          return canonicalStoredValue(dbSchema[col], null);
        }
        const enumMeta = enums.find((e) => e.propertyKey === col);
        const converted = this.convertJsonOut(
          col,
          this.convertEnumOut(value, enumMeta),
        );
        return canonicalStoredValue(dbSchema[col], converted);
      };

      const writtenIndices: number[] = [];
      let created = 0;
      let updated = 0;
      let skipped = 0;
      const keys: PkTuple[] = [];
      let pendingRows: Array<{ index: number; data: Record<string, any> }> = [];
      let pendingKeys: string[] = [];
      let pendingSig: string | undefined;
      const flushPending = async () => {
        if (!pendingRows.length) return;
        const rows = pendingRows;
        const cols = pendingKeys;
        pendingRows = [];
        pendingKeys = [];
        pendingSig = undefined;
        await executePlainRun(txExec, rows, cols, true);
      };

      for (let index = 0; index < inputs.length; index += 1) {
        if (index > 0 && index % 100 === 0) await flushPending();
        const row = prepared[index];
        const pkKey = pkKeys[index];
        const existing = rowCanon.has(pkKey);
        if (mode === 'ignore' && existing) {
          await flushPending();
          skipped += 1;
          continue;
        }
        const oldCanon = existing ? rowCanon.get(pkKey) : undefined;
        const nextCanon = new Map<string, string>();
        for (const col of uniqueCols) {
          const supplied = effectiveValue(row, col);
          if (supplied !== undefined) {
            nextCanon.set(col, canonForEntity(col, supplied));
          } else if (oldCanon) {
            nextCanon.set(
              col,
              oldCanon.get(col) ?? canonicalStoredValue(dbSchema[col], null),
            );
          } else {
            nextCanon.set(col, canonicalStoredValue(dbSchema[col], null));
          }
        }
        let conflict: { name: string; columns: string[] } | undefined;
        for (let pos = 0; pos < uniqueIndexes.length; pos += 1) {
          const indexDef = uniqueIndexes[pos];
          const occupant = occupied[pos].get(tupleKeyFor(indexDef, nextCanon));
          if (occupant !== undefined && occupant !== pkKey) {
            conflict = indexDef;
            break;
          }
        }
        if (conflict) {
          if (mode === 'ignore') {
            await flushPending();
            skipped += 1;
            continue;
          }
          await flushPending();
          throw new YdbQueryError(
            'UNIQUE_CONFLICT',
            `Unique index "${conflict.name}" conflict on column(s) ${conflict.columns.join(', ')} for a row in insertManyWithConflict() on ${this.entityClass.name}`,
          );
        }
        if (mode === 'replace' && existing) {
          const prev = rowCanon.get(pkKey) as Map<string, string>;
          uniqueIndexes.forEach((indexDef, pos) => {
            const oldTk = tupleKeyFor(indexDef, prev);
            if (occupied[pos].get(oldTk) === pkKey) {
              occupied[pos].delete(oldTk);
            }
          });
          updated += 1;
        } else {
          created += 1;
          keys.push(pkTuples[index].map((value) => cloneStoredValue(value)));
        }
        rowCanon.set(pkKey, nextCanon);
        uniqueIndexes.forEach((indexDef, pos) => {
          occupied[pos].set(tupleKeyFor(indexDef, nextCanon), pkKey);
        });

        const data = await this.encryptEntity(
          row.entityValues,
          inputs[index],
          pkFilters[index],
          row.aadValues,
          row.lazyFields,
        );
        const dataKeys = keysForData(row, data);
        const expressionKeys = expressionKeysFor(index, dataKeys, data);
        writtenIndices.push(index);
        if (expressionKeys.size > 0) {
          await flushPending();
          await executeExpressionRow(
            txExec,
            index,
            data,
            dataKeys,
            expressionKeys,
            true,
          );
        } else {
          const signature = dataKeys.join(' ');
          if (pendingRows.length && signature !== pendingSig) {
            await flushPending();
          }
          if (!pendingRows.length) {
            pendingKeys = dataKeys;
            pendingSig = signature;
          }
          pendingRows.push({ index, data });
        }
      }
      await flushPending();
      await finishWritten(writtenIndices);
      return { created, updated, skipped, keys };
    };

    if (callerOwned) {
      return executeConflictPlan(exec);
    }
    return executeOwnedConflictTransaction((trx) => executeConflictPlan(trx));
  }

  /**
   * Envelope `insertMany` batch (contract G.3 / spec §11.5).
   *
   * Current-TEK lookups are singleflight-shared per tenant, every row plan is
   * built before any SQL (retries reuse the same IVs/keys), and a batch that
   * creates key state commits the key rows and all data statements in one
   * `serializableReadWrite` transaction. Batches that need no key state stay
   * non-transactional, as before.
   */
  private async runEnvelopeInsertManyBatch(
    batchEntities: T[],
    preparedBatch: ReadonlyArray<{
      entityValues: Record<string, any>;
      aadValues: Record<string, any>;
      pkFilter: Record<string, any>;
      relationValues: ReadonlyMap<string, unknown>;
    }>,
    dbSchema: Record<string, YdbPrimitive>,
    tableName: string,
    exec: YdbExecutor,
    options?: QueryOptions,
    expressions?: ReadonlyArray<WriteExpressionPreflight>,
  ): Promise<void> {
    const meta = this.getMeta();
    const enums = getYdbEnumMetadata(this.entityClass);
    const expressionMode = expressions !== undefined;
    const entityPkValues = preparedBatch.map((row) => {
      const value = this.pkValueForContext(
        meta,
        row.entityValues,
        row.pkFilter,
      );
      if (!value) {
        throw new YdbEncryptionError(
          'ENCRYPTION_MODE_INVALID',
          `insertMany() of ${this.entityClass.name} requires the complete entity primary key`,
          { entity: this.entityClass.name },
        );
      }
      return value;
    });

    let attempts = 0;
    let rePrepared = false;
    let writer = this.createEnvelopeWriter(exec);
    let plans: YdbEnvelopeWritePlan[] = [];

    const prepare = async (): Promise<void> => {
      const tekCache: YdbTekLookupCache = new Map();
      try {
        plans = await mapWithConcurrency(
          batchEntities,
          INSERT_MANY_ENCRYPTION_CONCURRENCY,
          (entity, index) =>
            writer.prepareInsert(preparedBatch[index].entityValues, {
              entityPkValue: entityPkValues[index],
              aadSource: preparedBatch[index].aadValues,
              tenantSource: entity as Record<string, any>,
              tekCache,
              ...(options?.signal ? { signal: options.signal } : {}),
            }),
        );
      } finally {
        await writer.releaseTekCache(tekCache);
      }
    };

    await prepare();
    for (;;) {
      // Deterministic grouping by identical column signatures; the synthetic
      // scheme/envelope columns are always part of every enrolled row.
      interface EnvelopeBatchRow {
        index: number;
        keys: string[];
        data: Record<string, any>;
        relationValues: ReadonlyMap<string, unknown>;
        expressionKeys: Set<string>;
      }
      const rows: EnvelopeBatchRow[] = batchEntities.map((_entity, index) => {
        const relationValues = preparedBatch[index].relationValues;
        const data: Record<string, any> = {
          ...preparedBatch[index].entityValues,
        };
        writer.applyToRow(plans[index], data);
        const keys = this.orderColumns([
          ...Object.keys(data).filter(
            (k) =>
              data[k] !== undefined &&
              Object.hasOwn(dbSchema, k) &&
              !relationValues.has(k),
          ),
          ...relationValues.keys(),
        ]);
        const preflight = expressions?.[index];
        const expressionKeys = new Set(
          keys.filter(
            (k) =>
              !relationValues.has(k) &&
              preflight?.expressionKeys.has(k) === true &&
              isYdbExpression(data[k]),
          ),
        );
        return { index, keys, data, relationValues, expressionKeys };
      });

      type StatementPlan =
        | {
            kind: 'group';
            keys: string[];
            rows: Array<{
              data: Record<string, any>;
              relationValues: ReadonlyMap<string, unknown>;
            }>;
          }
        | { kind: 'row'; row: EnvelopeBatchRow };
      let statementPlans: StatementPlan[];
      if (expressionMode) {
        statementPlans = rows.map((row) => ({ kind: 'row' as const, row }));
      } else {
        const groups = new Map<
          string,
          {
            keys: string[];
            rows: Array<{
              data: Record<string, any>;
              relationValues: ReadonlyMap<string, unknown>;
            }>;
          }
        >();
        for (const row of rows) {
          const signature = row.keys.join(' ');
          const group = groups.get(signature);
          if (group) {
            group.rows.push({
              data: row.data,
              relationValues: row.relationValues,
            });
          } else {
            groups.set(signature, {
              keys: [...row.keys],
              rows: [{ data: row.data, relationValues: row.relationValues }],
            });
          }
        }
        statementPlans = [...groups.values()].map((group) => ({
          kind: 'group' as const,
          ...group,
        }));
      }

      const rawResults = new Map<number, Record<string, any> | null>();
      const buildStatements = (
        db: YdbExecutor,
      ): Array<{
        query: YdbQuery;
        rowIndex?: number;
        expressionKeys?: ReadonlySet<string>;
      }> => {
        const statements: Array<{
          query: YdbQuery;
          rowIndex?: number;
          expressionKeys?: ReadonlySet<string>;
        }> = [];
        for (const statement of statementPlans) {
          if (statement.kind === 'group') {
            const { keys, rows: groupRows } = statement;
            const columns = keys.map(quoteIdentifier).join(', ');
            const valueRows = groupRows.map(
              (_, i) => `(${keys.map((k) => `$${k}_${i}`).join(', ')})`,
            );
            const sql = `UPSERT INTO ${quoteIdentifier(tableName)} (${columns}) VALUES ${valueRows.join(', ')}`;
            const query = db([sql] as unknown as TemplateStringsArray);
            groupRows.forEach((row, i) => {
              for (const k of keys) {
                if (row.relationValues.has(k)) {
                  query.parameter(
                    `${k}_${i}`,
                    mapToYdb(dbSchema[k], row.relationValues.get(k), k),
                  );
                  continue;
                }
                const enumMeta = enums.find((e) => e.propertyKey === k);
                let value = this.convertEnumOut(row.data[k], enumMeta);
                value = this.convertJsonOut(k, value);
                query.parameter(`${k}_${i}`, mapToYdb(dbSchema[k], value, k));
              }
            });
            statements.push({ query });
            continue;
          }
          const row = statement.row;
          const preflight = expressions![row.index];
          const columns = row.keys.map(quoteIdentifier).join(', ');
          const values = row.keys
            .map((k) =>
              row.expressionKeys.has(k)
                ? (preflight.fragments.get(k) as string)
                : `$${k}`,
            )
            .join(', ');
          const sql =
            `UPSERT INTO ${quoteIdentifier(tableName)} (${columns}) VALUES (${values})` +
            (row.expressionKeys.size > 0 ? ' RETURNING *' : '');
          const query = db([sql] as unknown as TemplateStringsArray);
          this.bindWriteParams(
            query,
            row.data,
            row.keys.filter((k) => !row.expressionKeys.has(k)),
            row.relationValues,
            dbSchema,
          );
          if (row.expressionKeys.size > 0 && preflight.sink) {
            this.bindNormalizedParams(
              query,
              preflight.sink.values,
              preflight.sink.keys,
              preflight.sink.dbSchema,
              preflight.sink.fields,
            );
          }
          statements.push({
            query,
            rowIndex: row.index,
            expressionKeys: row.expressionKeys,
          });
        }
        return statements;
      };

      const executeStatements = async (
        db: YdbExecutor,
        statements: ReturnType<typeof buildStatements>,
        inTransaction: boolean,
      ): Promise<void> => {
        for (const statement of statements) {
          const needsReturning =
            statement.rowIndex !== undefined &&
            (statement.expressionKeys?.size ?? 0) > 0;
          if (needsReturning) {
            const result = await this.executeQuery<Record<string, any>[][]>(
              statement.query,
              options,
            );
            if (expressionMode) {
              await this.scheduleExpressionTableEviction(
                db,
                inTransaction,
                'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED',
              );
            }
            rawResults.set(
              statement.rowIndex as number,
              result?.[0]?.[0] ?? null,
            );
          } else {
            await this.executeQuery(statement.query, options);
            if (expressionMode) {
              await this.scheduleExpressionTableEviction(
                db,
                inTransaction,
                'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED',
              );
            }
          }
        }
      };

      const pending = writer.hasAnyPendingKeyFamily(plans);
      const callerOwned = this.executorInCallerTransaction(exec, options);
      try {
        if (!pending) {
          await executeStatements(exec, buildStatements(exec), callerOwned);
        } else if (callerOwned) {
          // A caller-owned transaction can be committed by the caller after a
          // failure between key rows and data rows: bind all data parameters
          // first and doom the transaction on any post-key failure.
          const statements = buildStatements(exec);
          // `doomedFailure` may itself be `undefined` (a rejection without a
          // reason), so the doomed state is tracked by its own flag.
          let doomed = false;
          let doomedFailure: unknown;
          let keyRowsWritten = false;
          try {
            getNativeTransaction(exec).onCommit(() => {
              if (doomed) {
                throw doomedFailure instanceof Error
                  ? doomedFailure
                  : new Error(
                      'envelope insertMany failed after key rows were written',
                    );
              }
            });
          } catch {
            throw new YdbEncryptionError(
              'ENCRYPTION_MODE_INVALID',
              `cannot guarantee atomic TEK creation for ${this.entityClass.name}: ` +
                'a caller-owned transaction must expose its native commit hook',
              { entity: this.entityClass.name },
            );
          }
          try {
            options?.signal?.throwIfAborted();
            await writer.insertPendingKeyFamilies(plans, exec);
            keyRowsWritten = true;
            await executeStatements(exec, statements, true);
          } catch (error) {
            if (keyRowsWritten) {
              doomed = true;
              doomedFailure = error;
            }
            throw error;
          }
        } else {
          await exec
            .transaction({ isolation: 'serializableReadWrite' })
            .execute(async (trx) => {
              options?.signal?.throwIfAborted();
              await writer.insertPendingKeyFamilies(plans, trx);
              await executeStatements(trx, buildStatements(trx), true);
            });
        }
      } catch (error) {
        if (callerOwned) {
          for (const plan of plans) writer.release(plan);
          throw error;
        }
        // A transient abort means nothing committed: retry the SAME plans so
        // query retries never generate new IVs or keys.
        if (attempts < 1 && isTransientYdbError(error)) {
          attempts += 1;
          continue;
        }
        // A lost key-state claim needs the persisted winner: re-prepare.
        if (attempts < 2 && !rePrepared && isTekClaimConflict(error)) {
          attempts += 1;
          rePrepared = true;
          for (const plan of plans) writer.release(plan);
          writer = this.createEnvelopeWriter(exec);
          await prepare();
          continue;
        }
        for (const plan of plans) writer.release(plan);
        throw error;
      }

      if (expressionMode) {
        for (const row of rows) {
          if (row.expressionKeys.size === 0) continue;
          if (!rawResults.has(row.index)) continue;
          this.applyServerExpressionValues(
            batchEntities[row.index] as Record<string, any>,
            rawResults.get(row.index) ?? null,
            row.expressionKeys,
          );
        }
      }
      plans.forEach((plan, index) => {
        writer.afterWrite(batchEntities[index], plan);
        writer.release(plan);
      });
      return;
    }
  }

  /** Starts a conditional UPDATE builder (#322). */
  updateWhere(where: Record<string, any>): YdbUpdateBuilder<T> {
    return new YdbUpdateBuilder<T>(this, this.entityClass.name, where);
  }

  private resolveEnvelopeTenantBindingForGuard():
    ResolvedTenantBinding | undefined {
    if (!isEntityEnvelopeEnrolled(this.getMeta())) return undefined;
    const attached = this.getEnvelopeAttachment();
    let binding = attached?.config.tenantBinding;
    if (!binding) {
      try {
        binding = resolveTenantBinding(this.entityClass);
      } catch {
        binding = undefined;
      }
    }
    return binding;
  }

  private assertUpdateWhereReturningField(
    meta: YdbEntityMetadata,
    field: unknown,
  ): void {
    if (typeof field !== 'string') {
      throw new YdbQueryError(
        'UPDATE_WHERE_INVALID_RETURNING_FIELD',
        `Invalid returning field on entity ${this.entityClass.name}`,
      );
    }
    const source = classifyProtectedSource(meta, field);
    if (source.reason === 'unknown') {
      throw new YdbQueryError(
        'UPDATE_WHERE_INVALID_RETURNING_FIELD',
        `Unknown returning field "${field}" on entity ${this.entityClass.name}`,
      );
    }
    if (source.protected) {
      throw new YdbQueryError(
        'UPDATE_WHERE_INVALID_RETURNING_FIELD',
        `Field "${field}" (${source.reason}) cannot be returned by updateWhere on entity ${this.entityClass.name}`,
      );
    }
  }

  async executeUpdateWhere(
    input: UpdateWhereExecutionInput,
  ): Promise<UpdateWhereResult<T>> {
    const factors = input.factors ?? [];
    const initial = factors[0];
    if (
      !initial ||
      typeof initial !== 'object' ||
      Array.isArray(initial) ||
      Object.keys(initial).length === 0
    ) {
      throw new YdbQueryError(
        'UPDATE_WHERE_NO_FILTER',
        `updateWhere() on ${this.entityClass.name} requires at least one WHERE condition`,
      );
    }
    for (const factor of factors) {
      if (!factor || typeof factor !== 'object' || Array.isArray(factor)) {
        throw new YdbQueryError(
          'UPDATE_WHERE_NO_FILTER',
          `updateWhere() on ${this.entityClass.name} requires WHERE criteria objects`,
        );
      }
    }
    const patchInput = input.patch;
    if (
      !patchInput ||
      typeof patchInput !== 'object' ||
      Array.isArray(patchInput) ||
      Object.keys(patchInput).length === 0
    ) {
      throw new Error(
        `updateWhere() on ${this.entityClass.name} requires at least one field in patch`,
      );
    }
    const options = input.options;
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const { tableName } = meta;
    const dbSchema = getEntityDbSchema(meta);
    const pkFields = this.getPkFields(meta);

    const requestedReturning: string[] = [];
    if (input.returning !== undefined) {
      if (!Array.isArray(input.returning)) {
        throw new YdbQueryError(
          'UPDATE_WHERE_INVALID_RETURNING_FIELD',
          `updateWhere() returning() expects an array on entity ${this.entityClass.name}`,
        );
      }
      const seen = new Set<string>();
      for (const field of input.returning) {
        this.assertUpdateWhereReturningField(meta, field);
        if (!seen.has(field)) {
          seen.add(field);
          requestedReturning.push(field);
        }
      }
    }

    this.assertExpressionEvictionObservable(
      exec,
      options,
      'UPDATE_WHERE_CACHE_COMMIT_UNSUPPORTED',
    );

    const whereFactors = factors.map((factor) => this.cloneRecord(factor));
    const patchSnapshot = this.cloneRecord(patchInput as Record<string, any>);
    const binding = this.resolveEnvelopeTenantBindingForGuard();
    const bindingColumns = new Set(
      binding?.columns.map((column) => column.column) ?? [],
    );

    if (binding) {
      if (
        binding.relationProperty !== undefined &&
        Object.hasOwn(patchSnapshot, binding.relationProperty) &&
        patchSnapshot[binding.relationProperty] !== undefined
      ) {
        throw new YdbQueryError(
          'UPDATE_WHERE_TENANT_BINDING',
          `updateWhere() on ${this.entityClass.name} cannot change tenant binding via "${binding.relationProperty}"`,
        );
      }
      for (const column of binding.columns) {
        if (
          Object.hasOwn(patchSnapshot, column.column) &&
          patchSnapshot[column.column] !== undefined
        ) {
          throw new YdbQueryError(
            'UPDATE_WHERE_TENANT_BINDING',
            `updateWhere() on ${this.entityClass.name} cannot change tenant-binding column "${column.column}"`,
          );
        }
      }
      for (const property of binding.scalarProperties ?? []) {
        if (
          Object.hasOwn(patchSnapshot, property) &&
          patchSnapshot[property] !== undefined
        ) {
          throw new YdbQueryError(
            'UPDATE_WHERE_TENANT_BINDING',
            `updateWhere() on ${this.entityClass.name} cannot change tenant binding property "${property}"`,
          );
        }
      }
    }

    for (const key of Object.keys(patchSnapshot)) {
      if (isReservedEncryptionColumn(key) || isSyntheticColumn(meta, key)) {
        throw new YdbQueryError(
          'UPDATE_WHERE_MANAGED_COLUMN',
          `updateWhere() on ${this.entityClass.name} cannot set managed column "${key}"`,
        );
      }
      if (meta.encryptedFields.some((field) => field.propertyKey === key)) {
        throw new YdbQueryError(
          'UPDATE_WHERE_ENCRYPTED_FIELD',
          `updateWhere() on ${this.entityClass.name} cannot set encrypted field "${key}"`,
        );
      }
    }
    this.assertRelationWriteExpressionsAllowed(patchSnapshot, 'updateWhere');

    const relationPlans = buildRelationWritePlan(
      this.entityClass,
      patchSnapshot,
      'patch',
    );
    const relationValues = this.collectPlanValues(relationPlans);
    const data: Record<string, any> = { ...patchSnapshot };
    for (const plan of relationPlans) {
      delete data[plan.relation.propertyKey];
    }
    for (const relation of getYdbRelationsMetadata(this.entityClass)) {
      if (data[relation.propertyKey] === undefined) {
        delete data[relation.propertyKey];
      }
    }
    for (const key of Object.keys(data)) {
      if (data[key] === undefined) delete data[key];
    }
    const updateDateCol = this.getUpdateDateColumn();
    if (updateDateCol && data[updateDateCol] === undefined) {
      data[updateDateCol] = new Date();
    }
    for (const key of Object.keys(data)) {
      if (!Object.hasOwn(dbSchema, key)) {
        throw new Error(
          `Unknown field in patch: "${key}" on entity ${this.entityClass.name}. ` +
            `Known fields: ${this.knownFields(meta)}. ` +
            `Check for a typo in the property name.`,
        );
      }
    }
    const setKeys = this.orderColumns([
      ...new Set([
        ...Object.keys(data).filter((key) => Object.hasOwn(dbSchema, key)),
        ...relationValues.keys(),
      ]),
    ]);
    if (!setKeys.length) {
      throw new Error(
        `updateWhere() on ${this.entityClass.name}: no valid fields in patch`,
      );
    }
    for (const key of setKeys) {
      if (isReservedEncryptionColumn(key) || isSyntheticColumn(meta, key)) {
        throw new YdbQueryError(
          'UPDATE_WHERE_MANAGED_COLUMN',
          `updateWhere() on ${this.entityClass.name} cannot set managed column "${key}"`,
        );
      }
      if (meta.encryptedFields.some((field) => field.propertyKey === key)) {
        throw new YdbQueryError(
          'UPDATE_WHERE_ENCRYPTED_FIELD',
          `updateWhere() on ${this.entityClass.name} cannot set encrypted field "${key}"`,
        );
      }
    }
    if (binding && setKeys.some((key) => bindingColumns.has(key))) {
      const column = setKeys.find((key) => bindingColumns.has(key)) as string;
      throw new YdbQueryError(
        'UPDATE_WHERE_TENANT_BINDING',
        `updateWhere() on ${this.entityClass.name} cannot change tenant-binding column "${column}"`,
      );
    }
    this.assertUpdateByBindingUnchanged(meta, setKeys);
    this.assertEffectiveWriteExpressionsAllowed(
      data,
      setKeys,
      meta,
      'updateWhere',
    );

    const expressionSetKeys = setKeys.filter((key) =>
      isYdbExpression(data[key]),
    );
    const expressionFragments = new Map<string, string>();
    let expressionSink: ExpressionParamSink | undefined;
    if (expressionSetKeys.length) {
      expressionSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const binder = createExpressionBinder(expressionSink);
      const columnPolicy = this.expressionColumnPolicy(meta);
      const encryptedSet = new Set(
        meta.encryptedFields.map((field) => field.propertyKey),
      );
      for (const key of expressionSetKeys) {
        const rendered = renderWriteAssignment({
          expression: data[key] as YdbExpression,
          target: 'set',
          column: key,
          entityName: this.entityClass.name,
          schema: dbSchema,
          encryptedFields: encryptedSet,
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        expressionFragments.set(key, rendered.sql);
      }
    }

    const materializedWhere = { $and: whereFactors };
    const {
      whereClause,
      values: whereValues,
      keys: whereKeys,
      dbSchema: whereDbSchema,
      fields: whereFields,
      effectiveConditions,
    } = await this.buildWhere(materializedWhere, options, {
      singleStatement: true,
    });
    if (!effectiveConditions) {
      throw new YdbQueryError(
        'UPDATE_WHERE_NO_EFFECTIVE_PREDICATE',
        `updateWhere() on ${this.entityClass.name} has no effective WHERE condition`,
      );
    }

    const nextSetParam = createParamAllocator('s');
    const setFragments: string[] = [];
    const allValues: Record<string, any> = { ...whereValues };
    const allKeys = [...whereKeys];
    const allDbSchema: Record<string, YdbPrimitive> = { ...whereDbSchema };
    const allFields: Record<string, string> = { ...whereFields };
    for (const key of setKeys) {
      if (expressionFragments.has(key)) {
        setFragments.push(
          `${quoteIdentifier(key)} = ${expressionFragments.get(key) as string}`,
        );
        continue;
      }
      const paramName = nextSetParam();
      setFragments.push(`${quoteIdentifier(key)} = $${paramName}`);
      const value = relationValues.has(key)
        ? relationValues.get(key)
        : this.normalizeWhereValue(key, data[key]);
      allValues[paramName] = value;
      allKeys.push(paramName);
      allDbSchema[paramName] = dbSchema[key];
      allFields[paramName] = key;
    }
    if (expressionSink) {
      for (const name of expressionSink.keys) {
        allValues[name] = expressionSink.values[name];
        allKeys.push(name);
        allDbSchema[name] = expressionSink.dbSchema[name];
        allFields[name] = expressionSink.fields[name] ?? '';
      }
    }

    const returningColumns = this.orderColumns([
      ...pkFields,
      ...requestedReturning,
    ]);
    const sql =
      `UPDATE ${quoteIdentifier(tableName)} SET ${setFragments.join(', ')} ` +
      `${whereClause} RETURNING ${returningColumns.map(quoteIdentifier).join(', ')}`;
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindNormalizedParams(
      query,
      allValues,
      allKeys,
      allDbSchema,
      allFields,
    );
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    await this.scheduleExpressionTableEviction(
      exec,
      this.executorInCallerTransaction(exec, options),
      'UPDATE_WHERE_CACHE_COMMIT_UNSUPPORTED',
    );
    const rawRows = rows?.[0] ?? [];
    const affected = rawRows.length;
    const resultRows: Partial<T>[] = [];
    if (requestedReturning.length) {
      for (const rawRow of rawRows) {
        const out: Record<string, any> = {};
        for (const field of requestedReturning) {
          out[field] =
            rawRow && Object.hasOwn(rawRow, field)
              ? this.normalizeStoredValue(field, rawRow[field])
              : null;
        }
        resultRows.push(out as Partial<T>);
      }
    }
    return { affected, rows: resultRows };
  }

  /**
   * Updates all rows matching `where` with the given patch (a field may appear
   * in both: WHERE and SET use separate parameter namespaces, #238). Refuses an
   * empty WHERE/patch or a full-table update. Encrypted fields in the patch are
   * re-encrypted with the AAD derived from the fixed WHERE predicate.
   * @param where filter selecting the rows to update.
   * @param patch the fields and new values to set.
   * @param options query options.
   * @returns the number of rows updated (via RETURNING over the PK).
   */
  async updateBy(
    where: Record<string, any>,
    patch: Partial<Record<string, any>>,
    options?: QueryOptions,
  ): Promise<number> {
    if (!Object.keys(where).length) {
      throw new Error(
        `updateBy() on ${this.entityClass.name} requires at least one WHERE condition to prevent full-table update`,
      );
    }
    if (!Object.keys(patch).length) {
      throw new Error(
        `updateBy() on ${this.entityClass.name} requires at least one field in patch`,
      );
    }
    for (const field of Object.keys(patch)) {
      if (isReservedEncryptionColumn(field)) {
        throw new Error(
          `Reserved encryption column "${field}" cannot be set via updateBy() on ${this.entityClass.name}: ` +
            `the "_ydb_*" namespace is managed by the ORM.`,
        );
      }
    }

    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const { tableName } = meta;
    const dbSchema = getEntityDbSchema(meta);

    // One prepared input snapshot BEFORE the first await: SQL WHERE bindings,
    // encryption context and eviction tags all derive from it, so mutating the
    // caller's objects during an await cannot split them (I1/I4).
    const whereSnapshot = this.cloneRecord(where);
    const patchSnapshot = this.cloneRecord(patch);
    const allowedExpressionFields = this.assertWriteExpressionsAllowed(
      patchSnapshot,
      meta,
      'updateBy',
    );
    const expressionCandidates = [...allowedExpressionFields].filter(
      (key) => Object.hasOwn(dbSchema, key) && patchSnapshot[key] !== undefined,
    );
    if (expressionCandidates.length > 0) {
      this.assertExpressionEvictionObservable(
        exec,
        options,
        'UPDATE_BY_CACHE_COMMIT_UNSUPPORTED',
      );
    }

    const updateDateCol = this.getUpdateDateColumn();
    const relationPlans = buildRelationWritePlan(
      this.entityClass,
      patchSnapshot,
      'patch',
    );
    const relationValues = this.collectPlanValues(relationPlans);
    const data = { ...patchSnapshot };
    for (const plan of relationPlans) {
      delete data[plan.relation.propertyKey];
    }
    for (const relation of getYdbRelationsMetadata(this.entityClass)) {
      if (data[relation.propertyKey] === undefined) {
        delete data[relation.propertyKey];
      }
    }
    // An explicit `undefined` is omission, not a value: adopted FK components
    // and ordinary columns must not enter SET as undefined (I3).
    for (const key of Object.keys(data)) {
      if (data[key] === undefined) delete data[key];
    }
    if (updateDateCol && data[updateDateCol] === undefined) {
      data[updateDateCol] = new Date();
    }

    if (this.isEnvelopeEntity() && meta.encryptedFields.length > 0) {
      if (expressionCandidates.length > 0) {
        const encryptedPatchTouched = meta.encryptedFields.some((field) =>
          Object.hasOwn(data, field.propertyKey),
        );
        const attached = this.getEnvelopeAttachment();
        const binding = attached?.config.tenantBinding;
        let tenantTouched = false;
        if (binding) {
          tenantTouched =
            (binding.relationProperty !== undefined &&
              Object.hasOwn(patchSnapshot, binding.relationProperty)) ||
            binding.columns.some(
              (column) =>
                Object.hasOwn(data, column.column) ||
                relationValues.has(column.column),
            );
        }
        if (encryptedPatchTouched || tenantTouched) {
          throw new YdbQueryError(
            'EXPRESSION_CONTEXT',
            `Cannot combine an expression with an encrypted-field or tenant update via updateBy on ${this.entityClass.name}`,
          );
        }
      }
      const outcome = await this.applyEnvelopeUpdateBy({
        where: whereSnapshot,
        data,
        relationValues,
        ...(options !== undefined ? { options } : {}),
        exec,
      });
      if (outcome === 'none') return 0;
      if (outcome === 'handled') return 1;
    }

    const encryptedFieldsToProcess = this.isEnvelopeEntity()
      ? []
      : meta.encryptedFields.filter((ef) =>
          Object.prototype.hasOwnProperty.call(data, ef.propertyKey),
        );
    if (encryptedFieldsToProcess.length) {
      const encryptionProvider = this.requireEncryptionProvider();
      for (const ef of encryptedFieldsToProcess) {
        const value = data[ef.propertyKey];
        // undefined — the field is not set: exclude it from the patch
        // (omission), so the column stays untouched and neither it nor its
        // blind index enters SET (#175). null, in contrast, is an EXPLICIT
        // clearing — see below.
        if (value === undefined) {
          delete data[ef.propertyKey];
          continue;
        }

        // Explicit null — clear the ciphertext and the blind index together
        // (#175): otherwise the old hash in {field}_bi would remain and a
        // lookup of the previous plaintext would return the updated rows.
        if (value === null) {
          if (ef.blindIndex) {
            data[blindIndexColumnName(ef.propertyKey)] = null;
          }
          continue;
        }

        // #243: updateBy() gets an ordinary patch, so it cannot consult the
        // instance-associated lazyPendingCiphertext map the way save() does.
        // Encrypted-field plaintext is always a string (provider contract), so
        // a binary patch value can only be ciphertext — e.g. copied from a
        // fetched, not-yet-decrypted lazy entity. Reject it before any query.
        if (isBinaryCiphertext(value)) {
          throw new Error(
            `updateBy() on ${this.entityClass.name} cannot set encrypted field "${ef.propertyKey}" ` +
              `from a binary value: updateBy() accepts plaintext only. ` +
              `Decrypt the field first via decryptField("${ef.propertyKey}") / decryptLazyFields(), ` +
              `or pass an explicit plaintext value.`,
          );
        }

        let aadFields: Record<string, string> = {};
        if (!ef.aadOverride && meta.aadFields.length) {
          const missingAadFields = meta.aadFields.filter(
            (f) => whereSnapshot[f] === undefined || whereSnapshot[f] === null,
          );
          if (missingAadFields.length) {
            throw new Error(
              `updateBy() on ${this.entityClass.name} cannot update encrypted field "${ef.propertyKey}": ` +
                `AAD field(s) ${missingAadFields.map((f) => `"${f}"`).join(', ')} ` +
                `are not fixed by the where predicate; set them in where or use aadOverride`,
            );
          }
          const resolved: Record<string, string> = {};
          for (const f of meta.aadFields) {
            const unique = this.extractUniqueAadValue(f, whereSnapshot[f]);
            if (!unique) {
              throw new Error(
                `updateBy() on ${this.entityClass.name} cannot resolve a unique AAD predicate ` +
                  `for field "${f}"`,
              );
            }
            resolved[f] = this.canonicalKeyValue(f, unique.rawValue);
          }
          aadFields = resolved;
        }
        const pkValues: Record<string, unknown> = {};
        for (const pk of this.getPkFields(meta)) {
          const unique = this.extractUniqueAadValue(pk, whereSnapshot[pk]);
          if (!unique)
            throw new Error(
              `updateBy() encrypted field "${ef.propertyKey}" requires equality on the complete primary key. Use per-row save() for bulk encryption.`,
            );
          pkValues[pk] = unique.rawValue;
        }
        const aad =
          ef.aadOverride ??
          buildAad(
            meta.aadFields,
            (name) => aadFields[name],
            this.options.aadFormat ?? DEFAULT_AAD_FORMAT,
          );
        const context: YdbEncryptionContext = {
          entityName: this.entityClass.name,
          tableName: meta.tableName,
          fieldName: ef.propertyKey,
          primaryKeyValue: this.requireEncryptionPk(meta, pkValues),
          aadFields,
        };

        data[ef.propertyKey] = await encryptionProvider.encrypt(
          String(value),
          aad,
          context,
        );

        if (ef.blindIndex) {
          const blindIndexProvider = this.requireBlindIndexProvider();
          data[blindIndexColumnName(ef.propertyKey)] =
            await blindIndexProvider.hash(String(value), {
              ...context,
              fieldName: ef.propertyKey,
            });
        }
      }
    }

    for (const k of Object.keys(data)) {
      if (!Object.hasOwn(dbSchema, k)) {
        throw new Error(
          `Unknown field in patch: "${k}" on entity ${this.entityClass.name}. ` +
            `Known fields: ${this.knownFields(meta)}. ` +
            `Check for a typo in the property name.`,
        );
      }
    }
    const setKeys = this.orderColumns([
      ...new Set([
        ...Object.keys(data).filter((k) => Object.hasOwn(dbSchema, k)),
        ...relationValues.keys(),
      ]),
    ]);
    if (!setKeys.length) {
      throw new Error(
        `updateBy() on ${this.entityClass.name}: no valid fields in patch`,
      );
    }

    // The effective SET list decides what actually changes — including adopted
    // FK columns supplied through a navigation object (I4). AAD/PK changes
    // would invalidate existing ciphertext, so they stay forbidden.
    this.assertEffectiveWriteExpressionsAllowed(
      data,
      setKeys,
      meta,
      'updateBy',
    );
    this.assertUpdateByBindingUnchanged(meta, setKeys);
    const pkFields = this.getPkFields(meta);
    const pkChanged = setKeys.filter((key) => pkFields.includes(key));
    const expressionSetKeys = setKeys.filter((key) =>
      isYdbExpression(data[key]),
    );
    const hasExpressions = expressionSetKeys.length > 0;
    const expressionFragments = new Map<string, string>();
    let expressionSink: ExpressionParamSink | undefined;
    if (hasExpressions) {
      expressionSink = {
        values: {},
        keys: [],
        dbSchema: {},
        fields: {},
        nextParam: createParamAllocator('e'),
      };
      const binder = createExpressionBinder(expressionSink);
      const columnPolicy = this.expressionColumnPolicy(meta);
      const encryptedSet = new Set(
        meta.encryptedFields.map((f) => f.propertyKey),
      );
      for (const key of expressionSetKeys) {
        const rendered = renderWriteAssignment({
          expression: data[key] as YdbExpression,
          target: 'set',
          column: key,
          entityName: this.entityClass.name,
          schema: dbSchema,
          encryptedFields: encryptedSet,
          checkColumn: columnPolicy,
          bind: binder,
          normalizeLiteral: (value, _type, column) =>
            column ? this.normalizeWhereValue(column, value) : value,
        });
        expressionFragments.set(key, rendered.sql);
      }
    }

    const {
      whereClause,
      values: whereValues,
      keys: whereKeys,
      dbSchema: whereDbSchema,
      fields: whereFields,
      effectiveConditions,
      compositeFilter,
    } = await this.buildWhere(whereSnapshot, options);
    // Require at least one meaningful leaf predicate (#237): an empty related
    // filter produces non-empty SQL with neither parameters nor conditions.
    if (!effectiveConditions) {
      throw new Error(
        `updateBy() on ${this.entityClass.name} has no effective WHERE condition ` +
          `— refusing full-table update`,
      );
    }

    const nextSetParam = createParamAllocator('s');
    const setFragments: string[] = [];
    const allValues: Record<string, any> = { ...whereValues };
    const allKeys = [...whereKeys];
    const allDbSchema = { ...whereDbSchema };
    const allFields: Record<string, string> = { ...whereFields };
    const preparedSetValues = new Map<string, unknown>();
    for (const k of setKeys) {
      if (expressionFragments.has(k)) {
        setFragments.push(
          `${quoteIdentifier(k)} = ${expressionFragments.get(k) as string}`,
        );
        continue;
      }
      const paramName = nextSetParam();
      setFragments.push(`${quoteIdentifier(k)} = $${paramName}`);
      const preparedValue = relationValues.has(k)
        ? relationValues.get(k)
        : this.normalizeWhereValue(k, data[k]);
      preparedSetValues.set(k, preparedValue);
      allValues[paramName] = preparedValue;
      allKeys.push(paramName);
      allDbSchema[paramName] = dbSchema[k];
      allFields[paramName] = k;
    }
    if (expressionSink) {
      for (const name of expressionSink.keys) {
        allValues[name] = expressionSink.values[name];
        allKeys.push(name);
        allDbSchema[name] = expressionSink.dbSchema[name];
        allFields[name] = expressionSink.fields[name] ?? '';
      }
    }
    const setClause = setFragments.join(', ');
    if (compositeFilter === true && allKeys.length > MAX_IN_CLAUSE_VALUES) {
      throw new YdbRelationError(
        'RELATION_COMPOSITE_UNSUPPORTED',
        `updateBy() on ${this.entityClass.name}: the completed statement uses ${allKeys.length} parameters, ` +
          `more than the bounded composite-filter budget (${MAX_IN_CLAUSE_VALUES}); narrow the filter`,
      );
    }

    // Eviction identity is prepared BEFORE execution from normalized operands
    // (I1/I7), never re-derived from the caller's `where` afterwards. A bulk
    // plain-PK rekey evicts both the old and the new identity; when either
    // cannot be proven, the whole table tag is used.
    const evictionTags = this.updateByEvictionTags(
      meta,
      whereSnapshot,
      pkChanged,
      preparedSetValues,
    );

    const pkColumns = this.getPkFields(meta).map(quoteIdentifier).join(', ');
    const sql = `UPDATE ${quoteIdentifier(tableName)} SET ${setClause} ${whereClause} RETURNING ${pkColumns}`;
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindNormalizedParams(
      query,
      allValues,
      allKeys,
      allDbSchema,
      allFields,
    );

    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    if (hasExpressions) {
      await this.scheduleExpressionTableEviction(
        exec,
        this.executorInCallerTransaction(exec, options),
        'UPDATE_BY_CACHE_COMMIT_UNSUPPORTED',
      );
    } else {
      await this.evictTags(evictionTags, options);
    }
    return rows[0]?.length ?? 0;
  }

  /** Prepared eviction tags for a bulk update (old/new identity or table). */
  private updateByEvictionTags(
    meta: YdbEntityMetadata,
    where: Record<string, any>,
    pkChanged: readonly string[],
    preparedSetValues: ReadonlyMap<string, unknown>,
  ): string[] {
    const tableTag = this.tableTag();
    if (!pkChanged.length) {
      const fingerprint = this.fullPkFingerprint(meta, where);
      return [fingerprint ? this.pkTag(fingerprint) : tableTag];
    }
    const oldFingerprint = this.fullPkFingerprint(meta, where);
    const operands = this.fullPkOperands(meta, where);
    if (!oldFingerprint || !operands) return [tableTag];
    const newKey: Record<string, unknown> = {};
    for (const operand of operands) {
      if (pkChanged.includes(operand.field)) {
        const prepared = preparedSetValues.get(operand.field);
        if (prepared === undefined || prepared === null) return [tableTag];
        newKey[operand.field] = prepared;
      } else {
        const normalized = this.normalizeWhereValue(
          operand.field,
          operand.value,
        );
        if (normalized === undefined || normalized === null) return [tableTag];
        newKey[operand.field] = normalized;
      }
    }
    const newFingerprint = this.storageFingerprint(meta, newKey);
    if (!newFingerprint) return [tableTag];
    return [this.pkTag(oldFingerprint), this.pkTag(newFingerprint)];
  }

  /** A unique scalar equality operand, or undefined when not provable. */
  private uniqueScalarEquality(raw: unknown): { value: unknown } | undefined {
    if (raw === undefined || raw === null) return undefined;
    let operand: unknown = raw;
    if (this.isOperatorObject(raw)) {
      const ops = Object.keys(raw).filter((key) => key.startsWith('$'));
      if (ops.length !== 1 || ops[0] !== '$eq') return undefined;
      operand = (raw as Record<string, unknown>).$eq;
    }
    if (operand === undefined || operand === null) return undefined;
    if (Array.isArray(operand)) return undefined;
    if (
      typeof operand === 'object' &&
      !ArrayBuffer.isView(operand) &&
      !(operand instanceof Date)
    ) {
      return undefined;
    }
    return { value: operand };
  }

  /**
   * Canonical tenant tuple fixed by a WHERE predicate, if every component is a
   * unique scalar equality. Returns the stored values in binding-column order
   * so callers can scope a projection SELECT to the fixed tenant.
   */
  private whereTenant(
    binding: NonNullable<ResolvedEntityEncryptionConfig['tenantBinding']>,
    where: Record<string, any>,
  ): { tuple: string; stored: unknown[] } | undefined {
    const source: Record<string, unknown> = {};
    const shadow = new Map<string, unknown>();
    for (const column of binding.columns) {
      const unique = this.uniqueScalarEquality(where[column.column]);
      if (!unique) return undefined;
      source[column.column] = unique.value;
      shadow.set(column.column, unique.value);
    }
    setShadowValues(source, shadow);
    try {
      const values = readTenantBindingComponents(this.entityClass, source);
      if (!values) return undefined;
      return {
        tuple: canonicalPkTuple(
          binding.columns.map((column) => ({
            property: column.property,
            type: column.type,
          })),
          values.stored,
        ),
        stored: values.stored,
      };
    } catch {
      return undefined;
    }
  }

  /** Hydration-equivalent entity-facing value of a stored column. */
  private normalizeStoredValue(key: string, value: unknown): unknown {
    if (value === null || value === undefined) return value;
    const enumMeta = getYdbEnumMetadata(this.entityClass).find(
      (item) => item.propertyKey === key,
    );
    return this.convertJsonIn(key, this.convertEnumIn(value, enumMeta));
  }

  /**
   * Entity-facing AAD source of a raw row: enum ordinals become labels and
   * Utf8 JSON columns are parsed exactly as hydration does, so a write rebuilt
   * from a stored row authenticates against a later read.
   */
  private normalizeAadSource(row: Record<string, any>): Record<string, any> {
    const source: Record<string, any> = { ...row };
    for (const name of this.getMeta().aadFields) {
      if (!Object.hasOwn(row, name)) continue;
      source[name] = this.normalizeStoredValue(name, row[name]);
    }
    return source;
  }

  /** Canonical tenant tuple + entity-facing values of a patch, if complete. */
  private patchTenant(
    binding: NonNullable<ResolvedEntityEncryptionConfig['tenantBinding']>,
    source: Record<string, unknown>,
  ): { tuple: string; values: Record<string, unknown> } | undefined {
    try {
      const values = readTenantBindingComponents(this.entityClass, source);
      if (!values) return undefined;
      const named: Record<string, unknown> = {};
      binding.columns.forEach((column, index) => {
        named[column.property] = values.values[index];
      });
      return {
        tuple: canonicalPkTuple(
          binding.columns.map((column) => ({
            property: column.property,
            type: column.type,
          })),
          values.stored,
        ),
        values: named,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Lightweight projection SELECT of the envelope/binding state of one row.
   *
   * Ciphertext columns are deliberately not selected: a partial `updateBy`
   * only needs the stored envelope to reuse its EEK/TEK references and the
   * supplementary AAD columns to rebuild the field binding. A supplied guard
   * is applied verbatim (every attempt re-evaluates the caller's conditions);
   * otherwise the complete PK plus an optional fixed-tenant scope are used.
   */
  private async selectEnvelopeStateByPk(input: {
    operands: ReadonlyArray<{ field: string; value: unknown }>;
    binding:
      NonNullable<ResolvedEntityEncryptionConfig['tenantBinding']> | undefined;
    options?: QueryOptions;
    db?: YdbExecutor;
    /** Fixed tenant scope from the WHERE predicate (stored values). */
    tenant?: { stored: readonly unknown[] };
    /** Complete original predicate of `updateBy`. */
    guard?: YdbWherePredicate;
  }): Promise<Record<string, any> | null> {
    const meta = this.getMeta();
    const { operands, binding, options, guard } = input;
    const exec = input.db ?? this.getExecutor(options?.trx);
    const dbSchema = getEntityDbSchema(meta);
    const columns = new Set<string>([
      ...operands.map((operand) => operand.field),
      ...(binding?.columns.map((column) => column.column) ?? []),
      ...meta.aadFields,
      ENVELOPE_SCHEME_COLUMN,
      ENVELOPE_COLUMN,
    ]);
    let query: YdbQuery;
    if (guard) {
      const where = guard.whereClause.replace(/^WHERE /, '');
      query = exec([
        `SELECT ${[...columns].map(quoteIdentifier).join(', ')} FROM ` +
          `${quoteIdentifier(meta.tableName)} WHERE ${where} LIMIT 1`,
      ] as unknown as TemplateStringsArray);
      this.bindNormalizedParams(
        query,
        guard.values,
        guard.keys,
        guard.dbSchema,
        guard.fields,
      );
    } else {
      const pkWhere = operands
        .map(
          (operand, index) => `${quoteIdentifier(operand.field)} = $e${index}`,
        )
        .join(' AND ');
      const tenantWhere =
        binding && input.tenant
          ? ' AND ' +
            binding.columns
              .map(
                (column, index) =>
                  `${quoteIdentifier(column.column)} = $et${index}`,
              )
              .join(' AND ')
          : '';
      query = exec([
        `SELECT ${[...columns].map(quoteIdentifier).join(', ')} FROM ` +
          `${quoteIdentifier(meta.tableName)} WHERE ${pkWhere}${tenantWhere} LIMIT 1`,
      ] as unknown as TemplateStringsArray);
      operands.forEach((operand, index) => {
        query.parameter(
          `e${index}`,
          mapToYdb(
            dbSchema[operand.field],
            this.normalizeWhereValue(operand.field, operand.value),
            operand.field,
          ),
        );
      });
      if (binding && input.tenant) {
        binding.columns.forEach((column, index) => {
          query.parameter(
            `et${index}`,
            mapToYdb(column.type, input.tenant!.stored[index], column.column),
          );
        });
      }
    }
    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    return rows[0]?.[0] ?? null;
  }

  /**
   * Post-commit invalidation of one envelope rewrite: source PK tag,
   * destination PK tag (rekey) and the table tag (tenant-scoped lists).
   */
  private async evictEnvelopeWrite(
    raw: Record<string, any>,
    where: Record<string, any>,
    options?: QueryOptions,
  ): Promise<void> {
    if (!this.getCacheProvider()) return;
    const meta = this.getMeta();
    const tags = new Set<string>();
    const source = this.fullPkFingerprint(meta, where);
    if (source) tags.add(this.pkTag(source));
    const destination = this.storageFingerprint(meta, raw);
    if (destination) tags.add(this.pkTag(destination));
    tags.add(this.tableTag());
    await this.evictTags([...tags], options);
  }

  /** Rejects AAD/PK changes that would invalidate existing ciphertext. */
  private assertUpdateByBindingUnchanged(
    meta: YdbEntityMetadata,
    setKeys: readonly string[],
    allowedBindingColumns: ReadonlySet<string> = new Set(),
  ): void {
    // I2/§5: no primary-relation component may be written by bulk update,
    // whether supplied directly as a column or through a relation plan. A
    // full-PK transparent tenant move may rewrite its own tenant columns.
    const relationPk = this.relationPrimaryColumns();
    const pkInSet = setKeys.filter(
      (key) => relationPk.includes(key) && !allowedBindingColumns.has(key),
    );
    if (pkInSet.length > 0) {
      throw new Error(
        `Cannot update primary relation of ${this.entityClass.name}: ` +
          `primary key columns cannot be changed by updateBy() ` +
          `(${pkInSet.map((key) => `"${key}"`).join(', ')}). ` +
          `Delete and re-insert the row instead.`,
      );
    }

    if (meta.encryptedFields.length === 0) return;
    const aadFieldsInSet = meta.aadFields.filter(
      (field) => setKeys.includes(field) && !allowedBindingColumns.has(field),
    );
    if (aadFieldsInSet.length > 0) {
      throw new Error(
        `updateBy() on ${this.entityClass.name} cannot change @YdbSecurityAAD ` +
          `field(s) ${aadFieldsInSet.map((f) => `"${f}"`).join(', ')}: ` +
          `existing encrypted values are authenticated with the current AAD ` +
          `and would become undecryptable. Use save() to re-encrypt the entity ` +
          `or update non-AAD fields only.`,
      );
    }

    const pkFields = this.getPkFields(meta);
    const pkChanged = setKeys.filter(
      (key) => pkFields.includes(key) && !allowedBindingColumns.has(key),
    );
    if (pkChanged.length > 0) {
      throw new Error(
        `updateBy() on ${this.entityClass.name} cannot change primary key ` +
          `component(s) ${pkChanged.map((key) => `"${key}"`).join(', ')}: ` +
          `encrypted field(s) are bound to the primary key and would become ` +
          `undecryptable. Delete and re-insert the row instead.`,
      );
    }
  }

  /**
   * Enrolled-entity `updateBy` orchestration (spec §11.6, contract G.3/H.1).
   *
   * A complete-PK encrypted patch, or a tenant change, runs read → plan → write
   * in one `serializableReadWrite` transaction per attempt. The caller's
   * original predicate and a CAS on the observed envelope are enforced inside
   * that same transaction; a concurrent write or a predicate that stops
   * matching retries from a fresh read (caller-owned transactions surface the
   * conflict instead of nesting).
   *
   * Returns `none` when the predicate matches no row, `handled` after an
   * atomic rewrite, or `partial` for an ordinary unencrypted patch.
   */
  private async applyEnvelopeUpdateBy(args: {
    where: Record<string, any>;
    data: Record<string, any>;
    relationValues: ReadonlyMap<string, unknown>;
    options?: QueryOptions;
    exec: YdbExecutor;
  }): Promise<'partial' | 'handled' | 'none'> {
    const meta = this.getMeta();
    const envelope = this.getEnvelopeAttachment();
    if (!envelope) return 'partial';
    const config = envelope.config;
    const binding = config.tenantBinding;

    const encryptedPatch = meta.encryptedFields.filter((field) =>
      Object.hasOwn(args.data, field.propertyKey),
    );
    for (const field of encryptedPatch) {
      if (isBinaryCiphertext(args.data[field.propertyKey])) {
        throw new Error(
          `updateBy() on ${this.entityClass.name} cannot set encrypted field "${field.propertyKey}" ` +
            `from a binary value: updateBy() accepts plaintext only. ` +
            `Decrypt the field first via decryptField("${field.propertyKey}") / decryptLazyFields(), ` +
            `or pass an explicit plaintext value.`,
        );
      }
    }

    const shadowPatch = new Map(args.relationValues);
    if (binding) {
      for (const column of binding.columns) {
        if (Object.hasOwn(args.data, column.column)) {
          shadowPatch.set(column.column, args.data[column.column]);
        }
      }
    }
    const patchSource: Record<string, unknown> = { ...args.data };
    setShadowValues(patchSource, shadowPatch);
    const tenantTouched =
      binding !== undefined &&
      binding.columns.some(
        (column) =>
          Object.hasOwn(args.data, column.column) ||
          args.relationValues.has(column.column),
      );

    if (!encryptedPatch.length && !tenantTouched) return 'partial';

    const prospective = this.orderColumns([
      ...new Set([
        ...Object.keys(args.data).filter((key) =>
          Object.hasOwn(getEntityDbSchema(meta), key),
        ),
        ...args.relationValues.keys(),
      ]),
    ]);
    this.assertUpdateByBindingUnchanged(
      meta,
      prospective,
      tenantTouched
        ? new Set(binding?.columns.map((column) => column.column) ?? [])
        : new Set(),
    );

    const operands = this.fullPkOperands(meta, args.where);
    if (!operands) {
      if (tenantTouched) {
        throw new YdbEncryptionError(
          'ENCRYPTION_TENANT_MOVE_REQUIRED',
          `updateBy() on ${this.entityClass.name} cannot change the tenant of a ` +
            `multi-row predicate: use moveTenant() / encryption:tenant:move`,
          { entity: this.entityClass.name },
        );
      }
      const field = encryptedPatch[0]?.propertyKey ?? 'encrypted field';
      throw new Error(
        `updateBy() encrypted field "${field}" requires equality on the complete primary key. Use per-row save() for bulk encryption.`,
      );
    }

    const targetTenant = tenantTouched
      ? this.patchTenant(binding, patchSource)
      : undefined;
    if (tenantTouched && targetTenant === undefined) {
      throw new YdbEncryptionError(
        'ENCRYPTION_TENANT_REQUIRED',
        `updateBy() on ${this.entityClass.name} must set the complete tenant tuple ` +
          `of "${binding.descriptor.name}"`,
        { entity: this.entityClass.name },
      );
    }

    const rawPkFilter: Record<string, any> = {};
    for (const operand of operands) {
      rawPkFilter[operand.field] = operand.value;
    }
    const fixedTenant = binding
      ? this.whereTenant(binding, args.where)
      : undefined;
    const entityPkValue = this.pkValueForContext(meta, rawPkFilter);
    // Storage-normalized values for SQL binding (enum labels -> ordinals).
    const pkFilter: Record<string, any> = {};
    for (const operand of operands) {
      pkFilter[operand.field] = this.normalizeWhereValue(
        operand.field,
        operand.value,
      );
    }
    if (!entityPkValue) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `updateBy() on ${this.entityClass.name} requires the complete entity primary key`,
        { entity: this.entityClass.name },
      );
    }

    // Reload values include relation plan columns and the target navigation
    // object so the writer resolves the moved tenant from the same source as
    // `save()`.
    const entityValues: Record<string, any> = { ...args.data };
    for (const [column, value] of args.relationValues) {
      entityValues[column] = value;
    }
    if (
      binding?.kind === 'navigation' &&
      binding.relationProperty !== undefined &&
      targetTenant !== undefined
    ) {
      entityValues[binding.relationProperty] = targetTenant.values;
    }

    const attempt = async (
      db: YdbExecutor,
    ): Promise<Record<string, any> | null> => {
      // Data-dependent guards (blind-index tenant/hash resolution) must be
      // rebuilt inside this attempt's transaction: a concurrent tenant move
      // between retries must not reuse the old tenant domain.
      const guard = await this.buildWhere(args.where, {
        ...(args.options ?? {}),
        trx: db,
      });
      if (!guard.whereClause) return null;

      const row = await this.selectEnvelopeStateByPk({
        operands,
        binding,
        ...(args.options !== undefined ? { options: args.options } : {}),
        db,
        ...(fixedTenant !== undefined ? { tenant: fixedTenant } : {}),
        guard,
      });
      if (!row) return null;

      const rowTenant = binding
        ? rawTenantIdentity(binding, row)?.primaryKeyValue
        : undefined;
      const tenant = fixedTenant?.tuple ?? rowTenant;
      if (binding && config.mode !== 'per-entity' && tenant === undefined) {
        throw new YdbEncryptionError(
          'ENCRYPTION_TENANT_UNRESOLVED',
          `updateBy() on ${this.entityClass.name} could not resolve the tenant of ` +
            `the primary-keyed row`,
          { entity: this.entityClass.name },
        );
      }
      if (
        fixedTenant !== undefined &&
        rowTenant !== undefined &&
        fixedTenant.tuple !== rowTenant
      ) {
        return null;
      }

      const stored = this.readEnvelopeState(row, meta);
      const entitySource: Record<string, any> = { ...row, ...args.data };
      setShadowValues(entitySource, shadowPatch);
      const moved =
        targetTenant !== undefined &&
        tenant !== undefined &&
        targetTenant.tuple !== tenant;
      const probe = this.createEnvelopeWriter(db);
      const reload = moved || probe.requiresFullReload(stored, entitySource);

      const reloadArgs = {
        entitySource,
        entityValues,
        aadValues: entityValues,
        stored,
        lazyPending: new Set<string>(),
        pkFilter,
        relationValues: args.relationValues,
        suppressed: new Set<string>(),
        dbSchema: getEntityDbSchema(meta),
        tableName: meta.tableName,
        exec: args.exec,
        ...(args.options !== undefined ? { options: args.options } : {}),
        preparedRefs: {},
      };
      if (reload) {
        return this.runEnvelopeReloadOnce(reloadArgs, entityPkValue, db, guard);
      }

      const writer = this.createEnvelopeWriter(db);
      const plan = await writer.prepareUpdate(args.data, {
        entityPkValue,
        aadSource: { ...this.normalizeAadSource(row), ...args.data },
        tenantSource: entitySource,
        ...(stored !== undefined ? { stored } : {}),
        ...(args.options?.signal ? { signal: args.options.signal } : {}),
      });
      if (writer.hasPendingKeyFamily(plan)) {
        // The first TEK must commit atomically with the data row (§11.2).
        writer.release(plan);
        return this.runEnvelopeReloadOnce(reloadArgs, entityPkValue, db, guard);
      }
      const patchValues: Record<string, any> = { ...args.data };
      writer.applyToRow(plan, patchValues);
      let callerGuard: YdbCallerTransactionGuard | undefined;
      try {
        // No write has happened yet in the partial path; register the guard
        // before the single UPDATE. Inside the try so a failure releases the
        // plan.
        callerGuard = this.createCallerTxGuard(
          db,
          args.options,
          `update of ${this.entityClass.name}`,
        );
        return await this.executeEnvelopeUpdate({
          writer,
          plan,
          args: {
            entityValues: patchValues,
            pkFilter,
            relationValues: args.relationValues,
            suppressed: new Set<string>(),
            dbSchema: getEntityDbSchema(meta),
            tableName: meta.tableName,
            ...(args.options !== undefined ? { options: args.options } : {}),
          },
          db,
          casOldEnvelope:
            row[ENVELOPE_COLUMN] instanceof Uint8Array
              ? row[ENVELOPE_COLUMN]
              : null,
          previousTenantPk: tenant,
          guard,
          ...(callerGuard !== undefined ? { callerTxGuard: callerGuard } : {}),
          transactionalExecutor: true,
        });
      } catch (error) {
        callerGuard?.doom(error);
        throw error;
      } finally {
        writer.release(plan);
      }
    };

    const callerOwned = this.executorInCallerTransaction(
      args.exec,
      args.options,
    );
    if (callerOwned) {
      try {
        const result = await attempt(args.exec);
        if (!result) return 'none';
        await this.evictEnvelopeWrite(result, args.where, args.options);
        return 'handled';
      } catch (error) {
        if (error instanceof EnvelopeCasConflictError) {
          throw new YdbEncryptionError(
            'ENCRYPTION_ROTATION_CONFLICT',
            `concurrent write changed ${this.entityClass.name}; retry the operation`,
            { entity: this.entityClass.name },
          );
        }
        throw error;
      }
    }

    let result: Record<string, any> | null | undefined;
    let completed = false;
    for (
      let attemptIndex = 0;
      attemptIndex < ENVELOPE_UPDATE_CAS_ATTEMPTS;
      attemptIndex += 1
    ) {
      try {
        result = await args.exec
          .transaction({ isolation: 'serializableReadWrite' })
          .execute((trx) => attempt(trx));
        completed = true;
        break;
      } catch (error) {
        if (
          error instanceof EnvelopeCasConflictError ||
          isTekClaimConflict(error) ||
          isTransientYdbError(error)
        ) {
          continue;
        }
        throw error;
      }
    }
    if (!completed) {
      throw new YdbEncryptionError(
        'ENCRYPTION_ROTATION_CONFLICT',
        `concurrent write conflict persisted for ${this.entityClass.name} after ` +
          `${ENVELOPE_UPDATE_CAS_ATTEMPTS} attempts`,
        { entity: this.entityClass.name },
      );
    }
    if (!result) return 'none';
    // Eviction runs after the retry boundary: a cache error must never replay
    // an already committed write.
    await this.evictEnvelopeWrite(result, args.where, args.options);
    return 'handled';
  }

  /**
   * Reusable bulk tenant-move row engine (contract H.2). WS4b3/WS5 call this
   * through `YdbRepository.createTenantMoveRows()` and pass the job lease
   * signal; no job/manager/CLI wiring lives here.
   */
  createTenantMoveRows(
    options: {
      executor?: YdbExecutor;
      trx?: YdbExecutor;
      signal?: AbortSignal;
    } = {},
  ): YdbTenantMoveRows {
    const meta = this.getMeta();
    const envelope = this.getEnvelopeAttachment();
    if (!envelope) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `tenant moves require an envelope-encrypted entity (${this.entityClass.name})`,
        { entity: this.entityClass.name },
      );
    }
    const binding = envelope.config.tenantBinding;
    if (!binding) {
      throw new YdbEncryptionError(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant moves require a tenant binding on ${this.entityClass.name}`,
        { entity: this.entityClass.name },
      );
    }
    if (envelope.config.mode === 'per-entity') {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `tenant moves are not applicable to per-entity mode (${this.entityClass.name})`,
        { entity: this.entityClass.name },
      );
    }
    const executor = options.executor ?? this.getExecutor(options.trx);
    const dbSchema = getEntityDbSchema(meta);
    const pkColumns = this.getPkFields(meta).map((column) => ({
      column,
      type: dbSchema[column],
    }));
    const tenantColumns = binding.columns.map((column) => ({
      column: column.column,
      type: column.type,
    }));
    const signalOptions = options.signal
      ? { signal: options.signal }
      : undefined;
    const legacy = this.getEncryptionProvider();

    return new YdbTenantMoveRows({
      entityClass: this.entityClass,
      meta,
      config: envelope.config,
      executor,
      ...(options.trx !== undefined ? { trx: options.trx } : {}),
      pkColumns,
      tenantColumns,
      createWriter: (db) => this.createEnvelopeWriter(db),
      createReader: (db) => this.createEnvelopeReader(db),
      legacyProvider: () => this.getEncryptionProvider(),
      decryptLegacyRow: async (row) => {
        if (!legacy) {
          throw new YdbEncryptionError(
            'ENCRYPTION_LEGACY_PROVIDER_MISSING',
            `tenant move of ${this.entityClass.name} must convert a Legacy row ` +
              `but no legacy encryption provider is configured`,
            { entity: this.entityClass.name },
          );
        }
        await this.decryptLegacyRowInPlace(row, legacy, true);
      },
      captureStoredState: (row) => this.readEnvelopeState(row, meta),
      createCallerTxGuard: (db, guardOptions) =>
        this.createCallerTxGuard(
          db,
          guardOptions,
          `tenant move of ${this.entityClass.name}`,
        ),
      loadRow: (db, pkFilter, loadOptions) =>
        this.selectPhysicalRowByPk(
          db,
          pkFilter,
          dbSchema,
          loadOptions ?? signalOptions,
        ),
      writePlan: async (input) => {
        await this.executeEnvelopeUpdate({
          writer: input.writer,
          plan: input.plan,
          args: {
            entityValues: {},
            pkFilter: input.pkFilter,
            relationValues: new Map<string, unknown>(),
            suppressed: new Set<string>(),
            dbSchema,
            tableName: meta.tableName,
            ...(input.options !== undefined
              ? { options: input.options }
              : signalOptions !== undefined
                ? { options: signalOptions }
                : {}),
          },
          db: input.db,
          casOldEnvelope: input.casOldEnvelope,
          previousTenantPk: input.previousTenantPk,
          sourceRow: input.sourceRow,
          ...(input.callerTxGuard !== undefined
            ? { callerTxGuard: input.callerTxGuard }
            : {}),
        });
      },
      isRetryable: (error) =>
        error instanceof EnvelopeCasConflictError ||
        isTekClaimConflict(error) ||
        isTransientYdbError(error),
      evictRows: async (entries, evictOptions) => {
        for (const entry of entries) {
          await this.evictAfterWrite(undefined, evictOptions, entry.pkFilter);
          if (entry.nextPkFilter !== undefined) {
            await this.evictAfterWrite(
              undefined,
              evictOptions,
              entry.nextPkFilter,
            );
          }
        }
        if (entries.length) {
          // Tenant-scoped list entries are tagged by table.
          await this.evictAfterWrite(undefined, evictOptions);
        }
      },
    });
  }

  /**
   * Deletes the row identified by its primary key and returns the deleted
   * entity (decrypted), or null if no such row exists. Runs beforeRemove if the
   * entity declares it.
   * @param pkValue the PK value, or an object with all PK components.
   * @param options query options.
   * @returns the deleted entity, or null when nothing matched.
   */
  async delete(
    pkValue: string | number | Record<string, any>,
    options?: QueryOptions,
  ): Promise<T | null> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const dbSchema = getEntityDbSchema(meta);
    const pkFields = this.getPkFields(meta);

    for (const f of pkFields) {
      if (!Object.hasOwn(dbSchema, f)) {
        throw new Error(
          `Cannot delete ${this.entityClass.name} by primary key: column "${f}" ` +
            `is not declared. Declare it via @YdbPrimaryColumn ` +
            `(or a "uuid" @YdbColumn).`,
        );
      }
    }
    const storedKey =
      typeof pkValue === 'object' && pkValue !== null
        ? getStoredPhysicalKey(pkValue)
        : undefined;
    const filter = this.clonePhysicalKey(
      storedKey !== undefined &&
        pkFields.every((field) => storedKey[field] !== undefined)
        ? storedKey
        : this.resolveKeyValues(
            meta,
            typeof pkValue === 'object' && pkValue !== null
              ? pkValue
              : { [pkFields[0]]: pkValue },
            'delete',
          ),
    );

    if (getLifecycleHooks(this.entityClass).beforeRemove.length) {
      const entity = await this.findByPhysicalKey(filter, options);
      if (!entity) return null;
      await this.callHooks('beforeRemove', entity);
    }

    const paramName = (f: string) => (pkFields.length === 1 ? 'pk' : `pk_${f}`);
    const whereClause = pkFields
      .map((f) => `${quoteIdentifier(f)} = $${paramName(f)}`)
      .join(' AND ');
    const sql = `DELETE FROM ${quoteIdentifier(meta.tableName)} WHERE ${whereClause} RETURNING *`;
    const query = exec([sql] as unknown as TemplateStringsArray);
    for (const f of pkFields) {
      query.parameter(paramName(f), mapToYdb(dbSchema[f], filter[f], f));
    }

    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    const raw = rows[0]?.[0] ?? null;
    if (!raw) return null;

    await this.decryptResult(raw);
    await this.evictAfterWrite(undefined, options, filter);
    return this.instantiate(raw);
  }

  /**
   * Deletes all rows matching `where`. Refuses an empty or ineffective WHERE to
   * prevent a full-table delete.
   * @param where filter selecting the rows to delete.
   * @param options query options.
   * @returns the number of rows deleted (via RETURNING over the PK).
   */
  async deleteBy(
    where: Record<string, any>,
    options?: QueryOptions,
  ): Promise<number> {
    if (!Object.keys(where).length) {
      throw new Error(
        `deleteBy() on ${this.entityClass.name} requires at least one WHERE condition to prevent full-table delete`,
      );
    }

    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    // One prepared predicate snapshot BEFORE the first await: SQL bindings and
    // eviction tags must describe the same rows even if the caller mutates its
    // object during execution (I1/I7).
    const whereSnapshot = this.cloneRecord(where);

    const { whereClause, values, keys, dbSchema, fields, effectiveConditions } =
      await this.buildWhere(whereSnapshot, options);
    // Require at least one meaningful leaf predicate (#237): an empty related
    // filter produces non-empty SQL with neither parameters nor conditions.
    if (!effectiveConditions) {
      throw new Error(
        `deleteBy() on ${this.entityClass.name} has no effective WHERE condition ` +
          `— refusing full-table delete`,
      );
    }
    const fingerprint = this.fullPkFingerprint(meta, whereSnapshot);
    const evictionTags = [
      fingerprint ? this.pkTag(fingerprint) : this.tableTag(),
    ];

    const pkColumns = this.getPkFields(meta).map(quoteIdentifier).join(', ');
    const sql = `DELETE FROM ${quoteIdentifier(meta.tableName)} ${whereClause} RETURNING ${pkColumns}`;
    const query = exec([sql] as unknown as TemplateStringsArray);
    this.bindNormalizedParams(query, values, keys, dbSchema, fields);

    const rows = await this.executeQuery<Record<string, any>[][]>(
      query,
      options,
    );
    await this.evictTags(evictionTags, options);
    return rows[0]?.length ?? 0;
  }

  /**
   * Decrypts a single lazy field (@YdbEncrypted({ lazy: true })) on an
   * instance. Idempotent: a subsequent call returns the cached plaintext.
   */
  async decryptField(instance: T, name: string): Promise<any> {
    const meta = this.getMeta();
    const ef = meta.encryptedFields.find(
      (f) => f.propertyKey === name && f.lazy,
    );
    if (!ef) {
      throw new Error(`Field "${name}" is not a lazy encrypted field`);
    }
    const pending = lazyPendingCiphertext.get(instance);
    if (!pending?.has(name)) {
      return (instance as any)[name];
    }

    const ciphertext = pending.get(name);
    if ((instance as any)[name] !== ciphertext) {
      pending.delete(name);
      if (!pending.size) lazyPendingCiphertext.delete(instance);
      return (instance as any)[name];
    }

    const storedEnvelope = getStoredEnvelopeState(instance);
    if (storedEnvelope !== undefined && storedEnvelope.scheme !== null) {
      if (
        lazyOriginalBindings.get(instance)?.get(name) !==
        this.lazyBinding(meta, instance as Record<string, any>, ef)
      ) {
        throw new Error(
          `Cannot decrypt lazy field "${name}" after changing its primary key or AAD. Restore the original binding first.`,
        );
      }
      const reader = this.createEnvelopeReader(this.getExecutor());
      const plaintext = await reader.decryptLazyField(
        instance as unknown as Record<string, unknown>,
        ef,
        ciphertext as Uint8Array,
      );
      (instance as any)[name] = plaintext;
      pending.delete(name);
      lazyOriginalBindings.get(instance)?.delete(name);
      if (!pending.size) {
        lazyPendingCiphertext.delete(instance);
        lazyOriginalBindings.delete(instance);
      }
      return plaintext;
    }

    const provider = this.getEncryptionProvider();
    if (!provider) {
      throw new Error(
        `Encryption provider is not configured for entity ${this.entityClass.name} but lazy @YdbEncrypted fields exist`,
      );
    }

    const aadFields: Record<string, string> = {};
    for (const aadName of meta.aadFields) {
      const av = (instance as any)[aadName];
      if (av !== undefined && av !== null)
        aadFields[aadName] = this.canonicalKeyValue(aadName, av);
    }
    if (
      lazyOriginalBindings.get(instance)?.get(name) !==
      this.lazyBinding(meta, instance as Record<string, any>, ef)
    ) {
      throw new Error(
        `Cannot decrypt lazy field "${name}" after changing its primary key or AAD. Restore the original binding first.`,
      );
    }

    const plaintext = await this.decryptWithAadFallback(
      provider,
      ciphertext as Uint8Array,
      ef.aadOverride,
      meta.aadFields,
      (name) => (instance as any)[name],
      {
        entityName: this.entityClass.name,
        tableName: meta.tableName,
        fieldName: name,
        primaryKeyValue: this.pkValueForContext(
          meta,
          instance as Record<string, any>,
        ),
        aadFields,
      },
    );

    (instance as any)[name] = plaintext;
    pending.delete(name);
    lazyOriginalBindings.get(instance)?.delete(name);
    if (!pending.size) {
      lazyPendingCiphertext.delete(instance);
      lazyOriginalBindings.delete(instance);
    }
    return plaintext;
  }

  /**
   * Decrypts all lazy fields of an instance. Idempotent.
   */
  async decryptLazyFields(instance: T): Promise<T> {
    const meta = this.getMeta();
    const pending = lazyPendingCiphertext.get(instance);
    if (!pending) return instance;
    const names = meta.encryptedFields
      .filter((ef) => ef.lazy && pending.has(ef.propertyKey))
      .map((ef) => ef.propertyKey);
    await Promise.all(names.map((name) => this.decryptField(instance, name)));
    return instance;
  }

  /**
   * Fires afterFind on the given instances (in post-order of a nested eager
   * path #16). Intermediate-level instances were already hydrated with
   * `afterFind: false`, so firing here happens exactly once.
   */
  async fireAfterFind(instances: object[]): Promise<void> {
    if (!getLifecycleHooks(this.entityClass).afterFind.length) return;
    for (const inst of instances) {
      await this.callHooks('afterFind', inst as any);
    }
  }

  // ---- Relations helpers (delegated to YdbEntityRelations at repository level) ----

  /**
   * Batch load by an IN (...) column. Used by the relations module.
   *
   * Guards (#86):
   * - an empty value list returns an empty result WITHOUT executing SQL
   *   (previously an invalid `WHERE col IN ()` was sent);
   * - duplicate values are removed before building the IN (...) — they only
   *   bloated the parameter list without changing the result;
   * - more values than MAX_IN_CLAUSE_VALUES are split into several chunks
   *   (YDB limits on query text/parameter count), and results are merged in
   *   chunk order without duplicate rows (by PK).
   *
   * `hydration.afterFind` (default true): when false, hydrated instances do NOT
   * receive afterFind immediately — it is deferred for the post-order of a
   * nested eager path (#16).
   */
  async fetchByColumnIn(
    column: string,
    values: any[],
    options?: QueryOptions,
    hydration?: { afterFind?: boolean },
  ): Promise<T[]> {
    const exec = this.getExecutor(options?.trx);
    const meta = this.getMeta();
    const columnType = getEntityDbSchema(meta)[column];
    if (!columnType) {
      throw new Error(
        `No schema for join column "${column}" on entity ${this.entityClass.name}`,
      );
    }

    const uniqueValues = dedupeInValues(values);
    if (!uniqueValues.length) return [];

    // PK used to deduplicate results across chunks.
    const pkFields = this.getPkFields(meta);
    const dbSchema = getEntityDbSchema(meta);
    const physicalPkKey = (row: Record<string, any>): string => {
      const values = pkFields.map((field) => row[field]);
      if (values.some((value) => value === undefined || value === null)) {
        return valueIdentityKey(values);
      }
      return valueIdentityKey(
        pkFields.map((field, index) =>
          canonicalStoredValue(dbSchema[field], values[index]),
        ),
      );
    };

    const result: T[] = [];
    const seenPks = new Set<string>();

    for (const chunk of chunkInValues(uniqueValues)) {
      const inParams = chunk.map((_, i) => `$p${i}`).join(', ');
      const selectClause = this.buildDefaultSelect(meta);
      const sql = `SELECT ${selectClause} FROM ${quoteIdentifier(meta.tableName)} WHERE ${quoteIdentifier(column)} IN (${inParams})`;

      const query = exec([sql] as unknown as TemplateStringsArray);
      chunk.forEach((value, i) => {
        query.parameter(`p${i}`, mapToYdb(columnType, value, column));
      });

      const rows = await this.executeQuery<Record<string, any>[][]>(
        query,
        options,
      );

      // Deduplicate RAW rows before hydration: the canonical full physical
      // tuple is computed from database values, independent of hooks or
      // reconstructed instances.
      const rawRows = rows[0] ?? [];
      const uniqueRows: Record<string, any>[] = [];
      for (const row of rawRows) {
        const key = physicalPkKey(row);
        if (seenPks.has(key)) continue;
        seenPks.add(key);
        uniqueRows.push(row);
      }

      // Internal batch fetch of relations: no nested eager loading — the depth
      // of the target's own eager relations stays 1 (as before #83), otherwise
      // cyclic relations would recurse. afterFind is mandatory for related
      // entities (issue #83), but for intermediate levels of a nested eager
      // path (#16) it can be deferred via hydration.
      const hydrated = await this.hydrate(uniqueRows, options, {
        eager: false,
        afterFind: hydration?.afterFind ?? true,
      });
      result.push(...hydrated);
    }

    return result;
  }

  /**
   * Batch load by a composite (or single-column) tuple list. Used by the
   * relations runtime and composite related filters.
   *
   * Empty input yields no SQL. Tuples are deduplicated by canonical value and
   * split into bounded chunks (`components × identities` stays within the
   * parameter/SQL budgets), so a large identity set never produces one query.
   */
  async fetchByJoinTuples(
    columns: readonly { name: string; type: YdbPrimitive }[],
    tuples: readonly (readonly unknown[])[],
    options?: QueryOptions,
    hydration?: { afterFind?: boolean },
  ): Promise<T[]> {
    if (!columns.length || !tuples.length) return [];
    if (columns.length === 1) {
      return this.fetchByColumnIn(
        columns[0].name,
        tuples.map((tuple) => tuple[0]),
        options,
        hydration,
      );
    }

    const deduped: Array<readonly unknown[]> = [];
    const seenTuples = new Set<string>();
    for (const tuple of tuples) {
      if (tuple.length !== columns.length) {
        throw new Error(
          `Composite relation tuple for ${this.entityClass.name} has ${tuple.length} component(s), expected ${columns.length}`,
        );
      }
      // Deduplicate on the STORED identity of each component: Uuid case,
      // Bytes value equality, Date and enum ordinals must collapse, otherwise
      // equivalent tuples produce duplicate OR groups and parameters.
      const key = valueIdentityKey(
        tuple.map((value, index) =>
          canonicalStoredValue(columns[index].type, value),
        ),
      );
      if (!seenTuples.has(key)) {
        seenTuples.add(key);
        deduped.push(tuple);
      }
    }

    const paramBudget = Math.max(
      1,
      Math.floor(MAX_IN_CLAUSE_VALUES / columns.length),
    );
    const sqlBudget = Math.max(1, Math.floor(6000 / (columns.length * 32)));
    const chunkSize = Math.min(
      RELATION_COMPOSITE_FETCH_CHUNK,
      paramBudget,
      sqlBudget,
    );

    const result: T[] = [];
    const seen = new Set<string>();

    for (const chunk of chunkInValues(deduped, chunkSize)) {
      const predicates = chunk.map(
        (_, row) =>
          `(${columns
            .map(
              (column, component) =>
                `${quoteIdentifier(column.name)} = $p${row}_${component}`,
            )
            .join(' AND ')})`,
      );
      const sql =
        `SELECT ${this.buildDefaultSelect(this.getMeta())} FROM ${quoteIdentifier(this.getMeta().tableName)} ` +
        `WHERE ${predicates.join(' OR ')}`;
      const query = this.getExecutor(options?.trx)([
        sql,
      ] as unknown as TemplateStringsArray);
      chunk.forEach((tuple, row) => {
        tuple.forEach((value, component) => {
          const column = columns[component];
          query.parameter(
            `p${row}_${component}`,
            mapToYdb(column.type, value, column.name),
          );
        });
      });

      const rows = await this.executeQuery<Record<string, any>[][]>(
        query,
        options,
      );
      const hydrated = await this.hydrate(rows[0] ?? [], options, {
        eager: false,
        afterFind: hydration?.afterFind ?? true,
      });
      for (const entity of hydrated) {
        const key = physicalTupleKey(
          this.entityClass,
          entity as Record<string, any>,
        );
        if (key !== undefined && seen.has(key)) continue;
        if (key !== undefined) seen.add(key);
        result.push(entity);
      }
    }

    return result;
  }

  private async loadEagerRelations(
    items: T[],
    options?: QueryOptions,
    hydrationContext?: HydrationContext,
  ): Promise<void> {
    if (!items.length) return;

    const eager = getEagerRelations(this.entityClass);
    if (!eager.length) return;

    const relations = new (
      await import('../relations/entity-relations.js')
    ).YdbEntityRelations(this.entityClass, this.executor, {
      encryptionProvider: this.options.encryptionProvider,
      blindIndexProvider: this.options.blindIndexProvider,
      hydrationContext,
    });
    await relations.loadEagerRelations(items, options);
  }
}

/** Returns whether the column is a synthetic blind index ({field}_bi) */
export function isSyntheticColumn(
  meta: YdbEntityMetadata,
  key: string,
): boolean {
  if (isReservedEncryptionColumn(key)) return true;
  return (
    key.endsWith(BLIND_INDEX_SUFFIX) &&
    meta.encryptedFields.some(
      (ef) => ef.blindIndex && blindIndexColumnName(ef.propertyKey) === key,
    )
  );
}

/**
 * Backward-compatible alias of the canonical PK key: the implementation moved
 * to core/value-identity.ts (#174) and was generalized to valueIdentityKey.
 */
export { valueIdentityKey as pkIdentityKey } from '../core/value-identity.js';
