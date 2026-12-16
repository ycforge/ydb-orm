/**
 * Stable error codes and error class for the micro-step migration runtime
 * (#313).
 */
export type YdbMigrationDdlErrorCode =
  | 'MIGRATION_DDL_EMPTY'
  | 'MIGRATION_DDL_SCAN_ERROR'
  | 'MIGRATION_DDL_MULTIPLE_STATEMENTS'
  | 'MIGRATION_DDL_NOT_DDL';

export type YdbMigrationErrorCode =
  | YdbMigrationDdlErrorCode
  | 'MIGRATION_NESTED_TRANSACTION'
  | 'MIGRATION_INVALID_STEP'
  | 'MIGRATION_INVALID_STEPS'
  | 'MIGRATION_INVALID_STEP_IDENTITY'
  | 'MIGRATION_BOOKKEEPING_INVALID';

/** Positioned span of one top-level SQL statement. */
export interface DdlStatementSpan {
  /** Zero-based UTF-16 start offset (first significant character). */
  readonly startOffset: number;
  /** Zero-based exclusive UTF-16 end offset. */
  readonly endOffset: number;
  /** One-based line of the first significant character. */
  readonly startLine: number;
  /** One-based column of the first significant character. */
  readonly startColumn: number;
}

/**
 * Error thrown by the migration DSL and step execution engine (#313).
 * `code` is a stable machine-readable identifier; optional fields carry
 * positions/spans for scanner errors and diagnostic data for the rest.
 */
export class YdbMigrationError extends Error {
  readonly code: YdbMigrationErrorCode;
  readonly offset?: number;
  readonly line?: number;
  readonly column?: number;
  readonly reason?: string;
  readonly statements?: readonly DdlStatementSpan[];
  readonly leadingText?: string;

  constructor(
    code: YdbMigrationErrorCode,
    message: string,
    details: {
      offset?: number;
      line?: number;
      column?: number;
      reason?: string;
      statements?: readonly DdlStatementSpan[];
      leadingText?: string;
      cause?: unknown;
    } = {},
  ) {
    super(
      message,
      details.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = 'YdbMigrationError';
    this.code = code;
    if (details.offset !== undefined) this.offset = details.offset;
    if (details.line !== undefined) this.line = details.line;
    if (details.column !== undefined) this.column = details.column;
    if (details.reason !== undefined) this.reason = details.reason;
    if (details.statements !== undefined) this.statements = details.statements;
    if (details.leadingText !== undefined)
      this.leadingText = details.leadingText;
  }
}

/** All stable DDL validation error codes. */
export const YDB_MIGRATION_DDL_ERROR_CODES: readonly YdbMigrationDdlErrorCode[] =
  Object.freeze([
    'MIGRATION_DDL_EMPTY',
    'MIGRATION_DDL_SCAN_ERROR',
    'MIGRATION_DDL_MULTIPLE_STATEMENTS',
    'MIGRATION_DDL_NOT_DDL',
  ]);
