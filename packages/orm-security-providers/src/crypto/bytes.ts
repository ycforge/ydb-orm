import { randomFillSync } from 'node:crypto';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';

/** Raw symmetric key length used by every local provider (AES-256 / HMAC-SHA256). */
export const RAW_KEY_BYTES = 32;

/** AES-GCM nonce length: 96 bits, the size recommended for GCM. */
export const GCM_IV_BYTES = 12;

/** AES-GCM authentication tag length: 128 bits. */
export const GCM_TAG_BYTES = 16;

/**
 * Stable non-secret identifier shape shared by provider and key-format IDs.
 *
 * The core registry re-validates provider IDs at bootstrap; checking the shape
 * here surfaces typos at construction time instead of at first use.
 */
const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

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

/** Upper bound of a persisted key-format ID. */
export const MAX_KEY_FORMAT_ID_LENGTH = 128;

/** C0, DEL and C1 control characters that must never appear in metadata. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f)) return true;
  }
  return false;
}

/**
 * Validates a key-format ID against the key-format contract.
 *
 * A key-format ID is opaque operator metadata interpreted only by the provider
 * that owns the key bytes, so it is deliberately NOT constrained to the
 * provider-ID grammar (formats such as `acme/aes-256:v1` are valid). It must be
 * a bounded, non-empty string that is not whitespace-only and carries no
 * control characters.
 */
export function requireKeyFormatId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_KEY_FORMAT_ID_LENGTH ||
    value.trim().length === 0 ||
    hasControlCharacter(value)
  ) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      `${label} must be a non-empty, control-character-free string of at most ${MAX_KEY_FORMAT_ID_LENGTH} characters`,
      {
        keyFormatIdLength: typeof value === 'string' ? value.length : 0,
      },
    );
  }
  return value;
}

/** Validates a stable, non-secret provider identifier. */
export function requireStableId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !STABLE_ID_PATTERN.test(value)) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      `${label} must be a stable id matching ${String(STABLE_ID_PATTERN)}`,
    );
  }
  return value;
}

/** Validates a stable provider ID option. */
export function requireProviderId(value: unknown, label: string): string {
  return requireStableId(value, label);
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
 * Rejects strings whose UTF-8 encoding would be lossy.
 *
 * `Buffer.from(text, 'utf8')` replaces every unpaired UTF-16 surrogate with
 * U+FFFD. Without this guard, distinct AAD strings, field plaintexts or
 * blind-index inputs could be encoded to identical bytes and therefore
 * authenticate/hash as the same value.
 */
export function requireWellFormedString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      `${label} must be a string`,
    );
  }
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw illFormedString(label);
      }
      index += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw illFormedString(label);
    }
  }
  return value;
}

function illFormedString(label: string): YdbEncryptionProviderError {
  return new YdbEncryptionProviderError(
    'CRYPTO_INVALID_KEY_REFERENCE',
    `${label} must be a well-formed UTF-16 string without unpaired surrogates`,
  );
}

/**
 * Length-prefixed UTF-8 encoding (`u32be(length) || bytes`) of a component
 * sequence. The prefix removes delimiter ambiguity between components, which
 * matters for blind-index domain separation; components must be well formed so
 * the encoding stays injective.
 */
export function encodeComponents(components: readonly string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const component of components) {
    const text = requireWellFormedString(component, 'encoded component');
    const bytes = Buffer.from(text, 'utf8');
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
 * (the binding encoder emits a latin1 string). UTF-8 is injective on
 * well-formed strings, so the mapping stays lossless and deterministic: the ORM
 * passes the identical string on wrap and unwrap, and any difference fails
 * authentication. Ill-formed strings are rejected instead of being silently
 * collapsed to U+FFFD.
 */
export function encodeAad(aad: string): Buffer {
  return Buffer.from(
    requireWellFormedString(aad, 'authenticated context'),
    'utf8',
  );
}
