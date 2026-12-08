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
import { createInterface } from 'node:readline';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import type { YdbExecutor } from '../core/interfaces.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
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
  writeJsonReport,
  type EncryptionIo,
} from './encryption-output.js';
import type {
  YdbEncryptionStatus,
  YdbEncryptionVerifyReport,
} from '../encryption/runtime/ydb-encryption-manager.js';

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
}

/** Default job-table name used by the reset-leases token (contract L.4). */
export const CLI_DEFAULT_JOB_TABLE = DEFAULT_ENCRYPTION_JOB_TABLE;

const DISCOVERY_PAGE_SIZE = 1000;
const MAX_VERIFY_CALLS = 10000;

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

/** Reads one JSONL file line by line with bounded memory (never echoes it). */
async function* readJsonlLines(file: string): AsyncGenerator<string> {
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream(file, { encoding: 'utf8' });
  } catch {
    throw new CliArgsError(`Cannot read --tenants-file: ${file}`);
  }
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.trim() !== '') yield line;
    }
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new CliArgsError(
      `Cannot read --tenants-file: ${file}` +
        (typeof code === 'string' ? ` (${code})` : ''),
    );
  } finally {
    lines.close();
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
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        '--from-entity discovery requires an encryption runtime and executor',
      );
    }
    const found = entities.find((entity) => {
      const meta = getYdbEntityMetadata(entity);
      return (
        meta !== undefined &&
        (entity.name === input.entity || meta.tableName === input.entity)
      );
    });
    if (!found) {
      usageError(
        `--from-entity "${input.entity}" is not part of the configured entities.`,
      );
    }
    const meta = getYdbEntityMetadata(found);
    if (!meta) {
      usageError(`--from-entity "${input.entity}" is not a decorated entity.`);
    }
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
        throw new YdbEncryptionError(
          'ENCRYPTION_MODE_INVALID',
          '--rewrap-provider requires an encryption runtime and executor',
        );
      }
      const master: YdbMasterKeyProvider | undefined =
        runtime.registry.master.get(options.rewrapProvider);
      if (!master) {
        throw new YdbEncryptionError(
          'ENCRYPTION_PROVIDER_NOT_REGISTERED',
          `master provider "${options.rewrapProvider}" is not registered`,
          { providerId: options.rewrapProvider },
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

async function runStatus(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  const status = await deps.manager.status({
    ...(args.keyspace !== undefined ? { keyspace: args.keyspace } : {}),
    ...(args.entity !== undefined ? { entity: args.entity } : {}),
    ...(args.state !== undefined ? { state: args.state } : {}),
  });
  let report: YdbEncryptionStatus = status;
  if (args.job !== undefined) {
    const filtered = filterStatusByJob(status, args.job);
    // The job may be outside the status page (default limit 100); a direct
    // read still shows it instead of silently reporting "no such job".
    report =
      filtered.jobs.length > 0
        ? filtered
        : {
            ...status,
            jobs: [await deps.manager.jobStatus(args.job)],
          };
  }
  emit(
    deps.io ?? consoleEncryptionIo,
    args.json === true,
    { command: 'encryption:status', exitCode: 0, status: report },
    renderStatusText(report),
  );
  return 0;
}

/** Scans every page of a bounded/resumable verification. */
async function runVerify(
  args: CliArgs,
  deps: EncryptionCommandDeps,
): Promise<number> {
  let report: YdbEncryptionVerifyReport | undefined;
  let checkpoint: string | undefined;
  for (let call = 0; call < MAX_VERIFY_CALLS; call += 1) {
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
      throw new YdbEncryptionError(
        'ENCRYPTION_JOB_STATE_INVALID',
        'verification did not make progress; rerun with a smaller --batch-size',
      );
    }
    checkpoint = next.checkpoint;
  }
  if (report === undefined) {
    throw new YdbEncryptionError(
      'ENCRYPTION_JOB_STATE_INVALID',
      'verification produced no report',
    );
  }
  const exitCode = report.issues.length > 0 ? EXIT_ENCRYPTION_VERIFICATION : 0;
  if (!report.complete) {
    (deps.io ?? consoleEncryptionIo).stderr(
      'Verification is incomplete: the scan budget ended before every table was read.',
    );
  }
  emit(
    deps.io ?? consoleEncryptionIo,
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
      iterable: readTenantIdentitiesFile(file, keyspace),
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
      iterable: discovery({ entity, keyspace }),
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
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tek:create',
        exitCode: 0,
        dryRun: true,
        keyspace,
        plan: planned,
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
  const text = renderJobResultText(result);
  if (discovery !== undefined) text.push(`note: ${discovery.disclaimer}`);
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:tek:create',
      exitCode,
      job: result,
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
    emit(
      io,
      true === args.json,
      {
        command: 'encryption:tek:rotate',
        exitCode: 0,
        dryRun: true,
        plan,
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
    const jsonEscrow = escrowJson(escrow, args.rewrapProvider);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:tek:rotate',
        exitCode,
        job: result,
        ...(jsonEscrow !== undefined ? { escrow: jsonEscrow } : {}),
      },
      [
        ...renderJobResultText(result),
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
    emit(
      io,
      args.json === true,
      { command: 'encryption:mek:rewrap', exitCode: 0, dryRun: true, plan },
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
  emit(
    io,
    args.json === true,
    { command: 'encryption:mek:rewrap', exitCode, job: result },
    renderJobResultText(result),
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
    emit(
      io,
      args.json === true,
      { command: 'encryption:eek:rotate', exitCode: 0, dryRun: true, plan },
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
    const jsonEscrow = escrowJson(escrow, args.rewrapProvider);
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:eek:rotate',
        exitCode,
        job: result,
        ...(jsonEscrow !== undefined ? { escrow: jsonEscrow } : {}),
      },
      [
        ...renderJobResultText(result),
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
        readTenantMovePairsFile(args.tenantsFile!),
      );
      plan.push(`pairs from --tenants-file: ${count}`);
      plan.push('bulk destinations are not a complete verification scope');
    } else {
      plan.push('source and target tenant: one explicit pair');
    }
    if (args.batchSize !== undefined)
      plan.push(`batch size: ${args.batchSize}`);
    emit(
      io,
      args.json === true,
      { command: 'encryption:tenant:move', exitCode: 0, dryRun: true, plan },
      renderPlanText(plan),
    );
    return 0;
  }

  const input: YdbMoveTenantInput = {
    entity,
    ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
  };
  if (fromFile) {
    input.pairs = readTenantMovePairsFile(args.tenantsFile!);
  } else {
    input.from = args.fromTenant;
    input.to = args.toTenant;
  }
  const handle = await deps.manager.moveTenant(input);
  const { result } = await runJob({
    handle,
  });
  const exitCode = jobRunExitCode(result);
  const text = renderJobResultText(result);
  if (fromFile) {
    text.push(
      'note: a streamed move list is not persisted; resuming requires the same ' +
        'file (destination scope of the job is not complete).',
    );
  }
  emit(
    io,
    args.json === true,
    {
      command: 'encryption:tenant:move',
      exitCode,
      job: result,
      ...(fromFile
        ? {
            moveSource: {
              mode: 'stream',
              complete: false,
              disclaimer:
                'A streamed move list is not persisted; the destination scope ' +
                'of the job is not complete for later verification.',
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
  const status = await deps.manager.jobStatus(jobId);

  if (args.dryRun === true) {
    const plan = [
      `job ${jobId} (${status.kind}) is ${status.state}`,
      ...(status.checkpoint !== undefined
        ? [`checkpoint: ${status.checkpoint}`]
        : []),
      ...(status.keyspace !== undefined
        ? [`keyspace: ${status.keyspace}`]
        : []),
      ...(status.entityName !== undefined
        ? [`entity: ${status.entityName}`]
        : []),
      'would run/resume the job and commit its batches',
    ];
    emit(
      io,
      args.json === true,
      {
        command: 'encryption:job:run',
        exitCode: 0,
        dryRun: true,
        job: status,
        plan,
      },
      renderPlanText(plan),
    );
    return 0;
  }

  let result: YdbEncryptionJobRunResult;
  if (status.kind === 'createMissingTek' && args.tenantsFile !== undefined) {
    const keyspace = status.keyspace;
    if (keyspace === undefined) {
      throw new YdbEncryptionError(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job "${jobId}" has no keyspace to reattach a tenant source to`,
      );
    }
    const sourceId = tenantsFileSourceId(keyspace, args.tenantsFile);
    const handle = await deps.manager.createMissingTek({
      keyspace,
      tenants: readTenantIdentitiesFile(args.tenantsFile, keyspace),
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
        throw new YdbEncryptionError(
          error.code,
          `${error.message}; pass --tenants-file to resume a streamed ` +
            'createMissingTek job from the CLI',
          error.context,
        );
      }
      throw error;
    }
  }
  const exitCode = jobRunExitCode(result);
  emit(
    io,
    args.json === true,
    { command: 'encryption:job:run', exitCode, job: result },
    renderJobResultText(result),
  );
  return exitCode;
}

// ─────────────────────────────────────────────────────────────────────────────
// TEK lifecycle
// ─────────────────────────────────────────────────────────────────────────────

interface KeyspaceFamily {
  tekId: string;
  currentVersion?: string;
  versions: { version: string; status: 'enabled' | 'disabled' }[];
}

/** Reads the key family of one tenant through the read-only status report. */
async function readKeyspaceFamily(
  deps: EncryptionCommandDeps,
  keyspace: string,
  tenant: CliTenantIdentity,
): Promise<KeyspaceFamily | undefined> {
  const status = await deps.manager.status({ keyspace });
  const families = status.keyspaces.filter(
    (item) => item.name === keyspace && item.tekId !== undefined,
  );
  const family =
    families.find((item) => item.tenantPk === tenant.primaryKeyValue) ??
    (families.length === 1 ? families[0] : undefined);
  if (!family?.tekId) return undefined;
  return {
    tekId: family.tekId,
    ...(family.currentVersion !== undefined
      ? { currentVersion: family.currentVersion }
      : {}),
    versions: family.versions.map((version) => ({
      version: version.version,
      status: version.status,
    })),
  };
}

async function resolveTekId(
  args: CliArgs,
  deps: EncryptionCommandDeps,
  keyspace: string,
  tenant: CliTenantIdentity,
): Promise<string> {
  if (args.tekId !== undefined) return args.tekId;
  const family = await readKeyspaceFamily(deps, keyspace, tenant);
  if (!family) {
    throw new YdbEncryptionError(
      'ENCRYPTION_KEY_NOT_FOUND',
      `no TEK family was found for tenant "${keyspace}"; pass --tek-id`,
      { keyspace },
    );
  }
  return family.tekId;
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
  const tekId = await resolveTekId(args, deps, keyspace, tenant);
  const action = command === 'encryption:tek:disable' ? 'disable' : 'enable';
  if (args.dryRun === true) {
    const plan = [
      `would ${action} TEK ${tekId}:${tekVersion} of keyspace "${keyspace}"`,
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
      new YdbEncryptionError(
        'ENCRYPTION_KEY_REFERENCED',
        'encryption:tek:destroy requires --force',
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }

  const family = await readKeyspaceFamily(deps, keyspace, tenant);
  const tekId = args.tekId ?? family?.tekId;
  if (tekId === undefined) {
    throw new YdbEncryptionError(
      'ENCRYPTION_KEY_NOT_FOUND',
      `no TEK family was found for tenant "${keyspace}"; pass --tek-id`,
      { keyspace },
    );
  }
  const expected = buildDestroyConfirmationToken({
    keyspace,
    tekId,
    version: tekVersion,
  });
  if (!confirmationTokenMatches(args.confirm, expected)) {
    throw tagExitCode(
      new YdbEncryptionError(
        'ENCRYPTION_KEY_REFERENCED',
        `confirmation token mismatch for encryption:tek:destroy ` +
          `(expected --confirm ${expected})`,
        { keyspace, tekId, tekVersion },
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }

  const versionRow = family?.versions.find(
    (version) => version.version === tekVersion,
  );
  if (!versionRow) {
    throw new YdbEncryptionError(
      'ENCRYPTION_KEY_NOT_FOUND',
      `TEK ${tekId}:${tekVersion} of keyspace "${keyspace}" was not found`,
      { keyspace, tekId, tekVersion },
    );
  }
  if (versionRow.status !== 'disabled') {
    throw tagExitCode(
      new YdbEncryptionError(
        'ENCRYPTION_KEY_REFERENCED',
        `TEK ${tekId}:${tekVersion} is enabled; disable it before destruction`,
        { keyspace, tekId, tekVersion },
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }
  if (family?.currentVersion === tekVersion) {
    throw tagExitCode(
      new YdbEncryptionError(
        'ENCRYPTION_KEY_REFERENCED',
        `TEK ${tekId}:${tekVersion} is the current version; it cannot be destroyed`,
        { keyspace, tekId, tekVersion },
      ),
      EXIT_ENCRYPTION_UNSAFE,
    );
  }

  const coverageLimitations = [
    'Rows written or modified by raw SQL are outside this proof; only rows written through ORM metadata are scanned.',
    'Tables not registered in the encryption configuration are outside this proof.',
    'Backup-retention verification remains an operator responsibility.',
  ];
  if (args.dryRun === true) {
    const plan = [
      `would destroy TEK ${tekId}:${tekVersion} of keyspace "${keyspace}"`,
      'a bounded full-PK scan of every registered dependent table would read _ydb_envelope and reject live references or unfinished jobs',
      ...coverageLimitations.map((line) => `  ${line}`),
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
        coverageLimitations,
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
      coverageLimitations,
    },
    [
      `TEK ${tekId}:${tekVersion} was destroyed; ` +
        `scanned references: ${result.referencesScanned}, ` +
        `latest version preserved: ${result.latestVersionPreserved}.`,
      ...coverageLimitations.map((line) => `  ${line}`),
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
