import type { QueryOptions } from '../core/query-options.js';
import { YdbQueryError } from '../core/query-error.js';

/** Physical primary-key tuple in the entity's effective physical PK order. */
export type PkTuple = readonly unknown[];

/** Conflict handling mode of insertManyWithConflict(). */
export type InsertManyConflictMode = 'fail' | 'ignore' | 'replace';

/** Options of insertManyWithConflict(): a transaction/cancellation-aware
 * QueryOptions plus the required conflict mode. */
export interface InsertManyConflictOptions extends QueryOptions {
  onConflict: InsertManyConflictMode;
}

/** Counts and created-row keys returned by insertManyWithConflict(). */
export interface InsertManyConflictResult {
  created: number;
  updated: number;
  skipped: number;
  keys: PkTuple[];
}

/**
 * Validates the conflict mode before any SQL: a missing option object,
 * missing mode or unknown mode is rejected deterministically.
 */
export function validateInsertManyConflictOptions(
  options: unknown,
): InsertManyConflictMode {
  const mode =
    options !== null && typeof options === 'object'
      ? (options as { onConflict?: unknown }).onConflict
      : undefined;
  if (mode !== 'fail' && mode !== 'ignore' && mode !== 'replace') {
    throw new YdbQueryError(
      'INSERT_MANY_INVALID_CONFLICT_MODE',
      `Invalid or missing onConflict mode "${String(mode)}". Expected "fail", "ignore" or "replace".`,
    );
  }
  return mode;
}

/**
 * Statement prefix for an explicit conflict mode. YDB has no INSERT ... OR
 * IGNORE syntax, so ignore mode filters rows against same-transaction
 * pre-read state and writes the surviving rows with plain INSERT.
 */
export function conflictInsertKeyword(
  mode: InsertManyConflictMode,
): 'INSERT' | 'UPSERT' {
  switch (mode) {
    case 'fail':
    case 'ignore':
      return 'INSERT';
    case 'replace':
      return 'UPSERT';
  }
}
