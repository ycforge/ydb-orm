/**
 * ydb-orm — TypeORM-like ORM for YDB (Yandex Database).
 * Public API of the library.
 */

// Core types and interfaces
export { YdbQueryError } from './core/query-error.js';
export type { YdbQueryErrorCode } from './core/query-error.js';
export type { YdbExpression, ExpressionNode } from './query/expression.js';
export { isYdbExpression } from './query/expression.js';
export type { FindOptions } from './core/query-options.js';
export type { YdbPrimitive, Uuid, Utf8 } from './core/types.js';
export type {
  YdbModuleOptions,
  YdbQuery,
  YdbExecutor,
  YdbIsolationLevel,
  YdbTransactionOptions,
  YdbTransactionHandle,
  YdbServerTimeExecutor,
  YdbTransactionsSettings,
  QueryOptions,
  QueryLogger,
  QueryLogEntry,
} from './core/interfaces.js';
export { mapToYdb } from './core/mapper.js';
export { quoteIdentifier, validateIdentifier } from './core/sql-utils.js';
export {
  INVALID_TABLE_PREFIX,
  TablePrefixError,
  validateTablePrefix,
  resolveEffectiveTableName,
  resolveEntityTableMetadata,
} from './core/table-names.js';
export type { MigrationTableNames } from './migrations/migration-table-names.js';
export {
  ConsoleQueryLogger,
  wrapExecutorWithLogging,
  getExecutorLogger,
  resolveExecutorLogger,
} from './core/query-logger.js';
export type {
  YdbLogParamValues,
  YdbLoggingOptions,
} from './core/query-logger.js';

// Decorators
export { YdbEntity } from './decorators/entity.decorator.js';
export type { YdbEntityOptions } from './decorators/entity.decorator.js';
export { YdbColumn, YdbPrimaryColumn } from './decorators/column.decorator.js';
export {
  BLIND_INDEX_SUFFIX,
  blindIndexColumnName,
  YdbEncrypted,
  YdbSecurityAAD,
} from './decorators/encryption.decorator.js';
export type { YdbEncryptedOptions } from './decorators/encryption.decorator.js';
export {
  OneToMany,
  ManyToOne,
  OneToOne,
  ManyToMany,
  JoinTable,
  getYdbRelationsMetadata,
  getYdbJoinTableMetadata,
  getManyToManyJoinTables,
  resolveRelationJoinColumn,
  resolvePhysicalPrimaryKey,
} from './decorators/relation.decorators.js';
export type {
  RelationMetadata,
  RelationType,
  JoinTableMetadata,
  ManyToManyJoinTable,
  JoinColumnResolutionContext,
  YdbShadowManyToOneOptions,
  YdbOneToManyInverseOptions,
} from './decorators/relation.decorators.js';
export {
  relationJoinColumnName,
  resolveRelationJoin,
  getEntityJoinModel,
  getShadowJoinColumns,
  getPhysicalPrimaryKeys,
} from './relations/relation-join-columns.js';
export type {
  YdbRelationJoinColumn,
  ResolvedRelationJoin,
  EntityJoinModel,
} from './relations/relation-join-columns.js';
export {
  YdbRelationError,
  RELATION_ERROR_CODES,
} from './core/relation-error.js';
export type { YdbRelationErrorCode } from './core/relation-error.js';

// Explicit physical primary-key order and PK introspection (#300)
export {
  YdbPrimaryKeyError,
  PRIMARY_KEY_ERROR_CODES,
} from './core/primary-key-error.js';
export type { YdbPrimaryKeyErrorCode } from './core/primary-key-error.js';
export {
  getEntityPrimaryKeyColumns,
  describeEntityPrimaryKey,
} from './metadata/entity-primary-key.js';
export type {
  YdbPrimaryKeyColumn,
  YdbPrimaryKeyColumnSource,
  YdbEntityPrimaryKey,
} from './metadata/entity-primary-key.js';
export { canonicalStoredValue } from './core/canonical-value.js';
export type { ShadowValues } from './persistence/relation-shadow-store.js';
export { EagerLoad, getEagerRelations } from './decorators/eager.decorator.js';
export {
  YdbCache,
  getYdbCacheOptions,
  YDB_CACHE_KEY,
} from './decorators/cache.decorator.js';
export type { YdbCacheOptions } from './decorators/cache.decorator.js';
export {
  InMemoryQueryCache,
  buildQueryCacheKey,
  buildQueryCacheTags,
  assertValidCacheTtl,
} from './core/query-cache.js';
export type {
  YdbQueryCacheProvider,
  YdbQueryCacheEntry,
  QueryCacheOption,
} from './core/query-cache.js';
export {
  queueCacheEvict,
  flushCacheEvictsForContext,
  discardCacheEvictsForContext,
} from './core/cache-tx.js';
export type { PendingCacheEvict } from './core/cache-tx.js';
export { YDB_CACHE_PROVIDER } from './core/cache-provider.token.js';
export { YdbJson, getJsonColumns } from './decorators/json.decorator.js';
export {
  YdbCreateDateColumn,
  YdbUpdateDateColumn,
} from './decorators/timestamp.decorator.js';
export {
  YdbIndex,
  getYdbIndexesMetadata,
  resolveIndexName,
} from './decorators/index.decorator.js';
export type {
  YdbIndexMetadata,
  YdbIndexOptions,
} from './decorators/index.decorator.js';
export { YdbEnum, getYdbEnumMetadata } from './decorators/enum.decorator.js';
export type { YdbEnumMeta } from './decorators/enum.decorator.js';
export { YdbTtl, getYdbTtlMetadata } from './decorators/ttl.decorator.js';
export {
  isoDurationToSeconds,
  secondsToIsoDuration,
} from './decorators/ttl.decorator.js';
export type {
  YdbTtlOptions,
  YdbTtlMetadata,
  YdbTtlUnit,
} from './decorators/ttl.decorator.js';
export {
  BeforeInsert,
  AfterInsert,
  BeforeUpdate,
  AfterFind,
  BeforeRemove,
  getLifecycleHooks,
} from './decorators/lifecycle.decorator.js';
export type { LifecycleHooks } from './decorators/lifecycle.decorator.js';

// Write expressions (#320)
export { now, interval, add, inc, setNull } from './query/expression.js';
export type { YdbWriteInput } from './persistence/write-expressions.js';

// WHERE/SELECT expressions (#327)
export { cast, coalesce, lte, gte, eq, cmp } from './query/expression.js';
export type { CompareOp } from './query/expression.js';

// Aggregates (#321)
export { sum, min, max, avg, count } from './query/aggregate.js';
export type { AggregateFn } from './query/aggregate.js';

// Keyset pagination (#325)
export type { KeysetPage, KeysetOptions } from './query/keyset.js';

// Conditional update (#322)
export { YdbUpdateBuilder } from './persistence/update-where.js';
export type { UpdateWhereResult } from './persistence/update-where.js';

// Batch conflicts (#323)
export type {
  PkTuple,
  InsertManyConflictOptions,
  InsertManyConflictResult,
} from './persistence/insert-conflict.js';

// Active Record
export { YdbBaseEntity } from './entity/base-entity.js';
export { YdbQueryBuilder } from './query/query-builder.js';
export type { BuiltQuery, OrderDirection } from './query/query-builder.js';
export {
  DEFAULT_RETRIEVE_LIMIT,
  MAX_RETRIEVE_LIMIT,
} from './query/query-builder.js';
export {
  MAX_IN_CLAUSE_VALUES,
  chunkInValues,
  dedupeInValues,
  resolveRetrieveLimit,
  resolveRetrieveOffset,
} from './core/query-limits.js';
export { executeYdbQuery } from './core/execute-query.js';

// Retry policy by error type (#27)
export {
  runWithRetry,
  computeRetryDelayMs,
  classifyYdbError,
  isTransientYdbError,
  validateYdbRetryPolicyOptions,
  resolveYdbRetryPolicy,
  TRANSIENT_YDB_STATUSES,
  DEFAULT_YDB_RETRY_POLICY_OPTIONS,
} from './core/retry.js';
export { withRetryPolicy } from './core/retry-executor.js';
export type {
  YdbRetryPolicyOptions,
  YdbRetryPolicyInput,
  YdbResolvedRetryPolicy,
  YdbRetryAttemptContext,
  YdbErrorKind,
  YdbRetrySleepFn,
  YdbRetryRng,
} from './core/retry.js';

// Repositories / EntityManager (DI variant over Active Record)
export {
  YdbRepository,
  YdbEntityManager,
  getOrCreateRepository,
} from './repository/index.js';
export type { YdbEntityConstructor } from './repository/index.js';

// Persistence / Relations (new ORM core)
export { YdbEntityPersistence } from './persistence/index.js';
export { YdbEntityRelations } from './relations/index.js';
export type { PersistenceDeps } from './persistence/index.js';
export type { RelationsDeps } from './relations/index.js';

// Encryption
export type {
  YdbEncryptionProvider,
  YdbBlindIndexProvider,
  YdbEncryptionContext,
} from './encryption/ydb-encryption-provider.interface.js';
export {
  buildAad,
  serializeAadV2,
  serializeAadLegacy,
  DEFAULT_AAD_FORMAT,
} from './encryption/aad.js';
export type { AadFormat } from './encryption/aad.js';

// Envelope encryption (MEK → TEK → EEK): configuration, provider contracts,
// tenant metadata and the error taxonomy. Production crypto providers live in
// @ycforge/orm-security-providers; the core only defines the contracts.
export {
  DEFAULT_ENCRYPTION_AUDIT_TABLE,
  DEFAULT_ENCRYPTION_JOB_TABLE,
} from './encryption/config/ydb-encryption-options.js';
export type {
  YdbEekLifetime,
  YdbEncryptionMode,
  YdbEncryptionOptions,
  YdbEntityEncryptionOptions,
} from './encryption/config/ydb-encryption-options.js';
export type {
  YdbEntityKeyReference,
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from './encryption/envelope/references.js';
export type {
  YdbMasterGenerateWrappedKeyRequest,
  YdbMasterGenerateWrappedKeyResult,
  YdbMasterKeyProvider,
  YdbMasterUnwrapKeyRequest,
  YdbMasterWrapEntity,
  YdbMasterWrapKeyRequest,
  YdbMasterWrapKeyResult,
  YdbMasterWrapTenant,
  YdbMasterWrappedChild,
} from './encryption/providers/master-key-provider.interface.js';
export type {
  YdbDataCryptoProvider,
  YdbDataDecryptRequest,
  YdbDataEncryptRequest,
  YdbDataEncryptResult,
  YdbDataKeyRef,
  YdbDataUnwrapKeyRequest,
  YdbDataWrapKeyRequest,
  YdbDataWrapKeyResult,
} from './encryption/providers/data-crypto-provider.interface.js';
export type { YdbEnvelopeBlindIndexProvider } from './encryption/providers/blind-index-provider.interface.js';
export { YdbEncryptionProviderError } from './encryption/providers/provider-errors.js';
export type { YdbCryptoProviderErrorCode } from './encryption/providers/provider-errors.js';
export { buildEncryptionProviderRegistry } from './encryption/providers/provider-registry.js';
export type {
  YdbEncryptionProviderRegistry,
  YdbEncryptionProviderRole,
} from './encryption/providers/provider-registry.js';
export {
  ENCRYPTION_ERROR_CODES,
  YdbEncryptionError,
} from './encryption/errors.js';
export type { YdbEncryptionErrorCode } from './encryption/errors.js';
export { resolveEffectiveEncryptionConfig } from './encryption/config/effective-config.js';
export type {
  ResolvedEntityEncryptionConfig,
  ResolvedTenantBinding,
  ResolvedTenantBindingColumnsItem,
} from './encryption/config/effective-config.js';
export {
  YdbEncryption,
  getEntityEncryptionOptions,
} from './encryption/decorators/entity-encryption.decorator.js';
export {
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbTenant,
  YdbTenantEntity,
  YdbTenantKey,
} from './encryption/metadata/tenant-decorators.js';
export type {
  YdbExtendedTenantOptions,
  YdbExtendedTenantPkEntry,
  YdbTenantBindingEntry,
  YdbTenantBindingEntryNavigation,
  YdbTenantBindingEntryScalar,
  YdbTenantEntityOptions,
  YdbTenantOptions,
} from './encryption/metadata/tenant-decorators.js';
export {
  getReferencedTenantDescriptors,
  getTenantDescriptor,
} from './encryption/metadata/tenant-metadata.js';
export type {
  YdbTenantDescriptor,
  YdbTenantDescriptorClass,
  YdbTenantDescriptorPrimaryKey,
} from './encryption/metadata/tenant-metadata.js';
export { resolveTenantBinding } from './encryption/metadata/tenant-binding.js';
export { ENVELOPE_FORMAT } from './encryption/envelope/types.js';
export type {
  YdbEnvelopeEek,
  YdbEnvelopeEekWrapping,
  YdbEnvelopeFieldEntry,
  YdbEnvelopeFieldKey,
  YdbEnvelopeFieldKeyEek,
  YdbEnvelopeFieldKeyTek,
  YdbEnvelopeFormat,
  YdbEnvelopeTenant,
  YdbEnvelopeV1,
} from './encryption/envelope/types.js';
export {
  ENCRYPTION_COLUMN_PREFIX,
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
  isEncryptionSyntheticColumn,
  isReservedEncryptionColumn,
} from './encryption/envelope/columns.js';
export {
  MAX_ENVELOPE_BYTES,
  canonicalJson,
  parseCanonicalJson,
} from './encryption/envelope/canonical-json.js';
export type { CanonicalJsonValue } from './encryption/envelope/canonical-json.js';
export {
  decodeBase64,
  decodeEnvelope,
  encodeBase64,
  encodeEnvelope,
} from './encryption/envelope/codec.js';
export type { YdbEnvelopeDecodeOptions } from './encryption/envelope/codec.js';
export {
  ENCRYPTION_BINDING_VERSION,
  encodeBindingComponents,
  encodeEekParentReference,
  encodeEekWrapBinding,
  encodeFieldBinding,
  encodeTekWrapBinding,
} from './encryption/envelope/binding.js';
export type {
  YdbEekWrapBindingInput,
  YdbEekWrapParent,
  YdbFieldBindingInput,
  YdbFieldBindingKey,
  YdbTekWrapBindingInput,
} from './encryption/envelope/binding.js';
export {
  YdbTekKeyCache,
  buildTekCacheKey,
} from './encryption/keys/key-cache.js';
export type {
  YdbTekCacheKey,
  YdbTekCachePurgeReference,
  YdbTekKeyCacheOptions,
} from './encryption/keys/key-cache.js';
export { YdbTekStore } from './encryption/keys/tek-store.js';
export type {
  TekCachePurger,
  TekStateRow,
  TekVersionRow,
  YdbTekStoreDeps,
} from './encryption/keys/tek-store.js';
export { YdbKeyService } from './encryption/keys/key-service.js';
export type { YdbKeyServiceDeps } from './encryption/keys/key-service.js';
export {
  TEK_STATE_VERSION,
  TEK_VERSION_COLUMN,
  buildTekExpectedTableSchema,
} from './encryption/keys/tek-schema.js';
export { buildJobExpectedTableSchema } from './encryption/keys/job-schema.js';
export { buildAuditExpectedTableSchema } from './encryption/keys/audit-schema.js';
export {
  buildEncryptionExpectedSchemas,
  buildEntityEnvelopeColumns,
  isEntityEnrolledForSchema,
} from './encryption/schema/encryption-schema.js';
export type { YdbEncryptionSchemaOptions } from './encryption/schema/encryption-schema.js';
export {
  getStoredEnvelopeState,
  setStoredEnvelopeState,
  clearStoredEnvelopeState,
} from './encryption/read/envelope-state.js';
export type { StoredEnvelopeState } from './encryption/read/envelope-state.js';
export { RETIRED_EEK_FORMAT } from './encryption/escrow/retired-eek.js';
export type {
  YdbRetiredEekRecord,
  YdbRetiredEekSink,
} from './encryption/escrow/retired-eek.js';
export {
  RETIRED_EEK_EXPORT_ID_PREFIX,
  RETIRED_EEK_FILE_MODE,
  YdbArchivalEscrowSink,
  YdbJsonlRetiredEekSink,
  assertRetiredEekRecord,
  buildRetiredEekRecord,
  nodeRetiredEekFilePort,
  parseRetiredEekExportId,
  parseRetiredEekRecordLine,
  retiredEekExportId,
  retiredEekExportIdForParent,
  retiredEekParentReferenceJson,
  retiredEekRecordLine,
  rewrapRetiredEekForArchival,
} from './encryption/escrow/jsonl-sink.js';
export type {
  YdbArchivalEscrowSinkOptions,
  YdbArchivalRewrapOptions,
  YdbJsonlRetiredEekSinkOptions,
  YdbRetiredEekExportIdInput,
  YdbRetiredEekFileHandle,
  YdbRetiredEekFilePort,
  YdbRetiredEekRecordInput,
} from './encryption/escrow/jsonl-sink.js';
export {
  parseExportedEekRecords,
  recoverWithExportedEek,
} from './encryption/escrow/recovery.js';
export type {
  YdbExportedEekRecoveryDeps,
  YdbExportedEekRecoveryInput,
  YdbExportedEekRecoveryResult,
  YdbExportedEekRecoveryRow,
} from './encryption/escrow/recovery.js';
export type {
  YdbEscrowReadKeyAccess,
  YdbEscrowUnwrapDeps,
} from './encryption/escrow/unwrap.js';
export type {
  YdbCreateMissingTekInput,
  YdbDestroyTekInput,
  YdbDestroyTekResult,
  YdbEncryptionInitOptions,
  YdbEncryptionInitResult,
  YdbEncryptionJobHandle,
  YdbEncryptionJobKind,
  YdbEncryptionJobRunResult,
  YdbEncryptionJobState,
  YdbEncryptionJobStatus,
  YdbEncryptionVerification,
  YdbEscrowOptions,
  YdbMoveTenantInput,
  YdbResetJobLeasesInput,
  YdbResetJobLeasesResult,
  YdbRewrapMekInput,
  YdbRotateEekInput,
  YdbRotateTekInput,
  YdbTekReferenceInput,
  YdbTekRotationStrategy,
  YdbTenantIdentity,
  YdbTenantIdentityInput,
  YdbTenantKeyspaceRef,
} from './encryption/jobs/job-types.js';
export {
  YdbEncryptionManager,
  attachEncryptionManager,
  createEncryptionManager,
  getEncryptionManager,
  assertStreamIdentityBudget,
  DEFAULT_STREAM_IDENTITY_BUDGET,
} from './encryption/runtime/ydb-encryption-manager.js';
export {
  BUILT_IN_ROTATION_JOB_KINDS,
  createEncryptionRotationStrategies,
} from './encryption/rotate/rotation-strategies.js';
export type {
  YdbEncryptionEntityStatus,
  YdbEncryptionKeyVersionStatus,
  YdbEncryptionKeyspaceStatus,
  YdbEncryptionManagerDeps,
  YdbEncryptionManagerFactoryOptions,
  YdbEncryptionManagerOptions,
  YdbEncryptionMigrationCount,
  YdbEncryptionRotationStrategies,
  YdbEncryptionSchemaInspector,
  YdbEncryptionStatus,
  YdbEncryptionStatusQuery,
  YdbEncryptionStrategy,
  YdbEncryptionStrategyContext,
  YdbEncryptionStrategyExecutionRequest,
  YdbEncryptionStrategyJobPreparation,
  YdbEncryptionStrategyPlan,
  YdbEncryptionStrategyRequest,
  YdbEncryptionVerifyQuery,
  YdbEncryptionVerifyReport,
} from './encryption/runtime/ydb-encryption-manager.js';

// Test encryption stub moved to a separate package
// @ycforge/js-dev-tools (see README). Ready-to-use KMS/HMAC providers —
// in @ycforge/orm-security-providers.

// Validation
export type {
  YdbValidationProvider,
  YdbValidationOptions,
  YdbValidationContext,
  YdbValidationIssue,
  YdbValidationErrorItem,
} from './validation/ydb-validate.interface.js';
export { ClassValidatorProvider } from './validation/ydb-validate.provider.js';
export {
  YdbEntityValidationError,
  normalizeValidationIssues,
} from './validation/validation-error.js';

// Metadata and entity registry
export { getYdbEntityMetadata } from './metadata/entity-metadata.js';
export {
  validateEntityMetadata,
  validateEntityMetadataIssues,
  validationIssueToMessage,
  validationIssuesToMessages,
} from './metadata/validate-entity.js';
export {
  validateYdbTtlAgainstSchema,
  YDB_TTL_KEY,
} from './decorators/ttl.decorator.js';
export type {
  EntityValidationContext,
  EntityValidationIssue,
  EntityValidationSeverity,
} from './metadata/validate-entity.js';
export type {
  YdbEntityMetadata,
  EncryptedFieldMeta,
} from './metadata/entity-metadata.js';
export {
  registerYdbEntity,
  getRegisteredYdbEntities,
} from './metadata/entity-registry.js';

// YQL identifier formatting and structured DDL rendering.
export {
  formatYqlIdentifier,
  quoteYqlIdentifier,
} from './core/yql-identifiers.js';
export {
  formatDdlStatement,
  formatDropTableYql,
  formatTtlWithClause,
  type YqlDdlStatement,
} from './schema/yql-ddl.js';

// Schema sync
export {
  YdbSchemaSyncer,
  buildExpectedTableSchema,
  buildExpectedSchemas,
  ensureTable,
  generateCreateTableYql,
  generateTtlWithClause,
  generateAddColumnsYql,
  generateAddIndexYql,
  generateDropIndexYql,
  generateSetTtlYql,
  generateResetTtlYql,
  checkTableSchema,
} from './schema/schema-sync.js';
export type {
  ExpectedIndex,
  ExpectedTableSchema,
  YdbTableDescription,
  YdbTableTtl,
  SchemaCheckResult,
  YdbSchemaIssue,
} from './schema/schema-sync.js';

// Transactions
export { YdbTransactionManager } from './transaction/transaction.manager.js';
export type { RunInTransactionOptions } from './transaction/transaction.manager.js';
export { getNativeTransaction } from './core/native-transaction.js';
export type { YdbNativeTransaction } from './core/native-transaction.js';
export {
  configureTransactionContext,
  getActiveTransaction,
} from './transaction/transaction-context.js';
export type { ActiveTransactionContext } from './transaction/transaction-context.js';

// Migrations
export type {
  YdbMigration,
  YdbMigrationClass,
} from './migrations/migration.interface.js';
export { executeSql } from './migrations/migration.interface.js';
export { ddl, step, tx } from './migrations/migration-steps.js';
export type {
  YdbMigrationDdlAction,
  YdbMigrationDdlOptions,
  YdbMigrationStep,
  YdbMigrationStepAction,
  YdbMigrationTxAction,
  YdbMigrationTxContext,
  YdbStepMigrationDefinition,
} from './migrations/migration-steps.js';
export {
  YdbMigrationError,
  YDB_MIGRATION_DDL_ERROR_CODES,
} from './migrations/migration-errors.js';
export type {
  YdbMigrationDdlErrorCode,
  YdbMigrationErrorCode,
  DdlStatementSpan,
} from './migrations/migration-errors.js';
export {
  classifyMigrationStepError,
  NOT_APPLIED_YDB_STATUS_CODES,
} from './migrations/migration-step-outcome.js';
export type { MigrationStepOutcome } from './migrations/migration-step-outcome.js';
export {
  YdbMigrationRunner,
  MIGRATIONS_TABLE,
  MIGRATION_STEPS_TABLE,
} from './migrations/migration-runner.js';
export { resolveMigrationTableNames } from './migrations/migration-table-names.js';
export type {
  AppliedMigration,
  MigrationRecordKind,
  MigrationRecordState,
  MigrationStepRecord,
  YdbMigrationStatus,
  YdbMigrationStepDirection,
  YdbMigrationStepState,
} from './migrations/migration-runner.js';
export { loadMigrationsFromDir } from './migrations/migration-loader.js';
export {
  evaluateMigrationCheck,
  migrationStateExitCode,
  MIGRATION_STATE_EXIT_CODES,
} from './migrations/migration-check.js';
export type {
  MigrationCheckState,
  MigrationCheckVerdict,
} from './migrations/migration-check.js';
export { readBookkeepingSnapshot } from './migrations/migration-bookkeeping.js';
export type {
  MigrationBookkeepingSnapshot,
  MigrationBookkeepingDeps,
  MigrationStepsSnapshot,
} from './migrations/migration-bookkeeping.js';
export { computeMigrationStatuses } from './migrations/migration-runner.js';
export {
  planMigration,
  renderMigrationFile,
  renderStepMigrationFile,
  renderMigrationModule,
  escapeTemplateLiteral,
} from './migrations/migration-generator.js';
export type {
  PlannedMigration,
  PlannedMigrationOperation,
} from './migrations/migration-generator.js';

// Connection without NestJS (CLI, scripts)
export {
  resolveCredentialsProvider,
  createDriver,
  createExecutor,
  validateYdbModuleOptions,
} from './core/driver.js';
export { configureEntities } from './core/standalone.js';
// Independent ORM configurations in one process (#199).
export {
  createOrmScope,
  getDefaultOrmScope,
  releaseOrmScope,
  releaseEntitiesFromScope,
  getEntityOrmScope,
  DEFAULT_ORM_SCOPE_NAME,
} from './core/orm-scope.js';
export type { YdbOrmScope } from './core/orm-scope.js';
export type { YdbCliConfig } from './cli/config.js';
// Entity generation without CLI (#24): programmatic entry for scripts/tools.
export type {
  YdbEntitySpec,
  YdbEntityColumnSpec,
  YdbEntityTtlSpec,
  YdbEnumStorage,
  CreatedFile,
} from './cli/generators.js';
export {
  createMigrationFile,
  createEntityFile,
  createEntityFileFromSpec,
  validateEntitySpec,
  renderEntityFile,
  buildDefaultEntitySpec,
  entityFilePath,
  ENTITY_CREATE_TYPES,
  toEnumMemberName,
} from './cli/generators.js';
export {
  runEntityCreateCommand,
  runEntityCreateWizard,
} from './cli/entity-wizard.js';
export type {
  EntityCreateCommandOptions,
  EntityCreateWizardOptions,
} from './cli/entity-wizard.js';
export { PromptCancelledError } from './cli/prompt.js';
// Encryption CLI dispatch without the binary (programmatic callers/tests).
export {
  runEncryptionCommand,
  readTenantIdentitiesFile,
  readTenantMovePairsFile,
  tenantsFileSourceId,
  entityDiscoverySourceId,
  openEscrowFile,
  discoverEntityTenants,
  CLI_DEFAULT_JOB_TABLE,
} from './cli/encryption-commands.js';
export type {
  CliEncryptionManager,
  EncryptionCommandDeps,
  EscrowFileOptions,
  EscrowSinkOpener,
  TenantDiscovery,
} from './cli/encryption-commands.js';
export {
  jobRunExitCode,
  mergeVerificationReports,
  filterStatusByJob,
  formatEncryptionError,
  toCliJobRunReport,
  toCliJobStatus,
  toCliStatusReport,
} from './cli/encryption-output.js';
export type {
  CliJobIssue,
  CliJobRunReport,
  CliJobStatusReport,
  EncryptionIo,
  EncryptionJsonReport,
} from './cli/encryption-output.js';
export { cliFailure } from './cli/failure.js';
export type { CliFailureReport } from './cli/failure.js';
export {
  createDestroyPreflight,
  createKeyspaceFamilyLoader,
  DESTROY_COVERAGE_LIMITATIONS,
} from './cli/encryption-preflight.js';
export type {
  DestroyPreflight,
  DestroyPreflightInput,
  DestroyPreflightResult,
  EncryptionPreflightEnv,
  KeyspaceFamily,
  KeyspaceFamilyInput,
  KeyspaceFamilyLoader,
  KeyspaceFamilyVersion,
} from './cli/encryption-preflight.js';
// Metadata dump (#37): programmatic entry for external tools (#36 etc.).
export {
  buildMetadataDump,
  METADATA_DUMP_FORMAT,
  METADATA_DUMP_VERSION,
} from './cli/metadata-dump.js';
export type {
  MetadataDump,
  DumpedCachePolicy,
  DumpedEntity,
  DumpedColumn,
  DumpedIndex,
  DumpedTtl,
  DumpedEnum,
  DumpedEncryptedField,
  DumpedEntityEncryption,
  DumpedTenantDescriptor,
  DumpedRelation,
  DumpedRelationTarget,
  DumpedJoinTable,
  DumpedJoinTableRef,
} from './cli/metadata-dump.js';
// Mermaid ER diagram (#36): render on top of canonical metadata dump.
export { buildEntityDiagram, writeDiagramFile } from './cli/entity-diagram.js';

// Base credentials provider class from SDK (#96): type is re-exported
// so users can type their implementations without a direct
// dependency on @ydbjs/auth.
export type { CredentialsProvider } from '@ydbjs/auth';

// Topics: high-level facade and the raw SDK surface behind `topics.raw`.
export { YdbTopics } from './topic/ydb-topics.js';
export { YdbTopicSdkFacade } from './topic/sdk-facade.js';
export type {
  YdbTopicTxReader,
  YdbTopicTxWriter,
  YdbTopicOperationOptions,
  YdbTopicWriterOptions,
  YdbTopicReader,
  YdbTopicWriter,
} from './topic/sdk-facade.js';
export type {
  TopicReaderOptions,
  TopicReader,
  TopicTxReader,
} from '@ydbjs/topic/reader';
export type { TopicWriter, TopicTxWriter } from '@ydbjs/topic/writer';
export type { TopicMessage } from '@ydbjs/topic/message';

// Topic definition and codecs.
export { defineTopic, validateTopicValue } from './topic/topic-definition.js';
export type { YdbTopicDefinition } from './topic/topic-definition.js';
export { bytesCodec, jsonCodec, textCodec } from './topic/codec.js';
export type { YdbTopicCodec } from './topic/codec.js';

// Typed publishing (plain mode).
export type {
  PlainTopicWriter,
  YdbAutoEntry,
  YdbManualEntry,
  YdbPublishAggregate,
  YdbPublishOptionsBase,
  YdbPublishResult,
  YdbPublishStatus,
  YdbSequencing,
  YdbWriteExtra,
  YdbWriteTicket,
  YdbWriterOptionsBase,
  YdbWriterOptionsPlain,
  YdbStagedPublishResult,
} from './topic/publisher.js';

// Topic errors.
export {
  AsynchronousSchemaError,
  DuplicateSequenceNumberError,
  MissingSequenceNumberError,
  MixedSequencingError,
  ProducerOwnershipError,
  PublishAcknowledgementError,
  SchemaValidationError,
} from './topic/errors.js';

// Message group option (`message_group_id`): validation and deterministic errors.
export {
  assertMessageGroupOptions,
  TOPIC_MESSAGE_GROUP_ERROR_CODES,
  TOPIC_MESSAGE_GROUP_MAX_LENGTH,
  TopicMessageGroupError,
} from './topic/message-group.js';
export type { TopicMessageGroupErrorCode } from './topic/message-group.js';

// Plain consumer.
export { TopicConsumerError } from './topic/consumer.js';
export type {
  YdbConsumeContext,
  YdbConsumeOptions,
  YdbConsumedMessage,
  YdbConsumerFailure,
  YdbConsumerHandle,
  YdbConsumerStats,
  YdbDecodedBatch,
  YdbInvalidMessage,
} from './topic/consumer.js';

// Transactional consumer: one transaction per delivery.
export {
  DEFAULT_TRANSACTIONAL_IDLE_BACKOFF_MS,
  DEFAULT_TRANSACTIONAL_TIMEOUT_MS,
  MAX_TRANSACTIONAL_BATCH_SIZE,
  validateTransactionalConsumeOptions,
} from './topic/transactional-consumer.js';
export type { YdbTransactionalConsumeOptions } from './topic/transactional-consumer.js';

export { rawJson, RawJson } from './core/json-value.js';

export { serverlessYdbOptions } from './core/serverless-options.js';
