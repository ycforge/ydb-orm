/**
 * Read-only access to the migration bookkeeping tables (#152, #313).
 *
 * The readiness check (migration:check/status/show) must not modify the DB,
 * so the YdbMigrationRunner.status path (ensureMigrationsTable ->
 * CREATE TABLE IF NOT EXISTS + possible ALTER for legacy tables) is off
 * limits. Instead:
 *  1. the existence of `ydb_migrations` (and optionally
 *     `ydb_migration_steps`) is determined via metadata — DescribeTable
 *     through the Table service (`YdbSchemaSyncer.describeTable`, #91: null
 *     only when the table is truly absent; any other error propagates,
 *     nothing is swallowed);
 *  2. records are read via a bare SELECT of only the columns that actually
 *     exist: legacy tables (created before #101) may lack `hash`/`state`,
 *     and pre-#313 tables may lack `kind` — instead of ALTER, their absence
 *     is merely accounted for on read (kind is optional/backward-compatible);
 *  3. no DDL or writes happen here at all.
 *
 * The step table is optional: absent -> no `steps` section in the snapshot;
 * present -> deterministic records sorted by full migration id, then
 * numeric step_index.
 */
import type { Driver } from '@ydbjs/core';
import { quoteIdentifier } from '../core/sql-utils.js';
import type { YdbExecutor } from '../core/interfaces.js';
import {
  YdbSchemaSyncer,
  type YdbTableDescription,
} from '../schema/schema-sync.js';
import {
  appliedRecordFromRow,
  compareStepRecords,
  migrationStepRecordFromRow,
  type AppliedMigration,
  type MigrationStepRecord,
} from './migration-runner.js';
import {
  resolveMigrationTableNames,
  type MigrationTableNames,
} from './migration-table-names.js';
import { validateTablePrefix } from '../core/table-names.js';

/** Optional read-only snapshot of the step bookkeeping table (#313). */
export interface MigrationStepsSnapshot {
  records: MigrationStepRecord[];
}

/** Snapshot of the migration bookkeeping table without any schema change. */
export interface MigrationBookkeepingSnapshot {
  /** The bookkeeping table exists. */
  exists: boolean;
  /**
   * Legacy format (pre-#101): the `hash`/`state` columns are absent —
   * matching is by name and every record is implied applied.
   */
  legacy: boolean;
  /** Bookkeeping records in application order. */
  records: AppliedMigration[];
  /**
   * Present only when `ydb_migration_steps` exists; omitted when the table
   * is absent (see #313).
   */
  steps?: MigrationStepsSnapshot;
}

/** Snapshot-read dependencies: driver (metadata) + executor (SELECT). */
export interface MigrationBookkeepingDeps {
  driver: Driver;
  executor: YdbExecutor;
  /** Table prefix of the configuration (#315); undefined — unprefixed. */
  prefix?: string;
}

/**
 * Reads the state of the bookkeeping tables WITHOUT creating or modifying
 * anything. A missing table is a normal result ({ exists: false }), not an
 * error: a fresh database has not been initialized with migrations yet.
 */
export async function readBookkeepingSnapshot(
  deps: MigrationBookkeepingDeps,
  options?: {
    /** Test seam (defaults to DescribeTable via YdbSchemaSyncer). */
    describeTable?: (tableName: string) => Promise<YdbTableDescription | null>;
  },
): Promise<MigrationBookkeepingSnapshot> {
  const prefix = validateTablePrefix(deps.prefix);
  const tableNames: MigrationTableNames = resolveMigrationTableNames(prefix);
  const describeTable =
    options?.describeTable ??
    ((tableName: string) =>
      new YdbSchemaSyncer(
        deps.driver,
        deps.executor,
        prefix !== undefined ? { prefix } : undefined,
      ).describeTable(tableName));

  const description = await describeTable(tableNames.migrationsTable);
  const stepsDescription = await describeTable(tableNames.stepsTable);

  let snapshot: MigrationBookkeepingSnapshot;
  if (!description) {
    snapshot = { exists: false, legacy: false, records: [] };
  } else {
    const hasHash = description.columns.has('hash');
    const hasState = description.columns.has('state');
    const legacy = !hasHash || !hasState;
    const selected = ['`id`', '`timestamp`', '`name`'];
    if (!legacy) selected.push('`hash`', '`state`');
    // Pre-#313 tables have no `kind` column: read without it (records come
    // back with kind undefined, the backward-compatible pre-kind format).
    if (description.columns.has('kind')) selected.push('`kind`');

    const sets = (await deps.executor([
      `SELECT ${selected.join(', ')} FROM ${quoteIdentifier(tableNames.migrationsTable)}`,
    ] as unknown as TemplateStringsArray)) as Record<string, any>[][];

    snapshot = {
      exists: true,
      legacy,
      records: (sets[0] ?? [])
        .map((row) => appliedRecordFromRow(row, tableNames.migrationsTable))
        .sort((a, b) => a.timestamp - b.timestamp || a.id - b.id),
    };
  }

  if (stepsDescription) {
    const stepsSets = (await deps.executor([
      `SELECT \`migration_id\`, \`step_index\`, \`direction\`, \`state\`, \`updated_at\` ` +
        `FROM ${quoteIdentifier(tableNames.stepsTable)}`,
    ] as unknown as TemplateStringsArray)) as Record<string, any>[][];
    snapshot.steps = {
      records: (stepsSets[0] ?? [])
        .map((row) => migrationStepRecordFromRow(row, tableNames.stepsTable))
        .sort(compareStepRecords),
    };
  }

  return snapshot;
}
