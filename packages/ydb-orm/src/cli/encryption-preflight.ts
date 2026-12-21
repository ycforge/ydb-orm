/**
 * Read-only preflight used by the encryption CLI (contract L.4).
 *
 * Two jobs:
 *  - resolve exactly one TEK family by canonical tenant identity and, when
 *    requested, one `tek_id` — never by scanning a paginated status report, so
 *    a different tenant can never be selected;
 *  - prove (as far as the registered metadata allows) that a TEK version is
 *    unreferenced and has no unfinished dependent job before destruction.
 *
 * Both routines issue SELECT statements only. Execution re-runs the same guard
 * checks inside the manager's deleting transaction, so a reference committed
 * after this preflight aborts the delete instead of being missed.
 */

import type { YdbBaseEntity } from '../entity/base-entity.js';
import type { YdbExecutor, YdbQuery } from '../core/interfaces.js';
import { mapToYdb } from '../core/mapper.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import { resolveEntityTableMetadata } from '../core/table-names.js';
import { getPhysicalDbSchema } from '../persistence/physical-columns.js';
import { getPhysicalPrimaryKeys } from '../relations/relation-join-columns.js';
import type { YdbPrimitive } from '../core/types.js';
import { YdbEncryptionError } from '../encryption/errors.js';
import type { YdbEncryptionRuntime } from '../encryption/runtime/encryption-runtime.js';
import type { YdbTenantIdentityInput } from '../encryption/jobs/job-types.js';
import {
  bindKeysetCursor,
  buildKeysetPageSql,
  encodeKeysetCheckpoint,
  parseKeysetCheckpoint,
  type YdbKeysetColumn,
} from '../encryption/jobs/keyset.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../encryption/envelope/columns.js';
import { decodeEnvelope } from '../encryption/envelope/codec.js';
import type { YdbEnvelopeV1 } from '../encryption/envelope/types.js';
import {
  TEK_STATE_VERSION,
  TEK_VERSION_COLUMN,
} from '../encryption/keys/tek-schema.js';

/** Read-only environment of the preflight (no writes, no manager state). */
export interface EncryptionPreflightEnv {
  runtime?: YdbEncryptionRuntime;
  executor?: YdbExecutor;
  entities?: readonly (typeof YdbBaseEntity)[];
  /** Bounded batch/page size; defaults to 1000. */
  pageSize?: number;
}

/** One TEK version of exactly one tenant family. */
export interface KeyspaceFamilyVersion {
  version: string;
  status: 'enabled' | 'disabled';
  tekId: string;
}

/** TEK family resolved by canonical tenant identity (contract A.15 subset). */
export interface KeyspaceFamily {
  tekId: string;
  currentVersion?: string;
  latestVersion?: string;
  versions: KeyspaceFamilyVersion[];
}

/** Input of a targeted family read. */
export interface KeyspaceFamilyInput {
  keyspace: string;
  tenant: YdbTenantIdentityInput;
  /** Requested family; defaults to the state row's current family. */
  tekId?: string;
}

/** Targeted family loader (injectable for tests). */
export type KeyspaceFamilyLoader = (
  input: KeyspaceFamilyInput,
) => Promise<KeyspaceFamily | undefined>;

/** Input of the destruction preflight. */
export interface DestroyPreflightInput {
  keyspace: string;
  tenant: YdbTenantIdentityInput;
  tekId: string;
  tekVersion: string;
}

/** Read-only destruction proof. */
export interface DestroyPreflightResult {
  referencesScanned: number;
  tablesScanned: string[];
  unfinishedJobs: number;
}

/** Destruction preflight (injectable for tests). */
export type DestroyPreflight = (
  input: DestroyPreflightInput,
) => Promise<DestroyPreflightResult>;

/** Fixed coverage disclaimers of the destruction proof (spec §20.4). */
export const DESTROY_COVERAGE_LIMITATIONS = [
  'Rows written or modified by raw SQL are outside this proof; only rows written through ORM metadata are scanned.',
  'Tables not registered in the encryption configuration are outside this proof.',
  'Backup-retention verification remains an operator responsibility.',
] as const;

const DEFAULT_PAGE_SIZE = 1000;
const MAX_FAMILY_VERSIONS = 1000;
const MAX_JOB_SCAN_ROWS = 1000;

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function requireEnv(env: EncryptionPreflightEnv): {
  runtime: YdbEncryptionRuntime;
  executor: YdbExecutor;
} {
  if (!env.runtime || !env.executor) {
    fail(
      'ENCRYPTION_MODE_INVALID',
      'the encryption CLI preflight requires an encryption runtime and executor',
    );
  }
  return { runtime: env.runtime, executor: env.executor };
}

function versionString(value: unknown, field: string): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return value;
  return fail(
    'ENCRYPTION_MODE_INVALID',
    `key-table column "${field}" is not a canonical Int64 version`,
    { field },
  );
}

function optionalVersion(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  return versionString(value, field);
}

function tenantValues(
  runtime: YdbEncryptionRuntime,
  input: KeyspaceFamilyInput,
): {
  columns: YdbKeysetColumn[];
  values: unknown[];
  keysTable: string;
} {
  const descriptor = runtime.getTenantDescriptor(input.keyspace);
  const columns: YdbKeysetColumn[] = descriptor.primaryKey.map((component) => ({
    column: component.property,
    type: component.type,
  }));
  const primaryKeyValue = (input.tenant as { primaryKeyValue?: unknown })
    .primaryKeyValue;
  if (typeof primaryKeyValue !== 'string' || primaryKeyValue.length === 0) {
    fail(
      'ENCRYPTION_TENANT_REQUIRED',
      `tenant identity for keyspace "${input.keyspace}" has no canonical primaryKeyValue`,
      { keyspace: input.keyspace },
    );
  }
  const values = parseKeysetCheckpoint(primaryKeyValue, columns);
  return { columns, values, keysTable: descriptor.keysTable };
}

function tenantWhere(columns: readonly YdbKeysetColumn[]): string {
  return columns
    .map((column, index) => `${quoteIdentifier(column.column)} = $p${index}`)
    .join(' AND ');
}

function bindTenantValues(
  query: YdbQuery,
  columns: readonly YdbKeysetColumn[],
  values: readonly unknown[],
): void {
  columns.forEach((column, index) => {
    query.parameter(
      `p${index}`,
      mapToYdb(column.type, values[index], column.column),
    );
  });
}

/**
 * Default targeted family reader: one state-row lookup and one bounded version
 * scan by canonical tenant PK (plus the requested `tek_id` when given).
 */
export function createKeyspaceFamilyLoader(
  env: EncryptionPreflightEnv,
): KeyspaceFamilyLoader {
  return async (input) => {
    const { runtime, executor } = requireEnv(env);
    const { columns, values, keysTable } = tenantValues(runtime, input);
    const where = tenantWhere(columns);

    const stateQuery = executor([
      `SELECT tek_id, current_version, latest_version FROM ${quoteIdentifier(keysTable)} ` +
        `WHERE ${where} AND ${quoteIdentifier(TEK_VERSION_COLUMN)} = $state_version`,
    ] as unknown as TemplateStringsArray);
    bindTenantValues(stateQuery, columns, values);
    stateQuery.parameter('state_version', mapToYdb('Int64', TEK_STATE_VERSION));
    const stateRows =
      ((await stateQuery) as unknown as Record<string, unknown>[][])[0] ?? [];
    const state = stateRows[0];
    if (!state) return undefined;
    const stateTekId = state.tek_id;
    if (typeof stateTekId !== 'string' || stateTekId.length === 0) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        'the tenant key state row has no tek_id',
        { keyspace: input.keyspace },
      );
    }
    const tekId = input.tekId ?? stateTekId;
    const conditions = [
      where,
      `${quoteIdentifier(TEK_VERSION_COLUMN)} > $state_version`,
      'tek_id = $tek_id',
    ];
    const versionsQuery = executor([
      `SELECT ${quoteIdentifier(TEK_VERSION_COLUMN)}, status, tek_id FROM ` +
        `${quoteIdentifier(keysTable)} WHERE ${conditions.join(' AND ')} ` +
        `ORDER BY ${quoteIdentifier(TEK_VERSION_COLUMN)} ` +
        `LIMIT ${MAX_FAMILY_VERSIONS + 1}`,
    ] as unknown as TemplateStringsArray);
    bindTenantValues(versionsQuery, columns, values);
    versionsQuery.parameter(
      'state_version',
      mapToYdb('Int64', TEK_STATE_VERSION),
    );
    versionsQuery.parameter('tek_id', mapToYdb('Utf8', tekId));
    const versionRows =
      ((await versionsQuery) as unknown as Record<string, unknown>[][])[0] ??
      [];
    if (versionRows.length > MAX_FAMILY_VERSIONS) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant "${input.keyspace}" has more than ${MAX_FAMILY_VERSIONS} TEK versions`,
        { keyspace: input.keyspace },
      );
    }
    const currentVersion = optionalVersion(
      state.current_version,
      'current_version',
    );
    const latestVersion = optionalVersion(
      state.latest_version,
      'latest_version',
    );
    return {
      tekId,
      ...(currentVersion !== undefined ? { currentVersion } : {}),
      ...(latestVersion !== undefined ? { latestVersion } : {}),
      versions: versionRows.map((row) => {
        const status = row.status;
        if (status !== 'enabled' && status !== 'disabled') {
          return fail(
            'ENCRYPTION_MODE_INVALID',
            `TEK version "${String(row[TEK_VERSION_COLUMN])}" has an unknown status`,
            { keyspace: input.keyspace },
          );
        }
        return {
          version: versionString(row[TEK_VERSION_COLUMN], TEK_VERSION_COLUMN),
          status,
          tekId,
        };
      }),
    };
  };
}

function toBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  return null;
}

/** Envelope field/EEK parent reference check (same predicate as the manager). */
function envelopeReferencesTek(
  envelope: YdbEnvelopeV1,
  tekId: string,
  tekVersion: string,
): boolean {
  const matches = (reference?: {
    tekId?: string;
    tekVersion?: string;
  }): boolean =>
    reference?.tekId === tekId && reference?.tekVersion === tekVersion;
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

interface DependentTable {
  tableName: string;
  keyspace: string;
  columns: YdbKeysetColumn[];
}

function dependentTables(env: EncryptionPreflightEnv): DependentTable[] {
  const runtime = env.runtime;
  if (!runtime) return [];
  const tables: DependentTable[] = [];
  for (const entity of env.entities ?? []) {
    const logicalMeta = getYdbEntityMetadata(entity);
    if (!logicalMeta) continue;
    const meta = resolveEntityTableMetadata(logicalMeta, runtime.prefix);
    const config = runtime.getEntityConfig(entity);
    if (config.mode === 'legacy') continue;
    const binding = config.tenantBinding;
    if (binding === undefined) continue;
    const schema = getPhysicalDbSchema(meta);
    const columns: YdbKeysetColumn[] = [];
    for (const property of getPhysicalPrimaryKeys(meta)) {
      const type = schema[property] as YdbPrimitive | undefined;
      if (type === undefined) {
        fail(
          'ENCRYPTION_MODE_INVALID',
          `entity "${entity.name}" primary key "${property}" has no physical column type`,
          { entity: entity.name },
        );
      }
      columns.push({ column: property, type });
    }
    tables.push({
      tableName: meta.tableName,
      keyspace: binding.descriptor.name,
      columns,
    });
  }
  return tables;
}

function parseJobTarget(row: Record<string, unknown>): Record<string, unknown> {
  const raw = row.target_ref;
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Whether a job may touch a keyspace. `undefined` means "cannot prove it does
 * not" and fails closed, mirroring the manager's deletion transaction.
 */
function jobTouchesKeyspace(
  row: Record<string, unknown>,
  keyspace: string,
  bindingByTable: ReadonlyMap<string, string>,
): boolean | undefined {
  const rowKeyspace = row.keyspace;
  if (rowKeyspace === keyspace) return true;
  if (typeof rowKeyspace === 'string' && rowKeyspace.length > 0) return false;
  const target = parseJobTarget(row);
  switch (row.kind) {
    case 'rewrapMek': {
      const keyspaces = target.keyspaces;
      if (keyspaces === undefined) return true;
      if (!Array.isArray(keyspaces)) return undefined;
      if (!keyspaces.every((name) => typeof name === 'string'))
        return undefined;
      return keyspaces.includes(keyspace);
    }
    case 'rotateTek':
      return typeof target.keyspace === 'string'
        ? target.keyspace === keyspace
        : undefined;
    case 'rotateEek':
    case 'moveTenant': {
      const tableName =
        (typeof row.table_name === 'string' ? row.table_name : undefined) ??
        (typeof target.tableName === 'string' ? target.tableName : undefined);
      if (tableName === undefined) return undefined;
      return bindingByTable.get(tableName) === keyspace;
    }
    default:
      return undefined;
  }
}

async function scanUnfinishedJobs(
  env: EncryptionPreflightEnv,
  keyspace: string,
  bindingByTable: ReadonlyMap<string, string>,
): Promise<number> {
  const { runtime, executor } = requireEnv(env);
  const jobTable = runtime.jobTableName;
  let checked = 0;
  for (const state of ['pending', 'running', 'failed'] as const) {
    const sql =
      `SELECT job_id, kind, state, keyspace, entity_name, table_name, target_ref ` +
      `FROM ${quoteIdentifier(jobTable)} WHERE state = $state ` +
      `ORDER BY created_at DESC, job_id ASC LIMIT ${MAX_JOB_SCAN_ROWS + 1}`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    query.parameter('state', mapToYdb('Utf8', state));
    const rows =
      ((await query) as unknown as Record<string, unknown>[][])[0] ?? [];
    if (rows.length > MAX_JOB_SCAN_ROWS) {
      return fail(
        'ENCRYPTION_KEY_REFERENCED',
        `cannot prove that no unfinished job references keyspace "${keyspace}": ` +
          `the ${state} job scan is truncated`,
        { keyspace },
      );
    }
    for (const row of rows) {
      checked += 1;
      if (row.kind === 'createMissingTek') continue;
      const touches = jobTouchesKeyspace(row, keyspace, bindingByTable);
      if (touches !== false) {
        return fail(
          'ENCRYPTION_KEY_REFERENCED',
          `keyspace "${keyspace}" has an unfinished ${state} job ` +
            `"${String(row.job_id)}" that may reference its keys`,
          { keyspace, jobId: String(row.job_id) },
        );
      }
    }
  }
  return checked;
}

/**
 * Default destruction preflight: bounded full-PK keyset scans of every
 * registered dependent table of the keyspace, reading `_ydb_envelope` and
 * parsing field/EEK parent references in-process, plus a bounded unfinished-job
 * scan.
 */
export function createDestroyPreflight(
  env: EncryptionPreflightEnv,
): DestroyPreflight {
  return async (input) => {
    const { executor } = requireEnv(env);
    const pageSize = env.pageSize ?? DEFAULT_PAGE_SIZE;
    const allTables = dependentTables(env);
    const tables = allTables.filter(
      (table) => table.keyspace === input.keyspace,
    );
    const bindingByTable = new Map<string, string>(
      allTables.map((table) => [table.tableName, table.keyspace]),
    );

    let referencesScanned = 0;
    for (const table of tables) {
      let cursor: unknown[] | undefined;
      for (;;) {
        const sql = buildKeysetPageSql({
          tableName: table.tableName,
          columns: table.columns,
          projection: [ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN],
          hasCursor: cursor !== undefined,
          limit: pageSize,
        });
        const query = executor([sql] as unknown as TemplateStringsArray);
        if (cursor !== undefined) {
          bindKeysetCursor(query, table.columns, cursor);
        }
        const rows =
          ((await query) as unknown as Record<string, unknown>[][])[0] ?? [];
        for (const row of rows) {
          referencesScanned += 1;
          const pk = encodeKeysetCheckpoint(
            table.columns,
            table.columns.map((column) => row[column.column]),
          );
          const bytes = toBytes(row[ENVELOPE_COLUMN]);
          const scheme = row[ENVELOPE_SCHEME_COLUMN];
          if (bytes === null || bytes.length === 0) {
            if (typeof scheme === 'string' && scheme.length > 0) {
              return fail(
                'ENCRYPTION_ENVELOPE_INVALID',
                `cannot prove absence of TEK ${input.tekId}:${input.tekVersion} ` +
                  `references: row ${pk} of table "${table.tableName}" has a scheme ` +
                  'but no envelope',
                { table: table.tableName },
              );
            }
            continue;
          }
          let envelope: YdbEnvelopeV1;
          try {
            envelope = decodeEnvelope(bytes);
          } catch {
            return fail(
              'ENCRYPTION_ENVELOPE_INVALID',
              `cannot prove absence of TEK ${input.tekId}:${input.tekVersion} ` +
                `references: row ${pk} of table "${table.tableName}" has an ` +
                'unreadable envelope',
              { table: table.tableName },
            );
          }
          if (envelopeReferencesTek(envelope, input.tekId, input.tekVersion)) {
            return fail(
              'ENCRYPTION_KEY_REFERENCED',
              `TEK ${input.tekId}:${input.tekVersion} is referenced by row ${pk} ` +
                `of table "${table.tableName}"`,
              {
                tekId: input.tekId,
                tekVersion: input.tekVersion,
                table: table.tableName,
              },
            );
          }
        }
        if (rows.length < pageSize) break;
        cursor = table.columns.map(
          (column) => rows[rows.length - 1][column.column],
        );
      }
    }

    const unfinishedJobs = await scanUnfinishedJobs(
      env,
      input.keyspace,
      bindingByTable,
    );
    return {
      referencesScanned,
      tablesScanned: tables.map((table) => table.tableName),
      unfinishedJobs,
    };
  };
}
