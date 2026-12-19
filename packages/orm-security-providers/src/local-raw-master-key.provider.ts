import type {
  YdbMasterKeyProvider,
  YdbMasterKeyReference,
  YdbMasterUnwrapKeyRequest,
  YdbMasterWrapKeyRequest,
  YdbMasterWrapKeyResult,
} from '@ycforge/ydb-orm';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import { openAesGcm, sealAesGcm } from './crypto/aes-gcm.js';
import {
  copyBytes,
  RAW_KEY_BYTES,
  requireIdentifier,
  requireProviderId,
  requireRawKey,
  zeroize,
} from './crypto/bytes.js';
import { promiseOf } from './crypto/promise.js';
import { emitLocalProviderWarning } from './warning.js';

/** Algorithm ID reported in wrap results for the local raw-MEK provider. */
export const LOCAL_RAW_MASTER_ALGORITHM_ID =
  'ycforge.local-raw-mek.aes-256-gcm:v1';

/**
 * Options of {@link LocalRawMasterKeyProvider}.
 *
 * `key` is a raw 32-byte MEK. It is copied at construction, so the caller may
 * zeroize or reuse its own buffer afterwards.
 */
export interface LocalRawMasterKeyProviderOptions {
  /** Stable, non-secret ID persisted in envelopes and TEK rows. */
  providerId: string;
  /** Opaque external MEK identity persisted in TEK rows. */
  mekId: string;
  /** Opaque MEK version persisted on every wrap; defaults to `"1"`. */
  mekVersion?: string;
  /** Raw 32-byte master encryption key. */
  key: Uint8Array;
  /**
   * Receives the one-time non-production warning. Defaults to `console.warn`;
   * tests pass a collector to keep the output quiet.
   */
  onWarning?: (message: string) => void;
}

/**
 * Local raw master (MEK) provider: AES-256-GCM wrap/unwrap with an in-process
 * raw key (spec §4.2, contract A.5).
 *
 * The provider is algorithm-opaque to the ORM: it returns exactly the MEK
 * reference persisted by the caller and authenticates the canonical wrap AAD.
 * It is NOT a KMS substitute — there is no remote key isolation, audit trail or
 * key-version lifecycle, and destroying the process destroys the MEK.
 */
export class LocalRawMasterKeyProvider implements YdbMasterKeyProvider {
  readonly providerId: string;
  readonly mekId: string;
  readonly mekVersion: string;
  readonly algorithmId = LOCAL_RAW_MASTER_ALGORITHM_ID;

  readonly #mek: Uint8Array;

  constructor(options: LocalRawMasterKeyProviderOptions) {
    this.providerId = requireProviderId(options.providerId, 'providerId');
    this.mekId = requireIdentifier(options.mekId, 'mekId');
    this.mekVersion = requireIdentifier(
      options.mekVersion ?? '1',
      'mekVersion',
    );
    this.#mek = copyBytes(requireRawKey(options.key, 'master key'));
    emitLocalProviderWarning(this.providerId, options.onWarning);
  }

  /** Reference of the exact MEK version this provider wraps with. */
  reference(): YdbMasterKeyReference {
    return {
      providerId: this.providerId,
      mekId: this.mekId,
      mekVersion: this.mekVersion,
    };
  }

  wrapKey(request: YdbMasterWrapKeyRequest): Promise<YdbMasterWrapKeyResult> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      const keyMaterial = requireRawKey(
        request.keyMaterial,
        'child key material',
      );
      return {
        wrappedKey: sealAesGcm(keyMaterial, this.#mek, request.aad),
        mek: this.reference(),
        algorithmId: this.algorithmId,
      };
    });
  }

  unwrapKey(request: YdbMasterUnwrapKeyRequest): Promise<Uint8Array> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      this.assertReference(request.mek);
      if (!(request.wrappedKey instanceof Uint8Array)) {
        throw new YdbEncryptionProviderError(
          'CRYPTO_INVALID_KEY_REFERENCE',
          'wrapped key must be raw bytes',
          { providerId: this.providerId },
        );
      }
      const plaintext = openAesGcm(
        request.wrappedKey,
        this.#mek,
        request.aad,
        `MEK "${this.mekId}"@${this.mekVersion} cannot unwrap the stored key (tampered bytes, wrong MEK or different authenticated context)`,
      );
      const unwrappedBytes = plaintext.byteLength;
      if (unwrappedBytes !== RAW_KEY_BYTES) {
        zeroize(plaintext);
        throw new YdbEncryptionProviderError(
          'CRYPTO_INVALID_KEY_REFERENCE',
          `key unwrapped by MEK "${this.mekId}"@${this.mekVersion} is not a ${RAW_KEY_BYTES}-byte key`,
          {
            providerId: this.providerId,
            keyBytes: unwrappedBytes,
          },
        );
      }
      return plaintext;
    });
  }

  /**
   * Encrypted keys are only meaningful for this exact provider instance. A
   * foreign provider/MEK/version is a hard failure — never a "current version"
   * fallback (ENC-PROV-01).
   */
  private assertReference(
    reference: YdbMasterKeyReference | undefined | null,
  ): void {
    if (
      reference === undefined ||
      reference === null ||
      typeof reference.providerId !== 'string' ||
      reference.providerId.length === 0 ||
      typeof reference.mekId !== 'string' ||
      reference.mekId.length === 0 ||
      typeof reference.mekVersion !== 'string' ||
      reference.mekVersion.length === 0
    ) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_INVALID_KEY_REFERENCE',
        `MEK reference must carry providerId, mekId and mekVersion (provider "${this.providerId}")`,
        { providerId: this.providerId },
      );
    }
    if (reference.providerId !== this.providerId) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_INVALID_KEY_REFERENCE',
        `MEK reference provider "${reference.providerId}" does not match this provider "${this.providerId}"`,
        {
          providerId: this.providerId,
          referenceProviderId: reference.providerId,
        },
      );
    }
    if (reference.mekId !== this.mekId) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_KEY_NOT_FOUND',
        `MEK "${reference.mekId}" is not available in this raw provider`,
        { providerId: this.providerId, mekId: reference.mekId },
      );
    }
    if (reference.mekVersion !== this.mekVersion) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_KEY_NOT_FOUND',
        `MEK "${reference.mekId}" version "${reference.mekVersion}" is not available (this provider holds version "${this.mekVersion}")`,
        {
          providerId: this.providerId,
          mekId: reference.mekId,
          mekVersion: reference.mekVersion,
        },
      );
    }
  }
}
