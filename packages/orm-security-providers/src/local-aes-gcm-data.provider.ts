import type {
  YdbDataCryptoProvider,
  YdbDataDecryptRequest,
  YdbDataEncryptRequest,
  YdbDataEncryptResult,
  YdbDataUnwrapKeyRequest,
  YdbDataWrapKeyRequest,
  YdbDataWrapKeyResult,
  YdbTenantKeyReference,
} from '@ycforge/ydb-orm';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import { openAesGcm, sealAesGcm } from './crypto/aes-gcm.js';
import {
  RAW_KEY_BYTES,
  randomBytes,
  requireProviderId,
  requireRawKey,
  requireKeyFormatId,
  requireWellFormedString,
  zeroize,
} from './crypto/bytes.js';
import { promiseOf } from './crypto/promise.js';

/** Default interpretation of raw key bytes produced by this provider. */
export const DEFAULT_LOCAL_KEY_FORMAT_ID = 'ycforge.raw-aes-256:v1';

/** Algorithm ID reported in encrypt/wrap results for the local data provider. */
export const LOCAL_AES_GCM_ALGORITHM_ID = 'ycforge.aes-256-gcm:v1';

/** Options of {@link LocalAesGcmDataCryptoProvider}. */
export interface LocalAesGcmDataCryptoProviderOptions {
  /** Stable, non-secret ID persisted in envelopes and TEK rows. */
  providerId: string;
  /** Key-material format; defaults to {@link DEFAULT_LOCAL_KEY_FORMAT_ID}. */
  keyFormatId?: string;
}

/**
 * Local data crypto provider: 32-byte random keys, AES-256-GCM field
 * encryption and EEK-under-TEK wrapping (spec §6.2, contract A.6).
 *
 * Layout of every sealed value is `iv(12) || ciphertext || tag(16)`. The
 * canonical AAD is authenticated on `wrapKey`, `unwrapKey`, `encrypt` and
 * `decrypt`; a mismatch or tamper fails closed with
 * `CRYPTO_AUTHENTICATION_FAILED`.
 */
export class LocalAesGcmDataCryptoProvider implements YdbDataCryptoProvider {
  readonly providerId: string;
  readonly keyFormatId: string;
  readonly algorithmId = LOCAL_AES_GCM_ALGORITHM_ID;

  constructor(options: LocalAesGcmDataCryptoProviderOptions) {
    this.providerId = requireProviderId(options.providerId, 'providerId');
    // The default applies only to an omitted option: an explicit null or
    // non-string value is configuration, not a request for the default.
    this.keyFormatId = requireKeyFormatId(
      options.keyFormatId === undefined
        ? DEFAULT_LOCAL_KEY_FORMAT_ID
        : options.keyFormatId,
      'keyFormatId',
    );
  }

  generateKey(request: {
    purpose: 'tek' | 'eek';
    signal?: AbortSignal;
  }): Promise<{ keyMaterial: Uint8Array; keyFormatId: string }> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      return {
        keyMaterial: randomBytes(RAW_KEY_BYTES),
        keyFormatId: this.keyFormatId,
      };
    });
  }

  wrapKey(request: YdbDataWrapKeyRequest): Promise<YdbDataWrapKeyResult> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      this.assertKeyFormat(request.keyFormatId, 'wrapped EEK');
      this.assertParentReference(request.parentTek);
      const keyMaterial = requireRawKey(
        request.keyMaterial,
        'EEK key material',
      );
      const parentTekMaterial = requireRawKey(
        request.parentTekMaterial,
        'parent TEK material',
      );
      return {
        wrappedKey: sealAesGcm(keyMaterial, parentTekMaterial, request.aad),
        parentTek: { ...request.parentTek },
        algorithmId: this.algorithmId,
      };
    });
  }

  unwrapKey(request: YdbDataUnwrapKeyRequest): Promise<Uint8Array> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      this.assertParentReference(request.parentTek);
      const parentTekMaterial = requireRawKey(
        request.parentTekMaterial,
        'parent TEK material',
      );
      if (!(request.wrappedKey instanceof Uint8Array)) {
        throw new YdbEncryptionProviderError(
          'CRYPTO_INVALID_KEY_REFERENCE',
          'wrapped key must be raw bytes',
          { providerId: this.providerId },
        );
      }
      const plaintext = openAesGcm(
        request.wrappedKey,
        parentTekMaterial,
        request.aad,
        `data provider "${this.providerId}" cannot unwrap EEK "${request.parentTek.tekId}"@${request.parentTek.tekVersion} (tampered bytes, wrong parent TEK or different authenticated context)`,
      );
      const unwrappedBytes = plaintext.byteLength;
      if (unwrappedBytes !== RAW_KEY_BYTES) {
        zeroize(plaintext);
        throw new YdbEncryptionProviderError(
          'CRYPTO_INVALID_KEY_REFERENCE',
          `EEK unwrapped by data provider "${this.providerId}" is not a ${RAW_KEY_BYTES}-byte key`,
          { providerId: this.providerId, keyBytes: unwrappedBytes },
        );
      }
      return plaintext;
    });
  }

  encrypt(request: YdbDataEncryptRequest): Promise<YdbDataEncryptResult> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      const keyMaterial = requireRawKey(
        request.keyMaterial,
        'data key material',
      );
      const plaintext = Buffer.from(
        requireWellFormedString(request.plaintext, 'field plaintext'),
        'utf8',
      );
      try {
        return {
          ciphertext: sealAesGcm(plaintext, keyMaterial, request.aad),
          providerId: this.providerId,
          key: request.key,
          algorithmId: this.algorithmId,
        };
      } finally {
        zeroize(plaintext);
      }
    });
  }

  decrypt(request: YdbDataDecryptRequest): Promise<string> {
    return promiseOf(() => {
      request.signal?.throwIfAborted();
      const keyMaterial = requireRawKey(
        request.keyMaterial,
        'data key material',
      );
      const plaintext = openAesGcm(
        request.ciphertext,
        keyMaterial,
        request.aad,
        `data provider "${this.providerId}" cannot decrypt ${request.context.tableName}.${request.context.fieldName} (tampered ciphertext, wrong key or different authenticated context)`,
      );
      try {
        return Buffer.from(
          plaintext.buffer,
          plaintext.byteOffset,
          plaintext.byteLength,
        ).toString('utf8');
      } finally {
        // The decoded string is the caller's result; the byte copy is transient.
        zeroize(plaintext);
      }
    });
  }

  private assertKeyFormat(received: unknown, label: string): void {
    if (received !== this.keyFormatId) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_INVALID_KEY_REFERENCE',
        `key format "${String(received)}" of the ${label} is not supported by data provider "${this.providerId}" (expected "${this.keyFormatId}")`,
        {
          providerId: this.providerId,
          keyFormatId: this.keyFormatId,
          receivedKeyFormatId: String(received),
        },
      );
    }
  }

  /**
   * The reference must be well-formed, but it intentionally need not name this
   * provider: `parentTek.providerId` identifies the key-format owner, which can
   * legitimately differ from the wrapping provider during a provider migration
   * that keeps the same `keyFormatId`. The canonical wrap AAD (which embeds the
   * exact parent reference) is what authenticates the binding.
   */
  private assertParentReference(
    parentTek: YdbTenantKeyReference | undefined | null,
  ): void {
    if (
      parentTek === undefined ||
      parentTek === null ||
      typeof parentTek.providerId !== 'string' ||
      parentTek.providerId.length === 0 ||
      typeof parentTek.tekId !== 'string' ||
      parentTek.tekId.length === 0 ||
      typeof parentTek.tekVersion !== 'string' ||
      !/^[1-9][0-9]*$/.test(parentTek.tekVersion)
    ) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_INVALID_KEY_REFERENCE',
        `parent TEK reference of data provider "${this.providerId}" must carry a provider id, tekId and a positive decimal tekVersion`,
        { providerId: this.providerId },
      );
    }
  }
}
