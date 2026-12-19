import { YdbEncryptionError } from '../errors.js';
import { YdbEncryptionProviderError } from '../providers/provider-errors.js';
import type { YdbEncryptionProviderRegistry } from '../providers/provider-registry.js';
import type { YdbDataKeyRef } from '../providers/data-crypto-provider.interface.js';
import {
  ENVELOPE_FORMAT,
  type YdbEnvelopeEekWrapping,
  type YdbEnvelopeFieldKey,
  type YdbEnvelopeV1,
} from '../envelope/types.js';
import { decodeEnvelope } from '../envelope/codec.js';
import { encodeFieldBinding } from '../envelope/binding.js';
import {
  canonicalJson,
  type CanonicalJsonValue,
} from '../envelope/canonical-json.js';
import { fieldBindingKey } from '../envelope/identity.js';
import type { YdbRetiredEekRecord } from './retired-eek.js';
import {
  assertRetiredEekRecord,
  parseRetiredEekRecordLine,
  retiredEekExactKey,
  retiredEekExportIdForParent,
  retiredEekIdentityKey,
} from './jsonl-sink.js';
import { unwrapRetiredEek, type YdbEscrowUnwrapDeps } from './unwrap.js';

/**
 * Restored raw row handed to recovery (contract A.16 / J.6).
 *
 * The row is data only: recovery never writes it back. `ciphertext` carries the
 * exact historical bytes of the selected encrypted columns.
 */
export interface YdbExportedEekRecoveryRow {
  tableName: string;
  /** Canonical complete typed entity PK tuple (`pk:v1`). */
  primaryKeyValue: string;
  /** `_ydb_enc_scheme` value of the restored row. */
  scheme: string | null;
  /** `_ydb_envelope` bytes of the restored row. */
  envelopeBytes: Uint8Array | null;
  /** Historical field ciphertext by encrypted property name. */
  ciphertext: Record<string, Uint8Array>;
  /** Raw tenant FK value of the row, when the caller has it. */
  tenantPkValue?: string;
  /**
   * Historical supplementary AAD (contract D.4 component 14) per field.
   * Required only for entities with `@YdbSecurityAAD` fields; absent ⇒ `''`.
   */
  supplementaryAad?: Record<string, string>;
}

/** Input of `recoverWithExportedEek` (contract A.16). */
export interface YdbExportedEekRecoveryInput {
  /** Parsed export records or raw JSONL lines; duplicates deduplicate by exportId. */
  records: readonly (YdbRetiredEekRecord | string)[];
  row: YdbExportedEekRecoveryRow;
  /** Fields to decrypt; plaintext is returned for exactly these fields. */
  fields: readonly string[];
  signal?: AbortSignal;
}

/** Recovery result: plaintext only, for the explicit caller (contract A.16). */
export interface YdbExportedEekRecoveryResult {
  values: Record<string, string>;
  eek: { id: string; version: string };
}

/** Dependencies of `recoverWithExportedEek`. */
export interface YdbExportedEekRecoveryDeps extends YdbEscrowUnwrapDeps {
  /** Registered providers; only data providers used by the selected fields. */
  registry: YdbEncryptionProviderRegistry;
}

function incompatible(
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_RECOVERY_INCOMPATIBLE',
    detail,
    context,
  );
}

function zeroize(material: Uint8Array): void {
  try {
    material.fill(0);
  } catch {
    // Best effort.
  }
}

/** Parses, validates and deduplicates export records by `exportId`. */
export function parseExportedEekRecords(
  records: readonly (YdbRetiredEekRecord | string)[],
): YdbRetiredEekRecord[] {
  if (records.length === 0) {
    return incompatible('no exported EEK records were supplied');
  }
  const variants = new Map<
    string,
    { record: YdbRetiredEekRecord; exactKey: string }[]
  >();
  const identityKeys = new Map<string, string>();
  for (const item of records) {
    let record: YdbRetiredEekRecord;
    if (typeof item === 'string') {
      record = parseRetiredEekRecordLine(item);
    } else {
      assertRetiredEekRecord(item, 'ENCRYPTION_RECOVERY_INCOMPATIBLE');
      record = item;
    }
    const identityKey = retiredEekIdentityKey(record);
    const knownIdentity = identityKeys.get(record.exportId);
    if (knownIdentity !== undefined && knownIdentity !== identityKey) {
      return incompatible(
        'duplicate retry records share an exportId but disagree on their identity-bearing ' +
          'content',
      );
    }
    identityKeys.set(record.exportId, identityKey);
    // Exact-wrap dedupe: only byte-identical retries collapse; distinct
    // randomized wraps (including a different wrapping algorithm) are kept.
    const exactKey = retiredEekExactKey(record);
    const group = variants.get(record.exportId) ?? [];
    if (!group.some((entry) => entry.exactKey === exactKey)) {
      group.push({ record, exactKey });
      variants.set(record.exportId, group);
    }
  }
  // Retain every eligible wrap variant of an export; selection happens at
  // unwrap time so an unavailable first wrap cannot hide a usable duplicate.
  return [...variants.values()].flatMap((group) =>
    group.map((entry) => entry.record),
  );
}

interface DecodedRow {
  envelope: YdbEnvelopeV1;
  eek: { id: string; version: string; keyFormatId: string };
}

/** Decodes the restored row envelope and its row EEK identity. */
function decodeRecoveryRowEnvelope(
  input: YdbExportedEekRecoveryInput,
): DecodedRow {
  const row = input.row;
  if (row.scheme === null || row.scheme.length === 0) {
    return incompatible(
      `restored row "${row.tableName}" has no envelope scheme and cannot use an exported EEK`,
      { table: row.tableName },
    );
  }
  if (
    !(row.envelopeBytes instanceof Uint8Array) ||
    row.envelopeBytes.length === 0
  ) {
    return incompatible(
      `restored row "${row.tableName}" has no envelope bytes`,
      { table: row.tableName },
    );
  }
  let envelope: YdbEnvelopeV1;
  try {
    envelope = decodeEnvelope(row.envelopeBytes);
  } catch (error) {
    // The downstream envelope message can echo untrusted envelope values, so
    // only the recognized taxonomy code is forwarded.
    const code =
      error instanceof YdbEncryptionError
        ? error.code
        : 'ENCRYPTION_ENVELOPE_INVALID';
    return incompatible(`restored row envelope is unusable (${code})`, {
      table: row.tableName,
    });
  }
  if (envelope.mode !== row.scheme) {
    return incompatible(
      'the restored row scheme column does not match the envelope mode',
      { table: row.tableName },
    );
  }
  if (envelope.mode === 'per-tenant' || !envelope.eek) {
    return incompatible(
      `restored row "${row.tableName}" has no row EEK to recover`,
      { table: row.tableName },
    );
  }
  return { envelope, eek: envelope.eek };
}

/**
 * Selects all eligible wrap variants of the export record that matches the
 * table, PK and row EEK generation. Variants share one exportId and differ only
 * in the randomized archival wrap; selection happens at unwrap time.
 */
function selectRecordVariants(
  records: readonly YdbRetiredEekRecord[],
  eek: DecodedRow['eek'],
  tableName: string,
  primaryKeyValue: string,
): YdbRetiredEekRecord[] {
  const matches = records.filter(
    (record) =>
      record.entity.tableName === tableName &&
      record.entity.primaryKeyValue === primaryKeyValue,
  );
  if (matches.length === 0) {
    return incompatible('no exported EEK matches the restored row identity', {
      table: tableName,
    });
  }
  const exact = matches.filter(
    (record) => record.eek.id === eek.id && record.eek.version === eek.version,
  );
  if (exact.length === 0) {
    return incompatible(
      'the row envelope references an EEK generation that no export record covers',
      { table: tableName, eekId: eek.id },
    );
  }
  const exportIds = new Set(exact.map((record) => record.exportId));
  if (exportIds.size > 1) {
    return incompatible(
      'more than one distinct exported EEK matches the row envelope generation',
      { table: tableName, eekId: eek.id },
    );
  }
  for (const record of exact) {
    if (record.eek.keyFormatId !== eek.keyFormatId) {
      return incompatible(
        'the exported EEK and the row envelope disagree on the key format',
        { eekId: eek.id },
      );
    }
  }
  return exact;
}

function sameWrapping(
  left: YdbEnvelopeEekWrapping,
  right: YdbRetiredEekRecord['wrapping'],
): boolean {
  if (left.kind !== right.kind) return false;
  return (
    canonicalJson(left.reference as unknown as CanonicalJsonValue) ===
    canonicalJson(right.reference as unknown as CanonicalJsonValue)
  );
}

interface PreparedRow {
  envelope: YdbEnvelopeV1;
  tenant?: { name: string; primaryKeyValue: string };
  entityName: string;
  tableName: string;
  primaryKeyValue: string;
}

interface PreparedRecovery {
  prepared: PreparedRow;
  /** Variants whose wrap matches the authenticated row envelope parent. */
  eligible: YdbRetiredEekRecord[];
}

/** Validates the row/record/tenant/binding relationship (contract J.6). */
function prepareRecoveryRow(
  input: YdbExportedEekRecoveryInput,
  decoded: DecodedRow,
  variants: readonly YdbRetiredEekRecord[],
): PreparedRecovery {
  const row = input.row;
  const record = variants[0];
  if (row.tableName !== record.entity.tableName) {
    return incompatible(
      `restored row table "${row.tableName}" does not match the exported EEK table ` +
        `"${record.entity.tableName}"`,
      { table: row.tableName },
    );
  }
  if (row.primaryKeyValue !== record.entity.primaryKeyValue) {
    return incompatible(
      'restored row primary key does not match the exported EEK',
      { table: row.tableName },
    );
  }
  const envelope = decoded.envelope;
  // Keep only the wraps that belong to this row: a non-archival record must
  // carry the exact envelope parent, and an archival record must carry the full
  // J.2 id recomputed from the envelope parent (it has no original reference).
  const eligible = variants.filter((variant) => {
    if (variant.wrapping.kind === 'recipient') {
      return (
        retiredEekExportIdForParent(variant, envelope.eek!.wrapping) ===
        variant.exportId
      );
    }
    return sameWrapping(envelope.eek!.wrapping, variant.wrapping);
  });
  if (eligible.length === 0) {
    return incompatible(
      'no exported EEK wrap matches the row envelope parent reference',
      { table: row.tableName, eekId: decoded.eek.id },
    );
  }

  const tenant = envelope.tenant;
  if (envelope.mode === 'full') {
    if (tenant === undefined) {
      return incompatible(
        `full-mode row "${row.tableName}" envelope has no tenant identity`,
        { table: row.tableName },
      );
    }
    if (
      record.tenant === undefined ||
      record.tenant.name !== tenant.name ||
      record.tenant.primaryKeyValue !== tenant.primaryKeyValue
    ) {
      return incompatible(
        'the exported EEK tenant does not match the row envelope tenant',
        { table: row.tableName },
      );
    }
    if (
      row.tenantPkValue !== undefined &&
      row.tenantPkValue !== tenant.primaryKeyValue
    ) {
      return incompatible(
        'the restored row tenant column does not match the row envelope tenant',
        { table: row.tableName },
      );
    }
  } else if (tenant !== undefined || record.tenant !== undefined) {
    return incompatible(
      `per-entity row "${row.tableName}" must not carry a tenant identity`,
      { table: row.tableName },
    );
  }

  return {
    prepared: {
      envelope,
      ...(tenant !== undefined ? { tenant } : {}),
      entityName: record.entity.entityName,
      tableName: record.entity.tableName,
      primaryKeyValue: record.entity.primaryKeyValue,
    },
    eligible,
  };
}

interface SelectedField {
  name: string;
  providerId: string;
  ciphertext: Uint8Array;
  key: YdbEnvelopeFieldKey;
}

/** Resolves the selected fields and their historical ciphertext. */
function selectFields(
  input: YdbExportedEekRecoveryInput,
  prepared: PreparedRow,
  record: YdbRetiredEekRecord,
): SelectedField[] {
  if (input.fields.length === 0) {
    return incompatible('no fields were selected for recovery');
  }
  const seen = new Set<string>();
  const selected: SelectedField[] = [];
  for (const name of input.fields) {
    if (seen.has(name)) {
      return incompatible(`field "${name}" was selected twice`, {
        field: name,
      });
    }
    seen.add(name);
    const entry = prepared.envelope.fields[name];
    if (entry === undefined) {
      return incompatible(
        `the restored row envelope defines no encrypted field "${name}"`,
        { table: prepared.tableName, field: name },
      );
    }
    if (entry.key.kind !== 'eek') {
      return incompatible(
        `field "${name}" does not use a row EEK and cannot be recovered from this export`,
        { table: prepared.tableName, field: name },
      );
    }
    const recordEntry = record.fields[name];
    if (recordEntry === undefined) {
      return incompatible(`the exported EEK does not list field "${name}"`, {
        table: prepared.tableName,
        field: name,
      });
    }
    if (recordEntry.providerId !== entry.providerId) {
      return incompatible(
        `field "${name}" provider "${entry.providerId}" differs from the exported ` +
          `provider "${recordEntry.providerId}"`,
        { table: prepared.tableName, field: name },
      );
    }
    if (
      recordEntry.key.kind !== 'eek' ||
      recordEntry.key.eekId !== entry.key.eekId ||
      recordEntry.key.eekVersion !== entry.key.eekVersion
    ) {
      return incompatible(
        `field "${name}" key reference differs from the export record`,
        { table: prepared.tableName, field: name },
      );
    }
    const ciphertext = input.row.ciphertext[name];
    if (!(ciphertext instanceof Uint8Array) || ciphertext.length === 0) {
      return incompatible(
        `the restored row has no ciphertext for field "${name}"`,
        { table: prepared.tableName, field: name },
      );
    }
    selected.push({
      name,
      providerId: entry.providerId,
      ciphertext,
      key: entry.key,
    });
  }
  return selected;
}

/**
 * Recovers plaintext of selected fields from a restored raw row and its
 * exported (retired) EEKs (spec §18, contract J.6).
 *
 * The exported EEK is unwrapped with its exact original parent (read-only key
 * access) or with the archival recipient provider, then each selected field is
 * decrypted with the historical provider and the byte-exact canonical binding.
 *
 * Recovery NEVER writes keys or rows into live tables, never imports an EEK,
 * never makes an old TEK current and never bypasses a disabled key/provider.
 * Plaintext exists only in the returned object; transient key material is
 * zeroized best-effort.
 */
export async function recoverWithExportedEek(
  input: YdbExportedEekRecoveryInput,
  deps: YdbExportedEekRecoveryDeps,
): Promise<YdbExportedEekRecoveryResult> {
  const records = parseExportedEekRecords(input.records);
  const decoded = decodeRecoveryRowEnvelope(input);
  const variants = selectRecordVariants(
    records,
    decoded.eek,
    input.row.tableName,
    input.row.primaryKeyValue,
  );
  const prepared = prepareRecoveryRow(input, decoded, variants);
  const selected = selectFields(input, prepared.prepared, prepared.eligible[0]);
  const signal = input.signal ?? deps.signal;

  const unwrapped = await unwrapVariant(prepared.eligible, {
    ...deps,
    ...(signal ? { signal } : {}),
  });
  const record = unwrapped.record;
  const eekMaterial = unwrapped.material;
  try {
    const values: Record<string, string> = {};
    for (const field of selected) {
      const provider = deps.registry.data.get(field.providerId);
      if (!provider) {
        throw new YdbEncryptionError(
          'ENCRYPTION_PROVIDER_NOT_REGISTERED',
          `data provider "${field.providerId}" referenced by exported EEK ` +
            `${record.eek.id}:${record.eek.version} is not registered`,
          { providerId: field.providerId },
        );
      }
      if (provider.keyFormatId !== record.eek.keyFormatId) {
        throw new YdbEncryptionError(
          'ENCRYPTION_PROVIDER_INCOMPATIBLE',
          `data provider "${provider.providerId}" (${provider.keyFormatId}) cannot ` +
            `decrypt with the exported EEK format "${record.eek.keyFormatId}"`,
          { providerId: provider.providerId },
        );
      }
      const aad = encodeFieldBinding({
        format: ENVELOPE_FORMAT,
        mode: prepared.prepared.envelope.mode,
        entityName: prepared.prepared.entityName,
        tableName: prepared.prepared.tableName,
        primaryKeyValue: prepared.prepared.primaryKeyValue,
        fieldName: field.name,
        providerId: field.providerId,
        key: fieldBindingKey(field.key),
        ...(prepared.prepared.tenant !== undefined
          ? { tenant: prepared.prepared.tenant }
          : {}),
        supplementaryAad: input.row.supplementaryAad?.[field.name] ?? '',
      });
      const dataKey: YdbDataKeyRef = {
        kind: 'eek',
        eek: {
          providerId: field.providerId,
          entityName: prepared.prepared.entityName,
          tableName: prepared.prepared.tableName,
          primaryKeyValue: prepared.prepared.primaryKeyValue,
          eekId: record.eek.id,
          eekVersion: record.eek.version,
        },
      };
      try {
        values[field.name] = await provider.decrypt({
          ciphertext: field.ciphertext,
          keyMaterial: eekMaterial,
          key: dataKey,
          aad,
          context: {
            entityName: prepared.prepared.entityName,
            tableName: prepared.prepared.tableName,
            fieldName: field.name,
          },
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        throw mapDecryptionFailure(error, field.name);
      }
    }
    return {
      values,
      eek: { id: record.eek.id, version: record.eek.version },
    };
  } finally {
    zeroize(eekMaterial);
  }
}

/**
 * Unwraps the EEK from the first eligible wrap variant.
 *
 * Duplicate retries may carry several archival wraps of the same export (a
 * randomized recipient produces different bytes). A variant whose parent key is
 * unavailable or disabled must not hide a usable duplicate, so availability
 * failures fall through to the next variant; an authentication/binding failure
 * is not retried (it signals tampering). When every variant is unavailable the
 * most actionable error is surfaced.
 */
async function unwrapVariant(
  variants: readonly YdbRetiredEekRecord[],
  deps: YdbEscrowUnwrapDeps,
): Promise<{ record: YdbRetiredEekRecord; material: Uint8Array }> {
  const failures: RecoveryWrapFailure[] = [];
  for (const record of variants) {
    try {
      const { material } = await unwrapRetiredEek(record, deps);
      return { record, material };
    } catch (error) {
      const mapped = mapUnwrapFailure(error);
      failures.push(mapped);
      if (!isAvailabilityFailure(mapped)) throw mapped;
    }
  }
  failures.sort(compareUnwrapFailures);
  throw failures[0];
}

/** Unwrap failure that can cross the recovery boundary: fixed messages only. */
type RecoveryWrapFailure = YdbEncryptionError | YdbEncryptionProviderError;

const UNWRAP_FAILURE_PRIORITY: readonly YdbEncryptionError['code'][] = [
  'ENCRYPTION_PROVIDER_INCOMPATIBLE',
  'ENCRYPTION_RECOVERY_INCOMPATIBLE',
  'ENCRYPTION_KEY_DISABLED',
  'ENCRYPTION_KEY_NOT_FOUND',
  'ENCRYPTION_PROVIDER_NOT_REGISTERED',
];

/** Provider outages rank with key unavailability, not with corrupt exports. */
const PROVIDER_OUTAGE_RANK = 3;

function compareUnwrapFailures(
  left: RecoveryWrapFailure,
  right: RecoveryWrapFailure,
): number {
  const rank = (error: RecoveryWrapFailure): number => {
    if (error instanceof YdbEncryptionError) {
      const index = UNWRAP_FAILURE_PRIORITY.indexOf(error.code);
      return index === -1 ? UNWRAP_FAILURE_PRIORITY.length : index;
    }
    return error.code === 'CRYPTO_PROVIDER_UNAVAILABLE'
      ? PROVIDER_OUTAGE_RANK
      : 0;
  };
  return rank(left) - rank(right);
}

/**
 * Availability failures may be retried with another eligible wrap: a missing or
 * disabled key generation, an unregistered historical provider, or a provider
 * outage. Authentication/binding failures are not retried.
 */
function isAvailabilityFailure(error: RecoveryWrapFailure): boolean {
  if (error instanceof YdbEncryptionError) {
    return (
      error.code === 'ENCRYPTION_KEY_NOT_FOUND' ||
      error.code === 'ENCRYPTION_KEY_DISABLED' ||
      error.code === 'ENCRYPTION_PROVIDER_NOT_REGISTERED'
    );
  }
  return error.code === 'CRYPTO_PROVIDER_UNAVAILABLE';
}

const PRESERVED_UNWRAP_CODES: readonly YdbEncryptionError['code'][] = [
  'ENCRYPTION_KEY_NOT_FOUND',
  'ENCRYPTION_KEY_DISABLED',
  'ENCRYPTION_PROVIDER_NOT_REGISTERED',
  'ENCRYPTION_PROVIDER_INCOMPATIBLE',
  'ENCRYPTION_RECOVERY_INCOMPATIBLE',
];

/**
 * Rebuilds an unwrap failure with a fixed message while preserving recognized
 * codes (including recognized provider codes such as an outage), so callers can
 * still distinguish an unavailable provider from an unusable export.
 */
function mapUnwrapFailure(error: unknown): RecoveryWrapFailure {
  if (error instanceof YdbEncryptionProviderError) {
    switch (error.code) {
      case 'CRYPTO_KEY_NOT_FOUND':
        return new YdbEncryptionError(
          'ENCRYPTION_KEY_NOT_FOUND',
          'the parent key of the exported EEK is unavailable',
        );
      case 'CRYPTO_KEY_DISABLED':
        return new YdbEncryptionError(
          'ENCRYPTION_KEY_DISABLED',
          'the parent key of the exported EEK is disabled',
        );
      case 'CRYPTO_AUTHENTICATION_FAILED':
        return new YdbEncryptionError(
          'ENCRYPTION_RECOVERY_INCOMPATIBLE',
          'the exported EEK wrap does not authenticate',
        );
      case 'CRYPTO_PROVIDER_UNAVAILABLE':
        return new YdbEncryptionProviderError(
          'CRYPTO_PROVIDER_UNAVAILABLE',
          'the recovery provider is unavailable while unwrapping the exported EEK',
        );
      case 'CRYPTO_INVALID_KEY_REFERENCE':
        return new YdbEncryptionProviderError(
          'CRYPTO_INVALID_KEY_REFERENCE',
          'the exported EEK wrap reference is invalid',
        );
      case 'CRYPTO_UNSUPPORTED_OPERATION':
        return new YdbEncryptionProviderError(
          'CRYPTO_UNSUPPORTED_OPERATION',
          'the provider does not support unwrapping the exported EEK',
        );
      default:
        return new YdbEncryptionError(
          'ENCRYPTION_RECOVERY_INCOMPATIBLE',
          'the exported EEK could not be unwrapped',
        );
    }
  }
  if (error instanceof YdbEncryptionError) {
    if (PRESERVED_UNWRAP_CODES.includes(error.code)) {
      return new YdbEncryptionError(
        error.code,
        'the exported EEK could not be unwrapped',
      );
    }
  }
  return new YdbEncryptionError(
    'ENCRYPTION_RECOVERY_INCOMPATIBLE',
    'the exported EEK could not be unwrapped',
  );
}

function mapDecryptionFailure(
  error: unknown,
  field: string,
): RecoveryWrapFailure {
  if (error instanceof YdbEncryptionProviderError) {
    switch (error.code) {
      case 'CRYPTO_AUTHENTICATION_FAILED':
        return new YdbEncryptionError(
          'ENCRYPTION_RECOVERY_INCOMPATIBLE',
          'the restored ciphertext does not authenticate with the exported EEK and ' +
            'reconstructed binding',
          { field },
        );
      case 'CRYPTO_KEY_NOT_FOUND':
        return new YdbEncryptionError(
          'ENCRYPTION_KEY_NOT_FOUND',
          'the key required to decrypt a restored field is unavailable',
          { field },
        );
      case 'CRYPTO_KEY_DISABLED':
        return new YdbEncryptionError(
          'ENCRYPTION_KEY_DISABLED',
          'the key required to decrypt a restored field is disabled',
          { field },
        );
      case 'CRYPTO_PROVIDER_UNAVAILABLE':
        return new YdbEncryptionProviderError(
          'CRYPTO_PROVIDER_UNAVAILABLE',
          'the recovery provider is unavailable',
          { field },
        );
      case 'CRYPTO_INVALID_KEY_REFERENCE':
        return new YdbEncryptionProviderError(
          'CRYPTO_INVALID_KEY_REFERENCE',
          'the provider rejected the restored field key reference',
          { field },
        );
      case 'CRYPTO_UNSUPPORTED_OPERATION':
        return new YdbEncryptionProviderError(
          'CRYPTO_UNSUPPORTED_OPERATION',
          'the provider does not support restoring this field',
          { field },
        );
      default:
        return new YdbEncryptionError(
          'ENCRYPTION_RECOVERY_INCOMPATIBLE',
          'the recovery provider could not decrypt the restored field',
          { field },
        );
    }
  }
  if (error instanceof YdbEncryptionError) {
    return new YdbEncryptionError(
      error.code,
      'restored field decryption failed',
      {
        field,
      },
    );
  }
  return new YdbEncryptionError(
    'ENCRYPTION_RECOVERY_INCOMPATIBLE',
    'restored field decryption failed',
    { field },
  );
}
