import type { YdbMasterKeyReference } from '../envelope/references.js';

/** Child key identity being wrapped by a master key provider. */
export type YdbMasterWrappedChild =
  | { purpose: 'tek'; tekId: string; tekVersion: string }
  | { purpose: 'eek'; eekId: string; eekVersion: string };

/** Tenant/keyspace binding echoed to the provider (KMS encryption context). */
export interface YdbMasterWrapTenant {
  name: string;
  primaryKeyValue: string;
}

/** Entity binding echoed to the provider (KMS encryption context). */
export interface YdbMasterWrapEntity {
  entityName: string;
  tableName: string;
  primaryKeyValue: string;
}

/** Request: wrap plaintext TEK or directly MEK-wrapped EEK material. */
export interface YdbMasterWrapKeyRequest {
  /** Plaintext child key bytes. */
  keyMaterial: Uint8Array;
  purpose: 'tek' | 'eek';
  /** Stable child identity being wrapped. */
  child: YdbMasterWrappedChild;
  /** Keyspace/tenant binding — required for purpose 'tek' and for 'full'-mode EEK. */
  tenant?: YdbMasterWrapTenant;
  /** Entity binding — required for purpose 'eek'. */
  entity?: YdbMasterWrapEntity;
  /** Data provider that will use the wrapped key. */
  dataProviderId: string;
  keyFormatId: string;
  /** Canonical wrap AAD (contract D.4). Providers MUST bind it or fail. */
  aad: string;
  signal?: AbortSignal;
}

export interface YdbMasterWrapKeyResult {
  wrappedKey: Uint8Array;
  /** Exact reference incl. the MEK version actually used (ENC-PROV-02). */
  mek: YdbMasterKeyReference;
  algorithmId?: string;
}

export interface YdbMasterUnwrapKeyRequest {
  wrappedKey: Uint8Array;
  mek: YdbMasterKeyReference;
  /** The IDENTICAL canonical AAD passed at wrap; mismatch ⇒ hard failure. */
  aad: string;
  signal?: AbortSignal;
}

export interface YdbMasterGenerateWrappedKeyRequest {
  purpose: 'tek' | 'eek';
  child: YdbMasterWrappedChild;
  tenant?: YdbMasterWrapTenant;
  entity?: YdbMasterWrapEntity;
  dataProviderId: string;
  keyFormatId: string;
  aad: string;
  signal?: AbortSignal;
}

export interface YdbMasterGenerateWrappedKeyResult {
  wrappedKey: Uint8Array;
  mek: YdbMasterKeyReference;
  algorithmId?: string;
}

/**
 * Master (MEK) provider contract (spec §6.1, contract A.5).
 *
 * Implementations may be fully remote: only wrap/unwrap operations are
 * required, and a plaintext root key is never needed by the ORM.
 */
export interface YdbMasterKeyProvider {
  readonly providerId: string;
  wrapKey(request: YdbMasterWrapKeyRequest): Promise<YdbMasterWrapKeyResult>;
  unwrapKey(request: YdbMasterUnwrapKeyRequest): Promise<Uint8Array>;
  /** Optional KMS/HSM generation; when absent the ORM generates then wraps. */
  generateWrappedKey?(
    request: YdbMasterGenerateWrappedKeyRequest,
  ): Promise<YdbMasterGenerateWrappedKeyResult>;
}
