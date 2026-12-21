/**
 * Implementations of the 13 encryption CLI commands (spec §20.1, contract
 * L.1–L.5).
 *
 * Every handler validates the required combinations BEFORE the first SQL
 * statement, maps `CliArgs` onto the programmatic `YdbEncryptionManager`
 * surface and writes its report through `encryption-output.ts`. Mutating
 * commands fail closed: a missing guard flag, a wrong confirmation token or an
 * unknown flag never reaches the database.
 *
 * Read-only commands (`status`, `verify`) call only manager methods that issue
 * SELECT/metadata reads; the handler itself never writes.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import type { YdbExecutor } from '../core/interfaces.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import { resolveEntityTableMetadata } from '../core/table-names.js';
import { YdbEncryptionError } from '../encryption/errors.js';
import { parseCanonicalJson } from '../encryption/envelope/canonical-json.js';
import type { YdbEncryptionRuntime } from '../encryption/runtime/encryption-runtime.js';
import type { YdbEncryptionManager } from '../encryption/runtime/ydb-encryption-manager.js';
import type {
  YdbCreateMissingTekInput,
  YdbEncryptionJobRunResult,
  YdbMoveTenantInput,
  YdbRewrapMekInput,
  YdbRotateEekInput,
  YdbRotateTekInput,
  YdbTenantIdentity,
  YdbTenantIdentityInput,
} from '../encryption/jobs/job-types.js';
import {
  bindKeysetCursor,
  buildKeysetOrderBySql,
  buildKeysetWhereSql,
  encodeKeysetCheckpoint,
  type YdbKeysetColumn,
} from '../encryption/jobs/keyset.js';
import { DEFAULT_ENCRYPTION_JOB_TABLE } from '../encryption/config/ydb-encryption-options.js';
import type { YdbEncryptionMode } from '../encryption/config/ydb-encryption-options.js';
import { assertRotationMode } from '../encryption/jobs/job-store.js';
import { YdbJsonlRetiredEekSink } from '../encryption/escrow/jsonl-sink.js';
import type { YdbArchivalEscrowSinkOptions } from '../encryption/escrow/jsonl-sink.js';
import type { YdbRetiredEekSink } from '../encryption/escrow/retired-eek.js';
import { YdbArchivalEscrowSink as ArchivalEscrowSink } from '../encryption/escrow/jsonl-sink.js';
import { YdbTekStore } from '../encryption/keys/tek-store.js';
import { YdbKeyService } from '../encryption/keys/key-service.js';
import type { YdbMasterKeyProvider } from '../encryption/providers/master-key-provider.interface.js';
import type { CliArgs, CliTenantIdentity } from './args.js';
import { CliArgsError, parseTenantIdentityValue } from './args.js';
import {
  buildDestroyConfirmationToken,
  buildResetLeasesConfirmationToken,
  confirmationTokenMatches,
} from './command-catalog.js';
import {
  EXIT_ENCRYPTION_PENDING_JOB,
  EXIT_ENCRYPTION_UNSAFE,
  EXIT_ENCRYPTION_VERIFICATION,
  tagExitCode,
} from './exit-codes.js';
import {
  consoleEncryptionIo,
  filterStatusByJob,
  jobRunExitCode,
  mergeVerificationReports,
  renderInitText,
  renderJobResultText,
  renderPlanText,
  renderStatusText,
  renderVerifyText,
  toCliJobRunReport,
  toCliJobStatus,
  toCliStatusReport,
  writeJsonReport,
  type CliJobStatusReport,
  type EncryptionIo,
} from './encryption-output.js';
import type {
  YdbEncryptionStatus,
  YdbEncryptionVerifyReport,
} from '../encryption/runtime/ydb-encryption-manager.js';
import {
  DESTROY_COVERAGE_LIMITATIONS,
  createDestroyPreflight,
  createKeyspaceFamilyLoader,
  type DestroyPreflight,
  type KeyspaceFamilyLoader,
} from './encryption-preflight.js';

/** Manager surface used by the CLI (structurally satisfied by the manager). */
export type CliEncryptionManager = Pick<
  YdbEncryptionManager,
  | 'init'
  | 'status'
  | 'verify'
  | 'createMissingTek'
  | 'rotateTek'
  | 'rewrapMek'
  | 'rotateEek'
  | 'moveTenant'
  | 'resetJobLeasesAfterRestore'
  | 'disableTek'
  | 'enableTek'
  | 'destroyTek'
  | 'getJobHandle'
  | 'jobStatus'
>;

/** Options of the escrow output file opened by `--output`. */
export interface EscrowFileOptions {
  path: string;
  /** Registered master provider used for the archival rewrap. */
  rewrapProvider?: string;
}

/** Escrow sink opener; injectable for tests. */
export type EscrowSinkOpener = (
  options: EscrowFileOptions,
) => Promise<YdbRetiredEekSink>;

/** Entity tenant discovery used by `--from-entity` (injectable for tests). */
export type TenantDiscovery = (input: {
  entity: string;
  keyspace: string;
}) => AsyncIterable<YdbTenantIdentityInput>;

/** Everything a command handler needs besides the parsed arguments. */
export interface EncryptionCommandDeps {
  manager: CliEncryptionManager;
  io?: EncryptionIo;
  /** Job table name; the reset-leases confirmation token depends on it. */
  jobTableName?: string;
  /** Runtime and executor enable archival escrow and `--from-entity`. */
  runtime?: YdbEncryptionRuntime;
  executor?: YdbExecutor;
  entities?: readonly (typeof YdbBaseEntity)[];
  openEscrow?: EscrowSinkOpener;
  discoverTenants?: TenantDiscovery;
  /** Targeted TEK-family read; defaults to a keys-table lookup. */
  loadKeyspaceFamily?: KeyspaceFamilyLoader;
  /** Read-only destroy proof; defaults to envelope/job scans. */
  preflightDestroy?: DestroyPreflight;
  /** Upper bound of one verification CLI run (tests lower it). */
  maxVerifyCalls?: number;
  /** Upper bound of identities accepted from one streamed source. */
  maxStreamedTenants?: number;
}

/** Default job-table name used by the reset-leases token (contract L.4). */
export const CLI_DEFAULT_JOB_TABLE = DEFAULT_ENCRYPTION_JOB_TABLE;

/** Hard bound of one streamed tenant source (identities held in memory). */
export const MAX_STREAMED_TENANTS = 100_000;

/** Hard bound of one `--tenants-file` line (a canonical identity is tiny). */
export const MAX_TENANTS_LINE_LENGTH = 64 * 1024;

const DISCOVERY_PAGE_SIZE = 1000;
const DEFAULT_MAX_VERIFY_CALLS = 10_000;

function usageError(message: string): never {
  throw new CliArgsError(message);
}

function required<T>(value: T | undefined, flag: string): T {
  if (value === undefined) {
    return usageError(`Missing required option ${flag}.`);
  }
  return value;
}

function requiredTenant(args: CliArgs, flag: string): CliTenantIdentity {
  return required(args.tenant, flag);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emit(
  io: EncryptionIo,
  json: boolean,
  report: Record<string, unknown> & { command: string; exitCode: number },
  text: readonly string[],
): void {
  if (json) {
    writeJsonReport(io, report);
    return;
  }
  for (const line of text) {
    io.stdout(line);
  }
}

/** Stable source id of a streamed tenants file (contract L.2). */
export function tenantsFileSourceId(keyspace: string, file: string): string {
  const digest = createHash('sha256')
    .update(`${keyspace}\u0000${path.resolve(file)}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `cli:tenants-file:${digest}`;
}

/** Stable source id of `--from-entity` discovery. */
export function entityDiscoverySourceId(
  keyspace: string,
  entity: string,
): string {
  return `cli:from-entity:${keyspace}:${entity}`;
}

/**
 * Reads one JSONL file without buffering an over-long record.
 *
 * Chunks are scanned for newlines and accumulated as raw UTF-8 bytes; the
 * 64 KiB bound is enforced as bytes arrive, so a whitespace-only or unterminated
 * record can never force an unbounded buffer before the check.
 */
async function* readJsonlLines(file: string): AsyncGenerator<string> {
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream(file);
  } catch {
    throw new CliArgsError(`Cannot read --tenants-file: ${file}`);
  }
  let parts: Buffer[] = [];
  let size = 0;
  let lineNo = 0;
  const completeLine = (): string => {
    const buffer = Buffer.concat(parts, size);
    parts = [];
    size = 0;
    const line = buffer.toString('utf8');
    return line.endsWith('\r') ? line.slice(0, -1) : line;
  };
  const tooLong = (nextLine: number): never => {
    throw new CliArgsError(
      `--tenants-file ${file} line ${nextLine} exceeds the ` +
        `${MAX_TENANTS_LINE_LENGTH}-byte record bound.`,
    );
  };
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        if (chunk[index] !== 0x0a) continue;
        const segment = chunk.subarray(start, index);
        if (size + segment.length > MAX_TENANTS_LINE_LENGTH) {
          tooLong(lineNo + 1);
        }
        parts.push(segment);
        size += segment.length;
        lineNo += 1;
        const line = completeLine();
        start = index + 1;
        if (line.trim() !== '') yield line;
      }
      const rest = chunk.subarray(start);
      if (size + rest.length > MAX_TENANTS_LINE_LENGTH) {
        tooLong(lineNo + 1);
      }
      if (rest.length > 0) {
        parts.push(rest);
        size += rest.length;
      }
    }
    if (size > 0) {
      lineNo += 1;
      const line = completeLine();
      if (line.trim() !== '') yield line;
    }
  } catch (error) {
    if (error instanceof CliArgsError) throw error;
    const code = (error as { code?: unknown }).code;
    throw new CliArgsError(
      `Cannot read --tenants-file: ${file}` +
        (typeof code === 'string' ? ` (${code})` : ''),
    );
  } finally {
    stream.destroy();
  }
}

function parseJsonlValue(file: string, line: string, lineNo: number): unknown {
  try {
    return parseCanonicalJson(line.trim());
  } catch {
    return usageError(
      `--tenants-file ${file} line ${lineNo}: not canonical JSON.`,
    );
  }
}

/**
 * Streams canonical tenant identities from a UTF-8 JSONL file
 * (`{"name":string,"primaryKeyValue":"pk:v1-..."}` per line).
 */
export async function* readTenantIdentitiesFile(
  file: string,
  keyspace: string,
): AsyncGenerator<YdbTenantIdentity> {
  let lineNo = 0;
  for await (const line of readJsonlLines(file)) {
    lineNo += 1;
    const identity = parseTenantIdentityValue(
      '--tenants-file',
      parseJsonlValue(file, line, lineNo),
    );
    if (identity.name !== keyspace) {
      usageError(
        `--tenants-file line ${lineNo}: tenant identity does not belong to ` +
          `keyspace "${keyspace}".`,
      );
    }
    yield { name: keyspace, primaryKeyValue: identity.primaryKeyValue };
  }
}

/** Streams explicit tenant-move pairs from a JSONL file (`{from,to}` lines). */
export async function* readTenantMovePairsFile(
  file: string,
): AsyncGenerator<{ from: CliTenantIdentity; to: CliTenantIdentity }> {
  let lineNo = 0;
  for await (const line of readJsonlLines(file)) {
    lineNo += 1;
    const parsed = parseJsonlValue(file, line, lineNo);
    if (!isRecord(parsed)) {
      usageError(`--tenants-file line ${lineNo}: expected a JSON object.`);
    }
    const keys = Object.keys(parsed).sort();
    if (keys.length !== 2 || keys[0] !== 'from' || keys[1] !== 'to') {
      usageError(
        `--tenants-file line ${lineNo}: expected exactly the "from" and "to" ` +
          'tenant identities.',
      );
    }
    yield {
      from: parseTenantIdentityValue('--tenants-file', parsed.from),
      to: parseTenantIdentityValue('--tenants-file', parsed.to),
    };
  }
}

async function countStream(
  source: AsyncIterable<unknown>,
  onItem?: (item: unknown) => void,
): Promise<number> {
  let count = 0;
  for await (const item of source) {
    onItem?.(item);
    count += 1;
  }
  return count;
}

/**
 * Bounds one streamed source. The manager keeps committed identities to reject
 * duplicates on resume; the CLI refuses to feed more than
 * `MAX_STREAMED_TENANTS` identities into one job, so that bookkeeping stays
 * bounded. Callers can split a larger tenant set into independent jobs.
 */
function capTenantStream<T>(
  source: AsyncIterable<T>,
  max: number,
  what: string,
): AsyncIterable<T> {
  return (async function* bounded(): AsyncGenerator<T> {
    let count = 0;
    for await (const item of source) {
      count += 1;
      if (count > max) {
        throw new CliArgsError(
          `${what} exceeds the ${max}-identity CLI bound; split it into ` +
            'separate jobs',
        );
      }
      yield item;
    }
  })();
}

/**
 * Default `--from-entity` discovery: one bounded, DISTINCT keyset scan over the
 * tenant FK columns of one registered dependent table. The result is explicitly
 * best-effort: raw-SQL rows and tables outside the tenant binding are not a
 * complete external tenant registry.
 */
export function discoverEntityTenants(
  deps: EncryptionCommandDeps,
): TenantDiscovery {
  return (input) => {
    const runtime = deps.runtime;
    const executor = deps.executor;
    const entities = deps.entities ?? [];
    if (!runtime || !executor) {
      throw new CliArgsError(
        '--from-entity discovery requires an encryption runtime and executor',
      );
    }
    const found = entities.find((entity) => {
      const rawMeta = getYdbEntityMetadata(entity);
      if (!rawMeta) return false;
      const meta = resolveEntityTableMetadata(rawMeta, runtime.prefix);
      return entity.name === input.entity || meta.tableName === input.entity;
    });
    if (!found) {
      usageError(
        `--from-entity "${input.entity}" is not part of the configured entities.`,
      );
    }
    const rawMeta = getYdbEntityMetadata(found);
    if (!rawMeta) {
      usageError(`--from-entity "${input.entity}" is not a decorated entity.`);
    }
    const meta = resolveEntityTableMetadata(rawMeta, runtime.prefix);
    const config = runtime.getEntityConfig(found);
    const binding = config.tenantBinding;
    if (!binding) {
      usageError(
        `--from-entity "${input.entity}" has no tenant binding to discover from.`,
      );
    }
    if (binding.descriptor.name !== input.keyspace) {
      usageError(
        `--from-entity "${input.entity}" belongs to keyspace ` +
          `"${binding.descriptor.name}", not "${input.keyspace}".`,
      );
    }
    const columns: YdbKeysetColumn[] = binding.columns.map((column) => ({
      column: column.column,
      type: column.type,
    }));
    const tableName = meta.tableName;
    return (async function* discover(): AsyncGenerator<YdbTenantIdentity> {
      let cursor: unknown[] | undefined;
      for (;;) {
        const notNull = columns.map(
          (column) => `${quoteIdentifier(column.column)} IS NOT NULL`,
        );
        if (cursor !== undefined) {
          notNull.push(`(${buildKeysetWhereSql(columns)})`);
        }
        const sql =
          `SELECT DISTINCT ${columns
            .map((column) => quoteIdentifier(column.column))
            .join(', ')} FROM ${quoteIdentifier(tableName)} ` +
          `WHERE ${notNull.join(' AND ')} ` +
          `ORDER BY ${buildKeysetOrderBySql(columns)} LIMIT ${DISCOVERY_PAGE_SIZE}`;
        const query = executor([sql] as unknown as TemplateStringsArray);
        if (cursor !== undefined) {
          bindKeysetCursor(query, columns, cursor);
        }
        const result = (await query) as unknown as Record<string, unknown>[][];
        const rows = result[0] ?? [];
        for (const row of rows) {
          yield {
            name: input.keyspace,
            primaryKeyValue: encodeKeysetCheckpoint(
              columns,
              columns.map((column) => row[column.column]),
            ),
          };
        }
        if (rows.length < DISCOVERY_PAGE_SIZE) return;
        cursor = columns.map((column) => rows[rows.length - 1][column.column]);
      }
    })();
  };
}

/** Builds the read-only key access used by the archival escrow rewrap. */
function escrowKeyAccess(
  runtime: YdbEncryptionRuntime,
  executor: YdbExecutor,
): YdbKeyService {
  const masterId = runtime.registry.masterWriteId;
  const dataId = runtime.registry.dataWriteId;
  const master = masterId ? runtime.registry.master.get(masterId) : undefined;
  const data = dataId ? runtime.registry.data.get(dataId) : undefined;
  if (!master || !data) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      'archival escrow rewrap requires registered master and data write providers',
    );
  }
  const store = new YdbTekStore({
    executor,
    master,
    data,
    resolveDescriptor: (name) => runtime.getTenantDescriptor(name),
    auditTableName: runtime.auditTableName,
    keyCache: runtime.keyCache,
  });
  return new YdbKeyService({
    scopeName: runtime.scopeName,
    store,
    cache: runtime.keyCache,
    registry: runtime.registry,
  });
}

/** Default `--output` sink: owner-only JSONL, optional archival rewrap. */
export function openEscrowFile(deps: EncryptionCommandDeps): EscrowSinkOpener {
  return async (options) => {
    let archival: YdbArchivalEscrowSinkOptions | undefined;
    if (options.rewrapProvider !== undefined) {
      const runtime = deps.runtime;
      const executor = deps.executor;
      if (!runtime || !executor) {
        throw new CliArgsError(
          '--rewrap-provider requires an encryption runtime and executor',
        );
      }
      const master: YdbMasterKeyProvider | undefined =
        runtime.registry.master.get(options.rewrapProvider);
      if (!master) {
        throw new CliArgsError(
          `master provider "${options.rewrapProvider}" is not registered`,
        );
      }
      archival = {
        master,
        registry: runtime.registry,
        keyService: escrowKeyAccess(runtime, executor),
      };
    }
    const file = await YdbJsonlRetiredEekSink.open({ path: options.path });
    if (archival === undefined) return file;
    return new ArchivalEscrowSink(file, archival);
  };
}

/**
 * Opens `--output` only when requested. The file is created exclusively with
 * mode 0600 before the job is registered; a failed job leaves it in place (an
 * at-least-once export may contain records of uncommitted batches).
 */
async function openRequestedEscrow(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<{ sink: YdbRetiredEekSink; path: string } | undefined> {
  if (args.output === undefined) {
    if (args.rewrapProvider !== undefined) {
      usageError('--rewrap-provider requires --output.');
    }
    return undefined;
  }
  const opener = deps.openEscrow ?? openEscrowFile(deps);
  const sink = await opener({
    path: args.output,
    ...(args.rewrapProvider !== undefined
      ? { rewrapProvider: args.rewrapProvider }
      : {}),
  });
  return { sink, path: args.output };
}

function escrowJson(output: { path: string } | undefined, rewrapped?: string) {
  if (output === undefined) return undefined;
  return {
    outputPath: output.path,
    ...(rewrapped !== undefined ? { rewrapProvider: rewrapped } : {}),
  };
}

async function runJob(input: {
  handle: {
    run(options?: { signal?: AbortSignal }): Promise<YdbEncryptionJobRunResult>;
  };
}): Promise<{ result: YdbEncryptionJobRunResult }> {
  return { result: await input.handle.run() };
}

// ─────────────────────────────────────────────────────────────────────────────
// Read-only commands
// ─────────────────────────────────────────────────────────────────────────────

async function runInit(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const dryRun = args.dryRun === true;
  const result = await deps.manager.init({ dryRun });
  emit(
    deps.io ?? consoleEncryptionIo,
    args.json === true,
    {
      command: 'encryption:init',
      exitCode: 0,
      dryRun,
      result,
    },
    renderInitText(result, dryRun),
  );
  return 0;
}

function jobMatchesStatusFilters(
  job: {
    jobId: string;
    state: string;
    keyspace?: string;
    entityName?: string;
    tableName?: string;
  },
  args: CliArgs,
): boolean {
  if (args.job !== undefined && job.jobId !== args.job) return false;
  if (args.state !== undefined && job.state !== args.state) return false;
  if (args.keyspace !== undefined && job.keyspace !== args.keyspace) {
    return false;
  }
  if (
    args.entity !== undefined &&
    job.entityName !== args.entity &&
    job.tableName !== args.entity
  ) {
    return false;
  }
  return true;
}

async function runStatus(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const status = await deps.manager.status({
    ...(args.keyspace !== undefined ? { keyspace: args.keyspace } : {}),
    ...(args.entity !== undefined ? { entity: args.entity } : {}),
    ...(args.state !== undefined ? { state: args.state } : {}),
  });
  let report: YdbEncryptionStatus = status;
  let jobs: CliJobStatusReport[] = toCliStatusReport(status).jobs;
  if (args.job !== undefined) {
    const filtered = filterStatusByJob(status, args.job);
    if (filtered.jobs.length > 0) {
      report = filtered;
      jobs = toCliStatusReport(filtered).jobs;
    } else {
      // The job may be outside the status page (default limit 100). A direct
      // read is still filtered by the same --state/--keyspace/--entity
      // selection, so a mismatched job is never shown as if it matched.
      const direct = await deps.manager.jobStatus(args.job);
      if (jobMatchesStatusFilters(direct, args)) {
        report = { ...status, jobs: [direct] };
        jobs = [toCliJobStatus(direct)];
      } else {
        report = { ...status, jobs: [] };
        jobs = [];
        io.stderr(
          `Job "${args.job}" does not match the selected status filters.`,
        );
      }
    }
  }
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:status',
      exitCode: 0,
      status: { ...report, jobs },
    },
    renderStatusText(report),
  );
  return 0;
}

/** Scans every page of a bounded, paged verification. */
async function runVerify(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const maxCalls = deps.maxVerifyCalls ?? DEFAULT_MAX_VERIFY_CALLS;
  let report: YdbEncryptionVerifyReport | undefined;
  let checkpoint: string | undefined;
  for (let call = 0; call < maxCalls; call += 1) {
    const next = await deps.manager.verify({
      ...(args.entity !== undefined ? { entity: args.entity } : {}),
      ...(args.keyspace !== undefined ? { keyspace: args.keyspace } : {}),
      ...(args.job !== undefined ? { jobId: args.job } : {}),
      ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {}),
    });
    report =
      report === undefined
        ? next
        : {
            ...next,
            ...mergeVerificationReports(report, next),
            unverifiedRows: report.unverifiedRows + next.unverifiedRows,
          };
    if (next.complete) break;
    if (next.checkpoint === undefined || next.checkpoint === checkpoint) {
      throw new CliArgsError(
        'verification did not make progress; rerun with a smaller --batch-size',
      );
    }
    checkpoint = next.checkpoint;
  }
  if (report === undefined) {
    throw new CliArgsError('verification produced no report');
  }
  // Issues always win (exit 2); an incomplete budget-limited scan is still not
  // clean, so it returns the resumable-job code instead of a false success.
  const exitCode =
    report.issues.length > 0
      ? EXIT_ENCRYPTION_VERIFICATION
      : report.complete
        ? 0
        : EXIT_ENCRYPTION_PENDING_JOB;
  if (!report.complete) {
    io.stderr(
      'Verification is incomplete: the scan budget ended before every table ' +
        'was read; this run is not clean. A fresh invocation starts from ' +
        'the beginning.',
    );
  }
  emit(
    io,
    args.json === true,
    { command: 'encryption:verify', exitCode, verification: report },
    renderVerifyText(report),
  );
  return exitCode;
}

// ─────────────────────────────────────────────────────────────────────────────
// TEK creation / rotation
// ─────────────────────────────────────────────────────────────────────────────

type TenantSource =
  | { kind: 'discover'; plan: string[] }
  | { kind: 'explicit'; plan: string[]; tenants: readonly YdbTenantIdentity[] }
  | {
      kind: 'stream' | 'from-entity';
      plan: string[];
      sourceId: string;
      iterable: AsyncIterable<YdbTenantIdentityInput>;
    };

interface ReadOnlyPlan {
  tables: string[];
  rowCounts: {
    table: string;
    totalRows: number;
    legacyRows: number;
    envelopeRows: number;
  }[];
  statements: string[];
  lines: string[];
}

/**
 * Dry-run support (contract L.4): reads the same metadata the execution path
 * validates (keyspaces/entities and row counts) and prints the statements and
 * tables that would be touched. Nothing is written.
 */
async function readOnlyPlan(
  deps: EncryptionCommandDeps,
  filters: {
    keyspace?: string;
    entity?: string;
    state?: CliArgs['state'];
  },
  statements: readonly string[],
): Promise<ReadOnlyPlan> {
  const status = await deps.manager.status(filters);
  if (
    filters.entity !== undefined &&
    !status.entities.some(
      (entity) =>
        entity.entityName === filters.entity ||
        entity.tableName === filters.entity,
    )
  ) {
    throw new CliArgsError(
      `entity "${filters.entity}" is not part of this encryption configuration`,
    );
  }
  return planFromStatus(status, statements);
}

function planFromStatus(
  status: YdbEncryptionStatus,
  statements: readonly string[],
): ReadOnlyPlan {
  const tables = [
    ...new Set([
      ...status.keyspaces.map((keyspace) => keyspace.keysTable),
      ...status.entities.map((entity) => entity.tableName),
    ]),
  ];
  const rowCounts = status.migrationCounts.map((count) => ({ ...count }));
  const lines = [
    ...statements.map((statement) => `statement: ${statement}`),
    `tables touched: ${tables.length > 0 ? tables.join(', ') : '(none)'}`,
    ...rowCounts.map(
      (count) =>
        `rows ${count.table}: total=${count.totalRows} ` +
        `legacy=${count.legacyRows} envelope=${count.envelopeRows}`,
    ),
  ];
  return { tables, rowCounts, statements: [...statements], lines };
}

/**
 * Read-only validation shared by `tek:rotate --dry-run` and execution:
 * resolves the keyspace mode from the configured entities and applies the
 * same create-time strategy constraint the manager enforces. The manager still
 * revalidates while creating the job.
 */
async function validateRotationOperation(
  deps: EncryptionCommandDeps,
  keyspace: string,
  strategy: CliArgs['strategy'],
): Promise<ReadOnlyPlan> {
  const status = await deps.manager.status({ keyspace });
  const bound = status.entities.filter(
    (entity) => entity.tenantBinding === keyspace,
  );
  if (bound.length === 0) {
    throw new CliArgsError(
      `keyspace "${keyspace}" is not referenced by any configured entity`,
    );
  }
  const modes = [...new Set(bound.map((entity) => entity.mode))];
  if (modes.length !== 1) {
    throw new CliArgsError(
      `keyspace "${keyspace}" is bound to entities with conflicting modes`,
    );
  }
  assertRotationMode('rotateTek', strategy, modes[0] as YdbEncryptionMode);
  return planFromStatus(status, [
    `INSERT INTO "${deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE}" (rotateTek job row)`,
    `UPDATE <keys table of "${keyspace}"> (TEK pointer/version state)`,
    strategy === 'rewrap-eek'
      ? 'UPDATE rows: rewrap EEK envelopes only'
      : 'UPDATE rows: re-encrypt field ciphertext',
  ]);
}

function resolveTekCreateSource(
  args: CliArgs,
  deps: EncryptionCommandDeps,
  keyspace: string,
): TenantSource {
  if (args.tenant !== undefined) {
    if (args.tenant.name !== keyspace) {
      usageError(
        `--tenant identity belongs to keyspace "${args.tenant.name}", not ` +
          `"${keyspace}".`,
      );
    }
    return {
      kind: 'explicit',
      plan: ['tenant source: one explicit tenant'],
      tenants: [
        {
          name: keyspace,
          primaryKeyValue: args.tenant.primaryKeyValue,
        },
      ],
    };
  }
  if (args.tenantsFile !== undefined) {
    const file = args.tenantsFile;
    const sourceId = tenantsFileSourceId(keyspace, file);
    return {
      kind: 'stream',
      plan: [
        'tenant source: streamed --tenants-file (UTF-8 JSONL, bounded memory)',
        `stable source id: ${sourceId}`,
      ],
      sourceId,
      iterable: capTenantStream(
        readTenantIdentitiesFile(file, keyspace),
        deps.maxStreamedTenants ?? MAX_STREAMED_TENANTS,
        '--tenants-file',
      ),
    };
  }
  if (args.fromEntity !== undefined) {
    const discovery = deps.discoverTenants ?? discoverEntityTenants(deps);
    const entity = args.fromEntity;
    return {
      kind: 'from-entity',
      plan: [
        `tenant source: best-effort discovery from entity "${entity}"`,
        'the discovered set is NOT the complete external tenant registry',
      ],
      sourceId: entityDiscoverySourceId(keyspace, entity),
      iterable: capTenantStream(
        discovery({ entity, keyspace }),
        deps.maxStreamedTenants ?? MAX_STREAMED_TENANTS,
        '--from-entity discovery',
      ),
    };
  }
  return {
    kind: 'discover',
    plan: [
      'tenant source: discover local tenants from the registered tenant table',
    ],
  };
}

async function runTekCreate(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const keyspace = required(args.keyspace, '--keyspace');
  const source = resolveTekCreateSource(args, deps, keyspace);
  const discovery =
    source.kind === 'from-entity'
      ? {
          mode: 'from-entity',
          entity: args.fromEntity,
          bestEffort: true,
          complete: false,
          disclaimer:
            'Discovery covers one dependent table only and is not the complete ' +
            'external tenant set; raw-SQL rows and unregistered tables are outside it.',
        }
      : undefined;

  if (args.dryRun === true) {
    const planned: string[] = [...source.plan];
    if (source.kind === 'explicit') {
      planned.push(`tenants: ${source.tenants.length}`);
    } else if (source.kind === 'stream' || source.kind === 'from-entity') {
      const count = await countStream(source.iterable);
      planned.push(`tenants: ${count}`);
    }
    const jobTable = deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE;
    const plan = await readOnlyPlan(deps, { keyspace }, [
      `INSERT INTO <keys table of "${keyspace}"> (tenant key family) per missing tenant`,
      `INSERT INTO "${jobTable}" (createMissingTek job row)`,
    ]);
    planned.push(...plan.lines);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tek:create',
        exitCode: 0,
        dryRun: true,
        keyspace,
        plan: planned,
        statements: plan.statements,
        tables: plan.tables,
        rowCounts: plan.rowCounts,
        ...(discovery !== undefined ? { discovery } : {}),
      },
      renderPlanText(planned),
    );
    return 0;
  }

  const input: YdbCreateMissingTekInput = { keyspace };
  if (source.kind === 'explicit') {
    input.tenants = source.tenants;
  } else if (source.kind === 'stream' || source.kind === 'from-entity') {
    input.tenants = source.iterable;
    input.sourceId = source.sourceId;
  }
  if (args.batchSize !== undefined) input.batchSize = args.batchSize;

  const handle = await deps.manager.createMissingTek(input);
  const { result } = await runJob({
    handle,
  });
  const exitCode = jobRunExitCode(result);
  const report = toCliJobRunReport(result);
  const text = renderJobResultText(report);
  if (discovery !== undefined) text.push(`note: ${discovery.disclaimer}`);
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:tek:create',
      exitCode,
      job: report,
      ...(discovery !== undefined ? { discovery } : {}),
    },
    text,
  );
  return exitCode;
}

async function runTekRotate(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const keyspace = required(args.keyspace, '--keyspace');
  const tenant = requiredTenant(args, '--tenant');
  const strategy = required(args.strategy, '--strategy');
  if (tenant.name !== keyspace) {
    usageError(
      `--tenant identity belongs to keyspace "${tenant.name}", not "${keyspace}".`,
    );
  }
  // Shared read-only validation: both --dry-run and execution resolve the
  // keyspace mode and reject an invalid strategy before any write.
  const summary = await validateRotationOperation(deps, keyspace, strategy);
  if (args.dryRun === true) {
    const plan = [
      `would create a rotateTek job for keyspace "${keyspace}"`,
      `strategy: ${strategy}`,
      ...(args.batchSize !== undefined
        ? [`batch size: ${args.batchSize}`]
        : []),
      ...(args.output !== undefined ? [`escrow output: ${args.output}`] : []),
      ...(args.rewrapProvider !== undefined
        ? [`archival rewrap provider: ${args.rewrapProvider}`]
        : []),
    ];
    plan.push(...summary.lines);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tek:rotate',
        exitCode: 0,
        dryRun: true,
        plan,
        statements: summary.statements,
        tables: summary.tables,
        rowCounts: summary.rowCounts,
      },
      renderPlanText(plan),
    );
    return 0;
  }

  const escrow = await openRequestedEscrow(args, deps);
  try {
    const input: YdbRotateTekInput = {
      keyspace,
      tenant,
      strategy,
      ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
      ...(escrow !== undefined
        ? {
            escrow: {
              sink: escrow.sink,
              outputPath: escrow.path,
              ...(args.rewrapProvider !== undefined
                ? { rewrapWith: args.rewrapProvider }
                : {}),
            },
          }
        : {}),
    };
    const handle = await deps.manager.rotateTek(input);
    const { result } = await runJob({ handle });
    const exitCode = jobRunExitCode(result);
    const report = toCliJobRunReport(result);
    const jsonEscrow = escrowJson(escrow, args.rewrapProvider);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tek:rotate',
        exitCode,
        job: report,
        ...(jsonEscrow !== undefined ? { escrow: jsonEscrow } : {}),
      },
      [
        ...renderJobResultText(report),
        ...(jsonEscrow !== undefined ? [`escrow output: ${escrow!.path}`] : []),
      ],
    );
    return exitCode;
  } finally {
    // The escrow file is closed even when job registration fails before the
    // first batch (the sink is already open and would otherwise leak).
    await escrow?.sink.close();
  }
}

async function runMekRewrap(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  if (args.dryRun === true) {
    const plan = [
      'would create a rewrapMek job',
      ...(args.keyspace !== undefined ? [`keyspace: ${args.keyspace}`] : []),
      ...(args.entity !== undefined ? [`entity: ${args.entity}`] : []),
      ...(args.batchSize !== undefined
        ? [`batch size: ${args.batchSize}`]
        : []),
    ];
    const jobTable = deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE;
    const summary = await readOnlyPlan(
      deps,
      {
        ...(args.keyspace !== undefined ? { keyspace: args.keyspace } : {}),
        ...(args.entity !== undefined ? { entity: args.entity } : {}),
      },
      [
        `INSERT INTO "${jobTable}" (rewrapMek job row)`,
        'UPDATE key tables: rewrap TEK wraps under the new MEK',
        'UPDATE rows: rewrap per-entity EEK envelopes under the new MEK',
      ],
    );
    plan.push(...summary.lines);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:mek:rewrap',
        exitCode: 0,
        dryRun: true,
        plan,
        statements: summary.statements,
        tables: summary.tables,
        rowCounts: summary.rowCounts,
      },
      renderPlanText(plan),
    );
    return 0;
  }
  const input: YdbRewrapMekInput = {
    ...(args.keyspace !== undefined ? { keyspaces: [args.keyspace] } : {}),
    ...(args.entity !== undefined ? { entities: [args.entity] } : {}),
    ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
  };
  const handle = await deps.manager.rewrapMek(input);
  const { result } = await runJob({
    handle,
  });
  const exitCode = jobRunExitCode(result);
  const report = toCliJobRunReport(result);
  emit(
    io,
    args.json === true,
    { command: 'encryption:mek:rewrap', exitCode, job: report },
    renderJobResultText(report),
  );
  return exitCode;
}

async function runEekRotate(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const entity = required(args.entity, '--entity');
  const pk = required(args.pk, '--pk');
  if (args.dryRun === true) {
    const plan = [
      `would rotate the EEK of one row of entity "${entity}"`,
      ...(args.output !== undefined ? [`escrow output: ${args.output}`] : []),
      ...(args.rewrapProvider !== undefined
        ? [`archival rewrap provider: ${args.rewrapProvider}`]
        : []),
    ];
    const jobTable = deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE;
    const summary = await readOnlyPlan(deps, { entity }, [
      `INSERT INTO "${jobTable}" (rotateEek job row)`,
      `UPDATE "${entity}" row: replace the EEK wrap (field ciphertext unchanged)`,
    ]);
    plan.push(...summary.lines);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:eek:rotate',
        exitCode: 0,
        dryRun: true,
        plan,
        statements: summary.statements,
        tables: summary.tables,
        rowCounts: summary.rowCounts,
      },
      renderPlanText(plan),
    );
    return 0;
  }
  const escrow = await openRequestedEscrow(args, deps);
  try {
    const input: YdbRotateEekInput = {
      entity,
      pk,
      ...(escrow !== undefined
        ? {
            escrow: {
              sink: escrow.sink,
              outputPath: escrow.path,
              ...(args.rewrapProvider !== undefined
                ? { rewrapWith: args.rewrapProvider }
                : {}),
            },
          }
        : {}),
    };
    const handle = await deps.manager.rotateEek(input);
    const { result } = await runJob({ handle });
    const exitCode = jobRunExitCode(result);
    const report = toCliJobRunReport(result);
    const jsonEscrow = escrowJson(escrow, args.rewrapProvider);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:eek:rotate',
        exitCode,
        job: report,
        ...(jsonEscrow !== undefined ? { escrow: jsonEscrow } : {}),
      },
      [
        ...renderJobResultText(report),
        ...(jsonEscrow !== undefined ? [`escrow output: ${escrow!.path}`] : []),
      ],
    );
    return exitCode;
  } finally {
    await escrow?.sink.close();
  }
}

async function runTenantMove(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const entity = required(args.entity, '--entity');
  const fromFile = args.tenantsFile !== undefined;
  if (
    !fromFile &&
    (args.fromTenant === undefined || args.toTenant === undefined)
  ) {
    usageError(
      'encryption:tenant:move requires --from-tenant and --to-tenant or ' +
        '--tenants-file.',
    );
  }

  if (args.dryRun === true) {
    const plan = [`would move tenants of entity "${entity}"`];
    if (fromFile) {
      const count = await countStream(
        capTenantStream(
          readTenantMovePairsFile(args.tenantsFile!),
          deps.maxStreamedTenants ?? MAX_STREAMED_TENANTS,
          '--tenants-file move list',
        ),
      );
      plan.push(`pairs from --tenants-file: ${count}`);
      plan.push('bulk destinations are not a resumable verification scope');
    } else {
      plan.push('source and target tenant: one explicit pair');
    }
    if (args.batchSize !== undefined)
      plan.push(`batch size: ${args.batchSize}`);
    const jobTable = deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE;
    const summary = await readOnlyPlan(deps, { entity }, [
      `INSERT INTO "${jobTable}" (moveTenant job row)`,
      `UPDATE "${entity}" rows: rewrap EEK under the destination tenant key`,
      'UPDATE blind-index columns: recompute tenant-domain hashes',
    ]);
    plan.push(...summary.lines);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tenant:move',
        exitCode: 0,
        dryRun: true,
        plan,
        statements: summary.statements,
        tables: summary.tables,
        rowCounts: summary.rowCounts,
      },
      renderPlanText(plan),
    );
    return 0;
  }

  const input: YdbMoveTenantInput = {
    entity,
    ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
  };
  if (fromFile) {
    input.pairs = capTenantStream(
      readTenantMovePairsFile(args.tenantsFile!),
      deps.maxStreamedTenants ?? MAX_STREAMED_TENANTS,
      '--tenants-file move list',
    );
  } else {
    input.from = args.fromTenant;
    input.to = args.toTenant;
  }
  const handle = await deps.manager.moveTenant(input);
  const { result } = await runJob({
    handle,
  });
  const exitCode = jobRunExitCode(result);
  const jobReport = toCliJobRunReport(result);
  // A streamed move has no persisted source, so the operation as a whole is
  // not resumable even when the job row still has a checkpoint.
  const report = fromFile ? { ...jobReport, resumable: false } : jobReport;
  const text = renderJobResultText(report);
  if (fromFile) {
    text.push(
      'note: the streamed move list is NOT persisted by the job; the job ' +
        'cannot be resumed from it. Re-running the file creates a new job.',
    );
  }
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:tenant:move',
      exitCode,
      job: report,
      ...(fromFile
        ? {
            moveSource: {
              mode: 'stream',
              resumable: false,
              complete: false,
              disclaimer:
                'A streamed move list is not persisted by the job and cannot ' +
                'be reattached; re-running the same file creates a new job.',
            },
          }
        : {}),
    },
    text,
  );
  return exitCode;
}

// ─────────────────────────────────────────────────────────────────────────────
// Job execution
// ─────────────────────────────────────────────────────────────────────────────

async function runJobCommand(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const jobId = required(args.job, '--job');
  if (args.tenantsFile !== undefined && args.fromEntity !== undefined) {
    usageError(
      'Options --tenants-file and --from-entity cannot be used together.',
    );
  }
  const status = await deps.manager.jobStatus(jobId);
  const resumable = toCliJobStatus(status).resumable;
  const hasTenantSource =
    args.tenantsFile !== undefined || args.fromEntity !== undefined;
  if (status.kind !== 'createMissingTek' && hasTenantSource) {
    usageError(
      '--tenants-file/--from-entity are only supported when resuming a ' +
        `createMissingTek job (job "${jobId}" is ${status.kind}).`,
    );
  }

  if (args.dryRun === true) {
    const plan = [
      `job ${jobId} (${status.kind}) is ${status.state}`,
      `resumable: ${resumable ? 'yes' : 'no'}; ` +
        `checkpoint: ${status.checkpoint !== undefined ? 'present' : 'absent'}`,
      ...(status.keyspace !== undefined
        ? [`keyspace: ${status.keyspace}`]
        : []),
      ...(status.entityName !== undefined
        ? [`entity: ${status.entityName}`]
        : []),
      ...(status.tableName !== undefined
        ? [`table touched: ${status.tableName}`]
        : []),
      `statement: UPDATE "${
        deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE
      }" (lease/checkpoint/state writes by the job runner)`,
      'would run/resume the job and commit its batches',
    ];
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:job:run',
        exitCode: 0,
        dryRun: true,
        job: toCliJobStatus(status),
        plan,
        tables: status.tableName !== undefined ? [status.tableName] : [],
      },
      renderPlanText(plan),
    );
    return 0;
  }

  let result: YdbEncryptionJobRunResult;
  if (status.kind === 'createMissingTek' && hasTenantSource) {
    const keyspace = status.keyspace;
    if (keyspace === undefined) {
      throw new CliArgsError(
        `job "${jobId}" has no keyspace to reattach a tenant source to`,
      );
    }
    const maxStreamedTenants = deps.maxStreamedTenants ?? MAX_STREAMED_TENANTS;
    let sourceId: string;
    let tenants: AsyncIterable<YdbTenantIdentityInput>;
    if (args.tenantsFile !== undefined) {
      sourceId = tenantsFileSourceId(keyspace, args.tenantsFile);
      tenants = capTenantStream(
        readTenantIdentitiesFile(args.tenantsFile, keyspace),
        maxStreamedTenants,
        '--tenants-file',
      );
    } else {
      const entity = args.fromEntity!;
      const discovery = deps.discoverTenants ?? discoverEntityTenants(deps);
      sourceId = entityDiscoverySourceId(keyspace, entity);
      tenants = capTenantStream(
        discovery({ entity, keyspace }),
        maxStreamedTenants,
        '--from-entity discovery',
      );
    }
    const handle = await deps.manager.createMissingTek({
      keyspace,
      tenants,
      sourceId,
      reattach: { jobId, sourceId },
      ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
    });
    result = await handle.run();
  } else {
    const handle = await deps.manager.getJobHandle(jobId);
    try {
      result = await handle.run();
    } catch (error) {
      if (
        status.kind === 'createMissingTek' &&
        error instanceof YdbEncryptionError &&
        error.code === 'ENCRYPTION_JOB_STATE_INVALID'
      ) {
        throw new CliArgsError(
          'this createMissingTek job has a streamed tenant source; pass ' +
            '--tenants-file or --from-entity to resume it',
        );
      }
      throw error;
    }
  }
  const exitCode = jobRunExitCode(result);
  const report = toCliJobRunReport(result);
  emit(
    io,
    args.json === true,
    { command: 'encryption:job:run', exitCode, job: report },
    renderJobResultText(report),
  );
  return exitCode;
}

// ─────────────────────────────────────────────────────────────────────────────
// TEK lifecycle
// ─────────────────────────────────────────────────────────────────────────────

function keyspaceFamilyLoader(
  deps: EncryptionCommandDeps,
): KeyspaceFamilyLoader {
  return deps.loadKeyspaceFamily ?? createKeyspaceFamilyLoader(deps);
}

async function runTekLifecycle(
  args: CliArgs,
  deps: EncryptionCommandDeps,
  command: 'encryption:tek:disable' | 'encryption:tek:enable',
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const keyspace = required(args.keyspace, '--keyspace');
  const tenant = requiredTenant(args, '--tenant');
  const tekVersion = required(args.tekVersion, '--tek-version');
  if (tenant.name !== keyspace) {
    usageError(
      `--tenant identity belongs to keyspace "${tenant.name}", not "${keyspace}".`,
    );
  }
  const action = command === 'encryption:tek:disable' ? 'disable' : 'enable';
  let tekId = args.tekId;
  if (tekId === undefined || args.dryRun === true) {
    const family = await keyspaceFamilyLoader(deps)({
      keyspace,
      tenant,
      ...(tekId !== undefined ? { tekId } : {}),
    });
    tekId ??= family?.tekId;
    if (tekId === undefined) {
      throw new CliArgsError(
        `no TEK family was found for the selected tenant in keyspace ` +
          `"${keyspace}"; pass --tek-id`,
      );
    }
    if (
      args.dryRun === true &&
      !family?.versions.some(
        (version) => version.version === tekVersion && version.tekId === tekId,
      )
    ) {
      throw new CliArgsError(
        `TEK ${tekId}:${tekVersion} of keyspace "${keyspace}" was not found`,
      );
    }
  }
  if (args.dryRun === true) {
    const plan = [
      `would ${action} TEK ${tekId}:${tekVersion} of keyspace "${keyspace}"`,
      `statement: UPDATE <key table of "${keyspace}"> ` +
        `SET status = '${action === 'disable' ? 'disabled' : 'enabled'}' ` +
        `WHERE tek_id = '${tekId}' AND key_version = ${tekVersion}`,
      `tables touched: <key table of "${keyspace}">`,
      ...(action === 'disable'
        ? ['disabling the current version does not promote another version']
        : ['re-enabling a version does not make it current']),
    ];
    emit(
      io,
      args.json === true,
      { command, exitCode: 0, dryRun: true, plan },
      renderPlanText(plan),
    );
    return 0;
  }
  const input = { keyspace, tenant, tekId, tekVersion };
  if (action === 'disable') await deps.manager.disableTek(input);
  else await deps.manager.enableTek(input);
  emit(
    io,
    args.json === true,
    {
      command,
      exitCode: 0,
      keyspace,
      tekId,
      tekVersion,
      status: action === 'disable' ? 'disabled' : 'enabled',
    },
    [
      `TEK ${tekId}:${tekVersion} of keyspace "${keyspace}" is now ` +
        `${action === 'disable' ? 'disabled' : 'enabled'}.`,
    ],
  );
  return 0;
}

async function runTekDestroy(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const keyspace = required(args.keyspace, '--keyspace');
  const tenant = requiredTenant(args, '--tenant');
  const tekVersion = required(args.tekVersion, '--tek-version');
  if (tenant.name !== keyspace) {
    usageError(
      `--tenant identity belongs to keyspace "${tenant.name}", not "${keyspace}".`,
    );
  }
  if (args.force !== true) {
    throw tagExitCode(
      new CliArgsError('encryption:tek:destroy requires --force'),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }

  const family = await keyspaceFamilyLoader(deps)({
    keyspace,
    tenant,
    ...(args.tekId !== undefined ? { tekId: args.tekId } : {}),
  });
  const tekId = args.tekId ?? family?.tekId;
  if (tekId === undefined) {
    throw new CliArgsError(
      `no TEK family was found for the selected tenant in keyspace ` +
        `"${keyspace}"; pass --tek-id`,
    );
  }
  const expected = buildDestroyConfirmationToken({
    keyspace,
    tekId,
    version: tekVersion,
  });
  if (!confirmationTokenMatches(args.confirm, expected)) {
    throw tagExitCode(
      new CliArgsError(
        `confirmation token mismatch for encryption:tek:destroy ` +
          `(expected --confirm ${expected})`,
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }

  const versionRow = family?.versions.find(
    (version) => version.version === tekVersion && version.tekId === tekId,
  );
  if (!versionRow) {
    throw new CliArgsError(
      `TEK ${tekId}:${tekVersion} of keyspace "${keyspace}" was not found`,
    );
  }
  if (versionRow.status !== 'disabled') {
    throw tagExitCode(
      new CliArgsError(
        `TEK ${tekId}:${tekVersion} is enabled; disable it before destruction`,
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }
  if (family?.currentVersion === tekVersion) {
    throw tagExitCode(
      new CliArgsError(
        `TEK ${tekId}:${tekVersion} is the current version; it cannot be destroyed`,
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }

  // The same read-only proof runs for `--dry-run` and execution. Execution
  // then calls destroyTek(), which re-runs the proof inside the deleting
  // serializable transaction.
  const preflight = deps.preflightDestroy ?? createDestroyPreflight(deps);
  let proof: Awaited<ReturnType<DestroyPreflight>>;
  try {
    proof = await preflight({ keyspace, tenant, tekId, tekVersion });
  } catch (error) {
    if (
      error instanceof YdbEncryptionError &&
      error.code === 'ENCRYPTION_KEY_REFERENCED'
    ) {
      throw tagExitCode(error, EXIT_ENCRYPTION_UNSAFE);
    }
    throw error;
  }

  if (args.dryRun === true) {
    const plan = [
      `would destroy TEK ${tekId}:${tekVersion} of keyspace "${keyspace}"`,
      `reference scan: ${proof.referencesScanned} row(s) in ` +
        `${proof.tablesScanned.length} table(s), ` +
        `${proof.unfinishedJobs} unfinished job(s) checked`,
      `statement: DELETE FROM <key table of "${keyspace}"> ` +
        `WHERE tek_id = '${tekId}' AND key_version = ${tekVersion}`,
      `tables touched: ${proof.tablesScanned.join(', ') || '(none)'}`,
      ...DESTROY_COVERAGE_LIMITATIONS.map((line) => `  ${line}`),
    ];
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tek:destroy',
        exitCode: 0,
        dryRun: true,
        keyspace,
        tekId,
        tekVersion,
        referencesScanned: proof.referencesScanned,
        tablesScanned: proof.tablesScanned,
        unfinishedJobs: proof.unfinishedJobs,
        coverageLimitations: [...DESTROY_COVERAGE_LIMITATIONS],
        plan,
      },
      renderPlanText(plan),
    );
    return 0;
  }

  const result = await deps.manager.destroyTek({
    keyspace,
    tenant,
    tekId,
    tekVersion,
    force: true,
  });
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:tek:destroy',
      exitCode: 0,
      keyspace,
      tekId,
      tekVersion,
      destroyed: result.destroyed,
      referencesScanned: result.referencesScanned,
      latestVersionPreserved: result.latestVersionPreserved,
      auditId: result.auditId,
      coverageLimitations: [...DESTROY_COVERAGE_LIMITATIONS],
    },
    [
      `TEK ${tekId}:${tekVersion} was destroyed; ` +
        `scanned references: ${result.referencesScanned}, ` +
        `latest version preserved: ${result.latestVersionPreserved}.`,
      ...DESTROY_COVERAGE_LIMITATIONS.map((line) => `  ${line}`),
    ],
  );
  return 0;
}

async function runResetLeases(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const io = deps.io ?? consoleEncryptionIo;
  const jobTableName = deps.jobTableName ?? CLI_DEFAULT_JOB_TABLE;
  const expected = buildResetLeasesConfirmationToken(jobTableName);
  if (!confirmationTokenMatches(args.confirm, expected)) {
    throw new CliArgsError(
      `confirmation token mismatch for encryption:job:reset-leases ` +
        `(expected --confirm ${expected}).`,
    );
  }
  if (args.dryRun === true) {
    const plan = [
      `would clear lease_owner and lease_expires_at of every row of ` +
        `"${jobTableName}", preserving fencing_token`,
      `statement: UPDATE "${jobTableName}" SET lease_owner = NULL, ` +
        'lease_expires_at = epoch',
      `tables touched: ${jobTableName}`,
      'workers of the encryption jobs must already be stopped',
    ];
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:job:reset-leases',
        exitCode: 0,
        dryRun: true,
        jobTable: jobTableName,
        plan,
      },
      renderPlanText(plan),
    );
    return 0;
  }
  const result = await deps.manager.resetJobLeasesAfterRestore({
    workersStopped: true,
  });
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:job:reset-leases',
      exitCode: 0,
      jobTable: result.jobTable,
      resetJobs: result.resetJobs,
    },
    [
      `Cleared leases of ${result.resetJobs} job(s) in "${result.jobTable}" ` +
        '(fencing tokens preserved).',
    ],
  );
  return 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dispatch
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Runs one encryption command and returns its documented exit code.
 *
 * Errors are thrown (never printed here) so `cli.ts` can apply the exit-code
 * mapping and print a stack-free message to stderr.
 */
export async function runEncryptionCommand(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  switch (args.command) {
    case 'encryption:init':
      return runInit(args, deps);
    case 'encryption:status':
      return runStatus(args, deps);
    case 'encryption:verify':
      return runVerify(args, deps);
    case 'encryption:tek:create':
      return runTekCreate(args, deps);
    case 'encryption:tek:rotate':
      return runTekRotate(args, deps);
    case 'encryption:job:run':
      return runJobCommand(args, deps);
    case 'encryption:mek:rewrap':
      return runMekRewrap(args, deps);
    case 'encryption:eek:rotate':
      return runEekRotate(args, deps);
    case 'encryption:tenant:move':
      return runTenantMove(args, deps);
    case 'encryption:tek:disable':
      return runTekLifecycle(args, deps, 'encryption:tek:disable');
    case 'encryption:tek:enable':
      return runTekLifecycle(args, deps, 'encryption:tek:enable');
    case 'encryption:tek:destroy':
      return runTekDestroy(args, deps);
    case 'encryption:job:reset-leases':
      return runResetLeases(args, deps);
    default:
      throw new CliArgsError(
        `Unknown encryption command: ${args.command ?? '(none)'}.`,
      );
  }
}
