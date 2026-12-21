import { YdbPrimaryKeyError } from '../core/primary-key-error.js';

/**
 * Validates the shape of `@YdbEntity({ primaryKeyOrder })` at decoration time
 * (#300).
 *
 * Accepted: `undefined` or a non-empty array of non-empty (not
 * whitespace-only) strings without duplicates. Everything else is a
 * deterministic `PRIMARY_KEY_ORDER_INVALID` error thrown while the module is
 * being loaded, like the table-name check.
 */
export function assertPrimaryKeyOrderShape(
  entityName: string,
  value: unknown,
): asserts value is readonly string[] | undefined {
  if (value === undefined) return;

  if (!Array.isArray(value) || value.length === 0) {
    throw new YdbPrimaryKeyError(
      'PRIMARY_KEY_ORDER_INVALID',
      `entity "${entityName}": primaryKeyOrder must be a non-empty array of non-empty strings.`,
    );
  }

  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new YdbPrimaryKeyError(
        'PRIMARY_KEY_ORDER_INVALID',
        `entity "${entityName}": primaryKeyOrder must be a non-empty array of non-empty strings.`,
      );
    }
  }

  const seen = new Set<string>();
  for (const entry of value) {
    if (seen.has(entry)) {
      throw new YdbPrimaryKeyError(
        'PRIMARY_KEY_ORDER_INVALID',
        `entity "${entityName}": primaryKeyOrder contains duplicate column "${entry}".`,
      );
    }
    seen.add(entry);
  }
}

/**
 * Applies an explicit physical primary-key order (#300).
 *
 * This is the single place where the effective physical PK order is derived:
 * both the relation join model (`physicalPrimaryKeys`) and
 * `resolvePhysicalPrimaryKey` call it, so schema sync, migrations,
 * persistence WHERE/`ORDER BY` and the encryption `pk:v1` tuple always follow
 * one order.
 *
 * The semantics are all-or-nothing: when `explicit` is present it must list
 * every physical PK column exactly once. A missing or unknown name raises a
 * deterministic `PRIMARY_KEY_ORDER_MISMATCH` at metadata resolution, never on
 * the first DB query.
 *
 * @param entityName class name for deterministic diagnostics
 * @param physical effective physical PK in declaration order
 * @param explicit `@YdbEntity({ primaryKeyOrder })`, undefined when absent
 * @returns `physical` unchanged (same array reference) when `explicit` is
 *   undefined; otherwise a new array in the explicit order
 */
export function orderPrimaryKeyColumns(
  entityName: string,
  physical: readonly string[],
  explicit: readonly string[] | undefined,
): readonly string[] {
  if (explicit === undefined) return physical;

  const missing = physical.filter((column) => !explicit.includes(column));
  const unknown = explicit.filter((column) => !physical.includes(column));

  if (missing.length || unknown.length) {
    const parts: string[] = [];
    if (missing.length) parts.push(`missing [${missing.join(', ')}]`);
    if (unknown.length) parts.push(`unknown [${unknown.join(', ')}]`);
    throw new YdbPrimaryKeyError(
      'PRIMARY_KEY_ORDER_MISMATCH',
      `entity "${entityName}": primaryKeyOrder must list every physical primary key column exactly once; ` +
        `${parts.join(', ')}; physical primary key is [${physical.join(', ')}] ` +
        `(declared and relation-owned columns).`,
    );
  }

  return [...explicit];
}
