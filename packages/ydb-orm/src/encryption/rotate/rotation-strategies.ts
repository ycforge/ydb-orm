import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbExecutor, YdbQuery } from '../../core/interfaces.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import {
  getReferencedTenantDescriptors,
  type YdbTenantDescriptor,
} from '../metadata/tenant-metadata.js';
import { YdbEncryptionError } from '../errors.js';
import type { YdbEncryptionMode } from '../config/ydb-encryption-options.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../envelope/columns.js';
import {
  decodeBase64,
  decodeEnvelope,
  encodeBase64,
  encodeEnvelope,
} from '../envelope/codec.js';
import { rawTenantIdentity } from '../envelope/identity.js';
import {
  encodeEekWrapBinding,
  encodeTekWrapBinding,
} from '../envelope/binding.js';
import type {
  YdbEnvelopeEek,
  YdbEnvelopeFieldKeyEek,
  YdbEnvelopeV1,
} from '../envelope/types.js';
import type {
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from '../envelope/references.js';
import type { YdbMasterKeyProvider } from '../providers/master-key-provider.interface.js';
import {
  bindKeysetCursor,
  buildKeysetOrderBySql,
  buildKeysetWhereSql,
  encodeKeysetCheckpoint,
  parseKeysetCheckpoint,
  type YdbKeysetColumn,
} from '../jobs/keyset.js';
import type {
  YdbJobBatchRunInput,
  YdbJobRunHandler,
  YdbJobVerificationInput,
  YdbJobVerificationResult,
} from '../jobs/job-runner.js';
import type {
  YdbEncryptionJobRow,
  YdbJobBatchOutcome,
} from '../jobs/job-store.js';
import {
  checkEnvelopeRow,
  type YdbEnvelopeExpectation,
  type YdbEnvelopeVerificationIssue,
} from '../jobs/verification.js';
import { createEncryptionKeyService } from '../keys/key-service-factory.js';
import { TEK_VERSION_COLUMN } from '../keys/tek-schema.js';
import { YdbTenantMoveRows } from '../move/tenant-move.js';
import { getOrCreateRepository } from '../../repository/repository-resolver.js';
import {
  createEnvelopeReaderFor,
  createEnvelopeWriterFor,
  describeEnvelopeEntityTables,
  type YdbEnvelopeEntityTable,
} from '../runtime/entity-envelope-access.js';
import {
  buildRetiredEekRecord,
  openOwnedRetiredEekSink,
  rewrapRetiredEekForArchival,
} from '../escrow/jsonl-sink.js';
import type {
  YdbRetiredEekRecord,
  YdbRetiredEekSink,
} from '../escrow/retired-eek.js';
import type {
  YdbEncryptionRotationStrategies,
  YdbEncryptionStrategy,
  YdbEncryptionStrategyContext,
  YdbEncryptionStrategyExecutionRequest,
  YdbEncryptionStrategyJobPreparation,
  YdbEncryptionStrategyPlan,
  YdbEncryptionStrategyRequest,
} from '../runtime/ydb-encryption-manager.js';
import type {
  YdbEncryptionJobKind,
  YdbEscrowOptions,
  YdbMoveTenantInput,
  YdbRewrapMekInput,
  YdbRotateEekInput,
  YdbRotateTekInput,
  YdbTekRotationStrategy,
  YdbTenantIdentity,
  YdbTenantIdentityInput,
  YdbTenantKeyspaceRef,
} from '../jobs/job-types.js';
import type { StoredEnvelopeState } from '../read/envelope-state.js';

/**
 * Built-in rotation strategies of the encryption job engine (spec §16,
 * contract I.6). They orchestrate the existing envelope, key-store and
 * tenant-move primitives: nothing schedules work, and every batch runs inside
 * the runner's fenced `serializableReadWrite` transaction.
 *
 * Safety invariants:
 * - old TEK/EEK/MEK generations are never disabled or destroyed;
 * - row rewrites are CAS-guarded on the exact old envelope bytes;
 * - legacy rows are outside the envelope proof (reported, never silently
 *   counted as rotated);
 * - escrow records are written and flushed before the batch commit.
 */

type RotationTable = YdbEnvelopeEntityTable;
type RotationContext = YdbEncryptionStrategyContext;

/** Jobs per batch page loop: bounds work done between two commits. */
const MAX_PAGES_PER_BATCH = 10;
/** Verification page size and page budget of one `verify()` call. */
const VERIFY_PAGE_SIZE = 1000;
const VERIFY_PAGE_BUDGET = 10;
const MAX_VERIFICATION_ISSUES = 1000;
/** Virtual cursor columns used when one job spans more than one relation. */
const RESOURCE_COLUMN: YdbKeysetColumn = {
  column: 'rotation_resource',
  type: 'Utf8',
};
const RESOURCE_KEY_COLUMN: YdbKeysetColumn = {
  column: 'rotation_key',
  type: 'Utf8',
};
const MOVE_PAIR_COLUMN: YdbKeysetColumn = {
  column: 'rotation_pair',
  type: 'Int64',
};
const MOVE_KEY_COLUMN: YdbKeysetColumn = {
  column: 'rotation_key',
  type: 'Utf8',
};

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function stateInvalid(detail: string): never {
  return fail('ENCRYPTION_JOB_STATE_INVALID', detail);
}

function toBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  return null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function zeroize(material: Uint8Array | undefined): void {
  if (material === undefined) return;
  try {
    material.fill(0);
  } catch {
    // Best effort.
  }
}

function parseObject(
  value: string | undefined,
  what: string,
): Record<string, unknown> {
  if (value === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return stateInvalid(`${what} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return stateInvalid(`${what} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function readJobTarget(job: YdbEncryptionJobRow): Record<string, unknown> {
  return parseObject(job.targetRef, `job "${job.jobId}" target_ref`);
}

function readJobManifest(job: YdbEncryptionJobRow): Record<string, unknown> {
  return parseObject(job.manifest, `job "${job.jobId}" manifest`);
}

function targetString(
  target: Record<string, unknown>,
  field: string,
  job: YdbEncryptionJobRow,
): string {
  const value = target[field];
  if (typeof value !== 'string' || value.length === 0) {
    return stateInvalid(
      `job "${job.jobId}" target "${field}" must be a non-empty string`,
    );
  }
  return value;
}

function isPositiveInt64String(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

function assertPositiveInt64(value: string, what: string): void {
  if (!isPositiveInt64String(value)) {
    return stateInvalid(`${what} must be a positive Int64 decimal string`);
  }
}

function versionBelow(candidate: string, target: string): boolean {
  assertPositiveInt64(candidate, 'envelope TEK version reference');
  return BigInt(candidate) < BigInt(target);
}

// ─────────────────────────────────────────────────────────────────────────────
// Entity table resolution
// ─────────────────────────────────────────────────────────────────────────────

function describeTables(context: RotationContext): RotationTable[] {
  return describeEnvelopeEntityTables(context.runtime, context.entities);
}

class RotationEnvironment {
  constructor(readonly context: RotationContext) {}

  get tables(): RotationTable[] {
    return describeTables(this.context);
  }

  tableFor(entity: typeof YdbBaseEntity | string): RotationTable {
    const found = this.tables.find((table) =>
      typeof entity === 'string'
        ? table.entity.name === entity || table.meta.tableName === entity
        : table.entity === entity,
    );
    if (!found) {
      fail(
        'ENCRYPTION_MODE_INVALID',
        `entity "${typeof entity === 'string' ? entity : entity.name}" is not part of this encryption configuration`,
        { entity: typeof entity === 'string' ? entity : entity.name },
      );
    }
    return found;
  }

  tablesForKeyspace(name: string): RotationTable[] {
    return this.tables.filter(
      (table) =>
        table.enrolled &&
        table.config.mode !== 'legacy' &&
        table.config.tenantBinding?.descriptor.name === name,
    );
  }

  modeForKeyspace(name: string): YdbEncryptionMode {
    const modes = new Set<YdbEncryptionMode>();
    for (const table of this.tablesForKeyspace(name)) {
      modes.add(table.config.mode);
    }
    if (modes.size === 0) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant keyspace "${name}" is not referenced by any envelope-enabled entity`,
        { keyspace: name },
      );
    }
    if (modes.size > 1) {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `tenant keyspace "${name}" is referenced by entities with conflicting modes ` +
          `(${[...modes].sort().join(', ')})`,
        { keyspace: name },
      );
    }
    return [...modes][0];
  }

  descriptor(name: string): YdbTenantDescriptor {
    const known = getReferencedTenantDescriptors(this.context.entities).find(
      (descriptor) => descriptor.name === name,
    );
    if (known) return this.context.runtime.resolveTenantDescriptor(known);
    return this.context.runtime.getTenantDescriptor(name);
  }

  descriptorRef(ref: YdbTenantKeyspaceRef): YdbTenantDescriptor {
    if (typeof ref === 'string') return this.descriptor(ref);
    return this.context.runtime.getTenantDescriptor(ref);
  }

  resolveTenant(
    descriptor: YdbTenantDescriptor,
    input: YdbTenantIdentityInput,
  ): YdbTenantIdentity {
    const columns = descriptor.primaryKey.map((component) => ({
      column: component.property,
      type: component.type,
    }));
    const candidate = input as YdbTenantIdentity;
    if (
      typeof candidate?.name === 'string' &&
      typeof candidate?.primaryKeyValue === 'string'
    ) {
      if (candidate.name !== descriptor.name) {
        fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `tenant identity name "${candidate.name}" does not match keyspace ` +
            `"${descriptor.name}"`,
          { keyspace: descriptor.name },
        );
      }
      parseKeysetCheckpoint(candidate.primaryKeyValue, columns);
      return {
        name: descriptor.name,
        primaryKeyValue: candidate.primaryKeyValue,
      };
    }
    const values = descriptor.primaryKey.map(
      (component) => (input as Record<string, unknown>)[component.property],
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
    return {
      name: descriptor.name,
      primaryKeyValue: encodeKeysetCheckpoint(columns, values),
    };
  }

  /** Raw-row tenant tuple used by rotation filters and envelope checks. */
  rawTenant(
    table: RotationTable,
    row: Record<string, unknown>,
  ): { name: string; primaryKeyValue: string; values: unknown[] } {
    const binding = table.config.tenantBinding;
    if (!binding) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `entity "${table.entity.name}" has no tenant binding`,
        { entity: table.entity.name },
      );
    }
    const raw = rawTenantIdentity(binding, row);
    if (!raw) {
      return fail(
        'ENCRYPTION_TENANT_BINDING_MISMATCH',
        `row of "${table.meta.tableName}" has an incomplete tenant tuple`,
        { table: table.meta.tableName },
      );
    }
    return {
      name: raw.name,
      primaryKeyValue: raw.primaryKeyValue,
      values: binding.columns.map((column) => row[column.column]),
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Keyset cursor (resume pointer) of a multi-relation job
// ─────────────────────────────────────────────────────────────────────────────

interface CursorResource {
  /** Stable resource identifier persisted in the cursor. */
  id: string;
  columns: readonly YdbKeysetColumn[];
}

interface ResourceCursor {
  resource: number;
  values: readonly unknown[];
}

interface CursorCodec {
  columns: readonly YdbKeysetColumn[];
  encode(resource: number, values: readonly unknown[]): string;
  decode(checkpoint: string | undefined): ResourceCursor | undefined;
}

/**
 * Builds the checkpoint schema of a job. A single relation keeps the physical
 * PK (contract I.4); a job spanning several relations encodes the relation id
 * next to the canonical row key so resume is still exact.
 */
function createCursorCodec(resources: readonly CursorResource[]): CursorCodec {
  if (resources.length === 0) {
    return stateInvalid('rotation job has no target relation');
  }
  if (resources.length === 1) {
    const columns = resources[0].columns;
    return {
      columns,
      encode: (_resource, values) => encodeKeysetCheckpoint(columns, values),
      decode(checkpoint) {
        if (checkpoint === undefined) return undefined;
        return {
          resource: 0,
          values: parseKeysetCheckpoint(checkpoint, columns),
        };
      },
    };
  }
  const columns = [RESOURCE_COLUMN, RESOURCE_KEY_COLUMN];
  return {
    columns,
    encode(resource, values) {
      const descriptor = resources[resource];
      if (!descriptor) {
        return stateInvalid('rotation cursor resource is invalid');
      }
      return encodeKeysetCheckpoint(columns, [
        descriptor.id,
        encodeKeysetCheckpoint(descriptor.columns, values),
      ]);
    },
    decode(checkpoint) {
      if (checkpoint === undefined) return undefined;
      const [id, key] = parseKeysetCheckpoint(checkpoint, columns) as [
        string,
        string,
      ];
      const index = resources.findIndex((resource) => resource.id === id);
      if (index < 0) {
        return stateInvalid(
          `rotation checkpoint references unknown relation "${id}"`,
        );
      }
      return {
        resource: index,
        values: parseKeysetCheckpoint(key, resources[index].columns),
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Page reads / CAS writes
// ─────────────────────────────────────────────────────────────────────────────

function dedupeProjection(
  table: RotationTable,
  columns: readonly string[],
): string[] {
  const seen = new Set(table.keysetColumns.map((column) => column.column));
  const projection: string[] = [];
  for (const column of columns) {
    if (seen.has(column)) continue;
    seen.add(column);
    projection.push(column);
  }
  return projection;
}

/** Mutation projection: every encrypted/AAD column the rewrite needs. */
function rotationProjection(table: RotationTable): string[] {
  return dedupeProjection(table, [
    ENVELOPE_SCHEME_COLUMN,
    ENVELOPE_COLUMN,
    ...table.encryptedFields,
    ...(table.meta.aadFields ?? []),
    ...table.tenantColumns.map((column) => column.column),
  ]);
}

/**
 * Verification projection (contract I.7): metadata only — PK, scheme,
 * envelope and tenant columns. Ciphertext and ordinary AAD columns are never
 * fetched by a completion scan.
 */
function verificationProjection(table: RotationTable): string[] {
  return dedupeProjection(table, [
    ENVELOPE_SCHEME_COLUMN,
    ENVELOPE_COLUMN,
    ...table.tenantColumns.map((column) => column.column),
  ]);
}

function tenantPredicate(table: RotationTable): string {
  if (table.tenantColumns.length === 0) {
    return fail(
      'ENCRYPTION_TENANT_REQUIRED',
      `entity "${table.entity.name}" has no tenant binding to filter the job target`,
      { entity: table.entity.name },
    );
  }
  return table.tenantColumns
    .map((column, index) => `${quoteIdentifier(column.column)} = $t${index}`)
    .join(' AND ');
}

function bindTenant(
  query: YdbQuery,
  table: RotationTable,
  tenantValues: readonly unknown[],
): void {
  table.tenantColumns.forEach((column, index) => {
    query.parameter(
      `t${index}`,
      mapToYdb(column.type, tenantValues[index], column.column),
    );
  });
}

async function selectPage(
  executor: YdbExecutor,
  table: RotationTable,
  projection: readonly string[],
  options: {
    tenantValues?: readonly unknown[];
    cursor?: readonly unknown[];
    limit: number;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>[]> {
  const select = [
    ...table.keysetColumns.map((column) => quoteIdentifier(column.column)),
    ...projection.map(quoteIdentifier),
  ].join(', ');
  const conditions: string[] = [];
  if (options.tenantValues !== undefined) {
    conditions.push(`(${tenantPredicate(table)})`);
  }
  if (options.cursor !== undefined) {
    conditions.push(`(${buildKeysetWhereSql(table.keysetColumns)})`);
  }
  const where =
    conditions.length > 0 ? `WHERE ${conditions.join(' AND ')} ` : '';
  const sql =
    `SELECT ${select} FROM ${quoteIdentifier(table.meta.tableName)} ${where}` +
    `ORDER BY ${buildKeysetOrderBySql(table.keysetColumns)} LIMIT ${options.limit}`;
  const query = executor([sql] as unknown as TemplateStringsArray);
  if (options.tenantValues !== undefined) {
    bindTenant(query, table, options.tenantValues);
  }
  if (options.cursor !== undefined) {
    bindKeysetCursor(query, table.keysetColumns, options.cursor);
  }
  if (options.signal !== undefined) {
    query.signal(options.signal);
  }
  const result = (await query) as unknown as Record<string, unknown>[][];
  return result[0] ?? [];
}

/** Mutation page: full ciphertext/AAD projection for a rewrite. */
function selectRotationPage(
  executor: YdbExecutor,
  table: RotationTable,
  options: {
    tenantValues?: readonly unknown[];
    cursor?: readonly unknown[];
    limit: number;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>[]> {
  return selectPage(executor, table, rotationProjection(table), options);
}

/** Verification page: metadata-only projection (contract I.7). */
function selectVerificationPage(
  executor: YdbExecutor,
  table: RotationTable,
  options: {
    tenantValues?: readonly unknown[];
    cursor?: readonly unknown[];
    limit: number;
    signal?: AbortSignal;
  },
): Promise<Record<string, unknown>[]> {
  return selectPage(executor, table, verificationProjection(table), options);
}

interface RotationWritePlan {
  scheme: string;
  envelopeBytes: Uint8Array;
  ciphertext: Record<string, Uint8Array | null>;
}

/**
 * CAS-guarded rewrite of one row: the exact stored envelope bytes are the
 * guard, so a concurrent application update invalidates the batch attempt
 * (contract I.3). Zero updated rows is a conflict, never a silent skip.
 */
async function updateRotatedRow(
  executor: YdbExecutor,
  table: RotationTable,
  input: {
    pkValues: readonly unknown[];
    oldEnvelopeBytes: Uint8Array | null;
    plan: RotationWritePlan;
    signal?: AbortSignal;
  },
): Promise<void> {
  const set: string[] = [
    `${quoteIdentifier(ENVELOPE_SCHEME_COLUMN)} = $scheme`,
    `${quoteIdentifier(ENVELOPE_COLUMN)} = $envelope`,
  ];
  const ciphertextColumns = Object.entries(input.plan.ciphertext);
  ciphertextColumns.forEach(([field], index) => {
    set.push(`${quoteIdentifier(field)} = $cipher_${index}`);
  });
  const where = table.keysetColumns
    .map((column, index) => `${quoteIdentifier(column.column)} = $k${index}`)
    .join(' AND ');
  const cas =
    input.oldEnvelopeBytes === null
      ? `${quoteIdentifier(ENVELOPE_COLUMN)} IS NULL`
      : `${quoteIdentifier(ENVELOPE_COLUMN)} = $envelope_cas`;
  const sql =
    `UPDATE ${quoteIdentifier(table.meta.tableName)} SET ${set.join(', ')} ` +
    `WHERE ${where} AND ${cas} ` +
    `RETURNING ${quoteIdentifier(table.keysetColumns[0].column)}`;
  const query = executor([sql] as unknown as TemplateStringsArray);
  query.parameter('scheme', mapToYdb('Utf8', input.plan.scheme));
  query.parameter('envelope', mapToYdb('Bytes', input.plan.envelopeBytes));
  ciphertextColumns.forEach(([, value], index) => {
    query.parameter(`cipher_${index}`, mapToYdb('Bytes', value));
  });
  table.keysetColumns.forEach((column, index) => {
    query.parameter(
      `k${index}`,
      mapToYdb(column.type, input.pkValues[index], column.column),
    );
  });
  if (input.oldEnvelopeBytes !== null) {
    query.parameter('envelope_cas', mapToYdb('Bytes', input.oldEnvelopeBytes));
  }
  if (input.signal !== undefined) {
    query.signal(input.signal);
  }
  const result = (await query) as unknown as Record<string, unknown>[][];
  if ((result[0] ?? []).length === 0) {
    fail(
      'ENCRYPTION_ROTATION_CONFLICT',
      `row of "${table.meta.tableName}" changed concurrently; the batch is retried from fresh state`,
      { table: table.meta.tableName },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Envelope helpers
// ─────────────────────────────────────────────────────────────────────────────

function readEnvelopeRow(
  table: RotationTable,
  row: Record<string, unknown>,
):
  | {
      scheme: string;
      envelope: YdbEnvelopeV1;
      envelopeBytes: Uint8Array;
    }
  | undefined {
  const scheme = row[ENVELOPE_SCHEME_COLUMN];
  const bytes = toBytes(row[ENVELOPE_COLUMN]);
  if (bytes === null || bytes.length === 0) {
    if (typeof scheme === 'string' && scheme.length > 0) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `row of "${table.meta.tableName}" has a scheme but no envelope`,
        { table: table.meta.tableName },
      );
    }
    // Legacy row: outside the envelope rotation proof.
    return undefined;
  }
  if (typeof scheme !== 'string' || scheme.length === 0) {
    return fail(
      'ENCRYPTION_ENVELOPE_INVALID',
      `row of "${table.meta.tableName}" has an envelope but no scheme`,
      { table: table.meta.tableName },
    );
  }
  const envelope = decodeEnvelope(bytes);
  if (envelope.mode !== scheme) {
    return fail(
      'ENCRYPTION_ENVELOPE_INVALID',
      `envelope mode "${envelope.mode}" of "${table.meta.tableName}" does not match ` +
        `the stored scheme "${scheme}"`,
      { table: table.meta.tableName },
    );
  }
  return { scheme, envelope, envelopeBytes: bytes };
}

/** TEK generations referenced by an envelope (EEK parent or field keys). */
function envelopeTekVersions(
  table: RotationTable,
  envelope: YdbEnvelopeV1,
): string[] {
  if (envelope.mode === 'full') {
    if (!envelope.eek) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `full-mode envelope of "${table.meta.tableName}" has no EEK`,
        { table: table.meta.tableName },
      );
    }
    if (envelope.eek.wrapping.kind !== 'tek') {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `full-mode EEK of "${table.meta.tableName}" is not TEK-wrapped`,
        { table: table.meta.tableName },
      );
    }
    return [envelope.eek.wrapping.reference.tekVersion];
  }
  if (envelope.mode === 'per-tenant') {
    const versions: string[] = [];
    for (const [field, entry] of Object.entries(envelope.fields)) {
      if (entry.key.kind !== 'tek') {
        return fail(
          'ENCRYPTION_ENVELOPE_INVALID',
          `field "${field}" of "${table.meta.tableName}" is not TEK-bound`,
          { table: table.meta.tableName },
        );
      }
      versions.push(entry.key.reference.tekVersion);
    }
    return versions;
  }
  return [];
}

function envelopeNeedsRotation(
  versions: readonly string[],
  targetVersion: string,
): boolean {
  return versions.some((version) => versionBelow(version, targetVersion));
}

function buildStoredState(
  pk: string,
  scheme: string,
  envelope: YdbEnvelopeV1,
  envelopeBytes: Uint8Array,
  tenantPkValue?: string,
): StoredEnvelopeState {
  return {
    scheme,
    envelopeBytes,
    envelope,
    entityPkValue: pk,
    ...(tenantPkValue !== undefined ? { tenantPkValue } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Escrow
// ─────────────────────────────────────────────────────────────────────────────

interface EscrowRuntime {
  sink: YdbRetiredEekSink;
  rewrapWith?: string;
}

interface ManifestEscrow {
  /** True when the job exported retired EEKs (custom sink or file path). */
  sink: boolean;
  outputPath?: string;
  rewrapWith?: string;
}

function manifestEscrow(manifest: Record<string, unknown>): ManifestEscrow {
  const escrow = manifest.escrow;
  if (escrow === null || typeof escrow !== 'object' || Array.isArray(escrow)) {
    return { sink: false };
  }
  const record = escrow as {
    sink?: unknown;
    outputPath?: unknown;
    rewrapWith?: unknown;
  };
  return {
    sink: record.sink === true || typeof record.outputPath === 'string',
    ...(typeof record.outputPath === 'string'
      ? { outputPath: record.outputPath }
      : {}),
    ...(typeof record.rewrapWith === 'string'
      ? { rewrapWith: record.rewrapWith }
      : {}),
  };
}

/**
 * Effective escrow settings persisted at registration (contract I.5).
 *
 * Manager defaults are resolved HERE, not at run time: a job registered with
 * only manager-level escrow still records the intent, and a resumed process
 * can never change the output path or archival recipient of a registered job.
 */
function effectiveEscrowManifest(
  input: YdbEscrowOptions | undefined,
  defaults: YdbEscrowOptions | undefined,
): Record<string, unknown> | null {
  const chosen = input ?? defaults;
  if (chosen === undefined) return null;
  return {
    ...(chosen.outputPath !== undefined
      ? { outputPath: chosen.outputPath }
      : {}),
    ...(chosen.rewrapWith !== undefined
      ? { rewrapWith: chosen.rewrapWith }
      : {}),
    sink: chosen.sink !== undefined,
  };
}

/** Normalizes any sink failure to the J.3 at-least-once error code. */
function escrowWriteFailed(operation: 'write' | 'flush'): YdbEncryptionError {
  return new YdbEncryptionError(
    'ENCRYPTION_ESCROW_WRITE_FAILED',
    `retired-EEK sink ${operation} failed before the batch commit`,
  );
}

/**
 * Resolves the escrow sink of one run from the PERSISTED intent.
 *
 * Resume/manager options only attach the sink a persisted manifest requires;
 * they never enable escrow for a job registered without it or move the export
 * to another path/recipient. A persisted output path is created exclusively on
 * the first run and appended on a resume.
 */
async function resolveEscrow(
  job: YdbEncryptionJobRow,
  input: YdbEscrowOptions | undefined,
  defaultEscrow: YdbEscrowOptions | undefined,
): Promise<EscrowRuntime | undefined> {
  const manifest = manifestEscrow(readJobManifest(job));
  if (!manifest.sink) return undefined;
  const rewrapWith = manifest.rewrapWith;
  if (manifest.outputPath !== undefined) {
    // Durable ownership marker decides create-vs-append. Creation without a
    // marker is gated on actual export-bearing progress (rewritten rows), not
    // on job state or a checkpoint from a batch that skipped every row: a
    // failed first run may retry creation, while a job that produced retired
    // records must never start an empty replacement.
    const committed = job.rowsProcessed > 0;
    const sink = await openOwnedRetiredEekSink({
      path: manifest.outputPath,
      jobId: job.jobId,
      allowCreate: !committed,
    });
    return {
      sink,
      ...(rewrapWith !== undefined ? { rewrapWith } : {}),
    };
  }
  // Custom (streaming) sink: a resumed process must attach one; there is no
  // file to reopen.
  const attached = input?.sink ?? defaultEscrow?.sink;
  if (attached === undefined) {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `job "${job.jobId}" was registered with a retired-EEK sink; resume it in a ` +
        'process that attaches the sink (YdbEncryptionManagerOptions.escrow.sink) ' +
        'or pass the original escrow options',
      { jobId: job.jobId },
    );
  }
  return {
    sink: attached,
    ...(rewrapWith !== undefined ? { rewrapWith } : {}),
  };
}

function resolveArchivalProvider(
  context: RotationContext,
  providerId: string | undefined,
): YdbMasterKeyProvider | undefined {
  if (providerId === undefined) return undefined;
  const provider = context.runtime.registry.master.get(providerId);
  if (!provider) {
    return fail(
      'ENCRYPTION_PROVIDER_NOT_REGISTERED',
      `archival master provider "${providerId}" is not registered`,
      { providerId },
    );
  }
  return provider;
}

function retiredRecordOf(
  table: RotationTable,
  pk: string,
  envelope: YdbEnvelopeV1,
): YdbRetiredEekRecord | undefined {
  const eek = envelope.eek;
  if (!eek) return undefined;
  const fields: Record<
    string,
    { providerId: string; key: YdbEnvelopeFieldKeyEek }
  > = {};
  for (const [field, entry] of Object.entries(envelope.fields)) {
    if (entry.key.kind !== 'eek') {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `field "${field}" of "${table.meta.tableName}" is not EEK-bound and cannot be escrowed`,
        { table: table.meta.tableName },
      );
    }
    fields[field] = { providerId: entry.providerId, key: entry.key };
  }
  return buildRetiredEekRecord({
    ...(envelope.tenant !== undefined ? { tenant: envelope.tenant } : {}),
    entity: {
      entityName: table.entity.name,
      tableName: table.meta.tableName,
      primaryKeyValue: pk,
    },
    eek: { id: eek.id, version: eek.version, keyFormatId: eek.keyFormatId },
    wrappedKey: decodeBase64(eek.wrappedKey, 'envelope.eek.wrappedKey'),
    wrapping: eek.wrapping,
    fields,
  });
}

async function writeEscrowRecord(
  context: RotationContext,
  escrow: EscrowRuntime,
  record: YdbRetiredEekRecord,
  signal: AbortSignal | undefined,
): Promise<void> {
  const archival = resolveArchivalProvider(context, escrow.rewrapWith);
  const final =
    archival !== undefined
      ? await rewrapRetiredEekForArchival(record, {
          registry: context.runtime.registry,
          keyService: context.keyService,
          master: archival,
          ...(signal !== undefined ? { signal } : {}),
        })
      : record;
  try {
    await escrow.sink.write(final);
  } catch (error) {
    if (error instanceof YdbEncryptionError) throw error;
    throw escrowWriteFailed('write');
  }
}

/** Durability barrier before the batch commit (contract J.3). */
async function flushEscrowSink(sink: YdbRetiredEekSink): Promise<void> {
  try {
    await sink.flush();
  } catch (error) {
    if (error instanceof YdbEncryptionError) throw error;
    throw escrowWriteFailed('flush');
  }
}

/**
 * Closes the sink in the run's `finally` path (J.3). A caller-owned sink is
 * closed too: an escrow export is owned by the job, and a caller that wants to
 * reuse one must reopen/re-attach it for the next job.
 */
async function closeEscrowSink(sink: YdbRetiredEekSink): Promise<void> {
  await sink.close();
}

// ─────────────────────────────────────────────────────────────────────────────
// rotateTek
// ─────────────────────────────────────────────────────────────────────────────

class TekRotationStrategy implements YdbEncryptionStrategy<YdbRotateTekInput> {
  async prepareJob(
    request: YdbEncryptionStrategyRequest<YdbRotateTekInput>,
  ): Promise<YdbEncryptionStrategyJobPreparation> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const descriptor = env.descriptorRef(request.input.keyspace);
    const tenant = env.resolveTenant(descriptor, request.input.tenant);
    const mode = env.modeForKeyspace(descriptor.name);
    const strategy = request.input.strategy;
    if (strategy !== 'rewrap-eek' && strategy !== 'reencrypt-data') {
      return stateInvalid(
        `unknown rotateTek strategy ${JSON.stringify(strategy)}`,
      );
    }
    if (mode !== 'full' && mode !== 'per-tenant') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `TEK rotation is not available for mode "${mode}"`,
        { keyspace: descriptor.name, mode },
      );
    }
    if (mode === 'per-tenant' && strategy === 'rewrap-eek') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        'rewrap-eek is only valid for mode "full"; per-tenant uses reencrypt-data',
        { keyspace: descriptor.name },
      );
    }
    // The store reads the state row and switches current_version with CAS in
    // this exact transaction (contract I.5); a concurrent rotator aborts the
    // registration instead of allocating a second version.
    const next = await context.keyStore.rotateTekFamilyIn(
      request.trx,
      descriptor,
      tenant,
      {
        ...(request.input.signal !== undefined
          ? { signal: request.input.signal }
          : {}),
      },
    );
    return {
      targetRef: {
        tekId: next.tekId,
        tekVersion: next.currentVersion,
        minTekVersion: next.currentVersion,
      },
      manifest: {
        tekId: next.tekId,
        escrow: effectiveEscrowManifest(
          request.input.escrow,
          request.context.defaultEscrow,
        ),
      },
    };
  }

  createHandler(
    request: YdbEncryptionStrategyExecutionRequest<YdbRotateTekInput>,
  ): Promise<YdbEncryptionStrategyPlan> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const job = request.job;
    const target = readJobTarget(job);
    const keyspace = targetString(target, 'keyspace', job);
    const descriptor = env.descriptor(keyspace);
    const mode = target.mode;
    if (mode !== 'full' && mode !== 'per-tenant') {
      return Promise.resolve(
        stateInvalid(
          `job "${job.jobId}" has an invalid rotateTek mode ${JSON.stringify(mode)}`,
        ),
      );
    }
    const strategy = job.strategy as YdbTekRotationStrategy;
    if (strategy !== 'rewrap-eek' && strategy !== 'reencrypt-data') {
      return Promise.resolve(
        stateInvalid(`job "${job.jobId}" has an invalid rotateTek strategy`),
      );
    }
    if (mode === 'per-tenant' && strategy === 'rewrap-eek') {
      return Promise.resolve(
        fail(
          'ENCRYPTION_MODE_INVALID',
          'rewrap-eek is only valid for mode "full"',
          { jobId: job.jobId },
        ),
      );
    }
    const tenant = readTargetTenant(target, job, descriptor);
    const tekId = targetString(target, 'tekId', job);
    const tekVersion =
      target.tekVersion !== undefined
        ? targetString(target, 'tekVersion', job)
        : targetString(target, 'minTekVersion', job);
    assertPositiveInt64(tekVersion, `job "${job.jobId}" target TEK version`);
    const tables = env
      .tablesForKeyspace(descriptor.name)
      .filter((table) => table.config.mode === mode);
    if (tables.length === 0) {
      return Promise.resolve(
        stateInvalid(
          `job "${job.jobId}" has no enrolled table for keyspace "${descriptor.name}"`,
        ),
      );
    }
    const handler = new TekRotationHandler({
      context,
      job,
      descriptor,
      tables,
      tenant,
      mode,
      strategy,
      tekId,
      tekVersion,
      ...(request.input?.escrow !== undefined
        ? { escrowInput: request.input.escrow }
        : {}),
    });
    return Promise.resolve({
      checkpointColumns: handler.checkpointColumns,
      handler,
      finalize: () => handler.close(),
    });
  }
}

class TekRotationHandler implements YdbJobRunHandler {
  private readonly context: RotationContext;
  private readonly job: YdbEncryptionJobRow;
  private readonly descriptor: YdbTenantDescriptor;
  private readonly tables: RotationTable[];
  private readonly tenant: {
    name: string;
    primaryKeyValue: string;
    values: unknown[];
  };
  private readonly mode: 'full' | 'per-tenant';
  private readonly strategy: YdbTekRotationStrategy;
  private readonly tekId: string;
  private readonly tekVersion: string;
  private readonly escrowInput?: YdbEscrowOptions;
  private readonly codec: CursorCodec;
  private escrow?: EscrowRuntime;

  constructor(input: {
    context: RotationContext;
    job: YdbEncryptionJobRow;
    descriptor: YdbTenantDescriptor;
    tables: RotationTable[];
    tenant: { name: string; primaryKeyValue: string; values: unknown[] };
    mode: 'full' | 'per-tenant';
    strategy: YdbTekRotationStrategy;
    tekId: string;
    tekVersion: string;
    escrowInput?: YdbEscrowOptions;
  }) {
    this.context = input.context;
    this.job = input.job;
    this.descriptor = input.descriptor;
    this.tables = input.tables;
    this.tenant = input.tenant;
    this.mode = input.mode;
    this.strategy = input.strategy;
    this.tekId = input.tekId;
    this.tekVersion = input.tekVersion;
    this.escrowInput = input.escrowInput;
    this.codec = createCursorCodec(
      input.tables.map((table) => ({
        id: table.meta.tableName,
        columns: table.keysetColumns,
      })),
    );
  }

  get checkpointColumns(): readonly YdbKeysetColumn[] {
    return this.codec.columns;
  }

  async runBatch(input: YdbJobBatchRunInput): Promise<YdbJobBatchOutcome> {
    const escrow = await this.escrowRuntime();
    // Never rewrite under a generation other than the persisted target: a
    // changed current pointer or a missing/disabled target key fails closed
    // before the first row write.
    const target = await this.requireTargetState(input.trx);
    const cursor = this.codec.decode(input.checkpoint);
    let resource = cursor?.resource ?? 0;
    let values = cursor?.values;
    let rowsProcessed = 0;
    let checkpoint: string | undefined = input.checkpoint;
    let pages = 0;
    let done = false;
    let escrowWritten = false;

    while (resource < this.tables.length) {
      const table = this.tables[resource];
      const rows = await selectRotationPage(input.trx, table, {
        tenantValues: this.tenant.values,
        ...(values !== undefined ? { cursor: values } : {}),
        limit: input.batchSize,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      pages += 1;
      if (rows.length === 0) {
        resource += 1;
        values = undefined;
        done = resource >= this.tables.length;
        continue;
      }

      let processed = 0;
      for (const row of rows) {
        const outcome = await this.rotateRow(
          input.trx,
          table,
          row,
          target.reference,
          input.signal,
        );
        if (outcome.rotated) {
          processed += 1;
          escrowWritten = escrowWritten || outcome.escrow;
        }
      }
      rowsProcessed += processed;
      values = table.keysetColumns.map(
        (column) => rows[rows.length - 1][column.column],
      );
      checkpoint = this.codec.encode(resource, values);

      if (rows.length < input.batchSize) {
        resource += 1;
        values = undefined;
        done = resource >= this.tables.length;
      } else {
        done = false;
      }
      if (rowsProcessed > 0 || done || pages >= MAX_PAGES_PER_BATCH) break;
    }

    if (escrow !== undefined && escrowWritten) {
      // Durability barrier before the batch commit (contract J.3).
      await flushEscrowSink(escrow.sink);
    }
    if (done && rowsProcessed === 0 && checkpoint === input.checkpoint) {
      return { done: true };
    }
    if (checkpoint === undefined) return { done: true };
    if (done) {
      return {
        done: true,
        checkpoint,
        ...(rowsProcessed > 0 ? { rowsProcessed } : {}),
      };
    }
    return { done: false, checkpoint, rowsProcessed };
  }

  private async rotateRow(
    trx: YdbExecutor,
    table: RotationTable,
    row: Record<string, unknown>,
    tekReference: YdbTenantKeyReference,
    signal: AbortSignal | undefined,
  ): Promise<{ rotated: boolean; escrow: boolean }> {
    const stored = readEnvelopeRow(table, row);
    if (stored === undefined) return { rotated: false, escrow: false };
    if (stored.envelope.mode !== this.mode) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `row of "${table.meta.tableName}" has mode "${stored.envelope.mode}" ` +
          `but the job rotates "${this.mode}"`,
        { table: table.meta.tableName },
      );
    }
    const versions = envelopeTekVersions(table, stored.envelope);
    if (!envelopeNeedsRotation(versions, this.tekVersion)) {
      return { rotated: false, escrow: false };
    }
    if (
      stored.envelope.mode === 'full' &&
      stored.envelope.eek?.wrapping.kind === 'tek' &&
      stored.envelope.eek.wrapping.reference.tekId !== this.tekId
    ) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `row of "${table.meta.tableName}" references a different TEK family`,
        { table: table.meta.tableName },
      );
    }

    const pkValues = table.keysetColumns.map((column) => row[column.column]);
    const pk = encodeKeysetCheckpoint(table.keysetColumns, pkValues);
    const rawTenant = new RotationEnvironment(this.context).rawTenant(
      table,
      row,
    );
    if (rawTenant.primaryKeyValue !== this.tenant.primaryKeyValue) {
      return fail(
        'ENCRYPTION_TENANT_BINDING_MISMATCH',
        `row of "${table.meta.tableName}" belongs to another tenant than the job target`,
        { table: table.meta.tableName },
      );
    }

    const keyService = createEncryptionKeyService(trx, this.context.runtime);
    let escrowRecord: YdbRetiredEekRecord | undefined;
    let fullPlaintext: Record<string, string | null> | undefined;
    if (this.strategy === 'reencrypt-data') {
      const reader = createEnvelopeReaderFor(table, keyService);
      await reader.decryptRow(row, {
        includeLazy: true,
        ...(signal !== undefined ? { signal } : {}),
      });
      fullPlaintext = {};
      for (const field of table.encryptedFields) {
        const value = row[field];
        fullPlaintext[field] =
          value === undefined || value === null ? null : (value as string);
      }
      escrowRecord = retiredRecordOf(table, pk, stored.envelope);
    }

    const writer = createEnvelopeWriterFor(table, keyService);
    const plan = await writer.prepareRotation({
      entityPkValue: pk,
      strategy: this.strategy,
      source: row,
      tenant: {
        name: rawTenant.name,
        primaryKeyValue: rawTenant.primaryKeyValue,
      },
      stored: buildStoredState(
        pk,
        stored.scheme,
        stored.envelope,
        stored.envelopeBytes,
        rawTenant.primaryKeyValue,
      ),
      ...(fullPlaintext !== undefined ? { fullPlaintext } : {}),
      tek: tekReference,
      ...(signal !== undefined ? { signal } : {}),
    });

    if (escrowRecord !== undefined) {
      const escrow = await this.escrowRuntime();
      if (escrow !== undefined) {
        await writeEscrowRecord(this.context, escrow, escrowRecord, signal);
      }
    }

    await updateRotatedRow(trx, table, {
      pkValues,
      oldEnvelopeBytes: stored.envelopeBytes,
      plan,
      ...(signal !== undefined ? { signal } : {}),
    });
    return { rotated: true, escrow: escrowRecord !== undefined };
  }

  /**
   * Resolves and validates the persisted job target: the TEK family, the
   * current pointer and the exact version row must all still name the job's
   * generation and the row must be enabled.
   */
  private async requireTargetState(
    executor: YdbExecutor,
  ): Promise<{ reference: YdbTenantKeyReference }> {
    const state = await this.context.keyStore.getStateRow(
      this.descriptor,
      this.tenant,
      { executor },
    );
    if (!state) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `target TEK family of tenant "${this.descriptor.name}" has no state row`,
        { keyspace: this.descriptor.name },
      );
    }
    if (state.tekId !== this.tekId) {
      return fail(
        'ENCRYPTION_ROTATION_CONFLICT',
        `target TEK family of tenant "${this.descriptor.name}" changed; the job target is stale`,
        { keyspace: this.descriptor.name },
      );
    }
    if (state.currentVersion !== this.tekVersion) {
      return fail(
        'ENCRYPTION_ROTATION_CONFLICT',
        `current TEK version of tenant "${this.descriptor.name}" changed from the job ` +
          `target ${this.tekVersion}; refusing to rewrite under another generation`,
        { keyspace: this.descriptor.name },
      );
    }
    const row = await this.context.keyStore.getTekVersionMeta(
      this.descriptor,
      this.tenant,
      this.tekVersion,
      { executor },
    );
    if (!row || row.tekId !== this.tekId) {
      return fail(
        'ENCRYPTION_KEY_NOT_FOUND',
        `target TEK ${this.tekId}:${this.tekVersion} of tenant ` +
          `"${this.descriptor.name}" was not found`,
        { keyspace: this.descriptor.name },
      );
    }
    if (row.status === 'disabled') {
      return fail(
        'ENCRYPTION_KEY_DISABLED',
        `target TEK ${this.tekId}:${this.tekVersion} of tenant ` +
          `"${this.descriptor.name}" is disabled`,
        { keyspace: this.descriptor.name },
      );
    }
    return {
      reference: {
        providerId: row.dataProviderId,
        tenantName: this.descriptor.name,
        tenantPrimaryKeyValue: this.tenant.primaryKeyValue,
        tekId: row.tekId,
        tekVersion: row.version,
      },
    };
  }

  private async escrowRuntime(): Promise<EscrowRuntime | undefined> {
    if (this.escrow === undefined) {
      const escrow = await resolveEscrow(
        this.job,
        this.escrowInput,
        this.context.defaultEscrow,
      );
      if (escrow?.rewrapWith !== undefined) {
        resolveArchivalProvider(this.context, escrow.rewrapWith);
      }
      this.escrow = escrow;
    }
    return this.escrow;
  }

  async close(): Promise<void> {
    const escrow = this.escrow;
    if (escrow === undefined) return;
    try {
      await flushEscrowSink(escrow.sink);
    } finally {
      await closeEscrowSink(escrow.sink);
    }
  }

  /**
   * Final target validation inside the fenced completion transaction: the
   * pointer can move between the verification scan and completion.
   */
  async assertCompletion(input: {
    trx: YdbExecutor;
    job: YdbEncryptionJobRow;
  }): Promise<void> {
    void input.job;
    await this.requireTargetState(input.trx);
  }

  /** Completion gate: the target key family/version must still be usable. */
  private async targetStateIssues(): Promise<YdbEnvelopeVerificationIssue[]> {
    try {
      await this.requireTargetState(this.context.executor);
      return [];
    } catch (error) {
      const code =
        error instanceof YdbEncryptionError
          ? error.code === 'ENCRYPTION_KEY_DISABLED'
            ? 'TARGET_KEY_DISABLED'
            : error.code === 'ENCRYPTION_KEY_NOT_FOUND'
              ? 'TARGET_KEY_MISSING'
              : 'TARGET_TEK_MISMATCH'
          : 'TARGET_KEY_MISSING';
      return [
        {
          tableName: `keyspace:${this.descriptor.name}`,
          pk: this.tenant.primaryKeyValue,
          code,
          detail: 'job target key state is missing, disabled or changed',
        },
      ];
    }
  }

  async verify(
    input: YdbJobVerificationInput,
  ): Promise<YdbJobVerificationResult> {
    const expectations: YdbEnvelopeExpectation = {
      mode: this.mode,
      tekId: this.tekId,
      tekVersion: this.tekVersion,
      requireEnvelope: false,
    };
    const keyIssues = await this.targetStateIssues();
    const resume = parseVerificationCursor(
      input.verificationCheckpoint,
      this.tables.map((table) => table.meta.tableName),
    );
    let index = resume.index;
    let cursor =
      resume.pk !== undefined
        ? parseKeysetCheckpoint(resume.pk, this.tables[index].keysetColumns)
        : undefined;
    let checkedRows = 0;
    let okRows = 0;
    const issues: YdbEnvelopeVerificationIssue[] = [];
    for (const issue of keyIssues) pushIssue(issues, issue);
    let legacyRows = 0;
    let pages = 0;

    while (index < this.tables.length && pages < VERIFY_PAGE_BUDGET) {
      const table = this.tables[index];
      const rows = await selectVerificationPage(this.context.executor, table, {
        tenantValues: this.tenant.values,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: VERIFY_PAGE_SIZE,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      pages += 1;
      for (const row of rows) {
        const pk = encodeKeysetCheckpoint(
          table.keysetColumns,
          table.keysetColumns.map((column) => row[column.column]),
        );
        checkedRows += 1;
        const scheme =
          typeof row[ENVELOPE_SCHEME_COLUMN] === 'string'
            ? row[ENVELOPE_SCHEME_COLUMN]
            : null;
        const bytes = toBytes(row[ENVELOPE_COLUMN]);
        if (bytes === null && scheme === null) {
          legacyRows += 1;
          continue;
        }
        const checked = checkEnvelopeRow({
          tableName: table.meta.tableName,
          pk,
          scheme,
          envelopeBytes: bytes,
          expectation: expectations,
          encryptedFields: table.encryptedFields,
        });
        if (checked.issues.length === 0) {
          okRows += 1;
        }
        for (const issue of checked.issues) pushIssue(issues, issue);
      }
      if (rows.length < VERIFY_PAGE_SIZE) {
        index += 1;
        cursor = undefined;
      } else {
        const last = rows[rows.length - 1];
        cursor = table.keysetColumns.map((column) => last[column.column]);
      }
    }

    const coverageLimitations: string[] = [
      'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
      'Tables not registered in the encryption configuration are outside this proof.',
    ];
    if (legacyRows > 0) {
      coverageLimitations.push(
        `${legacyRows} legacy row(s) without an envelope were not rotated.`,
      );
    }
    if (issues.length >= MAX_VERIFICATION_ISSUES) {
      coverageLimitations.push(
        `Verification stopped recording issues after ${MAX_VERIFICATION_ISSUES}.`,
      );
    }
    const complete = index >= this.tables.length;
    return {
      checkedRows,
      okRows,
      issues,
      coverageLimitations,
      complete,
      ...(!complete
        ? {
            checkpoint: JSON.stringify({
              nextTable: this.tables[index].meta.tableName,
              ...(cursor !== undefined
                ? {
                    pk: encodeKeysetCheckpoint(
                      this.tables[index].keysetColumns,
                      cursor,
                    ),
                  }
                : {}),
            }),
          }
        : {}),
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// rewrapMek
// ─────────────────────────────────────────────────────────────────────────────

interface MekTarget {
  /** Exact destination reference bound into every wrap AAD and persisted. */
  reference: YdbMasterKeyReference;
  provider: YdbMasterKeyProvider;
}

/** Dedicated AAD of the exact-reference discovery wrap (no data is bound). */
const MEK_REFERENCE_PROBE_AAD = 'ycforge.ydb-orm.mek-rewrap-probe/v1';

/** Exact reference exposed by a provider configuration, when it has one. */
function configuredMasterReference(
  provider: YdbMasterKeyProvider,
): YdbMasterKeyReference | undefined {
  const candidate = provider as unknown as {
    mekId?: unknown;
    mekVersion?: unknown;
    currentMekReference?: unknown;
  };
  if (
    typeof candidate.mekId === 'string' &&
    typeof candidate.mekVersion === 'string'
  ) {
    return {
      providerId: provider.providerId,
      mekId: candidate.mekId,
      mekVersion: candidate.mekVersion,
    };
  }
  const current = candidate.currentMekReference;
  if (current !== null && typeof current === 'object') {
    const reference = current as Partial<YdbMasterKeyReference>;
    if (
      typeof reference.mekId === 'string' &&
      typeof reference.mekVersion === 'string'
    ) {
      return {
        providerId: provider.providerId,
        mekId: reference.mekId,
        mekVersion: reference.mekVersion,
      };
    }
  }
  return undefined;
}

function sameMekReference(
  left: YdbMasterKeyReference,
  right: YdbMasterKeyReference,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.mekId === right.mekId &&
    left.mekVersion === right.mekVersion
  );
}

/**
 * Discovers and pins the exact destination MEK reference at registration.
 *
 * Providers that expose their primary version answer directly; otherwise one
 * throwaway wrap resolves it (the reference is part of the wrap AAD, so it can
 * never be "discovered" after the fact). Every batch then wraps against this
 * pinned reference and rejects a changed primary before writing.
 */
async function resolveMekTarget(
  context: RotationContext,
  providerId: string | undefined,
  signal?: AbortSignal,
): Promise<MekTarget> {
  const id = providerId ?? context.runtime.registry.masterWriteId;
  if (!id) {
    return fail(
      'ENCRYPTION_MODE_INVALID',
      'rewrapMek requires a registered master write provider (encryption.master)',
    );
  }
  const provider = context.runtime.registry.master.get(id);
  if (!provider) {
    return fail(
      'ENCRYPTION_PROVIDER_NOT_REGISTERED',
      `master provider "${id}" is not registered`,
      { providerId: id },
    );
  }
  const known = configuredMasterReference(provider);
  if (known !== undefined) return { provider, reference: known };

  const dataId = context.runtime.registry.dataWriteId;
  const dataProvider =
    dataId.length > 0 ? context.runtime.registry.data.get(dataId) : undefined;
  let probe;
  try {
    probe = await provider.wrapKey({
      keyMaterial: new Uint8Array(32),
      purpose: 'tek',
      child: { purpose: 'tek', tekId: 'mek-rewrap-probe', tekVersion: '1' },
      tenant: { name: 'mek-rewrap-probe', primaryKeyValue: 'pk:v1' },
      dataProviderId: dataId,
      keyFormatId: dataProvider?.keyFormatId ?? 'ycforge.probe-256:v1',
      aad: MEK_REFERENCE_PROBE_AAD,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch {
    return fail(
      'ENCRYPTION_PROVIDER_INCOMPATIBLE',
      `master provider "${id}" could not resolve its primary MEK version; ` +
        'configure an explicit mekId/mekVersion on the provider',
      { providerId: id },
    );
  }
  if (probe.mek.providerId !== id) {
    return fail(
      'ENCRYPTION_PROVIDER_INCOMPATIBLE',
      `master provider "${id}" returned a reference for another provider ` +
        `"${probe.mek.providerId}"`,
      { providerId: id },
    );
  }
  if (probe.mek.mekId.length === 0 || probe.mek.mekVersion.length === 0) {
    return fail(
      'ENCRYPTION_PROVIDER_INCOMPATIBLE',
      `master provider "${id}" returned an incomplete MEK reference`,
      { providerId: id },
    );
  }
  return {
    provider,
    reference: {
      providerId: id,
      mekId: probe.mek.mekId,
      mekVersion: probe.mek.mekVersion,
    },
  };
}

/** Resolves the registered provider of the persisted exact destination. */
function resolveMekTargetExact(
  context: RotationContext,
  jobTarget: Record<string, unknown>,
  job: YdbEncryptionJobRow,
): MekTarget {
  const providerId =
    typeof jobTarget.mekProviderId === 'string'
      ? jobTarget.mekProviderId
      : context.runtime.registry.masterWriteId;
  const mekId =
    typeof jobTarget.mekId === 'string' ? jobTarget.mekId : undefined;
  const mekVersion =
    typeof jobTarget.mekVersion === 'string' ? jobTarget.mekVersion : undefined;
  if (!providerId || mekId === undefined || mekVersion === undefined) {
    return stateInvalid(
      `job "${job.jobId}" target lacks the exact destination MEK reference`,
    );
  }
  const provider = context.runtime.registry.master.get(providerId);
  if (!provider) {
    return fail(
      'ENCRYPTION_PROVIDER_NOT_REGISTERED',
      `target master provider "${providerId}" is not registered`,
      { providerId },
    );
  }
  return {
    provider,
    reference: { providerId, mekId, mekVersion },
  };
}

function tekResourceColumns(
  descriptor: YdbTenantDescriptor,
): YdbKeysetColumn[] {
  return [
    ...descriptor.primaryKey.map((component) => ({
      column: component.property,
      type: component.type,
    })),
    { column: TEK_VERSION_COLUMN, type: 'Int64' },
  ];
}

class MekRewrapStrategy implements YdbEncryptionStrategy<YdbRewrapMekInput> {
  async prepareJob(
    request: YdbEncryptionStrategyRequest<YdbRewrapMekInput>,
  ): Promise<YdbEncryptionStrategyJobPreparation> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const target = await resolveMekTarget(
      context,
      request.input.targetMasterProviderId,
      request.input.signal,
    );
    for (const ref of request.input.keyspaces ?? []) {
      env.descriptorRef(ref);
    }
    for (const entity of request.input.entities ?? []) {
      env.tableFor(entity);
    }
    return {
      targetRef: {
        mekProviderId: target.reference.providerId,
        mekId: target.reference.mekId,
        mekVersion: target.reference.mekVersion,
      },
      manifest: {
        mekProviderId: target.reference.providerId,
        mekId: target.reference.mekId,
        mekVersion: target.reference.mekVersion,
      },
    };
  }

  createHandler(
    request: YdbEncryptionStrategyExecutionRequest<YdbRewrapMekInput>,
  ): Promise<YdbEncryptionStrategyPlan> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const job = request.job;
    const jobTarget = readJobTarget(job);
    const target = resolveMekTargetExact(context, jobTarget, job);
    const keyspaceNames = resolveMekKeyspaces(env, jobTarget);
    const entityTables = resolveMekEntityTables(env, jobTarget);
    if (keyspaceNames.length === 0 && entityTables.length === 0) {
      return Promise.resolve(
        fail(
          'ENCRYPTION_MODE_INVALID',
          `job "${job.jobId}" has no TEK/entity resource to rewrap`,
        ),
      );
    }
    const handler = new MekRewrapHandler({
      context,
      job,
      target,
      keyspaces: keyspaceNames.map((name) => env.descriptor(name)),
      entityTables,
    });
    return Promise.resolve({
      checkpointColumns: handler.checkpointColumns,
      handler,
    });
  }
}

function resolveMekKeyspaces(
  env: RotationEnvironment,
  target: Record<string, unknown>,
): string[] {
  const keyspaces = target.keyspaces;
  if (Array.isArray(keyspaces)) {
    const names = keyspaces.filter(
      (name): name is string => typeof name === 'string',
    );
    return [...new Set(names.map((name) => env.descriptor(name).name))].sort();
  }
  return getReferencedTenantDescriptors(env.context.entities)
    .map((descriptor) => descriptor.name)
    .sort();
}

function resolveMekEntityTables(
  env: RotationEnvironment,
  target: Record<string, unknown>,
): RotationTable[] {
  const all = env.tables.filter(
    (table) => table.enrolled && table.config.mode === 'per-entity',
  );
  const entities = target.entities;
  if (!Array.isArray(entities)) return all;
  const names = new Set<string>();
  for (const entry of entities) {
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      const name = record.tableName ?? record.name;
      if (typeof name === 'string') {
        names.add(env.tableFor(name).meta.tableName);
      }
    }
  }
  return all.filter((table) => names.has(table.meta.tableName));
}

class MekRewrapHandler implements YdbJobRunHandler {
  private readonly context: RotationContext;
  private readonly target: MekTarget;
  private readonly keyspaces: YdbTenantDescriptor[];
  private readonly entityTables: RotationTable[];

  constructor(input: {
    context: RotationContext;
    job: YdbEncryptionJobRow;
    target: MekTarget;
    keyspaces: YdbTenantDescriptor[];
    entityTables: RotationTable[];
  }) {
    this.context = input.context;
    this.target = input.target;
    this.keyspaces = input.keyspaces;
    this.entityTables = input.entityTables;
  }

  private resources(): CursorResource[] {
    return [
      ...this.keyspaces.map((descriptor) => ({
        id: `tek:${descriptor.name}`,
        columns: tekResourceColumns(descriptor),
      })),
      ...this.entityTables.map((table) => ({
        id: `entity:${table.meta.tableName}`,
        columns: table.keysetColumns,
      })),
    ];
  }

  get checkpointColumns(): readonly YdbKeysetColumn[] {
    return createCursorCodec(this.resources()).columns;
  }

  async runBatch(input: YdbJobBatchRunInput): Promise<YdbJobBatchOutcome> {
    const resources = this.resources();
    const codec = createCursorCodec(resources);
    const cursor = codec.decode(input.checkpoint);
    let resource = cursor?.resource ?? 0;
    let values: readonly unknown[] | undefined = cursor?.values;
    let rowsProcessed = 0;
    let checkpoint: string | undefined = input.checkpoint;
    let pages = 0;
    let done = false;

    while (resource < resources.length) {
      const current = resources[resource];
      const rows = await this.readPage(
        input.trx,
        current,
        values,
        input.batchSize,
        input.signal,
      );
      pages += 1;
      if (rows.length === 0) {
        resource += 1;
        values = undefined;
        done = resource >= resources.length;
        continue;
      }

      let processed = 0;
      for (const row of rows) {
        const rewrapped = current.id.startsWith('tek:')
          ? await this.rewrapTekRow(input.trx, current, row, input.signal)
          : await this.rewrapEntityRow(input.trx, current, row, input.signal);
        if (rewrapped) processed += 1;
      }
      rowsProcessed += processed;
      values = current.columns.map(
        (column) => rows[rows.length - 1][column.column],
      );
      checkpoint = codec.encode(resource, values);

      if (rows.length < input.batchSize) {
        resource += 1;
        values = undefined;
        done = resource >= resources.length;
      } else {
        done = false;
      }
      if (rowsProcessed > 0 || done || pages >= MAX_PAGES_PER_BATCH) break;
    }

    if (done && rowsProcessed === 0 && checkpoint === input.checkpoint) {
      return { done: true };
    }
    if (checkpoint === undefined) return { done: true };
    if (done) {
      return {
        done: true,
        checkpoint,
        ...(rowsProcessed > 0 ? { rowsProcessed } : {}),
      };
    }
    return { done: false, checkpoint, rowsProcessed };
  }

  private async readPage(
    executor: YdbExecutor,
    resource: CursorResource,
    cursor: readonly unknown[] | undefined,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>[]> {
    if (resource.id.startsWith('tek:')) {
      const descriptor = this.keyspaces.find(
        (candidate) => resource.id === `tek:${candidate.name}`,
      );
      if (!descriptor) return stateInvalid('unknown TEK resource');
      const columns = tekResourceColumns(descriptor);
      const conditions = [`${quoteIdentifier(TEK_VERSION_COLUMN)} > 0`];
      if (cursor !== undefined) {
        conditions.push(`(${buildKeysetWhereSql(columns)})`);
      }
      const sql =
        `SELECT ${columns
          .map((column) => quoteIdentifier(column.column))
          .concat([
            'tek_id',
            'status',
            'wrapped_key',
            'mek_provider_id',
            'mek_id',
            'mek_version',
            'data_provider_id',
            'key_format_id',
            'wrap_algorithm_id',
          ])
          .join(', ')} ` +
        `FROM ${quoteIdentifier(descriptor.keysTable)} ` +
        `WHERE ${conditions.join(' AND ')} ` +
        `ORDER BY ${buildKeysetOrderBySql(columns)} LIMIT ${limit}`;
      const query = executor([sql] as unknown as TemplateStringsArray);
      if (cursor !== undefined) bindKeysetCursor(query, columns, cursor);
      if (signal !== undefined) query.signal(signal);
      const result = (await query) as unknown as Record<string, unknown>[][];
      return result[0] ?? [];
    }
    const table = this.entityTables.find(
      (candidate) => resource.id === `entity:${candidate.meta.tableName}`,
    );
    if (!table) return stateInvalid('unknown entity resource');
    const projection = [ENVELOPE_COLUMN, ENVELOPE_SCHEME_COLUMN];
    const sql =
      `SELECT ${table.keysetColumns
        .map((column) => quoteIdentifier(column.column))
        .concat(projection.map(quoteIdentifier))
        .join(', ')} FROM ${quoteIdentifier(table.meta.tableName)} ` +
      `${
        cursor !== undefined
          ? `WHERE (${buildKeysetWhereSql(table.keysetColumns)}) `
          : ''
      }ORDER BY ${buildKeysetOrderBySql(table.keysetColumns)} LIMIT ${limit}`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    if (cursor !== undefined) {
      bindKeysetCursor(query, table.keysetColumns, cursor);
    }
    if (signal !== undefined) query.signal(signal);
    const result = (await query) as unknown as Record<string, unknown>[][];
    return result[0] ?? [];
  }

  /** Metadata-only verification page (contract I.7): no wrapped key bytes. */
  private async readVerificationPage(
    executor: YdbExecutor,
    resource: CursorResource,
    cursor: readonly unknown[] | undefined,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>[]> {
    if (!resource.id.startsWith('tek:')) {
      return this.readPage(executor, resource, cursor, limit, signal);
    }
    const descriptor = this.keyspaces.find(
      (candidate) => resource.id === `tek:${candidate.name}`,
    );
    if (!descriptor) return stateInvalid('unknown TEK resource');
    const columns = tekResourceColumns(descriptor);
    const conditions = [`${quoteIdentifier(TEK_VERSION_COLUMN)} > 0`];
    if (cursor !== undefined) {
      conditions.push(`(${buildKeysetWhereSql(columns)})`);
    }
    const sql =
      `SELECT ${columns
        .map((column) => quoteIdentifier(column.column))
        .concat([
          'tek_id',
          'status',
          'mek_provider_id',
          'mek_id',
          'mek_version',
        ])
        .join(', ')} ` +
      `FROM ${quoteIdentifier(descriptor.keysTable)} ` +
      `WHERE ${conditions.join(' AND ')} ` +
      `ORDER BY ${buildKeysetOrderBySql(columns)} LIMIT ${limit}`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    if (cursor !== undefined) bindKeysetCursor(query, columns, cursor);
    if (signal !== undefined) query.signal(signal);
    const result = (await query) as unknown as Record<string, unknown>[][];
    return result[0] ?? [];
  }

  private async rewrapTekRow(
    trx: YdbExecutor,
    resource: CursorResource,
    row: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const descriptor = this.keyspaces.find(
      (candidate) => resource.id === `tek:${candidate.name}`,
    );
    if (!descriptor) return stateInvalid('unknown TEK resource');
    const currentReference: YdbMasterKeyReference = {
      providerId: textOf(row.mek_provider_id),
      mekId: textOf(row.mek_id),
      mekVersion: textOf(row.mek_version),
    };
    if (sameMekReference(currentReference, this.target.reference)) {
      return false;
    }
    const oldProviderId = currentReference.providerId;
    const oldProvider = this.context.runtime.registry.master.get(oldProviderId);
    if (!oldProvider) {
      return fail(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `master provider "${oldProviderId}" of TEK ${String(row.tek_id)} is not registered`,
        { providerId: oldProviderId },
      );
    }
    const tenant = {
      name: descriptor.name,
      primaryKeyValue: encodeKeysetCheckpoint(
        descriptor.primaryKey.map((component) => ({
          column: component.property,
          type: component.type,
        })),
        descriptor.primaryKey.map((component) => row[component.property]),
      ),
    };
    const tekId = String(row.tek_id);
    const tekVersion = String(row[TEK_VERSION_COLUMN]);
    const dataProviderId = String(row.data_provider_id);
    const keyFormatId = String(row.key_format_id);
    const aad = encodeTekWrapBinding({
      keyspaceName: descriptor.name,
      tenantPrimaryKeyValue: tenant.primaryKeyValue,
      tekId,
      tekVersion,
      dataProviderId,
      keyFormatId,
    });
    const material = await oldProvider.unwrapKey({
      wrappedKey: toBytes(row.wrapped_key) ?? new Uint8Array(),
      mek: currentReference,
      aad,
      ...(signal !== undefined ? { signal } : {}),
    });
    try {
      const wrapped = await this.target.provider.wrapKey({
        keyMaterial: material,
        purpose: 'tek',
        child: { purpose: 'tek', tekId, tekVersion },
        tenant,
        dataProviderId,
        keyFormatId,
        aad,
        ...(signal !== undefined ? { signal } : {}),
      });
      assertWrappedReference(wrapped, this.target.reference, descriptor.name);
      await this.updateTekRow(trx, descriptor, row, wrapped, signal);
    } finally {
      zeroize(material);
    }
    return true;
  }

  private async updateTekRow(
    trx: YdbExecutor,
    descriptor: YdbTenantDescriptor,
    row: Record<string, unknown>,
    wrapped: {
      wrappedKey: Uint8Array;
      mek: { providerId: string; mekId: string; mekVersion: string };
      algorithmId?: string;
    },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const where = descriptor.primaryKey
      .map(
        (component, index) =>
          `${quoteIdentifier(component.property)} = $p${index}`,
      )
      .join(' AND ');
    const sql =
      `UPDATE ${quoteIdentifier(descriptor.keysTable)} SET wrapped_key = $wrapped_key, ` +
      `mek_provider_id = $mek_provider_id, mek_id = $mek_id, mek_version = $mek_version, ` +
      `wrap_algorithm_id = $wrap_algorithm_id ` +
      `WHERE ${where} AND ${quoteIdentifier(TEK_VERSION_COLUMN)} = $key_version ` +
      `AND wrapped_key = $wrapped_cas RETURNING ${quoteIdentifier(TEK_VERSION_COLUMN)}`;
    const query = trx([sql] as unknown as TemplateStringsArray);
    descriptor.primaryKey.forEach((component, index) => {
      query.parameter(
        `p${index}`,
        mapToYdb(component.type, row[component.property], component.property),
      );
    });
    query.parameter('wrapped_key', mapToYdb('Bytes', wrapped.wrappedKey));
    query.parameter(
      'mek_provider_id',
      mapToYdb('Utf8', wrapped.mek.providerId),
    );
    query.parameter('mek_id', mapToYdb('Utf8', wrapped.mek.mekId));
    query.parameter('mek_version', mapToYdb('Utf8', wrapped.mek.mekVersion));
    query.parameter(
      'wrap_algorithm_id',
      mapToYdb('Utf8', wrapped.algorithmId ?? null),
    );
    query.parameter(
      'key_version',
      mapToYdb('Int64', String(row[TEK_VERSION_COLUMN])),
    );
    query.parameter(
      'wrapped_cas',
      mapToYdb('Bytes', toBytes(row.wrapped_key) ?? new Uint8Array()),
    );
    if (signal !== undefined) query.signal(signal);
    const result = (await query) as unknown as Record<string, unknown>[][];
    if ((result[0] ?? []).length === 0) {
      fail(
        'ENCRYPTION_ROTATION_CONFLICT',
        `TEK row of "${descriptor.name}" changed concurrently`,
        { tenant: descriptor.name },
      );
    }
  }

  private async rewrapEntityRow(
    trx: YdbExecutor,
    resource: CursorResource,
    row: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const table = this.entityTables.find(
      (candidate) => resource.id === `entity:${candidate.meta.tableName}`,
    );
    if (!table) return stateInvalid('unknown entity resource');
    const stored = readEnvelopeRow(table, row);
    if (stored === undefined) return false;
    const eek = stored.envelope.eek;
    if (!eek) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `per-entity row of "${table.meta.tableName}" has no EEK`,
        { table: table.meta.tableName },
      );
    }
    if (eek.wrapping.kind !== 'mek') {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `per-entity EEK of "${table.meta.tableName}" is not MEK-wrapped`,
        { table: table.meta.tableName },
      );
    }
    if (sameMekReference(eek.wrapping.reference, this.target.reference)) {
      return false;
    }
    const pk = encodeKeysetCheckpoint(
      table.keysetColumns,
      table.keysetColumns.map((column) => row[column.column]),
    );
    const keyService = createEncryptionKeyService(trx, this.context.runtime);
    const providers = new Set(
      Object.values(stored.envelope.fields).map((entry) => entry.providerId),
    );
    if (providers.size > 1) {
      return fail(
        'ENCRYPTION_PROVIDER_INCOMPATIBLE',
        `per-entity EEK of "${table.meta.tableName}" is bound to more than one data provider`,
        { table: table.meta.tableName },
      );
    }
    const dataProviderId = [...providers][0];
    const material = await keyService.unwrapEek(
      eek,
      {
        entityName: table.entity.name,
        tableName: table.meta.tableName,
        primaryKeyValue: pk,
        ...(dataProviderId !== undefined ? { dataProviderId } : {}),
      },
      { ...(signal !== undefined ? { signal } : {}) },
    );
    try {
      const wrapped = await wrapEekUnderTargetMek({
        table,
        pk,
        eek,
        material,
        target: this.target.provider,
        reference: this.target.reference,
        dataProviderId,
        ...(signal !== undefined ? { signal } : {}),
      });
      assertWrappedReference(
        wrapped,
        this.target.reference,
        table.meta.tableName,
      );
      const envelope: YdbEnvelopeV1 = {
        ...stored.envelope,
        eek: {
          ...eek,
          wrappedKey: encodeBase64(wrapped.wrappedKey),
          wrapping: {
            kind: 'mek',
            reference: wrapped.mek,
            ...(wrapped.algorithmId !== undefined
              ? { algorithmId: wrapped.algorithmId }
              : {}),
          },
        },
      };
      await updateRotatedRow(trx, table, {
        pkValues: table.keysetColumns.map((column) => row[column.column]),
        oldEnvelopeBytes: stored.envelopeBytes,
        plan: {
          scheme: stored.scheme,
          envelopeBytes: encodeEnvelope(envelope),
          ciphertext: {},
        },
        ...(signal !== undefined ? { signal } : {}),
      });
    } finally {
      zeroize(material);
    }
    return true;
  }

  async verify(
    input: YdbJobVerificationInput,
  ): Promise<YdbJobVerificationResult> {
    const resources = this.resources();
    const resume = parseVerificationCursor(
      input.verificationCheckpoint,
      resources.map((resource) => resource.id),
    );
    let index = resume.index;
    let cursor =
      resume.pk !== undefined
        ? parseKeysetCheckpoint(resume.pk, resources[index].columns)
        : undefined;
    let checkedRows = 0;
    let okRows = 0;
    const issues: YdbEnvelopeVerificationIssue[] = [];
    let pages = 0;
    let legacyRows = 0;

    while (index < resources.length && pages < VERIFY_PAGE_BUDGET) {
      const resource = resources[index];
      const rows = await this.readVerificationPage(
        this.context.executor,
        resource,
        cursor,
        VERIFY_PAGE_SIZE,
        input.signal,
      );
      pages += 1;
      if (resource.id.startsWith('tek:')) {
        for (const row of rows) {
          checkedRows += 1;
          const pk = encodeKeysetCheckpoint(
            resource.columns,
            resource.columns.map((column) => row[column.column]),
          );
          const current: YdbMasterKeyReference = {
            providerId: textOf(row.mek_provider_id),
            mekId: textOf(row.mek_id),
            mekVersion: textOf(row.mek_version),
          };
          if (sameMekReference(current, this.target.reference)) {
            okRows += 1;
          } else {
            pushIssue(issues, {
              tableName: resource.id,
              pk,
              code: 'MEK_REFERENCE_MISMATCH',
              detail:
                'TEK row still references another MEK reference than the job target',
            });
          }
        }
      } else {
        const table = this.entityTables.find(
          (candidate) => resource.id === `entity:${candidate.meta.tableName}`,
        );
        if (!table) return stateInvalid('unknown entity resource');
        for (const row of rows) {
          const pk = encodeKeysetCheckpoint(
            table.keysetColumns,
            table.keysetColumns.map((column) => row[column.column]),
          );
          checkedRows += 1;
          const scheme =
            typeof row[ENVELOPE_SCHEME_COLUMN] === 'string'
              ? row[ENVELOPE_SCHEME_COLUMN]
              : null;
          const bytes = toBytes(row[ENVELOPE_COLUMN]);
          if (bytes === null && scheme === null) {
            legacyRows += 1;
            continue;
          }
          const checked = checkEnvelopeRow({
            tableName: table.meta.tableName,
            pk,
            scheme,
            envelopeBytes: bytes,
            expectation: {
              mode: 'per-entity',
              mek: this.target.reference,
              requireEnvelope: false,
            },
            encryptedFields: table.encryptedFields,
          });
          if (checked.issues.length === 0) okRows += 1;
          for (const issue of checked.issues) pushIssue(issues, issue);
        }
      }
      if (rows.length < VERIFY_PAGE_SIZE) {
        index += 1;
        cursor = undefined;
      } else {
        const last = rows[rows.length - 1];
        cursor = resource.columns.map((column) => last[column.column]);
      }
    }

    const coverageLimitations: string[] = [
      'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
      'Tables not registered in the encryption configuration are outside this proof.',
    ];
    if (legacyRows > 0) {
      coverageLimitations.push(
        `${legacyRows} legacy row(s) without an envelope were outside the MEK rewrap.`,
      );
    }
    const complete = index >= resources.length;
    return {
      checkedRows,
      okRows,
      issues,
      coverageLimitations,
      complete,
      ...(!complete
        ? {
            checkpoint: JSON.stringify({
              nextTable: resources[index].id,
              ...(cursor !== undefined
                ? {
                    pk: encodeKeysetCheckpoint(
                      resources[index].columns,
                      cursor,
                    ),
                  }
                : {}),
            }),
          }
        : {}),
    };
  }
}

interface MasterWrapResult {
  wrappedKey: Uint8Array;
  mek: { providerId: string; mekId: string; mekVersion: string };
  algorithmId?: string;
}

/** Wraps one EEK under the target MEK with the exact D.4 binding. */
async function wrapEekUnderTargetMek(input: {
  table: RotationTable;
  pk: string;
  eek: YdbEnvelopeEek;
  material: Uint8Array;
  target: YdbMasterKeyProvider;
  /** Exact destination reference bound into the wrap AAD. */
  reference: YdbMasterKeyReference;
  dataProviderId: string | undefined;
  signal?: AbortSignal;
}): Promise<MasterWrapResult> {
  if (input.dataProviderId === undefined) {
    return fail(
      'ENCRYPTION_ENVELOPE_INVALID',
      `per-entity EEK of "${input.table.meta.tableName}" has no field provider to rebuild its binding`,
    );
  }
  if (input.target.providerId !== input.reference.providerId) {
    return fail(
      'ENCRYPTION_PROVIDER_INCOMPATIBLE',
      `target master provider does not match the pinned destination reference`,
      { providerId: input.reference.providerId },
    );
  }
  return input.target.wrapKey({
    keyMaterial: input.material,
    purpose: 'eek',
    child: {
      purpose: 'eek',
      eekId: input.eek.id,
      eekVersion: input.eek.version,
    },
    entity: {
      entityName: input.table.entity.name,
      tableName: input.table.meta.tableName,
      primaryKeyValue: input.pk,
    },
    dataProviderId: input.dataProviderId,
    keyFormatId: input.eek.keyFormatId,
    aad: encodeEekWrapBinding({
      tableName: input.table.meta.tableName,
      entityName: input.table.entity.name,
      primaryKeyValue: input.pk,
      eekId: input.eek.id,
      eekVersion: input.eek.version,
      parent: { kind: 'mek', reference: input.reference },
      dataProviderId: input.dataProviderId,
      keyFormatId: input.eek.keyFormatId,
    }),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
}

/**
 * Rejects a wrap whose returned MEK reference differs from the one bound into
 * its AAD: such bytes would be unreadable after commit (the exact version is
 * an AAD component), so the batch aborts before writing.
 */
function assertWrappedReference(
  wrapped: { mek: YdbMasterKeyReference },
  expected: YdbMasterKeyReference,
  resource: string,
): void {
  if (!sameMekReference(wrapped.mek, expected)) {
    fail(
      'ENCRYPTION_ROTATION_CONFLICT',
      `wrapped key of "${resource}" does not match the pinned destination MEK ` +
        'reference; the provider changed its primary version between discovery and ' +
        'the batch, so the bytes would not match their AAD',
      { resource },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// rotateEek
// ─────────────────────────────────────────────────────────────────────────────

interface PersistedEek {
  entry: YdbEnvelopeEek;
  dataProviderId?: string;
}

class EekRotationStrategy implements YdbEncryptionStrategy<YdbRotateEekInput> {
  async prepareJob(
    request: YdbEncryptionStrategyRequest<YdbRotateEekInput>,
  ): Promise<YdbEncryptionStrategyJobPreparation> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const table = env.tableFor(request.input.entity);
    if (!table.enrolled || table.config.mode === 'legacy') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `entity "${table.entity.name}" has no EEK to rotate`,
        { entity: table.entity.name },
      );
    }
    if (table.config.mode === 'per-tenant') {
      return fail(
        'ENCRYPTION_MODE_INVALID',
        `mode "per-tenant" on ${table.entity.name} encrypts with the TEK and has no EEK to rotate`,
        { entity: table.entity.name },
      );
    }
    const pk = resolveEntityPk(table, request.input.pk);
    const row = await loadRowByPk(request.trx, table, pk);
    if (!row) {
      return stateInvalid(
        `rotateEek target row ${pk} of "${table.meta.tableName}" was not found`,
      );
    }
    const stored = readEnvelopeRow(table, row);
    if (stored === undefined || !stored.envelope.eek) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `rotateEek target row of "${table.meta.tableName}" has no envelope EEK`,
        { table: table.meta.tableName },
      );
    }
    const rawTenant =
      table.config.mode === 'full' ? env.rawTenant(table, row) : undefined;
    const keyService = createEncryptionKeyService(request.trx, context.runtime);
    const signal = request.input.signal;
    let created;
    if (table.config.mode === 'full') {
      if (!rawTenant) {
        return fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `full-mode rotation of "${table.entity.name}" requires the row tenant tuple`,
          { entity: table.entity.name },
        );
      }
      const descriptor = env.descriptor(rawTenant.name);
      const current = await keyService.prepareCurrentTekForWrite(
        descriptor,
        {
          name: rawTenant.name,
          primaryKeyValue: rawTenant.primaryKeyValue,
        },
        { ...(signal !== undefined ? { signal } : {}) },
      );
      try {
        created = await keyService.createEekForWrite({
          config: table.config,
          entityName: table.entity.name,
          tableName: table.meta.tableName,
          entityPk: pk,
          tenant: {
            name: rawTenant.name,
            primaryKeyValue: rawTenant.primaryKeyValue,
          },
          tek: {
            reference: current.reference,
            material: current.material,
            keyFormatId: current.row.keyFormatId,
          },
          eekLifetime: table.config.eekLifetime,
          ...(signal !== undefined ? { signal } : {}),
        });
      } finally {
        zeroize(current.material);
      }
    } else {
      created = await keyService.createEekForWrite({
        config: table.config,
        entityName: table.entity.name,
        tableName: table.meta.tableName,
        entityPk: pk,
        eekLifetime: table.config.eekLifetime,
        ...(signal !== undefined ? { signal } : {}),
      });
    }
    zeroize(created.material);
    return {
      targetRef: {
        eekId: created.reference.eekId,
        eekVersion: created.reference.eekVersion,
        eekEntry: {
          id: created.reference.eekId,
          version: created.reference.eekVersion,
          keyFormatId: created.keyFormatId,
          wrappedKey: encodeBase64(created.wrappedKey),
          wrapping: created.wrapping,
        },
        dataProviderId: created.reference.providerId,
        ...(rawTenant !== undefined
          ? {
              tenant: {
                name: rawTenant.name,
                primaryKeyValue: rawTenant.primaryKeyValue,
              },
            }
          : {}),
      },
      manifest: {
        eekId: created.reference.eekId,
        escrow: effectiveEscrowManifest(
          request.input.escrow,
          request.context.defaultEscrow,
        ),
      },
    };
  }

  createHandler(
    request: YdbEncryptionStrategyExecutionRequest<YdbRotateEekInput>,
  ): Promise<YdbEncryptionStrategyPlan> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const job = request.job;
    const target = readJobTarget(job);
    const table = env.tableFor(targetString(target, 'tableName', job));
    const pk = targetString(target, 'pk', job);
    parseKeysetCheckpoint(pk, table.keysetColumns);
    const persisted = readPersistedEek(target, job);
    const handler = new EekRotationHandler({
      context,
      job,
      table,
      pk,
      persisted,
      ...(request.input?.escrow !== undefined
        ? { escrowInput: request.input.escrow }
        : {}),
    });
    return Promise.resolve({
      checkpointColumns: table.keysetColumns,
      handler,
      finalize: () => handler.close(),
    });
  }
}

class EekRotationHandler implements YdbJobRunHandler {
  private readonly context: RotationContext;
  private readonly job: YdbEncryptionJobRow;
  private readonly table: RotationTable;
  private readonly pk: string;
  private readonly persisted: PersistedEek;
  private readonly escrowInput?: YdbEscrowOptions;
  private escrow?: EscrowRuntime;

  constructor(input: {
    context: RotationContext;
    job: YdbEncryptionJobRow;
    table: RotationTable;
    pk: string;
    persisted: PersistedEek;
    escrowInput?: YdbEscrowOptions;
  }) {
    this.context = input.context;
    this.job = input.job;
    this.table = input.table;
    this.pk = input.pk;
    this.persisted = input.persisted;
    this.escrowInput = input.escrowInput;
  }

  async runBatch(input: YdbJobBatchRunInput): Promise<YdbJobBatchOutcome> {
    const row = await loadRowByPk(input.trx, this.table, this.pk);
    if (!row) {
      return stateInvalid(
        `rotateEek target row ${this.pk} of "${this.table.meta.tableName}" was not found`,
      );
    }
    const stored = readEnvelopeRow(this.table, row);
    if (stored === undefined) {
      return fail(
        'ENCRYPTION_ENVELOPE_INVALID',
        `rotateEek target row of "${this.table.meta.tableName}" has no envelope`,
        { table: this.table.meta.tableName },
      );
    }
    const current = stored.envelope.eek;
    if (
      current?.id === this.persisted.entry.id &&
      current.version === this.persisted.entry.version
    ) {
      return { done: true, checkpoint: this.pk };
    }

    const rawTenant =
      this.table.config.mode === 'full'
        ? new RotationEnvironment(this.context).rawTenant(this.table, row)
        : undefined;
    const persistedTenant = this.persistedTenant();
    if (
      rawTenant !== undefined &&
      persistedTenant !== undefined &&
      rawTenant.primaryKeyValue !== persistedTenant
    ) {
      return fail(
        'ENCRYPTION_TENANT_BINDING_MISMATCH',
        `rotateEek target row of "${this.table.meta.tableName}" changed tenant`,
        { table: this.table.meta.tableName },
      );
    }

    const keyService = createEncryptionKeyService(
      input.trx,
      this.context.runtime,
    );
    const reader = createEnvelopeReaderFor(this.table, keyService);
    await reader.decryptRow(row, {
      includeLazy: true,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    const fullPlaintext: Record<string, string | null> = {};
    for (const field of this.table.encryptedFields) {
      const value = row[field];
      fullPlaintext[field] =
        value === undefined || value === null ? null : (value as string);
    }

    const escrow = await this.escrowRuntime();
    if (escrow !== undefined) {
      const record = retiredRecordOf(this.table, this.pk, stored.envelope);
      if (record !== undefined) {
        await writeEscrowRecord(this.context, escrow, record, input.signal);
        // The retired EEK must be durable before the replacement commits.
        await flushEscrowSink(escrow.sink);
      }
    }

    const eekMaterial = await keyService.unwrapEek(
      this.persisted.entry,
      {
        entityName: this.table.entity.name,
        tableName: this.table.meta.tableName,
        primaryKeyValue: this.pk,
        ...(rawTenant !== undefined
          ? {
              tenant: {
                name: rawTenant.name,
                primaryKeyValue: rawTenant.primaryKeyValue,
              },
            }
          : {}),
        ...(this.table.config.mode === 'per-entity'
          ? { dataProviderId: this.persisted.dataProviderId }
          : {}),
      },
      { ...(input.signal !== undefined ? { signal: input.signal } : {}) },
    );
    try {
      const writer = createEnvelopeWriterFor(this.table, keyService);
      const plan = await writer.prepareRotation({
        entityPkValue: this.pk,
        strategy: 'reencrypt-data',
        source: row,
        ...(rawTenant !== undefined
          ? {
              tenant: {
                name: rawTenant.name,
                primaryKeyValue: rawTenant.primaryKeyValue,
              },
            }
          : {}),
        stored: buildStoredState(
          this.pk,
          stored.scheme,
          stored.envelope,
          stored.envelopeBytes,
          rawTenant?.primaryKeyValue,
        ),
        fullPlaintext,
        eek: { entry: this.persisted.entry, material: eekMaterial },
        ...(this.persisted.entry.wrapping.kind === 'tek'
          ? { tek: this.persisted.entry.wrapping.reference }
          : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      await updateRotatedRow(input.trx, this.table, {
        pkValues: parseKeysetCheckpoint(this.pk, this.table.keysetColumns),
        oldEnvelopeBytes: stored.envelopeBytes,
        plan,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
    } finally {
      zeroize(eekMaterial);
    }
    return { done: true, checkpoint: this.pk, rowsProcessed: 1 };
  }

  private persistedTenant(): string | undefined {
    const target = readJobTarget(this.job);
    const tenant = target.tenant;
    if (
      tenant === null ||
      typeof tenant !== 'object' ||
      Array.isArray(tenant)
    ) {
      return undefined;
    }
    const value = (tenant as { primaryKeyValue?: unknown }).primaryKeyValue;
    return typeof value === 'string' ? value : undefined;
  }

  private async escrowRuntime(): Promise<EscrowRuntime | undefined> {
    if (this.escrow === undefined) {
      const escrow = await resolveEscrow(
        this.job,
        this.escrowInput,
        this.context.defaultEscrow,
      );
      if (escrow?.rewrapWith !== undefined) {
        resolveArchivalProvider(this.context, escrow.rewrapWith);
      }
      this.escrow = escrow;
    }
    return this.escrow;
  }

  async close(): Promise<void> {
    const escrow = this.escrow;
    if (escrow === undefined) return;
    try {
      await flushEscrowSink(escrow.sink);
    } finally {
      await closeEscrowSink(escrow.sink);
    }
  }

  async verify(
    input: YdbJobVerificationInput,
  ): Promise<YdbJobVerificationResult> {
    const row = await loadVerificationRowByPk(
      this.context.executor,
      this.table,
      this.pk,
    );
    const issues: YdbEnvelopeVerificationIssue[] = [];
    let checkedRows = 0;
    let okRows = 0;
    if (!row) {
      issues.push({
        tableName: this.table.meta.tableName,
        pk: this.pk,
        code: 'TARGET_ROW_MISSING',
        detail: 'job target row was not found',
      });
    } else {
      checkedRows = 1;
      const checked = checkEnvelopeRow({
        tableName: this.table.meta.tableName,
        pk: this.pk,
        scheme:
          typeof row[ENVELOPE_SCHEME_COLUMN] === 'string'
            ? row[ENVELOPE_SCHEME_COLUMN]
            : null,
        envelopeBytes: toBytes(row[ENVELOPE_COLUMN]),
        expectation: {
          mode: this.table.config.mode as 'full' | 'per-entity',
          eekId: this.persisted.entry.id,
          eekVersion: this.persisted.entry.version,
        },
        encryptedFields: this.table.encryptedFields,
      });
      if (checked.issues.length === 0) {
        okRows = 1;
      } else {
        issues.push(...checked.issues);
      }
    }
    void input;
    return {
      checkedRows,
      okRows,
      issues,
      coverageLimitations: [
        'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
        'Tables not registered in the encryption configuration are outside this proof.',
      ],
      complete: true,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// moveTenant
// ─────────────────────────────────────────────────────────────────────────────

interface MovePair {
  from: YdbTenantIdentity;
  to: YdbTenantIdentity;
}

class TenantMoveStrategy implements YdbEncryptionStrategy<YdbMoveTenantInput> {
  constructor(
    private readonly moveEngineFactory: YdbRotationMoveEngineFactory = (
      entity,
      trx,
      signal,
    ) =>
      getOrCreateRepository(entity).createTenantMoveRows({
        executor: trx,
        trx,
        signal,
      }),
  ) {}

  prepareJob(
    request: YdbEncryptionStrategyRequest<YdbMoveTenantInput>,
  ): YdbEncryptionStrategyJobPreparation {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const table = env.tableFor(request.input.entity);
    const binding = table.config.tenantBinding;
    if (!binding) {
      return fail(
        'ENCRYPTION_TENANT_REQUIRED',
        `entity "${table.entity.name}" has no tenant binding`,
        { entity: table.entity.name },
      );
    }
    const check = (input: YdbTenantIdentityInput): YdbTenantIdentity =>
      env.resolveTenant(binding.descriptor, input);
    const input = request.input;
    if (input.pairs !== undefined) {
      if (!Array.isArray(input.pairs)) {
        return stateInvalid(
          'moveTenant pairs must be a bounded list so the destination scope can be ' +
            'persisted for verification; stream the pages from the caller instead',
        );
      }
      const pairs = input.pairs;
      if (pairs.length === 0) {
        return stateInvalid('moveTenant pairs must not be empty');
      }
      for (const pair of pairs) {
        const from = check(pair.from);
        const to = check(pair.to);
        if (from.name !== to.name) {
          return fail(
            'ENCRYPTION_TENANT_BINDING_MISMATCH',
            `tenant move on ${table.entity.name} cannot cross keyspaces`,
            { entity: table.entity.name },
          );
        }
      }
      return {};
    }
    if (input.from === undefined || input.to === undefined) {
      return stateInvalid(
        'moveTenant requires both from and to for a single move',
      );
    }
    const from = check(input.from);
    const to = check(input.to);
    if (from.name !== to.name) {
      return fail(
        'ENCRYPTION_TENANT_BINDING_MISMATCH',
        `tenant move on ${table.entity.name} cannot cross keyspaces`,
        { entity: table.entity.name },
      );
    }
    return {};
  }

  createHandler(
    request: YdbEncryptionStrategyExecutionRequest<YdbMoveTenantInput>,
  ): Promise<YdbEncryptionStrategyPlan> {
    const context = request.context;
    const env = new RotationEnvironment(context);
    const job = request.job;
    const target = readJobTarget(job);
    const table = env.tableFor(targetString(target, 'tableName', job));
    if (!table.config.tenantBinding) {
      return Promise.resolve(
        fail(
          'ENCRYPTION_TENANT_REQUIRED',
          `entity "${table.entity.name}" has no tenant binding`,
          { entity: table.entity.name },
        ),
      );
    }
    const pairs = readMovePairs(target, job.jobId, table);
    if (pairs === 'stream') {
      return Promise.resolve(
        stateInvalid(
          `job "${job.jobId}" persisted a streamed pair source and cannot be resumed`,
        ),
      );
    }
    const handler = new TenantMoveJobHandler({
      context,
      job,
      table,
      pairs,
      moveEngineFactory: this.moveEngineFactory,
    });
    return Promise.resolve({
      checkpointColumns: [MOVE_PAIR_COLUMN, MOVE_KEY_COLUMN],
      handler,
    });
  }
}

class TenantMoveJobHandler implements YdbJobRunHandler {
  private readonly context: RotationContext;
  private readonly table: RotationTable;
  private readonly pairs: MovePair[];
  private readonly moveEngineFactory: YdbRotationMoveEngineFactory;

  constructor(input: {
    context: RotationContext;
    job: YdbEncryptionJobRow;
    table: RotationTable;
    pairs: MovePair[];
    moveEngineFactory: YdbRotationMoveEngineFactory;
  }) {
    this.context = input.context;
    this.table = input.table;
    this.pairs = input.pairs;
    this.moveEngineFactory = input.moveEngineFactory;
  }

  async runBatch(input: YdbJobBatchRunInput): Promise<YdbJobBatchOutcome> {
    const cursor = parseMoveCursor(input.checkpoint);
    const pairIndex = cursor.pair;
    if (pairIndex >= this.pairs.length) {
      return {
        done: true,
        ...(input.checkpoint !== undefined
          ? { checkpoint: input.checkpoint }
          : {}),
      };
    }
    const pair = this.pairs[pairIndex];
    const engine = this.moveEngineFactory(
      this.table.entity,
      input.trx,
      input.signal,
    );
    const result = await engine.run({
      from: pair.from,
      to: pair.to,
      batchSize: input.batchSize,
      maxPages: 1,
      signal: input.signal,
      ...(cursor.lastKey !== undefined
        ? {
            fromCheckpoint: {
              from: pair.from,
              to: pair.to,
              lastKey: cursor.lastKey,
              done: false,
            },
          }
        : {}),
    });
    const pairResult = result.pairs[0];
    if (!pairResult) {
      return stateInvalid('tenant move produced no pair result');
    }
    const moved = pairResult.moved;
    if (pairResult.done) {
      const nextIndex = pairIndex + 1;
      if (nextIndex >= this.pairs.length) {
        return {
          done: true,
          checkpoint: encodeMoveCursor(nextIndex, undefined),
          ...(moved > 0 ? { rowsProcessed: moved } : {}),
        };
      }
      return {
        done: false,
        checkpoint: encodeMoveCursor(nextIndex, undefined),
        rowsProcessed: moved,
      };
    }
    if (pairResult.lastKey === undefined) {
      return stateInvalid(
        'tenant move page is incomplete but reported no resume key',
      );
    }
    return {
      done: false,
      checkpoint: encodeMoveCursor(pairIndex, pairResult.lastKey),
      rowsProcessed: moved,
    };
  }

  async verify(
    input: YdbJobVerificationInput,
  ): Promise<YdbJobVerificationResult> {
    const resume = parseMoveVerificationCursor(input.verificationCheckpoint);
    const binding = this.table.config.tenantBinding!;
    let pairIndex = resume.pair;
    let cursor =
      resume.pk !== undefined
        ? parseKeysetCheckpoint(resume.pk, this.table.keysetColumns)
        : undefined;
    let checkedRows = 0;
    let okRows = 0;
    const issues: YdbEnvelopeVerificationIssue[] = [];
    let pages = 0;
    let legacyRows = 0;
    const mode = this.table.config.mode as 'full' | 'per-tenant' | 'per-entity';

    while (pairIndex < this.pairs.length && pages < VERIFY_PAGE_BUDGET) {
      const pair = this.pairs[pairIndex];
      const destination = parseKeysetCheckpoint(
        pair.to.primaryKeyValue,
        binding.columns.map((column) => ({
          column: column.property,
          type: column.type,
        })),
      );
      const rows = await selectVerificationPage(
        this.context.executor,
        this.table,
        {
          tenantValues: destination,
          ...(cursor !== undefined ? { cursor } : {}),
          limit: VERIFY_PAGE_SIZE,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        },
      );
      pages += 1;
      for (const row of rows) {
        const pk = encodeKeysetCheckpoint(
          this.table.keysetColumns,
          this.table.keysetColumns.map((column) => row[column.column]),
        );
        checkedRows += 1;
        const scheme =
          typeof row[ENVELOPE_SCHEME_COLUMN] === 'string'
            ? row[ENVELOPE_SCHEME_COLUMN]
            : null;
        const bytes = toBytes(row[ENVELOPE_COLUMN]);
        if (bytes === null && scheme === null) {
          legacyRows += 1;
          continue;
        }
        const checked = checkEnvelopeRow({
          tableName: this.table.meta.tableName,
          pk,
          scheme,
          envelopeBytes: bytes,
          expectation: { mode, requireEnvelope: false },
          encryptedFields: this.table.encryptedFields,
        });
        let rowOk = checked.issues.length === 0;
        for (const issue of checked.issues) pushIssue(issues, issue);
        if (rowOk && checked.envelope !== undefined) {
          const envelopeTenant = checked.envelope.tenant;
          if (
            envelopeTenant === undefined ||
            envelopeTenant.name !== binding.descriptor.name ||
            envelopeTenant.primaryKeyValue !== pair.to.primaryKeyValue
          ) {
            rowOk = false;
            pushIssue(issues, {
              tableName: this.table.meta.tableName,
              pk,
              code: 'TENANT_MISMATCH',
              detail:
                'envelope tenant does not match the move destination tenant',
            });
          }
        }
        if (rowOk) okRows += 1;
      }
      if (rows.length < VERIFY_PAGE_SIZE) {
        pairIndex += 1;
        cursor = undefined;
      } else {
        const last = rows[rows.length - 1];
        cursor = this.table.keysetColumns.map((column) => last[column.column]);
      }
    }

    const coverageLimitations: string[] = [
      'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
      'Only destination tenants of this job are scanned; rows of other tenants are outside this proof.',
    ];
    if (legacyRows > 0) {
      coverageLimitations.push(
        `${legacyRows} legacy row(s) without an envelope were not moved.`,
      );
    }
    const complete = pairIndex >= this.pairs.length;
    return {
      checkedRows,
      okRows,
      issues,
      coverageLimitations,
      complete,
      ...(!complete
        ? {
            checkpoint: JSON.stringify({
              pair: pairIndex,
              ...(cursor !== undefined
                ? {
                    pk: encodeKeysetCheckpoint(
                      this.table.keysetColumns,
                      cursor,
                    ),
                  }
                : {}),
            }),
          }
        : {}),
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared target/cursor parsing
// ─────────────────────────────────────────────────────────────────────────────

function readTargetTenant(
  target: Record<string, unknown>,
  job: YdbEncryptionJobRow,
  descriptor: YdbTenantDescriptor,
): { name: string; primaryKeyValue: string; values: unknown[] } {
  const value = target.tenant;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return stateInvalid(
      `job "${job.jobId}" target is missing the tenant identity`,
    );
  }
  const record = value as { name?: unknown; primaryKeyValue?: unknown };
  if (
    typeof record.name !== 'string' ||
    typeof record.primaryKeyValue !== 'string'
  ) {
    return stateInvalid(
      `job "${job.jobId}" target tenant needs name and primaryKeyValue`,
    );
  }
  if (record.name !== descriptor.name) {
    return stateInvalid(
      `job "${job.jobId}" target tenant keyspace "${record.name}" does not match ` +
        `"${descriptor.name}"`,
    );
  }
  const columns = descriptor.primaryKey.map((component) => ({
    column: component.property,
    type: component.type,
  }));
  const values = parseKeysetCheckpoint(record.primaryKeyValue, columns);
  return {
    name: record.name,
    primaryKeyValue: record.primaryKeyValue,
    values,
  };
}

function parseVerificationCursor(
  checkpoint: string | undefined,
  resources: readonly string[],
): { index: number; pk?: string } {
  if (checkpoint === undefined) return { index: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(checkpoint);
  } catch {
    return stateInvalid('verification checkpoint is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return stateInvalid('verification checkpoint must be an object');
  }
  const value = parsed as { nextTable?: unknown; pk?: unknown };
  if (typeof value.nextTable !== 'string') {
    return stateInvalid('verification checkpoint is missing "nextTable"');
  }
  const index = resources.indexOf(value.nextTable);
  if (index < 0) {
    return stateInvalid(
      `verification checkpoint references unknown relation "${value.nextTable}"`,
    );
  }
  if (value.pk === undefined) return { index };
  if (typeof value.pk !== 'string') {
    return stateInvalid('verification checkpoint "pk" must be a string');
  }
  return { index, pk: value.pk };
}

function resolveEntityPk(
  table: RotationTable,
  pk: Record<string, unknown> | string,
): string {
  if (typeof pk === 'string') {
    parseKeysetCheckpoint(pk, table.keysetColumns);
    return pk;
  }
  const values = table.keysetColumns.map((column) => pk[column.column]);
  if (values.some((value) => value === undefined || value === null)) {
    return stateInvalid(`primary key of "${table.entity.name}" is incomplete`);
  }
  return encodeKeysetCheckpoint(table.keysetColumns, values);
}

async function loadRowByPk(
  executor: YdbExecutor,
  table: RotationTable,
  pk: string,
): Promise<Record<string, unknown> | null> {
  const values = parseKeysetCheckpoint(pk, table.keysetColumns);
  const projection = rotationProjection(table);
  const where = table.keysetColumns
    .map((column, index) => `${quoteIdentifier(column.column)} = $k${index}`)
    .join(' AND ');
  const sql =
    `SELECT ${table.keysetColumns
      .map((column) => quoteIdentifier(column.column))
      .concat(projection.map(quoteIdentifier))
      .join(', ')} FROM ${quoteIdentifier(table.meta.tableName)} ` +
    `WHERE ${where} LIMIT 1`;
  const query = executor([sql] as unknown as TemplateStringsArray);
  table.keysetColumns.forEach((column, index) => {
    query.parameter(
      `k${index}`,
      mapToYdb(column.type, values[index], column.column),
    );
  });
  const result = (await query) as unknown as Record<string, unknown>[][];
  return (result[0] ?? [])[0] ?? null;
}

/** Metadata-only single-row read used by rotateEek completion verification. */
async function loadVerificationRowByPk(
  executor: YdbExecutor,
  table: RotationTable,
  pk: string,
): Promise<Record<string, unknown> | null> {
  const values = parseKeysetCheckpoint(pk, table.keysetColumns);
  const projection = verificationProjection(table);
  const where = table.keysetColumns
    .map((column, index) => `${quoteIdentifier(column.column)} = $k${index}`)
    .join(' AND ');
  const sql =
    `SELECT ${table.keysetColumns
      .map((column) => quoteIdentifier(column.column))
      .concat(projection.map(quoteIdentifier))
      .join(', ')} FROM ${quoteIdentifier(table.meta.tableName)} ` +
    `WHERE ${where} LIMIT 1`;
  const query = executor([sql] as unknown as TemplateStringsArray);
  table.keysetColumns.forEach((column, index) => {
    query.parameter(
      `k${index}`,
      mapToYdb(column.type, values[index], column.column),
    );
  });
  const result = (await query) as unknown as Record<string, unknown>[][];
  return (result[0] ?? [])[0] ?? null;
}

function readPersistedEek(
  target: Record<string, unknown>,
  job: YdbEncryptionJobRow,
): PersistedEek {
  const entry = target.eekEntry;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return stateInvalid(
      `job "${job.jobId}" target is missing the prepared EEK`,
    );
  }
  const record = entry as Record<string, unknown>;
  const { id, version, keyFormatId, wrappedKey, wrapping } = record;
  if (
    typeof id !== 'string' ||
    typeof version !== 'string' ||
    typeof keyFormatId !== 'string' ||
    typeof wrappedKey !== 'string' ||
    wrapping === null ||
    typeof wrapping !== 'object' ||
    Array.isArray(wrapping)
  ) {
    return stateInvalid(`job "${job.jobId}" target prepared EEK is malformed`);
  }
  const dataProviderId =
    typeof target.dataProviderId === 'string'
      ? target.dataProviderId
      : undefined;
  return {
    entry: {
      id,
      version,
      keyFormatId,
      wrappedKey,
      wrapping: wrapping as YdbEnvelopeEek['wrapping'],
    },
    ...(dataProviderId !== undefined ? { dataProviderId } : {}),
  };
}

function readMovePairs(
  target: Record<string, unknown>,
  jobId: string,
  table: RotationTable,
): MovePair[] | 'stream' {
  const binding = table.config.tenantBinding;
  if (!binding) {
    return fail(
      'ENCRYPTION_TENANT_REQUIRED',
      `entity "${table.entity.name}" has no tenant binding`,
      { entity: table.entity.name },
    );
  }
  if (target.pairs === 'stream') return 'stream';
  const identity = (value: unknown): YdbTenantIdentity => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return stateInvalid(`job "${jobId}" pair identity must be an object`);
    }
    const record = value as { name?: unknown; primaryKeyValue?: unknown };
    if (
      typeof record.name !== 'string' ||
      typeof record.primaryKeyValue !== 'string'
    ) {
      return stateInvalid(
        `job "${jobId}" pair identity needs name and primaryKeyValue`,
      );
    }
    if (record.name !== binding.descriptor.name) {
      return fail(
        'ENCRYPTION_TENANT_BINDING_MISMATCH',
        `job "${jobId}" pair tenant keyspace "${record.name}" does not match ` +
          `"${binding.descriptor.name}"`,
        { keyspace: binding.descriptor.name },
      );
    }
    parseKeysetCheckpoint(
      record.primaryKeyValue,
      binding.columns.map((column) => ({
        column: column.property,
        type: column.type,
      })),
    );
    return { name: record.name, primaryKeyValue: record.primaryKeyValue };
  };
  if (Array.isArray(target.pairs)) {
    return target.pairs.map((pair) => {
      if (pair === null || typeof pair !== 'object' || Array.isArray(pair)) {
        return stateInvalid(`job "${jobId}" pair must be an object`);
      }
      const record = pair as { from?: unknown; to?: unknown };
      return { from: identity(record.from), to: identity(record.to) };
    });
  }
  return [{ from: identity(target.from), to: identity(target.to) }];
}

function encodeMoveCursor(pair: number, lastKey: string | undefined): string {
  return encodeKeysetCheckpoint(
    [MOVE_PAIR_COLUMN, MOVE_KEY_COLUMN],
    [pair, lastKey ?? ''],
  );
}

function parseMoveCursor(checkpoint: string | undefined): {
  pair: number;
  lastKey?: string;
} {
  if (checkpoint === undefined) return { pair: 0 };
  const [rawPair, lastKey] = parseKeysetCheckpoint(checkpoint, [
    MOVE_PAIR_COLUMN,
    MOVE_KEY_COLUMN,
  ]) as [string, string];
  const pair = Number(rawPair);
  if (!Number.isSafeInteger(pair) || pair < 0) {
    return stateInvalid('tenant move checkpoint has an invalid pair index');
  }
  return {
    pair,
    ...(lastKey.length > 0 ? { lastKey } : {}),
  };
}

function parseMoveVerificationCursor(checkpoint: string | undefined): {
  pair: number;
  pk?: string;
} {
  if (checkpoint === undefined) return { pair: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(checkpoint);
  } catch {
    return stateInvalid(
      'tenant move verification checkpoint is not valid JSON',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return stateInvalid(
      'tenant move verification checkpoint must be an object',
    );
  }
  const value = parsed as { pair?: unknown; pk?: unknown };
  if (
    typeof value.pair !== 'number' ||
    !Number.isSafeInteger(value.pair) ||
    value.pair < 0
  ) {
    return stateInvalid(
      'tenant move verification checkpoint is missing a pair index',
    );
  }
  if (value.pk === undefined) return { pair: value.pair };
  if (typeof value.pk !== 'string') {
    return stateInvalid(
      'tenant move verification checkpoint "pk" must be a string',
    );
  }
  return { pair: value.pair, pk: value.pk };
}

function pushIssue(
  issues: YdbEnvelopeVerificationIssue[],
  issue: YdbEnvelopeVerificationIssue,
): void {
  if (issues.length >= MAX_VERIFICATION_ISSUES) return;
  issues.push(issue);
}

// ─────────────────────────────────────────────────────────────────────────────
// Factory
// ─────────────────────────────────────────────────────────────────────────────

/** Move engine surface the tenant-move strategy drives (one page per call). */
export interface YdbRotationMoveEngine {
  run(
    input: Parameters<YdbTenantMoveRows['run']>[0],
  ): ReturnType<YdbTenantMoveRows['run']>;
}

/** Builds the per-batch tenant-move engine bound to that batch transaction. */
export type YdbRotationMoveEngineFactory = (
  entity: typeof YdbBaseEntity,
  trx: YdbExecutor,
  signal: AbortSignal | undefined,
) => YdbRotationMoveEngine;

/** Optional strategy overrides (integration layers and tests). */
export interface YdbRotationStrategyOptions {
  /** Default: `getOrCreateRepository(entity).createTenantMoveRows(...)`. */
  moveEngineFactory?: YdbRotationMoveEngineFactory;
}

/**
 * Built-in `YdbEncryptionRotationStrategies`. `createEncryptionManager` installs
 * them by default, so a standalone/NestJS manager can run rotation and tenant
 * move jobs without additional wiring.
 */
export function createEncryptionRotationStrategies(
  options: YdbRotationStrategyOptions = {},
): YdbEncryptionRotationStrategies {
  return {
    rotateTek: new TekRotationStrategy(),
    rewrapMek: new MekRewrapStrategy(),
    rotateEek: new EekRotationStrategy(),
    moveTenant: new TenantMoveStrategy(options.moveEngineFactory),
  };
}

/** Job kinds served by the built-in strategies (diagnostics). */
export const BUILT_IN_ROTATION_JOB_KINDS: readonly YdbEncryptionJobKind[] = [
  'rotateTek',
  'rewrapMek',
  'rotateEek',
  'moveTenant',
];
