/**
 * Error codes of the explicit physical primary-key order (#300).
 *
 * `PRIMARY_KEY_ORDER_INVALID` is a declaration-shape error (raised at
 * decoration time); `PRIMARY_KEY_ORDER_MISMATCH` is an all-or-nothing
 * resolution error against the effective physical primary key (raised when
 * metadata is resolved, before any DB access).
 */
export const PRIMARY_KEY_ERROR_CODES = [
  'PRIMARY_KEY_ORDER_INVALID',
  'PRIMARY_KEY_ORDER_MISMATCH',
] as const;

export type YdbPrimaryKeyErrorCode = (typeof PRIMARY_KEY_ERROR_CODES)[number];

/**
 * Deterministic primary-key configuration error.
 *
 * The message is always prefixed with the code so callers that only see a
 * string (legacy error collection) can still branch on the failure class.
 */
export class YdbPrimaryKeyError extends Error {
  readonly code: YdbPrimaryKeyErrorCode;

  constructor(code: YdbPrimaryKeyErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'YdbPrimaryKeyError';
    this.code = code;
  }
}
