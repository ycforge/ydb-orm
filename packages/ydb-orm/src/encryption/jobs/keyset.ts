import type { YdbQuery } from '../../core/interfaces.js';
import { canonicalStoredValue } from '../../core/canonical-value.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import type { YdbPrimitive } from '../../core/types.js';
import { YdbEncryptionError } from '../errors.js';

/**
 * Deterministic full-PK keyset pagination (spec §16.3, contract I.3).
 *
 * Enumeration is always `ORDER BY pk1, …, pkN` with the lexicographic
 * successor predicate
 * `(pk1 > $pk0) OR (pk1 = $pk0 AND pk2 > $pk1) OR …`, never `OFFSET`, so a
 * page boundary stays stable while rows are rewritten underneath the scan.
 * Checkpoints are the canonical `pk:v1` tuples of the last processed row
 * (contract D.1), which makes resume an exact key comparison.
 *
 * Nothing here can produce a `BATCH UPDATE`: data-dependent re-encryption must
 * issue per-row CAS writes (spec §16.3), so this module only builds reads.
 */

/** Physical primary key component used for keyset ordering. */
export interface YdbKeysetColumn {
  /** Physical column name (never a property name). */
  column: string;
  type: YdbPrimitive;
}

/** Default page size of one keyset page (spec §16.3 default batch size). */
export const DEFAULT_KEYSET_PAGE_SIZE = 100;

/** Hard ceiling of a single page: one YDB SELECT is bounded to 1000 rows. */
export const MAX_KEYSET_PAGE_SIZE = 1000;

/** Parameter name prefix of keyset cursor values. */
const CURSOR_PARAM_PREFIX = 'pk';

function invalidCheckpoint(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_JOB_STATE_INVALID', detail);
}

/** Resolves a bounded page size; never silently accepts a partial page size. */
export function resolveKeysetPageSize(batchSize?: number): number {
  if (batchSize === undefined) return DEFAULT_KEYSET_PAGE_SIZE;
  if (
    typeof batchSize !== 'number' ||
    !Number.isInteger(batchSize) ||
    batchSize < 1
  ) {
    invalidCheckpoint(
      `batch size must be a positive integer (got ${JSON.stringify(batchSize)})`,
    );
  }
  return Math.min(batchSize, MAX_KEYSET_PAGE_SIZE);
}

/** Validates the physical PK column list used for ordering. */
export function assertKeysetColumns(columns: readonly YdbKeysetColumn[]): void {
  if (columns.length === 0) {
    invalidCheckpoint('keyset enumeration requires at least one PK column');
  }
  const seen = new Set<string>();
  for (const column of columns) {
    if (typeof column.column !== 'string' || column.column.length === 0) {
      invalidCheckpoint('keyset column name must be a non-empty string');
    }
    if (seen.has(column.column)) {
      invalidCheckpoint(`keyset column "${column.column}" is declared twice`);
    }
    seen.add(column.column);
  }
}

/** SQL parameter name of the cursor component at `index`. */
export function keysetCursorParam(index: number): string {
  return `${CURSOR_PARAM_PREFIX}${index}`;
}

/** `ORDER BY pk1, pk2, …` fragment (physical columns, declared order). */
export function buildKeysetOrderBySql(
  columns: readonly YdbKeysetColumn[],
): string {
  assertKeysetColumns(columns);
  return columns.map((column) => quoteIdentifier(column.column)).join(', ');
}

/**
 * Lexicographic successor predicate with no `OFFSET`:
 * `(c1 > $pk0) OR (c1 = $pk0 AND c2 > $pk1) OR …`.
 * The full-PK search key can never be null, so no null-safe expansion is
 * needed.
 */
export function buildKeysetWhereSql(
  columns: readonly YdbKeysetColumn[],
): string {
  assertKeysetColumns(columns);
  const branches: string[] = [];
  for (let index = 0; index < columns.length; index += 1) {
    const equalities: string[] = [];
    for (let prefix = 0; prefix < index; prefix += 1) {
      equalities.push(
        `${quoteIdentifier(columns[prefix].column)} = $${keysetCursorParam(prefix)}`,
      );
    }
    equalities.push(
      `${quoteIdentifier(columns[index].column)} > $${keysetCursorParam(index)}`,
    );
    branches.push(`(${equalities.join(' AND ')})`);
  }
  return branches.join(' OR ');
}

/** Binds the cursor values of a keyset predicate (`$pk0`, `$pk1`, …). */
export function bindKeysetCursor(
  query: YdbQuery,
  columns: readonly YdbKeysetColumn[],
  values: readonly unknown[],
): void {
  if (values.length !== columns.length) {
    invalidCheckpoint(
      `keyset cursor has ${values.length} value(s) for ${columns.length} PK column(s)`,
    );
  }
  columns.forEach((column, index) => {
    query.parameter(
      keysetCursorParam(index),
      mapToYdb(column.type, values[index], column.column),
    );
  });
}

/** Canonical `pk:v1` checkpoint of an already-processed row. */
export function encodeKeysetCheckpoint(
  columns: readonly YdbKeysetColumn[],
  values: readonly unknown[],
): string {
  assertKeysetColumns(columns);
  if (values.length !== columns.length) {
    invalidCheckpoint(
      `keyset checkpoint has ${values.length} value(s) for ${columns.length} PK column(s)`,
    );
  }
  return JSON.stringify([
    'pk:v1',
    columns.map((column, index) => [
      column.column,
      column.type,
      canonicalStoredValue(column.type, values[index]),
    ]),
  ]);
}

/**
 * Decodes one canonical stored value of a `pk:v1` component back into the
 * typed value the SDK mapper expects. Uuid/Utf8/date strings pass through;
 * numeric ordinals, booleans and base64 byte strings are restored.
 */
export function decodeKeysetStoredValue(
  type: YdbPrimitive,
  value: string,
): unknown {
  switch (type) {
    case 'Int32':
    case 'Double':
    case 'Float': {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw new Error(`not a finite ${type} value`);
      }
      return numeric;
    }
    case 'Bool':
      if (value !== 'true' && value !== 'false') {
        throw new Error('not a boolean value');
      }
      return value === 'true';
    case 'Bytes':
      return new Uint8Array(Buffer.from(value, 'base64'));
    default:
      // Uuid/Utf8/Int64/Date/Datetime/Timestamp accept the canonical string.
      return value;
  }
}

/**
 * Parses a canonical `pk:v1` checkpoint into typed cursor values.
 *
 * The string must be **byte-for-byte** the canonical encoding of those values
 * (same component names/types/order, canonical storage forms, no whitespace or
 * non-canonical escapes): a checkpoint is resume state, never user input to be
 * repaired. Anything else fails.
 */
export function parseKeysetCheckpoint(
  checkpoint: string,
  columns: readonly YdbKeysetColumn[],
): unknown[] {
  assertKeysetColumns(columns);
  let parsed: unknown;
  try {
    parsed = JSON.parse(checkpoint);
  } catch {
    return invalidCheckpoint('checkpoint is not valid JSON');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    parsed[0] !== 'pk:v1' ||
    !Array.isArray(parsed[1])
  ) {
    return invalidCheckpoint('checkpoint is not a canonical pk:v1 tuple');
  }
  const entries = parsed[1] as unknown[];
  if (entries.length !== columns.length) {
    return invalidCheckpoint(
      `checkpoint has ${entries.length} component(s), expected ${columns.length}`,
    );
  }
  const values: unknown[] = [];
  columns.forEach((column, index) => {
    const entry = entries[index];
    if (
      !Array.isArray(entry) ||
      entry.length !== 3 ||
      entry[0] !== column.column ||
      entry[1] !== column.type ||
      typeof entry[2] !== 'string'
    ) {
      invalidCheckpoint(
        `checkpoint component ${index} does not match (${column.column}:${column.type})`,
      );
    }
    try {
      const decoded = decodeKeysetStoredValue(column.type, entry[2]);
      // Alias forms (e.g. "1e0" for Int32, non-canonical base64) must not
      // select a different key than the one that was checkpointed.
      if (canonicalStoredValue(column.type, decoded) !== entry[2]) {
        invalidCheckpoint(
          `checkpoint component "${column.column}" is not canonical ${column.type} storage form`,
        );
      }
      values.push(decoded);
    } catch (error) {
      if (error instanceof YdbEncryptionError) throw error;
      invalidCheckpoint(
        `checkpoint component "${column.column}" is not a valid ${column.type} storage value`,
      );
    }
  });
  // Whitespace, key order, escapes and trailing data can all round-trip
  // through JSON.parse while producing a different (but equivalent) string.
  // Resume state must be exactly the canonical re-encoding.
  if (encodeKeysetCheckpoint(columns, values) !== checkpoint) {
    return invalidCheckpoint('checkpoint is not the canonical pk:v1 encoding');
  }
  return values;
}

/** Input of one keyset page SELECT. */
export interface KeysetPageSqlInput {
  tableName: string;
  /** Physical PK columns of the table, in physical order. */
  columns: readonly YdbKeysetColumn[];
  /** Additional physical columns in the projection (PK is added first). */
  projection?: readonly string[];
  /** false for the first page (no predicate at all). */
  hasCursor: boolean;
  /** Already resolved/bounded page size. */
  limit: number;
}

/**
 * One keyset page: `SELECT <pk, projection> FROM t [WHERE successor] ORDER BY
 * pk… LIMIT n`. No `OFFSET`, no JSON functions over `Bytes`.
 */
export function buildKeysetPageSql(input: KeysetPageSqlInput): string {
  assertKeysetColumns(input.columns);
  const projection = [
    ...input.columns.map((column) => quoteIdentifier(column.column)),
    ...(input.projection ?? []).map((column) => quoteIdentifier(column)),
  ];
  const where = input.hasCursor
    ? `WHERE ${buildKeysetWhereSql(input.columns)} `
    : '';
  return (
    `SELECT ${projection.join(', ')} FROM ${quoteIdentifier(input.tableName)} ` +
    `${where}ORDER BY ${buildKeysetOrderBySql(input.columns)} ` +
    `LIMIT ${input.limit}`
  );
}
