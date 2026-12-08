import { v4 as uuidv4 } from 'uuid';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import type { YdbExecutor, YdbQuery } from '../../core/interfaces.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { resolveRetrieveLimit } from '../../core/query-limits.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import type { YdbPrimitive } from '../../core/types.js';
import type { YdbTenantIdentity } from '../jobs/job-types.js';
import type { YdbTenantDescriptor } from '../metadata/tenant-metadata.js';
import type { YdbMasterKeyProvider } from '../providers/master-key-provider.interface.js';
import type { YdbDataCryptoProvider } from '../providers/data-crypto-provider.interface.js';
import { YdbEncryptionError } from '../errors.js';
import { encodeTekWrapBinding } from '../envelope/binding.js';
import { TEK_STATE_VERSION, TEK_VERSION_COLUMN } from './tek-schema.js';
import type { YdbTekCachePurgeReference } from './key-cache.js';
import {
  bindKeysetCursor,
  buildKeysetPageSql,
  type YdbKeysetColumn,
} from '../jobs/keyset.js';

/** Hard page bound of one TEK inventory SELECT. */
const MAX_TEK_SCAN_ROWS = 1000;

/** Decoded state row (`key_version = 0`). */
export interface TekStateRow {
  tekId: string;
  /** Exact positive Int64 version (decimal string). */
  currentVersion: string;
  /** Exact positive Int64 version (decimal string). */
  latestVersion: string;
  createdAt: Date;
  updatedAt?: Date;
}

/** Candidate key family generated before a write transaction opens. */
export interface PreparedTenantKeyFamily {
  descriptor: YdbTenantDescriptor;
  tenantIdentity: YdbTenantIdentity;
  /** Stable family id (state row `tek_id`). */
  tekId: string;
  /** Plaintext TEK material; the caller must zeroize it after use. */
  material: Uint8Array;
  /** Version row as decoded by `TekVersionRow` (version `1`). */
  row: TekVersionRow;
  /** Raw rows bound into the caller-controlled INSERT. */
  rows: readonly Record<string, unknown>[];
}

/** Decoded positive TEK version row. */
export interface TekVersionRow {
  tekId: string;
  /** Exact positive Int64 version (decimal string). */
  version: string;
  status: 'enabled' | 'disabled';
  wrappedKey: Uint8Array;
  mekProviderId: string;
  mekId: string;
  mekVersion: string;
  dataProviderId: string;
  keyFormatId: string;
  wrapAlgorithmId?: string;
  createdAt: Date;
  disabledAt?: Date;
}

/** Minimal purge hook implemented by `YdbTekKeyCache`. */
export interface TekCachePurger {
  purge(reference: YdbTekCachePurgeReference): number;
}

/** Read-only version summary of one TEK family (status reports). */
export interface TekFamilyVersionSummary {
  /** Exact positive Int64 version (decimal string). */
  version: string;
  status: 'enabled' | 'disabled';
  mekProviderId: string;
  mekId: string;
  mekVersion: string;
  dataProviderId: string;
  keyFormatId: string;
  wrapAlgorithmId?: string;
  createdAt: Date;
  disabledAt?: Date;
}

/**
 * Read-only listing of one TEK family of a keyspace. Deliberately carries no
 * wrapped-key bytes: status/verify must never expose key material.
 */
export interface TekFamilyListing {
  /** Canonical `pk:v1` of the tenant identity. */
  tenantPrimaryKeyValue: string;
  state: TekStateRow;
  versions: TekFamilyVersionSummary[];
}

export interface YdbTekStoreDeps {
  executor: YdbExecutor;
  master: YdbMasterKeyProvider;
  data: YdbDataCryptoProvider;
  /** Resolves a keyspace descriptor by stable tenant name. */
  resolveDescriptor?: (tenantName: string) => YdbTenantDescriptor;
  /** Audit table name; default `ydb_encryption_audit`. */
  auditTableName?: string;
  keyCache?: TekCachePurger;
  generateId?: () => string;
  now?: () => Date;
  zeroize?: (material: Uint8Array) => void;
}

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string') return new Date(value);
  return new Date(0);
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value === null || value === undefined) return new Uint8Array();
  return new Uint8Array(value as ArrayLike<number>);
}

/** Exact decimal representation of an Int64 row value. */
function toVersionString(value: unknown): string {
  return typeof value === 'bigint' ? value.toString() : String(value);
}

/** Validates a canonical positive Int64 version string (no Number coercion). */
function requirePositiveVersion(value: unknown): string {
  const text =
    typeof value === 'bigint'
      ? value.toString()
      : typeof value === 'string'
        ? value
        : '';
  if (!/^[1-9][0-9]*$/.test(text) || BigInt(text) > 9223372036854775807n) {
    throw new YdbEncryptionError(
      'ENCRYPTION_KEY_NOT_FOUND',
      `TEK version must be a canonical positive Int64 decimal string (got ${JSON.stringify(value)})`,
      { tekVersion: typeof value === 'string' ? value : String(value) },
    );
  }
  return text;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalDate(value: unknown): Date | undefined {
  return value === null || value === undefined ? undefined : toDate(value);
}

function zeroize(material: Uint8Array): void {
  try {
    material.fill(0);
  } catch {
    // Best effort.
  }
}

/** True for YDB claim conflicts (PK insert race / aborted transaction). */
export function isTekClaimConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const candidate = current as {
      code?: unknown;
      cause?: unknown;
      constructor?: { name?: string };
    };
    if (
      candidate.code === StatusIds_StatusCode.ABORTED ||
      candidate.code === StatusIds_StatusCode.PRECONDITION_FAILED ||
      candidate.code === StatusIds_StatusCode.ALREADY_EXISTS
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

/**
 * Decodes a canonical `pk:v1` component (a stored-value string) back into the
 * typed value the SDK mapper expects. Canonical Uuid/Utf8/date strings pass
 * through; numeric ordinals, booleans and base64 byte strings are restored.
 */
function decodeCanonicalStorageValue(
  type: YdbPrimitive,
  value: string,
): unknown {
  switch (type) {
    case 'Int32':
    case 'Double':
    case 'Float': {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw new Error(`not a finite ${type} value`);
      }
      return numeric;
    }
    case 'Bool':
      if (value !== 'true' && value !== 'false') {
        throw new Error('not a boolean value');
      }
      return value === 'true';
    case 'Bytes':
      return new Uint8Array(Buffer.from(value, 'base64'));
    default:
      // Uuid/Utf8/Int64/Date/Datetime/Timestamp accept the canonical string.
      return value;
  }
}

/**
 * Physical TEK storage (spec §9.1, contract E.1/F.1).
 *
 * Owns crash-safe initial creation, exact-version reads, rotation CAS and the
 * TEK lifecycle status transitions. All statements needed for an invariant run
 * in one `serializableReadWrite` transaction; remote provider calls happen
 * before the transaction opens.
 */
export class YdbTekStore {
  private readonly executor: YdbExecutor;
  private readonly master: YdbMasterKeyProvider;
  private readonly data: YdbDataCryptoProvider;
  private readonly resolveDescriptor?: (
    tenantName: string,
  ) => YdbTenantDescriptor;
  private readonly auditTableName: string;
  private readonly keyCache?: TekCachePurger;
  private readonly generateId: () => string;
  private readonly now: () => Date;
  private readonly zeroizeMaterial: (material: Uint8Array) => void;

  constructor(deps: YdbTekStoreDeps) {
    this.executor = deps.executor;
    this.master = deps.master;
    this.data = deps.data;
    this.resolveDescriptor = deps.resolveDescriptor;
    this.auditTableName = deps.auditTableName ?? 'ydb_encryption_audit';
    this.keyCache = deps.keyCache;
    this.generateId = deps.generateId ?? (() => uuidv4());
    this.now = deps.now ?? (() => new Date());
    this.zeroizeMaterial = deps.zeroize ?? zeroize;
  }

  private descriptorFor(tenantName: string): YdbTenantDescriptor {
    if (!this.resolveDescriptor) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `cannot resolve tenant keyspace "${tenantName}" without a descriptor resolver`,
      );
    }
    return this.resolveDescriptor(tenantName);
  }

  private readTenantValues(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
  ): unknown[] {
    if (identity.name !== descriptor.name) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant identity name "${identity.name}" does not match keyspace "${descriptor.name}"`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(identity.primaryKeyValue);
    } catch {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant "${descriptor.name}" has a malformed canonical primary key`,
      );
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      parsed[0] !== 'pk:v1' ||
      !Array.isArray(parsed[1])
    ) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant "${descriptor.name}" has a malformed canonical primary key`,
      );
    }
    const entries = parsed[1] as unknown[][];
    if (entries.length !== descriptor.primaryKey.length) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant "${descriptor.name}" primary key has ${entries.length} component(s), ` +
          `expected ${descriptor.primaryKey.length}`,
      );
    }
    const values: unknown[] = [];
    for (let i = 0; i < descriptor.primaryKey.length; i += 1) {
      const expected = descriptor.primaryKey[i];
      const entry = entries[i];
      if (
        !Array.isArray(entry) ||
        entry.length !== 3 ||
        entry[0] !== expected.property ||
        entry[1] !== expected.type ||
        typeof entry[2] !== 'string'
      ) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `tenant "${descriptor.name}" primary key does not match ` +
            `(${descriptor.primaryKey.map((component) => `${component.property}:${component.type}`).join(', ')})`,
        );
      }
      try {
        const decoded = decodeCanonicalStorageValue(expected.type, entry[2]);
        // Round-trip through the canonical storage formatter: aliases such as
        // Int32 "" / "1e0" and noncanonical base64 for Bytes must not reach
        // SQL or produce a different wrap AAD than the stored tuple.
        if (canonicalStoredValue(expected.type, decoded) !== entry[2]) {
          return fail(
            'ENCRYPTION_TENANT_REQUIRED',
            `tenant "${descriptor.name}" primary key component "${expected.property}" ` +
              `is not in canonical ${expected.type} storage form`,
          );
        }
        values.push(decoded);
      } catch {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `tenant "${descriptor.name}" primary key component "${expected.property}" ` +
            `is not a valid ${expected.type} storage value`,
        );
      }
    }
    // Rebuild the complete canonical tuple from validated typed values and
    // require exact equality: extra outer/tuple items or noncanonical
    // serialization (e.g. pretty-printed whitespace) would otherwise select
    // the same SQL row while producing a different wrap AAD.
    const canonical = JSON.stringify([
      'pk:v1',
      descriptor.primaryKey.map((component, index) => [
        component.property,
        component.type,
        canonicalStoredValue(component.type, values[index]),
      ]),
    ]);
    if (canonical !== identity.primaryKeyValue) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `tenant "${descriptor.name}" primary key is not the canonical pk:v1 tuple`,
      );
    }
    return values;
  }

  private tenantWhereSql(descriptor: YdbTenantDescriptor): string {
    return descriptor.primaryKey
      .map(
        (component, index) =>
          `${quoteIdentifier(component.property)} = $p${index}`,
      )
      .join(' AND ');
  }

  private mapState(row: Record<string, unknown>): TekStateRow {
    return {
      tekId: String(row.tek_id),
      currentVersion: toVersionString(row.current_version),
      latestVersion: toVersionString(row.latest_version),
      createdAt: toDate(row.created_at),
      ...(row.updated_at !== null && row.updated_at !== undefined
        ? { updatedAt: toDate(row.updated_at) }
        : {}),
    };
  }

  private mapVersion(row: Record<string, unknown>): TekVersionRow {
    return {
      tekId: String(row.tek_id),
      version: toVersionString(row[TEK_VERSION_COLUMN] ?? row.key_version),
      status: row.status === 'disabled' ? 'disabled' : 'enabled',
      wrappedKey: toBytes(row.wrapped_key),
      mekProviderId: String(row.mek_provider_id),
      mekId: String(row.mek_id),
      mekVersion: String(row.mek_version),
      dataProviderId: String(row.data_provider_id),
      keyFormatId: String(row.key_format_id),
      ...(optionalString(row.wrap_algorithm_id) !== undefined
        ? { wrapAlgorithmId: optionalString(row.wrap_algorithm_id) }
        : {}),
      createdAt: toDate(row.created_at),
      ...(optionalDate(row.disabled_at) !== undefined
        ? { disabledAt: optionalDate(row.disabled_at) }
        : {}),
    };
  }

  /** Reads the state row of a tenant keyspace, if it exists. */
  async getStateRow(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    options: { executor?: YdbExecutor } = {},
  ): Promise<TekStateRow | null> {
    const values = this.readTenantValues(descriptor, identity);
    const where = this.tenantWhereSql(descriptor);
    const sql =
      `SELECT tek_id, current_version, latest_version, created_at, updated_at ` +
      `FROM ${quoteIdentifier(descriptor.keysTable)} ` +
      `WHERE ${where} AND ${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version`;
    const executor = options.executor ?? this.executor;
    const query = executor([sql] as unknown as TemplateStringsArray);
    descriptor.primaryKey.forEach((component, index) => {
      query.parameter(
        `p${index}`,
        mapToYdb(component.type, values[index], component.property),
      );
    });
    query.parameter('key_version', mapToYdb('Int64', TEK_STATE_VERSION));
    const result = (await query) as unknown as Record<string, unknown>[][];
    const rows = result[0] ?? [];
    return rows.length ? this.mapState(rows[0]) : null;
  }

  /**
   * Read-only listing of TEK families of one keyspace (status reports).
   *
   * Selects metadata columns only — never `wrapped_key` — so the result cannot
   * leak key bytes. The scan is keyset-paginated; `limit` bounds the number of
   * families (not rows) and `truncated` reports that more families exist, so a
   * caller never mistakes a capped scan for the complete inventory.
   */
  async listTekFamilies(
    descriptor: YdbTenantDescriptor,
    options?: { limit?: number },
  ): Promise<{ families: TekFamilyListing[]; truncated: boolean }> {
    const familyLimit = Math.max(
      1,
      resolveRetrieveLimit(options?.limit ?? 1000),
    );
    const columns = [
      ...descriptor.primaryKey.map((component) => component.property),
      TEK_VERSION_COLUMN,
      'tek_id',
      'status',
      'mek_provider_id',
      'mek_id',
      'mek_version',
      'data_provider_id',
      'key_format_id',
      'wrap_algorithm_id',
      'current_version',
      'latest_version',
      'created_at',
      'updated_at',
      'disabled_at',
    ];
    const keysetColumns: YdbKeysetColumn[] = [
      ...descriptor.primaryKey.map((component) => ({
        column: component.property,
        type: component.type,
      })),
      { column: TEK_VERSION_COLUMN, type: 'Int64' },
    ];
    const projection = columns.filter(
      (column) => !keysetColumns.some((item) => item.column === column),
    );

    const families = new Map<
      string,
      { state?: TekStateRow; versions: TekFamilyVersionSummary[] }
    >();
    let truncated = false;
    let cursor: unknown[] | undefined;
    let done = false;

    while (!done && !truncated) {
      const sql = buildKeysetPageSql({
        tableName: descriptor.keysTable,
        columns: keysetColumns,
        projection,
        hasCursor: cursor !== undefined,
        limit: MAX_TEK_SCAN_ROWS,
      });
      const query = this.executor([sql] as unknown as TemplateStringsArray);
      if (cursor !== undefined) {
        bindKeysetCursor(query, keysetColumns, cursor);
      }
      const result = (await query) as unknown as Record<string, unknown>[][];
      const rows = result[0] ?? [];
      if (rows.length === 0) break;

      for (const row of rows) {
        const values = descriptor.primaryKey.map(
          (component) => row[component.property],
        );
        const key = JSON.stringify([
          'pk:v1',
          descriptor.primaryKey.map((component, index) => [
            component.property,
            component.type,
            canonicalStoredValue(component.type, values[index]),
          ]),
        ]);
        let family = families.get(key);
        if (!family) {
          if (families.size >= familyLimit) {
            truncated = true;
            break;
          }
          family = { versions: [] };
          families.set(key, family);
        }
        const version = toVersionString(row[TEK_VERSION_COLUMN]);
        if (version === String(TEK_STATE_VERSION)) {
          family.state = this.mapState(row);
          continue;
        }
        family.versions.push({
          version,
          status: row.status === 'disabled' ? 'disabled' : 'enabled',
          mekProviderId: String(row.mek_provider_id),
          mekId: String(row.mek_id),
          mekVersion: String(row.mek_version),
          dataProviderId: String(row.data_provider_id),
          keyFormatId: String(row.key_format_id),
          ...(optionalString(row.wrap_algorithm_id) !== undefined
            ? { wrapAlgorithmId: optionalString(row.wrap_algorithm_id) }
            : {}),
          createdAt: toDate(row.created_at),
          ...(optionalDate(row.disabled_at) !== undefined
            ? { disabledAt: optionalDate(row.disabled_at) }
            : {}),
        });
      }
      if (rows.length < MAX_TEK_SCAN_ROWS) {
        done = true;
      } else {
        const last = rows[rows.length - 1];
        cursor = keysetColumns.map((column) => last[column.column]);
      }
    }

    const listings: TekFamilyListing[] = [];
    for (const [tenantPrimaryKeyValue, family] of families) {
      if (!family.state) continue;
      family.versions.sort((left, right) => {
        const a = BigInt(left.version);
        const b = BigInt(right.version);
        return a < b ? -1 : a > b ? 1 : 0;
      });
      listings.push({
        tenantPrimaryKeyValue,
        state: family.state,
        versions: family.versions,
      });
    }
    return { families: listings, truncated };
  }

  /** Reads one positive TEK version row without disabling checks. */
  async getTekVersionRow(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    version: string,
    options: { executor?: YdbExecutor } = {},
  ): Promise<TekVersionRow | null> {
    const exactVersion = requirePositiveVersion(version);
    const values = this.readTenantValues(descriptor, identity);
    const where = this.tenantWhereSql(descriptor);
    const sql =
      `SELECT ${quoteIdentifier(TEK_VERSION_COLUMN)}, tek_id, status, wrapped_key, ` +
      `mek_provider_id, mek_id, mek_version, data_provider_id, key_format_id, ` +
      `wrap_algorithm_id, created_at, disabled_at ` +
      `FROM ${quoteIdentifier(descriptor.keysTable)} ` +
      `WHERE ${where} AND ${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version`;
    const executor = options.executor ?? this.executor;
    const query = executor([sql] as unknown as TemplateStringsArray);
    descriptor.primaryKey.forEach((component, index) => {
      query.parameter(
        `p${index}`,
        mapToYdb(component.type, values[index], component.property),
      );
    });
    query.parameter('key_version', mapToYdb('Int64', exactVersion));
    const result = (await query) as unknown as Record<string, unknown>[][];
    const rows = result[0] ?? [];
    return rows.length ? this.mapVersion(rows[0]) : null;
  }

  /**
   * Reads one positive TEK version without key bytes (metadata-only checks:
   * target state validation and verification).
   */
  async getTekVersionMeta(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    version: string,
    options: { executor?: YdbExecutor } = {},
  ): Promise<{
    tekId: string;
    version: string;
    status: 'enabled' | 'disabled';
    dataProviderId: string;
    keyFormatId: string;
  } | null> {
    const exactVersion = requirePositiveVersion(version);
    const values = this.readTenantValues(descriptor, identity);
    const where = this.tenantWhereSql(descriptor);
    const sql =
      `SELECT ${quoteIdentifier(TEK_VERSION_COLUMN)}, tek_id, status, ` +
      `data_provider_id, key_format_id ` +
      `FROM ${quoteIdentifier(descriptor.keysTable)} ` +
      `WHERE ${where} AND ${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version`;
    const executor = options.executor ?? this.executor;
    const query = executor([sql] as unknown as TemplateStringsArray);
    descriptor.primaryKey.forEach((component, index) => {
      query.parameter(
        `p${index}`,
        mapToYdb(component.type, values[index], component.property),
      );
    });
    query.parameter('key_version', mapToYdb('Int64', exactVersion));
    const result = (await query) as unknown as Record<string, unknown>[][];
    const row = (result[0] ?? [])[0];
    if (!row) return null;
    return {
      tekId: String(row.tek_id),
      version: toVersionString(row[TEK_VERSION_COLUMN]),
      status: row.status === 'disabled' ? 'disabled' : 'enabled',
      dataProviderId: String(row.data_provider_id),
      keyFormatId: String(row.key_format_id),
    };
  }

  /** Reads an exact TEK version, failing on missing/disabled keys. */
  async getTekExact(reference: {
    tenantName: string;
    tenantPrimaryKeyValue: string;
    tekId: string;
    tekVersion: string;
  }): Promise<TekVersionRow> {
    const descriptor = this.descriptorFor(reference.tenantName);
    const row = await this.getTekVersionRow(
      descriptor,
      {
        name: reference.tenantName,
        primaryKeyValue: reference.tenantPrimaryKeyValue,
      },
      reference.tekVersion,
    );
    if (!row || row.tekId !== reference.tekId) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK ${reference.tekId}:${reference.tekVersion} of tenant "${reference.tenantName}" was not found`,
        {
          tenant: reference.tenantName,
          tekId: reference.tekId,
          tekVersion: reference.tekVersion,
        },
      );
    }
    if (row.status === 'disabled') {
      return fail(
        'ENCRYPTION_KEY_DISABLED',
        `TEK ${reference.tekId}:${reference.tekVersion} of tenant "${reference.tenantName}" is disabled`,
        {
          tenant: reference.tenantName,
          tekId: reference.tekId,
          tekVersion: reference.tekVersion,
        },
      );
    }
    return row;
  }

  private async wrapTekCandidate(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    tekId: string,
    tekVersion: string,
    signal?: AbortSignal,
  ): Promise<{
    material: Uint8Array;
    wrappedKey: Uint8Array;
    mekProviderId: string;
    mekId: string;
    mekVersion: string;
    keyFormatId: string;
    algorithmId?: string;
  }> {
    const generated = await this.data.generateKey({
      purpose: 'tek',
      ...(signal ? { signal } : {}),
    });
    try {
      const aad = encodeTekWrapBinding({
        keyspaceName: descriptor.name,
        tenantPrimaryKeyValue: identity.primaryKeyValue,
        tekId,
        tekVersion,
        dataProviderId: this.data.providerId,
        keyFormatId: generated.keyFormatId,
      });
      const wrapped = await this.master.wrapKey({
        keyMaterial: generated.keyMaterial,
        purpose: 'tek',
        child: { purpose: 'tek', tekId, tekVersion },
        tenant: {
          name: descriptor.name,
          primaryKeyValue: identity.primaryKeyValue,
        },
        dataProviderId: this.data.providerId,
        keyFormatId: generated.keyFormatId,
        aad,
        ...(signal ? { signal } : {}),
      });
      return {
        material: generated.keyMaterial,
        wrappedKey: wrapped.wrappedKey,
        mekProviderId: wrapped.mek.providerId,
        mekId: wrapped.mek.mekId,
        mekVersion: wrapped.mek.mekVersion,
        keyFormatId: generated.keyFormatId,
        ...(wrapped.algorithmId !== undefined
          ? { algorithmId: wrapped.algorithmId }
          : {}),
      };
    } catch (error) {
      this.zeroizeMaterial(generated.keyMaterial);
      throw error;
    }
  }

  private async wrapTek(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    tekId: string,
    tekVersion: string,
    signal?: AbortSignal,
  ): Promise<{
    wrappedKey: Uint8Array;
    mekProviderId: string;
    mekId: string;
    mekVersion: string;
    keyFormatId: string;
    algorithmId?: string;
  }> {
    const candidate = await this.wrapTekCandidate(
      descriptor,
      identity,
      tekId,
      tekVersion,
      signal,
    );
    try {
      return {
        wrappedKey: candidate.wrappedKey,
        mekProviderId: candidate.mekProviderId,
        mekId: candidate.mekId,
        mekVersion: candidate.mekVersion,
        keyFormatId: candidate.keyFormatId,
        ...(candidate.algorithmId !== undefined
          ? { algorithmId: candidate.algorithmId }
          : {}),
      };
    } finally {
      // Candidate TEK plaintext is only needed for the wrap call; zeroize it
      // on every path (generation/wrap/transaction/winner-lost failures too).
      this.zeroizeMaterial(candidate.material);
    }
  }

  private buildKeyFamilyRows(
    descriptor: YdbTenantDescriptor,
    tenantValues: readonly unknown[],
    tekId: string,
    candidate: {
      wrappedKey: Uint8Array;
      mekProviderId: string;
      mekId: string;
      mekVersion: string;
      keyFormatId: string;
      algorithmId?: string;
    },
    createdAt: Date,
  ): {
    stateRow: Record<string, unknown>;
    versionRow: Record<string, unknown>;
    row: TekVersionRow;
  } {
    const stateRow: Record<string, unknown> = {};
    const versionRow: Record<string, unknown> = {};
    descriptor.primaryKey.forEach((component, index) => {
      stateRow[component.property] = tenantValues[index];
      versionRow[component.property] = tenantValues[index];
    });
    Object.assign(stateRow, {
      [TEK_VERSION_COLUMN]: TEK_STATE_VERSION,
      tek_id: tekId,
      current_version: '1',
      latest_version: '1',
      created_at: createdAt,
      updated_at: createdAt,
    });
    Object.assign(versionRow, {
      [TEK_VERSION_COLUMN]: '1',
      tek_id: tekId,
      status: 'enabled',
      wrapped_key: candidate.wrappedKey,
      mek_provider_id: candidate.mekProviderId,
      mek_id: candidate.mekId,
      mek_version: candidate.mekVersion,
      data_provider_id: this.data.providerId,
      key_format_id: candidate.keyFormatId,
      wrap_algorithm_id: candidate.algorithmId ?? null,
      created_at: createdAt,
    });
    return {
      stateRow,
      versionRow,
      row: {
        tekId,
        version: '1',
        status: 'enabled',
        wrappedKey: candidate.wrappedKey,
        mekProviderId: candidate.mekProviderId,
        mekId: candidate.mekId,
        mekVersion: candidate.mekVersion,
        dataProviderId: this.data.providerId,
        keyFormatId: candidate.keyFormatId,
        ...(candidate.algorithmId !== undefined
          ? { wrapAlgorithmId: candidate.algorithmId }
          : {}),
        createdAt,
      },
    };
  }

  /**
   * Generates a candidate state + version-1 TEK rows WITHOUT writing them.
   * Remote generate/wrap calls happen here, before any write transaction
   * (contract F.1 / spec §11.2). The caller inserts `rows` with
   * `insertPreparedKeyFamily` in the transaction that also writes the data row.
   */
  async prepareTenantKeyFamily(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    signal?: AbortSignal,
  ): Promise<PreparedTenantKeyFamily> {
    const tenantValues = this.readTenantValues(descriptor, identity);
    const tekId = this.generateId();
    const candidate = await this.wrapTekCandidate(
      descriptor,
      identity,
      tekId,
      '1',
      signal,
    );
    const createdAt = this.now();
    const built = this.buildKeyFamilyRows(
      descriptor,
      tenantValues,
      tekId,
      candidate,
      createdAt,
    );
    return {
      descriptor,
      tenantIdentity: identity,
      tekId,
      material: candidate.material,
      row: built.row,
      rows: [built.stateRow, built.versionRow],
    };
  }

  /**
   * Inserts prepared key rows on the caller-supplied executor/transaction.
   * No transaction is opened here: the data row and the initial key family
   * commit atomically (spec §11.2).
   */
  async insertPreparedKeyFamily(
    prepared: PreparedTenantKeyFamily,
    executor: YdbExecutor,
  ): Promise<void> {
    const insert = this.insertRows(prepared.descriptor, [...prepared.rows]);
    const query = executor([insert.sql] as unknown as TemplateStringsArray);
    this.bindInsert(query, insert.params);
    await query;
  }

  private insertRows(
    descriptor: YdbTenantDescriptor,
    rows: readonly Record<string, unknown>[],
  ): {
    sql: string;
    params: Array<{ name: string; type: string; value: unknown }>;
  } {
    const columnNames = [
      ...descriptor.primaryKey.map((component) => component.property),
      TEK_VERSION_COLUMN,
      'tek_id',
      'status',
      'wrapped_key',
      'mek_provider_id',
      'mek_id',
      'mek_version',
      'data_provider_id',
      'key_format_id',
      'wrap_algorithm_id',
      'current_version',
      'latest_version',
      'created_at',
      'updated_at',
      'disabled_at',
    ];
    const columnTypes: Record<string, string> = {
      [TEK_VERSION_COLUMN]: 'Int64',
      tek_id: 'Utf8',
      status: 'Utf8',
      wrapped_key: 'Bytes',
      mek_provider_id: 'Utf8',
      mek_id: 'Utf8',
      mek_version: 'Utf8',
      data_provider_id: 'Utf8',
      key_format_id: 'Utf8',
      wrap_algorithm_id: 'Utf8',
      current_version: 'Int64',
      latest_version: 'Int64',
      created_at: 'Timestamp',
      updated_at: 'Timestamp',
      disabled_at: 'Timestamp',
    };
    const params: Array<{ name: string; type: string; value: unknown }> = [];
    const valueRows = rows.map((row, rowIndex) => {
      const placeholders = columnNames.map((column) => {
        const name = `r${rowIndex}_${column}`;
        const type =
          columnTypes[column] ??
          descriptor.primaryKey.find(
            (component) => component.property === column,
          )?.type;
        params.push({
          name,
          type: type,
          value: row[column] === undefined ? null : row[column],
        });
        return `$${name}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    return {
      sql:
        `INSERT INTO ${quoteIdentifier(descriptor.keysTable)} ` +
        `(${columnNames.map(quoteIdentifier).join(', ')}) VALUES ` +
        valueRows.join(', '),
      params,
    };
  }

  private bindInsert(
    query: any,
    params: readonly { name: string; type: string; value: unknown }[],
  ): void {
    for (const param of params) {
      query.parameter(
        param.name,
        mapToYdb(param.type as never, param.value, param.name),
      );
    }
  }

  /**
   * Ensures the tenant key family exists (state + version 1 atomic).
   * Concurrent creators lose on the primary key and read the persisted winner.
   */
  async ensureTenantKeyFamily(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    options?: { signal?: AbortSignal },
  ): Promise<TekStateRow> {
    const existing = await this.getStateRow(descriptor, identity);
    if (existing) return existing;

    const tekId = this.generateId();
    const candidate = await this.wrapTek(
      descriptor,
      identity,
      tekId,
      '1',
      options?.signal,
    );
    const createdAt = this.now();
    const tenantValues = this.readTenantValues(descriptor, identity);

    const stateRow: Record<string, unknown> = {};
    const versionRow: Record<string, unknown> = {};
    descriptor.primaryKey.forEach((component, index) => {
      stateRow[component.property] = tenantValues[index];
      versionRow[component.property] = tenantValues[index];
    });
    Object.assign(stateRow, {
      [TEK_VERSION_COLUMN]: TEK_STATE_VERSION,
      tek_id: tekId,
      current_version: '1',
      latest_version: '1',
      created_at: createdAt,
      updated_at: createdAt,
    });
    Object.assign(versionRow, {
      [TEK_VERSION_COLUMN]: '1',
      tek_id: tekId,
      status: 'enabled',
      wrapped_key: candidate.wrappedKey,
      mek_provider_id: candidate.mekProviderId,
      mek_id: candidate.mekId,
      mek_version: candidate.mekVersion,
      data_provider_id: this.data.providerId,
      key_format_id: candidate.keyFormatId,
      wrap_algorithm_id: candidate.algorithmId ?? null,
      created_at: createdAt,
    });

    try {
      const insert = this.insertRows(descriptor, [stateRow, versionRow]);
      await this.executor
        .transaction({ isolation: 'serializableReadWrite' })
        .execute(async (trx) => {
          const query = trx([insert.sql] as unknown as TemplateStringsArray);
          this.bindInsert(query, insert.params);
          await query;
        });
    } catch (error) {
      const winner = await this.getStateRow(descriptor, identity);
      if (winner) {
        return winner;
      }
      throw error;
    }
    return {
      tekId,
      currentVersion: '1',
      latestVersion: '1',
      createdAt,
      updatedAt: createdAt,
    };
  }

  /** Creates a new TEK version and switches `current_version` with CAS. */
  async rotateTekFamily(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    signal?: AbortSignal,
  ): Promise<TekStateRow> {
    const state = await this.getStateRow(descriptor, identity);
    if (!state) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK family of tenant "${descriptor.name}" has no state row`,
        { tenant: descriptor.name },
      );
    }
    // Version-space overflow is rejected before any provider call or
    // transaction is opened.
    this.nextTekVersion(state, descriptor);
    try {
      return await this.executor
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          this.applyTekRotation(trx, descriptor, identity, state, signal),
        );
    } catch (error) {
      if (error instanceof YdbEncryptionError) throw error;
      if (isTekClaimConflict(error)) {
        fail(
          'ENCRYPTION_ROTATION_CONFLICT',
          `rotation claim for "${descriptor.name}" collided with a concurrent rotator`,
          { tenant: descriptor.name },
        );
      }
      throw error;
    }
  }

  /**
   * Creates the next enabled TEK version and switches `current_version` using
   * a caller-supplied executor (the job-registration transaction, so the new
   * version and the job row commit atomically — contract I.5).
   */
  async rotateTekFamilyIn(
    executor: YdbExecutor,
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    options?: { signal?: AbortSignal },
  ): Promise<TekStateRow> {
    const state = await this.getStateRow(descriptor, identity, { executor });
    if (!state) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK family of tenant "${descriptor.name}" has no state row`,
        { tenant: descriptor.name },
      );
    }
    this.nextTekVersion(state, descriptor);
    return this.applyTekRotation(
      executor,
      descriptor,
      identity,
      state,
      options?.signal,
    );
  }

  /** Exact next version, failing before providers on Int64 exhaustion. */
  private nextTekVersion(
    state: TekStateRow,
    descriptor: YdbTenantDescriptor,
  ): string {
    const nextVersion = BigInt(state.latestVersion) + 1n;
    if (nextVersion > 9223372036854775807n) {
      fail(
        'ENCRYPTION_ROTATION_CONFLICT',
        `TEK version space of tenant "${descriptor.name}" is exhausted at Int64.MAX_VALUE`,
        { tenant: descriptor.name },
      );
    }
    return nextVersion.toString();
  }

  /**
   * Candidate wrap + version insert + current/latest CAS on one executor. The
   * state snapshot was read by the caller; a concurrent rotation invalidates
   * the CAS instead of being overwritten.
   */
  private async applyTekRotation(
    executor: YdbExecutor,
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    state: TekStateRow,
    signal?: AbortSignal,
  ): Promise<TekStateRow> {
    const newVersion = this.nextTekVersion(state, descriptor);
    const candidate = await this.wrapTek(
      descriptor,
      identity,
      state.tekId,
      newVersion,
      signal,
    );
    const createdAt = this.now();
    const tenantValues = this.readTenantValues(descriptor, identity);
    const versionRow: Record<string, unknown> = {};
    descriptor.primaryKey.forEach((component, index) => {
      versionRow[component.property] = tenantValues[index];
    });
    Object.assign(versionRow, {
      [TEK_VERSION_COLUMN]: newVersion,
      tek_id: state.tekId,
      status: 'enabled',
      wrapped_key: candidate.wrappedKey,
      mek_provider_id: candidate.mekProviderId,
      mek_id: candidate.mekId,
      mek_version: candidate.mekVersion,
      data_provider_id: this.data.providerId,
      key_format_id: candidate.keyFormatId,
      wrap_algorithm_id: candidate.algorithmId ?? null,
      created_at: createdAt,
    });

    const insert = this.insertRows(descriptor, [versionRow]);
    const insertQuery = executor([
      insert.sql,
    ] as unknown as TemplateStringsArray);
    this.bindInsert(insertQuery, insert.params);
    await insertQuery;

    const whereParts = descriptor.primaryKey.map(
      (component, index) =>
        `${quoteIdentifier(component.property)} = $p${index}`,
    );
    const updateSql =
      `UPDATE ${quoteIdentifier(descriptor.keysTable)} ` +
      `SET current_version = $new_version, latest_version = $new_version, ` +
      `updated_at = $now ` +
      `WHERE ${whereParts.join(' AND ')} AND ` +
      `${quoteIdentifier(TEK_VERSION_COLUMN)} = $state_version AND ` +
      `current_version = $expected RETURNING current_version`;
    const update = executor([updateSql] as unknown as TemplateStringsArray);
    descriptor.primaryKey.forEach((component, index) => {
      update.parameter(
        `p${index}`,
        mapToYdb(component.type, tenantValues[index], component.property),
      );
    });
    update.parameter('new_version', mapToYdb('Int64', newVersion));
    update.parameter('now', mapToYdb('Timestamp', createdAt));
    update.parameter('state_version', mapToYdb('Int64', TEK_STATE_VERSION));
    update.parameter('expected', mapToYdb('Int64', state.currentVersion));
    const result = (await update) as unknown as Record<string, unknown>[][];
    if ((result[0] ?? []).length === 0) {
      fail(
        'ENCRYPTION_ROTATION_CONFLICT',
        `rotation state changed concurrently for "${descriptor.name}"`,
        { tenant: descriptor.name },
      );
    }
    return {
      tekId: state.tekId,
      currentVersion: newVersion,
      latestVersion: newVersion,
      createdAt: state.createdAt,
      updatedAt: createdAt,
    };
  }

  private async writeAudit(
    executor: YdbExecutor,
    operation: string,
    input: {
      keyspace?: string;
      tenantPk?: string;
      tekId?: string;
      tekVersion?: string;
      actor: string;
      details?: string;
    },
  ): Promise<string> {
    const auditId = this.generateId();
    const at = this.now();
    const sql =
      `INSERT INTO ${quoteIdentifier(this.auditTableName)} ` +
      `(audit_id, operation, keyspace, tenant_pk, tek_id, tek_version, actor, at, details) ` +
      `VALUES ($audit_id, $operation, $keyspace, $tenant_pk, $tek_id, $tek_version, $actor, $at, $details)`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    query.parameter('audit_id', mapToYdb('Utf8', auditId));
    query.parameter('operation', mapToYdb('Utf8', operation));
    query.parameter('keyspace', mapToYdb('Utf8', input.keyspace ?? null));
    query.parameter('tenant_pk', mapToYdb('Utf8', input.tenantPk ?? null));
    query.parameter('tek_id', mapToYdb('Utf8', input.tekId ?? null));
    query.parameter('tek_version', mapToYdb('Int64', input.tekVersion ?? null));
    query.parameter('actor', mapToYdb('Utf8', input.actor));
    query.parameter('at', mapToYdb('Timestamp', at));
    query.parameter('details', mapToYdb('Utf8', input.details ?? null));
    await query;
    return auditId;
  }

  private async setStatus(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    tekId: string,
    tekVersion: string,
    status: 'enabled' | 'disabled',
    actor: string,
    expectedStatus?: 'enabled' | 'disabled',
  ): Promise<void> {
    const exactVersion = requirePositiveVersion(tekVersion);
    const values = this.readTenantValues(descriptor, identity);
    const whereParts = descriptor.primaryKey.map(
      (component, index) =>
        `${quoteIdentifier(component.property)} = $p${index}`,
    );
    const now = this.now();
    let changed = false;
    await this.executor
      .transaction({ isolation: 'serializableReadWrite' })
      .execute(async (trx) => {
        const bindIdentity = (query: YdbQuery) => {
          descriptor.primaryKey.forEach((component, index) => {
            query.parameter(
              `p${index}`,
              mapToYdb(component.type, values[index], component.property),
            );
          });
        };
        const expectedPredicate =
          expectedStatus !== undefined ? ' AND status = $expected_status' : '';
        const sql =
          `UPDATE ${quoteIdentifier(descriptor.keysTable)} ` +
          `SET status = $status, disabled_at = $disabled_at WHERE ` +
          `${whereParts.join(' AND ')} AND ` +
          `${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version AND ` +
          `tek_id = $tek_id${expectedPredicate} RETURNING tek_id`;
        const query = trx([sql] as unknown as TemplateStringsArray);
        bindIdentity(query);
        query.parameter('status', mapToYdb('Utf8', status));
        query.parameter(
          'disabled_at',
          mapToYdb('Timestamp', status === 'disabled' ? now : null),
        );
        query.parameter('key_version', mapToYdb('Int64', exactVersion));
        query.parameter('tek_id', mapToYdb('Utf8', tekId));
        if (expectedStatus !== undefined) {
          query.parameter('expected_status', mapToYdb('Utf8', expectedStatus));
        }
        const result = (await query) as unknown as Record<string, unknown>[][];
        if ((result[0] ?? []).length === 0) {
          // No row matched the optional expected-status CAS: either the version
          // is gone, another actor already reached the target state, or it
          // changed to an unseen state. Classify inside the same transaction.
          const currentSql =
            `SELECT status FROM ${quoteIdentifier(descriptor.keysTable)} WHERE ` +
            `${whereParts.join(' AND ')} AND ` +
            `${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version AND ` +
            `tek_id = $tek_id`;
          const currentQuery = trx([
            currentSql,
          ] as unknown as TemplateStringsArray);
          bindIdentity(currentQuery);
          currentQuery.parameter(
            'key_version',
            mapToYdb('Int64', exactVersion),
          );
          currentQuery.parameter('tek_id', mapToYdb('Utf8', tekId));
          const current = (await currentQuery) as unknown as Record<
            string,
            unknown
          >[][];
          const row = (current[0] ?? [])[0];
          if (!row) {
            fail(
              'ENCRYPTION_KEY_NOT_FOUND',
              `TEK ${tekId}:${tekVersion} of tenant "${descriptor.name}" was not found`,
              { tenant: descriptor.name, tekId, tekVersion },
            );
          }
          if (row.status === status) {
            // Already in the requested state: an idempotent no-op, never an
            // overwrite of state another actor changed.
            return;
          }
          fail(
            'ENCRYPTION_ROTATION_CONFLICT',
            `status of TEK ${tekId}:${tekVersion} of tenant "${descriptor.name}" ` +
              'changed concurrently',
            { tenant: descriptor.name, tekId, tekVersion },
          );
        }
        await this.writeAudit(
          trx,
          status === 'disabled' ? 'tek.disable' : 'tek.enable',
          {
            keyspace: descriptor.name,
            tenantPk: identity.primaryKeyValue,
            tekId,
            tekVersion,
            actor,
            details: JSON.stringify({ status }),
          },
        );
        changed = true;
      });
    if (!changed) return;
    this.keyCache?.purge({
      tenantName: descriptor.name,
      tenantPkValue: identity.primaryKeyValue,
      tekId,
      tekVersion,
    });
  }

  /** Disables one TEK version; never promotes an older version. */
  async disableTek(input: {
    descriptor: YdbTenantDescriptor;
    tenantIdentity: YdbTenantIdentity;
    tekId: string;
    tekVersion: string;
    /** Expected current state; a mismatch fails ENCRYPTION_ROTATION_CONFLICT. */
    expectedStatus?: 'enabled' | 'disabled';
    actor?: string;
  }): Promise<void> {
    await this.setStatus(
      input.descriptor,
      input.tenantIdentity,
      input.tekId,
      input.tekVersion,
      'disabled',
      input.actor ?? 'sdk:disableTek',
      input.expectedStatus,
    );
  }

  /** Enables an old TEK version; never makes it current. */
  async enableTek(input: {
    descriptor: YdbTenantDescriptor;
    tenantIdentity: YdbTenantIdentity;
    tekId: string;
    tekVersion: string;
    /** Expected current state; a mismatch fails ENCRYPTION_ROTATION_CONFLICT. */
    expectedStatus?: 'enabled' | 'disabled';
    actor?: string;
  }): Promise<void> {
    await this.setStatus(
      input.descriptor,
      input.tenantIdentity,
      input.tekId,
      input.tekVersion,
      'enabled',
      input.actor ?? 'sdk:enableTek',
      input.expectedStatus,
    );
  }

  /**
   * Guarded destruction: disabled + non-current only, never resets
   * `latest_version`, writes an audit row. The mandatory reference/unfinished-
   * job proof runs inside the deleting serializable transaction via
   * `assertNoReferences(trx)`, so a stale proof can never authorize the delete.
   */
  async destroyTek(input: {
    descriptor: YdbTenantDescriptor;
    tenantIdentity: YdbTenantIdentity;
    tekId: string;
    tekVersion: string;
    force?: boolean;
    assertNoReferences?: (trx: YdbExecutor) => Promise<number>;
    actor?: string;
  }): Promise<{
    destroyed: true;
    referencesScanned: number;
    latestVersionPreserved: string;
    auditId: string;
  }> {
    const version = requirePositiveVersion(input.tekVersion);
    const state = await this.getStateRow(
      input.descriptor,
      input.tenantIdentity,
    );
    if (!state) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK family of tenant "${input.descriptor.name}" has no state row`,
        { tenant: input.descriptor.name },
      );
    }
    if (state.currentVersion === version) {
      return fail(
        'ENCRYPTION_KEY_REFERENCED',
        `TEK ${input.tekId}:${version} is the current version of tenant "${input.descriptor.name}"`,
        { tenant: input.descriptor.name, tekVersion: version },
      );
    }
    const row = await this.getTekVersionRow(
      input.descriptor,
      input.tenantIdentity,
      version,
    );
    if (!row || row.tekId !== input.tekId) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `TEK ${input.tekId}:${version} of tenant "${input.descriptor.name}" was not found`,
        { tenant: input.descriptor.name, tekVersion: version },
      );
    }
    if (row.status !== 'disabled') {
      return fail(
        'ENCRYPTION_KEY_REFERENCED',
        `TEK ${input.tekId}:${version} must be disabled before destruction`,
        { tenant: input.descriptor.name, tekVersion: version },
      );
    }
    if (input.force !== true) {
      return fail(
        'ENCRYPTION_KEY_REFERENCED',
        `destruction of TEK ${input.tekId}:${version} requires force: true`,
        { tenant: input.descriptor.name, tekVersion: version },
      );
    }
    if (!input.assertNoReferences) {
      return fail(
        'ENCRYPTION_KEY_REFERENCED',
        `destruction of TEK ${input.tekId}:${version} requires a reference/unfinished-job scan`,
        { tenant: input.descriptor.name, tekVersion: version },
      );
    }

    const values = this.readTenantValues(
      input.descriptor,
      input.tenantIdentity,
    );
    const whereParts = input.descriptor.primaryKey.map(
      (component, index) =>
        `${quoteIdentifier(component.property)} = $p${index}`,
    );
    let auditId = '';
    let referencesScanned = 0;
    const scanReferences = input.assertNoReferences;
    await this.executor
      .transaction({ isolation: 'serializableReadWrite' })
      .execute(async (trx) => {
        // Re-read the state row inside the deleting transaction: a version
        // enabled or made current after preflight must abort the operation.
        const stateSql =
          `SELECT current_version, latest_version FROM ` +
          `${quoteIdentifier(input.descriptor.keysTable)} WHERE ` +
          `${whereParts.join(' AND ')} AND ` +
          `${quoteIdentifier(TEK_VERSION_COLUMN)} = $state_version`;
        const stateQuery = trx([stateSql] as unknown as TemplateStringsArray);
        input.descriptor.primaryKey.forEach((component, index) => {
          stateQuery.parameter(
            `p${index}`,
            mapToYdb(component.type, values[index], component.property),
          );
        });
        stateQuery.parameter(
          'state_version',
          mapToYdb('Int64', TEK_STATE_VERSION),
        );
        const stateResult = (await stateQuery) as unknown as Record<
          string,
          unknown
        >[][];
        const txState = (stateResult[0] ?? [])[0];
        if (!txState || toVersionString(txState.current_version) === version) {
          fail(
            'ENCRYPTION_KEY_REFERENCED',
            `TEK ${input.tekId}:${version} became current before destruction`,
            { tenant: input.descriptor.name, tekVersion: version },
          );
        }

        // The reference/job proof is collected as READS of the deleting
        // serializable transaction: a reference or dependent job committed
        // after a preflight scan would invalidate this transaction, so the
        // delete can never commit on a stale proof.
        referencesScanned = await scanReferences(trx);

        const sql =
          `DELETE FROM ${quoteIdentifier(input.descriptor.keysTable)} WHERE ` +
          `${whereParts.join(' AND ')} AND ` +
          `${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version AND ` +
          `tek_id = $tek_id AND status = $status RETURNING tek_id`;
        const query = trx([sql] as unknown as TemplateStringsArray);
        input.descriptor.primaryKey.forEach((component, index) => {
          query.parameter(
            `p${index}`,
            mapToYdb(component.type, values[index], component.property),
          );
        });
        query.parameter('key_version', mapToYdb('Int64', version));
        query.parameter('tek_id', mapToYdb('Utf8', input.tekId));
        query.parameter('status', mapToYdb('Utf8', 'disabled'));
        const deleted = (await query) as unknown as Record<string, unknown>[][];
        if ((deleted[0] ?? []).length === 0) {
          fail(
            'ENCRYPTION_KEY_REFERENCED',
            `TEK ${input.tekId}:${version} is no longer a disabled version; destruction aborted`,
            { tenant: input.descriptor.name, tekVersion: version },
          );
        }
        auditId = await this.writeAudit(trx, 'tek.destroy', {
          keyspace: input.descriptor.name,
          tenantPk: input.tenantIdentity.primaryKeyValue,
          tekId: input.tekId,
          tekVersion: version,
          actor: input.actor ?? 'sdk:destroyTek',
          details: JSON.stringify({
            referencesScanned,
            latestVersionPreserved: state.latestVersion,
          }),
        });
      });
    this.keyCache?.purge({
      tenantName: input.descriptor.name,
      tenantPkValue: input.tenantIdentity.primaryKeyValue,
      tekId: input.tekId,
      tekVersion: String(version),
    });
    return {
      destroyed: true,
      referencesScanned,
      latestVersionPreserved: state.latestVersion,
      auditId,
    };
  }
}
