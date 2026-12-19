/**
 * Provider error taxonomy (spec §6.5, contract A.8).
 *
 * Only `CRYPTO_AUTHENTICATION_FAILED` may trigger the configured supplementary
 * AAD fallback. The other codes never trigger an AAD retry, a provider
 * retry-route, or a legacy downgrade.
 */
export type YdbCryptoProviderErrorCode =
  | 'CRYPTO_AUTHENTICATION_FAILED'
  | 'CRYPTO_KEY_NOT_FOUND'
  | 'CRYPTO_KEY_DISABLED'
  | 'CRYPTO_INVALID_KEY_REFERENCE'
  | 'CRYPTO_PROVIDER_UNAVAILABLE'
  | 'CRYPTO_UNSUPPORTED_OPERATION';

/**
 * Structured provider failure. `message` must never contain key bytes or
 * plaintext; `context` carries public metadata only (provider/table/family IDs
 * and versions).
 */
export class YdbEncryptionProviderError extends Error {
  readonly code: YdbCryptoProviderErrorCode;
  readonly context?: Record<string, string | number | boolean>;

  constructor(
    code: YdbCryptoProviderErrorCode,
    message: string,
    context?: Record<string, string | number | boolean>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'YdbEncryptionProviderError';
    this.code = code;
    if (context !== undefined) this.context = context;
  }
}
