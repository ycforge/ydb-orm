import type { YdbPrimitive } from '../core/types.js';

/** Sort direction for ORDER BY clauses. */
export type OrderDirection = 'ASC' | 'DESC';

/**
 * Runtime validation of the sort direction: trim + uppercase,
 * whitelist ASC|DESC. Protects against SQL injection via a direction
 * passed as any/from JS, bypassing the TS OrderDirection type.
 */
export function normalizeOrderDirection(direction: unknown): OrderDirection {
  if (typeof direction !== 'string') {
    throw new Error(
      `Invalid ORDER BY direction: ${String(direction)}. Expected 'ASC' or 'DESC'.`,
    );
  }
  const normalized = direction.trim().toUpperCase();
  if (normalized !== 'ASC' && normalized !== 'DESC') {
    throw new Error(
      `Invalid ORDER BY direction: "${direction}". Allowed values: ASC, DESC.`,
    );
  }
  return normalized;
}

/** Validates a field name at orderBy()/addOrderBy() call time. */
export function assertKnownOrderField(
  field: string,
  schema: Readonly<Record<string, YdbPrimitive>>,
  entityName: string,
): void {
  if (typeof field !== 'string' || !Object.hasOwn(schema, field)) {
    throw new Error(
      `Unknown field in ORDER BY: "${String(field)}" on entity ${entityName}. Known fields: ${Object.keys(schema).join(', ')}.`,
    );
  }
}

/** Validates all accumulated ORDER BY fields at build time. */
export function validateOrderClauses(
  clauses: readonly { field: string }[],
  schema: Readonly<Record<string, YdbPrimitive>>,
  entityName: string,
  isReserved: (field: string) => boolean,
): void {
  for (const { field } of clauses) {
    if (isReserved(field)) {
      throw new Error(
        `Reserved encryption column "${field}" cannot be used in ORDER BY on entity ${entityName}.`,
      );
    }
    if (!Object.hasOwn(schema, field)) {
      throw new Error(
        `Unknown field in ORDER BY: "${field}" on entity ` +
          `${entityName}. Known fields: ${Object.keys(schema).join(', ')}. ` +
          `Check for a typo in the property name.`,
      );
    }
  }
}
