import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getEntityRuntime } from '../../entity/entity-runtime.js';
import type { YdbExecutor } from '../../core/interfaces.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { resolveRetrieveLimit } from '../../core/query-limits.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import { toSafeCount } from '../../core/safe-count.js';
import { mapToYdb } from '../../core/mapper.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
} from '../../metadata/entity-metadata.js';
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
import { YdbEncryptionError } from '../errors.js';
import {
  isEnvelopeMode,
  type YdbEncryptionMode,
} from '../config/ydb-encryption-options.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import {
  getReferencedTenantDescriptors,
  getTenantDescriptor,
  type YdbTenantDescriptor,
} from '../metadata/tenant-metadata.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../envelope/columns.js';
import { encodeKeysetCheckpoint } from '../jobs/keyset.js';
import { parseKeysetCheckpoint, type YdbKeysetColumn } from '../jobs/keyset.js';
import { buildKeysetPageSql, bindKeysetCursor } from '../jobs/keyset.js';
import { decodeEnvelope } from '../envelope/codec.js';
import type { YdbEnvelopeV1 } from '../envelope/types.js';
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
  toJobStatus,
  type YdbEncryptionJobRow,
  type YdbJobBatchOutcome,
  type YdbJobStore,
} from '../jobs/job-store.js';
import {
  type YdbJobRunHandler,
  type YdbJobRunner,
} from '../jobs/job-runner.js';
import {
  YdbEnvelopeVerifier,
  type YdbEnvelopeExpectation,
  type YdbEnvelopeVerificationTable,
} from '../jobs/verification.js';
import type { YdbTekStore } from '../keys/tek-store.js';
import type { YdbKeyService } from '../keys/key-service.js';
import type { YdbAuditStore } from '../keys/audit-store.js';
import type { YdbEncryptionRuntime } from './encryption-runtime.js';
import { YdbEnvelopeReader } from '../read/envelope-read.js';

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
   * Stable diagnostic codes: `KEY_STATE_MISSING`,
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

/** Read-only verification filter (contract A.15). */
export interface YdbEncryptionVerifyQuery {
  entity?: string;
  keyspace?: string;
  jobId?: string;
  /** Default 100, capped at 1000 rows per page. */
  batchSize?: number;
}

/**
 * Minimal schema inspector used by `init()`. `YdbSchemaSyncer` satisfies it;
 * production callers should pass it so column-level drift is diagnosed exactly.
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
}

/** Optional pre-registration output of a strategy (contract I.5 support). */
export interface YdbEncryptionStrategyJobPreparation {
  /** Additional persisted `target_ref` members (e.g. target TEK version). */
  targetRef?: Record<string, unknown>;
  /** Additional persisted non-secret manifest metadata. */
  manifest?: Record<string, unknown>;
}

/** Request of the optional pre-registration strategy hook. */
export interface YdbEncryptionStrategyRequest<Input> {
  context: YdbEncryptionStrategyContext;
  input: Input;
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
}

/** One rotation/move strategy (implemented by WS4b2). */
export interface YdbEncryptionStrategy<Input> {
  /**
   * Runs once, before the job row is created. Must not write job rows; it can
   * allocate/register target key state and return the public metadata that
   * belongs into `target_ref`/`manifest`.
   */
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
}

/** Explicit manager wiring (contract K.1). */
export interface YdbEncryptionManagerDeps {
  executor: YdbExecutor;
  runtime: YdbEncryptionRuntime;
  entities: readonly (typeof YdbBaseEntity)[];
  keyStore: YdbTekStore;
  keyService: YdbKeyService;
  jobStore: YdbJobStore;
  jobRunner: YdbJobRunner;
  verifier: YdbEnvelopeVerifier;
  /**
   * Audit sink exposed for orchestrator extensions. TEK lifecycle and job
   * transitions are audited atomically by the stores themselves.
   */
  audit?: YdbAuditStore;
  /** Rotation/move strategies; absence makes those methods fail closed. */
  strategies?: YdbEncryptionRotationStrategies;
  /** Exact schema inspector for `init()`; falls back to readable probes. */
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

interface DecryptRowIssue {
  tableName: string;
  pk: string;
  code: string;
  detail?: string;
}

const DEFAULT_STATUS_LIMIT = 100;
const MAX_TEK_SCAN_ROWS = 1000;
const MAX_JOB_SCAN_ROWS = 1000;
const MAX_VERIFICATION_PAGES_PER_CALL = 10;
/** Safety bound of the structural verify loop (pages, not rows). */
const MAX_VERIFY_LOOP_PAGES = 10_000;
const MAX_ISSUE_DETAIL_LENGTH = 300;

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function isPositiveInt64String(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

function sanitizeDetail(detail: string): string {
  const flattened = detail.replace(/\p{Cc}+/gu, ' ').trim();
  return flattened.length > MAX_ISSUE_DETAIL_LENGTH
    ? `${flattened.slice(0, MAX_ISSUE_DETAIL_LENGTH)}…`
    : flattened;
}

function describeError(error: unknown): { code: string; detail: string } {
  if (error instanceof YdbEncryptionError) {
    return { code: error.code, detail: sanitizeDetail(error.message) };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'ENCRYPTION_ENVELOPE_INVALID',
    detail: sanitizeDetail(message),
  };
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
  private readonly entities: readonly (typeof YdbBaseEntity)[];
  private readonly keyStore: YdbTekStore;
  private readonly keyService: YdbKeyService;
  private readonly jobStore: YdbJobStore;
  private readonly jobRunner: YdbJobRunner;
  private readonly verifier: YdbEnvelopeVerifier;
  private readonly strategies?: YdbEncryptionRotationStrategies;
  private readonly schemaInspector?: YdbEncryptionSchemaInspector;
  private readonly options: YdbEncryptionManagerOptions;
  readonly audit?: YdbAuditStore;

  constructor(deps: YdbEncryptionManagerDeps) {
    this.executor = deps.executor;
    this.runtime = deps.runtime;
    this.entities = deps.entities;
    this.keyStore = deps.keyStore;
    this.keyService = deps.keyService;
    this.jobStore = deps.jobStore;
    this.jobRunner = deps.jobRunner;
    this.verifier = deps.verifier;
    this.audit = deps.audit;
    this.strategies = deps.strategies;
    this.schemaInspector = deps.schemaInspector;
    this.options = deps.options ?? {};
  }

  private get context(): YdbEncryptionStrategyContext {
    return {
      executor: this.executor,
      runtime: this.runtime,
      entities: this.entities,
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
   * Idempotent creation of the internal encryption tables and schema
   * validation. Creates/extends tables only through DDL that YDB tolerates
   * being repeated; `dryRun` performs the same reads without any DDL.
   */
  async init(
    options: YdbEncryptionInitOptions = {},
  ): Promise<YdbEncryptionInitResult> {
    const schemaOptions = this.schemaOptions();
    const expected = buildEncryptionExpectedSchemas(schemaOptions);
    const result: YdbEncryptionInitResult = {
      createdTables: [],
      createdColumns: [],
      verifiedTables: [],
    };
    for (const table of expected) {
      if (this.schemaInspector) {
        await this.initTableWithInspector(
          table,
          options.dryRun === true,
          result,
        );
      } else {
        await this.initTableWithProbe(table, options.dryRun === true, result);
      }
    }
    return result;
  }

  private schemaOptions(): YdbEncryptionSchemaOptions {
    const mode = this.runtime.options?.mode ?? 'legacy';
    return {
      mode,
      tenantDescriptors: getReferencedTenantDescriptors(this.entities),
      jobTableName: this.runtime.jobTableName,
      auditTableName: this.runtime.auditTableName,
    };
  }

  private async initTableWithInspector(
    expected: ExpectedTableSchema,
    dryRun: boolean,
    result: YdbEncryptionInitResult,
  ): Promise<void> {
    const inspector = this.schemaInspector;
    if (!inspector) return;
    const existing = await inspector.describeTable(expected.tableName);
    if (!existing) {
      if (dryRun) {
        result.createdTables.push(expected.tableName);
        return;
      }
      await this.executeDdl(generateCreateTableYql(expected));
      result.createdTables.push(expected.tableName);
      return;
    }

    const check = checkTableSchema(expected, existing);
    if (!check.primaryKeyMatches) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `schema drift on table "${expected.tableName}": primary key differs from the ` +
          `expected [${expected.primaryKey.join(', ')}] (found ` +
          `[${existing.primaryKey.join(', ')}]); YDB cannot alter a primary key`,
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
    if (check.missingColumns.length > 0) {
      const columns = check.missingColumns.map(([name]) => name);
      if (!dryRun) {
        await this.executeDdl(
          generateAddColumnsYql(
            expected.tableName,
            check.missingColumns,
            expected.optionalColumns ?? [],
          ),
        );
      }
      result.createdColumns.push({ table: expected.tableName, columns });
    }
    result.verifiedTables.push(expected.tableName);
  }

  /**
   * Inspector-free path: a `LIMIT 0` probe validates that every expected column
   * is readable; a failed probe is reconciled by attempting CREATE TABLE. A
   * table that exists but fails the probe again is reported as schema drift.
   */
  private async initTableWithProbe(
    expected: ExpectedTableSchema,
    dryRun: boolean,
    result: YdbEncryptionInitResult,
  ): Promise<void> {
    if (await this.probeTable(expected)) {
      result.verifiedTables.push(expected.tableName);
      return;
    }
    if (dryRun) {
      result.createdTables.push(expected.tableName);
      return;
    }
    try {
      await this.executeDdl(generateCreateTableYql(expected));
      result.createdTables.push(expected.tableName);
      return;
    } catch {
      // The table may have been created concurrently or already exist with a
      // drifted schema; only a successful read proves it usable.
    }
    if (await this.probeTable(expected)) {
      result.verifiedTables.push(expected.tableName);
      return;
    }
    fail(
      'ENCRYPTION_MODE_INVALID',
      `schema drift on table "${expected.tableName}": the table exists but does not ` +
        `expose the required encryption columns; run migration:generate or fix it manually`,
      { table: expected.tableName },
    );
  }

  private async probeTable(expected: ExpectedTableSchema): Promise<boolean> {
    const columns = Object.keys(expected.columns)
      .map(quoteIdentifier)
      .join(', ');
    const sql = `SELECT ${columns} FROM ${quoteIdentifier(expected.tableName)} LIMIT 0`;
    try {
      await this.executor([sql] as unknown as TemplateStringsArray);
      return true;
    } catch {
      return false;
    }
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
    const limit = resolveRetrieveLimit(query.limit ?? DEFAULT_STATUS_LIMIT);
    const mode = this.runtime.options?.mode ?? 'legacy';
    const descriptors = getReferencedTenantDescriptors(this.entities);

    const keyspaces: YdbEncryptionKeyspaceStatus[] = [];
    for (const descriptor of descriptors) {
      if (query.keyspace !== undefined && descriptor.name !== query.keyspace) {
        continue;
      }
      keyspaces.push(...(await this.describeKeyspace(descriptor)));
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
  ): Promise<YdbEncryptionKeyspaceStatus[]> {
    const families = await this.keyStore.listTekFamilies(descriptor, {
      limit: MAX_TEK_SCAN_ROWS,
    });
    if (families.length === 0) {
      return [
        {
          name: descriptor.name,
          keysTable: descriptor.keysTable,
          versions: [],
          issues: ['KEY_STATE_MISSING'],
        },
      ];
    }
    return families.map((family) => {
      const issues = new Set<string>();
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
      fail(
        'ENCRYPTION_MODE_INVALID',
        `cannot count rows of table "${tableName}"; run encryption:init or ` +
          `migration:generate (${error instanceof Error ? error.message : String(error)})`,
        { table: tableName },
      );
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Verify (read-only)
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Read-only unwrap/decrypt verification: a bounded structural scan first
   * (references/envelope shape), then a decrypt pass that unwraps every
   * non-lazy field and discards the plaintext. No DML/DDL, no plaintext output.
   */
  async verify(
    query: YdbEncryptionVerifyQuery = {},
  ): Promise<YdbEncryptionVerification> {
    const expectation = query.jobId
      ? await this.resolveJobExpectation(query.jobId)
      : undefined;
    const tables = this.verificationTables(query, expectation);
    if (tables.length === 0) {
      return {
        checkedRows: 0,
        okRows: 0,
        issues: [],
        coverageLimitations: [
          'No enrolled entity table matched the verification filter.',
        ],
      };
    }

    const structural = await this.structuralVerify(
      tables,
      query,
      expectation?.expectation,
    );
    const decrypt = await this.decryptVerify(tables, query);

    const structuralIssueKeys = new Set(
      structural.issues.map((issue) => `${issue.tableName}\u0000${issue.pk}`),
    );
    const okRows =
      structural.okRows -
      decrypt.failedRows.filter((key) => !structuralIssueKeys.has(key)).length;

    return {
      checkedRows: structural.checkedRows,
      okRows: Math.max(0, okRows),
      issues: [...structural.issues, ...decrypt.issues],
      coverageLimitations: [
        ...structural.coverageLimitations,
        ...decrypt.coverageLimitations,
      ],
    };
  }

  private async structuralVerify(
    tables: EntityTableInfo[],
    query: YdbEncryptionVerifyQuery,
    expectation?: YdbEnvelopeExpectation,
  ): Promise<{
    checkedRows: number;
    okRows: number;
    issues: YdbEncryptionVerification['issues'];
    coverageLimitations: string[];
  }> {
    const verificationTables = tables.map((table) =>
      this.verificationTable(table, expectation),
    );
    let checkedRows = 0;
    let okRows = 0;
    const issues: YdbEncryptionVerification['issues'] = [];
    const coverageLimitations: string[] = [];
    let checkpoint: string | undefined;

    for (let page = 0; page < MAX_VERIFY_LOOP_PAGES; page += 1) {
      const report = await this.verifier.verify({
        tables: verificationTables,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        batchSize: query.batchSize,
        maxBatches: MAX_VERIFICATION_PAGES_PER_CALL,
        ...(this.signal !== undefined ? { signal: this.signal } : {}),
      });
      checkedRows += report.checkedRows;
      okRows += report.okRows;
      issues.push(...report.issues);
      if (page === 0) coverageLimitations.push(...report.coverageLimitations);
      if (report.complete) {
        return { checkedRows, okRows, issues, coverageLimitations };
      }
      if (report.checkpoint === undefined) {
        coverageLimitations.push(
          'Verification scan stopped without a resume pointer; rerun to continue.',
        );
        return { checkedRows, okRows, issues, coverageLimitations };
      }
      checkpoint = report.checkpoint;
    }

    coverageLimitations.push(
      `Verification stopped after ${MAX_VERIFY_LOOP_PAGES} page(s); the scan is ` +
        'incomplete and must be rerun to finish.',
    );
    return { checkedRows, okRows, issues, coverageLimitations };
  }

  private async decryptVerify(
    tables: EntityTableInfo[],
    query: YdbEncryptionVerifyQuery,
  ): Promise<{
    issues: DecryptRowIssue[];
    failedRows: string[];
    coverageLimitations: string[];
  }> {
    const issues: DecryptRowIssue[] = [];
    const failedRows: string[] = [];
    const coverageLimitations: string[] = [];
    let sawLegacyRows = false;

    for (const table of tables) {
      if (table.config.mode === 'legacy') continue;
      const reader = this.createReader(table);
      let cursor: unknown[] | undefined;
      let done = false;
      while (!done) {
        const page = await this.decryptPage(table, cursor, query.batchSize);
        for (const row of page.rows) {
          const pk = encodeKeysetCheckpoint(
            table.keysetColumns,
            table.keysetColumns.map((column) => row[column.column]),
          );
          if (row[ENVELOPE_SCHEME_COLUMN] === null) {
            sawLegacyRows = true;
            continue;
          }
          try {
            await reader.decryptRow(row, {
              ...(this.signal !== undefined ? { signal: this.signal } : {}),
            });
          } catch (error) {
            const described = describeError(error);
            issues.push({ tableName: table.meta.tableName, pk, ...described });
            failedRows.push(`${table.meta.tableName}\u0000${pk}`);
          }
        }
        if (page.done) {
          done = true;
        } else {
          cursor = table.keysetColumns.map(
            (column) => page.rows[page.rows.length - 1][column.column],
          );
        }
      }
      if (table.meta.encryptedFields.some((field) => field.lazy)) {
        coverageLimitations.push(
          `Lazy encrypted fields of "${table.meta.tableName}" are reference-checked ` +
            'but not decrypted by verify().',
        );
      }
    }
    if (sawLegacyRows) {
      coverageLimitations.push(
        'Legacy rows without an envelope were not decrypted by verify().',
      );
    }
    return { issues, failedRows, coverageLimitations };
  }

  private async decryptPage(
    table: EntityTableInfo,
    cursor: readonly unknown[] | undefined,
    batchSize: number | undefined,
  ): Promise<{ rows: Record<string, unknown>[]; done: boolean }> {
    const limit = resolveRetrieveLimit(batchSize ?? DEFAULT_STATUS_LIMIT);
    const projection = [
      ...table.encryptedFields,
      ...(table.meta.aadFields ?? []),
      ENVELOPE_SCHEME_COLUMN,
      ENVELOPE_COLUMN,
      ...table.tenantColumns.map((column) => column.column),
    ];
    const sql = buildKeysetPageSql({
      tableName: table.meta.tableName,
      columns: table.keysetColumns,
      projection: [...new Set(projection)],
      hasCursor: cursor !== undefined,
      limit,
    });
    const query = this.executor([sql] as unknown as TemplateStringsArray);
    if (cursor !== undefined) {
      bindKeysetCursor(query, table.keysetColumns, cursor);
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
    expectation:
      | {
          job: YdbEncryptionJobRow;
          tableNames?: Set<string>;
          keyspace?: string;
        }
      | undefined,
  ): EntityTableInfo[] {
    let tables = this.entityTables().filter((table) => table.enrolled);
    if (expectation?.tableNames) {
      const names = expectation.tableNames;
      tables = tables.filter(
        (table) =>
          names.has(table.meta.tableName) || names.has(table.entity.name),
      );
    }
    if (expectation?.keyspace !== undefined) {
      const keyspace = expectation.keyspace;
      tables = tables.filter(
        (table) => table.config.tenantBinding?.descriptor.name === keyspace,
      );
    }
    if (query.entity !== undefined) {
      const needle = query.entity;
      tables = tables.filter((table) => entityMatches(table, needle));
    }
    if (query.keyspace !== undefined) {
      const keyspace = query.keyspace;
      tables = tables.filter(
        (table) => table.config.tenantBinding?.descriptor.name === keyspace,
      );
    }
    return tables;
  }

  private verificationTable(
    table: EntityTableInfo,
    expectation?: YdbEnvelopeExpectation,
  ): YdbEnvelopeVerificationTable {
    return {
      tableName: table.meta.tableName,
      entityName: table.entity.name,
      primaryKey: table.keysetColumns,
      encryptedFields: table.encryptedFields,
      ...(table.tenantColumns.length > 0
        ? { tenantColumns: table.tenantColumns }
        : {}),
      ...(expectation !== undefined ? { expectation } : {}),
    };
  }

  private async resolveJobExpectation(jobId: string): Promise<{
    job: YdbEncryptionJobRow;
    tableNames?: Set<string>;
    keyspace?: string;
    expectation: YdbEnvelopeExpectation;
  }> {
    const job = await this.jobStore.requireJob(jobId);
    const target = this.readJobJson(job.targetRef);
    const tableNames = new Set<string>();
    if (job.tableName !== undefined) tableNames.add(job.tableName);
    if (job.entityName !== undefined) tableNames.add(job.entityName);

    const expectation: YdbEnvelopeExpectation = {};
    if (
      typeof target.mode === 'string' &&
      isEnvelopeMode(target.mode as YdbEncryptionMode)
    ) {
      expectation.mode = target.mode as 'full' | 'per-tenant' | 'per-entity';
    }
    if (typeof target.tekId === 'string') expectation.tekId = target.tekId;
    if (typeof target.tekVersion === 'string') {
      expectation.tekVersion = target.tekVersion;
    }
    if (typeof target.minTekVersion === 'string') {
      expectation.minTekVersion = target.minTekVersion;
    }
    if (typeof target.eekId === 'string') expectation.eekId = target.eekId;
    if (typeof target.eekVersion === 'string') {
      expectation.eekVersion = target.eekVersion;
    }
    if (
      typeof target.mekProviderId === 'string' &&
      typeof target.mekId === 'string' &&
      typeof target.mekVersion === 'string'
    ) {
      expectation.mek = {
        providerId: target.mekProviderId,
        mekId: target.mekId,
        mekVersion: target.mekVersion,
      };
    } else if (typeof target.mekProviderId === 'string') {
      expectation.masterProviderId = target.mekProviderId;
    }

    const keyspace =
      job.keyspace ??
      (typeof target.keyspace === 'string' ? target.keyspace : undefined);
    return {
      job,
      ...(tableNames.size > 0 ? { tableNames } : {}),
      ...(keyspace !== undefined ? { keyspace } : {}),
      expectation,
    };
  }

  private readJobJson(value: string | undefined): Record<string, unknown> {
    if (value === undefined) return {};
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // TEK lifecycle
  // ───────────────────────────────────────────────────────────────────────────

  /** Creates missing initial TEKs through the key store as a resumable job. */
  async createMissingTek(
    input: YdbCreateMissingTekInput,
  ): Promise<YdbEncryptionJobHandle> {
    const descriptor = this.resolveDescriptor(input.keyspace);
    const discovery = input.tenants === undefined;
    if (discovery && !descriptor.localEntity) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant discovery for keyspace "${descriptor.name}" requires a local tenant ` +
          'entity; pass explicit tenants for an extended keyspace',
        { keyspace: descriptor.name },
      );
    }
    if (
      !discovery &&
      input.tenants !== undefined &&
      !isAsyncTenants(input.tenants)
    ) {
      for (const tenant of input.tenants) {
        const identity = this.resolveTenantIdentity(descriptor, tenant);
        if (descriptor.source === 'local') {
          await this.assertLocalTenantRowExists(descriptor, identity);
        }
      }
    }
    const { row } = await this.jobStore.createJob({
      kind: 'createMissingTek',
      keyspace: descriptor.name,
      targetRef: {
        keyspace: descriptor.name,
        tenants: discovery
          ? 'discover'
          : Array.isArray(input.tenants)
            ? 'explicit'
            : 'async',
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row, input);
  }

  /** Disables one TEK version; never promotes an older version. */
  async disableTek(input: YdbTekReferenceInput): Promise<void> {
    const { descriptor, identity } = this.resolveTekReference(input);
    await this.keyStore.disableTek({
      descriptor,
      tenantIdentity: identity,
      tekId: input.tekId,
      tekVersion: input.tekVersion,
      actor: this.actor,
    });
  }

  /** Re-enables an old TEK version; never makes it current. */
  async enableTek(input: YdbTekReferenceInput): Promise<void> {
    const { descriptor, identity } = this.resolveTekReference(input);
    await this.keyStore.enableTek({
      descriptor,
      tenantIdentity: identity,
      tekId: input.tekId,
      tekVersion: input.tekVersion,
      actor: this.actor,
    });
  }

  /**
   * Guarded destruction of a disabled, non-current TEK version. The reference
   * scan and the unfinished-job scan run inside the store's preflight; any
   * finding fails the operation closed (`ENCRYPTION_KEY_REFERENCED`).
   */
  async destroyTek(input: YdbDestroyTekInput): Promise<YdbDestroyTekResult> {
    const { descriptor, identity } = this.resolveTekReference(input);
    return this.keyStore.destroyTek({
      descriptor,
      tenantIdentity: identity,
      tekId: input.tekId,
      tekVersion: input.tekVersion,
      ...(input.force !== undefined ? { force: input.force } : {}),
      actor: this.actor,
      assertNoReferences: async () => {
        const referencesScanned = await this.countTekReferences(
          descriptor,
          identity,
          input.tekId,
          input.tekVersion,
        );
        await this.assertNoUnfinishedJobs(descriptor);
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
   * A local tenant keyspace requires its business row to exist: key state is
   * created only for known tenants, never alongside a fabricated row.
   */
  private async assertLocalTenantRowExists(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
  ): Promise<void> {
    await assertLocalTenantRow(
      this.executor,
      descriptor,
      identity,
      this.signal,
    );
  }

  /**
   * Bounded reference scan: reads `_ydb_envelope` of every registered table of
   * the keyspace and parses it in-process. Any unparsable envelope aborts the
   * scan (absence of references cannot be proven).
   */
  private async countTekReferences(
    descriptor: YdbTenantDescriptor,
    _identity: YdbTenantIdentity,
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
        const sql = buildKeysetPageSql({
          tableName: table.meta.tableName,
          columns: table.keysetColumns,
          projection: [ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN],
          hasCursor: cursor !== undefined,
          limit: MAX_TEK_SCAN_ROWS,
        });
        const query = this.executor([sql] as unknown as TemplateStringsArray);
        if (cursor !== undefined) {
          bindKeysetCursor(query, table.keysetColumns, cursor);
        }
        const result = (await query) as unknown as Record<string, unknown>[][];
        const rows = result[0] ?? [];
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
          let envelope;
          try {
            envelope = decodeEnvelope(bytes);
          } catch (error) {
            const described = describeError(error);
            fail(
              'ENCRYPTION_ENVELOPE_INVALID',
              `cannot prove absence of TEK ${tekId}:${tekVersion} references: ` +
                `row ${pk} of table "${table.meta.tableName}" has an unreadable ` +
                `envelope (${described.detail})`,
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
        if (rows.length < MAX_TEK_SCAN_ROWS) {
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
   * Unfinished dependent jobs block destruction. `failed` stays resumable, so
   * it is treated as unfinished as well; a truncated scan fails closed.
   */
  private async assertNoUnfinishedJobs(
    descriptor: YdbTenantDescriptor,
  ): Promise<void> {
    for (const state of ['pending', 'running', 'failed'] as const) {
      const rows = await this.jobStore.list({
        state,
        keyspace: descriptor.name,
        limit: MAX_JOB_SCAN_ROWS,
      });
      if (rows.length >= MAX_JOB_SCAN_ROWS) {
        fail(
          'ENCRYPTION_KEY_REFERENCED',
          `cannot prove that no unfinished job references keyspace ` +
            `"${descriptor.name}": the ${state} job scan is truncated`,
          { keyspace: descriptor.name },
        );
      }
      const dependent = rows.filter((row) => row.kind !== 'createMissingTek');
      if (dependent.length > 0) {
        fail(
          'ENCRYPTION_KEY_REFERENCED',
          `keyspace "${descriptor.name}" has ${dependent.length} unfinished ${state} ` +
            `job(s); finish or wait for them before destroying a TEK`,
          { keyspace: descriptor.name, jobs: dependent.length },
        );
      }
    }
  }

  /** Clears restored job leases while preserving fencing tokens (spec §22.3). */
  async resetJobLeasesAfterRestore(
    input: YdbResetJobLeasesInput,
  ): Promise<YdbResetJobLeasesResult> {
    return this.jobStore.resetJobLeasesAfterRestore(input);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Rotation / move orchestration (strategies injected by WS4b2)
  // ───────────────────────────────────────────────────────────────────────────

  async rotateTek(input: YdbRotateTekInput): Promise<YdbEncryptionJobHandle> {
    const strategy = this.requireStrategy('rotateTek', 'rotateTek');
    const descriptor = this.resolveDescriptor(input.keyspace);
    const identity = this.resolveTenantIdentity(descriptor, input.tenant);
    const mode = this.resolveKeyspaceMode(descriptor);
    assertRotationMode('rotateTek', input.strategy, mode);
    const preparation =
      (await strategy.prepareJob?.({
        context: this.context,
        input,
      })) ?? {};
    const { row } = await this.jobStore.createJob({
      kind: 'rotateTek',
      keyspace: descriptor.name,
      tenantPk: identity.primaryKeyValue,
      strategy: input.strategy,
      mode,
      targetRef: {
        keyspace: descriptor.name,
        tenant: identity,
        strategy: input.strategy,
        ...preparation.targetRef,
      },
      manifest: {
        keyspace: descriptor.name,
        strategy: input.strategy,
        escrow: this.escrowManifest(input.escrow),
        ...preparation.manifest,
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row, input);
  }

  async rewrapMek(
    input: YdbRewrapMekInput = {},
  ): Promise<YdbEncryptionJobHandle> {
    const strategy = this.requireStrategy('rewrapMek', 'rewrapMek');
    const preparation =
      (await strategy.prepareJob?.({
        context: this.context,
        input,
      })) ?? {};
    const { row } = await this.jobStore.createJob({
      kind: 'rewrapMek',
      // The rewrap filter set is not part of the dedupe identity, so two
      // different filters must never collapse into one job.
      dedupe: false,
      targetRef: {
        ...(input.keyspaces !== undefined
          ? { keyspaces: this.describeKeyspaceRefs(input.keyspaces) }
          : {}),
        ...(input.entities !== undefined
          ? {
              entities: input.entities.map((entity) =>
                this.describeEntityRef(entity),
              ),
            }
          : {}),
        ...(input.targetMasterProviderId !== undefined
          ? { mekProviderId: input.targetMasterProviderId }
          : {}),
        ...preparation.targetRef,
      },
      manifest: {
        ...(input.targetMasterProviderId !== undefined
          ? { mekProviderId: input.targetMasterProviderId }
          : {}),
        ...preparation.manifest,
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row, input);
  }

  async rotateEek(input: YdbRotateEekInput): Promise<YdbEncryptionJobHandle> {
    const strategy = this.requireStrategy('rotateEek', 'rotateEek');
    const table = this.requireEntityTable(input.entity);
    if (!table.enrolled || table.config.mode === 'legacy') {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `entity "${table.entity.name}" uses mode "${table.config.mode}" and has no ` +
          'EEK to rotate',
        { entity: table.entity.name },
      );
    }
    const pk = this.resolveEntityPk(table, input.pk);
    const keyspace = table.config.tenantBinding?.descriptor.name;
    const preparation =
      (await strategy.prepareJob?.({
        context: this.context,
        input,
      })) ?? {};
    const { row } = await this.jobStore.createJob({
      kind: 'rotateEek',
      // Per-row operation: the dedupe identity carries no row, so two rows must
      // never collapse into one job.
      dedupe: false,
      entityName: table.entity.name,
      tableName: table.meta.tableName,
      ...(keyspace !== undefined ? { keyspace } : {}),
      targetRef: {
        entity: table.entity.name,
        tableName: table.meta.tableName,
        pk,
        ...preparation.targetRef,
      },
      manifest: {
        escrow: this.escrowManifest(input.escrow),
        ...preparation.manifest,
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row, input);
  }

  async moveTenant(input: YdbMoveTenantInput): Promise<YdbEncryptionJobHandle> {
    const strategy = this.requireStrategy('moveTenant', 'moveTenant');
    const table = this.requireEntityTable(input.entity);
    const hasSingle = input.from !== undefined || input.to !== undefined;
    const hasPairs = input.pairs !== undefined;
    if (hasSingle === hasPairs) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        'moveTenant requires exactly one of (from + to) or pairs',
      );
    }
    if (hasSingle && (input.from === undefined || input.to === undefined)) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        'moveTenant requires both from and to for a single move',
      );
    }
    if (input.from !== undefined) this.resolveTenantInput(table, input.from);
    if (input.to !== undefined) this.resolveTenantInput(table, input.to);
    const keyspace = table.config.tenantBinding?.descriptor.name;
    const preparation =
      (await strategy.prepareJob?.({
        context: this.context,
        input,
      })) ?? {};
    const { row } = await this.jobStore.createJob({
      kind: 'moveTenant',
      entityName: table.entity.name,
      tableName: table.meta.tableName,
      ...(keyspace !== undefined ? { keyspace } : {}),
      // Explicit pair lists are not part of the dedupe identity.
      dedupe: false,
      targetRef: {
        entity: table.entity.name,
        tableName: table.meta.tableName,
        ...(hasPairs
          ? {
              pairs: Array.isArray(input.pairs) ? input.pairs.length : 'stream',
            }
          : {}),
        ...preparation.targetRef,
      },
      manifest: {
        ...preparation.manifest,
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    return this.createHandle(row, input);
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

  private describeKeyspaceRefs(
    keyspaces: readonly YdbTenantKeyspaceRef[],
  ): string[] {
    return keyspaces.map((ref) => this.resolveDescriptor(ref).name);
  }

  private describeEntityRef(entity: typeof YdbBaseEntity | string): {
    entity?: string;
    tableName?: string;
    name: string;
  } {
    if (typeof entity === 'string') return { name: entity };
    const meta = getYdbEntityMetadata(entity);
    if (!meta) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `class "${entity.name}" has no @YdbEntity metadata`,
        { entity: entity.name },
      );
    }
    return {
      name: entity.name,
      entity: entity.name,
      tableName: meta.tableName,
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
    return this.jobRunner.run({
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
    });
  }

  /** @internal Current status/result projection of one job. */
  async jobStatus(jobId: string): Promise<YdbEncryptionJobStatus> {
    return this.jobStore.status(jobId);
  }

  /** @internal Best-effort result projection derived from the persisted row. */
  async jobResult(jobId: string): Promise<YdbEncryptionJobRunResult> {
    const row = await this.jobStore.requireJob(jobId);
    return {
      jobId: row.jobId,
      kind: row.kind,
      state: row.state,
      batchesProcessed: 0,
      rowsProcessed: 0,
      ...(row.checkpoint !== undefined ? { checkpoint: row.checkpoint } : {}),
      ...(row.errorCode !== undefined
        ? {
            error: {
              code: row.errorCode,
              message: row.errorMessage ?? '',
            },
          }
        : {}),
    };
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
    const target = this.readJobJson(job.targetRef);
    const keyspace =
      typeof target.keyspace === 'string' ? target.keyspace : job.keyspace;
    if (keyspace === undefined) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job "${job.jobId}" has no keyspace to create TEKs for`,
      );
    }
    const descriptor = this.resolveDescriptor(keyspace);
    const kind = target.tenants;
    if (
      kind !== 'discover' &&
      (input === undefined || input.tenants === undefined)
    ) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job "${job.jobId}" was created with an explicit tenant list; resuming by ` +
          'job id requires re-supplying the tenants through createMissingTek',
        { keyspace: descriptor.name },
      );
    }
    const handler = new CreateMissingTekHandler({
      keyStore: this.keyStore,
      descriptor,
      executor: this.executor,
      checkLocalRow:
        descriptor.source === 'local' &&
        input?.tenants !== undefined &&
        isAsyncTenants(input.tenants),
      tenants: input?.tenants,
      ...(input?.signal !== undefined ? { signal: input.signal } : {}),
    });
    return {
      checkpointColumns: descriptor.primaryKey.map((component) => ({
        column: component.property,
        type: component.type,
      })),
      handler,
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Shared resolution helpers
  // ───────────────────────────────────────────────────────────────────────────

  private entityTables(): EntityTableInfo[] {
    const tables: EntityTableInfo[] = [];
    for (const entity of this.entities) {
      const meta = getYdbEntityMetadata(entity);
      if (!meta) continue;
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
      if (known) return known;
      return this.runtime.getTenantDescriptor(ref);
    }
    return getTenantDescriptor(ref);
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

/** Opaque id factory guard for the internal handler. */
interface CreateMissingTekHandlerDeps {
  keyStore: YdbTekStore;
  descriptor: YdbTenantDescriptor;
  executor: YdbExecutor;
  /** Verify the local tenant business row before creating its key state. */
  checkLocalRow?: boolean;
  tenants?:
    readonly YdbTenantIdentityInput[] | AsyncIterable<YdbTenantIdentityInput>;
  signal?: AbortSignal;
}

/**
 * Internal `createMissingTek` batch handler.
 *
 * Key creation is crash-safe and idempotent (`ensureTenantKeyFamily` reads the
 * persisted winner on a primary-key race), so it intentionally runs outside the
 * batch transaction: the batch only advances the job checkpoint. A lost
 * checkpoint simply repeats an idempotent ensure.
 */
class CreateMissingTekHandler implements YdbJobRunHandler {
  private readonly keyStore: YdbTekStore;
  private readonly descriptor: YdbTenantDescriptor;
  private readonly executor: YdbExecutor;
  private readonly checkLocalRow: boolean;
  private readonly tenants?: CreateMissingTekHandlerDeps['tenants'];
  private readonly signal?: AbortSignal;
  private arrayIndex = 0;
  private iterator?: AsyncIterator<YdbTenantIdentityInput>;
  private iteratorDone = false;

  constructor(deps: CreateMissingTekHandlerDeps) {
    this.keyStore = deps.keyStore;
    this.descriptor = deps.descriptor;
    this.executor = deps.executor;
    this.checkLocalRow = deps.checkLocalRow === true;
    this.tenants = deps.tenants;
    this.signal = deps.signal;
  }

  async runBatch(input: {
    checkpoint?: string;
    batchSize: number;
    signal?: AbortSignal;
  }): Promise<YdbJobBatchOutcome> {
    const signal = input.signal ?? this.signal;
    const batch = await this.nextBatch(
      input.batchSize,
      input.checkpoint,
      signal,
    );
    signal?.throwIfAborted();
    for (const identity of batch.identities) {
      signal?.throwIfAborted();
      if (this.checkLocalRow) {
        await assertLocalTenantRow(
          this.executor,
          this.descriptor,
          identity,
          signal,
        );
      }
      await this.keyStore.ensureTenantKeyFamily(this.descriptor, identity, {
        ...(signal !== undefined ? { signal } : {}),
      });
    }
    const rowsProcessed = batch.identities.length;
    const last = batch.identities[batch.identities.length - 1];
    const checkpoint = last?.primaryKeyValue;
    if (batch.done) {
      return {
        done: true,
        rowsProcessed,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
      };
    }
    if (checkpoint === undefined) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        'createMissingTek batch produced no tenant identity or checkpoint',
      );
    }
    return { done: false, checkpoint, rowsProcessed };
  }

  private async nextBatch(
    batchSize: number,
    checkpoint: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ identities: YdbTenantIdentity[]; done: boolean }> {
    if (this.tenants === undefined) {
      return this.discoverBatch(batchSize, checkpoint);
    }
    if (!isAsyncTenants(this.tenants)) {
      const slice = this.tenants.slice(
        this.arrayIndex,
        this.arrayIndex + batchSize,
      );
      this.arrayIndex += slice.length;
      return {
        identities: slice.map((tenant) => this.normalize(tenant)),
        done: this.arrayIndex >= this.tenants.length,
      };
    }
    return this.iterableBatch(this.tenants, batchSize, signal);
  }

  private async iterableBatch(
    source: AsyncIterable<YdbTenantIdentityInput>,
    batchSize: number,
    signal: AbortSignal | undefined,
  ): Promise<{ identities: YdbTenantIdentity[]; done: boolean }> {
    this.iterator ??= source[Symbol.asyncIterator]();
    const identities: YdbTenantIdentity[] = [];
    while (!this.iteratorDone && identities.length < batchSize) {
      signal?.throwIfAborted();
      const next = await this.iterator.next();
      if (next.done) {
        this.iteratorDone = true;
        break;
      }
      identities.push(this.normalize(next.value));
    }
    return { identities, done: this.iteratorDone };
  }

  private async discoverBatch(
    batchSize: number,
    checkpoint: string | undefined,
  ): Promise<{ identities: YdbTenantIdentity[]; done: boolean }> {
    const entity = this.descriptor.localEntity;
    if (!entity || !this.descriptor.localTableName) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant discovery for keyspace "${this.descriptor.name}" requires a local ` +
          'tenant entity',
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
    const sql = buildKeysetPageSql({
      tableName: this.descriptor.localTableName,
      columns,
      hasCursor: cursor !== undefined,
      limit: batchSize,
    });
    const query = this.executor([sql] as unknown as TemplateStringsArray);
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
