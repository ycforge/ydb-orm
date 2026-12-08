import { createCipheriv, createDecipheriv } from 'node:crypto';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import {
  encodeAad,
  GCM_IV_BYTES,
  GCM_TAG_BYTES,
  randomBytes,
  requireRawKey,
  zeroize,
} from './bytes.js';

/**
 * Seals `plaintext` into `iv || ciphertext || tag`.
 *
 * Every call uses a fresh random 96-bit IV, so a repeated ciphertext for the
 * same plaintext is improbable (birthday bound over the IV space), not
 * impossible. The AAD string is authenticated verbatim: a mismatch fails
 * `openAesGcm` instead of returning plaintext.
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

/** True when two byte views share any memory of the same ArrayBuffer. */
function sharesMemory(left: Uint8Array, right: Uint8Array): boolean {
  if (left.buffer !== right.buffer) return false;
  const leftEnd = left.byteOffset + left.byteLength;
  const rightEnd = right.byteOffset + right.byteLength;
  return left.byteOffset < rightEnd && right.byteOffset < leftEnd;
}

/**
 * Opens a sealed value produced by `sealAesGcm`.
 *
 * Any structural damage, tag mismatch, wrong key or different AAD fails with
 * `CRYPTO_AUTHENTICATION_FAILED`; the failure detail never includes bytes.
 *
 * GCM authenticates only at `final()`, so `update()` output is unauthenticated
 * plaintext. Both transient chunks are retained and overwritten in `finally`
 * on success and on failure; only the concatenated copy is returned.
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
  // Malformed AAD is an input/configuration error, not an authentication
  // failure: only the ORM's AAD fallback may react to CRYPTO_AUTHENTICATION_FAILED.
  const aadBytes = encodeAad(aad);
  const chunks: Buffer[] = [];
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBytes, iv);
    decipher.setAAD(aadBytes);
    decipher.setAuthTag(tag);
    chunks.push(decipher.update(body));
    chunks.push(decipher.final());
    return Buffer.concat(chunks);
  } catch {
    throw new YdbEncryptionProviderError(
      'CRYPTO_AUTHENTICATION_FAILED',
      detail,
      {
        ciphertextBytes: sealed.byteLength,
      },
    );
  } finally {
    for (const chunk of chunks) {
      // Never clear a view alias of the caller's ciphertext buffer.
      if (!sharesMemory(chunk, sealed)) zeroize(chunk);
    }
  }
}
