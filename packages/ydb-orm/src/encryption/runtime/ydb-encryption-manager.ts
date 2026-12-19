import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getEntityRuntime } from '../../entity/entity-runtime.js';
import type { YdbExecutor } from '../../core/interfaces.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { resolveRetrieveLimit } from '../../core/query-limits.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import { toSafeCount } from '../../core/safe-count.js';
import { mapToYdb } from '../../core/mapper.js';
import { getDefaultOrmScope, type YdbOrmScope } from '../../core/orm-scope.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
} from '../../metadata/entity-metadata.js';
import { resolveEntityTableMetadata } from '../../core/table-names.js';
import {
  getPhysicalDbSchema,
  isEntityEnvelopeEnrolled,
} from '../../persistence/physical-columns.js';
import { getPhysicalPrimaryKeys } from '../../relations/relation-join-columns.js';
import {
  getYdbEnumMetadata,
  type YdbEnumMeta,
} from '../../decorators/enum.decorator.js';
import type { YdbPrimitive } from '../../core/types.js';
import { buildAad, DEFAULT_AAD_FORMAT } from '../aad.js';
import {
  buildEncryptionExpectedSchemas,
  type YdbEncryptionSchemaOptions,
} from '../schema/encryption-schema.js';
import {
  checkTableSchema,
  generateAddColumnsYql,
  generateCreateTableYql,
  type ExpectedTableSchema,
  type YdbTableDescription,
} from '../../schema/schema-sync.js';
import { createHash } from 'node:crypto';
import { YdbEncryptionError, isYdbEncryptionError } from '../errors.js';
import { isKnownEncryptionErrorCode } from '../error-codes.js';
import {
  isEnvelopeMode,
  type YdbEncryptionMode,
  type YdbEncryptionOptions,
} from '../config/ydb-encryption-options.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import {
  getReferencedTenantDescriptors,
  type YdbTenantDescriptor,
} from '../metadata/tenant-metadata.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../envelope/columns.js';
import { decodeEnvelope } from '../envelope/codec.js';
import type { YdbEnvelopeV1 } from '../envelope/types.js';
import {
  bindKeysetCursor,
  buildKeysetOrderBySql,
  buildKeysetWhereSql,
  encodeKeysetCheckpoint,
  keysetCursorParam,
  parseKeysetCheckpoint,
  resolveKeysetPageSize,
  type YdbKeysetColumn,
} from '../jobs/keyset.js';
import type {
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
  YdbTenantIdentity,
  YdbTenantIdentityInput,
  YdbTenantKeyspaceRef,
} from '../jobs/job-types.js';
import {
  assertRotationMode,
  jobWarnings,
  toJobStatus,
  type YdbEncryptionJobRow,
  type YdbJobBatchOutcome,
  type YdbJobStore,
} from '../jobs/job-store.js';
import {
  type YdbJobRunHandler,
  type YdbJobRunner,
} from '../jobs/job-runner.js';
import { parseVerificationProgress } from '../jobs/verification-state.js';
import {
  checkEnvelopeRow,
  YdbEnvelopeVerifier,
  type YdbEnvelopeExpectation,
} from '../jobs/verification.js';
import type { YdbTekStore } from '../keys/tek-store.js';
import type { YdbKeyService } from '../keys/key-service.js';
import type { YdbAuditStore } from '../keys/audit-store.js';
import {
  attachEncryptionRuntime,
  createEncryptionRuntime,
  getAttachedEncryptionRuntime,
  type LegacyEncryptionProviders,
  type YdbEncryptionRuntime,
} from './encryption-runtime.js';
import { YdbEnvelopeReader } from '../read/envelope-read.js';
import {
  clearStoredEnvelopeState,
  setStoredEnvelopeState,
} from '../read/envelope-state.js';
import { YdbTekStore as YdbTekStoreImpl } from '../keys/tek-store.js';
import { YdbKeyService as YdbKeyServiceImpl } from '../keys/key-service.js';
import { YdbAuditStore as YdbAuditStoreImpl } from '../keys/audit-store.js';
import { YdbJobStore as YdbJobStoreImpl } from '../jobs/job-store.js';
import { YdbJobRunner as YdbJobRunnerImpl } from '../jobs/job-runner.js';
import { createEncryptionRotationStrategies } from '../rotate/rotation-strategies.js';

/**
 * Programmatic encryption manager (design spec §19, contracts A.15 / I.8 /
 * K.1).
 *
 * The manager owns orchestration only: initialization, read-only status and
 * verification, TEK lifecycle guards and job registration. Row-rewriting work
 * is delegated to the injected `YdbEncryptionRotationStrategies` (WS4b2); when
 * no implementation is provided the rotation methods fail closed instead of
 * silently doing nothing. Nothing here schedules work — a job runs only when
 * the caller invokes `run()`.
 *
 * Diagnostics are metadata-only: no error message text from a provider is
 * copied into reports or errors, only a recognized code plus a fixed label.
 */

/** Read-only status filter (contract A.15). */
export interface YdbEncryptionStatusQuery {
  kind?: YdbEncryptionJobKind;
  state?: YdbEncryptionJobState;
  keyspace?: string;
  entity?: string;
  /** Default 100, capped at 1000. */
  limit?: number;
}

/** One TEK version of a keyspace as reported by `status()` (no key bytes). */
export interface YdbEncryptionKeyVersionStatus {
  /** Exact positive Int64 version (decimal string). */
  version: string;
  status: 'enabled' | 'disabled';
  mekProviderId: string;
  dataProviderId: string;
  keyFormatId: string;
}

/**
 * One TEK family of a keyspace. A tenant keyspace can hold several families
 * (one per tenant), so `tenantPk` identifies the family whenever it is known;
 * `name`/`keysTable` stay the keyspace-level public metadata.
 */
export interface YdbEncryptionKeyspaceStatus {
  name: string;
  keysTable: string;
  /** Canonical `pk:v1` of the tenant family, when the keys table has rows. */
  tenantPk?: string;
  tekId?: string;
  currentVersion?: string;
  latestVersion?: string;
  versions: YdbEncryptionKeyVersionStatus[];
  /**
   * Stable diagnostic codes: `KEY_STATE_MISSING`, `KEY_SCAN_TRUNCATED`,
   * `CURRENT_KEY_DISABLED`, `MEK_PROVIDER_NOT_REGISTERED`,
   * `DATA_PROVIDER_NOT_REGISTERED`. Absent when the family is healthy.
   */
  issues?: string[];
}

/** One configured entity as reported by `status()`. */
export interface YdbEncryptionEntityStatus {
  entityName: string;
  tableName: string;
  mode: string;
  eekLifetime: string;
  tenantBinding: string | null;
}

/** Legacy/envelope row split of one entity table (contract A.15). */
export interface YdbEncryptionMigrationCount {
  table: string;
  totalRows: number;
  legacyRows: number;
  envelopeRows: number;
}

/** Read-only encryption status report (contract A.15). */
export interface YdbEncryptionStatus {
  mode: YdbEncryptionMode;
  keyspaces: YdbEncryptionKeyspaceStatus[];
  entities: YdbEncryptionEntityStatus[];
  jobs: YdbEncryptionJobStatus[];
  migrationCounts: YdbEncryptionMigrationCount[];
}

/**
 * Read-only verification filter (contract A.15 + resumable scan extension).
 *
 * `checkpoint`/`maxBatches` make a large verification bounded and resumable:
 * one call scans at most `maxBatches` pages and returns the next checkpoint.
 */
export interface YdbEncryptionVerifyQuery {
  entity?: string;
  keyspace?: string;
  jobId?: string;
  /** Default 100, capped at 1000 rows per page. */
  batchSize?: number;
  /** Page budget of one call (default 10). */
  maxBatches?: number;
  /** Resume pointer from a previous call. */
  checkpoint?: string;
}

/** Verification report; counters cover the rows of this call. */
export interface YdbEncryptionVerifyReport extends YdbEncryptionVerification {
  /** True when every selected table was scanned to the end. */
  complete: boolean;
  /** Resume pointer while `complete` is false. */
  checkpoint?: string;
  /** Rows that could not be authenticated (legacy rows without envelope). */
  unverifiedRows: number;
}

/**
 * Minimal schema inspector used by `init()`. `YdbSchemaSyncer` satisfies it.
 * `init()` requires one: column-name probes cannot prove types or primary keys.
 */
export interface YdbEncryptionSchemaInspector {
  describeTable(tableName: string): Promise<YdbTableDescription | null>;
}

/**
 * Execution context handed to a strategy: the same wiring the manager owns, so
 * strategies never have to reconstruct providers or the registry.
 */
export interface YdbEncryptionStrategyContext {
  executor: YdbExecutor;
  runtime: YdbEncryptionRuntime;
  entities: readonly (typeof YdbBaseEntity)[];
  /** Exact-version TEK storage (rotation key state). */
  keyStore: YdbTekStore;
  /** Key materialization service (wrap/unwrap/EEK creation). */
  keyService: YdbKeyService;
  /** Job table access (progress/destination persistence helpers). */
  jobStore: YdbJobStore;
  /**
   * Sink attached to escrowed jobs (J.3). Resumed jobs have no call input, so
   * this is the resume-time attachment for a custom retired-EEK sink.
   */
  defaultEscrow?: YdbEscrowOptions;
}

/**
 * Optional pre-registration output of a strategy. The hook runs inside the
 * job-registration transaction (`contract I.5`), so target key state written
 * with `trx` commits atomically with the job row.
 */
export interface YdbEncryptionStrategyJobPreparation {
  /** Additional persisted `target_ref` members (e.g. target TEK version). */
  targetRef?: Record<string, unknown>;
  /** Additional persisted non-secret manifest metadata. */
  manifest?: Record<string, unknown>;
}

/** Request of the pre-registration strategy hook. */
export interface YdbEncryptionStrategyRequest<Input> {
  context: YdbEncryptionStrategyContext;
  input: Input;
  /** The job id being registered; use it for deterministic target metadata. */
  jobId: string;
  /** Registration transaction: all target key-state writes must use it. */
  trx: YdbExecutor;
}

/** Request of the run-time strategy hook. */
export interface YdbEncryptionStrategyExecutionRequest<Input> {
  context: YdbEncryptionStrategyContext;
  job: YdbEncryptionJobRow;
  /**
   * Original call input, when the handle was created by the same call. A job
   * resumed by id has no input; the strategy must then rebuild its work from
   * `job.targetRef` / `job.manifest` (populated by `prepareJob`).
   */
  input?: Input;
}

/** Everything the runner needs to execute one job. */
export interface YdbEncryptionStrategyPlan {
  /** Physical PK schema of the batch target (keyset + checkpoint validation). */
  checkpointColumns: readonly YdbKeysetColumn[];
  handler: YdbJobRunHandler;
  /**
   * Called once in the `run()` finally path (success, failure and abort), so
   * an escrow sink is always closed by the job that opened it (contract J.3).
   */
  finalize?(): void | Promise<void>;
}

/** One rotation/move strategy (implemented by WS4b2). */
export interface YdbEncryptionStrategy<Input> {
  /** Atomic target-state registration inside the job-creation transaction. */
  prepareJob?(
    request: YdbEncryptionStrategyRequest<Input>,
  ):
    | YdbEncryptionStrategyJobPreparation
    | undefined
    | Promise<YdbEncryptionStrategyJobPreparation | undefined>;
  /** Builds the batch handler for one job attempt. */
  createHandler(
    request: YdbEncryptionStrategyExecutionRequest<Input>,
  ): YdbEncryptionStrategyPlan | Promise<YdbEncryptionStrategyPlan>;
}

/** Injected rotation/move strategy set (WS4b2 provides the implementation). */
export interface YdbEncryptionRotationStrategies {
  rotateTek: YdbEncryptionStrategy<YdbRotateTekInput>;
  rewrapMek: YdbEncryptionStrategy<YdbRewrapMekInput>;
  rotateEek: YdbEncryptionStrategy<YdbRotateEekInput>;
  moveTenant: YdbEncryptionStrategy<YdbMoveTenantInput>;
}

/** Manager-level defaults applied to every operation. */
export interface YdbEncryptionManagerOptions {
  /** Audit/job actor prefix; default `sdk:manager`. */
  actor?: string;
  /** Default abort signal for manager operations. */
  signal?: AbortSignal;
  /** Job lease duration passed to the runner. */
  leaseMs?: number;
  /** Job heartbeat interval passed to the runner. */
  heartbeatMs?: number;
  /** Verification pages per `run()` (runner bound). */
  maxVerificationPages?: number;
  /**
   * Default escrow configuration for rotation jobs (J.3). A resumed job can
   * attach its custom sink here; a persisted output path is reopened
   * automatically. The sink is closed in the run's `finally` path.
   */
  escrow?: YdbEscrowOptions;
  /**
   * Maximum identities one streamed `createMissingTek` job keeps for duplicate
   * detection; exceeding it fails closed. Default
   * `DEFAULT_STREAM_IDENTITY_BUDGET`.
   */
  streamIdentityBudget?: number;
}

/** Default bounded duplicate-tracking budget of one streamed TEK-create job. */
export const DEFAULT_STREAM_IDENTITY_BUDGET = 100_000;

/**
 * Enforces the bounded duplicate-tracking budget of a streamed
 * `createMissingTek` job. Throws before the identity that would exceed the
 * budget is added, so a larger stream fails closed instead of growing memory
 * without limit.
 */
export function assertStreamIdentityBudget(size: number, budget: number): void {
  if (size <= budget) return;
  throw new YdbEncryptionError(
    'ENCRYPTION_JOB_STATE_INVALID',
    `createMissingTek stream exceeded the ${budget}-identity ` +
      'duplicate-tracking budget; split the tenant set into separate jobs',
  );
}

/** Explicit manager wiring (contract K.1). */
export interface YdbEncryptionManagerDeps {
  executor: YdbExecutor;
  runtime: YdbEncryptionRuntime;
  /** ORM scope owning the runtime (set by scope-owned construction). */
  scope?: YdbOrmScope;
  entities: readonly (typeof YdbBaseEntity)[];
  keyStore: YdbTekStore;
  keyService: YdbKeyService;
  jobStore: YdbJobStore;
  jobRunner: YdbJobRunner;
  /** Structural verifier exposed for strategies; `verify()` uses one combined scan. */
  verifier: YdbEnvelopeVerifier;
  /**
   * Audit sink exposed for orchestrator extensions. TEK lifecycle and job
   * transitions are audited atomically by the stores themselves.
   */
  audit?: YdbAuditStore;
  /** Rotation/move strategies; absence makes those methods fail closed. */
  strategies?: YdbEncryptionRotationStrategies;
  /** Authoritative schema inspector required by `init()`. */
  schemaInspector?: YdbEncryptionSchemaInspector;
  options?: YdbEncryptionManagerOptions;
}

/** One configured entity resolved for read-only scans. */
interface EntityTableInfo {
  entity: typeof YdbBaseEntity;
  meta: YdbEntityMetadata;
  config: ResolvedEntityEncryptionConfig;
  keysetColumns: YdbKeysetColumn[];
  tenantColumns: YdbKeysetColumn[];
  encryptedFields: string[];
  enrolled: boolean;
}

/** Row-level scope derived from a persisted job target (contract I.7). */
interface JobVerificationScope {
  expectation?: YdbEnvelopeExpectation;
  tableNames?: Set<string>;
  keyspace?: string;
  /** Multiple keyspaces of one job (rewrapMek filter). */
  keyspaces?: Set<string>;
  /** Canonical tenant tuple; only rows of this family are verified. */
  tenantPk?: string;
  /** Multiple destination tenant tuples (moveTenant pairs). */
  tenantPks?: string[];
  /** Canonical entity PK tuple; only this row is verified. */
  rowPk?: string;
}

const DEFAULT_STATUS_LIMIT = 100;
const MAX_JOB_SCAN_ROWS = 1000;
/** Safety bound of one resumable verification call. */
const MAX_VERIFICATION_PAGES = 10;
const MAX_VERIFICATION_ISSUES = 1000;
const MAX_ISSUE_DETAIL_LENGTH = 160;
/** Bound of a persisted explicit createMissingTek tenant list. */
const MAX_PERSISTED_TENANTS = 1000;

const BASE_COVERAGE_LIMITATIONS = [
  'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
  'Tables not registered in the encryption configuration are outside this proof.',
] as const;

/** Fixed diagnostics: never include provider-supplied message text. */
const STRUCTURAL_LABELS: Record<string, string> = {
  ENVELOPE_MISSING: 'row has no readable envelope',
  ENVELOPE_PARSE_FAILED: 'row envelope could not be parsed',
  SCHEME_MISMATCH: 'stored scheme does not match the envelope mode',
  MODE_MISMATCH: 'envelope mode does not match the job target',
  TEK_REFERENCE_MISMATCH:
    'envelope TEK reference does not match the job target',
  EEK_REFERENCE_MISMATCH:
    'envelope EEK reference does not match the job target',
  MEK_REFERENCE_MISMATCH:
    'envelope MEK reference does not match the job target',
  INVALID_KEY_REFERENCE: 'envelope contains an invalid key reference',
  FIELD_KEY_MISMATCH: 'field key does not match its envelope',
  FIELD_NOT_DECLARED: 'envelope contains an undeclared field',
  TARGET_ROW_MISSING: 'job target row was not found',
};

const DIAGNOSTIC_LABELS: Record<string, string> = {
  ENCRYPTION_KEY_DISABLED: 'encrypted key is disabled',
  ENCRYPTION_KEY_NOT_FOUND: 'encrypted key or version was not found',
  ENCRYPTION_PROVIDER_NOT_REGISTERED: 'provider is not registered',
  ENCRYPTION_ENVELOPE_INVALID: 'envelope is invalid',
  CRYPTO_AUTHENTICATION_FAILED: 'provider reported an authentication failure',
  CRYPTO_KEY_NOT_FOUND: 'provider reported the key is missing',
  CRYPTO_KEY_DISABLED: 'provider reported the key is disabled',
  CRYPTO_INVALID_KEY_REFERENCE: 'provider rejected the key reference',
  CRYPTO_PROVIDER_UNAVAILABLE: 'provider is unavailable',
  CRYPTO_UNSUPPORTED_OPERATION: 'provider does not support the operation',
};

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function stateInvalid(detail: string): never {
  fail('ENCRYPTION_JOB_STATE_INVALID', detail);
}

function isPositiveInt64String(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

/**
 * Maps any failure onto a stable code plus a fixed metadata-only label.
 * Provider/exception text can contain plaintext or key bytes and is never
 * copied into a report or error.
 */
function structuralDetail(code: string): string {
  return (
    STRUCTURAL_LABELS[code] ?? 'verification finding; details withheld'
  ).slice(0, MAX_ISSUE_DETAIL_LENGTH);
}

function describeError(error: unknown): { code: string; detail: string } {
  const rawCode =
    error !== null && typeof error === 'object'
      ? (error as { code?: unknown }).code
      : undefined;
  const code = isKnownEncryptionErrorCode(rawCode)
    ? rawCode
    : isYdbEncryptionError(error)
      ? error.code
      : 'ENCRYPTION_ENVELOPE_INVALID';
  const detail = isKnownEncryptionErrorCode(code)
    ? (DIAGNOSTIC_LABELS[code] ?? `encryption failure ${code}`)
    : 'unrecognized encryption failure; provider details withheld';
  return { code, detail: detail.slice(0, MAX_ISSUE_DETAIL_LENGTH) };
}

/** Attaches the fixed operator warnings of a job to a public result. */
function withJobWarnings(
  result: YdbEncryptionJobRunResult,
  row: Pick<YdbEncryptionJobRow, 'kind' | 'strategy'>,
): YdbEncryptionJobRunResult {
  const warnings = jobWarnings(row);
  return warnings.length > 0 ? { ...result, warnings } : result;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  return null;
}

function hasTenantIdentityShape(
  input: YdbTenantIdentityInput,
): input is YdbTenantIdentity {
  return (
    typeof (input as YdbTenantIdentity).name === 'string' &&
    typeof (input as YdbTenantIdentity).primaryKeyValue === 'string'
  );
}

function entityMatches(entity: EntityTableInfo, needle: string): boolean {
  return entity.entity.name === needle || entity.meta.tableName === needle;
}

function isAsyncTenants(
  value:
    readonly YdbTenantIdentityInput[] | AsyncIterable<YdbTenantIdentityInput>,
): value is AsyncIterable<YdbTenantIdentityInput> {
  return (
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === 'function'
  );
}

type TenantPair = {
  from: YdbTenantIdentityInput;
  to: YdbTenantIdentityInput;
};

function isAsyncPairs(
  value: readonly TenantPair[] | AsyncIterable<TenantPair>,
): value is AsyncIterable<TenantPair> {
  return (
    typeof (value as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === 'function'
  );
}

/** Fail-closed existence check of a local tenant business row (spec §20.1). */
async function assertLocalTenantRow(
  executor: YdbExecutor,
  descriptor: YdbTenantDescriptor,
  identity: YdbTenantIdentity,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (descriptor.source !== 'local' || !descriptor.localTableName) return;
  const columns = descriptor.primaryKey.map((component) => ({
    column: component.property,
    type: component.type,
  }));
  const values = parseKeysetCheckpoint(identity.primaryKeyValue, columns);
  const where = columns
    .map((column, index) => `${quoteIdentifier(column.column)} = $p${index}`)
    .join(' AND ');
  const sql =
    `SELECT ${columns.map((column) => quoteIdentifier(column.column)).join(', ')} ` +
    `FROM ${quoteIdentifier(descriptor.localTableName)} WHERE ${where} LIMIT 1`;
  const query = executor([sql] as unknown as TemplateStringsArray);
  columns.forEach((column, index) => {
    query.parameter(
      `p${index}`,
      mapToYdb(column.type, values[index], column.column),
    );
  });
  if (signal !== undefined) {
    query.signal(signal);
  }
  const result = (await query) as unknown as Record<string, unknown>[][];
  if ((result[0] ?? []).length === 0) {
    fail(
      'ENCRYPTION_TENANT_REQUIRED',
      `tenant "${descriptor.name}" has no business row in ` +
        `"${descriptor.localTableName}"; create the tenant row first — TEK creation ` +
        'never fabricates tenant rows',
      { keyspace: descriptor.name },
    );
  }
}

/**
 * Programmatic manager (spec §19, contract K.1).
 *
 * Read-only methods (`status`, `verify`) issue SELECT/metadata reads only and
 * never emit plaintext or key bytes. Every mutating method either validates
 * before touching the database or delegates to a store that fails closed.
 */
export class YdbEncryptionManager {
  private readonly executor: YdbExecutor;
  private readonly runtime: YdbEncryptionRuntime;
  private readonly scope?: YdbOrmScope;
  private readonly entities: readonly (typeof YdbBaseEntity)[];
  private readonly keyStore: YdbTekStore;
  private readonly keyService: YdbKeyService;
  private readonly jobStore: YdbJobStore;
  private readonly jobRunner: YdbJobRunner;
  private readonly strategies?: YdbEncryptionRotationStrategies;
  private readonly schemaInspector?: YdbEncryptionSchemaInspector;
  private readonly options: YdbEncryptionManagerOptions;
  readonly verifier: YdbEnvelopeVerifier;
  readonly audit?: YdbAuditStore;

  constructor(deps: YdbEncryptionManagerDeps) {
    this.executor = deps.executor;
    this.runtime = deps.runtime;
    this.scope = deps.scope;
    this.entities = deps.entities;
    this.keyStore = deps.keyStore;
    this.keyService = deps.keyService;
    this.jobStore = deps.jobStore;
    this.jobRunner = deps.jobRunner;
    this.audit = deps.audit;
    this.verifier = deps.verifier;
    this.strategies = deps.strategies;
    this.schemaInspector = deps.schemaInspector;
    this.options = deps.options ?? {};
  }

  /**
   * Scope-owned managers are bound to the runtime they were built with: every
   * use fails closed after the scope is reconfigured with another runtime, so an
   * already-issued handle cannot keep using a replaced executor.
   */
  private assertRuntimeCurrent(): void {
    if (this.scope === undefined) return;
    if (getAttachedEncryptionRuntime(this.scope) === this.runtime) return;
    throw new Error(
      `The encryption manager of ORM scope "${this.scope.name}" is stale: the scope ` +
        'was reconfigured with another encryption runtime. Obtain a new manager via ' +
        'getEncryptionManager() or createEncryptionManager(...).',
    );
  }

  private get context(): YdbEncryptionStrategyContext {
    return {
      executor: this.executor,
      runtime: this.runtime,
      entities: this.entities,
      keyStore: this.keyStore,
      keyService: this.keyService,
      jobStore: this.jobStore,
      ...(this.options.escrow !== undefined
        ? { defaultEscrow: this.options.escrow }
        : {}),
    };
  }

  private get signal(): AbortSignal | undefined {
    return this.options.signal;
  }

  private get actor(): string {
    return this.options.actor ?? 'sdk:manager';
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Init
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Idempotent creation of the internal encryption tables and authoritative
   * schema validation. Requires `schemaInspector`; a column-name probe cannot
   * prove types or primary keys, so there is no weaker mode.
   */
  async init(
    options: YdbEncryptionInitOptions = {},
  ): Promise<YdbEncryptionInitResult> {
    this.assertRuntimeCurrent();
    const inspector = this.schemaInspector;
    if (!inspector) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'init() requires an authoritative schema inspector (for example ' +
          'YdbSchemaSyncer.describeTable); column-name probes cannot validate ' +
          'types or primary keys',
      );
    }
    const schemaOptions = this.schemaOptions();
    const expected = buildEncryptionExpectedSchemas(
      schemaOptions,
      this.runtime.prefix,
    );
    const result: YdbEncryptionInitResult = {
      createdTables: [],
      createdColumns: [],
      verifiedTables: [],
    };
    const dryRun = options.dryRun === true;
    for (const table of expected) {
      await this.initTable(inspector, table, dryRun, result);
    }
    return result;
  }

  private schemaOptions(): YdbEncryptionSchemaOptions {
    const mode = this.runtime.options?.mode ?? 'legacy';
    return {
      mode,
      tenantDescriptors: getReferencedTenantDescriptors(this.entities),
      // Logical option values: the schema builder applies runtime.prefix once
      // (#315) — never pass already physical runtime.jobTableName here.
      ...(this.runtime.options?.jobs?.tableName !== undefined
        ? { jobTableName: this.runtime.options.jobs.tableName }
        : {}),
      ...(this.runtime.options?.audit?.tableName !== undefined
        ? { auditTableName: this.runtime.options.audit.tableName }
        : {}),
    };
  }

  private async initTable(
    inspector: YdbEncryptionSchemaInspector,
    expected: ExpectedTableSchema,
    dryRun: boolean,
    result: YdbEncryptionInitResult,
  ): Promise<void> {
    let existing = await inspector.describeTable(expected.tableName);
    if (!existing) {
      if (dryRun) {
        result.createdTables.push(expected.tableName);
        return;
      }
      // A concurrent replica may create the table first; the DDL outcome is
      // never trusted, only the authoritative re-description is.
      try {
        await this.executeDdl(generateCreateTableYql(expected));
      } catch {
        // Reconciliation below decides whether the table is now usable.
      }
      existing = await inspector.describeTable(expected.tableName);
      if (!existing) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `table "${expected.tableName}" is still missing after CREATE TABLE`,
          { table: expected.tableName },
        );
      }
      const check = this.assertCompatible(expected, existing);
      if (check.missingColumns.length > 0) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `created table "${expected.tableName}" is missing columns ` +
            `${check.missingColumns.map(([name]) => name).join(', ')}`,
          { table: expected.tableName },
        );
      }
      result.createdTables.push(expected.tableName);
      return;
    }

    const check = this.assertCompatible(expected, existing);
    if (check.missingColumns.length > 0) {
      const columns = check.missingColumns.map(([name]) => name);
      if (!dryRun) {
        // A concurrent replica may have added the columns first.
        try {
          await this.executeDdl(
            generateAddColumnsYql(
              expected.tableName,
              check.missingColumns,
              expected.optionalColumns ?? [],
            ),
          );
        } catch {
          // Reconciliation below decides whether the table is now usable.
        }
        const after = await inspector.describeTable(expected.tableName);
        if (!after) {
          fail(
            'ENCRYPTION_MODE_INVALID',
            `table "${expected.tableName}" disappeared after ALTER TABLE`,
            { table: expected.tableName },
          );
        }
        // Re-check the COMPLETE schema (types and primary key too), not only
        // the columns this call tried to add.
        const recheck = this.assertCompatible(expected, after);
        if (recheck.missingColumns.length > 0) {
          fail(
            'ENCRYPTION_MODE_INVALID',
            `table "${expected.tableName}" still lacks columns ` +
              `${recheck.missingColumns.map(([name]) => name).join(', ')} after ALTER TABLE`,
            { table: expected.tableName },
          );
        }
      }
      result.createdColumns.push({ table: expected.tableName, columns });
    }
    result.verifiedTables.push(expected.tableName);
  }

  private assertCompatible(
    expected: ExpectedTableSchema,
    existing: YdbTableDescription,
  ) {
    const check = checkTableSchema(expected, existing);
    if (!check.primaryKeyMatches) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `schema drift on table "${expected.tableName}": primary key differs from the ` +
          `expected [${expected.primaryKey.join(', ')}] (found ` +
          `[${existing.primaryKey.join(', ')}])`,
        { table: expected.tableName },
      );
    }
    if (check.typeMismatches.length > 0) {
      const details = check.typeMismatches
        .map(
          (item) =>
            `${item.column}: expected ${item.expected}, actual ${item.actual}`,
        )
        .join('; ');
      fail(
        'ENCRYPTION_MODE_INVALID',
        `schema drift on table "${expected.tableName}": column type mismatch (${details})`,
        { table: expected.tableName },
      );
    }
    return check;
  }

  private async executeDdl(yql: string): Promise<void> {
    await this.executor([yql] as unknown as TemplateStringsArray);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Status (read-only)
  // ───────────────────────────────────────────────────────────────────────────

  /** Read-only report of keys, entities, jobs and migration progress. */
  async status(
    query: YdbEncryptionStatusQuery = {},
  ): Promise<YdbEncryptionStatus> {
    this.assertRuntimeCurrent();
    const limit = resolveRetrieveLimit(query.limit ?? DEFAULT_STATUS_LIMIT);
    const mode = this.runtime.options?.mode ?? 'legacy';
    const descriptors = getReferencedTenantDescriptors(this.entities).map(
      (descriptor) => this.runtime.resolveTenantDescriptor(descriptor),
    );

    const keyspaces: YdbEncryptionKeyspaceStatus[] = [];
    for (const descriptor of descriptors) {
      if (query.keyspace !== undefined && descriptor.name !== query.keyspace) {
        continue;
      }
      keyspaces.push(...(await this.describeKeyspace(descriptor, limit)));
    }

    const tables = this.entityTables().filter(
      (table) =>
        (query.entity === undefined || entityMatches(table, query.entity)) &&
        (query.keyspace === undefined ||
          table.config.tenantBinding?.descriptor.name === query.keyspace),
    );

    const jobRows = await this.jobStore.list({
      ...(query.kind !== undefined ? { kind: query.kind } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.keyspace !== undefined ? { keyspace: query.keyspace } : {}),
      ...(query.entity !== undefined ? { entity: query.entity } : {}),
      limit,
    });

    const migrationCounts: YdbEncryptionMigrationCount[] = [];
    for (const table of tables) {
      if (!table.enrolled) continue;
      migrationCounts.push(await this.countMigrationRows(table));
    }

    return {
      mode,
      keyspaces,
      entities: tables.map((table) => ({
        entityName: table.entity.name,
        tableName: table.meta.tableName,
        mode: table.config.mode,
        eekLifetime: table.config.eekLifetime,
        tenantBinding: table.config.tenantBinding?.descriptor.name ?? null,
      })),
      jobs: jobRows.map((row) => toJobStatus(row)),
      migrationCounts,
    };
  }

  private async describeKeyspace(
    descriptor: YdbTenantDescriptor,
    limit: number,
  ): Promise<YdbEncryptionKeyspaceStatus[]> {
    const { families, truncated } = await this.keyStore.listTekFamilies(
      descriptor,
      { limit },
    );
    if (families.length === 0) {
      return [
        {
          name: descriptor.name,
          keysTable: descriptor.keysTable,
          versions: [],
          issues: truncated ? ['KEY_SCAN_TRUNCATED'] : ['KEY_STATE_MISSING'],
        },
      ];
    }
    return families.map((family) => {
      const issues = new Set<string>();
      if (truncated) issues.add('KEY_SCAN_TRUNCATED');
      const current = family.versions.find(
        (version) => version.version === family.state.currentVersion,
      );
      if (!current) {
        issues.add('KEY_STATE_MISSING');
      } else if (current.status === 'disabled') {
        issues.add('CURRENT_KEY_DISABLED');
      }
      for (const version of family.versions) {
        if (!this.runtime.registry.master.has(version.mekProviderId)) {
          issues.add('MEK_PROVIDER_NOT_REGISTERED');
        }
        if (!this.runtime.registry.data.has(version.dataProviderId)) {
          issues.add('DATA_PROVIDER_NOT_REGISTERED');
        }
      }
      return {
        name: descriptor.name,
        keysTable: descriptor.keysTable,
        tenantPk: family.tenantPrimaryKeyValue,
        tekId: family.state.tekId,
        currentVersion: family.state.currentVersion,
        latestVersion: family.state.latestVersion,
        versions: family.versions.map((version) => ({
          version: version.version,
          status: version.status,
          mekProviderId: version.mekProviderId,
          dataProviderId: version.dataProviderId,
          keyFormatId: version.keyFormatId,
        })),
        ...(issues.size > 0 ? { issues: [...issues].sort() } : {}),
      };
    });
  }

  private async countMigrationRows(
    table: EntityTableInfo,
  ): Promise<YdbEncryptionMigrationCount> {
    const name = quoteIdentifier(table.meta.tableName);
    const scheme = quoteIdentifier(ENVELOPE_SCHEME_COLUMN);
    const total = await this.countRows(
      `SELECT COUNT(*) AS c FROM ${name}`,
      table.meta.tableName,
    );
    const legacy = await this.countRows(
      `SELECT COUNT(*) AS c FROM ${name} WHERE ${scheme} IS NULL`,
      table.meta.tableName,
    );
    const envelope = await this.countRows(
      `SELECT COUNT(*) AS c FROM ${name} WHERE ${scheme} IS NOT NULL`,
      table.meta.tableName,
    );
    return {
      table: table.meta.tableName,
      totalRows: total,
      legacyRows: legacy,
      envelopeRows: envelope,
    };
  }

  private async countRows(sql: string, tableName: string): Promise<number> {
    try {
      const result = (await this.executor([
        sql,
      ] as unknown as TemplateStringsArray)) as unknown as Record<
        string,
        unknown
      >[][];
      const row = (result[0] ?? [])[0];
      return toSafeCount(row?.c);
    } catch (error) {
      const { code } = describeError(error);
      fail(
        'ENCRYPTION_MODE_INVALID',
        `cannot count rows of table "${tableName}" (${code}); run encryption:init ` +
          'or migration:generate',
        { table: tableName },
      );
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Verify (read-only, bounded, resumable)
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Authenticates every supported encrypted field of the selected rows: one
   * bounded keyset scan that parses the envelope, checks structural
   * references and unwraps/decrypts all non-lazy AND lazy fields. Rows without
   * an envelope (legacy) cannot be authenticated and are reported explicitly.
   */
  async verify(
    query: YdbEncryptionVerifyQuery = {},
  ): Promise<YdbEncryptionVerifyReport> {
    this.assertRuntimeCurrent();
    const scope = query.jobId
      ? await this.resolveJobVerificationScope(query.jobId)
      : {};
    const tables = this.verificationTables(query, scope);
    const report: YdbEncryptionVerifyReport = {
      checkedRows: 0,
      okRows: 0,
      issues: [],
      coverageLimitations: [...BASE_COVERAGE_LIMITATIONS],
      complete: false,
      unverifiedRows: 0,
    };
    if (tables.length === 0) {
      if (query.jobId !== undefined) {
        // A filtered-out job target must never look like a clean empty scan.
        stateInvalid(
          `the target of job "${query.jobId}" is excluded by the verification filter`,
        );
      }
      report.coverageLimitations.push(
        'No enrolled entity table matched the verification filter.',
      );
      report.complete = true;
      return report;
    }

    if (scope.rowPk !== undefined) {
      if (query.checkpoint !== undefined) {
        stateInvalid('exact-row verification is not resumable');
      }
      if (tables.length !== 1) {
        stateInvalid(
          'exact-row verification requires exactly one registered target table',
        );
      }
    }
    const limit = resolveKeysetPageSize(
      scope.rowPk !== undefined ? 1 : (query.batchSize ?? 100),
    );
    const maxBatches = query.maxBatches ?? MAX_VERIFICATION_PAGES;
    if (!Number.isInteger(maxBatches) || maxBatches < 1) {
      stateInvalid(
        `maxBatches must be a positive integer (got ${JSON.stringify(maxBatches)})`,
      );
    }
    const resume = query.checkpoint
      ? this.parseScanCheckpoint(query.checkpoint, tables)
      : undefined;

    let tableIndex = resume?.startIndex ?? 0;
    let cursor = resume?.cursor;
    let pages = 0;
    let issuesTruncated = false;
    let legacyRows = 0;

    while (tableIndex < tables.length && pages < maxBatches) {
      const table = tables[tableIndex];
      const page = await this.selectVerificationPage(
        table,
        scope,
        cursor,
        limit,
      );
      pages += 1;
      for (const row of page.rows) {
        const pk = encodeKeysetCheckpoint(
          table.keysetColumns,
          table.keysetColumns.map((column) => row[column.column]),
        );
        report.checkedRows += 1;
        const scheme =
          typeof row[ENVELOPE_SCHEME_COLUMN] === 'string'
            ? row[ENVELOPE_SCHEME_COLUMN]
            : null;
        const envelopeBytes = toBytes(row[ENVELOPE_COLUMN]);
        const checked = checkEnvelopeRow({
          tableName: table.meta.tableName,
          pk,
          scheme,
          envelopeBytes,
          expectation: {
            ...(scope.expectation ?? {}),
            requireEnvelope: false,
          },
          encryptedFields: table.encryptedFields,
        });
        // Count every finding for the row verdict before applying the report
        // cap: an omitted finding must never turn the row into "verified".
        let rowIssues = checked.issues.length;
        for (const issue of checked.issues) {
          if (report.issues.length >= MAX_VERIFICATION_ISSUES) {
            issuesTruncated = true;
            continue;
          }
          report.issues.push({
            tableName: table.meta.tableName,
            pk,
            code: issue.code,
            detail: structuralDetail(issue.code),
          });
        }

        if (scheme === null) {
          legacyRows += 1;
          report.unverifiedRows += 1;
          continue;
        }
        if (checked.envelope === undefined) {
          continue;
        }

        const authenticated = await this.authenticateRow(
          table,
          row,
          checked.envelope,
          envelopeBytes,
          pk,
        );
        if (authenticated !== undefined) {
          if (report.issues.length >= MAX_VERIFICATION_ISSUES) {
            issuesTruncated = true;
          } else {
            report.issues.push({
              tableName: table.meta.tableName,
              pk,
              code: authenticated.code,
              detail: authenticated.detail,
            });
          }
          rowIssues += 1;
        }
        if (rowIssues === 0) report.okRows += 1;
      }

      if (page.done || scope.rowPk !== undefined) {
        // An exact-PK target is a single-page lookup: the empty continuation
        // page can never turn a found row into a missing one.
        tableIndex += 1;
        cursor = undefined;
      } else {
        const last = page.rows[page.rows.length - 1];
        cursor = table.keysetColumns.map((column) => last[column.column]);
      }
    }

    if (tableIndex >= tables.length) {
      report.complete = true;
    } else {
      report.checkpoint = JSON.stringify({
        nextTable: tables[tableIndex].meta.tableName,
        ...(cursor !== undefined
          ? {
              pk: encodeKeysetCheckpoint(
                tables[tableIndex].keysetColumns,
                cursor,
              ),
            }
          : {}),
      });
    }
    if (
      report.complete &&
      scope.rowPk !== undefined &&
      report.checkedRows === 0
    ) {
      if (report.issues.length >= MAX_VERIFICATION_ISSUES) {
        issuesTruncated = true;
      } else {
        report.issues.push({
          tableName: tables[0].meta.tableName,
          pk: scope.rowPk,
          code: 'TARGET_ROW_MISSING',
          detail: structuralDetail('TARGET_ROW_MISSING'),
        });
      }
    }
    if (legacyRows > 0) {
      report.coverageLimitations.push(
        `${legacyRows} legacy row(s) without an envelope were not authenticated by verify().`,
      );
    }
    if (issuesTruncated) {
      report.coverageLimitations.push(
        `Verification stopped recording issues after ${MAX_VERIFICATION_ISSUES}; ` +
          'counters still reflect every scanned row.',
      );
    }
    return report;
  }

  /** Decrypts every non-lazy and lazy encrypted field; plaintext is discarded. */
  private async authenticateRow(
    table: EntityTableInfo,
    row: Record<string, unknown>,
    envelope: YdbEnvelopeV1,
    envelopeBytes: Uint8Array | null,
    pk: string,
  ): Promise<{ code: string; detail: string } | undefined> {
    const reader = this.createReader(table);
    try {
      await reader.decryptRow(row, {
        ...(this.signal !== undefined ? { signal: this.signal } : {}),
      });
      const lazy = table.meta.encryptedFields.filter(
        (field) => field.lazy && row[field.propertyKey] instanceof Uint8Array,
      );
      if (lazy.length > 0) {
        setStoredEnvelopeState(row, {
          scheme: envelope.mode,
          envelopeBytes,
          envelope,
          entityPkValue: pk,
        });
        try {
          for (const field of lazy) {
            await reader.decryptLazyField(
              row,
              field,
              row[field.propertyKey] as Uint8Array,
              {
                ...(this.signal !== undefined ? { signal: this.signal } : {}),
              },
            );
          }
        } finally {
          clearStoredEnvelopeState(row);
        }
      }
      return undefined;
    } catch (error) {
      return describeError(error);
    }
  }

  private parseScanCheckpoint(
    checkpoint: string,
    tables: EntityTableInfo[],
  ): { startIndex: number; cursor?: unknown[] } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(checkpoint);
    } catch {
      return stateInvalid('verification checkpoint is not valid JSON');
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return stateInvalid('verification checkpoint must be an object');
    }
    const value = parsed as { nextTable?: unknown; pk?: unknown };
    if (typeof value.nextTable !== 'string') {
      return stateInvalid('verification checkpoint is missing "nextTable"');
    }
    const startIndex = tables.findIndex(
      (table) => table.meta.tableName === value.nextTable,
    );
    if (startIndex < 0) {
      return stateInvalid(
        `verification checkpoint references unknown table "${value.nextTable}"`,
      );
    }
    if (value.pk === undefined) return { startIndex };
    if (typeof value.pk !== 'string') {
      return stateInvalid('verification checkpoint "pk" must be a string');
    }
    return {
      startIndex,
      cursor: parseKeysetCheckpoint(value.pk, tables[startIndex].keysetColumns),
    };
  }

  private async selectVerificationPage(
    table: EntityTableInfo,
    scope: JobVerificationScope,
    cursor: readonly unknown[] | undefined,
    limit: number,
  ): Promise<{ rows: Record<string, unknown>[]; done: boolean }> {
    const projection = [
      ENVELOPE_SCHEME_COLUMN,
      ENVELOPE_COLUMN,
      ...table.encryptedFields,
      ...(table.meta.aadFields ?? []),
      ...table.tenantColumns.map((column) => column.column),
    ];
    const projectionColumns = [...new Set(projection)].filter(
      (column) => !table.keysetColumns.some((key) => key.column === column),
    );
    const select = [
      ...table.keysetColumns.map((column) => quoteIdentifier(column.column)),
      ...projectionColumns.map(quoteIdentifier),
    ].join(', ');
    const conditions: string[] = [];
    const bindings: Array<{
      name: string;
      column: YdbKeysetColumn;
      value: unknown;
    }> = [];

    if (cursor !== undefined) {
      conditions.push(`(${buildKeysetWhereSql(table.keysetColumns)})`);
      table.keysetColumns.forEach((column, index) => {
        bindings.push({
          name: keysetCursorParam(index),
          column,
          value: cursor[index],
        });
      });
    }
    if (scope.rowPk !== undefined) {
      const values = parseKeysetCheckpoint(scope.rowPk, table.keysetColumns);
      table.keysetColumns.forEach((column, index) => {
        conditions.push(`${quoteIdentifier(column.column)} = $f${index}`);
        bindings.push({
          name: `f${index}`,
          column,
          value: values[index],
        });
      });
    }
    const tenantTuples =
      scope.tenantPks ??
      (scope.tenantPk !== undefined ? [scope.tenantPk] : undefined);
    if (tenantTuples !== undefined) {
      const binding = table.config.tenantBinding;
      if (!binding) {
        stateInvalid(
          `job target tenant cannot be applied to table "${table.meta.tableName}"`,
        );
      }
      const tupleColumns = binding.columns.map((column) => ({
        column: column.property,
        type: column.type,
      }));
      const branches = tenantTuples.map((tuple, tupleIndex) => {
        const values = parseKeysetCheckpoint(tuple, tupleColumns);
        const parts = binding.columns.map((column, index) => {
          const name = `t${tupleIndex}_${index}`;
          bindings.push({
            name,
            column: { column: column.column, type: column.type },
            value: values[index],
          });
          return `${quoteIdentifier(column.column)} = $${name}`;
        });
        return `(${parts.join(' AND ')})`;
      });
      conditions.push(`(${branches.join(' OR ')})`);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')} ` : '';
    const sql =
      `SELECT ${select} FROM ${quoteIdentifier(table.meta.tableName)} ${where}` +
      `ORDER BY ${buildKeysetOrderBySql(table.keysetColumns)} LIMIT ${limit}`;
    const query = this.executor([sql] as unknown as TemplateStringsArray);
    for (const binding of bindings) {
      query.parameter(
        binding.name,
        mapToYdb(binding.column.type, binding.value, binding.column.column),
      );
    }
    if (this.signal !== undefined) {
      query.signal(this.signal);
    }
    const result = (await query) as unknown as Record<string, unknown>[][];
    const rows = result[0] ?? [];
    return { rows, done: rows.length < limit };
  }

  private createReader(table: EntityTableInfo): YdbEnvelopeReader {
    const meta = table.meta;
    const aadFormat =
      getEntityRuntime(table.entity).aadFormat ?? DEFAULT_AAD_FORMAT;
    return new YdbEnvelopeReader({
      entityClass: table.entity,
      meta,
      config: table.config,
      keyService: this.keyService,
      supplementaryAad: (source, field, storage) =>
        field.aadOverride ??
        buildAad(
          meta.aadFields,
          (name) => {
            const value = source[name];
            if (value === undefined || value === null) return value;
            return storage
              ? this.canonicalStorageValue(table, name, value)
              : this.canonicalKeyValue(table, name, value);
          },
          aadFormat,
        ),
      aadFields: (source, storage) => {
        const values: Record<string, string> = {};
        for (const name of meta.aadFields) {
          const value = source[name];
          if (value === undefined || value === null) continue;
          values[name] = storage
            ? this.canonicalStorageValue(table, name, value)
            : this.canonicalKeyValue(table, name, value);
        }
        return values;
      },
    });
  }

  private canonicalStorageValue(
    table: EntityTableInfo,
    field: string,
    value: unknown,
  ): string {
    const type = getPhysicalDbSchema(table.meta)[field];
    if (type === undefined) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `AAD field "${field}" of ${table.entity.name} has no physical column type`,
        { entity: table.entity.name },
      );
    }
    return canonicalStoredValue(type, value);
  }

  private canonicalKeyValue(
    table: EntityTableInfo,
    field: string,
    value: unknown,
  ): string {
    const type = getPhysicalDbSchema(table.meta)[field];
    if (type === undefined) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `AAD field "${field}" of ${table.entity.name} has no physical column type`,
        { entity: table.entity.name },
      );
    }
    const enumeration: YdbEnumMeta | undefined = getYdbEnumMetadata(
      table.entity,
    ).find((item) => item.propertyKey === field);
    return canonicalStoredValue(type, this.enumOut(value, enumeration));
  }

  private enumOut(
    value: unknown,
    enumeration: YdbEnumMeta | undefined,
  ): unknown {
    if (!enumeration || value === null || value === undefined) return value;
    const text =
      typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? `${value}`
          : (JSON.stringify(value) ?? '[unsupported enum value]');
    if (!enumeration.values.includes(text)) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `Invalid enum value "${text}" for field "${enumeration.propertyKey}"`,
        { field: enumeration.propertyKey },
      );
    }
    return enumeration.storage === 'Int32'
      ? enumeration.values.indexOf(text)
      : text;
  }

  private verificationTables(
    query: YdbEncryptionVerifyQuery,
    scope: JobVerificationScope,
  ): EntityTableInfo[] {
    let tables = this.entityTables().filter((table) => table.enrolled);
    if (scope.tableNames) {
      const names = scope.tableNames;
      tables = tables.filter(
        (table) =>
          names.has(table.meta.tableName) || names.has(table.entity.name),
      );
    }
    const keyspaces =
      scope.keyspaces ??
      (scope.keyspace !== undefined ? new Set([scope.keyspace]) : undefined);
    const singleKeyspace = query.keyspace;
    if (keyspaces !== undefined) {
      tables = tables.filter((table) => {
        const name = table.config.tenantBinding?.descriptor.name;
        return name !== undefined && keyspaces.has(name);
      });
    }
    if (singleKeyspace !== undefined) {
      tables = tables.filter(
        (table) =>
          table.config.tenantBinding?.descriptor.name === singleKeyspace,
      );
    }
    if (query.entity !== undefined) {
      const needle = query.entity;
      tables = tables.filter((table) => entityMatches(table, needle));
    }
    if (scope.rowPk !== undefined) {
      tables = tables.filter((table) => table.keysetColumns.length > 0);
    }
    return tables;
  }

  private async resolveJobVerificationScope(
    jobId: string,
  ): Promise<JobVerificationScope> {
    const job = await this.jobStore.requireJob(jobId);
    const target = this.readJobTarget(job);
    const tableNames = new Set<string>();
    if (job.tableName !== undefined) tableNames.add(job.tableName);
    if (job.entityName !== undefined) tableNames.add(job.entityName);

    const scope: JobVerificationScope = {
      ...(tableNames.size > 0 ? { tableNames } : {}),
    };
    const targetString = (value: unknown, field: string): string => {
      if (typeof value !== 'string' || value.length === 0) {
        return stateInvalid(
          `job "${job.jobId}" target "${field}" must be a non-empty string`,
        );
      }
      return value;
    };
    const resolveKeyspace = (value: unknown, field: string): string => {
      const name = targetString(value, field);
      this.resolveDescriptor(name);
      return name;
    };
    const resolveTable = (value: unknown): EntityTableInfo => {
      const name = targetString(value, 'table');
      return this.requireEntityTable(name);
    };

    switch (job.kind) {
      case 'rotateTek': {
        const keyspace = resolveKeyspace(
          target.keyspace ?? job.keyspace,
          'keyspace',
        );
        const mode = target.mode;
        if (!isEnvelopeMode(mode as YdbEncryptionMode)) {
          stateInvalid(
            `job "${job.jobId}" target "mode" is not an envelope mode`,
          );
        }
        scope.keyspace = keyspace;
        if (target.tekId === undefined) {
          stateInvalid(
            `job "${job.jobId}" target is missing the target TEK id`,
          );
        }
        if (
          target.tekVersion === undefined &&
          target.minTekVersion === undefined
        ) {
          stateInvalid(
            `job "${job.jobId}" target is missing the target TEK generation`,
          );
        }
        if (target.tenant === undefined) {
          stateInvalid(
            `job "${job.jobId}" target is missing the tenant identity`,
          );
        }
        const tenant = this.readTargetTenant(target.tenant, job.jobId);
        if (tenant.name !== keyspace) {
          stateInvalid(
            `job "${job.jobId}" target tenant keyspace "${tenant.name}" does not ` +
              `match keyspace "${keyspace}"`,
          );
        }
        const tekVersion =
          target.tekVersion !== undefined
            ? targetString(target.tekVersion, 'tekVersion')
            : undefined;
        const minTekVersion =
          target.minTekVersion !== undefined
            ? targetString(target.minTekVersion, 'minTekVersion')
            : undefined;
        for (const [field, value] of [
          ['tekVersion', tekVersion],
          ['minTekVersion', minTekVersion],
        ] as const) {
          if (value !== undefined && !isPositiveInt64String(value)) {
            stateInvalid(
              `job "${job.jobId}" target "${field}" is not a positive Int64 version`,
            );
          }
        }
        scope.tenantPk = tenant.primaryKeyValue;
        scope.expectation = {
          mode: mode as 'full' | 'per-tenant' | 'per-entity',
          tekId: targetString(target.tekId, 'tekId'),
          ...(tekVersion !== undefined ? { tekVersion } : {}),
          ...(minTekVersion !== undefined ? { minTekVersion } : {}),
        };
        break;
      }
      case 'rewrapMek': {
        const keyspaces = target.keyspaces;
        if (keyspaces !== undefined) {
          if (!Array.isArray(keyspaces)) {
            stateInvalid(
              `job "${job.jobId}" target "keyspaces" must be an array`,
            );
          }
          const names = keyspaces.map((name) =>
            resolveKeyspace(name, 'keyspaces[]'),
          );
          scope.keyspaces = new Set(names);
        }
        if (target.entities !== undefined) {
          if (!Array.isArray(target.entities)) {
            stateInvalid(
              `job "${job.jobId}" target "entities" must be an array`,
            );
          }
          for (const entry of target.entities) {
            if (entry === null || typeof entry !== 'object') {
              stateInvalid(
                `job "${job.jobId}" target entity entry must be an object`,
              );
            }
            const record = entry as Record<string, unknown>;
            const tableName = record.tableName ?? record.name;
            const table = resolveTable(tableName);
            tableNames.add(table.meta.tableName);
            tableNames.add(table.entity.name);
          }
        }
        if (target.mekProviderId !== undefined) {
          const providerId = targetString(
            target.mekProviderId,
            'mekProviderId',
          );
          if (!this.runtime.registry.master.has(providerId)) {
            fail(
              'ENCRYPTION_PROVIDER_NOT_REGISTERED',
              `master provider "${providerId}" referenced by job "${job.jobId}" is not registered`,
              { providerId },
            );
          }
          // The destination reference is exact: providerId + mekId +
          // mekVersion are all persisted at registration. A job target
          // without them cannot prove a MEK rewrap and fails closed.
          if (target.mekId === undefined || target.mekVersion === undefined) {
            stateInvalid(
              `job "${job.jobId}" target is missing the exact destination MEK reference`,
            );
          }
          scope.expectation = {
            ...(scope.expectation ?? {}),
            masterProviderId: providerId,
            mek: {
              providerId,
              mekId: targetString(target.mekId, 'mekId'),
              mekVersion: targetString(target.mekVersion, 'mekVersion'),
            },
          };
        }
        break;
      }
      case 'rotateEek': {
        const table = resolveTable(
          target.tableName ?? job.tableName ?? job.entityName,
        );
        scope.tableNames = new Set([table.meta.tableName, table.entity.name]);
        scope.rowPk = targetString(target.pk, 'pk');
        parseKeysetCheckpoint(scope.rowPk, table.keysetColumns);
        scope.expectation = {
          ...(target.eekId !== undefined
            ? { eekId: targetString(target.eekId, 'eekId') }
            : {}),
          ...(target.eekVersion !== undefined
            ? { eekVersion: targetString(target.eekVersion, 'eekVersion') }
            : {}),
        };
        break;
      }
      case 'moveTenant': {
        const table = resolveTable(
          target.tableName ?? job.tableName ?? job.entityName,
        );
        if (!table.config.tenantBinding) {
          stateInvalid(
            `job "${job.jobId}" targets entity "${table.entity.name}" without a tenant binding`,
          );
        }
        const tenantKeyspace = table.config.tenantBinding.descriptor.name;
        const destinations: string[] = [];
        const addDestination = (value: unknown): void => {
          const destination = this.readTargetTenant(value, job.jobId);
          if (destination.name !== tenantKeyspace) {
            stateInvalid(
              `job "${job.jobId}" destination tenant keyspace "${destination.name}" ` +
                `does not match the target keyspace "${tenantKeyspace}"`,
            );
          }
          destinations.push(destination.primaryKeyValue);
        };
        if (target.to !== undefined) {
          addDestination(target.to);
        } else if (Array.isArray(target.pairs)) {
          for (const pair of target.pairs) {
            if (
              pair === null ||
              typeof pair !== 'object' ||
              Array.isArray(pair)
            ) {
              stateInvalid(`job "${job.jobId}" target pair must be an object`);
            }
            const record = pair as Record<string, unknown>;
            addDestination(record.to);
          }
        } else {
          stateInvalid(
            `job "${job.jobId}" target is missing the destination tenant(s)`,
          );
        }
        if (destinations.length === 0) {
          stateInvalid(
            `job "${job.jobId}" target has no destination tenant identities`,
          );
        }
        scope.tableNames = new Set([table.meta.tableName, table.entity.name]);
        scope.keyspace = tenantKeyspace;
        scope.tenantPks = [...new Set(destinations)];
        break;
      }
      default:
        stateInvalid(`job kind "${job.kind}" has no row verification target`);
    }
    return scope;
  }

  private readJobTarget(job: YdbEncryptionJobRow): Record<string, unknown> {
    if (job.targetRef === undefined) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(job.targetRef);
    } catch {
      return stateInvalid(`job "${job.jobId}" target_ref is not valid JSON`);
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return stateInvalid(`job "${job.jobId}" target_ref must be an object`);
    }
    return parsed as Record<string, unknown>;
  }

  private readTargetTenant(
    value: unknown,
    jobId: string,
  ): { name: string; primaryKeyValue: string } {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return stateInvalid(`job "${jobId}" target "tenant" must be an object`);
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.name !== 'string' ||
      typeof record.primaryKeyValue !== 'string'
    ) {
      return stateInvalid(
        `job "${jobId}" target "tenant" needs name and primaryKeyValue`,
      );
    }
    const descriptor = this.resolveDescriptor(record.name);
    parseKeysetCheckpoint(
      record.primaryKeyValue,
      this.keysetOfDescriptor(descriptor),
    );
    return { name: record.name, primaryKeyValue: record.primaryKeyValue };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // TEK lifecycle
  // ───────────────────────────────────────────────────────────────────────────

  /** Creates missing initial TEKs through the key store as a resumable job. */
  async createMissingTek(
    input: YdbCreateMissingTekInput,
  ): Promise<YdbEncryptionJobHandle> {
    this.assertRuntimeCurrent();
    const descriptor = this.resolveDescriptor(input.keyspace);
    if (input.reattach !== undefined) {
      return this.reattachCreateMissingTek(input, descriptor);
    }

    const discovery = input.tenants === undefined;
    let targetRef: Record<string, unknown>;
    let dedupeIdentity: string;

    if (discovery) {
      if (!descriptor.localEntity) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `tenant discovery for keyspace "${descriptor.name}" requires a local ` +
            'tenant entity; pass explicit tenants for an extended keyspace',
          { keyspace: descriptor.name },
        );
      }
      targetRef = { keyspace: descriptor.name, tenantSource: 'discover' };
      dedupeIdentity = 'discover';
    } else if (isAsyncTenants(input.tenants as never)) {
      const sourceId = this.requireSourceId(input.sourceId);
      targetRef = {
        keyspace: descriptor.name,
        tenantSource: 'async',
        sourceId,
      };
      // Only the same streamed source identity dedupes: different streams of
      // one keyspace must never share a job.
      dedupeIdentity = `async:${sourceId}`;
    } else {
      const list = input.tenants as readonly YdbTenantIdentityInput[];
      const unique = new Map<string, YdbTenantIdentity>();
      for (const tenant of list) {
        const identity = this.resolveTenantIdentity(descriptor, tenant);
        unique.set(identity.primaryKeyValue, identity);
      }
      const identities = [...unique.values()];
      if (identities.length === 0) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          'explicit createMissingTek tenant list is empty; there is nothing to create',
          { keyspace: descriptor.name },
        );
      }
      if (identities.length > MAX_PERSISTED_TENANTS) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `explicit createMissingTek input is limited to ${MAX_PERSISTED_TENANTS} ` +
            'tenants so it can be persisted for resume; use a local keyspace ' +
            'discovery or an AsyncIterable',
          { keyspace: descriptor.name, tenants: identities.length },
        );
      }
      if (descriptor.source === 'local') {
        for (const identity of identities) {
          await assertLocalTenantRow(
            this.executor,
            descriptor,
            identity,
            this.signal,
          );
        }
      }
      targetRef = {
        keyspace: descriptor.name,
        tenantSource: 'explicit',
        tenants: identities,
      };
      // Atomic dedupe identity of the exact tenant SET: equivalent submissions
      // (including a concurrent race) share one job, different lists never do.
      dedupeIdentity = `explicit:${this.tenantSetFingerprint(identities)}`;
    }

    const row = await this.jobStore.createJob({
      kind: 'createMissingTek',
      keyspace: descriptor.name,
      targetRef,
      dedupeIdentity,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (!row.created && targetRef.tenantSource === 'async') {
      // Atomic dedupe still protects against double registration, but a
      // streamed source must be resumed explicitly by job id + source id:
      // silently wrapping an existing job with a new iterable hides the
      // persisted checkpoint.
      stateInvalid(
        `a streamed createMissingTek job with this source identity already exists ` +
          `(job "${row.row.jobId}"); resume it with ` +
          'reattach: { jobId, sourceId } instead of creating another request',
      );
    }
    return this.createHandle(row.row, input);
  }

  private requireSourceId(value: string | undefined): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'a streamed createMissingTek source requires a stable non-empty "sourceId"',
      );
    }
    if (value.length > 256) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'createMissingTek "sourceId" must be at most 256 characters',
      );
    }
    return value;
  }

  /** Deterministic fingerprint of a tenant set (order-independent). */
  private tenantSetFingerprint(
    identities: readonly YdbTenantIdentity[],
  ): string {
    const sorted = identities
      .map((identity) => identity.primaryKeyValue)
      .sort();
    return createHash('sha256')
      .update(JSON.stringify(sorted), 'utf8')
      .digest('hex');
  }

  /**
   * Reattaches a streamed source to one existing job. Both the job id and the
   * stable source identity must match; pending, running AND resumable failed
   * jobs are accepted.
   */
  private async reattachCreateMissingTek(
    input: YdbCreateMissingTekInput,
    descriptor: YdbTenantDescriptor,
  ): Promise<YdbEncryptionJobHandle> {
    const reattach = input.reattach!;
    if (
      input.tenants === undefined ||
      !isAsyncTenants(input.tenants as never)
    ) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'createMissingTek reattachment requires the streamed (AsyncIterable) tenant source',
      );
    }
    const sourceId = this.requireSourceId(reattach.sourceId);
    if (input.sourceId !== undefined && input.sourceId !== sourceId) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'createMissingTek "sourceId" differs from the reattachment source identity',
      );
    }
    if (typeof reattach.jobId !== 'string' || reattach.jobId.length === 0) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'createMissingTek reattachment requires a non-empty jobId',
      );
    }
    const job = await this.jobStore.requireJob(reattach.jobId);
    if (job.kind !== 'createMissingTek') {
      stateInvalid(
        `job "${job.jobId}" is a ${job.kind} job, not createMissingTek`,
      );
    }
    if (job.keyspace !== descriptor.name) {
      stateInvalid(
        `job "${job.jobId}" belongs to keyspace "${job.keyspace ?? '?'}", not ` +
          `"${descriptor.name}"`,
      );
    }
    const target = this.readJobTarget(job);
    if (target.tenantSource !== 'async') {
      stateInvalid(
        `job "${job.jobId}" was not created from a streamed tenant source`,
      );
    }
    if (target.sourceId !== sourceId) {
      stateInvalid(
        `job "${job.jobId}" source identity does not match the supplied "sourceId"`,
      );
    }
    if (!['pending', 'running', 'failed'].includes(job.state)) {
      stateInvalid(
        `job "${job.jobId}" is ${job.state} and cannot be reattached`,
      );
    }
    return this.createHandle(job, input);
  }

  /** Disables one TEK version; never promotes an older version. */
  async disableTek(input: YdbTekReferenceInput): Promise<void> {
    this.assertRuntimeCurrent();
    await this.applyTekStatus(input, 'disabled');
  }

  /** Re-enables an old TEK version; never makes it current. */
  async enableTek(input: YdbTekReferenceInput): Promise<void> {
    this.assertRuntimeCurrent();
    await this.applyTekStatus(input, 'enabled');
  }

  private async applyTekStatus(
    input: YdbTekReferenceInput,
    status: 'enabled' | 'disabled',
  ): Promise<void> {
    const { descriptor, identity } = this.resolveTekReference(input);
    const row = await this.keyStore.getTekVersionRow(
      descriptor,
      identity,
      input.tekVersion,
    );
    if (!row || row.tekId !== input.tekId) {
      fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK ${input.tekId}:${input.tekVersion} of tenant "${descriptor.name}" was not found`,
        {
          tenant: descriptor.name,
          tekId: input.tekId,
          tekVersion: input.tekVersion,
        },
      );
    }
    if (row.status === status) return;
    const expectedStatus = row.status;
    if (status === 'disabled') {
      await this.keyStore.disableTek({
        descriptor,
        tenantIdentity: identity,
        tekId: input.tekId,
        tekVersion: input.tekVersion,
        expectedStatus,
        actor: this.actor,
      });
    } else {
      await this.keyStore.enableTek({
        descriptor,
        tenantIdentity: identity,
        tekId: input.tekId,
        tekVersion: input.tekVersion,
        expectedStatus,
        actor: this.actor,
      });
    }
  }

  /**
   * Guarded destruction of a disabled, non-current TEK version. The reference
   * and unfinished-job proof runs inside the deleting serializable transaction,
   * so a reference or job that appears after any preflight scan invalidates the
   * delete instead of being missed.
   */
  async destroyTek(input: YdbDestroyTekInput): Promise<YdbDestroyTekResult> {
    this.assertRuntimeCurrent();
    const { descriptor, identity } = this.resolveTekReference(input);
    return this.keyStore.destroyTek({
      descriptor,
      tenantIdentity: identity,
      tekId: input.tekId,
      tekVersion: input.tekVersion,
      ...(input.force !== undefined ? { force: input.force } : {}),
      actor: this.actor,
      assertNoReferences: async (trx) => {
        const referencesScanned = await this.countTekReferences(
          trx,
          descriptor,
          input.tekId,
          input.tekVersion,
        );
        await this.assertNoUnfinishedJobs(trx, descriptor);
        return referencesScanned;
      },
    });
  }

  private resolveTekReference(input: YdbTekReferenceInput): {
    descriptor: YdbTenantDescriptor;
    identity: YdbTenantIdentity;
  } {
    if (typeof input.tekId !== 'string' || input.tekId.length === 0) {
      fail('ENCRYPTION_KEY_NOT_FOUND', 'tekId must be a non-empty string');
    }
    if (!isPositiveInt64String(input.tekVersion)) {
      fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK version must be a canonical positive Int64 decimal string (got ` +
          `${JSON.stringify(input.tekVersion)})`,
        { tekVersion: String(input.tekVersion) },
      );
    }
    const descriptor = this.resolveDescriptor(input.keyspace);
    const identity = this.resolveTenantIdentity(descriptor, input.tenant);
    return { descriptor, identity };
  }

  /**
   * Bounded reference scan inside the deleting transaction: reads
   * `_ydb_envelope` of every registered table of the keyspace and parses it
   * in-process. Any unparsable envelope aborts the scan (absence of references
   * cannot be proven).
   */
  private async countTekReferences(
    executor: YdbExecutor,
    descriptor: YdbTenantDescriptor,
    tekId: string,
    tekVersion: string,
  ): Promise<number> {
    let scanned = 0;
    const tables = this.entityTables().filter(
      (table) =>
        table.config.mode !== 'legacy' &&
        table.config.tenantBinding?.descriptor.name === descriptor.name,
    );
    for (const table of tables) {
      let cursor: unknown[] | undefined;
      let done = false;
      while (!done) {
        const { rows } = await this.readEnvelopePage(
          executor,
          table,
          cursor,
          MAX_JOB_SCAN_ROWS,
        );
        for (const row of rows) {
          scanned += 1;
          const pk = encodeKeysetCheckpoint(
            table.keysetColumns,
            table.keysetColumns.map((column) => row[column.column]),
          );
          const bytes = toBytes(row[ENVELOPE_COLUMN]);
          const scheme = row[ENVELOPE_SCHEME_COLUMN];
          if (bytes === null || bytes.length === 0) {
            if (typeof scheme === 'string' && scheme.length > 0) {
              fail(
                'ENCRYPTION_ENVELOPE_INVALID',
                `cannot prove absence of TEK ${tekId}:${tekVersion} references: ` +
                  `row ${pk} of table "${table.meta.tableName}" has a scheme but no envelope`,
                { table: table.meta.tableName },
              );
            }
            continue;
          }
          let envelope: YdbEnvelopeV1;
          try {
            envelope = decodeEnvelope(bytes);
          } catch {
            fail(
              'ENCRYPTION_ENVELOPE_INVALID',
              `cannot prove absence of TEK ${tekId}:${tekVersion} references: ` +
                `row ${pk} of table "${table.meta.tableName}" has an unreadable envelope`,
              { table: table.meta.tableName },
            );
          }
          if (this.envelopeReferencesTek(envelope, tekId, tekVersion)) {
            fail(
              'ENCRYPTION_KEY_REFERENCED',
              `TEK ${tekId}:${tekVersion} is referenced by row ${pk} of table ` +
                `"${table.meta.tableName}"`,
              { tekId, tekVersion, table: table.meta.tableName },
            );
          }
        }
        if (rows.length < MAX_JOB_SCAN_ROWS) {
          done = true;
        } else {
          cursor = table.keysetColumns.map(
            (column) => rows[rows.length - 1][column.column],
          );
        }
      }
    }
    return scanned;
  }

  private async readEnvelopePage(
    executor: YdbExecutor,
    table: EntityTableInfo,
    cursor: readonly unknown[] | undefined,
    limit: number,
  ): Promise<{ rows: Record<string, unknown>[] }> {
    const projection = [ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN];
    const where =
      cursor !== undefined
        ? `WHERE (${buildKeysetWhereSql(table.keysetColumns)}) `
        : '';
    const sql =
      `SELECT ${table.keysetColumns
        .map((column) => quoteIdentifier(column.column))
        .concat(projection.map(quoteIdentifier))
        .join(', ')} FROM ${quoteIdentifier(table.meta.tableName)} ${where}` +
      `ORDER BY ${buildKeysetOrderBySql(table.keysetColumns)} LIMIT ${limit}`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    if (cursor !== undefined) {
      bindKeysetCursor(query, table.keysetColumns, cursor);
    }
    const result = (await query) as unknown as Record<string, unknown>[][];
    return { rows: result[0] ?? [] };
  }

  private envelopeReferencesTek(
    envelope: YdbEnvelopeV1,
    tekId: string,
    tekVersion: string,
  ): boolean {
    const matches = (reference?: {
      tekId?: string;
      tekVersion?: string;
    }): boolean =>
      reference?.tekId === tekId && reference.tekVersion === tekVersion;
    if (
      envelope.eek?.wrapping.kind === 'tek' &&
      matches(envelope.eek.wrapping.reference)
    ) {
      return true;
    }
    return Object.values(envelope.fields).some(
      (entry) => entry.key.kind === 'tek' && matches(entry.key.reference),
    );
  }

  /**
   * Unfinished dependent jobs block destruction. Unscoped jobs (for example a
   * `rewrapMek` job without a keyspace filter) may cover the keyspace and fail
   * closed; a truncated scan also fails closed. The scan uses the deleting
   * transaction so a concurrently registered job invalidates it.
   */
  private async assertNoUnfinishedJobs(
    executor: YdbExecutor,
    descriptor: YdbTenantDescriptor,
  ): Promise<void> {
    const tables = this.entityTables();
    for (const state of ['pending', 'running', 'failed'] as const) {
      const rows = await this.jobStore.list(
        { state, limit: MAX_JOB_SCAN_ROWS },
        { executor },
      );
      if (rows.length >= MAX_JOB_SCAN_ROWS) {
        fail(
          'ENCRYPTION_KEY_REFERENCED',
          `cannot prove that no unfinished job references keyspace ` +
            `"${descriptor.name}": the ${state} job scan is truncated`,
          { keyspace: descriptor.name },
        );
      }
      for (const row of rows) {
        if (row.kind === 'createMissingTek') continue;
        const touches = this.jobTouchesKeyspace(row, descriptor, tables);
        if (touches !== false) {
          fail(
            'ENCRYPTION_KEY_REFERENCED',
            `keyspace "${descriptor.name}" has an unfinished ${state} job ` +
              `"${row.jobId}" that may reference its keys`,
            { keyspace: descriptor.name, jobId: row.jobId },
          );
        }
      }
    }
  }

  /**
   * True/undefined when a job may touch the keyspace (`undefined` = scope
   * cannot be proven), false only when it provably does not.
   */
  private jobTouchesKeyspace(
    row: YdbEncryptionJobRow,
    descriptor: YdbTenantDescriptor,
    tables: EntityTableInfo[],
  ): boolean | undefined {
    if (row.keyspace === descriptor.name) return true;
    if (row.keyspace !== undefined) return false;
    let target: Record<string, unknown>;
    try {
      target = this.readJobTarget(row);
    } catch {
      return undefined;
    }
    switch (row.kind) {
      case 'rewrapMek': {
        const keyspaces = target.keyspaces;
        if (keyspaces === undefined) return true;
        if (!Array.isArray(keyspaces)) return undefined;
        if (!keyspaces.every((name) => typeof name === 'string')) {
          return undefined;
        }
        return keyspaces.includes(descriptor.name);
      }
      case 'rotateTek':
        return typeof target.keyspace === 'string'
          ? target.keyspace === descriptor.name
          : undefined;
      case 'rotateEek':
      case 'moveTenant': {
        const tableName =
          row.tableName ??
          (typeof target.tableName === 'string' ? target.tableName : undefined);
        if (tableName === undefined) return undefined;
        const table = tables.find(
          (candidate) => candidate.meta.tableName === tableName,
        );
        if (!table) return undefined;
        return table.config.tenantBinding?.descriptor.name === descriptor.name;
      }
      default:
        return undefined;
    }
  }

  /** Clears restored job leases while preserving fencing tokens (spec §22.3). */
  async resetJobLeasesAfterRestore(
    input: YdbResetJobLeasesInput,
  ): Promise<YdbResetJobLeasesResult> {
    this.assertRuntimeCurrent();
    return this.jobStore.resetJobLeasesAfterRestore(input);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Rotation / move orchestration (strategies injected by WS4b2)
  // ───────────────────────────────────────────────────────────────────────────

  async rotateTek(input: YdbRotateTekInput): Promise<YdbEncryptionJobHandle> {
    this.assertRuntimeCurrent();
    const strategy = this.requireStrategy('rotateTek', 'rotateTek');
    const descriptor = this.resolveDescriptor(input.keyspace);
    const identity = this.resolveTenantIdentity(descriptor, input.tenant);
    const mode = this.resolveKeyspaceMode(descriptor);
    assertRotationMode('rotateTek', input.strategy, mode);
    const row = await this.jobStore.createJob({
      kind: 'rotateTek',
      keyspace: descriptor.name,
      tenantPk: identity.primaryKeyValue,
      strategy: input.strategy,
      mode,
      targetRef: {
        keyspace: descriptor.name,
        tenant: identity,
        strategy: input.strategy,
      },
      manifest: {
        keyspace: descriptor.name,
        strategy: input.strategy,
        escrow: this.escrowManifest(input.escrow ?? this.options.escrow),
      },
      prepare: this.prepareHook(strategy, input),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row.row, input);
  }

  async rewrapMek(
    input: YdbRewrapMekInput = {},
  ): Promise<YdbEncryptionJobHandle> {
    this.assertRuntimeCurrent();
    const strategy = this.requireStrategy('rewrapMek', 'rewrapMek');
    const keyspaces = input.keyspaces?.map(
      (ref) => this.resolveDescriptor(ref).name,
    );
    const entities = input.entities?.map((entity) =>
      this.describeEntityRef(entity),
    );
    if (input.targetMasterProviderId !== undefined) {
      if (!this.runtime.registry.master.has(input.targetMasterProviderId)) {
        fail(
          'ENCRYPTION_PROVIDER_NOT_REGISTERED',
          `master provider "${input.targetMasterProviderId}" is not registered`,
          { providerId: input.targetMasterProviderId },
        );
      }
    }
    const row = await this.jobStore.createJob({
      kind: 'rewrapMek',
      // The filter set is not part of the dedupe identity.
      dedupe: false,
      targetRef: {
        ...(keyspaces !== undefined ? { keyspaces } : {}),
        ...(entities !== undefined
          ? {
              entities: entities.map((entry) => ({
                name: entry.name,
                tableName: entry.tableName,
              })),
            }
          : {}),
        ...(input.targetMasterProviderId !== undefined
          ? { mekProviderId: input.targetMasterProviderId }
          : {}),
      },
      manifest: {
        ...(input.targetMasterProviderId !== undefined
          ? { mekProviderId: input.targetMasterProviderId }
          : {}),
      },
      prepare: this.prepareHook(strategy, input),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row.row, input);
  }

  async rotateEek(input: YdbRotateEekInput): Promise<YdbEncryptionJobHandle> {
    this.assertRuntimeCurrent();
    const strategy = this.requireStrategy('rotateEek', 'rotateEek');
    const table = this.requireEntityTable(input.entity);
    if (!table.enrolled || table.config.mode === 'legacy') {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `entity "${table.entity.name}" uses mode "${table.config.mode}" and has no EEK to rotate`,
        { entity: table.entity.name },
      );
    }
    const pk = this.resolveEntityPk(table, input.pk);
    const keyspace = table.config.tenantBinding?.descriptor.name;
    const row = await this.jobStore.createJob({
      kind: 'rotateEek',
      // Per-row operation: the dedupe identity carries no row.
      dedupe: false,
      entityName: table.entity.name,
      tableName: table.meta.tableName,
      ...(keyspace !== undefined ? { keyspace } : {}),
      targetRef: {
        entity: table.entity.name,
        tableName: table.meta.tableName,
        pk,
      },
      manifest: {
        escrow: this.escrowManifest(input.escrow ?? this.options.escrow),
      },
      prepare: this.prepareHook(strategy, input),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row.row, input);
  }

  async moveTenant(input: YdbMoveTenantInput): Promise<YdbEncryptionJobHandle> {
    this.assertRuntimeCurrent();
    const strategy = this.requireStrategy('moveTenant', 'moveTenant');
    const table = this.requireEntityTable(input.entity);
    const binding = table.config.tenantBinding;
    if (!binding) {
      fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `entity "${table.entity.name}" has no tenant binding; moveTenant requires a ` +
          'tenant-bound (full or per-tenant) entity',
        { entity: table.entity.name },
      );
    }
    const hasSingle = input.from !== undefined || input.to !== undefined;
    const hasPairs = input.pairs !== undefined;
    if (hasSingle === hasPairs) {
      stateInvalid('moveTenant requires exactly one of (from + to) or pairs');
    }
    if (hasSingle && (input.from === undefined || input.to === undefined)) {
      stateInvalid('moveTenant requires both from and to for a single move');
    }
    let persistedTarget: Record<string, unknown>;
    if (input.pairs !== undefined) {
      if (isAsyncPairs(input.pairs)) {
        persistedTarget = { pairs: 'stream' };
      } else {
        if (input.pairs.length > MAX_PERSISTED_TENANTS) {
          fail(
            'ENCRYPTION_MODE_INVALID',
            `explicit moveTenant input is limited to ${MAX_PERSISTED_TENANTS} pairs ` +
              'so the destination scope can be persisted for verification',
          );
        }
        persistedTarget = {
          pairs: input.pairs.map((pair) => ({
            from: this.resolveTenantInput(table, pair.from),
            to: this.resolveTenantInput(table, pair.to),
          })),
        };
      }
    } else {
      persistedTarget = {
        from: this.resolveTenantInput(table, input.from!),
        to: this.resolveTenantInput(table, input.to!),
      };
    }
    const keyspace = binding.descriptor.name;
    const row = await this.jobStore.createJob({
      kind: 'moveTenant',
      entityName: table.entity.name,
      tableName: table.meta.tableName,
      keyspace,
      // Explicit pair lists are not part of the dedupe identity.
      dedupe: false,
      targetRef: {
        entity: table.entity.name,
        tableName: table.meta.tableName,
        keyspace,
        ...persistedTarget,
      },
      manifest: {},
      prepare: this.prepareHook(strategy, input),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row.row, input);
  }

  private prepareHook<Input>(
    strategy: YdbEncryptionStrategy<Input>,
    input: Input,
  ):
    | ((context: {
        trx: YdbExecutor;
        jobId: string;
        row: YdbEncryptionJobRow;
      }) => Promise<YdbEncryptionStrategyJobPreparation | undefined>)
    | undefined {
    if (!strategy.prepareJob) return undefined;
    const prepare = strategy.prepareJob.bind(strategy);
    return async (context) =>
      prepare({
        context: this.context,
        input,
        jobId: context.jobId,
        trx: context.trx,
      });
  }

  private escrowManifest(
    escrow:
      { outputPath?: string; rewrapWith?: string; sink?: unknown } | undefined,
  ): Record<string, unknown> | null {
    if (escrow === undefined) return null;
    return {
      ...(escrow.outputPath !== undefined
        ? { outputPath: escrow.outputPath }
        : {}),
      ...(escrow.rewrapWith !== undefined
        ? { rewrapWith: escrow.rewrapWith }
        : {}),
      sink: escrow.sink !== undefined,
    };
  }

  private describeEntityRef(entity: typeof YdbBaseEntity | string): {
    entity?: string;
    tableName?: string;
    name: string;
  } {
    if (typeof entity === 'string') {
      const found = this.entityTables().find((table) =>
        entityMatches(table, entity),
      );
      if (!found) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `entity "${entity}" is not part of this encryption configuration`,
          { entity },
        );
      }
      return {
        name: found.entity.name,
        entity: found.entity.name,
        tableName: found.meta.tableName,
      };
    }
    // Class references go through the same configured-entity allowlist as
    // string references: a decorated class that is not part of this
    // configuration must not force a rewrap over an unscoped table.
    const found = this.requireEntityTable(entity);
    return {
      name: found.entity.name,
      entity: found.entity.name,
      tableName: found.meta.tableName,
    };
  }

  private requireStrategy<K extends keyof YdbEncryptionRotationStrategies>(
    key: K,
    label: string,
  ): YdbEncryptionRotationStrategies[K] {
    const strategy = this.strategies?.[key];
    if (!strategy) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `${label} requires an injected YdbEncryptionRotationStrategies implementation; ` +
          'none was provided to YdbEncryptionManager (row-rewriting work is not ' +
          'implemented in this package)',
      );
    }
    return strategy;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Job handles
  // ───────────────────────────────────────────────────────────────────────────

  /** Returns a handle for an existing job (CLI `encryption:job:run`). */
  async getJobHandle(jobId: string): Promise<YdbEncryptionJobHandle> {
    this.assertRuntimeCurrent();
    return this.createHandle(await this.jobStore.requireJob(jobId), undefined);
  }

  private createHandle(
    row: YdbEncryptionJobRow,
    input: unknown,
  ): YdbEncryptionJobHandle {
    return new YdbManagerJobHandle(this, row, input);
  }

  /** @internal Executes one job attempt through the job runner. */
  async runJob(
    jobId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<YdbEncryptionJobRunResult> {
    this.assertRuntimeCurrent();
    const job = await this.jobStore.requireJob(jobId);
    const effectiveSignal = signal ?? this.signal;
    let plan: YdbEncryptionStrategyPlan;
    if (job.kind === 'createMissingTek') {
      plan = this.createMissingTekPlan(
        job,
        input as YdbCreateMissingTekInput | undefined,
      );
    } else {
      const strategy = this.strategyForKind(job.kind);
      plan = await strategy.createHandler({
        context: this.context,
        job,
        ...(input !== undefined ? { input } : {}),
      });
    }
    try {
      return await this.jobRunner
        .run({
          jobId,
          handler: plan.handler,
          checkpointColumns: plan.checkpointColumns,
          ...(input !== undefined &&
          typeof (input as { batchSize?: unknown }).batchSize === 'number'
            ? { batchSize: (input as { batchSize: number }).batchSize }
            : {}),
          ...(this.options.leaseMs !== undefined
            ? { leaseMs: this.options.leaseMs }
            : {}),
          ...(this.options.heartbeatMs !== undefined
            ? { heartbeatMs: this.options.heartbeatMs }
            : {}),
          ...(this.options.maxVerificationPages !== undefined
            ? { maxVerificationPages: this.options.maxVerificationPages }
            : {}),
          ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
        })
        .then((result) => withJobWarnings(result, job));
    } finally {
      // Escrow sinks are owned by the run, not by the caller's handle
      // (contract J.3); a finalize failure must not mask the job outcome.
      if (plan.finalize !== undefined) {
        try {
          await plan.finalize();
        } catch {
          // Best effort: the sink already reported its own failure.
        }
      }
    }
  }

  /** @internal Current status/result projection of one job. */
  async jobStatus(jobId: string): Promise<YdbEncryptionJobStatus> {
    this.assertRuntimeCurrent();
    return this.jobStore.status(jobId);
  }

  /**
   * Persisted result projection. Counters are committed under the job fence by
   * every batch, so a reopened handle sees the committed totals; a never-run
   * job reports zeros with its pending state.
   */
  async jobResult(jobId: string): Promise<YdbEncryptionJobRunResult> {
    this.assertRuntimeCurrent();
    const row = await this.jobStore.requireJob(jobId);
    let verification: YdbEncryptionVerification | undefined;
    if (row.verificationState !== undefined) {
      const progress = parseVerificationProgress(row.verificationState);
      verification = {
        checkedRows: progress.checkedRows,
        okRows: progress.okRows,
        issues: progress.issues,
        coverageLimitations: progress.coverageLimitations,
      };
    }
    return withJobWarnings(
      {
        jobId: row.jobId,
        kind: row.kind,
        state: row.state,
        batchesProcessed: row.batchesProcessed,
        rowsProcessed: row.rowsProcessed,
        ...(row.checkpoint !== undefined ? { checkpoint: row.checkpoint } : {}),
        ...(verification !== undefined ? { verification } : {}),
        ...(row.errorCode !== undefined
          ? {
              error: {
                code: row.errorCode,
                message: row.errorMessage ?? '',
              },
            }
          : {}),
      },
      row,
    );
  }

  private strategyForKind(
    kind: YdbEncryptionJobKind,
  ): YdbEncryptionStrategy<unknown> {
    switch (kind) {
      case 'rotateTek':
        return this.requireStrategy('rotateTek', 'rotateTek');
      case 'rewrapMek':
        return this.requireStrategy('rewrapMek', 'rewrapMek');
      case 'rotateEek':
        return this.requireStrategy('rotateEek', 'rotateEek');
      case 'moveTenant':
        return this.requireStrategy('moveTenant', 'moveTenant');
      default:
        fail(
          'ENCRYPTION_JOB_STATE_INVALID',
          `job kind "${kind}" cannot be executed in this release`,
        );
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // createMissingTek handler
  // ───────────────────────────────────────────────────────────────────────────

  private createMissingTekPlan(
    job: YdbEncryptionJobRow,
    input: YdbCreateMissingTekInput | undefined,
  ): YdbEncryptionStrategyPlan {
    const target = this.readJobTarget(job);
    const keyspace =
      typeof target.keyspace === 'string' ? target.keyspace : job.keyspace;
    if (keyspace === undefined) {
      stateInvalid(`job "${job.jobId}" has no keyspace to create TEKs for`);
    }
    const descriptor = this.resolveDescriptor(keyspace);
    const tenantSource = target.tenantSource;
    const checkpointColumns = this.keysetOfDescriptor(descriptor);

    if (tenantSource === 'discover') {
      if (!descriptor.localEntity) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `tenant discovery for keyspace "${descriptor.name}" requires a local tenant entity`,
          { keyspace: descriptor.name },
        );
      }
      return {
        checkpointColumns,
        handler: new CreateMissingTekHandler({
          keyStore: this.keyStore,
          descriptor,
          source: 'discover',
        }),
      };
    }
    if (tenantSource === 'explicit') {
      // Execution always follows the PERSISTED normalized order: a reattached
      // or deduped submission with another order must not skip a tenant that the
      // committed checkpoint has not reached yet.
      const persisted = target.tenants;
      if (!Array.isArray(persisted) || persisted.length === 0) {
        return stateInvalid(
          `job "${job.jobId}" has no persisted explicit tenant list`,
        );
      }
      const identities = persisted.map((entry) =>
        this.resolveTenantIdentity(descriptor, entry as YdbTenantIdentityInput),
      );
      return {
        checkpointColumns,
        handler: new CreateMissingTekHandler({
          keyStore: this.keyStore,
          descriptor,
          source: 'explicit',
          identities,
        }),
      };
    }
    if (tenantSource === 'async') {
      const tenants = input?.tenants;
      if (tenants === undefined || !isAsyncTenants(tenants as never)) {
        return stateInvalid(
          `job "${job.jobId}" was created from an application AsyncIterable; ` +
            're-supply the tenants with createMissingTek({ ... , reattach }) to resume it',
        );
      }
      return {
        checkpointColumns,
        handler: new CreateMissingTekHandler({
          keyStore: this.keyStore,
          descriptor,
          source: 'async',
          iterable: tenants as AsyncIterable<YdbTenantIdentityInput>,
          ...(input?.signal !== undefined ? { signal: input.signal } : {}),
          ...(this.options.streamIdentityBudget !== undefined
            ? { identityBudget: this.options.streamIdentityBudget }
            : {}),
        }),
      };
    }
    return stateInvalid(
      `job "${job.jobId}" has an unknown createMissingTek tenant source`,
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Shared resolution helpers
  // ───────────────────────────────────────────────────────────────────────────

  private entityTables(): EntityTableInfo[] {
    const tables: EntityTableInfo[] = [];
    for (const entity of this.entities) {
      const logicalMeta = getYdbEntityMetadata(entity);
      if (!logicalMeta) continue;
      const meta = resolveEntityTableMetadata(logicalMeta, this.runtime.prefix);
      const config = this.runtime.getEntityConfig(entity);
      const schema = getPhysicalDbSchema(meta);
      const keysetColumns: YdbKeysetColumn[] = [];
      for (const property of getPhysicalPrimaryKeys(meta)) {
        const type = schema[property] as YdbPrimitive | undefined;
        if (type === undefined) {
          fail(
            'ENCRYPTION_MODE_INVALID',
            `entity "${entity.name}" primary key "${property}" has no physical column type`,
            { entity: entity.name },
          );
        }
        keysetColumns.push({ column: property, type });
      }
      const tenantColumns: YdbKeysetColumn[] =
        config.tenantBinding?.columns.map((column) => ({
          column: column.column,
          type: column.type,
        })) ?? [];
      tables.push({
        entity,
        meta,
        config,
        keysetColumns,
        tenantColumns,
        encryptedFields: meta.encryptedFields.map((field) => field.propertyKey),
        enrolled: isEntityEnvelopeEnrolled(meta, this.runtime),
      });
    }
    return tables;
  }

  private requireEntityTable(
    entity: typeof YdbBaseEntity | string,
  ): EntityTableInfo {
    let found: EntityTableInfo | undefined;
    if (typeof entity === 'string') {
      found = this.entityTables().find((table) => entityMatches(table, entity));
    } else {
      found = this.entityTables().find((table) => table.entity === entity);
    }
    if (!found) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `entity "${typeof entity === 'string' ? entity : entity.name}" is not part ` +
          'of this encryption configuration',
        { entity: typeof entity === 'string' ? entity : entity.name },
      );
    }
    return found;
  }

  private resolveDescriptor(ref: YdbTenantKeyspaceRef): YdbTenantDescriptor {
    if (typeof ref === 'string') {
      const known = getReferencedTenantDescriptors(this.entities).find(
        (descriptor) => descriptor.name === ref,
      );
      if (known) return this.runtime.resolveTenantDescriptor(known);
      return this.runtime.getTenantDescriptor(ref);
    }
    return this.runtime.getTenantDescriptor(ref);
  }

  private keysetOfDescriptor(
    descriptor: YdbTenantDescriptor,
  ): YdbKeysetColumn[] {
    return descriptor.primaryKey.map((component) => ({
      column: component.property,
      type: component.type,
    }));
  }

  private resolveTenantIdentity(
    descriptor: YdbTenantDescriptor,
    input: YdbTenantIdentityInput,
  ): YdbTenantIdentity {
    if (hasTenantIdentityShape(input)) {
      if (input.name !== descriptor.name) {
        fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `tenant identity name "${input.name}" does not match keyspace ` +
            `"${descriptor.name}"`,
          { keyspace: descriptor.name },
        );
      }
      parseKeysetCheckpoint(
        input.primaryKeyValue,
        this.keysetOfDescriptor(descriptor),
      );
      return { name: descriptor.name, primaryKeyValue: input.primaryKeyValue };
    }
    const record = input;
    const values = descriptor.primaryKey.map(
      (component) => record[component.property],
    );
    if (values.some((value) => value === undefined || value === null)) {
      fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant identity for keyspace "${descriptor.name}" is missing primary key ` +
          `component(s) ${descriptor.primaryKey
            .map((component) => component.property)
            .join(', ')}`,
        { keyspace: descriptor.name },
      );
    }
    const primaryKeyValue = encodeKeysetCheckpoint(
      this.keysetOfDescriptor(descriptor),
      values,
    );
    return { name: descriptor.name, primaryKeyValue };
  }

  private resolveTenantInput(
    table: EntityTableInfo,
    input: YdbTenantIdentityInput,
  ): YdbTenantIdentity {
    const descriptor = table.config.tenantBinding?.descriptor;
    if (!descriptor) {
      fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `entity "${table.entity.name}" has no tenant binding`,
        { entity: table.entity.name },
      );
    }
    return this.resolveTenantIdentity(descriptor, input);
  }

  private resolveEntityPk(
    table: EntityTableInfo,
    pk: Record<string, unknown> | string,
  ): string {
    if (typeof pk === 'string') {
      parseKeysetCheckpoint(pk, table.keysetColumns);
      return pk;
    }
    const values = table.keysetColumns.map((column) => pk[column.column]);
    if (values.some((value) => value === undefined || value === null)) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `primary key of "${table.entity.name}" is incomplete`,
        { entity: table.entity.name },
      );
    }
    return encodeKeysetCheckpoint(table.keysetColumns, values);
  }

  /** Resolves the unique effective mode of every entity bound to a keyspace. */
  private resolveKeyspaceMode(
    descriptor: YdbTenantDescriptor,
  ): YdbEncryptionMode {
    const modes = new Set<YdbEncryptionMode>();
    for (const table of this.entityTables()) {
      if (table.config.tenantBinding?.descriptor.name === descriptor.name) {
        modes.add(table.config.mode);
      }
    }
    if (modes.size === 0) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant keyspace "${descriptor.name}" is not referenced by any configured ` +
          'entity, so no rotation mode can be resolved',
        { keyspace: descriptor.name },
      );
    }
    if (modes.size > 1) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant keyspace "${descriptor.name}" is referenced by entities with ` +
          `conflicting modes (${[...modes].sort().join(', ')})`,
        { keyspace: descriptor.name },
      );
    }
    return [...modes][0];
  }
}

type TenantSource = 'discover' | 'explicit' | 'async';

interface CreateMissingTekHandlerDeps {
  keyStore: YdbTekStore;
  descriptor: YdbTenantDescriptor;
  source: TenantSource;
  identities?: readonly YdbTenantIdentity[];
  iterable?: AsyncIterable<YdbTenantIdentityInput>;
  signal?: AbortSignal;
  /** Bounded duplicate-tracking budget (default 100 000 identities). */
  identityBudget?: number;
}

/**
 * `createMissingTek` batch handler.
 *
 * Every read of the tenant row and every key-family write uses the runner's
 * fenced batch transaction: a stale worker cannot commit key state, a tenant
 * deleted after enqueue cannot receive a family, and the checkpoint advances
 * only from the committed cursor. A batch buffer is retried as-is when the
 * previous transaction did not commit.
 */
class CreateMissingTekHandler implements YdbJobRunHandler {
  private readonly keyStore: YdbTekStore;
  private readonly descriptor: YdbTenantDescriptor;
  private readonly source: TenantSource;
  private readonly identities?: readonly YdbTenantIdentity[];
  private readonly iterable?: AsyncIterable<YdbTenantIdentityInput>;
  private readonly signal?: AbortSignal;
  /** Bounded duplicate-tracking budget (streamed sources only). */
  private readonly identityBudget: number;
  private iterator?: AsyncIterator<YdbTenantIdentityInput>;
  private iteratorDone = false;
  private iteratorCursorSatisfied = false;
  /**
   * Identities already committed (or observed before the persisted checkpoint
   * while replaying a streamed source). Duplicates can never be committed, so
   * reattachment can always resume unambiguously. Bounded by
   * `identityBudget`: a larger stream fails closed instead of growing memory
   * without limit.
   */
  private readonly seen = new Set<string>();
  /**
   * Sticky failure of the streamed source itself (e.g. a duplicate inside the
   * replayed committed prefix). The iterator is already advanced when this is
   * detected, so every retry must fail the same way instead of continuing
   * past the corrupt prefix.
   */
  private fatalSourceError?: Error;
  private pending?: {
    identities: YdbTenantIdentity[];
    done: boolean;
    produced?: string;
  };

  constructor(deps: CreateMissingTekHandlerDeps) {
    this.keyStore = deps.keyStore;
    this.descriptor = deps.descriptor;
    this.source = deps.source;
    this.identities = deps.identities;
    this.iterable = deps.iterable;
    this.signal = deps.signal;
    this.identityBudget = deps.identityBudget ?? DEFAULT_STREAM_IDENTITY_BUDGET;
  }

  /**
   * Records one streamed identity for duplicate detection, failing closed when
   * the bounded budget is exhausted.
   */
  private trackIdentity(identity: string): void {
    if (this.seen.has(identity)) return;
    assertStreamIdentityBudget(this.seen.size + 1, this.identityBudget);
    this.seen.add(identity);
  }

  async runBatch(input: {
    trx: YdbExecutor;
    checkpoint?: string;
    batchSize: number;
    signal?: AbortSignal;
  }): Promise<YdbJobBatchOutcome> {
    const signal = input.signal ?? this.signal;
    const batch = await this.resolveBatch(
      input.trx,
      input.batchSize,
      input.checkpoint,
      signal,
    );
    // The streamed batch is consumed here, before any fallible write. Buffer it
    // now so a failed transaction replays exactly these identities instead of
    // consuming the next ones; the buffer is discarded only when the committed
    // checkpoint is observed by `resolveBatch`.
    const pending: NonNullable<CreateMissingTekHandler['pending']> = {
      identities: batch.identities,
      done: batch.done,
    };
    // Buffer BEFORE validation so a rejected batch is replayed unchanged on
    // retry instead of consuming later tenants.
    this.pending = pending;
    // Reject duplicates before any write: a committed duplicate would make the
    // canonical-PK checkpoint ambiguous on resume. Only a batch-local set is
    // allocated here; cross-batch identities are kept for streams only.
    const batchIdentities = new Set<string>();
    for (const identity of batch.identities) {
      if (
        this.seen.has(identity.primaryKeyValue) ||
        batchIdentities.has(identity.primaryKeyValue)
      ) {
        throw new Error(
          'createMissingTek tenant source repeated an identity; streamed ' +
            'sources must yield strictly unique tenants',
        );
      }
      batchIdentities.add(identity.primaryKeyValue);
    }
    if (this.source === 'async') {
      // Check the whole batch BEFORE any fallible write: a post-commit check
      // would allow an over-budget batch to commit or a final batch to finish
      // unvalidated.
      assertStreamIdentityBudget(
        this.seen.size + batchIdentities.size,
        this.identityBudget,
      );
    }
    for (const identity of batch.identities) {
      signal?.throwIfAborted();
      if (this.descriptor.source === 'local') {
        await assertLocalTenantRow(
          input.trx,
          this.descriptor,
          identity,
          signal,
        );
      }
      const existing = await this.keyStore.getStateRow(
        this.descriptor,
        identity,
        { executor: input.trx },
      );
      if (existing) continue;
      const prepared = await this.keyStore.prepareTenantKeyFamily(
        this.descriptor,
        identity,
        signal,
      );
      try {
        await this.keyStore.insertPreparedKeyFamily(prepared, input.trx);
      } finally {
        prepared.material.fill(0);
      }
    }
    const rowsProcessed = batch.identities.length;
    const produced =
      batch.identities[batch.identities.length - 1]?.primaryKeyValue;
    if (
      produced !== undefined &&
      produced === input.checkpoint &&
      rowsProcessed > 0
    ) {
      // A repeated tenant makes the output checkpoint equal the input one, so
      // a failed commit could be mistaken for progress. Reject the ambiguous
      // stream instead of silently skipping or re-processing an occurrence.
      // A poison source is a batch failure (recorded as a failed, resumable
      // job), not a lease/state violation.
      throw new Error(
        'createMissingTek stream repeated a tenant that is already checkpointed',
      );
    }
    pending.produced = produced;
    if (batch.done) {
      return {
        done: true,
        rowsProcessed,
        ...(produced !== undefined ? { checkpoint: produced } : {}),
      };
    }
    if (produced === undefined) {
      stateInvalid('createMissingTek batch produced no tenant identity');
    }
    return { done: false, checkpoint: produced, rowsProcessed };
  }

  private async resolveBatch(
    trx: YdbExecutor,
    batchSize: number,
    checkpoint: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ identities: YdbTenantIdentity[]; done: boolean }> {
    if (this.pending) {
      const committed =
        this.pending.produced !== undefined
          ? checkpoint === this.pending.produced
          : this.pending.identities.length === 0;
      if (!committed) {
        // The previous attempt was not observed as committed: replay the exact
        // same batch. This includes the very first batch, whose checkpoint is
        // undefined both before and after a failed attempt.
        return {
          identities: this.pending.identities,
          done: this.pending.done,
        };
      }
      if (this.source === 'async') {
        for (const identity of this.pending.identities) {
          this.trackIdentity(identity.primaryKeyValue);
        }
      }
      this.pending = undefined;
    }
    switch (this.source) {
      case 'discover':
        return this.discoverBatch(trx, batchSize, checkpoint);
      case 'explicit':
        return this.explicitBatch(batchSize, checkpoint);
      case 'async':
        return this.iterableBatch(batchSize, checkpoint, signal);
    }
  }

  private async discoverBatch(
    trx: YdbExecutor,
    batchSize: number,
    checkpoint: string | undefined,
  ): Promise<{ identities: YdbTenantIdentity[]; done: boolean }> {
    if (!this.descriptor.localEntity || !this.descriptor.localTableName) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant discovery for keyspace "${this.descriptor.name}" requires a local tenant entity`,
        { keyspace: this.descriptor.name },
      );
    }
    const columns = this.descriptor.primaryKey.map((component) => ({
      column: component.property,
      type: component.type,
    }));
    const cursor =
      checkpoint !== undefined
        ? parseKeysetCheckpoint(checkpoint, columns)
        : undefined;
    const where =
      cursor !== undefined ? `WHERE (${buildKeysetWhereSql(columns)}) ` : '';
    const sql =
      `SELECT ${columns.map((column) => quoteIdentifier(column.column)).join(', ')} ` +
      `FROM ${quoteIdentifier(this.descriptor.localTableName)} ${where}` +
      `ORDER BY ${buildKeysetOrderBySql(columns)} LIMIT ${batchSize}`;
    const query = trx([sql] as unknown as TemplateStringsArray);
    if (cursor !== undefined) {
      bindKeysetCursor(query, columns, cursor);
    }
    const result = (await query) as unknown as Record<string, unknown>[][];
    const rows = result[0] ?? [];
    return {
      identities: rows.map((row) => ({
        name: this.descriptor.name,
        primaryKeyValue: encodeKeysetCheckpoint(
          columns,
          columns.map((column) => row[column.column]),
        ),
      })),
      done: rows.length < batchSize,
    };
  }

  private explicitBatch(
    batchSize: number,
    checkpoint: string | undefined,
  ): { identities: YdbTenantIdentity[]; done: boolean } {
    const list = this.identities ?? [];
    let start = 0;
    if (checkpoint !== undefined) {
      const index = list.findIndex(
        (identity) => identity.primaryKeyValue === checkpoint,
      );
      if (index < 0) {
        stateInvalid(
          `createMissingTek checkpoint is not in the persisted tenant list of ` +
            `"${this.descriptor.name}"`,
        );
      }
      start = index + 1;
    }
    const slice = list.slice(start, start + batchSize);
    return {
      identities: [...slice],
      done: start + slice.length >= list.length,
    };
  }

  private async iterableBatch(
    batchSize: number,
    checkpoint: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ identities: YdbTenantIdentity[]; done: boolean }> {
    if (this.fatalSourceError !== undefined) {
      throw this.fatalSourceError;
    }
    if (!this.iterable) {
      stateInvalid(
        `createMissingTek job of keyspace "${this.descriptor.name}" has no tenant source`,
      );
    }
    const fresh = this.iterator === undefined;
    this.iterator ??= this.iterable[Symbol.asyncIterator]();
    if (fresh) {
      // A fresh handler with a persisted checkpoint must skip the already
      // committed prefix; a live stream at a later batch is already past it.
      this.iteratorCursorSatisfied = checkpoint === undefined;
    }
    const identities: YdbTenantIdentity[] = [];
    while (!this.iteratorDone && identities.length < batchSize) {
      signal?.throwIfAborted();
      const next = await this.iterator.next();
      if (next.done) {
        this.iteratorDone = true;
        break;
      }
      const identity = this.normalize(next.value);
      if (!this.iteratorCursorSatisfied) {
        if (checkpoint !== undefined) {
          if (this.seen.has(identity.primaryKeyValue)) {
            // A replayed prefix must be strictly unique too: otherwise the
            // committed checkpoint does not identify one occurrence. The
            // iterator already advanced, so retain the failure across retries.
            this.fatalSourceError = new Error(
              'createMissingTek replayed stream repeated an identity before the ' +
                'persisted checkpoint',
            );
            throw this.fatalSourceError;
          }
          this.trackIdentity(identity.primaryKeyValue);
          if (identity.primaryKeyValue !== checkpoint) {
            continue;
          }
          // The checkpoint identity itself is already committed: record it and
          // resume strictly after it.
          this.iteratorCursorSatisfied = true;
          continue;
        }
        this.iteratorCursorSatisfied = true;
      }
      identities.push(identity);
    }
    if (
      checkpoint !== undefined &&
      !this.iteratorCursorSatisfied &&
      this.iteratorDone
    ) {
      stateInvalid(
        `createMissingTek checkpoint is not in the re-supplied tenant stream of ` +
          `"${this.descriptor.name}"`,
      );
    }
    return { identities, done: this.iteratorDone };
  }

  private normalize(input: YdbTenantIdentityInput): YdbTenantIdentity {
    if (hasTenantIdentityShape(input)) {
      if (input.name !== this.descriptor.name) {
        fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `tenant identity name "${input.name}" does not match keyspace ` +
            `"${this.descriptor.name}"`,
          { keyspace: this.descriptor.name },
        );
      }
      parseKeysetCheckpoint(
        input.primaryKeyValue,
        this.descriptor.primaryKey.map((component) => ({
          column: component.property,
          type: component.type,
        })),
      );
      return {
        name: this.descriptor.name,
        primaryKeyValue: input.primaryKeyValue,
      };
    }
    const record = input;
    const values = this.descriptor.primaryKey.map(
      (component) => record[component.property],
    );
    if (values.some((value) => value === undefined || value === null)) {
      fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant identity for keyspace "${this.descriptor.name}" is missing primary ` +
          'key component(s)',
        { keyspace: this.descriptor.name },
      );
    }
    return {
      name: this.descriptor.name,
      primaryKeyValue: encodeKeysetCheckpoint(
        this.descriptor.primaryKey.map((component) => ({
          column: component.property,
          type: component.type,
        })),
        values,
      ),
    };
  }
}

/** Concrete job handle backed by the manager's job store and runner. */
class YdbManagerJobHandle implements YdbEncryptionJobHandle {
  readonly jobId: string;
  readonly kind: YdbEncryptionJobKind;
  private readonly manager: YdbEncryptionManager;
  private readonly input: unknown;

  constructor(
    manager: YdbEncryptionManager,
    row: YdbEncryptionJobRow,
    input: unknown,
  ) {
    this.manager = manager;
    this.jobId = row.jobId;
    this.kind = row.kind;
    this.input = input;
  }

  run(options?: { signal?: AbortSignal }): Promise<YdbEncryptionJobRunResult> {
    return this.manager.runJob(this.jobId, this.input, options?.signal);
  }

  status(): Promise<YdbEncryptionJobStatus> {
    return this.manager.jobStatus(this.jobId);
  }

  result(): Promise<YdbEncryptionJobRunResult> {
    return this.manager.jobResult(this.jobId);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Scope-owned construction (K.1 standalone path)
// ─────────────────────────────────────────────────────────────────────────────

interface AttachedManager {
  manager: YdbEncryptionManager;
  runtime?: YdbEncryptionRuntime;
}

const attachedManagers = new WeakMap<YdbOrmScope, AttachedManager>();

export interface YdbEncryptionManagerFactoryOptions {
  executor: YdbExecutor;
  entities: readonly (typeof YdbBaseEntity)[];
  /** ORM scope owning the runtime; default scope when omitted. */
  scope?: YdbOrmScope;
  /** Reuse an already built runtime (standalone configureEntities). */
  runtime?: YdbEncryptionRuntime;
  /** Required unless `runtime` is supplied. */
  encryption?: YdbEncryptionOptions;
  legacy?: LegacyEncryptionProviders;
  /**
   * Rotation/move strategies. Omitted: the built-in strategies are installed.
   * `null` explicitly disables them so rotation methods fail closed (the NestJS
   * integration uses this when no `YDB_ENCRYPTION_STRATEGIES` is provided).
   */
  strategies?: YdbEncryptionRotationStrategies | null;
  schemaInspector?: YdbEncryptionSchemaInspector;
  options?: YdbEncryptionManagerOptions;
}

/** Attaches a manager to an ORM scope (last attach wins). */
export function attachEncryptionManager(
  scope: YdbOrmScope,
  manager: YdbEncryptionManager,
  runtime?: YdbEncryptionRuntime,
): void {
  attachedManagers.set(scope, {
    manager,
    ...(runtime !== undefined ? { runtime } : {}),
  });
}

/** Detaches the manager of a scope (reconfigure/shutdown). */
export function detachEncryptionManager(scope: YdbOrmScope): void {
  attachedManagers.delete(scope);
}

/**
 * Returns the manager attached to the scope, failing with actionable wiring
 * instructions when none exists or when the scope was reconfigured with a
 * different (or no) encryption runtime.
 */
export function getEncryptionManager(
  scope: YdbOrmScope = getDefaultOrmScope(),
): YdbEncryptionManager {
  const found = attachedManagers.get(scope);
  if (!found) {
    throw new Error(
      `No encryption manager is attached to ORM scope "${scope.name}". ` +
        'Configure it with configureEntities(entities, { encryption }) or ' +
        'createEncryptionManager({ executor, entities, encryption }); NestJS: ' +
        'YdbCoreModule.forRootAsync({ encryption }).',
    );
  }
  if (
    found.runtime !== undefined &&
    getAttachedEncryptionRuntime(scope) !== found.runtime
  ) {
    detachEncryptionManager(scope);
    throw new Error(
      `The encryption manager of ORM scope "${scope.name}" is stale: the scope ` +
        'was reconfigured with another encryption runtime. Call ' +
        'getEncryptionManager() again after configureEntities({ encryption }) ' +
        'or createEncryptionManager(...).',
    );
  }
  return found.manager;
}

/**
 * Builds a manager for one ORM scope, sharing its executor, runtime, provider
 * registry, key cache and configured table names. Registers the manager on the
 * scope for `getEncryptionManager()`.
 */
export function createEncryptionManager(
  factory: YdbEncryptionManagerFactoryOptions,
): { manager: YdbEncryptionManager; runtime: YdbEncryptionRuntime } {
  const scope = factory.scope ?? getDefaultOrmScope();
  const ownsRuntime = factory.runtime === undefined;
  if (
    factory.runtime !== undefined &&
    getAttachedEncryptionRuntime(scope) !== factory.runtime
  ) {
    // A supplied runtime must already own the scope: registering a manager for
    // an unattached runtime would immediately be stale (and would replace a
    // working registration).
    fail(
      'ENCRYPTION_MODE_INVALID',
      'the supplied encryption runtime is not attached to the requested ORM ' +
        'scope; attach it first (configureEntities) or omit "runtime" so the ' +
        'factory creates and attaches one',
      { scope: scope.name },
    );
  }
  const runtime =
    factory.runtime ??
    createEncryptionRuntime(scope, factory.encryption, factory.legacy ?? {});
  try {
    // Validate and construct everything BEFORE touching the scope's attached
    // runtime/manager: a failed call must not replace or dispose a working
    // configuration.
    const masterId = runtime.registry.masterWriteId;
    const dataId = runtime.registry.dataWriteId;
    const master = masterId ? runtime.registry.master.get(masterId) : undefined;
    const data = dataId ? runtime.registry.data.get(dataId) : undefined;
    if (!master || !data) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        'createEncryptionManager requires registered master and data write providers',
        { scope: runtime.scopeName },
      );
    }
    const keyStore = new YdbTekStoreImpl({
      executor: factory.executor,
      master,
      data,
      resolveDescriptor: (name) => runtime.getTenantDescriptor(name),
      auditTableName: runtime.auditTableName,
      keyCache: runtime.keyCache,
    });
    const keyService = new YdbKeyServiceImpl({
      scopeName: runtime.scopeName,
      store: keyStore,
      cache: runtime.keyCache,
      registry: runtime.registry,
    });
    const audit = new YdbAuditStoreImpl({
      executor: factory.executor,
      tableName: runtime.auditTableName,
    });
    const jobStore = new YdbJobStoreImpl({
      executor: factory.executor,
      tableName: runtime.jobTableName,
      audit,
    });
    const jobRunner = new YdbJobRunnerImpl({ store: jobStore });
    const verifier = new YdbEnvelopeVerifier({ executor: factory.executor });
    const strategies =
      factory.strategies === null
        ? undefined
        : (factory.strategies ?? createEncryptionRotationStrategies());
    const manager = new YdbEncryptionManager({
      executor: factory.executor,
      runtime,
      scope,
      entities: factory.entities,
      keyStore,
      keyService,
      jobStore,
      jobRunner,
      verifier,
      audit,
      ...(strategies !== undefined ? { strategies } : {}),
      ...(factory.schemaInspector !== undefined
        ? { schemaInspector: factory.schemaInspector }
        : {}),
      ...(factory.options !== undefined ? { options: factory.options } : {}),
    });
    // Attach only after every validation/construction step succeeded.
    if (ownsRuntime) {
      attachEncryptionRuntime(scope, runtime);
    }
    attachEncryptionManager(scope, manager, runtime);
    return { manager, runtime };
  } catch (error) {
    if (ownsRuntime) {
      void runtime.dispose().catch(() => undefined);
    }
    throw error;
  }
}
