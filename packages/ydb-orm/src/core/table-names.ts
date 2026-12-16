import { validateIdentifier } from './sql-utils.js';
import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';

/** Stable error code of a violated table prefix contract (#315). */
export const INVALID_TABLE_PREFIX = 'INVALID_TABLE_PREFIX';

/** Maximum length of a YDB object name (v26.3). */
export const MAX_TABLE_NAME_LENGTH = 255;

/**
 * Deterministic table prefix configuration error (#315). Always a TypeError
 * with the stable `code` so callers can branch without parsing messages.
 */
export class TablePrefixError extends TypeError {
  readonly code = INVALID_TABLE_PREFIX;

  constructor(message: string) {
    super(message);
    this.name = 'TablePrefixError';
  }
}

const PREFIX_CHAR = /^[A-Za-z0-9_]$/;
const EFFECTIVE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validates a configured table prefix (#315): undefined disables prefixing,
 * an explicit empty string and any non-string are configuration errors;
 * otherwise the value must consist only of ASCII letters, digits or
 * underscores without trimming/coercion.
 */
export function validateTablePrefix(prefix: unknown): string | undefined {
  if (prefix === undefined) return undefined;
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new TablePrefixError(
      'Invalid table prefix: expected a non-empty string containing only ASCII letters, digits, or underscores',
    );
  }
  for (const char of prefix) {
    if (!PREFIX_CHAR.test(char)) {
      throw new TablePrefixError(
        'Invalid table prefix: expected a non-empty string containing only ASCII letters, digits, or underscores',
      );
    }
  }
  return prefix;
}

function isEffectivelyValid(name: string): boolean {
  return (
    name.length <= MAX_TABLE_NAME_LENGTH && EFFECTIVE_IDENTIFIER.test(name)
  );
}

/**
 * Resolves the effective (physical) table name for one logical name (#315).
 *
 * Literal concatenation `prefix + logicalName`; no separator and no
 * "already prefixed" shortcut. When no prefix is configured the logical name
 * is returned untouched — existing deferred identifier validation of the
 * consumer stays in effect. With a prefix configured the effective name is
 * validated here (SQL identifier and at most 255 ASCII characters).
 */
export function resolveEffectiveTableName(
  logicalName: string,
  prefix: string | undefined,
  ignoreGlobalPrefix?: boolean,
): string {
  const validated = validateTablePrefix(prefix);
  if (validated === undefined) return logicalName;
  // With a prefix configured the source logical name is validated here, where
  // previously invalid @JoinTable / keysTable names surfaced only at SQL/DDL
  // time (spec §3.2). Unprefixed models keep the deferred behavior.
  if (
    typeof logicalName !== 'string' ||
    !EFFECTIVE_IDENTIFIER.test(logicalName)
  ) {
    throw new TablePrefixError(
      `Invalid table prefix: effective table name for "${logicalName}" must be a valid SQL identifier of at most 255 characters`,
    );
  }
  if (ignoreGlobalPrefix === true) return logicalName;
  const effective = `${validated}${logicalName}`;
  if (!isEffectivelyValid(effective)) {
    throw new TablePrefixError(
      `Invalid table prefix: effective table name for "${logicalName}" must be a valid SQL identifier of at most 255 characters`,
    );
  }
  try {
    validateIdentifier(effective, 'identifier');
  } catch {
    throw new TablePrefixError(
      `Invalid table prefix: effective table name for "${logicalName}" must be a valid SQL identifier of at most 255 characters`,
    );
  }
  return effective;
}

/**
 * Returns metadata view with the effective physical tableName, or the same
 * object when the name does not change (no prefix / ignoreGlobalPrefix).
 * The source metadata object is never mutated.
 */
export function resolveEntityTableMetadata<T extends YdbEntityMetadata>(
  meta: T,
  prefix: string | undefined,
): T {
  const effective = resolveEffectiveTableName(
    meta.tableName,
    prefix,
    meta.ignoreGlobalPrefix,
  );
  if (effective === meta.tableName) return meta;
  return { ...meta, tableName: effective };
}
