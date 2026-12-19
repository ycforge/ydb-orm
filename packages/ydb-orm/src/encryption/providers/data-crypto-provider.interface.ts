import type {
  YdbEntityKeyReference,
  YdbTenantKeyReference,
} from '../envelope/references.js';

/** Exact direct data-key reference used to encrypt/decrypt one field. */
export interface YdbDataKeyRef {
  kind: 'tek' | 'eek';
  /** kind 'tek' */
  tek?: YdbTenantKeyReference;
  /** kind 'eek' */
  eek?: YdbEntityKeyReference;
}

/** Request: wrap EEK material under a TEK. */
export interface YdbDataWrapKeyRequest {
  /** Plaintext EEK material. */
  keyMaterial: Uint8Array;
  /** Data providers wrap EEK under TEK only. */
  purpose: 'eek';
  eek: { eekId: string; eekVersion: string };
  parentTek: YdbTenantKeyReference;
  parentTekMaterial: Uint8Array;
  tenant: { name: string; primaryKeyValue: string };
  entity: { entityName: string; tableName: string; primaryKeyValue: string };
  /** EEK material format (this provider's). */
  keyFormatId: string;
  /** Canonical EEK wrap binding (contract D.4). */
  aad: string;
  signal?: AbortSignal;
}

export interface YdbDataWrapKeyResult {
  wrappedKey: Uint8Array;
  /** MUST equal `request.parentTek`; the ORM verifies it. */
  parentTek: YdbTenantKeyReference;
  algorithmId?: string;
}

export interface YdbDataUnwrapKeyRequest {
  wrappedKey: Uint8Array;
  parentTek: YdbTenantKeyReference;
  parentTekMaterial: Uint8Array;
  aad: string;
  signal?: AbortSignal;
}

export interface YdbDataEncryptRequest {
  plaintext: string;
  /** Exact TEK or EEK plaintext material. */
  keyMaterial: Uint8Array;
  key: YdbDataKeyRef;
  /** Canonical field binding (contract D.4). */
  aad: string;
  context: { entityName: string; tableName: string; fieldName: string };
  signal?: AbortSignal;
}

export interface YdbDataEncryptResult {
  ciphertext: Uint8Array;
  /** MUST equal this provider's providerId. */
  providerId: string;
  /** MUST equal `request.key`. */
  key: YdbDataKeyRef;
  algorithmId?: string;
}

export interface YdbDataDecryptRequest {
  ciphertext: Uint8Array;
  keyMaterial: Uint8Array;
  key: YdbDataKeyRef;
  aad: string;
  context: YdbDataEncryptRequest['context'];
  signal?: AbortSignal;
}

/**
 * Data crypto provider contract (spec §6.2, contract A.6).
 *
 * The ORM never interprets ciphertext or key material: the provider owns the
 * algorithm, and `keyFormatId` identifies the interpretation of plaintext key
 * bytes.
 */
export interface YdbDataCryptoProvider {
  readonly providerId: string;
  readonly keyFormatId: string;
  generateKey(request: {
    purpose: 'tek' | 'eek';
    signal?: AbortSignal;
  }): Promise<{ keyMaterial: Uint8Array; keyFormatId: string }>;
  wrapKey(request: YdbDataWrapKeyRequest): Promise<YdbDataWrapKeyResult>;
  unwrapKey(request: YdbDataUnwrapKeyRequest): Promise<Uint8Array>;
  encrypt(request: YdbDataEncryptRequest): Promise<YdbDataEncryptResult>;
  decrypt(request: YdbDataDecryptRequest): Promise<string>;
}
