import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import { YdbQueryError } from '../core/query-error.js';

export type PresenceOperator = '$isPresent' | '$isNull';

export interface PresenceCondition {
  operator: PresenceOperator;
  expected: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True for an operator object whose keys are a non-empty subset of the
 * encrypted-field presence operators ($isPresent/$isNull).
 */
export function isPresenceOperatorObject(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length) return false;
  return keys.every((key) => key === '$isPresent' || key === '$isNull');
}

/**
 * True when a field predicate consists only of presence checks (optionally
 * nested in field-level $and/$or groups). Blind-index planning skips such
 * leaves.
 */
export function isPresenceOnlyValue(value: unknown): boolean {
  if (isPresenceOperatorObject(value)) return true;
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length === 1 &&
    (keys[0] === '$and' || keys[0] === '$or') &&
    Array.isArray(value[keys[0]])
  ) {
    const list = value[keys[0]] as unknown[];
    return list.length > 0 && list.every((item) => isPresenceOnlyValue(item));
  }
  return false;
}

/** Parses the presence operators of a value, validating boolean flags. */
export function readPresenceConditions(
  field: string,
  value: unknown,
  entityName: string,
): PresenceCondition[] {
  if (!isPresenceOperatorObject(value)) {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_OPERATOR',
      `Invalid presence predicate on field "${field}" of entity ${entityName}`,
    );
  }
  const conditions: PresenceCondition[] = [];
  for (const [operator, expected] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (typeof expected !== 'boolean') {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Presence operator "${operator}" on field "${field}" of entity ${entityName} requires a boolean value`,
      );
    }
    conditions.push({
      operator: operator as PresenceOperator,
      expected,
    });
  }
  return conditions;
}

/**
 * Finds encrypted-field presence leaves anywhere in the WHERE tree, including
 * query-level $and/$or groups and field-level logical groups. Related
 * predicates and expression leaves are not descended into.
 */
export function collectEncryptedPresenceLeaves(
  meta: YdbEntityMetadata,
  where: Record<string, unknown>,
): Array<{ field: string; value: unknown }> {
  const encrypted = new Set(
    meta.encryptedFields.map((field) => field.propertyKey),
  );
  const leaves: Array<{ field: string; value: unknown }> = [];

  const visitFieldValue = (field: string, value: unknown): void => {
    if (isPresenceOperatorObject(value)) {
      leaves.push({ field, value });
      return;
    }
    if (!isPlainObject(value)) return;
    const keys = Object.keys(value);
    if (
      keys.length === 1 &&
      (keys[0] === '$and' || keys[0] === '$or') &&
      Array.isArray(value[keys[0]])
    ) {
      for (const sub of value[keys[0]] as unknown[]) {
        visitFieldValue(field, sub);
      }
    }
  };

  const visitNode = (node: unknown): void => {
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (value === undefined) continue;
      if ((key === '$and' || key === '$or') && Array.isArray(value)) {
        for (const sub of value) visitNode(sub);
        continue;
      }
      if (key === '$expr') continue;
      if (encrypted.has(key)) visitFieldValue(key, value);
    }
  };

  visitNode(where);
  return leaves;
}

/** Rejects presence predicates on envelope-enrolled encrypted fields. */
export function assertEnvelopePresenceAllowed(
  meta: YdbEntityMetadata,
  where: Record<string, unknown>,
  enrolled: boolean,
  entityName: string,
): void {
  if (!enrolled) return;
  const leaves = collectEncryptedPresenceLeaves(meta, where);
  if (!leaves.length) return;
  throw new YdbQueryError(
    'EXPRESSION_ENCRYPTED_FIELD',
    `Presence predicates on encrypted field "${leaves[0].field}" are not supported for envelope-enrolled entity ${entityName}`,
  );
}
