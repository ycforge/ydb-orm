/**
 * Reserved physical columns of the envelope scheme (contract B.8 / E.4).
 *
 * Both columns are nullable. `_ydb_enc_scheme IS NULL` denotes a Legacy row
 * inside an enrolled entity. User metadata/select/where/orderBy must never
 * address the reserved `_ydb_*` namespace.
 */

/** Scheme column: `full` | `per-tenant` | `per-entity`; NULL = Legacy. */
export const ENVELOPE_SCHEME_COLUMN = '_ydb_enc_scheme';

/** Canonical UTF-8 JSON envelope column. */
export const ENVELOPE_COLUMN = '_ydb_envelope';

/** Prefix reserved for ORM-internal physical columns. */
export const ENCRYPTION_COLUMN_PREFIX = '_ydb_';

/** True for any ORM-internal `_ydb_*` column name. */
export function isReservedEncryptionColumn(name: string): boolean {
  return name.startsWith(ENCRYPTION_COLUMN_PREFIX);
}

/**
 * True for the envelope-specific synthetic columns. Any other `_ydb_*` name is
 * still reserved, but only these two carry envelope semantics.
 */
export function isEncryptionSyntheticColumn(name: string): boolean {
  return name === ENVELOPE_SCHEME_COLUMN || name === ENVELOPE_COLUMN;
}
