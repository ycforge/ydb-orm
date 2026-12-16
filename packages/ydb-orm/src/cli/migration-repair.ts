import fs from 'node:fs';
import type { YdbMigration } from '../migrations/migration.interface.js';
import { loadMigrationsFromDir } from '../migrations/migration-loader.js';
import { getStepMigrationSteps } from '../migrations/migration-metadata.js';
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
 *  - `kind === 'legacy'`: no migration file is needed; the directory is
 *    never loaded (an unrelated invalid file in --dir cannot break repair);
 *  - `kind === 'step'`: the migration file with declared steps is required
 *    even before the first step row exists (crash between claim and first
 *    step upsert) — the directory is loaded and the file is located by its
 *    full content hash (renames keep the hash, #101);
 *  - kind absent (pre-kind bookkeeping rows): determine from the migration
 *    file when available, else from durable step rows, else legacy; legacy
 *    repair still tolerates a missing/broken directory;
 *  - if the file is missing/unmatched, the string target is returned and the
 *    runner fails closed before writing.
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

  if (record.kind === 'legacy') return targetName;

  if (record.kind === 'step') {
    if (!pathExists(migrationsDir)) return targetName;
    const migrations = await loadMigrations(migrationsDir);
    return migrations.find((item) => item.hash === record.hash) ?? targetName;
  }

  // Pre-kind record: prefer the migration file when it is available.
  let migrations: YdbMigration[] | undefined;
  let loadFailed = false;
  if (pathExists(migrationsDir)) {
    try {
      migrations = await loadMigrations(migrationsDir);
    } catch {
      migrations = undefined;
      loadFailed = true;
    }
  }
  if (migrations) {
    const matched = migrations.find((item) => item.hash === record.hash);
    if (matched) {
      return getStepMigrationSteps(matched) !== undefined
        ? matched
        : targetName;
    }
  }

  const hasRows = await runner.hasMigrationStepRecords(record.hash);
  if (!hasRows) return targetName;
  if (!pathExists(migrationsDir)) return targetName;
  if (migrations) {
    return migrations.find((item) => item.hash === record.hash) ?? targetName;
  }
  if (loadFailed) {
    // Step rows require declared steps: try again so the loader error
    // surfaces before any repair write instead of being swallowed.
    const loaded = await loadMigrations(migrationsDir);
    return loaded.find((item) => item.hash === record.hash) ?? targetName;
  }
  return targetName;
}
