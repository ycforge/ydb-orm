import type { YdbPrimitive } from '../core/types.js';
import { YdbQueryError } from '../core/query-error.js';

/** Sort direction for ORDER BY clauses. */
export type OrderDirection = 'ASC' | 'DESC';

/**
 * Runtime validation of the sort direction: trim + uppercase,
 * whitelist ASC|DESC. Protects against SQL injection via a direction
 * passed as any/from JS, bypassing the TS OrderDirection type.
 */
export function normalizeOrderDirection(direction: unknown): OrderDirection {
  if (typeof direction !== 'string') {
    throw new YdbQueryError(
      'EXPRESSION_CONTEXT',
      `Invalid ORDER BY direction: ${String(direction)}. Expected 'ASC' or 'DESC'.`,
    );
  }
  const normalized = direction.trim().toUpperCase();
  if (normalized !== 'ASC' && normalized !== 'DESC') {
    throw new YdbQueryError(
      'EXPRESSION_CONTEXT',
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
    throw new YdbQueryError(
      'EXPRESSION_UNKNOWN_COLUMN',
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
    assertKnownOrderField(field, schema, entityName);
  }
}

export interface OrderClause {
  field: string;
  direction: OrderDirection;
}

/**
 * Validates FindOptions.orderBy entries: string fields default to ASC;
 * `[field, direction]` pairs carry an explicit normalized direction. Unknown
 * fields and invalid directions raise structured errors before any SQL.
 */
export function parseOrderClauses(
  orderBy: unknown,
  schema: Readonly<Record<string, YdbPrimitive>>,
  entityName: string,
  isReserved: (field: string) => boolean,
): OrderClause[] {
  if (orderBy === undefined) return [];
  if (!Array.isArray(orderBy)) {
    throw new YdbQueryError(
      'EXPRESSION_CONTEXT',
      'Invalid ORDER BY: expected an array of field names or [field, direction] pairs.',
    );
  }
  const clauses: OrderClause[] = [];
  for (const entry of orderBy) {
    let field: unknown;
    let rawDirection: unknown = 'ASC';
    if (typeof entry === 'string') {
      field = entry;
    } else if (Array.isArray(entry) && entry.length === 2) {
      field = entry[0];
      rawDirection = entry[1];
    } else {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        'Invalid ORDER BY entry: expected a field name or [field, direction] pair.',
      );
    }
    if (typeof field !== 'string' || isReserved(field)) {
      if (typeof field !== 'string') {
        throw new YdbQueryError(
          'EXPRESSION_UNKNOWN_COLUMN',
          `Unknown field in ORDER BY: "${String(field)}" on entity ${entityName}. Known fields: ${Object.keys(schema).join(', ')}.`,
        );
      }
      throw new Error(
        `Reserved encryption column "${field}" cannot be used in ORDER BY on entity ${entityName}.`,
      );
    }
    assertKnownOrderField(field, schema, entityName);
    clauses.push({
      field,
      direction: normalizeOrderDirection(rawDirection),
    });
  }
  return clauses;
}
