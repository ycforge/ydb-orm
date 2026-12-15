import {
  resolveEffectiveTableName,
  validateTablePrefix,
} from '../core/table-names.js';

/** Logical bookkeeping table recording applied migrations. */
export const MIGRATIONS_TABLE = 'ydb_migrations';

/**
 * Reserved logical step-table name (#313). The table itself is owned by the
 * micro-step migration feature; the name participates in prefix validation
 * and collision checks already on this base so that merging #313 only has to
 * pass the resolved physical name to its store.
 */
export const MIGRATION_STEPS_TABLE = 'ydb_migration_steps';

/** Effective physical names of the migration bookkeeping tables. */
export interface MigrationTableNames {
  readonly migrationsTable: string;
  readonly stepsTable: string;
}

/**
 * Resolves and validates the migration bookkeeping table names for a prefix.
 * Validates both reserved names even when no migration has run yet (for
 * example `prefix: '9_'` is rejected because the effective name starts with a
 * digit).
 */
export function resolveMigrationTableNames(
  prefix: string | undefined,
): MigrationTableNames {
  const validated = validateTablePrefix(prefix);
  return {
    migrationsTable: resolveEffectiveTableName(
      MIGRATIONS_TABLE,
      validated,
      false,
    ),
    stepsTable: resolveEffectiveTableName(
      MIGRATION_STEPS_TABLE,
      validated,
      false,
    ),
  };
}

/** Reserved effective migration table names for a prefix (for collisions). */
export function reservedMigrationTableNames(
  prefix: string | undefined,
): string[] {
  const names = resolveMigrationTableNames(prefix);
  return [names.migrationsTable, names.stepsTable];
}
