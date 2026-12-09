import { ENCRYPTION_ERROR_CODES } from './errors.js';

/**
 * Single source of the error codes that may be persisted or accepted from an
 * error (contract N.1 + A.8). Both the job engine and the audit writer use
 * exact membership — never a prefix pattern — so an external error cannot
 * smuggle a token-shaped identifier into a code column.
 */

/** Provider codes from contract A.8. */
export const ENCRYPTION_PROVIDER_ERROR_CODES = [
  'CRYPTO_AUTHENTICATION_FAILED',
  'CRYPTO_KEY_NOT_FOUND',
  'CRYPTO_KEY_DISABLED',
  'CRYPTO_INVALID_KEY_REFERENCE',
  'CRYPTO_PROVIDER_UNAVAILABLE',
  'CRYPTO_UNSUPPORTED_OPERATION',
] as const;

/** Exact set of every code the ORM may persist (`error_code`, audit). */
export const ENCRYPTION_KNOWN_ERROR_CODES: ReadonlySet<string> =
  new Set<string>([
    ...ENCRYPTION_ERROR_CODES,
    ...ENCRYPTION_PROVIDER_ERROR_CODES,
  ]);

/** True for an exact, known encryption error code. */
export function isKnownEncryptionErrorCode(value: unknown): value is string {
  return typeof value === 'string' && ENCRYPTION_KNOWN_ERROR_CODES.has(value);
}
