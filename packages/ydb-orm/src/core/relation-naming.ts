import { validateIdentifier } from './sql-utils.js';
import { YdbRelationError } from './relation-error.js';

/** Splits an identifier into deterministic ASCII word tokens. */
function wordTokens(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/**
 * Default physical FK column name: `camelCase(`${relationProperty}_${referencedProperty}`)`.
 *
 * The single generator of relation-owned shadow names (`REL-NAME-03`).
 */
export function relationJoinColumnName(
  relationProperty: string,
  referencedProperty: string,
): string {
  const rel = wordTokens(relationProperty);
  const ref = wordTokens(referencedProperty);
  if (!rel.length || !ref.length) {
    throw new YdbRelationError(
      'RELATION_SHADOW_COLUMN_COLLISION',
      `cannot derive a column name from "${relationProperty}" + "${referencedProperty}"`,
    );
  }
  const head = rel[0].toLowerCase();
  const tail = [...rel.slice(1), ...ref].map(
    (word) => word[0].toUpperCase() + word.slice(1).toLowerCase(),
  );
  const name = head + tail.join('');
  try {
    validateIdentifier(name, `relation "${relationProperty}" foreign key`);
  } catch (error) {
    throw new YdbRelationError(
      'RELATION_SHADOW_COLUMN_COLLISION',
      `generated column name "${name}" is not a valid identifier: ${(error as Error).message}`,
    );
  }
  return name;
}
