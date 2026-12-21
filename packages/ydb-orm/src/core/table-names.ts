import { validateIdentifier } from './sql-utils.js';
import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';

/** Stable error code of a violated table prefix contract (#315). */
export const INVALID_TABLE_PREFIX = 'INVALID_TABLE_PREFIX';

/** Stable error code of an unsupported own-table prefix target (#324). */
export const PREFIX_UNSUPPORTED = 'PREFIX_UNSUPPORTED';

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

/**
 * Deterministic own-table prefix restriction error (#324).
 */
export class TablePrefixUnsupportedError extends Error {
  readonly code = PREFIX_UNSUPPORTED;

  constructor(detail: string) {
    super(`${PREFIX_UNSUPPORTED}: ${detail}`);
    this.name = 'TablePrefixUnsupportedError';
  }
}

/**
 * Validates an explicit own-table prefix override (#324). Unlike configured
 * prefixes, an override cannot be undefined: the method requires a prefix.
 */
export function validateOwnTablePrefixOverride(prefix: unknown): string {
  if (prefix === undefined) {
    throw new TablePrefixError(
      'Invalid table prefix: expected a non-empty string containing only ASCII letters, digits, or underscores',
    );
  }
  return validateTablePrefix(prefix) as string;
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
function validatePrefixedName(logicalName: string, effective: string): string {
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
 * Resolves an explicit own-table prefix override (#324): the override replaces
 * any configured prefix and bypasses `ignoreGlobalPrefix`.
 */
export function resolveOverriddenTableName(
  logicalName: string,
  overridePrefix: string | undefined,
): string;
export function resolveOverriddenTableName(
  logicalName: string,
  configuredPrefix: string | undefined,
  ownTablePrefixOverride: string | undefined,
): string;
export function resolveOverriddenTableName(
  logicalName: string,
  prefixOrOverride: string | undefined,
  ownTablePrefixOverride?: string,
): string {
  const overridePrefix =
    arguments.length >= 3 ? ownTablePrefixOverride : prefixOrOverride;
  if (arguments.length >= 3 && overridePrefix === undefined) {
    return resolveEffectiveTableName(logicalName, prefixOrOverride, false);
  }
  if (overridePrefix === undefined) return logicalName;
  const validated = validateTablePrefix(overridePrefix) as string;
  return validatePrefixedName(logicalName, `${validated}${logicalName}`);
}

export function resolveEffectiveTableName(
  logicalName: string,
  prefix: string | undefined,
  ignoreGlobalPrefix?: boolean,
  ownTablePrefixOverride?: string,
): string {
  if (ownTablePrefixOverride !== undefined) {
    return resolveOverriddenTableName(logicalName, ownTablePrefixOverride);
  }
  const validated = validateTablePrefix(prefix);
  if (validated === undefined) return logicalName;
  if (
    typeof logicalName !== 'string' ||
    !EFFECTIVE_IDENTIFIER.test(logicalName)
  ) {
    throw new TablePrefixError(
      `Invalid table prefix: effective table name for "${logicalName}" must be a valid SQL identifier of at most 255 characters`,
    );
  }
  if (ignoreGlobalPrefix === true) return logicalName;
  return validatePrefixedName(logicalName, `${validated}${logicalName}`);
}

/**
 * Returns metadata view with the effective physical tableName, or the same
 * object when the name does not change (no prefix / ignoreGlobalPrefix).
 * An explicit own-table override (#324) replaces the configured prefix and
 * bypasses `ignoreGlobalPrefix`. The source metadata object is never mutated.
 */
export function resolveEntityTableMetadata<T extends YdbEntityMetadata>(
  meta: T,
  prefix: string | undefined,
  ownTablePrefixOverride?: string,
): T {
  const effective = resolveEffectiveTableName(
    meta.tableName,
    prefix,
    meta.ignoreGlobalPrefix,
    ownTablePrefixOverride,
  );
  if (effective === meta.tableName) return meta;
  return { ...meta, tableName: effective };
}
