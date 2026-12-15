import fs from 'node:fs';
import type { YdbMigration } from '../migrations/migration.interface.js';
import { loadMigrationsFromDir } from '../migrations/migration-loader.js';
import type { YdbMigrationRunner } from '../migrations/migration-runner.js';

export interface ResolveRepairTargetOptions {
  /** Test seam (default: loadMigrationsFromDir). */
  loadMigrations?: (dir: string) => Promise<YdbMigration[]>;
  /** Test seam (default: fs.existsSync). */
  pathExists?: (path: string) => boolean;
}

/**
 * Resolves the target of `migration:repair` (#313):
 *  - the bookkeeping record is looked up first (by hash, then by name);
 *  - a legacy record (no durable step rows) does not need its migration file,
 *    so the directory is never loaded (an unrelated invalid file in --dir
 *    cannot break legacy repair);
 *  - a step-migration record is located in the directory by its full content
 *    hash — renaming the file keeps the hash (#101), so repair by the old
 *    bookkeeping name still finds the renamed file;
 *  - if the file is missing/unmatched, the original string target is returned
 *    and the runner fails closed before writing.
 */
export async function resolveRepairTarget(
  runner: Pick<
    YdbMigrationRunner,
    'getAppliedMigrations' | 'hasMigrationStepRecords'
  >,
  migrationsDir: string,
  targetName: string,
  options: ResolveRepairTargetOptions = {},
): Promise<YdbMigration | string> {
  const loadMigrations = options.loadMigrations ?? loadMigrationsFromDir;
  const pathExists = options.pathExists ?? fs.existsSync;

  const applied = await runner.getAppliedMigrations();
  const record =
    applied.find((item) => item.hash === targetName) ??
    applied.find((item) => item.name === targetName);
  if (!record?.hash) return targetName;

  const needsSteps = await runner.hasMigrationStepRecords(record.hash);
  if (!needsSteps) return targetName;
  if (!pathExists(migrationsDir)) return targetName;

  const migrations = await loadMigrations(migrationsDir);
  const matched = migrations.find((item) => item.hash === record.hash);
  return matched ?? targetName;
}
