import { expect } from '@jest/globals';
import {
  ENVELOPE_FORMAT,
  buildRetiredEekRecord,
  encodeBase64,
  encodeEekWrapBinding,
  encodeEnvelope,
  encodeFieldBinding,
  encodeTekWrapBinding,
  type YdbDataKeyRef,
  type YdbEnvelopeV1,
  type YdbEnvelopeFieldKey,
  type YdbExportedEekRecoveryRow,
  type YdbMasterKeyProvider,
  type YdbMasterKeyReference,
  type YdbRetiredEekRecord,
  type YdbTenantKeyReference,
} from '../../src/index.js';
import type { YdbEncryptionProviderRegistry } from '../../src/encryption/providers/provider-registry.js';
import type { YdbEscrowReadKeyAccess } from '../../src/encryption/escrow/unwrap.js';
import {
  AuthenticatedStubDataCryptoProvider,
  AuthenticatedStubMasterKeyProvider,
  authenticatedStubEncryptionStack,
} from './envelope-providers.js';

/**
 * Deterministic escrow/recovery fixtures built ONLY from the public API.
 * They use the authenticated stub providers, so every wrap/decrypt binding is
 * checked byte-for-byte exactly as production providers would.
 */

export const ENTITY_PK =
  '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]';
export const TENANT_PK =
  '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]';
export const EEK_ID = 'eek-01';
export const EEK_VERSION = '1';
export const TEK_ID = 'tek-org-01';
export const TEK_VERSION = '3';
export const EXPORTED_AT = new Date('2026-12-08T00:00:00.000Z');
export const EEK_MARKER = 'EEK-PLAINTEXT-MARKER-0123456789abcd';
export const SECRET_PLAINTEXT = 'card 4111 1111 1111 1111';
export const LAZY_PLAINTEXT = 'lazy secret value';

/** Deterministic 32-byte key material carrying a searchable marker. */
export function markerKey(marker = EEK_MARKER): Uint8Array {
  const bytes = new Uint8Array(32);
  const source = Buffer.from(marker, 'utf8');
  bytes.set(source.slice(0, bytes.length), 0);
  return bytes;
}

export function tenantReference(dataProviderId: string): YdbTenantKeyReference {
  return {
    providerId: dataProviderId,
    tenantName: 'org',
    tenantPrimaryKeyValue: TENANT_PK,
    tekId: TEK_ID,
    tekVersion: TEK_VERSION,
  };
}

/** Full-mode escrow fixture: TEK-wrapped EEK + one non-lazy and one lazy field. */
export interface FullModeFixture {
  data: AuthenticatedStubDataCryptoProvider;
  master: AuthenticatedStubMasterKeyProvider;
  tenant: { name: string; primaryKeyValue: string };
  tenantRef: YdbTenantKeyReference;
  eekMaterial: Uint8Array;
  wrappedKey: Uint8Array;
  envelope: YdbEnvelopeV1;
  envelopeBytes: Uint8Array;
  ciphertext: Record<string, Uint8Array>;
  record: YdbRetiredEekRecord;
  row: YdbExportedEekRecoveryRow;
}

export async function fullModeFixture(): Promise<FullModeFixture> {
  const stack = authenticatedStubEncryptionStack('escrow');
  const { data, master } = stack;
  const tenant = { name: 'org', primaryKeyValue: TENANT_PK };
  const tenantRef = tenantReference(data.providerId);
  const entity = {
    entityName: 'Order',
    tableName: 'orders',
    primaryKeyValue: ENTITY_PK,
  };
  const eekMaterial = markerKey();
  const wrapped = await data.wrapKey({
    keyMaterial: eekMaterial,
    purpose: 'eek',
    eek: { eekId: EEK_ID, eekVersion: EEK_VERSION },
    parentTek: tenantRef,
    parentTekMaterial: markerKey('TEK-PLAINTEXT-NOT-USED'),
    tenant,
    entity,
    keyFormatId: data.keyFormatId,
    aad: encodeEekWrapBinding({
      tableName: entity.tableName,
      entityName: entity.entityName,
      primaryKeyValue: entity.primaryKeyValue,
      eekId: EEK_ID,
      eekVersion: EEK_VERSION,
      parent: { kind: 'tek', reference: tenantRef },
      tenant,
      dataProviderId: data.providerId,
      keyFormatId: data.keyFormatId,
    }),
  });

  const fields: YdbEnvelopeV1['fields'] = {
    secret: {
      providerId: data.providerId,
      algorithmId: 'stub.field',
      key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
    },
    hidden: {
      providerId: data.providerId,
      algorithmId: 'stub.field',
      key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
    },
  };
  const ciphertext: Record<string, Uint8Array> = {};
  for (const [name, plaintext] of [
    ['secret', SECRET_PLAINTEXT],
    ['hidden', LAZY_PLAINTEXT],
  ] as const) {
    const key: YdbDataKeyRef = {
      kind: 'eek',
      eek: {
        providerId: data.providerId,
        entityName: entity.entityName,
        tableName: entity.tableName,
        primaryKeyValue: entity.primaryKeyValue,
        eekId: EEK_ID,
        eekVersion: EEK_VERSION,
      },
    };
    ciphertext[name] = (
      await data.encrypt({
        plaintext,
        keyMaterial: eekMaterial,
        key,
        aad: fieldBinding(
          name,
          data.providerId,
          { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
          tenant,
        ),
        context: {
          entityName: entity.entityName,
          tableName: entity.tableName,
          fieldName: name,
        },
      })
    ).ciphertext;
  }

  const envelope: YdbEnvelopeV1 = {
    format: ENVELOPE_FORMAT,
    mode: 'full',
    tenant,
    eek: {
      id: EEK_ID,
      version: EEK_VERSION,
      keyFormatId: data.keyFormatId,
      wrappedKey: encodeBase64(wrapped.wrappedKey),
      wrapping: { kind: 'tek', reference: tenantRef, algorithmId: 'stub.data' },
    },
    fields,
  };

  const record = buildRetiredEekRecord({
    tenant,
    entity,
    eek: {
      id: EEK_ID,
      version: EEK_VERSION,
      keyFormatId: data.keyFormatId,
    },
    wrappedKey: wrapped.wrappedKey,
    wrapping: {
      kind: 'tek',
      reference: tenantRef,
      algorithmId: 'stub.data',
    },
    fields: {
      secret: {
        providerId: data.providerId,
        key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
      },
      hidden: {
        providerId: data.providerId,
        key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
      },
    },
    exportedAt: EXPORTED_AT,
  });

  return {
    data,
    master,
    tenant,
    tenantRef,
    eekMaterial,
    wrappedKey: wrapped.wrappedKey,
    envelope,
    envelopeBytes: encodeEnvelope(envelope),
    ciphertext,
    record,
    row: {
      tableName: entity.tableName,
      primaryKeyValue: entity.primaryKeyValue,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(envelope),
      ciphertext,
      tenantPkValue: TENANT_PK,
    },
  };
}

/** Canonical field binding used by fixtures (mirrors the runtime exactly). */
export function fieldBinding(
  fieldName: string,
  providerId: string,
  key: YdbEnvelopeFieldKey,
  tenant?: { name: string; primaryKeyValue: string },
  supplementaryAad?: string,
): string {
  return encodeFieldBinding({
    format: ENVELOPE_FORMAT,
    mode: 'full',
    entityName: 'Order',
    tableName: 'orders',
    primaryKeyValue: ENTITY_PK,
    fieldName,
    providerId,
    key:
      key.kind === 'eek'
        ? { kind: 'eek', eekId: key.eekId, eekVersion: key.eekVersion }
        : {
            kind: 'tek',
            tekId: key.reference.tekId,
            tekVersion: key.reference.tekVersion,
          },
    ...(tenant !== undefined ? { tenant } : {}),
    ...(supplementaryAad !== undefined ? { supplementaryAad } : {}),
  });
}

/** Registry with one data provider and zero or more master providers. */
export function providerRegistry(
  data?: AuthenticatedStubDataCryptoProvider,
  master?: YdbMasterKeyProvider | readonly YdbMasterKeyProvider[],
): YdbEncryptionProviderRegistry {
  const masters =
    master === undefined ? [] : Array.isArray(master) ? master : [master];
  return {
    master: new Map(masters.map((provider) => [provider.providerId, provider])),
    data: new Map(data !== undefined ? [[data.providerId, data] as const] : []),
    blindIndex: new Map(),
    masterWriteId: masters[0]?.providerId ?? '',
    dataWriteId: data?.providerId ?? '',
  };
}

/** Recording read-only key access fake (returns the SAME buffer to observe zeroize). */
export interface StaticKeyAccess extends YdbEscrowReadKeyAccess {
  readonly calls: Array<{
    eek: unknown;
    rowContext: Record<string, unknown>;
  }>;
}

export function staticKeyAccess(
  material: Uint8Array,
  onUnwrap?: (input: {
    eek: unknown;
    rowContext: Record<string, unknown>;
  }) => void,
): StaticKeyAccess {
  const calls: StaticKeyAccess['calls'] = [];
  return {
    calls,
    unwrapEek(eek, rowContext) {
      const call = { eek, rowContext: { ...rowContext } };
      calls.push(call);
      onUnwrap?.(call);
      return Promise.resolve(material);
    },
  };
}

/** Asserts an error of the encryption taxonomy has the expected code. */
export function expectEncryptionCode(error: unknown, code: string): void {
  const typed = error as { code?: string; message?: string };
  expect(typed.code).toBe(code);
  expect(typed.message).toContain(`${code}:`);
}

/**
 * Archival recipient double whose wrapped bytes change on every call, modeling
 * a real KMS: two retry attempts of the same export cannot share wrap bytes.
 */
export class RandomizedRecipientMasterProvider {
  readonly providerId: string;
  readonly mekId: string;
  readonly mekVersion = '1';
  wrapCalls = 0;
  /** When set, `unwrapKey` fails with this error (availability/abuse tests). */
  failure?: unknown;

  constructor(
    providerId = 'acme.mek-archive-random:v1',
    mekId = 'random-archive-mek',
  ) {
    this.providerId = providerId;
    this.mekId = mekId;
  }

  wrapKey(request: {
    keyMaterial: Uint8Array;
  }): Promise<{ wrappedKey: Uint8Array; mek: YdbMasterKeyReference }> {
    this.wrapCalls += 1;
    const wrappedKey = new Uint8Array(request.keyMaterial.length + 1);
    wrappedKey[0] = randomizedWrapCounter % 251;
    randomizedWrapCounter += 1;
    wrappedKey.set(request.keyMaterial, 1);
    return Promise.resolve({
      wrappedKey,
      mek: {
        providerId: this.providerId,
        mekId: this.mekId,
        mekVersion: this.mekVersion,
      },
    });
  }

  unwrapKey(request: { wrappedKey: Uint8Array }): Promise<Uint8Array> {
    if (this.failure !== undefined) {
      const failure =
        this.failure instanceof Error
          ? this.failure
          : new Error('recipient provider unavailable');
      return Promise.reject(failure);
    }
    return Promise.resolve(request.wrappedKey.slice(1));
  }
}

/** Process-wide counter so two recipient doubles never emit identical bytes. */
let randomizedWrapCounter = 0;

/** Deterministic exact TEK row + material for read-only key-table tests. */
export async function tekRowFixture(
  data: AuthenticatedStubDataCryptoProvider,
  master: AuthenticatedStubMasterKeyProvider,
): Promise<{
  material: Uint8Array;
  row: {
    key_version: string;
    tek_id: string;
    status: string;
    wrapped_key: Uint8Array;
    mek_provider_id: string;
    mek_id: string;
    mek_version: string;
    data_provider_id: string;
    key_format_id: string;
    wrap_algorithm_id: string;
    created_at: Date;
    disabled_at: null;
  };
  tenantRef: YdbTenantKeyReference;
}> {
  const tenantRef = tenantReference(data.providerId);
  const material = markerKey('TEK-PLAINTEXT-MARKER');
  const wrapped = await master.wrapKey({
    keyMaterial: material,
    purpose: 'tek',
    child: { purpose: 'tek', tekId: TEK_ID, tekVersion: TEK_VERSION },
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    dataProviderId: data.providerId,
    keyFormatId: data.keyFormatId,
    aad: encodeTekWrapBinding({
      keyspaceName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: TEK_ID,
      tekVersion: TEK_VERSION,
      dataProviderId: data.providerId,
      keyFormatId: data.keyFormatId,
    }),
  });
  const mek: YdbMasterKeyReference = {
    providerId: wrapped.mek.providerId,
    mekId: wrapped.mek.mekId,
    mekVersion: wrapped.mek.mekVersion,
  };
  return {
    material,
    tenantRef,
    row: {
      key_version: TEK_VERSION,
      tek_id: TEK_ID,
      status: 'enabled',
      wrapped_key: wrapped.wrappedKey,
      mek_provider_id: mek.providerId,
      mek_id: mek.mekId,
      mek_version: mek.mekVersion,
      data_provider_id: data.providerId,
      key_format_id: data.keyFormatId,
      wrap_algorithm_id: 'stub.master',
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      disabled_at: null,
    },
  };
}

/** Per-entity fixture: MEK-wrapped EEK, no tenant (archival rewrap target). */
export interface PerEntityFixture {
  data: AuthenticatedStubDataCryptoProvider;
  master: AuthenticatedStubMasterKeyProvider;
  eekMaterial: Uint8Array;
  record: YdbRetiredEekRecord;
  ciphertext: Uint8Array;
  row: YdbExportedEekRecoveryRow;
}

export async function perEntityFixture(): Promise<PerEntityFixture> {
  const stack = authenticatedStubEncryptionStack('escrow-entity');
  const { data, master } = stack;
  const entity = {
    entityName: 'Device',
    tableName: 'devices',
    primaryKeyValue: ENTITY_PK,
  };
  const eekMaterial = markerKey();
  const mek: YdbMasterKeyReference = {
    providerId: master.providerId,
    mekId: master.mekId,
    mekVersion: master.mekVersion,
  };
  const buildAad = (reference: YdbMasterKeyReference) =>
    encodeEekWrapBinding({
      tableName: entity.tableName,
      entityName: entity.entityName,
      primaryKeyValue: entity.primaryKeyValue,
      eekId: EEK_ID,
      eekVersion: EEK_VERSION,
      parent: { kind: 'mek', reference },
      dataProviderId: data.providerId,
      keyFormatId: data.keyFormatId,
    });
  const wrapped = await master.wrapKey({
    keyMaterial: eekMaterial,
    purpose: 'eek',
    child: { purpose: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
    entity,
    dataProviderId: data.providerId,
    keyFormatId: data.keyFormatId,
    aad: buildAad(mek),
  });
  const ciphertext = (
    await data.encrypt({
      plaintext: SECRET_PLAINTEXT,
      keyMaterial: eekMaterial,
      key: {
        kind: 'eek',
        eek: {
          providerId: data.providerId,
          entityName: entity.entityName,
          tableName: entity.tableName,
          primaryKeyValue: entity.primaryKeyValue,
          eekId: EEK_ID,
          eekVersion: EEK_VERSION,
        },
      },
      aad: encodeFieldBinding({
        format: ENVELOPE_FORMAT,
        mode: 'per-entity',
        entityName: entity.entityName,
        tableName: entity.tableName,
        primaryKeyValue: entity.primaryKeyValue,
        fieldName: 'secret',
        providerId: data.providerId,
        key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
      }),
      context: {
        entityName: entity.entityName,
        tableName: entity.tableName,
        fieldName: 'secret',
      },
    })
  ).ciphertext;
  const envelope: YdbEnvelopeV1 = {
    format: ENVELOPE_FORMAT,
    mode: 'per-entity',
    eek: {
      id: EEK_ID,
      version: EEK_VERSION,
      keyFormatId: data.keyFormatId,
      wrappedKey: encodeBase64(wrapped.wrappedKey),
      wrapping: { kind: 'mek', reference: mek, algorithmId: 'stub.master' },
    },
    fields: {
      secret: {
        providerId: data.providerId,
        algorithmId: 'stub.field',
        key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
      },
    },
  };
  return {
    data,
    master,
    eekMaterial,
    ciphertext,
    record: buildRetiredEekRecord({
      entity,
      eek: {
        id: EEK_ID,
        version: EEK_VERSION,
        keyFormatId: data.keyFormatId,
      },
      wrappedKey: wrapped.wrappedKey,
      wrapping: { kind: 'mek', reference: mek, algorithmId: 'stub.master' },
      fields: {
        secret: {
          providerId: data.providerId,
          key: { kind: 'eek', eekId: EEK_ID, eekVersion: EEK_VERSION },
        },
      },
      exportedAt: EXPORTED_AT,
    }),
    row: {
      tableName: entity.tableName,
      primaryKeyValue: entity.primaryKeyValue,
      scheme: 'per-entity',
      envelopeBytes: encodeEnvelope(envelope),
      ciphertext: { secret: ciphertext },
    },
  };
}
