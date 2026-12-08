import { open } from 'node:fs/promises';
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
    const reference = wrapping.reference;
    if (!isRecord(reference)) {
      return fail(
        code,
        'retired EEK record.wrapping.reference must be an object',
      );
    }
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
    const reference = wrapping.reference;
    if (!isRecord(reference)) {
      return fail(
        code,
        'retired EEK record.wrapping.reference must be an object',
      );
    }
    for (const key of ['providerId', 'mekId', 'mekVersion']) {
      readString(reference, key, 'record.wrapping.reference', code);
    }
    return;
  }
  return fail(
    code,
    `retired EEK record.wrapping.kind ${JSON.stringify(kind)} is unknown`,
  );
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
    if (!isRecord(entry)) {
      return fail(code, `retired EEK record.fields.${name} must be an object`);
    }
    readString(entry, 'providerId', `record.fields.${name}`, code);
    const key = entry.key;
    if (!isRecord(key) || key.kind !== 'eek') {
      return fail(
        code,
        `retired EEK record.fields.${name}.key must be an "eek" key reference`,
      );
    }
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
  for (const key of ['entityName', 'tableName', 'primaryKeyValue']) {
    readString(entity, key, 'record.entity', code);
  }
  const eek = value.eek;
  if (!isRecord(eek)) {
    return fail(code, 'retired EEK record.eek must be an object');
  }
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
  /** Defaults to the current time; normalized to ISO 8601 UTC. */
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
  return `${canonicalJson(record as unknown as CanonicalJsonValue)}\n`;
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
}

/** Default port: `open(path, 'wx', 0o600)`; never overwrites an existing file. */
export const nodeRetiredEekFilePort: YdbRetiredEekFilePort = {
  async openExclusive(path, mode) {
    const handle = await open(path, 'wx', mode);
    try {
      // POSIX creation mode is masked by the process umask; make the intended
      // owner-only permissions explicit where the platform supports it.
      await handle.chmod(mode);
    } catch {
      // Best effort: not every platform/filesystem supports chmod.
    }
    return {
      write: async (chunk) => {
        await handle.write(chunk, null, 'utf8');
      },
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
  },
};

function describeError(error: unknown): string {
  if (error instanceof YdbEncryptionError) return error.message;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.name} (${code})` : error.name;
  }
  return typeof error;
}

/** Options of `YdbJsonlRetiredEekSink`. */
export interface YdbJsonlRetiredEekSinkOptions {
  /** Output file path; created exclusively with mode `0600`. */
  path: string;
  /** `fsync` after every record (default false; `flush()` is the commit barrier). */
  syncOnWrite?: boolean;
  /** File port override (tests); defaults to `nodeRetiredEekFilePort`. */
  port?: YdbRetiredEekFilePort;
}

/**
 * Streaming JSONL retired-EEK sink (spec §17, contract J.1/J.3/J.5).
 *
 * One canonical JSON record per line, bounded memory, owner-only permissions,
 * never overwrites an existing file. At-least-once: duplicate records keep the
 * same deterministic `exportId`, so consumers deduplicate. The caller MUST
 * `flush()` before committing the corresponding batch; a sink failure throws
 * `ENCRYPTION_ESCROW_WRITE_FAILED` and the batch must not commit.
 */
export class YdbJsonlRetiredEekSink implements YdbRetiredEekSink {
  private readonly handle: YdbRetiredEekFileHandle;
  private readonly syncOnWrite: boolean;
  private written = 0;
  private isClosed = false;

  private constructor(
    readonly path: string,
    handle: YdbRetiredEekFileHandle,
    syncOnWrite: boolean,
  ) {
    this.handle = handle;
    this.syncOnWrite = syncOnWrite;
  }

  /** Creates the sink, creating the output file exclusively. */
  static async open(
    options: YdbJsonlRetiredEekSinkOptions,
  ): Promise<YdbJsonlRetiredEekSink> {
    const port = options.port ?? nodeRetiredEekFilePort;
    let handle: YdbRetiredEekFileHandle;
    try {
      handle = await port.openExclusive(options.path, RETIRED_EEK_FILE_MODE);
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow file "${options.path}" could not be created: ${describeError(error)}`,
        { path: options.path },
      );
    }
    return new YdbJsonlRetiredEekSink(
      options.path,
      handle,
      options.syncOnWrite ?? false,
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

  async write(record: YdbRetiredEekRecord): Promise<void> {
    if (this.isClosed) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow file "${this.path}" is already closed`,
        { path: this.path },
      );
    }
    try {
      assertRetiredEekRecord(record);
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `retired EEK record rejected before batch commit: ${describeError(error)}`,
        { path: this.path },
      );
    }
    let line: string;
    try {
      line = retiredEekRecordLine(record);
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `retired EEK record could not be serialized: ${describeError(error)}`,
        { path: this.path },
      );
    }
    try {
      await this.handle.write(line);
      if (this.syncOnWrite) await this.handle.sync();
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow file "${this.path}" write failed before batch commit: ${describeError(error)}`,
        { path: this.path },
      );
    }
    this.written += 1;
  }

  /**
   * Durability barrier: the caller flushes the sink BEFORE the batch commits.
   * A rejected flush means the batch must not commit.
   */
  async flush(): Promise<void> {
    if (this.isClosed) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow file "${this.path}" is already closed`,
        { path: this.path },
      );
    }
    try {
      await this.handle.sync();
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow file "${this.path}" flush failed before batch commit: ${describeError(error)}`,
        { path: this.path },
      );
    }
  }

  /** Closes the file; idempotent. Call in the job's `finally` path. */
  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      await this.handle.close();
    } catch (error) {
      return fail(
        'ENCRYPTION_ESCROW_WRITE_FAILED',
        `escrow file "${this.path}" close failed: ${describeError(error)}`,
        { path: this.path },
      );
    }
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
 */
export async function rewrapRetiredEekForArchival(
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

/**
 * Sink decorator that applies the archival rewrap before delegating (spec
 * §17.2). Records reach the delegate already archival-wrapped, so the original
 * TEK-wrapped bytes never land in the export file.
 */
export class YdbArchivalEscrowSink implements YdbRetiredEekSink {
  private readonly delegate: YdbRetiredEekSink;
  private readonly options: YdbArchivalRewrapOptions;

  constructor(delegate: YdbRetiredEekSink, options: YdbArchivalRewrapOptions) {
    this.delegate = delegate;
    this.options = options;
  }

  async write(record: YdbRetiredEekRecord): Promise<void> {
    const archival = await rewrapRetiredEekForArchival(record, this.options);
    await this.delegate.write(archival);
  }

  flush(): Promise<void> {
    return this.delegate.flush();
  }

  close(): Promise<void> {
    return this.delegate.close();
  }
}
