/**
 * Relation metadata/value error codes for relation-owned shadow foreign keys.
 *
 * Codes are a stable, machine-readable channel: validation issues carry the
 * same code, and the message prefix repeats it so a thrown error is greppable.
 */
export const RELATION_ERROR_CODES = [
  'RELATION_JOIN_OPTIONS_CONFLICT',
  'RELATION_INVERSE_MISMATCH',
  'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
  'RELATION_SHADOW_COLUMN_COLLISION',
  'RELATION_SHADOW_COLUMN_TYPE_MISMATCH',
  'RELATION_VALUE_CONFLICT',
  'RELATION_VALUE_INCOMPLETE',
  'RELATION_VALUE_REQUIRED',
  'RELATION_STORED_VALUE_INCOMPLETE',
  'RELATION_COMPOSITE_UNSUPPORTED',
  'RELATION_TENANT_BINDING_CONFLICT',
] as const;

export type YdbRelationErrorCode = (typeof RELATION_ERROR_CODES)[number];

/**
 * Deterministic relation configuration/value error.
 *
 * The message is always prefixed with the code so callers that only see a
 * string (legacy error collection) can still branch on the failure class.
 */
export class YdbRelationError extends Error {
  readonly code: YdbRelationErrorCode;

  constructor(code: YdbRelationErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'YdbRelationError';
    this.code = code;
  }
}
