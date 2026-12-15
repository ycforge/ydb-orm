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
import { YdbMigrationError } from './migration-errors.js';
import {
  createGuardedTransactionExecutor,
  executeDdlAction,
  validateMigrationSteps,
  type YdbMigrationStep,
  type YdbMigrationStepAction,
} from './migration-steps.js';
import { classifyMigrationStepError } from './migration-step-outcome.js';

/** Bookkeeping table recording applied migrations. */
export const MIGRATIONS_TABLE = 'ydb_migrations';

/** Bookkeeping table recording per-step direction and outcome (#313). */
export const MIGRATION_STEPS_TABLE = 'ydb_migration_steps';

/** State of a migration's bookkeeping record (#101, #313). */
export type MigrationRecordState = 'applied' | 'started' | 'failed';

/** Direction of a step bookkeeping row (#313). */
export type YdbMigrationStepDirection = 'up' | 'down';

/** State of a step bookkeeping row (#313). */
export type YdbMigrationStepState = 'started' | 'applied' | 'failed';

/** Current durable state of one step of a migration (#313). */
export interface MigrationStepRecord {
  /** Full SHA-256 content hash of the parent migration. */
  migrationId: string;
  /** One-based ordinal of the step in the declared steps array. */
  stepIndex: number;
  direction: YdbMigrationStepDirection;
  state: YdbMigrationStepState;
  updatedAt: Date;
}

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

function parseRecordState(row: Record<string, any>): MigrationRecordState {
  const raw = row.state;
  if (raw === undefined || raw === null || raw === '') return 'applied';
  if (raw === 'applied' || raw === 'started' || raw === 'failed') {
    return raw;
  }
  throw new YdbMigrationError(
    'MIGRATION_BOOKKEEPING_INVALID',
    `Invalid migration bookkeeping state ${JSON.stringify(String(raw))} ` +
      `for record "${String(row.name ?? row.id ?? 'unknown')}" in ${MIGRATIONS_TABLE}`,
  );
}

function appliedFromRow(row: Record<string, any>): AppliedMigration {
  return {
    id: Number(row.id),
    timestamp: Number(row.timestamp),
    name: String(row.name),
    hash: row.hash == null ? undefined : String(row.hash),
    state: parseRecordState(row),
  };
}

/**
 * Maps a bookkeeping table row into a record; exported for the read-only
 * snapshot (migration-bookkeeping.ts). Missing hash/state is the legacy
 * pre-#101 format: `applied` is implied and matching is by name.
 */
export const appliedRecordFromRow = appliedFromRow;

function stepDateFromRow(
  value: unknown,
  migrationId: string,
  index: number,
): Date {
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'string') {
    date = new Date(value);
  } else if (typeof value === 'number' || typeof value === 'bigint') {
    date = new Date(Number(value));
  } else {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid updated_at for step ${index} of migration "${migrationId}" in ${MIGRATION_STEPS_TABLE}`,
    );
  }
  if (Number.isNaN(date.getTime())) {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid updated_at for step ${index} of migration "${migrationId}" in ${MIGRATION_STEPS_TABLE}`,
    );
  }
  return date;
}

/** Maps a `ydb_migration_steps` row into a typed record; fail-closed. */
export function migrationStepRecordFromRow(
  row: Record<string, any>,
): MigrationStepRecord {
  const migrationId = String(row.migration_id);
  const stepIndex = Number(row.step_index);
  if (!Number.isInteger(stepIndex) || stepIndex < 1) {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid step_index ${JSON.stringify(row.step_index)} for migration "${migrationId}" in ${MIGRATION_STEPS_TABLE}`,
    );
  }
  const direction = row.direction;
  if (direction !== 'up' && direction !== 'down') {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid direction ${JSON.stringify(direction)} for step ${stepIndex} of migration "${migrationId}" in ${MIGRATION_STEPS_TABLE}`,
    );
  }
  const state = row.state;
  if (state !== 'started' && state !== 'applied' && state !== 'failed') {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid state ${JSON.stringify(state)} for step ${stepIndex} of migration "${migrationId}" in ${MIGRATION_STEPS_TABLE}`,
    );
  }
  return {
    migrationId,
    stepIndex,
    direction,
    state,
    updatedAt: stepDateFromRow(row.updated_at, migrationId, stepIndex),
  };
}

/** Deterministic step record order: full migration id, then numeric index. */
export function compareStepRecords(
  a: MigrationStepRecord,
  b: MigrationStepRecord,
): number {
  if (a.migrationId < b.migrationId) return -1;
  if (a.migrationId > b.migrationId) return 1;
  return a.stepIndex - b.stepIndex;
}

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
  if (migration.steps === undefined) return;
  validateMigrationSteps(migration.steps);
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
    });
  }

  return statuses;
}

const RECOVERY_HINT =
  `Do not re-run it blindly: finish or roll back the database changes manually, ` +
  `then resolve the bookkeeping row explicitly via ` +
  `markMigrationApplied(...) or removeMigrationRecord(...).`;

const STEP_RECOVERY_HINT =
  `Do not re-run it blindly: inspect the step bookkeeping rows in ` +
  `${MIGRATION_STEPS_TABLE}, finish or roll back the database changes manually, ` +
  `then resolve the bookkeeping row explicitly via ` +
  `migration:repair <name> --as-applied|--as-reverted (markMigrationApplied / ` +
  `removeMigrationRecord).`;

interface StepActionExecution {
  outcome: 'applied' | 'failed' | 'indeterminate';
  error?: unknown;
}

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
  /** Lazy ensure cache for the step bookkeeping table (#313). */
  private stepsEnsurePromise?: Promise<void>;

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
  ) {}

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
      `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(MIGRATIONS_TABLE)} (` +
        '`id` Int64, `timestamp` Int64, `name` Utf8, `hash` Utf8, `state` Utf8, ' +
        'PRIMARY KEY (`id`)' +
        ')',
    );

    // Upgrade of an old-format table (created before #101): the `hash`/`state`
    // columns may be absent. Columns are added ONLY based on real DescribeTable
    // metadata (#176): a SELECT probe could not tell a missing column from a
    // transient/authorization error, and an unconditional ALTER pair could not
    // survive a partial upgrade (a failure between the ALTERs left the table so
    // that a re-run crashed on the duplicate column and never reached the
    // second one).
    let description: YdbTableDescription | null = null;
    if (this.driver || this.describeTable) {
      description = await this.describeMigrationsTable();
    }
    if (description) {
      const missing = (['hash', 'state'] as const).filter(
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
        `SELECT \`hash\`, \`state\` FROM ${quoteIdentifier(MIGRATIONS_TABLE)} LIMIT 1`,
      );
    } catch (error) {
      throw new Error(
        `Legacy bookkeeping upgrade of ${quoteIdentifier(MIGRATIONS_TABLE)} ` +
          `cannot run without a driver: SELECT probe failed ` +
          `(${(error as Error)?.message ?? error}), so the absence of the ` +
          `hash/state columns is not reliably confirmed. No ALTER was ` +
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
      `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(MIGRATION_STEPS_TABLE)} (` +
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
        `ALTER TABLE ${quoteIdentifier(MIGRATIONS_TABLE)} ` +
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
    return this.describeTableByName(MIGRATIONS_TABLE);
  }

  private async describeTableByName(
    tableName: string,
  ): Promise<YdbTableDescription | null> {
    if (this.describeTable) {
      return this.describeTable(tableName);
    }
    if (this.driver) {
      return new YdbSchemaSyncer(this.driver, this.executor).describeTable(
        tableName,
      );
    }
    return null;
  }

  /** Applied migrations in application order. */
  async getAppliedMigrations(): Promise<AppliedMigration[]> {
    await this.ensureMigrationsTable();
    const sets = (await this.executor([
      `SELECT \`id\`, \`timestamp\`, \`name\`, \`hash\`, \`state\` FROM ${quoteIdentifier(MIGRATIONS_TABLE)}`,
    ] as unknown as TemplateStringsArray)) as Record<string, any>[][];

    return (sets[0] ?? []).map(appliedFromRow).sort(byChronology);
  }

  /**
   * Reads durable step rows of one migration (full content hash), sorted
   * numerically by `step_index`; deterministic by full `migration_id`.
   */
  async getStepRecords(migrationId: string): Promise<MigrationStepRecord[]> {
    const query = this.executor([
      `SELECT \`migration_id\`, \`step_index\`, \`direction\`, \`state\`, \`updated_at\` ` +
        `FROM ${quoteIdentifier(MIGRATION_STEPS_TABLE)} ` +
        `WHERE \`migration_id\` = $migration_id`,
    ] as unknown as TemplateStringsArray);
    query.parameter(
      'migration_id',
      mapToYdb('Utf8', migrationId, 'migration_id'),
    );
    const sets = (await query) as Record<string, any>[][];
    return (sets[0] ?? [])
      .map(migrationStepRecordFromRow)
      .sort(compareStepRecords);
  }

  private async upsertStepRecord(
    executor: YdbExecutor,
    migrationId: string,
    stepIndex: number,
    direction: YdbMigrationStepDirection,
    state: YdbMigrationStepState,
  ): Promise<void> {
    const query = executor([
      `UPSERT INTO ${quoteIdentifier(MIGRATION_STEPS_TABLE)} ` +
        '(`migration_id`, `step_index`, `direction`, `state`, `updated_at`) ' +
        'VALUES ($migration_id, $step_index, $direction, $state, $updated_at)',
    ] as unknown as TemplateStringsArray);
    query.parameter(
      'migration_id',
      mapToYdb('Utf8', migrationId, 'migration_id'),
    );
    query.parameter('step_index', mapToYdb('Int32', stepIndex, 'step_index'));
    query.parameter('direction', mapToYdb('Utf8', direction, 'direction'));
    query.parameter('state', mapToYdb('Utf8', state, 'state'));
    query.parameter(
      'updated_at',
      mapToYdb('Timestamp', new Date(), 'updated_at'),
    );
    await query;
  }

  /**
   * Executes one step action with the §3.1 transition protocol:
   *  - `started` row is written before the action;
   *  - DDL runs outside a transaction, then `applied` (or `failed`) is written;
   *  - TX runs in one serializableReadWrite transaction (idempotent:false)
   *    that includes the user callback and the `applied` row atomically;
   *  - after a proven not-applied failure the existing row becomes `failed`;
   *  - after an indeterminate failure the `started` row is left untouched.
   */
  private async executeStepAction(
    migrationId: string,
    stepIndex: number,
    action: YdbMigrationStepAction,
    direction: YdbMigrationStepDirection,
  ): Promise<StepActionExecution> {
    // A bookkeeping write failure stops execution: no untracked action and
    // no untracked compensation may happen.
    await this.upsertStepRecord(
      this.executor,
      migrationId,
      stepIndex,
      direction,
      'started',
    );

    if (action.kind === 'ddl') {
      try {
        await executeDdlAction(this.executor, action);
      } catch (error) {
        const outcome = classifyMigrationStepError(error);
        if (outcome === 'applied') {
          await this.upsertStepRecord(
            this.executor,
            migrationId,
            stepIndex,
            direction,
            'applied',
          );
          return { outcome: 'applied' };
        }
        if (outcome === 'not-applied') {
          await this.upsertStepRecord(
            this.executor,
            migrationId,
            stepIndex,
            direction,
            'failed',
          );
          return { outcome: 'failed', error };
        }
        return { outcome: 'indeterminate', error };
      }
      await this.upsertStepRecord(
        this.executor,
        migrationId,
        stepIndex,
        direction,
        'applied',
      );
      return { outcome: 'applied' };
    }

    let callbackFailed = false;
    let callbackError: unknown;
    try {
      await this.executor
        .transaction({ isolation: 'serializableReadWrite', idempotent: false })
        .execute(async (trx, signal) => {
          const guarded = createGuardedTransactionExecutor(trx);
          try {
            await action.run({
              executor: guarded,
              ...(signal !== undefined ? { signal } : {}),
            });
          } catch (error) {
            callbackFailed = true;
            callbackError = error;
            throw error;
          }
          // Step success is written in the SAME transaction as the user DML:
          // both commit or roll back together.
          await this.upsertStepRecord(
            trx,
            migrationId,
            stepIndex,
            direction,
            'applied',
          );
        });
      return { outcome: 'applied' };
    } catch (error) {
      const outcome = classifyMigrationStepError(
        error,
        callbackFailed ? { userCallbackError: callbackError } : undefined,
      );
      if (outcome === 'applied') {
        // TransactionCompletionError(committed=true): the transaction
        // (including the applied step row) has committed.
        return { outcome: 'applied' };
      }
      if (outcome === 'not-applied') {
        await this.upsertStepRecord(
          this.executor,
          migrationId,
          stepIndex,
          direction,
          'failed',
        );
        return { outcome: 'failed', error };
      }
      return { outcome: 'indeterminate', error };
    }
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

  /**
   * Applies all declared steps of a step migration. Throws on the first
   * failed/indeterminate step (after compensation/`failed` marking).
   */
  private async applySteps(
    migration: YdbMigration,
    rowId: number,
    steps: readonly YdbMigrationStep[],
    hash: string,
  ): Promise<void> {
    const name = migrationName(migration);
    await this.ensureMigrationStepsTable();

    for (let stepIndex = 1; stepIndex <= steps.length; stepIndex++) {
      const currentStep = steps[stepIndex - 1];
      let result: StepActionExecution;
      try {
        result = await this.executeStepAction(
          hash,
          stepIndex,
          currentStep.up,
          'up',
        );
      } catch (error) {
        if (error instanceof YdbMigrationError) throw error;
        throw new Error(
          `Migration "${name}" stopped at step ${stepIndex} ("${currentStep.name}"): ` +
            `step bookkeeping could not be written, so no further action or ` +
            `compensation was attempted. The main record remains in "started" ` +
            `state. ${STEP_RECOVERY_HINT}`,
          { cause: error },
        );
      }

      if (result.outcome === 'applied') continue;

      if (result.outcome === 'indeterminate') {
        throw new Error(
          `Migration "${name}" step ${stepIndex} ("${currentStep.name}") ` +
            `outcome is indeterminate — the step and main record remain in ` +
            `"started" state; no compensation was attempted. ${STEP_RECOVERY_HINT}`,
          { cause: result.error },
        );
      }

      // `up(k)` is proven not applied: compensate completed steps k-1..1
      // from durable rows only (never from in-memory state) and mark the
      // main record failed.
      await this.compensate(
        migration,
        rowId,
        steps,
        hash,
        stepIndex,
        result.error,
      );
    }
  }

  /**
   * Reverse compensation of durable `up/applied` rows with index < failedIndex.
   * Always throws: after full compensation the main record is `failed`.
   */
  private async compensate(
    migration: YdbMigration,
    rowId: number,
    steps: readonly YdbMigrationStep[],
    hash: string,
    failedIndex: number,
    failedError: unknown,
  ): Promise<never> {
    const name = migrationName(migration);
    const failedStep = steps[failedIndex - 1];

    let records: MigrationStepRecord[];
    try {
      records = await this.getStepRecords(hash);
    } catch (error) {
      await this.markMainFailed(rowId);
      throw new Error(
        `Migration "${name}" failed at step ${failedIndex} ("${failedStep.name}") ` +
          `and durable step rows could not be re-read — compensation was not ` +
          `attempted; the main record is "failed". ${STEP_RECOVERY_HINT}`,
        { cause: error },
      );
    }

    const candidates = records
      .filter(
        (record) =>
          record.direction === 'up' &&
          record.state === 'applied' &&
          record.stepIndex < failedIndex,
      )
      .sort((a, b) => b.stepIndex - a.stepIndex);

    for (const record of candidates) {
      const targetStep = steps[record.stepIndex - 1];
      if (!targetStep) {
        await this.markMainFailed(rowId);
        throw new Error(
          `Migration "${name}" has a durable applied step row ${record.stepIndex} ` +
            `that is not declared by the migration — compensation stopped; the ` +
            `main record is "failed". ${STEP_RECOVERY_HINT}`,
          { cause: failedError },
        );
      }

      let result: StepActionExecution;
      try {
        result = await this.executeStepAction(
          hash,
          record.stepIndex,
          targetStep.down,
          'down',
        );
      } catch (error) {
        await this.markMainFailed(rowId);
        throw new Error(
          `Migration "${name}" failed at step ${failedIndex} and compensation of ` +
            `step ${record.stepIndex} ("${targetStep.name}") could not write ` +
            `bookkeeping — compensation stopped; the main record is "failed". ` +
            `${STEP_RECOVERY_HINT}`,
          { cause: error },
        );
      }

      if (result.outcome === 'applied') continue;

      await this.markMainFailed(rowId);
      const reason =
        result.outcome === 'indeterminate'
          ? 'outcome is indeterminate (down/started left)'
          : 'failed (down/failed recorded)';
      throw new Error(
        `Migration "${name}" failed at step ${failedIndex} ` +
          `("${failedStep.name}") and compensation of step ${record.stepIndex} ` +
          `("${targetStep.name}") ${reason} — remaining earlier steps were NOT ` +
          `compensated; the main record is "failed" and requires explicit ` +
          `repair. ${STEP_RECOVERY_HINT}`,
        { cause: result.error ?? failedError },
      );
    }

    await this.markMainFailed(rowId);
    throw new Error(
      `Migration "${name}" failed at step ${failedIndex} ("${failedStep.name}") ` +
        `and was proven not applied; completed previous steps were compensated ` +
        `in reverse order. The bookkeeping record is in "failed" state. ` +
        `${STEP_RECOVERY_HINT}`,
      { cause: failedError },
    );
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
      let steps: readonly YdbMigrationStep[] | undefined;
      if (migration.steps !== undefined) {
        steps = validateMigrationSteps(migration.steps);
        // Lazy table creation only for a migration that will actually mutate
        // step rows, immediately before the claim/first step.
        await this.ensureMigrationStepsTable();
      }
      await this.claim(rowId, migration);
      if (steps !== undefined) {
        await this.applySteps(
          migration,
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

    if (migration.steps !== undefined) {
      return this.revertStepMigration(migration, last);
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
  ): Promise<string> {
    const name = migrationName(migration);
    const steps = validateMigrationSteps(migration.steps);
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
        result = await this.executeStepAction(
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
            `attempted. ${STEP_RECOVERY_HINT}`,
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
          `${STEP_RECOVERY_HINT}`,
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
      const description = await this.describeTableByName(MIGRATION_STEPS_TABLE);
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
        `Cannot inspect ${MIGRATION_STEPS_TABLE} for migration ` +
          `"${migrationHash}": the read-only probe failed ` +
          `(${(error as Error)?.message ?? error}), so the presence of step ` +
          `rows is not reliably confirmed. No bookkeeping was modified. Pass ` +
          `the loaded migration object explicitly or use a driver-backed ` +
          `runner (CLI or NestJS) that checks the table via DescribeTable.`,
        { cause: error },
      );
    }
  }

  private stepFileRequiredError(record: AppliedMigration): Error {
    return new YdbMigrationError(
      'MIGRATION_INVALID_STEP',
      `Migration "${record.name}" has step bookkeeping rows in ` +
        `${MIGRATION_STEPS_TABLE}; repair requires the migration file with ` +
        `declared steps (pass the loaded migration object / keep the file ` +
        `present and valid). Nothing was written.`,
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
  ): { steps: readonly YdbMigrationStep[]; hash: string } {
    const steps = validateMigrationSteps(migration.steps);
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
   * Recovery mechanism (#101): explicitly marks a migration as applied.
   * Use it when the database schema has been brought to the target state
   * manually after an interrupted run.
   * Accepts a migration object or a string (hash or name).
   *
   * For a step migration (#313), callbacks are never executed: the main
   * record becomes `applied` and every declared step is upserted as
   * `up/applied`. The migration file (loaded migration object) is required
   * when step rows already exist.
   */
  async markMigrationApplied(target: YdbMigration | string): Promise<void> {
    const record = await this.resolveRecord(target);
    const migration = typeof target === 'string' ? undefined : target;
    if (migration?.steps !== undefined) {
      const { steps, hash } = this.validateRepairStepMigration(
        migration,
        record,
      );
      await this.ensureMigrationStepsTable();
      for (let stepIndex = 1; stepIndex <= steps.length; stepIndex++) {
        await this.upsertStepRecord(
          this.executor,
          hash,
          stepIndex,
          'up',
          'applied',
        );
      }
      await this.finishRecord(record.id);
      return;
    }
    if (record.hash && (await this.hasStepRowsFor(record.hash))) {
      throw this.stepFileRequiredError(record);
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
   * record is deleted and every declared step is upserted as `down/applied`.
   * Step rows are never deleted.
   */
  async removeMigrationRecord(target: YdbMigration | string): Promise<void> {
    const record = await this.resolveRecord(target);
    const migration = typeof target === 'string' ? undefined : target;
    if (migration?.steps !== undefined) {
      const { steps, hash } = this.validateRepairStepMigration(
        migration,
        record,
      );
      await this.ensureMigrationStepsTable();
      for (let stepIndex = 1; stepIndex <= steps.length; stepIndex++) {
        await this.upsertStepRecord(
          this.executor,
          hash,
          stepIndex,
          'down',
          'applied',
        );
      }
      await this.deleteRecord(record.id);
      return;
    }
    if (record.hash && (await this.hasStepRowsFor(record.hash))) {
      throw this.stepFileRequiredError(record);
    }
    await this.deleteRecord(record.id);
  }

  /** Claims the migration for application: INSERT with state='started'. */
  private async claim(id: number, migration: YdbMigration): Promise<void> {
    const name = migrationName(migration);
    try {
      await this.insertRecord(id, name, migration.hash, 'started');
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
    state: MigrationRecordState,
  ): Promise<void> {
    const query = this.executor([
      `INSERT INTO ${quoteIdentifier(MIGRATIONS_TABLE)} ` +
        '(`id`, `timestamp`, `name`, `hash`, `state`) ' +
        'VALUES ($id, $timestamp, $name, $hash, $state)',
    ] as unknown as TemplateStringsArray);
    query.parameter('id', mapToYdb('Int64', id, 'id'));
    query.parameter('timestamp', mapToYdb('Int64', Date.now(), 'timestamp'));
    query.parameter('name', mapToYdb('Utf8', name, 'name'));
    query.parameter('hash', mapToYdb('Utf8', hash ?? null, 'hash'));
    query.parameter('state', mapToYdb('Utf8', state, 'state'));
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
    const query = this.executor([
      `UPDATE ${quoteIdentifier(MIGRATIONS_TABLE)} SET \`state\` = $state, \`timestamp\` = $timestamp WHERE \`id\` = $id`,
    ] as unknown as TemplateStringsArray);
    query.parameter('state', mapToYdb('Utf8', state, 'state'));
    query.parameter('timestamp', mapToYdb('Int64', Date.now(), 'timestamp'));
    query.parameter('id', mapToYdb('Int64', id, 'id'));
    await query;
  }

  private async deleteRecord(id: number): Promise<void> {
    const query = this.executor([
      `DELETE FROM ${quoteIdentifier(MIGRATIONS_TABLE)} WHERE \`id\` = $id`,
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
        `No migration record found in ${MIGRATIONS_TABLE} for ` +
          `${typeof target === 'string' ? `"${target}"` : `"${name}"`}.`,
      );
    }
    return found;
  }
}
