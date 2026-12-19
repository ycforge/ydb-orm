import { YdbEncryptionError } from '../errors.js';
import { YdbEncryptionProviderError } from '../providers/provider-errors.js';
import type { YdbEncryptionProviderRegistry } from '../providers/provider-registry.js';
import type { YdbMasterKeyProvider } from '../providers/master-key-provider.interface.js';
import type { YdbDataCryptoProvider } from '../providers/data-crypto-provider.interface.js';
import type { YdbEnvelopeEek } from '../envelope/types.js';
import type { YdbMasterKeyReference } from '../envelope/references.js';
import { encodeEekWrapBinding } from '../envelope/binding.js';
import { decodeBase64 } from '../envelope/codec.js';
import type { YdbRetiredEekRecord } from './retired-eek.js';

/**
 * Read-only key access required to unwrap a retired EEK under its original
 * TEK/MEK parent (contract J.6). `YdbKeyService` satisfies it structurally:
 * both escrow rewrap and recovery resolve the *exact* historical TEK and never
 * promote it to current.
 */
export interface YdbEscrowReadKeyAccess {
  unwrapEek(
    eek: YdbEnvelopeEek,
    rowContext: {
      entityName: string;
      tableName: string;
      primaryKeyValue: string;
      tenant?: { name: string; primaryKeyValue: string };
      dataProviderId?: string;
    },
    options?: {
      signal?: AbortSignal;
      dataProviders?: readonly YdbDataCryptoProvider[];
      masterProviders?: readonly YdbMasterKeyProvider[];
    },
  ): Promise<Uint8Array>;
}

/** Dependencies shared by archival rewrap and recovery. */
export interface YdbEscrowUnwrapDeps {
  /** Registered providers: data providers for TEK unwrap, masters for MEK/archival. */
  registry: YdbEncryptionProviderRegistry;
  /** Read-only key-table access; required unless every record is archival-wrapped. */
  keyService?: YdbEscrowReadKeyAccess;
  /** Overrides the AAD `dataProviderId` component for mixed-provider records. */
  dataProviderId?: string;
  signal?: AbortSignal;
}

/** Plaintext retired-EEK material resolved from one export record. */
export interface YdbUnwrappedRetiredEek {
  /** Plaintext EEK bytes; the caller MUST zeroize this buffer after use. */
  material: Uint8Array;
  /** Data provider id used as the EEK wrap binding component. */
  dataProviderId: string;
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

function notRegistered(providerId: string, role: 'data' | 'master'): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_PROVIDER_NOT_REGISTERED',
    `${role} provider "${providerId}" referenced by an exported EEK is not registered`,
    { providerId, role },
  );
}

/** Decodes the record's base64 wrapped bytes, mapping parse errors to recovery. */
export function decodeRetiredEekWrappedKey(
  record: YdbRetiredEekRecord,
): Uint8Array {
  try {
    return decodeBase64(record.wrappedKey, 'retired EEK wrappedKey');
  } catch {
    return incompatible(
      `exported EEK ${record.eek.id}:${record.eek.version} has a malformed wrappedKey`,
      { eekId: record.eek.id, eekVersion: record.eek.version },
    );
  }
}

/**
 * Data provider id used as the EEK wrap binding component (contract D.4
 * component 12). The record lists it per field, so the value must be
 * unambiguous: a TEK never wraps EEKs created by two different data providers.
 */
export function retiredEekEscrowDataProviderId(
  record: YdbRetiredEekRecord,
  override?: string,
): string {
  if (override !== undefined) return override;
  const ids = new Set<string>();
  for (const entry of Object.values(record.fields)) {
    ids.add(entry.providerId);
  }
  if (ids.size !== 1) {
    return incompatible(
      `exported EEK ${record.eek.id}:${record.eek.version} does not identify exactly one ` +
        `data provider (found ${ids.size}); pass an explicit dataProviderId`,
      { eekId: record.eek.id, providers: ids.size },
    );
  }
  return [...ids][0];
}

/**
 * Canonical EEK wrap binding of the archival recipient wrap (contract D.4).
 *
 * Both the rewrap and the recovery path rebuild the identical bytes from the
 * record and the recipient MEK reference, so an archival record can be
 * unwrapped without the original TEK.
 */
export function retiredEekArchivalBinding(
  record: YdbRetiredEekRecord,
  recipient: YdbMasterKeyReference,
  dataProviderId?: string,
): string {
  return encodeEekWrapBinding({
    tableName: record.entity.tableName,
    entityName: record.entity.entityName,
    primaryKeyValue: record.entity.primaryKeyValue,
    eekId: record.eek.id,
    eekVersion: record.eek.version,
    parent: { kind: 'mek', reference: recipient },
    ...(record.tenant !== undefined ? { tenant: record.tenant } : {}),
    dataProviderId: retiredEekEscrowDataProviderId(record, dataProviderId),
    keyFormatId: record.eek.keyFormatId,
  });
}

function mapMasterError(
  error: unknown,
  reference: YdbMasterKeyReference,
): never {
  if (error instanceof YdbEncryptionProviderError) {
    if (error.code === 'CRYPTO_KEY_NOT_FOUND') {
      throw new YdbEncryptionError(
        'ENCRYPTION_KEY_NOT_FOUND',
        `archival MEK ${reference.providerId}/${reference.mekId}/${reference.mekVersion} ` +
          `was not found`,
        { providerId: reference.providerId, mekId: reference.mekId },
      );
    }
    if (error.code === 'CRYPTO_KEY_DISABLED') {
      throw new YdbEncryptionError(
        'ENCRYPTION_KEY_DISABLED',
        `archival MEK ${reference.providerId}/${reference.mekId}/${reference.mekVersion} ` +
          `is disabled`,
        { providerId: reference.providerId, mekId: reference.mekId },
      );
    }
  }
  throw error;
}

/**
 * Unwraps one exported EEK with its exact original parent (TEK/MEK) or with
 * the archival recipient provider (contract J.6).
 *
 * The result is plaintext key material: callers must zeroize it in a `finally`
 * block and must never persist it. Disabled parents fail closed — there is no
 * fallback to another generation, provider or the current key.
 */
export async function unwrapRetiredEek(
  record: YdbRetiredEekRecord,
  deps: YdbEscrowUnwrapDeps,
): Promise<YdbUnwrappedRetiredEek> {
  const dataProviderId = retiredEekEscrowDataProviderId(
    record,
    deps.dataProviderId,
  );
  const wrappedKey = decodeRetiredEekWrappedKey(record);

  if (record.wrapping.kind === 'recipient') {
    const reference = record.wrapping.reference;
    const master = deps.registry.master.get(reference.providerId);
    if (!master) return notRegistered(reference.providerId, 'master');
    const aad = retiredEekArchivalBinding(record, reference, dataProviderId);
    try {
      const material = await master.unwrapKey({
        wrappedKey,
        mek: reference,
        aad,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      return { material, dataProviderId };
    } catch (error) {
      return mapMasterError(error, reference);
    }
  }

  if (record.wrapping.kind === 'tek' && record.tenant === undefined) {
    return incompatible(
      `exported EEK ${record.eek.id}:${record.eek.version} is TEK-wrapped but carries ` +
        `no tenant identity`,
      { eekId: record.eek.id },
    );
  }
  if (record.wrapping.kind === 'mek' && record.tenant !== undefined) {
    return incompatible(
      `exported EEK ${record.eek.id}:${record.eek.version} is MEK-wrapped but carries ` +
        `a tenant identity`,
      { eekId: record.eek.id },
    );
  }
  if (record.wrapping.kind === 'mek') {
    // A directly MEK-wrapped (per-entity) EEK needs no key table: the exact
    // recipient reference is part of the record.
    const reference = record.wrapping.reference;
    const master = deps.registry.master.get(reference.providerId);
    if (!master) return notRegistered(reference.providerId, 'master');
    const aad = encodeEekWrapBinding({
      tableName: record.entity.tableName,
      entityName: record.entity.entityName,
      primaryKeyValue: record.entity.primaryKeyValue,
      eekId: record.eek.id,
      eekVersion: record.eek.version,
      parent: { kind: 'mek', reference },
      dataProviderId,
      keyFormatId: record.eek.keyFormatId,
    });
    try {
      const material = await master.unwrapKey({
        wrappedKey,
        mek: reference,
        aad,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      return { material, dataProviderId };
    } catch (error) {
      return mapMasterError(error, reference);
    }
  }
  const keyService = deps.keyService;
  if (!keyService) {
    return incompatible(
      `exported EEK ${record.eek.id}:${record.eek.version} needs read-only key access to ` +
        `unwrap its original parent; pass the scope key service`,
      { eekId: record.eek.id },
    );
  }
  const eek: YdbEnvelopeEek = {
    id: record.eek.id,
    version: record.eek.version,
    keyFormatId: record.eek.keyFormatId,
    wrappedKey: record.wrappedKey,
    wrapping: record.wrapping,
  };
  const material = await keyService.unwrapEek(
    eek,
    {
      entityName: record.entity.entityName,
      tableName: record.entity.tableName,
      primaryKeyValue: record.entity.primaryKeyValue,
      ...(record.tenant !== undefined ? { tenant: record.tenant } : {}),
    },
    {
      dataProviders: [...deps.registry.data.values()],
      masterProviders: [...deps.registry.master.values()],
      ...(deps.signal ? { signal: deps.signal } : {}),
    },
  );
  return { material, dataProviderId };
}
