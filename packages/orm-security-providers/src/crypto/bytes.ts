import { randomFillSync } from 'node:crypto';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';

/** Raw symmetric key length used by every local provider (AES-256 / HMAC-SHA256). */
export const RAW_KEY_BYTES = 32;

/** AES-GCM nonce length: 96 bits, the size recommended for GCM. */
export const GCM_IV_BYTES = 12;

/** AES-GCM authentication tag length: 128 bits. */
export const GCM_TAG_BYTES = 16;

/**
 * Provider ID shape from the ORM contract (ENC-ID-01). The core registry
 * re-validates the ID at bootstrap; checking it here surfaces typos at
 * construction time instead of at first use.
 */
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** True when the value is a byte array (Buffer included). */
export function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

/** Returns `value` when it is exactly `RAW_KEY_BYTES` long, else fails closed. */
export function requireRawKey(value: unknown, label: string): Uint8Array {
  if (!isBytes(value) || value.byteLength !== RAW_KEY_BYTES) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      `${label} must be ${RAW_KEY_BYTES} raw key bytes`,
      { keyBytes: isBytes(value) ? value.byteLength : 0 },
    );
  }
  return value;
}

/** Validates a stable provider ID option. */
export function requireProviderId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !PROVIDER_ID_PATTERN.test(value)) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      `${label} must be a stable provider id matching ${String(PROVIDER_ID_PATTERN)}`,
    );
  }
  return value;
}

/** Validates a non-empty opaque identifier (MEK id, version). */
export function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      `${label} must be a non-empty string`,
    );
  }
  return value;
}

/** Independent copy so caller-owned buffers can be zeroized or reused safely. */
export function copyBytes(value: Uint8Array): Uint8Array {
  return Uint8Array.from(value);
}

/** Best-effort overwrite of a transient buffer. */
export function zeroize(value: Uint8Array | undefined | null): void {
  if (isBytes(value)) value.fill(0);
}

/** Fresh cryptographically secure random bytes (plain `Uint8Array`). */
export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  randomFillSync(out);
  return out;
}

/**
 * Length-prefixed UTF-8 encoding (`u32be(length) || bytes`) of a component
 * sequence. The prefix removes delimiter ambiguity between components, which
 * matters for blind-index domain separation.
 */
export function encodeComponents(components: readonly string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const component of components) {
    const bytes = Buffer.from(component, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.byteLength, 0);
    chunks.push(length, bytes);
  }
  return Buffer.concat(chunks);
}

/**
 * AAD bytes of the canonical ORM binding string.
 *
 * The core hands providers one opaque string that may hold arbitrary bytes
 * (the binding encoder emits a latin1 string). UTF-8 is injective on strings,
 * so the mapping stays lossless and deterministic: the ORM passes the identical
 * string on wrap and unwrap, and any difference fails authentication.
 */
export function encodeAad(aad: string): Buffer {
  if (typeof aad !== 'string') {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      'authenticated context must be a string',
    );
  }
  return Buffer.from(aad, 'utf8');
}
