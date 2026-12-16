import { createHash } from 'node:crypto';
import type { Driver } from '@ydbjs/core';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import { YDBError } from '@ydbjs/error';
import { YdbExecutor } from '../core/interfaces.js';
import { mapToYdb } from '../core/mapper.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import {
  YdbSchemaSyncer,
  type YdbTableDescription,
} from '../schema/schema-sync.js';
import { YdbMigration, executeSql } from './migration.interface.js';
import {
  resolveMigrationTableNames,
  type MigrationTableNames,
  MIGRATIONS_TABLE,
} from './migration-table-names.js';
import { validateTablePrefix } from '../core/table-names.js';
import { YdbMigrationError } from './migration-errors.js';
import { getStepMigrationSteps } from './migration-metadata.js';
import { classifyMigrationStepError } from './migration-step-outcome.js';
import {
  getMigrationStepRecords,
  upsertMigrationStepRecord,
  type MigrationStepRecord,
  type YdbMigrationStepDirection,
} from './migration-step-store.js';
import {
  MigrationStepExecutor,
  stepRecoveryHint,
  type StepActionExecution,
} from './migration-step-executor.js';
import type { YdbMigrationStep } from './migration-steps.js';

export {
  compareStepRecords,
  migrationStepRecordFromRow,
} from './migration-step-store.js';
export type {
  MigrationStepRecord,
  YdbMigrationStepDirection,
  YdbMigrationStepState,
} from './migration-step-store.js';
export { MIGRATIONS_TABLE, MIGRATION_STEPS_TABLE } from './migration-tables.js';

/** State of a migration's bookkeeping record (#101, #313). */
export type MigrationRecordState = 'applied' | 'started' | 'failed';

/**
 * Kind of migration recorded in the main bookkeeping row (#313):
 * `legacy` — one up()/down() with no durable step rows; `step` — declarative
 * paired steps stored in `ydb_migration_steps`. Recorded at claim time so
 * repair is deterministic even before the first step row is written.
 */
export type MigrationRecordKind = 'legacy' | 'step';

/** One bookkeeping record of an applied migration. */
export interface AppliedMigration {
  id: number;
  timestamp: number;
  name: string;
  /**
   * Stable content-based identity (SHA-256, #101).
   * Absent for old-format records (created before the `hash` column existed).
   */
  hash?: string;
  /**
   * `started` — the migration was begun but not finished: a marker of a
   * partially applied migration after a failure (DDL in YDB is
   * non-transactional). `failed` — a step migration failed and its previous
   * steps were compensated (or compensation itself failed); it requires an
   * explicit repair. For old-format records `applied` is implied.
   */
  state: MigrationRecordState;
  /**
   * Migration kind recorded at claim time (#313). Absent for pre-kind
   * records (backward compatibility; repair falls back to file/step rows).
   */
  kind?: MigrationRecordKind;
}

/** Status of one migration relative to the bookkeeping table. */
export interface YdbMigrationStatus {
  name: string;
  /**
   * True only for a "healthily applied" migration (#212): a bookkeeping
   * record exists, the state is `applied`, and the content is unchanged.
   * Migrations modified after being applied (`contentChanged`), interrupted
   * (`interrupted`) and failed (`failed`) ones are NOT counted as applied —
   * the flag carries the true reason so consumers that check only `applied`
   * do not mistake them for healthy ones.
   */
  applied: boolean;
  appliedAt?: Date;
  /** A record exists in the DB, but no matching migration was passed (file deleted). */
  orphan?: boolean;
  /** The migration was marked started (`state = 'started'`) but never finished. */
  interrupted?: boolean;
  /** The migration is in the `failed` state (#313) and requires repair. */
  failed?: boolean;
  /** Recorded migration kind when the bookkeeping row carries it (#313). */
  kind?: MigrationRecordKind;
  /**
   * The file content changed after the migration was applied (#101): the
   * bookkeeping record was matched by name, but the hashes differ. For
   * readiness checks this is NOT a successfully applied migration
   * (applied=false) — an explicit reconcile is required (restore the
   * content or call removeMigrationRecord).
   */
  contentChanged?: boolean;
}

/** Returns the migration name, or a descriptive error if it has none. */
export function migrationName(migration: YdbMigration): string {
  if (!migration.name) {
    throw new Error(
      `Migration ${migration.constructor.name} has no name. ` +
        `Set the "name" property or load migrations via loadMigrationsFromDir().`,
    );
  }
  return migration.name;
}

/**
 * Stable migration identity (#101): the content hash, or the name if no
 * hash is set. Renaming a file does not change the identity, so an applied
 * migration is not re-run under a new name.
 */
export function migrationIdentity(migration: YdbMigration): string {
  return migration.hash ?? migrationName(migration);
}

/**
 * Deterministic bookkeeping row id derived from the migration identity (#101):
 * the first 13 hex characters of the SHA-256 (52 bits — within the
 * safe-integer range, so the value survives conversion to number).
 *
 * Two concurrent processes claiming the same migration compute the same id ->
 * PRIMARY KEY conflict on the INSERT claim. The race guard is thus enforced
 * atomically at the DB level rather than by an in-process lock.
 */
export function deriveMigrationRowId(identity: string): number {
  const hex = createHash('sha256').update(identity, 'utf8').digest('hex');
  return Number.parseInt(hex.slice(0, 13), 16);
}

/** Application order: by timestamp, then by id (ids are no longer chronological). */
function byChronology(a: AppliedMigration, b: AppliedMigration): number {
  return a.timestamp - b.timestamp || a.id - b.id;
}

const CONTENT_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * The query service reports a missing table as SCHEME_ERROR (on local YDB
 * with a generic "Type annotation" issue, elsewhere as not found/does not
 * exist). Only these structural statuses/messages prove that the step table
 * is absent; all other probe errors must fail closed.
 */
function isProvenMissingStepTableError(error: unknown): boolean {
  if (!(error instanceof YDBError)) return false;
  if (error.code === StatusIds_StatusCode.NOT_FOUND) return true;
  if (error.code !== StatusIds_StatusCode.SCHEME_ERROR) return false;
  const issues = Array.isArray(error.issues) ? error.issues : [];
  const issueText = issues
    .map((issue) => {
      if (typeof issue === 'string') return issue;
      const message = (issue as { message?: unknown })?.message;
      return typeof message === 'string' ? message : '';
    })
    .join(' ');
  const text = `${error.message} ${issueText}`;
  return /does not exist|not found|type annotation/i.test(text);
}

function parseRecordState(
  row: Record<string, any>,
  tableName: string = MIGRATIONS_TABLE,
): MigrationRecordState {
  const raw = row.state;
  if (raw === undefined || raw === null || raw === '') return 'applied';
  if (raw === 'applied' || raw === 'started' || raw === 'failed') {
    return raw;
  }
  throw new YdbMigrationError(
    'MIGRATION_BOOKKEEPING_INVALID',
    `Invalid migration bookkeeping state ${JSON.stringify(String(raw))} ` +
      `for record "${String(row.name ?? row.id ?? 'unknown')}" in ${tableName}`,
  );
}

function parseRecordKind(
  row: Record<string, any>,
  tableName: string = MIGRATIONS_TABLE,
): MigrationRecordKind | undefined {
  const raw = row.kind;
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'legacy' || raw === 'step') return raw;
  throw new YdbMigrationError(
    'MIGRATION_BOOKKEEPING_INVALID',
    `Invalid migration bookkeeping kind ${JSON.stringify(String(raw))} ` +
      `for record "${String(row.name ?? row.id ?? 'unknown')}" in ${tableName}`,
  );
}

function appliedFromRow(
  row: Record<string, any>,
  tableName: string = MIGRATIONS_TABLE,
): AppliedMigration {
  const kind = parseRecordKind(row, tableName);
  return {
    id: Number(row.id),
    timestamp: Number(row.timestamp),
    name: String(row.name),
    hash: row.hash == null ? undefined : String(row.hash),
    state: parseRecordState(row, tableName),
    ...(kind !== undefined ? { kind } : {}),
  };
}

/**
 * Maps a bookkeeping table row into a record; exported for the read-only
 * snapshot (migration-bookkeeping.ts). Missing hash/state is the legacy
 * pre-#101 format: `applied` is implied and matching is by name.
 */
export const appliedRecordFromRow = appliedFromRow;

/**
 * Duplicates in the input array are an error (#101): previously the second
 * duplicate was silently skipped (or applied again).
 */
function assertNoDuplicates(migrations: YdbMigration[]): void {
  const byName = new Map<string, YdbMigration>();
  const byIdentity = new Map<string, YdbMigration>();
  for (const migration of migrations) {
    const name = migrationName(migration);
    if (byName.has(name)) {
      throw new Error(
        `Duplicate migration name in runner input: "${name}". ` +
          `Each migration must be passed exactly once.`,
      );
    }
    byName.set(name, migration);

    const identity = migrationIdentity(migration);
    const prev = byIdentity.get(identity);
    if (prev) {
      throw new Error(
        `Duplicate migration identity in runner input: ` +
          `"${migrationName(prev)}" and "${name}" have identical content (hash "${identity}").`,
      );
    }
    byIdentity.set(identity, migration);
  }
}

/**
 * Step migrations must carry the loader-assigned 64-char hex content hash:
 * their step rows are keyed by the full hash and cannot be safely keyed
 * without it. Checked before any DB access / claim.
 */
function assertStepMigrationIdentity(migration: YdbMigration): void {
  const steps = getStepMigrationSteps(migration);
  if (steps === undefined) return;
  if (!migration.hash || !CONTENT_HASH_RE.test(migration.hash)) {
    throw new YdbMigrationError(
      'MIGRATION_INVALID_STEP_IDENTITY',
      `Step migration "${migrationName(migration)}" must have a 64-character ` +
        `hex content hash (assigned by loadMigrationsFromDir) before it can be claimed`,
    );
  }
}

interface AppliedIndex {
  byHash: Map<string, AppliedMigration>;
  byName: Map<string, AppliedMigration[]>;
}

function buildAppliedIndex(applied: AppliedMigration[]): AppliedIndex {
  const byHash = new Map<string, AppliedMigration>();
  const byName = new Map<string, AppliedMigration[]>();
  for (const record of applied) {
    if (record.hash) byHash.set(record.hash, record);
    const bucket = byName.get(record.name) ?? [];
    bucket.push(record);
    byName.set(record.name, bucket);
  }
  return { byHash, byName };
}

type MatchResult =
  | { kind: 'matched'; record: AppliedMigration }
  | { kind: 'changed'; record: AppliedMigration }
  | { kind: 'pending' };

/**
 * Matches a migration against a bookkeeping record (#101):
 *  1. by the stable content hash — file renames are harmless;
 *  2. by name, when the record has no hash (legacy old-format records);
 *  3. names match but hashes differ -> content was modified after being
 *     applied — running such a migration is unsafe, an explicit reconcile
 *     is required.
 */
function matchAppliedRecord(
  index: AppliedIndex,
  migration: YdbMigration,
): MatchResult {
  if (migration.hash) {
    const byHash = index.byHash.get(migration.hash);
    if (byHash) return { kind: 'matched', record: byHash };
  }
  for (const record of index.byName.get(migrationName(migration)) ?? []) {
    if (!record.hash || !migration.hash) {
      return { kind: 'matched', record };
    }
    if (record.hash !== migration.hash) {
      return { kind: 'changed', record };
    }
    return { kind: 'matched', record };
  }
  return { kind: 'pending' };
}

/** Finds the migration class for a bookkeeping record (prefers an exact hash match). */
function findMigrationForRecord(
  migrations: YdbMigration[],
  record: AppliedMigration,
): YdbMigration | undefined {
  if (record.hash) {
    return migrations.find((m) => m.hash === record.hash);
  }
  // Legacy records without a hash are matched by name only.
  return migrations.find((m) => migrationName(m) === record.name);
}

/** Whether the record has a matching migration among the passed ones. */
function recordMatchesMigration(
  record: AppliedMigration,
  migrations: YdbMigration[],
): boolean {
  return migrations.some(
    (m) =>
      (record.hash != null && m.hash != null && record.hash === m.hash) ||
      record.name === migrationName(m),
  );
}

/**
 * Pure matching of "migration files <-> bookkeeping records" without touching
 * the DB: used both by YdbMigrationRunner.status (the serving path with
 * ensure) and by the read-only readiness check (#152, snapshot from
 * readBookkeepingSnapshot).
 */
export function computeMigrationStatuses(
  migrations: YdbMigration[],
  applied: AppliedMigration[],
): YdbMigrationStatus[] {
  assertNoDuplicates(migrations);
  const index = buildAppliedIndex(applied);

  const statuses: YdbMigrationStatus[] = migrations.map((migration) => {
    const name = migrationName(migration);
    const match = matchAppliedRecord(index, migration);
    if (match.kind === 'pending') {
      return { name, applied: false };
    }
    const state = match.record.state;
    return {
      name,
      // `applied` — only healthily applied (#212): a modified-after-application,
      // interrupted or failed migration is not considered applied.
      applied: match.kind === 'matched' && state === 'applied',
      appliedAt: new Date(match.record.timestamp),
      interrupted: state === 'started',
      ...(state === 'failed' ? { failed: true } : {}),
      ...(match.record.kind !== undefined ? { kind: match.record.kind } : {}),
      // The name matches but the content hash differs (#101): the file was
      // modified after being applied. For the readiness check this is not a
      // successfully applied migration — the state is flagged explicitly.
      contentChanged: match.kind === 'changed' || undefined,
    };
  });

  // Orphan records (#101): applied, but the migration file no longer exists.
  // A clean orphan is informational (applied=true); an orphan in the
  // `started` or `failed` state is blocking and applied=false (#212/#313).
  for (const record of applied) {
    if (recordMatchesMigration(record, migrations)) continue;
    statuses.push({
      name: record.name,
      applied: record.state === 'applied',
      appliedAt: new Date(record.timestamp),
      orphan: true,
      interrupted: record.state === 'started',
      ...(record.state === 'failed' ? { failed: true } : {}),
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
    });
  }

  return statuses;
}

const RECOVERY_HINT =
  `Do not re-run it blindly: finish or roll back the database changes manually, ` +
  `then resolve the bookkeeping row explicitly via ` +
  `markMigrationApplied(...) or removeMigrationRecord(...).`;

/**
 * Migration executor: maintains the `ydb_migrations` bookkeeping table,
 * applies new migrations in order, and reverts the latest one.
 *
 * DDL in YDB is non-transactional, so legacy migrations run sequentially
 * without a wrapping transaction (#101):
 *  - a `state='started'` marker is written to the bookkeeping table before
 *    `up()`/`down()`;
 *  - a failure mid-migration leaves that marker — a subsequent `run()` will
 *    not blindly re-start the migration until the state is explicitly resolved
 *    via `markMigrationApplied()` / `removeMigrationRecord()`;
 *  - claiming an application is an INSERT with a deterministic id (derived
 *    from the content hash): concurrent processes collide on PRIMARY KEY,
 *    so double application is impossible.
 *
 * Declarative step migrations (#313) additionally keep per-step durable rows
 * in `ydb_migration_steps` (lazily created only when step rows must be
 * mutated): every DML step runs in one logical serializable transaction
 * together with its `applied` step row; a proven not-applied `up(k)` failure
 * compensates previously applied steps k-1..1 in reverse order and leaves the
 * main record in the new `failed` state.
 */
export class YdbMigrationRunner {
  /** Ensure cache: one round-trip per instance instead of per read (#101). */
  private ensurePromise?: Promise<void>;
  /** Effective bookkeeping table names fixed by this runner's prefix. */
  private readonly tableNames: MigrationTableNames;
  private readonly prefix?: string;
  /** Lazy ensure cache for the step bookkeeping table (#313). */
  private stepsEnsurePromise?: Promise<void>;
  private readonly stepExecutor: MigrationStepExecutor;

  constructor(
    private readonly executor: YdbExecutor,
    /**
     * The driver is required for a guaranteed upgrade of the legacy
     * bookkeeping table (#176): DescribeTable through the Table service
     * distinguishes "column missing" from a transient error, which a
     * SELECT probe could not.
     */
    private readonly driver?: Driver,
    /**
     * Test seam over the DescribeTable path.
     * Returns null when the table does not exist (or the schema is unreadable).
     */
    private readonly describeTable?: (
      tableName: string,
    ) => Promise<YdbTableDescription | null>,
    options?: { prefix?: string },
  ) {
    this.prefix = validateTablePrefix(options?.prefix);
    this.tableNames = resolveMigrationTableNames(this.prefix);
    this.stepExecutor = new MigrationStepExecutor(this.executor, {
      ensureStepsTable: () => this.ensureMigrationStepsTable(),
      markMainFailed: (rowId) => this.markMainFailed(rowId),
      stepsTable: this.tableNames.stepsTable,
    });
  }

  /** Creates the migration bookkeeping table if it is missing (once per instance). */
  async ensureMigrationsTable(): Promise<void> {
    this.ensurePromise ??= this.doEnsureMigrationsTable().catch((error) => {
      this.ensurePromise = undefined;
      throw error;
    });
    return this.ensurePromise;
  }

  private async doEnsureMigrationsTable(): Promise<void> {
    await executeSql(
      this.executor,
      `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(this.tableNames.migrationsTable)} (` +
        '`id` Int64, `timestamp` Int64, `name` Utf8, `hash` Utf8, `state` Utf8, ' +
        '`kind` Utf8, PRIMARY KEY (`id`)' +
        ')',
    );

    // Upgrade of an old-format table (created before #101/#313): the
    // `hash`/`state`/`kind` columns may be absent. Columns are added ONLY
    // based on real DescribeTable metadata (#176): a SELECT probe could not
    // tell a missing column from a transient/authorization error, and an
    // unconditional ALTER tuple could not survive a partial upgrade (a
    // failure between the ALTERs left the table so that a re-run crashed on
    // a duplicate column and never reached the remaining ones).
    let description: YdbTableDescription | null = null;
    if (this.driver || this.describeTable) {
      description = await this.describeMigrationsTable();
    }
    if (description) {
      const missing = (['hash', 'state', 'kind'] as const).filter(
        (column) => !description.columns.has(column),
      );
      for (const column of missing) {
        await this.addColumnIfMissing(column);
      }
      return;
    }

    // Legacy path for runners created without a driver (programmatic use):
    // DescribeTable is unavailable, so a SELECT probe cannot tell a missing
    // column from a transient/authorization error. Running ALTER after an
    // arbitrary probe failure is unsafe (#186): without a reliably confirmed
    // absence of the column, the error is rethrown without any DDL.
    // The CLI and NestJS paths always pass a driver — there the upgrade runs
    // on real DescribeTable metadata.
    try {
      await executeSql(
        this.executor,
        `SELECT \`hash\`, \`state\`, \`kind\` FROM ${quoteIdentifier(this.tableNames.migrationsTable)} LIMIT 1`,
      );
    } catch (error) {
      throw new Error(
        `Legacy bookkeeping upgrade of ${quoteIdentifier(this.tableNames.migrationsTable)} ` +
          `cannot run without a driver: SELECT probe failed ` +
          `(${(error as Error)?.message ?? error}), so the absence of the ` +
          `hash/state/kind columns is not reliably confirmed. No ALTER was ` +
          `attempted. Rerun through a driver-backed runner (CLI or NestJS) ` +
          `which decides DDL from DescribeTable metadata.`,
        { cause: error },
      );
    }
  }

  /**
   * Creates `ydb_migration_steps` lazily immediately before the first
   * operation that needs to mutate step rows (#313). Legacy-only run/revert/
   * repair and read-only commands never call this.
   */
  async ensureMigrationStepsTable(): Promise<void> {
    this.stepsEnsurePromise ??= this.doEnsureMigrationStepsTable().catch(
      (error) => {
        this.stepsEnsurePromise = undefined;
        throw error;
      },
    );
    return this.stepsEnsurePromise;
  }

  private async doEnsureMigrationStepsTable(): Promise<void> {
    await executeSql(
      this.executor,
      `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(this.tableNames.stepsTable)} (` +
        '`migration_id` Utf8, `step_index` Int32, `direction` Utf8, ' +
        '`state` Utf8, `updated_at` Timestamp, ' +
        'PRIMARY KEY (`migration_id`, `step_index`)' +
        ')',
    );
  }

  /**
   * Adds a missing column with an idempotent outcome under a race (#186):
   * if the ALTER failed but the column actually exists already (added by a
   * concurrent process or a previous attempt), the result is read from the
   * real DescribeTable metadata rather than from the error text. Any other
   * error (missing privileges, transient) is rethrown unchanged — the table
   * stays in its original state and a re-run restores the upgrade.
   */
  private async addColumnIfMissing(column: string): Promise<void> {
    try {
      await executeSql(
        this.executor,
        `ALTER TABLE ${quoteIdentifier(this.tableNames.migrationsTable)} ` +
          `ADD COLUMN \`${column}\` Utf8`,
      );
    } catch (error) {
      const now = await this.describeMigrationsTable().catch(() => null);
      if (now && now.columns.has(column)) {
        return; // a concurrent process already brought the table to the target state
      }
      throw error;
    }
  }

  /**
   * Metadata of the bookkeeping table via the existing DescribeTable path.
   * DescribeTable errors (missing privileges, transient) propagate without
   * any ALTER — only a clearly missing column leads to ALTER (#176).
   */
  private async describeMigrationsTable(): Promise<YdbTableDescription | null> {
    return this.describeTableByName(this.tableNames.migrationsTable);
  }

  private async describeTableByName(
    tableName: string,
  ): Promise<YdbTableDescription | null> {
    if (this.describeTable) {
      return this.describeTable(tableName);
    }
    if (this.driver) {
      return new YdbSchemaSyncer(
        this.driver,
        this.executor,
        this.prefix !== undefined ? { prefix: this.prefix } : undefined,
      ).describeTable(tableName);
    }
    return null;
  }

  /** Applied migrations in application order. */
  async getAppliedMigrations(): Promise<AppliedMigration[]> {
    await this.ensureMigrationsTable();
    const sets = (await this.executor([
      `SELECT \`id\`, \`timestamp\`, \`name\`, \`hash\`, \`state\`, \`kind\` FROM ${quoteIdentifier(this.tableNames.migrationsTable)}`,
    ] as unknown as TemplateStringsArray)) as Record<string, any>[][];

    return (sets[0] ?? [])
      .map((row) => appliedFromRow(row, this.tableNames.migrationsTable))
      .sort(byChronology);
  }

  /**
   * Reads durable step rows of one migration (full content hash), sorted
   * numerically by `step_index`; deterministic by full `migration_id`.
   */
  async getStepRecords(migrationId: string): Promise<MigrationStepRecord[]> {
    return getMigrationStepRecords(
      this.executor,
      migrationId,
      this.tableNames.stepsTable,
    );
  }

  /** Marks the main bookkeeping row failed; bookkeeping errors stop execution. */
  private async markMainFailed(rowId: number): Promise<void> {
    try {
      await this.updateState(rowId, 'failed');
    } catch (error) {
      throw new Error(
        `Failed to persist "failed" state of the migration bookkeeping record ` +
          `(id ${rowId}) after a step failure — the record remains in its ` +
          `previous state and requires manual repair. Bookkeeping error: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  /** Step recovery hint for this runner's effective bookkeeping tables. */
  private recoveryHint(): string {
    return stepRecoveryHint(this.tableNames.stepsTable);
  }

  /**
   * Applies all unapplied migrations in order.
   * Returns the names of the executed migrations.
   */
  async run(migrations: YdbMigration[]): Promise<string[]> {
    assertNoDuplicates(migrations);
    for (const migration of migrations) {
      assertStepMigrationIdentity(migration);
    }
    const applied = await this.getAppliedMigrations();

    const interrupted = applied.filter((r) => r.state === 'started');
    const failed = applied.filter((r) => r.state === 'failed');
    if (interrupted.length || failed.length) {
      const parts: string[] = [];
      if (interrupted.length) {
        parts.push(
          `${interrupted.map((r) => `"${r.name}"`).join(', ')} left in "started" state`,
        );
      }
      if (failed.length) {
        parts.push(
          `${failed.map((r) => `"${r.name}"`).join(', ')} left in "failed" state`,
        );
      }
      throw new Error(
        `Previous migration run did not finish: ` +
          `${parts.join('; ')}. ` +
          `The database may be partially migrated. ${RECOVERY_HINT}`,
      );
    }

    const index = buildAppliedIndex(applied);
    const executed: string[] = [];

    for (const migration of migrations) {
      const name = migrationName(migration);
      const match = matchAppliedRecord(index, migration);

      if (match.kind === 'changed') {
        throw new Error(
          `Migration "${name}" was modified after it was applied ` +
            `(content hash changed from "${match.record.hash}" to "${migration.hash}"). ` +
            `Restore the original content, or reconcile explicitly via ` +
            `removeMigrationRecord(...) after fixing the database schema manually.`,
        );
      }
      if (match.kind === 'matched') {
        if (match.record.state === 'applied') continue;
        throw new Error(
          `Cannot apply "${name}": its bookkeeping record is in ` +
            `"${match.record.state}" state. ${RECOVERY_HINT}`,
        );
      }

      const rowId = deriveMigrationRowId(migrationIdentity(migration));
      const steps = getStepMigrationSteps(migration);
      const kind: MigrationRecordKind = steps !== undefined ? 'step' : 'legacy';
      if (steps !== undefined) {
        // Lazy table creation only for a migration that will actually mutate
        // step rows, immediately before the claim/first step.
        await this.ensureMigrationStepsTable();
      }
      await this.claim(rowId, migration, kind);
      if (steps !== undefined) {
        await this.stepExecutor.applySteps(
          name,
          rowId,
          steps,
          migration.hash as string,
        );
      } else {
        try {
          await migration.up(this.executor);
        } catch (error) {
          // The `started` marker remains: the next run is forbidden from
          // executing up() again blindly (#101).
          throw new Error(
            `Migration "${name}" failed mid-way and was left in "started" state — ` +
              `the database may be partially migrated. ${RECOVERY_HINT}`,
            { cause: error },
          );
        }
      }
      // Existing behavior: a failure of this final UPDATE is not a step
      // failure and MUST NOT trigger compensation (step rows stay up/applied).
      await this.finishRecord(rowId);
      executed.push(name);
    }
    return executed;
  }

  /**
   * Reverts the most recently applied migration.
   * Returns its name, or null when there is nothing to revert.
   * Refuses to run if the latest record is in the `started` state or any
   * record is in the `failed` state — resolve it explicitly first via
   * markMigrationApplied()/removeMigrationRecord() (migration:repair).
   */
  async revert(migrations: YdbMigration[]): Promise<string | null> {
    assertNoDuplicates(migrations);
    for (const migration of migrations) {
      assertStepMigrationIdentity(migration);
    }
    const applied = await this.getAppliedMigrations();
    if (!applied.length) return null;

    const failed = applied.filter((r) => r.state === 'failed');
    if (failed.length) {
      throw new Error(
        `Cannot revert: migration bookkeeping has record(s) in "failed" state: ` +
          `${failed.map((r) => `"${r.name}"`).join(', ')}. ` +
          `Resolve the failure explicitly via migration:repair before reverting. ` +
          `${RECOVERY_HINT}`,
      );
    }

    const last = applied[applied.length - 1];
    if (last.state === 'started') {
      // Interrupted up()/failed down(): the schema is in an unknown state,
      // a blind re-run of down() is forbidden (#101).
      throw new Error(
        `Cannot revert "${last.name}": its bookkeeping record is in "started" state — ` +
          `a previous run was interrupted mid-way, so the database state is unknown. ` +
          `${RECOVERY_HINT}`,
      );
    }
    const migration = findMigrationForRecord(migrations, last);
    if (!migration) {
      throw new Error(
        `Migration file for "${last.name}" not found — cannot revert. ` +
          `If the rollback was performed manually, remove the stale record via ` +
          `removeMigrationRecord("${last.name}").`,
      );
    }

    const steps = getStepMigrationSteps(migration);
    if (steps !== undefined) {
      return this.revertStepMigration(migration, last, steps);
    }

    // Intent marker before down(): a failure between down() and the record
    // DELETE leaves the record in "started" — the state then has to be
    // resolved explicitly (#101).
    await this.startRecord(last.id);
    try {
      await migration.down(this.executor);
    } catch (error) {
      throw new Error(
        `Revert of "${last.name}" failed mid-way and was left in "started" state — ` +
          `the database may be partially rolled back. ${RECOVERY_HINT}`,
        { cause: error },
      );
    }
    await this.deleteRecord(last.id);

    return last.name;
  }

  /**
   * Explicit revert of a step migration (#313): down steps in descending
   * index order, terminal `down/applied` rows retained, only the main record
   * deleted after all steps succeed. A failed down step is not compensated
   * forward: the main record stays `started` and repair is required.
   */
  private async revertStepMigration(
    migration: YdbMigration,
    record: AppliedMigration,
    steps: readonly YdbMigrationStep[],
  ): Promise<string> {
    const name = migrationName(migration);
    if (record.kind === 'legacy') {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP_IDENTITY',
        `Cannot revert step migration "${name}": its bookkeeping record is ` +
          `marked as "legacy" kind`,
      );
    }
    if (!migration.hash || !CONTENT_HASH_RE.test(migration.hash)) {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP_IDENTITY',
        `Step migration "${name}" must have a 64-character hex content hash`,
      );
    }
    if (!record.hash || record.hash !== migration.hash) {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP_IDENTITY',
        `Cannot revert step migration "${name}": the bookkeeping record hash ` +
          `(${record.hash ?? 'absent'}) does not match the migration file hash ` +
          `(${migration.hash})`,
      );
    }
    await this.ensureMigrationStepsTable();
    await this.startRecord(record.id);

    for (let stepIndex = steps.length; stepIndex >= 1; stepIndex--) {
      const currentStep = steps[stepIndex - 1];
      let result: StepActionExecution;
      try {
        result = await this.stepExecutor.runStepAction(
          migration.hash,
          stepIndex,
          currentStep.down,
          'down',
        );
      } catch (error) {
        if (error instanceof YdbMigrationError) throw error;
        throw new Error(
          `Revert of "${name}" stopped at step ${stepIndex} ("${currentStep.name}"): ` +
            `step bookkeeping could not be written. The main record remains in ` +
            `"started" state; no further rollback or forward compensation was ` +
            `attempted. ${this.recoveryHint()}`,
          { cause: error },
        );
      }
      if (result.outcome === 'applied') continue;

      const reason =
        result.outcome === 'indeterminate'
          ? 'outcome is indeterminate (down/started left)'
          : 'failed (down/failed recorded)';
      throw new Error(
        `Revert of "${name}" failed at step ${stepIndex} ("${currentStep.name}"): ` +
          `${reason} — no forward compensation was attempted; the main record ` +
          `remains in "started" state and requires explicit repair. ` +
          `${this.recoveryHint()}`,
        { cause: result.error },
      );
    }

    // Only the main record is deleted; terminal down/applied step rows are
    // retained for diagnostics and overwritten on the next application.
    await this.deleteRecord(record.id);
    return name;
  }

  /**
   * Status across all passed migrations (plus orphan/interrupted/failed records).
   *
   * NOTE: this is a "serving" path — it creates the bookkeeping table if it
   * is missing (ensureMigrationsTable). Read-only consumers (readiness check
   * #152) should use computeMigrationStatuses over a snapshot from
   * readBookkeepingSnapshot — without DDL.
   */
  async status(migrations: YdbMigration[]): Promise<YdbMigrationStatus[]> {
    const applied = await this.getAppliedMigrations();
    return computeMigrationStatuses(migrations, applied);
  }

  /**
   * Read-only check (used by repair/migration:repair): whether durable step
   * rows exist for this full content hash. Never creates tables or writes.
   */
  async hasMigrationStepRecords(migrationHash: string): Promise<boolean> {
    return this.hasStepRowsFor(migrationHash);
  }

  /**
   * Checks whether durable step rows exist for a full hash; uses read-only
   * DescribeTable when a driver/seam is available (no table creation).
   *
   * Without a metadata source the steps table cannot be described, so a
   * read-only SELECT probe is used instead: only a proven missing-table
   * error means "no step rows"; any other probe failure is rethrown
   * (fail-closed) so repair never writes without knowing whether step rows
   * must be updated.
   */
  private async hasStepRowsFor(migrationHash: string): Promise<boolean> {
    if (this.driver || this.describeTable) {
      const description = await this.describeTableByName(
        this.tableNames.stepsTable,
      );
      if (!description) return false;
      const records = await this.getStepRecords(migrationHash);
      return records.length > 0;
    }
    try {
      const records = await this.getStepRecords(migrationHash);
      return records.length > 0;
    } catch (error) {
      if (isProvenMissingStepTableError(error)) return false;
      throw new Error(
        `Cannot inspect ${this.tableNames.stepsTable} for migration ` +
          `"${migrationHash}": the read-only probe failed ` +
          `(${(error as Error)?.message ?? error}), so the presence of step ` +
          `rows is not reliably confirmed. No bookkeeping was modified. Pass ` +
          `the loaded migration object explicitly or use a driver-backed ` +
          `runner (CLI or NestJS) that checks the table via DescribeTable.`,
        { cause: error },
      );
    }
  }

  private async stepFileRequiredError(
    record: AppliedMigration,
  ): Promise<Error> {
    let rowsNote: string;
    if (record.kind === 'step') {
      // Best-effort read-only note for the message; the refusal itself is
      // fail-closed regardless of whether rows exist or inspection fails.
      try {
        const hasRows = record.hash
          ? await this.hasStepRowsFor(record.hash)
          : false;
        rowsNote = hasRows
          ? `step rows present in ${this.tableNames.stepsTable}`
          : 'no step rows yet';
      } catch {
        rowsNote = `step rows could not be inspected in ${this.tableNames.stepsTable}`;
      }
    } else {
      rowsNote = `durable step rows in ${this.tableNames.stepsTable}`;
    }
    return new YdbMigrationError(
      'MIGRATION_INVALID_STEP',
      `Migration "${record.name}" is a step migration (` +
        `bookkeeping kind=${record.kind ?? 'unknown'}; ${rowsNote}); repair ` +
        `requires the migration file with declared steps (pass the loaded ` +
        `migration object / keep the file present and valid). Nothing was ` +
        `written.`,
    );
  }

  /**
   * Validates a step migration being repaired against its bookkeeping record:
   * declared steps must be valid and the content hash must match the record
   * (step rows are keyed by the full hash).
   */
  private validateRepairStepMigration(
    migration: YdbMigration,
    record: AppliedMigration,
    steps: readonly YdbMigrationStep[],
  ): { steps: readonly YdbMigrationStep[]; hash: string } {
    if (record.kind === 'legacy') {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP_IDENTITY',
        `Cannot repair step migration "${migrationName(migration)}": its ` +
          `bookkeeping record is marked as "legacy" kind. Nothing was written.`,
      );
    }
    if (!migration.hash || !CONTENT_HASH_RE.test(migration.hash)) {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP_IDENTITY',
        `Cannot repair step migration "${migrationName(migration)}": it must ` +
          `have a 64-character hex content hash (load it via loadMigrationsFromDir)`,
      );
    }
    if (!record.hash || record.hash !== migration.hash) {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP_IDENTITY',
        `Cannot repair step migration "${migrationName(migration)}": the ` +
          `bookkeeping record hash (${record.hash ?? 'absent'}) does not match ` +
          `the migration file hash (${migration.hash}). Nothing was written.`,
      );
    }
    return { steps, hash: migration.hash };
  }

  /**
   * Persists a step migration repair atomically: all declared step row
   * upserts and the main-row transition (state applied + kind step, or main
   * row delete) commit in ONE serializableReadWrite transaction. A throw,
   * crash or failed commit leaves either the old bookkeeping state or the
   * fully repaired one — never a partial subset. A proven not-applied
   * failure leaves the old state and is safe to retry; an indeterminate
   * commit outcome (e.g. raw transport failure at commit) may already have
   * committed, so the bookkeeping must be inspected before retrying.
   */
  private async repairStepMigration(
    record: AppliedMigration,
    migration: YdbMigration,
    steps: readonly YdbMigrationStep[],
    asApplied: boolean,
  ): Promise<void> {
    const { steps: declared, hash } = this.validateRepairStepMigration(
      migration,
      record,
      steps,
    );
    const direction: YdbMigrationStepDirection = asApplied ? 'up' : 'down';
    await this.ensureMigrationStepsTable();
    try {
      await this.executor
        .transaction({ isolation: 'serializableReadWrite', idempotent: false })
        .execute(async (trx) => {
          for (let stepIndex = 1; stepIndex <= declared.length; stepIndex++) {
            await upsertMigrationStepRecord(
              trx,
              hash,
              stepIndex,
              direction,
              'applied',
              this.tableNames.stepsTable,
            );
          }
          if (asApplied) {
            await this.updateStateOn(trx, record.id, 'applied', 'step');
          } else {
            await this.deleteRecordOn(trx, record.id);
          }
        });
    } catch (error) {
      const outcome = classifyMigrationStepError(error);
      if (outcome === 'applied') {
        // The repair transaction committed; only a completion hook failed.
        return;
      }
      if (outcome === 'not-applied') {
        throw new Error(
          `Repair of migration "${record.name}" failed: the bookkeeping ` +
            `transaction did not commit, so no partial step/main-row repair ` +
            `is visible and nothing was changed. Resolve the cause and retry ` +
            `migration:repair.`,
          { cause: error },
        );
      }
      throw new Error(
        `Repair of migration "${record.name}" failed: the outcome of the ` +
          `bookkeeping transaction is unknown (indeterminate) — it may have ` +
          `committed or rolled back, though never partially. Inspect the ` +
          `bookkeeping record and step rows before retrying migration:repair.`,
        { cause: error },
      );
    }
  }

  /**
   * Recovery mechanism (#101): explicitly marks a migration as applied.
   * Use it when the database schema has been brought to the target state
   * manually after an interrupted run.
   * Accepts a migration object or a string (hash or name).
   *
   * For a step migration (#313), callbacks are never executed: the main
   * record becomes `applied` and every declared step is upserted as
   * `up/applied` atomically. A step record (kind `step`) requires the
   * loaded migration file with declared steps even when no step rows exist
   * yet (crash between claim and first step row). For pre-kind rows, the
   * legacy fallback probes durable step rows.
   */
  async markMigrationApplied(target: YdbMigration | string): Promise<void> {
    const record = await this.resolveRecord(target);
    const migration = typeof target === 'string' ? undefined : target;
    const steps = migration ? getStepMigrationSteps(migration) : undefined;
    if (steps !== undefined && migration) {
      await this.repairStepMigration(record, migration, steps, true);
      return;
    }
    if (record.kind === 'step') {
      throw await this.stepFileRequiredError(record);
    }
    if (record.kind === undefined) {
      if (record.hash && (await this.hasStepRowsFor(record.hash))) {
        throw await this.stepFileRequiredError(record);
      }
    }
    await this.finishRecord(record.id);
  }

  /**
   * Recovery mechanism (#101): deletes a bookkeeping record — the migration
   * is considered fully rolled back manually. Caution: deleting the record
   * of an applied migration will cause up() to run again.
   * Accepts a migration object or a string (hash or name).
   *
   * For a step migration (#313), callbacks are never executed: only the main
   * record is deleted and every declared step is upserted as `down/applied`
   * atomically. Step rows are never deleted.
   */
  async removeMigrationRecord(target: YdbMigration | string): Promise<void> {
    const record = await this.resolveRecord(target);
    const migration = typeof target === 'string' ? undefined : target;
    const steps = migration ? getStepMigrationSteps(migration) : undefined;
    if (steps !== undefined && migration) {
      await this.repairStepMigration(record, migration, steps, false);
      return;
    }
    if (record.kind === 'step') {
      throw await this.stepFileRequiredError(record);
    }
    if (record.kind === undefined) {
      if (record.hash && (await this.hasStepRowsFor(record.hash))) {
        throw await this.stepFileRequiredError(record);
      }
    }
    await this.deleteRecord(record.id);
  }

  /** Claims the migration for application: INSERT with state='started'. */
  private async claim(
    id: number,
    migration: YdbMigration,
    kind: MigrationRecordKind,
  ): Promise<void> {
    const name = migrationName(migration);
    try {
      await this.insertRecord(id, name, migration.hash, kind, 'started');
    } catch (error) {
      throw new Error(
        `Failed to start migration "${name}": its bookkeeping row already exists ` +
          `(id ${id} is derived from the migration identity), so another migration ` +
          `process is likely running concurrently. Original error: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  private async insertRecord(
    id: number,
    name: string,
    hash: string | undefined,
    kind: MigrationRecordKind,
    state: MigrationRecordState,
  ): Promise<void> {
    const query = this.executor([
      `INSERT INTO ${quoteIdentifier(this.tableNames.migrationsTable)} ` +
        '(`id`, `timestamp`, `name`, `hash`, `state`, `kind`) ' +
        'VALUES ($id, $timestamp, $name, $hash, $state, $kind)',
    ] as unknown as TemplateStringsArray);
    query.parameter('id', mapToYdb('Int64', id, 'id'));
    query.parameter('timestamp', mapToYdb('Int64', Date.now(), 'timestamp'));
    query.parameter('name', mapToYdb('Utf8', name, 'name'));
    query.parameter('hash', mapToYdb('Utf8', hash ?? null, 'hash'));
    query.parameter('state', mapToYdb('Utf8', state, 'state'));
    query.parameter('kind', mapToYdb('Utf8', kind, 'kind'));
    await query;
  }

  private async startRecord(id: number): Promise<void> {
    await this.updateState(id, 'started');
  }

  private async finishRecord(id: number): Promise<void> {
    await this.updateState(id, 'applied');
  }

  private async updateState(
    id: number,
    state: MigrationRecordState,
  ): Promise<void> {
    await this.updateStateOn(this.executor, id, state);
  }

  private async updateStateOn(
    executor: YdbExecutor,
    id: number,
    state: MigrationRecordState,
    kind?: MigrationRecordKind,
  ): Promise<void> {
    const assignments = ['`state` = $state', '`timestamp` = $timestamp'];
    if (kind !== undefined) assignments.push('`kind` = $kind');
    const query = executor([
      `UPDATE ${quoteIdentifier(this.tableNames.migrationsTable)} SET ${assignments.join(', ')} WHERE \`id\` = $id`,
    ] as unknown as TemplateStringsArray);
    query.parameter('state', mapToYdb('Utf8', state, 'state'));
    query.parameter('timestamp', mapToYdb('Int64', Date.now(), 'timestamp'));
    if (kind !== undefined) {
      query.parameter('kind', mapToYdb('Utf8', kind, 'kind'));
    }
    query.parameter('id', mapToYdb('Int64', id, 'id'));
    await query;
  }

  private async deleteRecord(id: number): Promise<void> {
    await this.deleteRecordOn(this.executor, id);
  }

  private async deleteRecordOn(
    executor: YdbExecutor,
    id: number,
  ): Promise<void> {
    const query = executor([
      `DELETE FROM ${quoteIdentifier(this.tableNames.migrationsTable)} WHERE \`id\` = $id`,
    ] as unknown as TemplateStringsArray);
    query.parameter('id', mapToYdb('Int64', id, 'id'));
    await query;
  }

  /** Finds a bookkeeping record by a migration object or a string (hash or name). */
  private async resolveRecord(
    target: YdbMigration | string,
  ): Promise<AppliedMigration> {
    const hash = typeof target === 'string' ? target : target.hash;
    const name = typeof target === 'string' ? target : target.name;
    if (!hash && !name) {
      throw new Error(
        `Cannot resolve migration record: target has neither "hash" nor "name".`,
      );
    }

    const applied = await this.getAppliedMigrations();
    const found =
      (hash ? applied.find((r) => r.hash === hash) : undefined) ??
      (name ? applied.find((r) => r.name === name) : undefined);
    if (!found) {
      throw new Error(
        `No migration record found in ${this.tableNames.migrationsTable} for ` +
          `${typeof target === 'string' ? `"${target}"` : `"${name}"`}.`,
      );
    }
    return found;
  }
}
