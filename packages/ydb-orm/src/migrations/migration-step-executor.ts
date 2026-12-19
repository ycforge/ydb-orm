/**
 * Step action execution, reverse compensation and per-step failure policy
 * (#313).
 *
 * Extracted from YdbMigrationRunner to keep the runner focused on the main
 * bookkeeping table and lifecycle. All durable step-row reads/writes go
 * through migration-step-store; callbacks are guarded and transform errors
 * into the three-way outcome via migration-step-outcome.
 */
import type { YdbExecutor } from '../core/interfaces.js';
import { YdbMigrationError } from './migration-errors.js';
import {
  createGuardedTransactionExecutor,
  executeDdlAction,
  type YdbMigrationStep,
  type YdbMigrationStepAction,
} from './migration-steps.js';
import { classifyMigrationStepError } from './migration-step-outcome.js';
import {
  getMigrationStepRecords,
  upsertMigrationStepRecord,
  type MigrationStepRecord,
  type YdbMigrationStepDirection,
} from './migration-step-store.js';
import { MIGRATION_STEPS_TABLE } from './migration-tables.js';

export const STEP_RECOVERY_HINT =
  `Do not re-run it blindly: inspect the step bookkeeping rows in ` +
  `${MIGRATION_STEPS_TABLE}, finish or roll back the database changes manually, ` +
  `then resolve the bookkeeping row explicitly via ` +
  `migration:repair <name> --as-applied|--as-reverted (markMigrationApplied / ` +
  `removeMigrationRecord).`;

/** Recovery hint with the effective (prefix-aware) step bookkeeping table. */
export function stepRecoveryHint(
  tableName: string = MIGRATION_STEPS_TABLE,
): string {
  if (tableName === MIGRATION_STEPS_TABLE) return STEP_RECOVERY_HINT;
  return STEP_RECOVERY_HINT.replace(MIGRATION_STEPS_TABLE, tableName);
}

/** Result of executing one step action (DL or DML transaction). */
export interface StepActionExecution {
  outcome: 'applied' | 'failed' | 'indeterminate';
  error?: unknown;
}

/** Callbacks owned by the runner. */
export interface MigrationStepExecutorDeps {
  /** Lazily creates `ydb_migration_steps` before step-row mutations. */
  ensureStepsTable: () => Promise<void>;
  /** Marks the main bookkeeping row failed after a step/compensation failure. */
  markMainFailed: (rowId: number) => Promise<void>;
  /** Effective physical name of the step bookkeeping table (#315). */
  stepsTable?: string;
}

export class MigrationStepExecutor {
  private readonly stepsTable: string;

  constructor(
    private readonly executor: YdbExecutor,
    private readonly deps: MigrationStepExecutorDeps,
  ) {
    this.stepsTable = deps.stepsTable ?? MIGRATION_STEPS_TABLE;
  }

  private recoveryHint(): string {
    return stepRecoveryHint(this.stepsTable);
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
  async runStepAction(
    migrationId: string,
    stepIndex: number,
    action: YdbMigrationStepAction,
    direction: YdbMigrationStepDirection,
  ): Promise<StepActionExecution> {
    // A bookkeeping write failure stops execution: no untracked action and
    // no untracked compensation may happen.
    await upsertMigrationStepRecord(
      this.executor,
      migrationId,
      stepIndex,
      direction,
      'started',
      this.stepsTable,
    );

    if (action.kind === 'ddl') {
      try {
        await executeDdlAction(this.executor, action);
      } catch (error) {
        // DDL runs outside any ORM transaction: there is no transaction
        // completion phase, so a completion-style error cannot prove the
        // statement was applied. Success is recognized ONLY by normal return
        // from executeDdlAction; every thrown error is not-applied or
        // indeterminate.
        const outcome = classifyMigrationStepError(error, {
          allowApplied: false,
        });
        if (outcome === 'not-applied') {
          await upsertMigrationStepRecord(
            this.executor,
            migrationId,
            stepIndex,
            direction,
            'failed',
            this.stepsTable,
          );
          return { outcome: 'failed', error };
        }
        return { outcome: 'indeterminate', error };
      }
      await upsertMigrationStepRecord(
        this.executor,
        migrationId,
        stepIndex,
        direction,
        'applied',
        this.stepsTable,
      );
      return { outcome: 'applied' };
    }

    let callbackFailed = false;
    let callbackError: unknown;
    try {
      await this.executor
        .transaction({ isolation: 'serializableReadWrite', idempotent: false })
        .execute(async (trx, signal) => {
          // Reset per SDK retry attempt: the callback failure captured below
          // belongs only to this attempt's rollback.
          callbackFailed = false;
          callbackError = undefined;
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
          await upsertMigrationStepRecord(
            trx,
            migrationId,
            stepIndex,
            direction,
            'applied',
            this.stepsTable,
          );
        });
      return { outcome: 'applied' };
    } catch (error) {
      const outcome = classifyMigrationStepError(
        error,
        callbackFailed ? { userCallbackError: callbackError } : undefined,
      );
      if (outcome === 'applied') {
        // Genuine top-level TransactionCompletionError(committed=true) from
        // the SDK completion phase after a successful callback and commit:
        // the transaction (including the applied step row) has committed.
        return { outcome: 'applied' };
      }
      // Report the original callback error, not the SDK's
      // Error('Transaction failed.', { cause }) wrapper, to error consumers.
      const callbackDerived =
        callbackFailed &&
        (error === callbackError ||
          (error instanceof Error && error.cause === callbackError));
      const reportedError = callbackDerived ? callbackError : error;
      if (outcome === 'not-applied') {
        await upsertMigrationStepRecord(
          this.executor,
          migrationId,
          stepIndex,
          direction,
          'failed',
          this.stepsTable,
        );
        return { outcome: 'failed', error: reportedError };
      }
      return { outcome: 'indeterminate', error: reportedError };
    }
  }

  /**
   * Applies all declared steps of a step migration. Throws on the first
   * failed/indeterminate step (after compensation/`failed` marking).
   */
  async applySteps(
    name: string,
    rowId: number,
    steps: readonly YdbMigrationStep[],
    hash: string,
  ): Promise<void> {
    await this.deps.ensureStepsTable();

    for (let stepIndex = 1; stepIndex <= steps.length; stepIndex++) {
      const currentStep = steps[stepIndex - 1];
      let result: StepActionExecution;
      try {
        result = await this.runStepAction(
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
            `state. ${this.recoveryHint()}`,
          { cause: error },
        );
      }

      if (result.outcome === 'applied') continue;

      if (result.outcome === 'indeterminate') {
        throw new Error(
          `Migration "${name}" step ${stepIndex} ("${currentStep.name}") ` +
            `outcome is indeterminate — the step and main record remain in ` +
            `"started" state; no compensation was attempted. ${this.recoveryHint()}`,
          { cause: result.error },
        );
      }

      // `up(k)` is proven not applied: compensate completed steps k-1..1
      // from durable rows only (never from in-memory state) and mark the
      // main record failed.
      await this.compensate(name, steps, hash, rowId, stepIndex, result.error);
    }
  }

  /**
   * Reverse compensation of durable `up/applied` rows with index < failedIndex.
   * Always throws: after full compensation the main record is `failed`.
   */
  private async compensate(
    name: string,
    steps: readonly YdbMigrationStep[],
    hash: string,
    rowId: number,
    failedIndex: number,
    failedError: unknown,
  ): Promise<never> {
    const failedStep = steps[failedIndex - 1];

    let records: MigrationStepRecord[];
    try {
      records = await getMigrationStepRecords(
        this.executor,
        hash,
        this.stepsTable,
      );
    } catch (error) {
      await this.deps.markMainFailed(rowId);
      throw new Error(
        `Migration "${name}" failed at step ${failedIndex} ("${failedStep.name}") ` +
          `and durable step rows could not be re-read — compensation was not ` +
          `attempted; the main record is "failed". ${this.recoveryHint()}`,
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
        await this.deps.markMainFailed(rowId);
        throw new Error(
          `Migration "${name}" has a durable applied step row ${record.stepIndex} ` +
            `that is not declared by the migration — compensation stopped; the ` +
            `main record is "failed". ${this.recoveryHint()}`,
          { cause: failedError },
        );
      }

      let result: StepActionExecution;
      try {
        result = await this.runStepAction(
          hash,
          record.stepIndex,
          targetStep.down,
          'down',
        );
      } catch (error) {
        await this.deps.markMainFailed(rowId);
        throw new Error(
          `Migration "${name}" failed at step ${failedIndex} and compensation of ` +
            `step ${record.stepIndex} ("${targetStep.name}") could not write ` +
            `bookkeeping — compensation stopped; the main record is "failed". ` +
            `${this.recoveryHint()}`,
          { cause: error },
        );
      }

      if (result.outcome === 'applied') continue;

      await this.deps.markMainFailed(rowId);
      const reason =
        result.outcome === 'indeterminate'
          ? 'outcome is indeterminate (down/started left)'
          : 'failed (down/failed recorded)';
      throw new Error(
        `Migration "${name}" failed at step ${failedIndex} ` +
          `("${failedStep.name}") and compensation of step ${record.stepIndex} ` +
          `("${targetStep.name}") ${reason} — remaining earlier steps were NOT ` +
          `compensated; the main record is "failed" and requires explicit ` +
          `repair. ${this.recoveryHint()}`,
        { cause: result.error ?? failedError },
      );
    }

    await this.deps.markMainFailed(rowId);
    throw new Error(
      `Migration "${name}" failed at step ${failedIndex} ("${failedStep.name}") ` +
        `and was proven not applied; completed previous steps were compensated ` +
        `in reverse order. The bookkeeping record is in "failed" state. ` +
        `${this.recoveryHint()}`,
      { cause: failedError },
    );
  }
}
