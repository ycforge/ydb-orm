/**
 * Structured query/expression error codes (#320, #322, #327 and follow-ups).
 *
 * Codes are a stable, machine-readable channel: messages identify columns and
 * types but never disclose caller-supplied values.
 */
export const YDB_QUERY_ERROR_CODES = [
  'EXPRESSION_UNKNOWN_COLUMN',
  'EXPRESSION_TYPE_MISMATCH',
  'EXPRESSION_CONTEXT',
  'EXPRESSION_ENCRYPTED_FIELD',
  'EXPRESSION_INVALID_INTERVAL',
  'EXPRESSION_INVALID_OPERATOR',
  'EXPRESSION_INVALID_IDENTIFIER',
  'EXPRESSION_INVALID_CURSOR',
  'EXPRESSION_VALIDATION_UNSUPPORTED',
  'SAVE_CACHE_COMMIT_UNSUPPORTED',
  'UPDATE_BY_CACHE_COMMIT_UNSUPPORTED',
  'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED',
  'INSERT_MANY_INVALID_CONFLICT_MODE',
  'INSERT_MANY_TRANSACTION_REQUIRED',
  'UNIQUE_CONFLICT',
  'UNSUPPORTED_ON_ENVELOPE',
  'RAW_PROJECTION_REQUIRED',
  'RAW_PROJECTION_UNSUPPORTED_FIELD',
  'UPDATE_WHERE_NO_FILTER',
  'UPDATE_WHERE_NO_EFFECTIVE_PREDICATE',
  'UPDATE_WHERE_ENCRYPTED_FIELD',
  'UPDATE_WHERE_MANAGED_COLUMN',
  'UPDATE_WHERE_TENANT_BINDING',
  'UPDATE_WHERE_INVALID_RETURNING_FIELD',
  'UPDATE_WHERE_PREDICATE_REQUIRES_PRE_READ',
  'UPDATE_WHERE_CACHE_COMMIT_UNSUPPORTED',
  'PREFIX_UNSUPPORTED',
  'KEYSET_PROTECTED_ORDER_COLUMN',
  'KEYSET_UNSUPPORTED_ORDER_TYPE',
  'KEYSET_INVALID_VIEW',
  'KEYSET_LIMIT_EXCEEDED',
  'SERVER_TIME_UNSUPPORTED',
] as const;

export type YdbQueryErrorCode = (typeof YDB_QUERY_ERROR_CODES)[number];

/**
 * Deterministic query/expression failure. The message is `${code}: ${detail}`
 * (same convention as YdbRelationError/YdbEncryptionError).
 */
export class YdbQueryError extends Error {
  readonly code: YdbQueryErrorCode;

  constructor(code: YdbQueryErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'YdbQueryError';
    this.code = code;
  }
}
