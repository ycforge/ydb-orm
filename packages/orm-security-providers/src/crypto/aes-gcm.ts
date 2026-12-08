import { createCipheriv, createDecipheriv } from 'node:crypto';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import {
  encodeAad,
  GCM_IV_BYTES,
  GCM_TAG_BYTES,
  randomBytes,
  requireRawKey,
} from './bytes.js';

/**
 * Seals `plaintext` into `iv || ciphertext || tag`.
 *
 * Every call uses a fresh random 96-bit IV, so the same plaintext under the
 * same key never repeats a ciphertext. The AAD string is authenticated
 * verbatim: a mismatch fails `openAesGcm` instead of returning plaintext.
 */
export function sealAesGcm(
  plaintext: Uint8Array,
  key: unknown,
  aad: string,
): Uint8Array {
  const keyBytes = requireRawKey(key, 'encryption key');
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv);
  cipher.setAAD(encodeAad(aad));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, body, tag]);
}

/**
 * Opens a sealed value produced by `sealAesGcm`.
 *
 * Any structural damage, tag mismatch, wrong key or different AAD fails with
 * `CRYPTO_AUTHENTICATION_FAILED`; the failure detail never includes bytes.
 */
export function openAesGcm(
  sealed: unknown,
  key: unknown,
  aad: string,
  detail: string,
): Uint8Array {
  const keyBytes = requireRawKey(key, 'encryption key');
  if (!(sealed instanceof Uint8Array)) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_AUTHENTICATION_FAILED',
      detail,
      {
        ciphertextBytes: 0,
      },
    );
  }
  if (sealed.byteLength < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_AUTHENTICATION_FAILED',
      detail,
      {
        ciphertextBytes: sealed.byteLength,
      },
    );
  }
  const iv = sealed.subarray(0, GCM_IV_BYTES);
  const tag = sealed.subarray(sealed.byteLength - GCM_TAG_BYTES);
  const body = sealed.subarray(GCM_IV_BYTES, sealed.byteLength - GCM_TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBytes, iv);
    decipher.setAAD(encodeAad(aad));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new YdbEncryptionProviderError(
      'CRYPTO_AUTHENTICATION_FAILED',
      detail,
      {
        ciphertextBytes: sealed.byteLength,
      },
    );
  }
}
