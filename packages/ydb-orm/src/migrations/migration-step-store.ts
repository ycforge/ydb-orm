/**
 * Persistence helpers for the `ydb_migration_steps` table (#313).
 *
 * All values are bound through mapToYdb; rows are parsed fail-closed and
 * ordered numerically by step_index and deterministically by full
 * migration_id (content hash).
 */
import type { YdbExecutor } from '../core/interfaces.js';
import { mapToYdb } from '../core/mapper.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import { YdbMigrationError } from './migration-errors.js';
import { MIGRATION_STEPS_TABLE } from './migration-tables.js';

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

function stepDateFromRow(
  value: unknown,
  migrationId: string,
  index: number,
  tableName: string,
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
      `Invalid updated_at for step ${index} of migration "${migrationId}" in ${tableName}`,
    );
  }
  if (Number.isNaN(date.getTime())) {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid updated_at for step ${index} of migration "${migrationId}" in ${tableName}`,
    );
  }
  return date;
}

/** Maps a `ydb_migration_steps` row into a typed record; fail-closed. */
export function migrationStepRecordFromRow(
  row: Record<string, any>,
  tableName: string = MIGRATION_STEPS_TABLE,
): MigrationStepRecord {
  const migrationId = String(row.migration_id);
  const stepIndex = Number(row.step_index);
  if (!Number.isInteger(stepIndex) || stepIndex < 1) {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid step_index ${JSON.stringify(row.step_index)} for migration "${migrationId}" in ${tableName}`,
    );
  }
  const direction = row.direction;
  if (direction !== 'up' && direction !== 'down') {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid direction ${JSON.stringify(direction)} for step ${stepIndex} of migration "${migrationId}" in ${tableName}`,
    );
  }
  const state = row.state;
  if (state !== 'started' && state !== 'applied' && state !== 'failed') {
    throw new YdbMigrationError(
      'MIGRATION_BOOKKEEPING_INVALID',
      `Invalid state ${JSON.stringify(state)} for step ${stepIndex} of migration "${migrationId}" in ${tableName}`,
    );
  }
  return {
    migrationId,
    stepIndex,
    direction,
    state,
    updatedAt: stepDateFromRow(
      row.updated_at,
      migrationId,
      stepIndex,
      tableName,
    ),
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
 * Reads durable step rows of one migration (full content hash), sorted
 * numerically by `step_index`; deterministic by full `migration_id`.
 */
export async function getMigrationStepRecords(
  executor: YdbExecutor,
  migrationId: string,
  tableName: string = MIGRATION_STEPS_TABLE,
): Promise<MigrationStepRecord[]> {
  const query = executor([
    `SELECT \`migration_id\`, \`step_index\`, \`direction\`, \`state\`, \`updated_at\` ` +
      `FROM ${quoteIdentifier(tableName)} ` +
      `WHERE \`migration_id\` = $migration_id`,
  ] as unknown as TemplateStringsArray);
  query.parameter(
    'migration_id',
    mapToYdb('Utf8', migrationId, 'migration_id'),
  );
  const sets = (await query) as Record<string, any>[][];
  return (sets[0] ?? [])
    .map((row) => migrationStepRecordFromRow(row, tableName))
    .sort(compareStepRecords);
}

/** UPSERTs one durable step row through the supplied (base or tx) executor. */
export async function upsertMigrationStepRecord(
  executor: YdbExecutor,
  migrationId: string,
  stepIndex: number,
  direction: YdbMigrationStepDirection,
  state: YdbMigrationStepState,
  tableName: string = MIGRATION_STEPS_TABLE,
): Promise<void> {
  const query = executor([
    `UPSERT INTO ${quoteIdentifier(tableName)} ` +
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
