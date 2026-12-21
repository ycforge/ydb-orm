/**
 * Internal migration metadata helpers (#313).
 *
 * Declarative step migrations are tracked in a module-private WeakMap rather
 * than by mutating a user migration's own `steps` property: legacy migrations
 * may legitimately carry their own `steps` data/method (for example a list of
 * SQL strings used by up()/down()). Programmatic step migrations are still
 * recognized when their `steps` value is an array containing branded step
 * descriptors.
 */
import type { YdbMigration } from './migration.interface.js';
import {
  isMigrationStep,
  validateMigrationSteps,
  type YdbMigrationStep,
} from './migration-steps.js';

const STEP_MIGRATIONS = new WeakMap<object, readonly YdbMigrationStep[]>();
const LEGACY_MIGRATIONS = new WeakSet<object>();

/** Whether `value` is a non-empty array of branded `step()` descriptors. */
export function isBrandedStepArray(
  value: unknown,
): value is readonly YdbMigrationStep[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => isMigrationStep(item))
  );
}

/** Registers a loader-adapted declarative step migration. */
export function registerStepMigration(
  migration: YdbMigration,
  steps: readonly YdbMigrationStep[],
): void {
  LEGACY_MIGRATIONS.delete(migration);
  STEP_MIGRATIONS.set(migration, steps);
}

/** Registers a loader-created legacy migration (its own `steps` is ignored). */
export function registerLegacyMigration(migration: YdbMigration): void {
  STEP_MIGRATIONS.delete(migration);
  LEGACY_MIGRATIONS.add(migration);
}

/**
 * Returns validated declared steps for a step migration, or undefined for a
 * legacy migration. A legacy migration's own `steps` property is not
 * interpreted as a declaration unless it contains branded step descriptors
 * (programmatic step migration). A mixed/duplicate branded declaration fails
 * closed via validateMigrationSteps().
 */
export function getStepMigrationSteps(
  migration: YdbMigration,
): readonly YdbMigrationStep[] | undefined {
  if (STEP_MIGRATIONS.has(migration)) {
    return STEP_MIGRATIONS.get(migration);
  }
  if (LEGACY_MIGRATIONS.has(migration)) {
    return undefined;
  }
  const candidate = (migration as { steps?: unknown }).steps;
  if (
    !Array.isArray(candidate) ||
    !candidate.some((item) => isMigrationStep(item))
  ) {
    return undefined;
  }
  return validateMigrationSteps(candidate);
}

/** Whether the migration is a declarative step migration. */
export function isStepMigration(migration: YdbMigration): boolean {
  return getStepMigrationSteps(migration) !== undefined;
}
