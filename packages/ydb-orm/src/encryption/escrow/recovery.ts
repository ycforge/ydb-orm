import { YdbEncryptionError } from '../errors.js';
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
  const byId = new Map<string, { record: YdbRetiredEekRecord; json: string }>();
  for (const item of records) {
    let record: YdbRetiredEekRecord;
    if (typeof item === 'string') {
      record = parseRetiredEekRecordLine(item);
    } else {
      assertRetiredEekRecord(item, 'ENCRYPTION_RECOVERY_INCOMPATIBLE');
      record = item;
    }
    const json = canonicalJson(record as unknown as CanonicalJsonValue);
    const existing = byId.get(record.exportId);
    if (existing !== undefined) {
      if (existing.json !== json) {
        return incompatible(
          `exportId ${record.exportId} appears twice with different content`,
          { exportId: record.exportId },
        );
      }
      continue;
    }
    byId.set(record.exportId, { record, json });
  }
  return [...byId.values()].map((entry) => entry.record);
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
    const detail =
      error instanceof YdbEncryptionError ? error.message : 'invalid envelope';
    return incompatible(`restored row envelope is unusable: ${detail}`, {
      table: row.tableName,
    });
  }
  if (envelope.mode !== row.scheme) {
    return incompatible(
      `restored row scheme "${row.scheme}" does not match envelope mode ` +
        `"${envelope.mode}"`,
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

/** Selects the single export record that matches table, PK and row EEK. */
function selectRecord(
  records: readonly YdbRetiredEekRecord[],
  eek: DecodedRow['eek'],
  tableName: string,
  primaryKeyValue: string,
): YdbRetiredEekRecord {
  const matches = records.filter(
    (record) =>
      record.entity.tableName === tableName &&
      record.entity.primaryKeyValue === primaryKeyValue,
  );
  if (matches.length === 0) {
    return incompatible(
      `no exported EEK matches ${tableName} pk ${primaryKeyValue}`,
      { table: tableName },
    );
  }
  const exact = matches.filter(
    (record) => record.eek.id === eek.id && record.eek.version === eek.version,
  );
  if (exact.length === 0) {
    return incompatible(
      `the row envelope references EEK ${eek.id}:${eek.version} but no exported EEK ` +
        `matches it`,
      { table: tableName, eekId: eek.id },
    );
  }
  if (exact.length > 1) {
    return incompatible(
      `more than one distinct exported EEK matches EEK ${eek.id}:${eek.version}`,
      { table: tableName, eekId: eek.id },
    );
  }
  if (exact[0].eek.keyFormatId !== eek.keyFormatId) {
    return incompatible(
      `exported EEK ${eek.id}:${eek.version} declares key format ` +
        `"${exact[0].eek.keyFormatId}" but the row envelope declares ` +
        `"${eek.keyFormatId}"`,
      { eekId: eek.id },
    );
  }
  return exact[0];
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

/** Validates the row/record/tenant/binding relationship (contract J.6). */
function prepareRecoveryRow(
  input: YdbExportedEekRecoveryInput,
  decoded: DecodedRow,
  record: YdbRetiredEekRecord,
): PreparedRow {
  const row = input.row;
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
  if (record.wrapping.kind !== 'recipient') {
    if (!sameWrapping(envelope.eek!.wrapping, record.wrapping)) {
      return incompatible(
        'the export record parent reference does not match the row envelope',
        { table: row.tableName, eekId: decoded.eek.id },
      );
    }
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
    envelope,
    ...(tenant !== undefined ? { tenant } : {}),
    entityName: record.entity.entityName,
    tableName: record.entity.tableName,
    primaryKeyValue: record.entity.primaryKeyValue,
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
  const record = selectRecord(
    records,
    decoded.eek,
    input.row.tableName,
    input.row.primaryKeyValue,
  );
  const prepared = prepareRecoveryRow(input, decoded, record);
  const selected = selectFields(input, prepared, record);
  const signal = input.signal ?? deps.signal;

  const eekMaterial = await unwrapRetiredEek(record, {
    ...deps,
    ...(signal ? { signal } : {}),
  });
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
        mode: prepared.envelope.mode,
        entityName: prepared.entityName,
        tableName: prepared.tableName,
        primaryKeyValue: prepared.primaryKeyValue,
        fieldName: field.name,
        providerId: field.providerId,
        key: fieldBindingKey(field.key),
        ...(prepared.tenant !== undefined ? { tenant: prepared.tenant } : {}),
        supplementaryAad: input.row.supplementaryAad?.[field.name] ?? '',
      });
      const dataKey: YdbDataKeyRef = {
        kind: 'eek',
        eek: {
          providerId: field.providerId,
          entityName: prepared.entityName,
          tableName: prepared.tableName,
          primaryKeyValue: prepared.primaryKeyValue,
          eekId: record.eek.id,
          eekVersion: record.eek.version,
        },
      };
      values[field.name] = await provider.decrypt({
        ciphertext: field.ciphertext,
        keyMaterial: eekMaterial.material,
        key: dataKey,
        aad,
        context: {
          entityName: prepared.entityName,
          tableName: prepared.tableName,
          fieldName: field.name,
        },
        ...(signal ? { signal } : {}),
      });
    }
    return {
      values,
      eek: { id: record.eek.id, version: record.eek.version },
    };
  } finally {
    zeroize(eekMaterial.material);
  }
}
