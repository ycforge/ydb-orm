import {
  constants,
  link,
  open,
  readFile,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { YdbEncryptionError } from '../errors.js';
import type {
  YdbMasterKeyProvider,
  YdbMasterWrapKeyResult,
} from '../providers/master-key-provider.interface.js';
import type { YdbMasterKeyReference } from '../envelope/references.js';
import { isValidKeyVersion } from '../envelope/references.js';
import { decodeBase64, encodeBase64 } from '../envelope/codec.js';
import {
  canonicalJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
} from '../envelope/canonical-json.js';
import { encodeEekParentReference } from '../envelope/binding.js';
import type { YdbEekWrapParent } from '../envelope/binding.js';
import type { YdbEnvelopeFieldKeyEek } from '../envelope/types.js';
import {
  RETIRED_EEK_FORMAT,
  type YdbRetiredEekRecord,
  type YdbRetiredEekSink,
} from './retired-eek.js';
import {
  retiredEekArchivalBinding,
  unwrapRetiredEek,
  type YdbEscrowUnwrapDeps,
} from './unwrap.js';

/** Prefix of the deterministic retired-EEK export id (contract J.2). */
export const RETIRED_EEK_EXPORT_ID_PREFIX = 'v1:';

/** Owner-only file mode for CLI escrow files (contract J.5). */
export const RETIRED_EEK_FILE_MODE = 0o600;

/** Job-to-export ownership marker format (durable ownership proof). */
export const RETIRED_EEK_OWNER_FORMAT =
  'ycforge.ydb-orm.retired-eek-export-owner/v1';

/** Ownership sidecar suffix of a job-owned export file. */
export const RETIRED_EEK_OWNER_SUFFIX = '.owner';

/** Recovery lock suffix that serializes export acquisition. */
export const RETIRED_EEK_OWNER_RECOVERY_SUFFIX = '.recovery';

/** Content format of the per-export acquisition lock. */
export const RETIRED_EEK_OWNER_LOCK_FORMAT =
  'ycforge.ydb-orm.retired-eek-export-lock/v1';

type RetiredEekErrorCode =
  'ENCRYPTION_ESCROW_WRITE_FAILED' | 'ENCRYPTION_RECOVERY_INCOMPATIBLE';

function fail(
  code: RetiredEekErrorCode,
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rejects unknown and missing own properties of one schema level.
 *
 * The export record is a closed schema: an accidental extra property (for
 * example a plaintext field value or a raw key buffer added by a caller) must
 * never reach the export file, so every level is validated exactly.
 */
function assertExactKeys(
  object: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  where: string,
  code: RetiredEekErrorCode,
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(object)) {
    if (!allowedKeys.has(key)) {
      return fail(code, `${where} has an unexpected property`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(object, key)) {
      return fail(code, `${where}.${key} is required`);
    }
  }
}

function readString(
  object: Record<string, unknown>,
  key: string,
  where: string,
  code: RetiredEekErrorCode,
): string {
  const value = object[key];
  if (typeof value !== 'string' || value.length === 0) {
    return fail(code, `${where}.${key} must be a non-empty string`);
  }
  return value;
}

/** Safe entity-property shape; property names are used in diagnostics. */
const RETIRED_EEK_FIELD_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,255}$/;

/**
 * Validates an optional `algorithmId` at one schema level.
 *
 * A.16 declares it as a string. Any object/array/buffer here would be an
 * untrusted value that could smuggle plaintext into the JSONL record.
 */
function readOptionalAlgorithmId(
  object: Record<string, unknown>,
  where: string,
  code: RetiredEekErrorCode,
): void {
  if (object.algorithmId === undefined) return;
  readString(object, 'algorithmId', where, code);
}

/**
 * Exact-wrap key: the canonical record without its export timestamp.
 *
 * Two retries of the same export attempt are byte-identical here (the wrapped
 * bytes come from the row envelope and are stable). Recovery uses this key to
 * deduplicate byte-identical JSONL retries while retaining distinct wraps.
 */
export function retiredEekExactKey(record: YdbRetiredEekRecord): string {
  const { exportedAt: _exportedAt, ...rest } = record;
  return canonicalJson(rest as unknown as CanonicalJsonValue);
}

/**
 * Wrap-independent identity key.
 *
 * Everything except the wrap — wrapped bytes, parent/recipient reference and
 * wrapping algorithm — is identity-bearing. Records sharing one `exportId` but
 * differing here are a corrupt or forged duplicate; differing only inside the
 * wrap makes them alternative wrap variants.
 */
export function retiredEekIdentityKey(record: YdbRetiredEekRecord): string {
  const {
    exportedAt: _exportedAt,
    wrappedKey: _wrappedKey,
    wrapping: _wrapping,
    ...rest
  } = record;
  return canonicalJson(rest as unknown as CanonicalJsonValue);
}

/**
 * Sink retry-reuse key: record identity composed with the exact wrap.
 *
 * Retry reuse and exact-wrap deduplication are separate concerns, so they use
 * separate keys:
 * - recovery deduplicates byte-identical lines by `retiredEekExactKey`;
 * - a sink reuses previously prepared output only when the *same export attempt*
 *   is re-presented: the same identity AND the same exact wrap. A record that
 *   keeps the identity but carries a different wrap (for example a re-wrapped
 *   or randomized variant) is a new attempt and must not reuse cached output.
 *
 * Because the exact key already includes identity, this composition is
 * explicit rather than implied: it documents the policy and keeps the two keys
 * independently evolvable.
 */
export function retiredEekRetryKey(record: YdbRetiredEekRecord): string {
  return canonicalJson([
    retiredEekIdentityKey(record),
    retiredEekExactKey(record),
  ]);
}

/** Input of the deterministic export id (contract J.2). */
export interface YdbRetiredEekExportIdInput {
  /** Tenant keyspace name; empty for per-entity rows. */
  keyspaceName?: string;
  tableName: string;
  entityPkValue: string;
  eekId: string;
  eekVersion: string;
  /** Canonical JSON of the ORIGINAL EEK parent reference (contract D.4). */
  parentRefJson: string;
}

/**
 * Deterministic, consumer-deduplicable export id (contract J.2):
 * `v1:` + base64url(utf8(canonicalJson([keyspace, table, pk, eekId, version,
 * parentRefJson]))). Base64url is an encoding only — no new hash is introduced.
 */
export function retiredEekExportId(input: YdbRetiredEekExportIdInput): string {
  const payload = canonicalJson([
    input.keyspaceName ?? '',
    input.tableName,
    input.entityPkValue,
    input.eekId,
    input.eekVersion,
    input.parentRefJson,
  ]);
  return `${RETIRED_EEK_EXPORT_ID_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`;
}

/** Decodes an export id back into its six canonical components. */
export function parseRetiredEekExportId(
  exportId: string,
  code: RetiredEekErrorCode = 'ENCRYPTION_RECOVERY_INCOMPATIBLE',
): string[] {
  if (!exportId.startsWith(RETIRED_EEK_EXPORT_ID_PREFIX)) {
    return fail(
      code,
      `exportId does not start with "${RETIRED_EEK_EXPORT_ID_PREFIX}"`,
    );
  }
  const encoded = exportId.slice(RETIRED_EEK_EXPORT_ID_PREFIX.length);
  let payload: unknown;
  try {
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) {
      return fail(code, 'exportId is not canonical base64url');
    }
    payload = parseCanonicalJson(bytes.toString('utf8'));
  } catch {
    return fail(code, 'exportId payload is not canonical JSON');
  }
  if (
    !Array.isArray(payload) ||
    payload.length !== 6 ||
    payload.some((item) => typeof item !== 'string')
  ) {
    return fail(code, 'exportId payload is not a six-string tuple');
  }
  return payload as string[];
}

/** Canonical JSON of the ORIGINAL (non-archival) EEK parent reference. */
export function retiredEekParentReferenceJson(
  record: YdbRetiredEekRecord,
): string {
  if (record.wrapping.kind === 'recipient') {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'an archival-wrapped record has no original parent reference; its exportId must be ' +
        'computed before the rewrap',
    );
  }
  return encodeEekParentReference(record.wrapping);
}

function assertWrapping(
  record: Record<string, unknown>,
  code: RetiredEekErrorCode,
): void {
  const wrapping = record.wrapping;
  if (!isRecord(wrapping)) {
    return fail(code, 'retired EEK record.wrapping must be an object');
  }
  const kind = wrapping.kind;
  if (kind === 'tek') {
    assertExactKeys(
      wrapping,
      ['kind', 'reference', 'algorithmId'],
      ['kind', 'reference'],
      'retired EEK record.wrapping',
      code,
    );
    readOptionalAlgorithmId(wrapping, 'record.wrapping', code);
    const reference = wrapping.reference;
    if (!isRecord(reference)) {
      return fail(
        code,
        'retired EEK record.wrapping.reference must be an object',
      );
    }
    assertExactKeys(
      reference,
      [
        'providerId',
        'tenantName',
        'tenantPrimaryKeyValue',
        'tekId',
        'tekVersion',
      ],
      [
        'providerId',
        'tenantName',
        'tenantPrimaryKeyValue',
        'tekId',
        'tekVersion',
      ],
      'record.wrapping.reference',
      code,
    );
    for (const key of [
      'providerId',
      'tenantName',
      'tenantPrimaryKeyValue',
      'tekId',
      'tekVersion',
    ]) {
      readString(reference, key, 'record.wrapping.reference', code);
    }
    if (!isValidKeyVersion(reference.tekVersion)) {
      return fail(
        code,
        'record.wrapping.reference.tekVersion is not a positive decimal version',
      );
    }
    return;
  }
  if (kind === 'mek' || kind === 'recipient') {
    assertExactKeys(
      wrapping,
      ['kind', 'reference', 'algorithmId'],
      ['kind', 'reference'],
      'retired EEK record.wrapping',
      code,
    );
    readOptionalAlgorithmId(wrapping, 'record.wrapping', code);
    const reference = wrapping.reference;
    if (!isRecord(reference)) {
      return fail(
        code,
        'retired EEK record.wrapping.reference must be an object',
      );
    }
    assertExactKeys(
      reference,
      ['providerId', 'mekId', 'mekVersion'],
      ['providerId', 'mekId', 'mekVersion'],
      'record.wrapping.reference',
      code,
    );
    for (const key of ['providerId', 'mekId', 'mekVersion']) {
      readString(reference, key, 'record.wrapping.reference', code);
    }
    return;
  }
  return fail(code, 'retired EEK record.wrapping.kind is unknown');
}

function assertFields(
  record: Record<string, unknown>,
  code: RetiredEekErrorCode,
): void {
  const fields = record.fields;
  if (!isRecord(fields)) {
    return fail(code, 'retired EEK record.fields must be an object');
  }
  const eek = record.eek as Record<string, unknown>;
  for (const [name, entry] of Object.entries(fields)) {
    if (!RETIRED_EEK_FIELD_NAME.test(name)) {
      // Property names appear in diagnostics; an arbitrary name could carry
      // plaintext, so invalid names are rejected without echoing them.
      return fail(code, 'retired EEK record.fields has an invalid field name');
    }
    if (!isRecord(entry)) {
      return fail(code, `retired EEK record.fields.${name} must be an object`);
    }
    assertExactKeys(
      entry,
      ['providerId', 'key'],
      ['providerId', 'key'],
      `record.fields.${name}`,
      code,
    );
    readString(entry, 'providerId', `record.fields.${name}`, code);
    const key = entry.key;
    if (!isRecord(key) || key.kind !== 'eek') {
      return fail(
        code,
        `retired EEK record.fields.${name}.key must be an "eek" key reference`,
      );
    }
    assertExactKeys(
      key,
      ['kind', 'eekId', 'eekVersion'],
      ['kind', 'eekId', 'eekVersion'],
      `record.fields.${name}.key`,
      code,
    );
    readString(key, 'eekId', `record.fields.${name}.key`, code);
    readString(key, 'eekVersion', `record.fields.${name}.key`, code);
    if (key.eekId !== eek.id || key.eekVersion !== eek.version) {
      return fail(
        code,
        `retired EEK record.fields.${name} references a different EEK than record.eek`,
      );
    }
  }
}

/**
 * Validates one export record against contract A.16 and J.2.
 *
 * Validation failures never echo wrapped or plaintext key bytes. The sink uses
 * `ENCRYPTION_ESCROW_WRITE_FAILED`; the recovery parser uses
 * `ENCRYPTION_RECOVERY_INCOMPATIBLE`.
 */
export function assertRetiredEekRecord(
  value: unknown,
  code: RetiredEekErrorCode = 'ENCRYPTION_ESCROW_WRITE_FAILED',
): asserts value is YdbRetiredEekRecord {
  if (!isRecord(value)) {
    return fail(code, 'retired EEK record must be an object');
  }
  assertExactKeys(
    value,
    [
      'format',
      'exportId',
      'tenant',
      'entity',
      'eek',
      'wrappedKey',
      'wrapping',
      'fields',
      'exportedAt',
    ],
    [
      'format',
      'exportId',
      'entity',
      'eek',
      'wrappedKey',
      'wrapping',
      'fields',
      'exportedAt',
    ],
    'retired EEK record',
    code,
  );
  if (value.format !== RETIRED_EEK_FORMAT) {
    return fail(
      code,
      `retired EEK record.format must be "${RETIRED_EEK_FORMAT}"`,
    );
  }
  const exportId = readString(value, 'exportId', 'record', code);
  const entity = value.entity;
  if (!isRecord(entity)) {
    return fail(code, 'retired EEK record.entity must be an object');
  }
  assertExactKeys(
    entity,
    ['entityName', 'tableName', 'primaryKeyValue'],
    ['entityName', 'tableName', 'primaryKeyValue'],
    'record.entity',
    code,
  );
  for (const key of ['entityName', 'tableName', 'primaryKeyValue']) {
    readString(entity, key, 'record.entity', code);
  }
  const eek = value.eek;
  if (!isRecord(eek)) {
    return fail(code, 'retired EEK record.eek must be an object');
  }
  assertExactKeys(
    eek,
    ['id', 'version', 'keyFormatId'],
    ['id', 'version', 'keyFormatId'],
    'record.eek',
    code,
  );
  for (const key of ['id', 'version', 'keyFormatId']) {
    readString(eek, key, 'record.eek', code);
  }
  if (!isValidKeyVersion(eek.version)) {
    return fail(code, 'record.eek.version is not a positive decimal version');
  }
  const wrappedKey = readString(value, 'wrappedKey', 'record', code);
  try {
    decodeBase64(wrappedKey, 'record.wrappedKey');
  } catch {
    return fail(code, 'record.wrappedKey is not canonical padded base64');
  }
  assertWrapping(value, code);
  const tenant = value.tenant;
  if (tenant !== undefined) {
    if (!isRecord(tenant)) {
      return fail(code, 'retired EEK record.tenant must be an object');
    }
    assertExactKeys(
      tenant,
      ['name', 'primaryKeyValue'],
      ['name', 'primaryKeyValue'],
      'record.tenant',
      code,
    );
    readString(tenant, 'name', 'record.tenant', code);
    readString(tenant, 'primaryKeyValue', 'record.tenant', code);
  }
  assertFields(value, code);
  const exportedAt = readString(value, 'exportedAt', 'record', code);
  try {
    if (new Date(exportedAt).toISOString() !== exportedAt) {
      return fail(code, 'record.exportedAt must be an ISO 8601 UTC timestamp');
    }
  } catch {
    return fail(code, 'record.exportedAt must be an ISO 8601 UTC timestamp');
  }

  const wrapping = value.wrapping as YdbRetiredEekRecord['wrapping'];
  if (wrapping.kind === 'tek' && tenant === undefined) {
    return fail(code, 'a TEK-wrapped record must carry the tenant identity');
  }
  if (wrapping.kind === 'mek' && tenant !== undefined) {
    return fail(code, 'a MEK-wrapped record must not carry a tenant identity');
  }
  if (wrapping.kind === 'recipient') {
    const parts = parseRetiredEekExportId(exportId, code);
    const expected = [
      tenant !== undefined ? (tenant as { name: string }).name : '',
      entity.tableName as string,
      entity.primaryKeyValue as string,
      eek.id as string,
      eek.version,
    ];
    if (parts.slice(0, 5).some((part, index) => part !== expected[index])) {
      return fail(
        code,
        'record.exportId does not match the record identity (archival rewrap must keep ' +
          'the original exportId)',
      );
    }
    return;
  }
  const expectedExportId = retiredEekExportId({
    keyspaceName: tenant !== undefined ? (tenant as { name: string }).name : '',
    tableName: entity.tableName as string,
    entityPkValue: entity.primaryKeyValue as string,
    eekId: eek.id as string,
    eekVersion: eek.version,
    parentRefJson: encodeEekParentReference(wrapping),
  });
  if (exportId !== expectedExportId) {
    return fail(
      code,
      'record.exportId is not the deterministic id of the record identity and parent',
    );
  }
}

/** Input of `buildRetiredEekRecord`. */
export interface YdbRetiredEekRecordInput {
  tenant?: { name: string; primaryKeyValue: string };
  entity: { entityName: string; tableName: string; primaryKeyValue: string };
  eek: { id: string; version: string; keyFormatId: string };
  /** Wrapped EEK bytes or their standard padded base64. */
  wrappedKey: string | Uint8Array;
  wrapping: YdbRetiredEekRecord['wrapping'];
  fields: Record<string, { providerId: string; key: YdbEnvelopeFieldKeyEek }>;
  /** Required for archival ('recipient') records; computed otherwise. */
  exportId?: string;
  /**
   * Defaults to the current time; normalized to ISO 8601 UTC. Required when
   * `exportId` is supplied (retry): a retry must reuse the original timestamp
   * so the serialized record stays byte-stable for consumers.
   */
  exportedAt?: Date | string;
}

/**
 * Builds one export record with the deterministic `exportId` (contract J.2) and
 * a normalized export timestamp. An archival ('recipient') record must pass the
 * exportId computed BEFORE the rewrap so duplicate consumers still deduplicate.
 */
export function buildRetiredEekRecord(
  input: YdbRetiredEekRecordInput,
): YdbRetiredEekRecord {
  if (input.exportId !== undefined && input.exportedAt === undefined) {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'a precomputed exportId requires the original exportedAt so retries keep the ' +
        'serialized record stable',
    );
  }
  const wrappedKey =
    typeof input.wrappedKey === 'string'
      ? input.wrappedKey
      : encodeBase64(input.wrappedKey);
  const exportedAt = toIsoTimestamp(input.exportedAt);
  const record: YdbRetiredEekRecord = {
    format: RETIRED_EEK_FORMAT,
    exportId: input.exportId ?? '',
    ...(input.tenant !== undefined ? { tenant: { ...input.tenant } } : {}),
    entity: { ...input.entity },
    eek: { ...input.eek },
    wrappedKey,
    wrapping: input.wrapping,
    fields: input.fields,
    exportedAt,
  };
  if (input.exportId === undefined) {
    if (record.wrapping.kind === 'recipient') {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'an archival-wrapped record must pass the exportId computed before the rewrap',
      );
    }
    record.exportId = retiredEekExportId({
      keyspaceName: record.tenant?.name ?? '',
      tableName: record.entity.tableName,
      entityPkValue: record.entity.primaryKeyValue,
      eekId: record.eek.id,
      eekVersion: record.eek.version,
      parentRefJson: encodeEekParentReference(record.wrapping),
    });
  }
  assertRetiredEekRecord(record);
  return record;
}

function toIsoTimestamp(value: Date | string | undefined): string {
  if (value === undefined) return new Date().toISOString();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'exportedAt must be a valid date or ISO 8601 timestamp',
    );
  }
  return date.toISOString();
}

/** Serializes one record as a single canonical JSONL line (with trailing newline). */
export function retiredEekRecordLine(record: YdbRetiredEekRecord): string {
  assertRetiredEekRecord(record);
  return `${canonicalJson(record as unknown as CanonicalJsonValue)}\n`;
}

/**
 * Deterministic J.2 export id of a record identity bound to an explicit
 * original EEK parent. Recovery uses it to verify an archival record against
 * the parent persisted in the restored row envelope.
 */
export function retiredEekExportIdForParent(
  record: YdbRetiredEekRecord,
  parent: YdbEekWrapParent,
): string {
  return retiredEekExportId({
    keyspaceName: record.tenant?.name ?? '',
    tableName: record.entity.tableName,
    entityPkValue: record.entity.primaryKeyValue,
    eekId: record.eek.id,
    eekVersion: record.eek.version,
    parentRefJson: encodeEekParentReference(parent),
  });
}

/** Parses one JSONL line into a validated export record. */
export function parseRetiredEekRecordLine(line: string): YdbRetiredEekRecord {
  let value: unknown;
  try {
    value = parseCanonicalJson(line.trim());
  } catch {
    return fail(
      'ENCRYPTION_RECOVERY_INCOMPATIBLE',
      'escrow line is not canonical JSON',
    );
  }
  assertRetiredEekRecord(value, 'ENCRYPTION_RECOVERY_INCOMPATIBLE');
  return value;
}

/** File handle operations used by the JSONL sink (a test port seam). */
export interface YdbRetiredEekFileHandle {
  write(chunk: string): Promise<void>;
  sync(): Promise<void>;
  chmod(mode: number): Promise<void>;
  close(): Promise<void>;
}

/** Exclusive file creation port; the default writes a `0600` file. */
export interface YdbRetiredEekFilePort {
  openExclusive(path: string, mode: number): Promise<YdbRetiredEekFileHandle>;
  /**
   * Resume port: opens an existing export for append. Required only when a job
   * resumes with a persisted output path; a port without it fails closed.
   */
  openAppend?(path: string, mode: number): Promise<YdbRetiredEekFileHandle>;
}

/**
 * Minimal structural view of `fs.promises.FileHandle` used by the write loop.
 * Exposed so short-write behavior is testable without a real sparse device.
 */
export interface YdbRetiredEekRawHandle {
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesWritten: number }>;
}

/**
 * Writes the entire UTF-8 buffer or fails.
 *
 * `FileHandle.write` may write fewer bytes than requested; a partial record
 * followed by a successful `flush()` would silently truncate the export. Loop
 * until every byte is written and treat a stalled handle as a hard failure.
 */
export async function writeAllBytes(
  handle: YdbRetiredEekRawHandle,
  chunk: string,
): Promise<void> {
  const buffer = Buffer.from(chunk, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      null,
    );
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
      throw new Error('escrow file write made no progress');
    }
    offset += bytesWritten;
  }
}

function fileHandle(handle: FileHandle): YdbRetiredEekFileHandle {
  return {
    write: (chunk) => writeAllBytes(handle, chunk),
    sync: async () => {
      await handle.sync();
    },
    chmod: async (next) => {
      await handle.chmod(next);
    },
    close: async () => {
      await handle.close();
    },
  };
}

/** Default port: `open(path, 'wx', 0o600)`; never overwrites an existing file. */
export const nodeRetiredEekFilePort: YdbRetiredEekFilePort = {
  async openExclusive(path, mode) {
    // O_APPEND keeps the initial writer append-safe when a replacement worker
    // resumes the same export (its records can never be overwritten).
    const handle = await open(
      path,
      constants.O_APPEND |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY,
      mode,
    );
    try {
      // POSIX creation mode is masked by the process umask; make the intended
      // owner-only permissions explicit where the platform supports it.
      await handle.chmod(mode);
    } catch {
      // Best effort: not every platform/filesystem supports chmod.
    }
    return fileHandle(handle);
  },
  async openAppend(path, mode) {
    // O_APPEND without O_CREAT: writes are kernel-appended (atomic across
    // handles/lease turnover) and a missing export is never created.
    const handle = await open(path, constants.O_APPEND | constants.O_WRONLY);
    try {
      await handle.chmod(mode);
    } catch {
      // Best effort: not every platform/filesystem supports chmod.
    }
    return fileHandle(handle);
  },
};

/**
 * Sanitized failure token for sink diagnostics.
 *
 * Only recognized encryption codes and an allowlist of POSIX filesystem codes
 * are forwarded; an arbitrary `name`/`code` supplied by a port, filesystem
 * shim or delegate can never reach a public error message.
 */
const SAFE_FILE_ERROR_CODES = new Set([
  'EACCES',
  'EEXIST',
  'EIO',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'EPERM',
  'EROFS',
]);

function describeError(error: unknown): string {
  if (error instanceof YdbEncryptionError) return error.code;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && SAFE_FILE_ERROR_CODES.has(code)
      ? `filesystem error (${code})`
      : 'escrow file operation failed';
  }
  return 'unknown error';
}

/** Validates a bounded retry-cache size: a finite nonnegative integer. */
function resolveRetryCacheEntries(
  value: number | undefined,
  what: string,
): number {
  if (value === undefined) return 1024;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new YdbEncryptionError(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `${what} retryCacheEntries must be a finite nonnegative integer`,
    );
  }
  return value;
}

/** Options of `YdbJsonlRetiredEekSink`. */
export interface YdbJsonlRetiredEekSinkOptions {
  /** Output file path; created exclusively with mode `0600`. */
  path: string;
  /** `fsync` after every record (default false; `flush()` is the commit barrier). */
  syncOnWrite?: boolean;
  /** File port override (tests); defaults to `nodeRetiredEekFilePort`. */
  port?: YdbRetiredEekFilePort;
  /**
   * Bounded retry cache (default 1024; `0` disables line reuse). A rebuilt
   * record for the same `exportId` re-emits the first serialized line, so a
   * fresh timestamp on a retry cannot destabilize the file.
   */
  retryCacheEntries?: number;
}

interface CachedRetiredEekLine {
  exportId: string;
  identityKey: string;
  /** Exact serialized line re-emitted for this retry key. */
  line: string;
}

interface TrackedFileIdentity {
  identityKey: string;
  /** Number of retained retry-cache entries of this export. */
  refs: number;
}

/**
 * Streaming JSONL retired-EEK sink (spec §17, contract J.1/J.3/J.5).
 *
 * One canonical JSON record per line, bounded memory, owner-only permissions,
 * never overwrites an existing file. Complete record writes are serialized, so
 * concurrent `write()` calls cannot interleave chunks on the shared file
 * offset; `flush()` drains all pending writes first. At-least-once: duplicate
 * records re-emit the exact line cached for their retry key (identity + exact
 * wrap), so consumers deduplicate. A bounded identity index, sized by the same
 * cache, rejects conflicting duplicates while their export is retained. The
 * caller MUST `flush()` before committing the corresponding batch; a sink
 * failure throws `ENCRYPTION_ESCROW_WRITE_FAILED` and the batch must not commit.
 */
export class YdbJsonlRetiredEekSink implements YdbRetiredEekSink {
  private readonly handle: YdbRetiredEekFileHandle;
  private readonly syncOnWrite: boolean;
  private readonly retryCacheEntries: number;
  private readonly retryCache = new Map<string, CachedRetiredEekLine>();
  private readonly identityRefs = new Map<string, TrackedFileIdentity>();
  private written = 0;
  private isClosed = false;
  private queue: Promise<void> = Promise.resolve();
  private lastFailure: YdbEncryptionError | undefined;

  private constructor(
    readonly path: string,
    handle: YdbRetiredEekFileHandle,
    syncOnWrite: boolean,
    retryCacheEntries: number,
  ) {
    this.handle = handle;
    this.syncOnWrite = syncOnWrite;
    this.retryCacheEntries = retryCacheEntries;
  }

  /** Creates the sink, creating the output file exclusively. */
  static async open(
    options: YdbJsonlRetiredEekSinkOptions,
  ): Promise<YdbJsonlRetiredEekSink> {
    const retryCacheEntries = resolveRetryCacheEntries(
      options.retryCacheEntries,
      'YdbJsonlRetiredEekSink',
    );
    const port = options.port ?? nodeRetiredEekFilePort;
    let handle: YdbRetiredEekFileHandle;
    try {
      handle = await port.openExclusive(options.path, RETIRED_EEK_FILE_MODE);
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow output file could not be created: ${describeError(error)}`,
        { path: options.path },
      );
    }
    return new YdbJsonlRetiredEekSink(
      options.path,
      handle,
      options.syncOnWrite ?? false,
      retryCacheEntries,
    );
  }

  /**
   * Reopens an existing export for append (job resume, contract J.3). The
   * at-least-once contract allows duplicate records on a retry; consumers
   * deduplicate by `exportId`, and the file stays `0600`.
   */
  static async openAppend(
    options: YdbJsonlRetiredEekSinkOptions,
  ): Promise<YdbJsonlRetiredEekSink> {
    const retryCacheEntries = resolveRetryCacheEntries(
      options.retryCacheEntries,
      'YdbJsonlRetiredEekSink',
    );
    const port = options.port ?? nodeRetiredEekFilePort;
    if (port.openAppend === undefined) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'the escrow file port cannot resume an existing export (openAppend is missing)',
        { path: options.path },
      );
    }
    let handle: YdbRetiredEekFileHandle;
    try {
      handle = await port.openAppend(options.path, RETIRED_EEK_FILE_MODE);
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow output file could not be reopened: ${describeError(error)}`,
        { path: options.path },
      );
    }
    return new YdbJsonlRetiredEekSink(
      options.path,
      handle,
      options.syncOnWrite ?? false,
      retryCacheEntries,
    );
  }

  /** Number of records written (including duplicates). */
  get recordsWritten(): number {
    return this.written;
  }

  /** True after `close()`. */
  get closed(): boolean {
    return this.isClosed;
  }

  /** Bounded-memory diagnostics: retained retry lines. */
  get retryCacheSize(): number {
    return this.retryCache.size;
  }

  /** Bounded-memory diagnostics: export identities currently indexed. */
  get trackedIdentityCount(): number {
    return this.identityRefs.size;
  }

  /**
   * Queues one complete record write. Writes are serialized end-to-end so
   * concurrent callers cannot interleave record chunks.
   */
  write(record: YdbRetiredEekRecord): Promise<void> {
    return this.enqueue(() => this.writeRecord(record));
  }

  /**
   * Durability barrier: waits for every pending write, then fsyncs. A rejected
   * flush (including a prior write failure) means the batch must not commit.
   */
  flush(): Promise<void> {
    return this.enqueue(() => this.flushNow());
  }

  /** Closes the file after pending writes; idempotent. Use in `finally`. */
  close(): Promise<void> {
    return this.enqueue(() => this.closeNow());
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private failWrite(detail: string): never {
    const error = new YdbEncryptionError(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      detail,
      { path: this.path },
    );
    this.lastFailure = error;
    throw error;
  }

  private async writeRecord(record: YdbRetiredEekRecord): Promise<void> {
    if (this.isClosed) {
      return this.failWrite('the escrow output file is already closed');
    }
    let line: string;
    try {
      line = retiredEekRecordLine(record);
    } catch (error) {
      return this.failWrite(
        `retired EEK record rejected before batch commit: ${describeError(error)}`,
      );
    }
    const exportId = record.exportId;
    const identityKey = retiredEekIdentityKey(record);
    const retryKey = retiredEekRetryKey(record);
    const knownIdentity = this.identityRefs.get(exportId);
    if (
      knownIdentity !== undefined &&
      knownIdentity.identityKey !== identityKey
    ) {
      return this.failWrite(
        'a duplicate exportId carries conflicting record content',
      );
    }
    const cached = this.retryCache.get(retryKey);
    let outgoing = line;
    if (cached !== undefined) {
      // Same retry key means the same identity and the exact same wrap.
      outgoing = cached.line;
    } else {
      this.remember(exportId, identityKey, retryKey, line);
    }
    try {
      await this.handle.write(outgoing);
      if (this.syncOnWrite) await this.handle.sync();
    } catch (error) {
      return this.failWrite(
        `escrow output file write failed before batch commit: ${describeError(error)}`,
      );
    }
    this.written += 1;
  }

  private async flushNow(): Promise<void> {
    if (this.isClosed) {
      return this.failWrite('the escrow output file is already closed');
    }
    if (this.lastFailure !== undefined) throw this.lastFailure;
    try {
      await this.handle.sync();
    } catch (error) {
      return this.failWrite(
        `escrow output file flush failed before batch commit: ${describeError(error)}`,
      );
    }
  }

  private async closeNow(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      await this.handle.close();
    } catch (error) {
      const failure = new YdbEncryptionError(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow output file close failed: ${describeError(error)}`,
        { path: this.path },
      );
      this.lastFailure = failure;
      throw failure;
    }
  }

  /**
   * Retains one serialized line per retry key. Every retained line holds one
   * identity reference; evicting the oldest line releases it, and the identity
   * index entry disappears when its last line is gone.
   */
  private remember(
    exportId: string,
    identityKey: string,
    retryKey: string,
    line: string,
  ): void {
    if (this.retryCacheEntries <= 0) return;
    if (this.retryCache.has(retryKey)) return;
    this.claimIdentity(exportId, identityKey);
    this.retryCache.set(retryKey, { exportId, identityKey, line });
    while (this.retryCache.size > this.retryCacheEntries) {
      const oldest = this.retryCache.entries().next();
      if (oldest.done) return;
      const [key, entry] = oldest.value;
      this.retryCache.delete(key);
      this.releaseIdentity(entry.exportId);
    }
  }

  private claimIdentity(exportId: string, identityKey: string): void {
    const tracked = this.identityRefs.get(exportId);
    if (tracked !== undefined) {
      tracked.refs += 1;
      return;
    }
    this.identityRefs.set(exportId, { identityKey, refs: 1 });
  }

  private releaseIdentity(exportId: string): void {
    const tracked = this.identityRefs.get(exportId);
    if (tracked === undefined) return;
    tracked.refs -= 1;
    if (tracked.refs <= 0) this.identityRefs.delete(exportId);
  }
}

interface RetiredEekOwnerRecord {
  format: typeof RETIRED_EEK_OWNER_FORMAT;
  jobId: string;
  path: string;
}

type OwnerState =
  | { kind: 'none' }
  /** Legacy marker file exists without durable content (interrupted write). */
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'owned'; record: RetiredEekOwnerRecord };

function ownerFilePath(path: string): string {
  return `${path}${RETIRED_EEK_OWNER_SUFFIX}`;
}

function recoveryFilePath(path: string): string {
  return `${ownerFilePath(path)}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`;
}

function parseOwnerFile(
  content: string,
  path: string,
): RetiredEekOwnerRecord | undefined {
  let parsed: CanonicalJsonValue;
  try {
    parsed = parseCanonicalJson(content.trim());
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    parsed.format !== RETIRED_EEK_OWNER_FORMAT ||
    typeof parsed.jobId !== 'string' ||
    parsed.jobId.length === 0 ||
    parsed.path !== path
  ) {
    return undefined;
  }
  return {
    format: RETIRED_EEK_OWNER_FORMAT,
    jobId: parsed.jobId,
    path,
  };
}

/**
 * Ownership states. A marker file is only ever published atomically (complete
 * content), so `invalid` is corruption/interference and fails closed.
 */
async function readOwnerState(path: string): Promise<OwnerState> {
  let content: string;
  try {
    content = await readFile(ownerFilePath(path), 'utf8');
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 'ENOENT') {
      return { kind: 'none' };
    }
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `escrow export ownership could not be read: ${describeError(error)}`,
      { path },
    );
  }
  if (content.trim().length === 0) return { kind: 'empty' };
  const record = parseOwnerFile(content, path);
  return record === undefined ? { kind: 'invalid' } : { kind: 'owned', record };
}

/** Size of the export file, or undefined when it does not exist. */
async function exportSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 'ENOENT') {
      return undefined;
    }
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `escrow export could not be inspected: ${describeError(error)}`,
      { path },
    );
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

/**
 * Publishes a COMPLETE ownership marker atomically.
 *
 * The marker is written to a temporary file, fsynced, then hard-linked to its
 * final name: `link` never replaces an existing file, so a marker is never
 * observed empty/partial and two publishers cannot both win. Returns `'empty'`
 * when a legacy empty marker exists (it must be repaired under the recovery
 * lock) and `'same'` when this job already owns the file.
 */
async function publishOwnerFile(
  path: string,
  jobId: string,
): Promise<'published' | 'same' | 'empty'> {
  const content = `${canonicalJson({
    format: RETIRED_EEK_OWNER_FORMAT,
    jobId,
    path,
  })}\n`;
  const temporary = `${ownerFilePath(path)}.tmp-${randomUUID()}`;
  let handle: FileHandle;
  try {
    handle = await open(temporary, 'wx', RETIRED_EEK_FILE_MODE);
  } catch (error) {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `escrow export ownership could not be recorded: ${describeError(error)}`,
      { path },
    );
  }
  try {
    try {
      await handle.chmod(RETIRED_EEK_FILE_MODE);
    } catch {
      // Best effort: not every platform/filesystem supports chmod.
    }
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlinkIfPresent(temporary);
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `escrow export ownership could not be recorded: ${describeError(error)}`,
      { path },
    );
  }
  await handle.close();
  try {
    await link(temporary, ownerFilePath(path));
    await unlinkIfPresent(temporary);
    return 'published';
  } catch (error) {
    await unlinkIfPresent(temporary);
    if ((error as { code?: unknown } | undefined)?.code !== 'EEXIST') {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow export ownership could not be recorded: ${describeError(error)}`,
        { path },
      );
    }
  }
  const state = await readOwnerState(path);
  if (state.kind === 'owned') {
    if (state.record.jobId !== jobId) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export is owned by another job',
        { path },
      );
    }
    return 'same';
  }
  if (state.kind === 'none') {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'escrow export ownership vanished while it was being recorded',
      { path },
    );
  }
  // Legacy empty marker (interrupted publication of an older writer) or an
  // invalid one; empty is repaired under the recovery lock by the caller.
  return state.kind === 'empty'
    ? 'empty'
    : fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export ownership marker is invalid',
        { path },
      );
}

interface OwnerLockRecord {
  format: typeof RETIRED_EEK_OWNER_LOCK_FORMAT;
  jobId: string;
  pid?: number;
}

type OwnerLockState =
  | { kind: 'missing' }
  | { kind: 'same'; pid?: number }
  | { kind: 'other'; jobId: string }
  | { kind: 'malformed' }
  /** Present but unreadable (permissions, directory, I/O error). */
  | { kind: 'unreadable'; reason: string };

function parseLockFile(content: string): OwnerLockRecord | undefined {
  let parsed: CanonicalJsonValue;
  try {
    parsed = parseCanonicalJson(content.trim());
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    parsed.format !== RETIRED_EEK_OWNER_LOCK_FORMAT ||
    typeof parsed.jobId !== 'string' ||
    parsed.jobId.length === 0 ||
    (parsed.pid !== undefined &&
      (typeof parsed.pid !== 'number' ||
        !Number.isInteger(parsed.pid) ||
        parsed.pid <= 0))
  ) {
    return undefined;
  }
  return {
    format: RETIRED_EEK_OWNER_LOCK_FORMAT,
    jobId: parsed.jobId,
    ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
  };
}

async function readLockState(
  lockPath: string,
  jobId: string,
): Promise<OwnerLockState> {
  let content: string;
  try {
    content = await readFile(lockPath, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 'ENOENT') {
      return { kind: 'missing' };
    }
    // Not a lock with bad content but a lock we cannot read at all: report the
    // condition distinctly (still fail closed with manual recovery).
    return { kind: 'unreadable', reason: describeError(error) };
  }
  const record = parseLockFile(content);
  if (record === undefined) return { kind: 'malformed' };
  return record.jobId === jobId
    ? {
        kind: 'same',
        ...(record.pid !== undefined ? { pid: record.pid } : {}),
      }
    : { kind: 'other', jobId: record.jobId };
}

function lockConflict(path: string, lockPath: string, holder: string): never {
  return fail(
    'ENCRYPTION_ESCROW_WRITE_FAILED',
    `escrow export ownership lock "${lockPath}" is held by ${holder}; ` +
      'if no worker is running for that job, delete the lock file manually ' +
      '(operator recovery, like migration:repair) and retry',
    { path, lock: lockPath },
  );
}

function lockUnreadable(path: string, lockPath: string, reason: string): never {
  return fail(
    'ENCRYPTION_ESCROW_WRITE_FAILED',
    `escrow export ownership lock "${lockPath}" could not be read (${reason}); ` +
      'if no worker is running, delete the lock file manually ' +
      '(operator recovery, like migration:repair) and retry',
    { path, lock: lockPath },
  );
}

async function createLockFile(
  lockPath: string,
  jobId: string,
): Promise<FileHandle> {
  const content = `${canonicalJson({
    format: RETIRED_EEK_OWNER_LOCK_FORMAT,
    jobId,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  })}\n`;
  const handle = await open(lockPath, 'wx', RETIRED_EEK_FILE_MODE);
  try {
    try {
      await handle.chmod(RETIRED_EEK_FILE_MODE);
    } catch {
      // Best effort: not every platform/filesystem supports chmod.
    }
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlinkIfPresent(lockPath);
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      `escrow export ownership lock could not be recorded: ${describeError(error)}`,
      { lock: lockPath },
    );
  }
  return handle;
}

/**
 * Serializes every mutating ownership operation (exclusive creation,
 * zero-length recovery, marker publication and failure cleanup) for one export
 * path.
 *
 * The lock names its owning job (plus pid/startedAt for diagnostics). A crash
 * may leave it behind (SIGKILL, OOM, termination grace expiry). Reclaim relies
 * on the job lease contract: at most one LIVE worker exists per job, so a lock
 * naming this job can only be a crash leftover once we were able to attempt the
 * claim. The recorded pid is used as a cheap same-process guard: a lock held by
 * THIS process means a live nested/concurrent acquisition, which fails closed
 * instead of being reclaimed. A lock owned by another job, a malformed one, or
 * one that cannot be read (permissions/directory) also fails closed with the
 * lock path and the manual recovery step (mirroring migration:repair).
 */
async function withOwnerLock<T>(
  path: string,
  jobId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = recoveryFilePath(path);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let lock: FileHandle;
    try {
      lock = await createLockFile(lockPath, jobId);
    } catch (error) {
      if ((error as { code?: unknown } | undefined)?.code !== 'EEXIST') {
        throw error;
      }
      const state = await readLockState(lockPath, jobId);
      if (state.kind === 'missing') continue;
      if (state.kind === 'same') {
        if (state.pid !== undefined && state.pid === process.pid) {
          // Live holder in this process: never reclaim a nested acquisition.
          return lockConflict(
            path,
            lockPath,
            'the current process (live acquisition in progress)',
          );
        }
        // Stale lock of our own job: the lease proves no other live worker.
        await unlinkIfPresent(lockPath);
        continue;
      }
      if (state.kind === 'other') {
        return lockConflict(path, lockPath, `job "${state.jobId}"`);
      }
      if (state.kind === 'unreadable') {
        return lockUnreadable(path, lockPath, state.reason);
      }
      return lockConflict(path, lockPath, 'a malformed or unknown owner');
    }
    try {
      return await fn();
    } finally {
      await lock.close().catch(() => undefined);
      await unlinkIfPresent(lockPath);
    }
  }
  return fail(
    'ENCRYPTION_ESCROW_WRITE_FAILED',
    `escrow export ownership lock "${lockPath}" could not be acquired; ` +
      'if no worker is running, delete the lock file manually and retry',
    { path, lock: lockPath },
  );
}

/** Removes a legacy empty marker; the caller holds the per-path lock. */
async function clearEmptyOwnerMarkerLocked(
  path: string,
  jobId: string,
): Promise<void> {
  const state = await readOwnerState(path);
  if (state.kind === 'owned') {
    if (state.record.jobId !== jobId) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export is owned by another job',
        { path },
      );
    }
    return;
  }
  if (state.kind === 'invalid') {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'escrow export ownership marker is invalid',
      { path },
    );
  }
  if (state.kind === 'none') return;
  // Still empty under the lock: no concurrent publisher can complete here.
  await unlinkIfPresent(ownerFilePath(path));
}

/** Publishes ownership for an existing export; caller holds the lock. */
async function publishOwnerLocked(path: string, jobId: string): Promise<void> {
  const state = await readOwnerState(path);
  if (state.kind === 'owned') {
    if (state.record.jobId !== jobId) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export is owned by another job',
        { path },
      );
    }
    return;
  }
  if (state.kind === 'invalid') {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'escrow export ownership marker is invalid',
      { path },
    );
  }
  if (state.kind === 'empty') {
    await clearEmptyOwnerMarkerLocked(path, jobId);
  }
  const published = await publishOwnerFile(path, jobId);
  if (published === 'empty') {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'escrow export ownership could not be published',
      { path },
    );
  }
}

/**
 * Publishes ownership for an export this call just created, then verifies the
 * claim under the lock.
 *
 * The creation step may have paused (worker takeover), during which another
 * job can legitimately claim the zero-length file and publish its own marker.
 * In that case this call fails closed and MUST NOT unlink the export: cleanup
 * only removes a still-unowned, still-zero-length file created here.
 */
async function publishCreatedExport(
  path: string,
  jobId: string,
  sink: YdbJsonlRetiredEekSink,
): Promise<void> {
  await withOwnerLock(path, jobId, async () => {
    const owner = await readOwnerState(path);
    if (owner.kind === 'owned') {
      if (owner.record.jobId !== jobId) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          'escrow export is owned by another job',
          { path },
        );
      }
      return;
    }
    if (owner.kind === 'invalid') {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export ownership marker is invalid',
        { path },
      );
    }
    const size = await exportSize(path);
    if (size === undefined) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export vanished before ownership was published',
        { path },
      );
    }
    if (size > 0) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export gained records without ownership; refusing to adopt it',
        { path },
      );
    }
    if (owner.kind === 'empty') {
      await clearEmptyOwnerMarkerLocked(path, jobId);
    }
    try {
      await publishOwnerLocked(path, jobId);
    } catch (error) {
      // Cleanup under the same lock and only while nobody owns the file.
      const after = await readOwnerState(path);
      const afterSize = await exportSize(path);
      if (
        after.kind === 'none' &&
        (afterSize === undefined || afterSize === 0)
      ) {
        // Close before unlink: an open handle cannot be removed on Windows.
        await sink.close().catch(() => undefined);
        await unlinkIfPresent(ownerFilePath(path));
        await unlinkIfPresent(path);
      }
      throw error;
    }
  });
}

/** Test seam: pauses between exclusive creation and ownership publication. */
export interface YdbExportOwnershipHooks {
  afterCreate?(): void | Promise<void>;
}

/**
 * Opens or resumes one job-owned export using a durable ownership marker.
 *
 * Mutating steps are serialized per path (exclusive creation, zero-length
 * recovery, marker publication, cleanup). Ordering and recovery:
 *
 * - marker + file: resume with O_APPEND (existing-only);
 * - marker + missing file: the owned export was lost -> fail closed;
 * - marker for another job / invalid marker: fail closed;
 * - a zero-length export without a marker is interrupted initialization: no
 *   records can exist, so it is claimed and the marker published;
 * - ownership for a freshly created export is published after creation; if
 *   another job claimed the file while this attempt paused, publication fails
 *   closed and the claimed export is never unlinked;
 * - a legacy empty marker is repaired only under the lock after a re-read;
 *   a non-empty unowned export is never adopted.
 */
export async function openOwnedRetiredEekSink(options: {
  path: string;
  jobId: string;
  allowCreate: boolean;
  hooks?: YdbExportOwnershipHooks;
}): Promise<YdbJsonlRetiredEekSink> {
  // Fast path: an existing, exactly-owned export needs no lock to append.
  const owner = await readOwnerState(options.path);
  const size = await exportSize(options.path);
  if (owner.kind === 'owned') {
    if (owner.record.jobId !== options.jobId) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export is owned by another job',
        { path: options.path },
      );
    }
    if (size === undefined) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'owned escrow export is missing; refusing to create a replacement',
        { path: options.path },
      );
    }
    return YdbJsonlRetiredEekSink.openAppend({ path: options.path });
  }
  if (owner.kind === 'invalid') {
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'escrow export ownership marker is invalid',
      { path: options.path },
    );
  }

  const outcome = await withOwnerLock(options.path, options.jobId, async () => {
    const lockedOwner = await readOwnerState(options.path);
    const lockedSize = await exportSize(options.path);
    if (lockedOwner.kind === 'owned') {
      if (lockedOwner.record.jobId !== options.jobId) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          'escrow export is owned by another job',
          { path: options.path },
        );
      }
      return { kind: 'resume' as const };
    }
    if (lockedOwner.kind === 'invalid') {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export ownership marker is invalid',
        { path: options.path },
      );
    }
    if (lockedOwner.kind === 'empty') {
      if (lockedSize !== undefined && lockedSize > 0) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          'escrow export ownership marker is incomplete and the export may hold records',
          { path: options.path },
        );
      }
      if (!options.allowCreate) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          'escrow export ownership marker is incomplete for a job that already ' +
            'committed records',
          { path: options.path },
        );
      }
      await clearEmptyOwnerMarkerLocked(options.path, options.jobId);
      if (lockedSize !== undefined) {
        await publishOwnerLocked(options.path, options.jobId);
        return { kind: 'resume' as const };
      }
      return {
        kind: 'created' as const,
        sink: await YdbJsonlRetiredEekSink.open({ path: options.path }),
      };
    }
    // No ownership marker.
    if (lockedSize !== undefined && lockedSize > 0) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'escrow export exists without ownership; refusing to adopt an unrelated file',
        { path: options.path },
      );
    }
    if (!options.allowCreate) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'owned escrow export is missing; refusing to create a replacement for a job ' +
          'that already committed records',
        { path: options.path },
      );
    }
    if (lockedSize !== undefined) {
      // Zero-length export: interrupted initialization (marker not yet
      // published) or a harmless empty file. Claim it and append.
      await publishOwnerLocked(options.path, options.jobId);
      return { kind: 'resume' as const };
    }
    return {
      kind: 'created' as const,
      sink: await YdbJsonlRetiredEekSink.open({ path: options.path }),
    };
  });

  if (outcome.kind === 'resume') {
    return YdbJsonlRetiredEekSink.openAppend({ path: options.path });
  }
  try {
    // The creation step above may pause; ownership is published afterwards
    // with a fresh locked claim check.
    await options.hooks?.afterCreate?.();
    await publishCreatedExport(options.path, options.jobId, outcome.sink);
    return outcome.sink;
  } catch (error) {
    await outcome.sink.close().catch(() => undefined);
    throw error;
  }
}

/** Dependencies of the archival rewrap (spec §17.2, contract J.4). */
export interface YdbArchivalRewrapOptions extends YdbEscrowUnwrapDeps {
  /** Registered master provider used as the archival recipient. */
  master: YdbMasterKeyProvider;
}

function configuredRecipientReference(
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

function sameReference(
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
 * Archival rewrap of one retired EEK (spec §17.2): unwrap with the old parent,
 * immediately wrap with the archival recipient provider, and emit ONLY the
 * archival-wrapped bytes plus the recipient reference. The plaintext EEK exists
 * transiently and is zeroized before returning; the exportId and export
 * timestamp are preserved so retries deduplicate.
 *
 * An already archival-wrapped record is returned unchanged (idempotent retry).
 * Any non-taxonomy failure is normalized to `ENCRYPTION_ESCROW_WRITE_FAILED`.
 */
export async function rewrapRetiredEekForArchival(
  record: YdbRetiredEekRecord,
  options: YdbArchivalRewrapOptions,
): Promise<YdbRetiredEekRecord> {
  try {
    return await rewrapRetiredEekForArchivalInner(record, options);
  } catch (error) {
    if (error instanceof YdbEncryptionError) throw error;
    return fail(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
      'archival rewrap failed before batch commit',
    );
  }
}

async function rewrapRetiredEekForArchivalInner(
  record: YdbRetiredEekRecord,
  options: YdbArchivalRewrapOptions,
): Promise<YdbRetiredEekRecord> {
  assertRetiredEekRecord(record);
  if (record.wrapping.kind === 'recipient') {
    if (record.wrapping.reference.providerId !== options.master.providerId) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `retired EEK ${record.eek.id}:${record.eek.version} is already archival-wrapped ` +
          `by provider "${record.wrapping.reference.providerId}"`,
        { providerId: record.wrapping.reference.providerId },
      );
    }
    return record;
  }

  const { material, dataProviderId } = await unwrapRetiredEek(record, options);
  try {
    const master = options.master;
    const known = configuredRecipientReference(master);
    const provisional: YdbMasterKeyReference = known ?? {
      providerId: master.providerId,
      mekId: '',
      mekVersion: '',
    };
    const buildAad = (recipient: YdbMasterKeyReference): string =>
      retiredEekArchivalBinding(record, recipient, dataProviderId);
    const doWrap = (recipient: YdbMasterKeyReference) =>
      master.wrapKey({
        keyMaterial: material,
        purpose: 'eek',
        child: {
          purpose: 'eek',
          eekId: record.eek.id,
          eekVersion: record.eek.version,
        },
        ...(record.tenant !== undefined ? { tenant: record.tenant } : {}),
        entity: record.entity,
        dataProviderId,
        keyFormatId: record.eek.keyFormatId,
        aad: buildAad(recipient),
        ...(options.signal ? { signal: options.signal } : {}),
      });

    let wrapped: YdbMasterWrapKeyResult;
    const once = await doWrap(provisional);
    if (once.mek.providerId !== master.providerId) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `archival provider "${master.providerId}" returned a reference for a different ` +
          `provider "${once.mek.providerId}"`,
        { providerId: master.providerId },
      );
    }
    if (once.mek.mekId === '' || once.mek.mekVersion === '') {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `archival provider "${master.providerId}" returned an incomplete MEK reference`,
        { providerId: master.providerId },
      );
    }
    if (known !== undefined) {
      if (!sameReference(once.mek, known)) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          `archival provider "${master.providerId}" wrapped with a different MEK reference ` +
            `than configured`,
          { providerId: master.providerId },
        );
      }
      wrapped = once;
    } else {
      // The recipient reference is part of the wrap AAD; wrap again with the
      // resolved reference so a recovery can rebuild identical bytes.
      const referenceOnce: YdbMasterKeyReference = {
        providerId: once.mek.providerId,
        mekId: once.mek.mekId,
        mekVersion: once.mek.mekVersion,
      };
      wrapped = await doWrap(referenceOnce);
      if (!sameReference(wrapped.mek, referenceOnce)) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          `archival provider "${master.providerId}" changed the MEK version between wrap ` +
            `calls; the recipient reference would not match its AAD`,
          { providerId: master.providerId },
        );
      }
    }

    const archival: YdbRetiredEekRecord = {
      ...record,
      wrappedKey: encodeBase64(wrapped.wrappedKey),
      wrapping: {
        kind: 'recipient',
        reference: {
          providerId: wrapped.mek.providerId,
          mekId: wrapped.mek.mekId,
          mekVersion: wrapped.mek.mekVersion,
        },
        ...(wrapped.algorithmId !== undefined
          ? { algorithmId: wrapped.algorithmId }
          : {}),
      },
    };
    assertRetiredEekRecord(archival);
    return archival;
  } finally {
    material.fill(0);
  }
}

/** Options of the archival sink decorator. */
export interface YdbArchivalEscrowSinkOptions extends YdbArchivalRewrapOptions {
  /**
   * Maximum number of rewrapped records kept for byte-stable retry output
   * (default 1024; `0` disables reuse). Must be a finite nonnegative integer.
   * A fresh process may produce different archival bytes for the same
   * exportId because recipient wraps are randomized; recovery retains those
   * variants and accepts any wrap that unwraps.
   */
  retryCacheEntries?: number;
}

interface CachedArchivalRecord {
  exportId: string;
  retryKey: string;
  output: YdbRetiredEekRecord;
}

interface TrackedIdentity {
  identityKey: string;
  /** In-flight writers plus retained retry-cache entries. */
  refs: number;
}

/**
 * Sink decorator that applies the archival rewrap before delegating (spec
 * §17.2). Records reach the delegate already archival-wrapped, so the original
 * TEK-wrapped bytes never land in the export file.
 *
 * The input record is validated BEFORE any cache lookup, conflicts are
 * rejected, and concurrent writes of one export attempt share a single rewrap.
 * A rewrapped record is reused only for the same retry key (identity + exact
 * wrap) while it is retained, so an in-process retry emits the identical
 * serialized record even if the recipient provider randomizes its output.
 *
 * Memory is bounded: the retry cache is capped by `retryCacheEntries`, and the
 * identity bookkeeping holds an entry only while an export has an in-flight
 * write or a retained retry-cache entry. Delegate write/flush/close failures
 * are normalized to `ENCRYPTION_ESCROW_WRITE_FAILED`.
 */
export class YdbArchivalEscrowSink implements YdbRetiredEekSink {
  private readonly delegate: YdbRetiredEekSink;
  private readonly options: YdbArchivalEscrowSinkOptions;
  private readonly retryCache = new Map<string, CachedArchivalRecord>();
  private readonly identityRefs = new Map<string, TrackedIdentity>();
  private readonly inflight = new Map<string, Promise<YdbRetiredEekRecord>>();
  private readonly retryCacheEntries: number;
  private pending = new Set<Promise<void>>();
  private lastFailure: YdbEncryptionError | undefined;

  constructor(
    delegate: YdbRetiredEekSink,
    options: YdbArchivalEscrowSinkOptions,
  ) {
    this.delegate = delegate;
    this.options = options;
    this.retryCacheEntries = resolveRetryCacheEntries(
      options.retryCacheEntries,
      'YdbArchivalEscrowSink',
    );
  }

  /** Bounded-memory diagnostics: retained retry-cache entries. */
  get retryCacheSize(): number {
    return this.retryCache.size;
  }

  /** Bounded-memory diagnostics: export identities currently tracked. */
  get trackedIdentityCount(): number {
    return this.identityRefs.size;
  }

  /**
   * Starts one archival write and tracks it from the invocation moment, so a
   * later `flush()`/`close()` cannot overtake a pending rewrap.
   */
  write(record: YdbRetiredEekRecord): Promise<void> {
    const run = this.writeRecord(record);
    const tracked = run.catch((error: unknown) => {
      const failure =
        error instanceof YdbEncryptionError
          ? error
          : new YdbEncryptionError(
              'ENCRYPTION_ESCROW_WRITE_FAILED',
              'archival escrow write failed before batch commit',
            );
      this.lastFailure = failure;
      throw failure;
    });
    this.pending.add(tracked);
    void tracked.then(
      () => this.pending.delete(tracked),
      () => this.pending.delete(tracked),
    );
    return tracked;
  }

  /**
   * Durability barrier: waits for every pending archival write, rejects when a
   * preceding write failed, then flushes the delegate.
   */
  async flush(): Promise<void> {
    await this.drain();
    if (this.lastFailure !== undefined) throw this.lastFailure;
    try {
      await this.delegate.flush();
    } catch {
      return normalizeDelegateFailure();
    }
  }

  /** Waits for pending writes, then closes the delegate. */
  async close(): Promise<void> {
    await this.drain();
    try {
      await this.delegate.close();
    } catch {
      return normalizeDelegateFailure();
    }
  }

  private async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  private async writeRecord(record: YdbRetiredEekRecord): Promise<void> {
    try {
      assertRetiredEekRecord(record);
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `retired EEK record rejected before batch commit: ${describeError(error)}`,
      );
    }
    // Capture everything identity-related at invocation time: the caller owns
    // the record object and may mutate it while the rewrap is pending.
    const exportId = record.exportId;
    const identityKey = retiredEekIdentityKey(record);
    const retryKey = retiredEekRetryKey(record);
    this.claimIdentity(exportId, identityKey);
    try {
      const cached = this.retryCache.get(retryKey);
      if (cached !== undefined) {
        return await this.writeDelegate(cached.output);
      }
      let output = this.inflight.get(retryKey);
      if (output === undefined) {
        output = this.rewrap(record).then((archival) => {
          this.remember(exportId, identityKey, retryKey, archival);
          return archival;
        });
        this.inflight.set(retryKey, output);
      }
      try {
        await this.writeDelegate(await output);
      } finally {
        this.inflight.delete(retryKey);
      }
    } finally {
      this.releaseIdentity(exportId);
    }
  }

  private async rewrap(
    record: YdbRetiredEekRecord,
  ): Promise<YdbRetiredEekRecord> {
    try {
      return await rewrapRetiredEekForArchival(record, this.options);
    } catch (error) {
      if (error instanceof YdbEncryptionError) throw error;
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        'archival escrow write failed before batch commit',
      );
    }
  }

  private async writeDelegate(record: YdbRetiredEekRecord): Promise<void> {
    try {
      await this.delegate.write(record);
    } catch {
      return normalizeDelegateFailure();
    }
  }

  /**
   * Registers one identity reference for an export. The first reference records
   * the identity (a different one is a conflict); the last release drops it.
   */
  private claimIdentity(exportId: string, identityKey: string): void {
    const tracked = this.identityRefs.get(exportId);
    if (tracked !== undefined) {
      if (tracked.identityKey !== identityKey) {
        return fail(
          'ENCRYPTION_ESCROW_WRITE_FAILED',
          'a duplicate exportId carries conflicting record content',
        );
      }
      tracked.refs += 1;
      return;
    }
    this.identityRefs.set(exportId, { identityKey, refs: 1 });
  }

  private releaseIdentity(exportId: string): void {
    const tracked = this.identityRefs.get(exportId);
    if (tracked === undefined) return;
    tracked.refs -= 1;
    if (tracked.refs <= 0) this.identityRefs.delete(exportId);
  }

  private remember(
    exportId: string,
    identityKey: string,
    retryKey: string,
    output: YdbRetiredEekRecord,
  ): void {
    if (this.retryCacheEntries <= 0) return;
    if (this.retryCache.has(retryKey)) return;
    this.claimIdentity(exportId, identityKey);
    this.retryCache.set(retryKey, { exportId, retryKey, output });
    while (this.retryCache.size > this.retryCacheEntries) {
      const oldest = this.retryCache.entries().next();
      if (oldest.done) return;
      const [key, entry] = oldest.value;
      this.retryCache.delete(key);
      this.releaseIdentity(entry.exportId);
    }
  }
}

/**
 * Sink-boundary normalization: a delegate error is rebuilt with a fixed code
 * and message, so its original message/context (which may carry untrusted or
 * sensitive text) never escapes.
 */
function normalizeDelegateFailure(): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_ESCROW_WRITE_FAILED',
    'escrow sink failed before batch commit',
  );
}
