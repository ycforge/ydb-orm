/**
 * Envelope-encryption error taxonomy (spec §25, contract A.17 / N.1).
 *
 * Codes are a stable machine-readable channel: callers branch on `code`, never
 * on message text. Messages never contain plaintext or key bytes — only public
 * metadata (provider/table/family IDs, versions, counts).
 */
export const ENCRYPTION_ERROR_CODES = [
  'ENCRYPTION_MODE_INVALID',
  'ENCRYPTION_PROVIDER_ID_DUPLICATE',
  'ENCRYPTION_PROVIDER_NOT_REGISTERED',
  'ENCRYPTION_PROVIDER_INCOMPATIBLE',
  'ENCRYPTION_TENANT_REQUIRED',
  'ENCRYPTION_TENANT_AMBIGUOUS',
  'ENCRYPTION_TENANT_UNRESOLVED',
  'ENCRYPTION_TENANT_BINDING_MISMATCH',
  'ENCRYPTION_ENVELOPE_INVALID',
  'ENCRYPTION_KEY_NOT_FOUND',
  'ENCRYPTION_KEY_DISABLED',
  'ENCRYPTION_CURRENT_KEY_DISABLED',
  'ENCRYPTION_LEGACY_DISABLED',
  'ENCRYPTION_LEGACY_PROVIDER_MISSING',
  'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
  'ENCRYPTION_ROTATION_CONFLICT',
  'ENCRYPTION_JOB_LEASE_LOST',
  'ENCRYPTION_JOB_STATE_INVALID',
  'ENCRYPTION_KEY_REFERENCED',
  'ENCRYPTION_ESCROW_WRITE_FAILED',
  'ENCRYPTION_RECOVERY_INCOMPATIBLE',
  'ENCRYPTION_CACHE_INVALID',
  'ENCRYPTION_TENANT_MOVE_REQUIRED',
] as const;

export type YdbEncryptionErrorCode = (typeof ENCRYPTION_ERROR_CODES)[number];

/**
 * Structured encryption error. The message is `${code}: ${detail}` — the same
 * convention as `YdbRelationError`, so legacy string-based error collection can
 * still branch on the failure class.
 */
export class YdbEncryptionError extends Error {
  readonly code: YdbEncryptionErrorCode;
  /** Public metadata only: provider/table/family IDs, versions, counts. */
  readonly context?: Record<string, string | number | boolean>;

  constructor(
    code: YdbEncryptionErrorCode,
    detail: string,
    context?: Record<string, string | number | boolean>,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'YdbEncryptionError';
    this.code = code;
    if (context !== undefined) this.context = context;
  }
}

/** True for a structured encryption error thrown by this package. */
export function isYdbEncryptionError(
  error: unknown,
): error is YdbEncryptionError {
  return error instanceof YdbEncryptionError;
}
