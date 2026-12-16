import { createHash } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import type { YdbExecutor } from '../../src/index.js';
import {
  createStepBookkeepingMock,
  type StepBookkeepingMock,
} from '../../test/helpers/step-bookkeeping-mock.js';
import {
  abortedSignalError,
  commitError,
  grpcClientError,
  schemeError,
  transactionCompletionError,
  unavailableError,
  ydbStatusError,
} from '../../test/helpers/ydb-responses.js';
import { ddl, step, tx, type YdbMigrationStep } from './migration-steps.js';
import {
  YdbMigrationRunner,
  computeMigrationStatuses,
  type MigrationStepRecord,
} from './migration-runner.js';
import type { YdbMigration } from './migration.interface.js';
import { YdbMigrationError } from './migration-errors.js';
import {
  evaluateMigrationCheck,
  migrationStateExitCode,
} from './migration-check.js';

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const query = (executor: YdbExecutor, sql: string) =>
  executor([sql] as unknown as TemplateStringsArray);

type StepMigrationFixture = Omit<YdbMigration, 'up' | 'down'> & {
  up: jest.Mock<(...args: any[]) => Promise<void>>;
  down: jest.Mock<(...args: any[]) => Promise<void>>;
};

function makeStepMigration(
  name: string,
  steps: readonly YdbMigrationStep[],
  hash: string | null = sha256(name),
): StepMigrationFixture {
  return {
    name,
    ...(hash !== null ? { hash } : {}),
    steps,
    up: jest.fn(() =>
      Promise.reject(
        new Error('legacy up() must not be called for a step migration'),
      ),
    ),
    down: jest.fn(() =>
      Promise.reject(
        new Error('legacy down() must not be called for a step migration'),
      ),
    ),
  };
}

function ddlStep(
  name: string,
  upSql: string,
  downSql: string,
): YdbMigrationStep {
  return step(name, { up: ddl(upSql), down: ddl(downSql) });
}

function txStep(
  name: string,
  log: string[],
  opts: {
    upSql?: string;
    downSql?: string;
    up?: (ctx: any) => Promise<void>;
    down?: (ctx: any) => Promise<void>;
  } = {},
): YdbMigrationStep {
  const action = (direction: 'up' | 'down') =>
    tx(async (ctx) => {
      const custom = direction === 'up' ? opts.up : opts.down;
      if (custom) {
        await custom(ctx);
        return;
      }
      const sql =
        direction === 'up'
          ? (opts.upSql ?? `UP ${name}`)
          : (opts.downSql ?? `DOWN ${name}`);
      log.push(`${direction}:${name}`);
      await query(ctx.executor, sql);
    });
  return step(name, { up: action('up'), down: action('down') });
}

function stepRow(
  mock: StepBookkeepingMock,
  migrationId: string,
  stepIndex: number,
): { direction: string; state: string } | undefined {
  const row = mock.stepRows.get(`${migrationId}:${stepIndex}`);
  return row ? { direction: row.direction, state: row.state } : undefined;
}

function stepRowsArray(
  mock: StepBookkeepingMock,
  migrationId: string,
): MigrationStepRecord[] {
  return Array.from(mock.stepRows.values())
    .filter((row) => row.migration_id === migrationId)
    .map((row) => ({
      migrationId: row.migration_id,
      stepIndex: row.step_index,
      direction: row.direction as 'up' | 'down',
      state: row.state as 'started' | 'applied' | 'failed',
      updatedAt: row.updated_at,
    }))
    .sort((a, b) => a.stepIndex - b.stepIndex);
}

function userSqls(mock: StepBookkeepingMock): string[] {
  return mock.calls
    .map((call) => call.sql)
    .filter(
      (sql) =>
        !sql.startsWith('CREATE TABLE IF NOT EXISTS') &&
        !sql.startsWith('INSERT INTO `ydb_migrations`') &&
        !sql.startsWith('UPDATE `ydb_migrations`') &&
        !sql.startsWith('DELETE FROM `ydb_migrations`') &&
        !sql.startsWith('SELECT') &&
        !sql.startsWith('UPSERT INTO `ydb_migration_steps`'),
    );
}

describe('YdbMigrationRunner micro-steps (#313)', () => {
  describe('apply execution', () => {
    it('runs DDL outside transactions and DML in one atomic serializable transaction with the step-applied row', async () => {
      const mock = createStepBookkeepingMock();
      const log: string[] = [];
      const steps = [
        ddlStep('create-t', 'CREATE TABLE `t` (`id` Int32)', 'DROP TABLE `t`'),
        txStep('insert', log, {
          up: async ({ executor }) => {
            log.push('up:insert');
            await query(executor, 'INSERT A');
            await query(executor, 'INSERT A2');
          },
          downSql: 'DELETE A',
        }),
        txStep('insert-two', log, {
          upSql: 'INSERT B',
          downSql: 'DELETE B',
        }),
      ];
      const migration = makeStepMigration('100-steps', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      const executed = await runner.run([migration]);

      expect(executed).toEqual(['100-steps']);
      expect(migration.up).not.toHaveBeenCalled();
      expect(migration.down).not.toHaveBeenCalled();
      expect(mock.mainRows.get([...mock.mainRows.keys()][0])).toMatchObject({
        state: 'applied',
        kind: 'step',
      });
      expect(stepRowsArray(mock, migration.hash!)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 3,
          direction: 'up',
          state: 'applied',
        }),
      ]);
      // Step table lazily created exactly once.
      expect(mock.stepsTableCreateCount).toBe(1);

      // DDL runs outside transaction on the base executor.
      const ddlCall = mock.calls.find(
        (c) => c.sql === 'CREATE TABLE `t` (`id` Int32)',
      );
      expect(ddlCall).toMatchObject({ scope: 'base', inTransaction: false });

      // Multiple statements of one DML step and its step-success row share
      // the same transaction scope; the next DML step gets its own scope.
      const insertA = mock.calls.find((c) => c.sql === 'INSERT A');
      const insertA2 = mock.calls.find((c) => c.sql === 'INSERT A2');
      const insertB = mock.calls.find((c) => c.sql === 'INSERT B');
      const applied2 = mock.calls.find(
        (c) =>
          c.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          c.params.step_index === 2 &&
          c.params.direction === 'up' &&
          c.params.state === 'applied',
      );
      expect(insertA?.inTransaction).toBe(true);
      expect(insertA2?.scope).toBe(insertA?.scope);
      expect(applied2?.scope).toBe(insertA?.scope);
      expect(applied2?.inTransaction).toBe(true);
      expect(insertB?.scope).not.toBe(insertA?.scope);
      expect(insertB?.inTransaction).toBe(true);
      // Each DML step is exactly one logical transaction.
      expect(mock.transactionOptions).toEqual([
        { isolation: 'serializableReadWrite', idempotent: false },
        { isolation: 'serializableReadWrite', idempotent: false },
      ]);
      expect(
        mock.transactionEvents.filter((e) => e.type === 'begin'),
      ).toHaveLength(2);
      expect(
        mock.transactionEvents.filter((e) => e.type === 'commit'),
      ).toHaveLength(2);
      expect(
        mock.transactionEvents.filter((e) => e.type === 'rollback'),
      ).toHaveLength(0);
      expect(userSqls(mock)).toEqual([
        'CREATE TABLE `t` (`id` Int32)',
        'INSERT A',
        'INSERT A2',
        'INSERT B',
      ]);
      // Step started marker precedes the action; applied follows it.
      const started2 = mock.calls.findIndex(
        (c) =>
          c.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          c.params.step_index === 2 &&
          c.params.state === 'started',
      );
      expect(started2).toBeLessThan(
        mock.calls.findIndex((c) => c.sql === 'INSERT A'),
      );
    });

    it('failed up(k) marks step failed, compensates k-1..1 in reverse order and marks main failed', async () => {
      const failError = schemeError('bad table');
      const mock = createStepBookkeepingMock({
        failOn: (sql) => (sql.includes('`bad`') ? failError : undefined),
      });
      const log: string[] = [];
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', log, {
          upSql: 'UP s2',
          downSql: 'DOWN s2',
        }),
        ddlStep('s3', 'CREATE TABLE `bad` (`id` Int32)', 'DROP TABLE `bad`'),
      ];
      const migration = makeStepMigration('200-fail', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      const error = await runner.run([migration]).then(
        () => null,
        (e: Error) => e,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toMatch(/failed at step 3 \("s3"\)/);
      expect(error!.message).toMatch(/compensated/);
      expect(error!.cause).toBe(failError);

      // Compensation order: step 2 (tx, atomic down/applied) then step 1 (DDL).
      expect(log).toEqual(['up:s2', 'down:s2']);
      expect(userSqls(mock)).toEqual([
        'CREATE TABLE `s1` (`id` Int32)',
        'UP s2',
        'CREATE TABLE `bad` (`id` Int32)',
        'DOWN s2',
        'DROP TABLE `s1`',
      ]);
      // Failed step 3 is known not applied: down(3) never runs.
      expect(userSqls(mock)).not.toContain('DROP TABLE `bad`');

      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'down',
        state: 'applied',
      });
      expect(stepRow(mock, migration.hash!, 2)).toEqual({
        direction: 'down',
        state: 'applied',
      });
      expect(stepRow(mock, migration.hash!, 3)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      const main = [...mock.mainRows.values()][0];
      expect(main.state).toBe('failed');

      // DML compensation: DOWN s2 and down/applied row in one transaction.
      const downS2 = mock.calls.find((c) => c.sql === 'DOWN s2');
      const downApplied2 = mock.calls.find(
        (c) =>
          c.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          c.params.step_index === 2 &&
          c.params.direction === 'down' &&
          c.params.state === 'applied',
      );
      expect(downS2?.inTransaction).toBe(true);
      expect(downApplied2?.scope).toBe(downS2?.scope);
      // DDL compensation runs outside transaction with down/started before.
      const dropS1 = mock.calls.find((c) => c.sql === 'DROP TABLE `s1`');
      expect(dropS1).toMatchObject({ scope: 'base', inTransaction: false });
      const downStarted1Idx = mock.calls.findIndex(
        (c) =>
          c.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          c.params.step_index === 1 &&
          c.params.direction === 'down' &&
          c.params.state === 'started',
      );
      const downApplied1Idx = mock.calls.findIndex(
        (c) =>
          c.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          c.params.step_index === 1 &&
          c.params.direction === 'down' &&
          c.params.state === 'applied',
      );
      const dropIdx = mock.calls.findIndex((c) => c.sql === 'DROP TABLE `s1`');
      expect(downStarted1Idx).toBeGreaterThanOrEqual(0);
      expect(downStarted1Idx).toBeLessThan(dropIdx);
      expect(dropIdx).toBeLessThan(downApplied1Idx);
    });

    it('failure at step 1 marks main failed with nothing to compensate', async () => {
      const mock = createStepBookkeepingMock({
        failOn: (sql) =>
          sql.includes('`bad1`') ? schemeError('first failed') : undefined,
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `bad1` (`id` Int32)', 'DROP TABLE `bad1`'),
      ];
      const migration = makeStepMigration('201-first-fail', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.run([migration])).rejects.toThrow(
        /failed at step 1 \("s1"\)/,
      );

      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      expect([...mock.mainRows.values()][0].state).toBe('failed');
      expect(userSqls(mock)).not.toContain('DROP TABLE `bad1`');
    });

    it('ordinary user callback error in tx is not-applied (rollback) and compensates', async () => {
      const mock = createStepBookkeepingMock();
      const log: string[] = [];
      const boom = new Error('user callback failed');
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', log, {
          up: () => Promise.reject(boom),
        }),
      ];
      const migration = makeStepMigration('202-user-error', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      const error = await runner.run([migration]).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.message).toMatch(/failed at step 2 \("s2"\)/);
      expect(error?.cause).toBe(boom);

      expect(
        mock.transactionEvents.filter((e) => e.type === 'rollback'),
      ).toHaveLength(1);
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'down',
        state: 'applied',
      });
      expect(stepRow(mock, migration.hash!, 2)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      expect([...mock.mainRows.values()][0].state).toBe('failed');
      expect(userSqls(mock)).toEqual([
        'CREATE TABLE `s1` (`id` Int32)',
        'DROP TABLE `s1`',
      ]);
    });

    it('CommitError with a whitelisted YDBError cause is not-applied', async () => {
      const mock = createStepBookkeepingMock();
      const log: string[] = [];
      const steps = [txStep('tx1', log)];
      const migration = makeStepMigration('203-commit', steps);
      mock.failNextCommit(commitError(unavailableError()));
      const runner = new YdbMigrationRunner(mock.executor);

      const error = await runner.run([migration]).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.message).toMatch(/failed at step 1/);
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      expect([...mock.mainRows.values()][0].state).toBe('failed');
      // The transaction rolled back: the durable row is the failed marker,
      // never a committed applied row.
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      expect(mock.transactionEvents.some((e) => e.type === 'rollback')).toBe(
        true,
      );
    });

    it('TransactionCompletionError(committed=true) is applied, continues and never compensates', async () => {
      const mock = createStepBookkeepingMock();
      const log: string[] = [];
      const steps = [txStep('tx1', log), txStep('tx2', log)];
      const migration = makeStepMigration('204-completion', steps);
      // First transaction commits, then its completion hook fails.
      mock.failNextCommit(transactionCompletionError(new Error('hook')));
      const runner = new YdbMigrationRunner(mock.executor);

      const executed = await runner.run([migration]);

      expect(executed).toEqual(['204-completion']);
      expect(log).toEqual(['up:tx1', 'up:tx2']);
      expect(stepRowsArray(mock, migration.hash!)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'up',
          state: 'applied',
        }),
      ]);
      expect([...mock.mainRows.values()][0].state).toBe('applied');
      expect(mock.calls.some((c) => c.sql.startsWith('DOWN'))).toBe(false);
    });

    it('user callback throwing TransactionCompletionError/fake committed errors is not-applied and compensates', async () => {
      const cases: Array<() => Error> = [
        () =>
          Object.assign(
            new Error('Transaction committed, but its completion hook failed.'),
            { name: 'TransactionCompletionError', committed: true },
          ),
        () => transactionCompletionError(new Error('third-party hook failed')),
        () =>
          new Error('third-party service failed', {
            cause: Object.assign(new Error('nested fake completion'), {
              name: 'TransactionCompletionError',
              committed: true,
            }),
          }),
      ];
      for (const makeThrown of cases) {
        const mock = createStepBookkeepingMock({
          wrapTransactionCallbackErrors: true,
        });
        const thrown = makeThrown();
        const log: string[] = [];
        const steps = [
          ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
          txStep('s2', log, {
            up: async ({ executor }: any) => {
              await query(executor, 'INSERT fake');
              throw thrown;
            },
            downSql: 'DOWN s2',
          }),
        ];
        const migration = makeStepMigration('216-fake-completion', steps);
        const runner = new YdbMigrationRunner(mock.executor);

        const error = await runner.run([migration]).then(
          () => null,
          (e: Error) => e,
        );

        expect(error?.message).toMatch(/failed at step 2 \("s2"\)/);
        expect(error?.cause).toBe(thrown);
        expect(stepRow(mock, migration.hash!, 1)).toEqual({
          direction: 'down',
          state: 'applied',
        });
        expect(stepRow(mock, migration.hash!, 2)).toEqual({
          direction: 'up',
          state: 'failed',
        });
        expect([...mock.mainRows.values()][0].state).toBe('failed');
        expect(log).toEqual([]);
        expect(userSqls(mock)).toEqual([
          'CREATE TABLE `s1` (`id` Int32)',
          'INSERT fake',
          'DROP TABLE `s1`',
        ]);
        expect(
          mock.transactionEvents.filter((e) => e.type === 'commit'),
        ).toHaveLength(0);
        expect(
          mock.transactionEvents.filter((e) => e.type === 'rollback'),
        ).toHaveLength(1);
      }
    });

    it.each([
      ['raw transport error from callback', () => grpcClientError(), false],
      [
        'raw socket error from callback',
        () => Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }),
        false,
      ],
      ['AbortError from callback', () => abortedSignalError(), false],
      [
        'UNDETERMINED YDB status',
        () => ydbStatusError(StatusIds_StatusCode.UNDETERMINED),
        false,
      ],
    ])(
      'indeterminate outcome (%s): no compensation, started markers stay',
      async (_label, makeError) => {
        const mock = createStepBookkeepingMock({
          failOn: (sql) => (sql === 'UP tx2' ? makeError() : undefined),
        });
        const log: string[] = [];
        const steps = [
          ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
          txStep('tx2', log, { upSql: 'UP tx2', downSql: 'DOWN tx2' }),
        ];
        const migration = makeStepMigration('205-indeterminate', steps);
        const runner = new YdbMigrationRunner(mock.executor);

        const error = await runner.run([migration]).then(
          () => null,
          (e: Error) => e,
        );
        expect(error?.message).toMatch(
          /outcome is indeterminate[\s\S]*no compensation was attempted/,
        );

        expect(stepRow(mock, migration.hash!, 1)).toEqual({
          direction: 'up',
          state: 'applied',
        });
        expect(stepRow(mock, migration.hash!, 2)).toEqual({
          direction: 'up',
          state: 'started',
        });
        expect([...mock.mainRows.values()][0].state).toBe('started');
        expect(userSqls(mock)).not.toContain('DROP TABLE `s1`');
        expect(userSqls(mock)).not.toContain('DOWN tx2');
      },
    );

    it('indeterminate DDL (raw transport / UNDETERMINED) leaves started markers', async () => {
      for (const makeError of [
        () => grpcClientError(),
        () => ydbStatusError(StatusIds_StatusCode.UNDETERMINED),
      ]) {
        const mock = createStepBookkeepingMock({
          failOn: (sql) => (sql.includes('`ddl`') ? makeError() : undefined),
        });
        const steps = [
          ddlStep(
            'ddl-step',
            'CREATE TABLE `ddl` (`id` Int32)',
            'DROP TABLE `ddl`',
          ),
        ];
        const migration = makeStepMigration('206-ddl-indeterminate', steps);
        const runner = new YdbMigrationRunner(mock.executor);

        await expect(runner.run([migration])).rejects.toThrow(
          /outcome is indeterminate/,
        );
        expect(stepRow(mock, migration.hash!, 1)).toEqual({
          direction: 'up',
          state: 'started',
        });
        expect([...mock.mainRows.values()][0].state).toBe('started');
        expect(userSqls(mock)).not.toContain('DROP TABLE `ddl`');
      }
    });

    it('DDL action throwing TransactionCompletionError(committed=true) is indeterminate (no DDL transaction phase)', async () => {
      const completion = transactionCompletionError(
        new Error('no transaction exists for DDL'),
      );
      const mock = createStepBookkeepingMock({
        failOn: (sql) =>
          sql.includes('`ddl_completion`') ? completion : undefined,
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        ddlStep(
          's2',
          'CREATE TABLE `ddl_completion` (`id` Int32)',
          'DROP TABLE `ddl_completion`',
        ),
      ];
      const migration = makeStepMigration('208b-ddl-completion', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      const error = await runner.run([migration]).then(
        () => null,
        (e: Error) => e,
      );

      expect(error?.message).toMatch(/outcome is indeterminate/);
      expect(error?.cause).toBe(completion);
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'applied',
      });
      expect(stepRow(mock, migration.hash!, 2)).toEqual({
        direction: 'up',
        state: 'started',
      });
      expect([...mock.mainRows.values()][0].state).toBe('started');
      // No compensation of step 1 and no applied/failed write for step 2.
      expect(userSqls(mock)).not.toContain('DROP TABLE `s1`');
      expect(
        mock.calls.some(
          (call) =>
            call.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
            call.params.step_index === 2 &&
            call.params.state !== 'started',
        ),
      ).toBe(false);
    });

    it('compensation failure stops immediately, marks main failed and requires repair', async () => {
      const downError = schemeError('compensation down failed');
      const mock = createStepBookkeepingMock({
        failOn: (sql) => {
          if (sql.includes('`bad3`')) return schemeError('up failed');
          if (sql === 'DOWN s2') return downError;
          return undefined;
        },
      });
      const log: string[] = [];
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', log, { upSql: 'UP s2', downSql: 'DOWN s2' }),
        ddlStep('s3', 'CREATE TABLE `bad3` (`id` Int32)', 'DROP TABLE `bad3`'),
      ];
      const migration = makeStepMigration('207-comp-fail', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      const error = await runner.run([migration]).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.message).toMatch(/compensation of step 2 \("s2"\)/);
      expect(error?.message).toMatch(
        /remaining earlier steps were NOT compensated/,
      );
      expect(error?.message).toMatch(/requires explicit repair/);
      expect(error?.cause).toBe(downError);

      // Step 2 down failed; step 1 was NOT compensated after it.
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'applied',
      });
      expect(stepRow(mock, migration.hash!, 2)).toEqual({
        direction: 'down',
        state: 'failed',
      });
      expect(stepRow(mock, migration.hash!, 3)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      expect([...mock.mainRows.values()][0].state).toBe('failed');
      expect(userSqls(mock)).not.toContain('DROP TABLE `s1`');

      // A subsequent run is blocked until repair.
      const nextMigration = makeStepMigration('208-next', [
        ddlStep('n1', 'CREATE TABLE `n1` (`id` Int32)', 'DROP TABLE `n1`'),
      ]);
      await expect(
        new YdbMigrationRunner(mock.executor).run([nextMigration]),
      ).rejects.toThrow(/left in "failed" state/);
    });

    it('indeterminate compensation leaves down/started and main failed', async () => {
      const mock = createStepBookkeepingMock({
        failOn: (sql) => {
          if (sql.includes('`bad`')) return schemeError('up failed');
          if (sql === 'DROP TABLE `s1`') return grpcClientError();
          return undefined;
        },
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        ddlStep('s2', 'CREATE TABLE `bad` (`id` Int32)', 'DROP TABLE `bad`'),
      ];
      const migration = makeStepMigration('209-comp-indet', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.run([migration])).rejects.toThrow(
        /compensation of step 1 \("s1"\).*indeterminate/s,
      );
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'down',
        state: 'started',
      });
      expect(stepRow(mock, migration.hash!, 2)).toEqual({
        direction: 'up',
        state: 'failed',
      });
      expect([...mock.mainRows.values()][0].state).toBe('failed');
    });

    it('failure of the final main UPDATE keeps started and never compensates', async () => {
      const mock = createStepBookkeepingMock({
        failOn: (sql, params) =>
          sql.startsWith('UPDATE `ydb_migrations`') &&
          params.state === 'applied'
            ? new Error('final update failed')
            : undefined,
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
      ];
      const migration = makeStepMigration('210-final-update', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.run([migration])).rejects.toThrow(
        'final update failed',
      );
      expect([...mock.mainRows.values()][0].state).toBe('started');
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'applied',
      });
      expect(userSqls(mock)).not.toContain('DROP TABLE `s1`');
    });

    it('bookkeeping write failure stops execution before the action (no untracked execution)', async () => {
      const mock = createStepBookkeepingMock({
        failOn: (sql, params) =>
          sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          params.step_index === 2 &&
          params.state === 'started'
            ? new Error('step started write failed')
            : undefined,
      });
      const log: string[] = [];
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', log, { upSql: 'UP s2', downSql: 'DOWN s2' }),
      ];
      const migration = makeStepMigration('211-bk-start-fail', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      const error = await runner.run([migration]).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.message).toMatch(
        /step bookkeeping could not be written[\s\S]*no further action or compensation was attempted/,
      );
      expect(error?.cause).toMatchObject({
        message: 'step started write failed',
      });
      // Step 2 was not executed and not written; step 1 was not compensated.
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'applied',
      });
      expect(stepRow(mock, migration.hash!, 2)).toBeUndefined();
      expect(userSqls(mock)).not.toContain('UP s2');
      expect(userSqls(mock)).not.toContain('DROP TABLE `s1`');
      expect([...mock.mainRows.values()][0].state).toBe('started');
    });

    it('bookkeeping write failure after DDL success stops without compensation', async () => {
      const mock = createStepBookkeepingMock({
        failOn: (sql, params) =>
          sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          params.step_index === 1 &&
          params.state === 'applied'
            ? new Error('step applied write failed')
            : undefined,
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
      ];
      const migration = makeStepMigration('212-bk-applied-fail', steps);
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.run([migration])).rejects.toThrow(
        /step bookkeeping could not be written/,
      );
      expect(userSqls(mock)).toContain('CREATE TABLE `s1` (`id` Int32)');
      expect(stepRow(mock, migration.hash!, 1)).toEqual({
        direction: 'up',
        state: 'started',
      });
      expect(userSqls(mock)).not.toContain('DROP TABLE `s1`');
      expect([...mock.mainRows.values()][0].state).toBe('started');
    });

    it('programmatic step migration without a full content hash fails before claim / DB access', async () => {
      for (const hash of [null, 'short', 'a'.repeat(63), 'Z'.repeat(64)]) {
        const mock = createStepBookkeepingMock();
        const migration = makeStepMigration(
          '213-no-hash',
          [ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`')],
          hash,
        );
        const runner = new YdbMigrationRunner(mock.executor);

        await expect(runner.run([migration])).rejects.toMatchObject({
          code: 'MIGRATION_INVALID_STEP_IDENTITY',
        });
        expect(mock.calls).toEqual([]);
      }
    });

    it('invalid (non-branded / duplicate) step declarations fail before claim', async () => {
      const mock = createStepBookkeepingMock();
      const good = ddlStep(
        's1',
        'CREATE TABLE `s1` (`id` Int32)',
        'DROP TABLE `s1`',
      );
      const fake = {
        name: 'fake',
        up: good.up,
        down: good.down,
      } as unknown as YdbMigrationStep;
      const migration = makeStepMigration('214-invalid', [good, fake]);
      const runner = new YdbMigrationRunner(mock.executor);
      await expect(runner.run([migration])).rejects.toMatchObject({
        code: 'MIGRATION_INVALID_STEP',
      });
      expect(mock.calls).toEqual([]);
    });
  });

  describe('concurrent claim', () => {
    it('a second runner sees started and does not duplicate steps or trigger compensation', async () => {
      const mock = createStepBookkeepingMock();
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const log: string[] = [];
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', log, {
          up: async ({ executor }) => {
            await gate;
            log.push('up:s2');
            await query(executor, 'UP s2');
          },
          downSql: 'DOWN s2',
        }),
      ];
      const migration = makeStepMigration('215-concurrent', steps);
      const runnerA = new YdbMigrationRunner(mock.executor);
      const runnerB = new YdbMigrationRunner(mock.executor);

      const first = runnerA.run([migration]);
      const deadline = Date.now() + 2000;
      while (
        !Array.from(mock.stepRows.values()).some(
          (row) => row.step_index === 2 && row.state === 'started',
        )
      ) {
        if (Date.now() > deadline)
          throw new Error('first runner did not reach step 2');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const secondError = await runnerB.run([migration]).then(
        () => null,
        (error: Error) => error,
      );
      expect(secondError?.message).toMatch(
        /Previous migration run did not finish[\s\S]*"215-concurrent" left in "started" state/,
      );
      // The second runner did not claim, execute a step or compensate.
      expect(mock.mainRows.size).toBe(1);
      expect(stepRowsArray(mock, migration.hash!)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'up',
          state: 'started',
        }),
      ]);
      expect(log).toEqual([]);

      release?.();
      await expect(first).resolves.toEqual(['215-concurrent']);
      expect(log).toEqual(['up:s2']);
      expect(mock.stepRows.size).toBe(2);
      expect(stepRowsArray(mock, migration.hash!)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'up',
          state: 'applied',
        }),
      ]);
      expect([...mock.mainRows.values()][0].state).toBe('applied');
    });
  });

  describe('legacy migrations with their own steps data', () => {
    it('runs as legacy (kind legacy, no step rows) and preserves the user steps property', async () => {
      const mock = createStepBookkeepingMock();
      const hash = sha256('515-legacy-steps');
      const up = jest.fn(async (executor: YdbExecutor) => {
        await query(executor, 'LEGACY UP');
      });
      const down = jest.fn(async (executor: YdbExecutor) => {
        await query(executor, 'LEGACY DOWN');
      });
      const legacy = {
        name: '515-legacy-steps',
        hash,
        steps: ['CREATE TABLE `legacy` (`id` Int32)'],
        up,
        down,
      } as unknown as YdbMigration;
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.run([legacy])).resolves.toEqual(['515-legacy-steps']);
      expect(up).toHaveBeenCalledTimes(1);
      expect(legacy.steps).toEqual(['CREATE TABLE `legacy` (`id` Int32)']);
      expect([...mock.mainRows.values()][0]).toMatchObject({
        state: 'applied',
        kind: 'legacy',
      });
      expect(mock.stepRows.size).toBe(0);
      expect(mock.stepsTableCreateCount).toBe(0);

      await expect(runner.revert([legacy])).resolves.toBe('515-legacy-steps');
      expect(down).toHaveBeenCalledTimes(1);
      expect(mock.mainRows.size).toBe(0);
      expect(mock.stepsTableCreateCount).toBe(0);
    });
  });

  describe('revert', () => {
    function appliedSetup() {
      const hash = sha256('300-revert');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '300-revert',
            hash,
            state: 'applied',
          },
        ],
        stepRows: [
          {
            migration_id: hash,
            step_index: 1,
            direction: 'up',
            state: 'applied',
            updated_at: new Date(1000),
          },
          {
            migration_id: hash,
            step_index: 2,
            direction: 'up',
            state: 'applied',
            updated_at: new Date(1000),
          },
        ],
      });
      const log: string[] = [];
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', log, { upSql: 'UP s2', downSql: 'DOWN s2' }),
      ];
      const migration = makeStepMigration('300-revert', steps, hash);
      return { mock, log, migration, hash };
    }

    it('runs down steps descending, retains down/applied rows and deletes only the main row', async () => {
      const { mock, log, migration, hash } = appliedSetup();
      const runner = new YdbMigrationRunner(mock.executor);

      const reverted = await runner.revert([migration]);

      expect(reverted).toBe('300-revert');
      expect(migration.down).not.toHaveBeenCalled();
      expect(log).toEqual(['down:s2']);
      expect(userSqls(mock)).toEqual(['DOWN s2', 'DROP TABLE `s1`']);
      expect(mock.mainRows.size).toBe(0);
      expect(mock.stepsTableCreateCount).toBe(1);
      expect(stepRowsArray(mock, hash)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'down',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'down',
          state: 'applied',
        }),
      ]);
      // Main intent marker `started` is written before any down step.
      const startedMain = mock.calls.findIndex(
        (c) =>
          c.sql.startsWith('UPDATE `ydb_migrations`') &&
          c.params.state === 'started',
      );
      const downIdx = mock.calls.findIndex((c) => c.sql === 'DOWN s2');
      expect(startedMain).toBeGreaterThanOrEqual(0);
      expect(startedMain).toBeLessThan(downIdx);
      // DML down and down/applied row share one transaction scope.
      const downApplied2 = mock.calls.find(
        (c) =>
          c.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
          c.params.step_index === 2 &&
          c.params.direction === 'down' &&
          c.params.state === 'applied',
      );
      expect(downApplied2?.scope).toBe(
        mock.calls.find((c) => c.sql === 'DOWN s2')?.scope,
      );
      expect(downApplied2?.inTransaction).toBe(true);
    });

    it('failed down step: no forward compensation, main stays started, down/failed or down/started', async () => {
      for (const [makeError, expectedState] of [
        [() => schemeError('down rejected'), 'failed'],
        [() => grpcClientError(), 'started'],
        [() => abortedSignalError(), 'started'],
      ] as const) {
        const { migration, hash } = appliedSetup();
        const failingMock = createStepBookkeepingMock({
          rows: [
            {
              id: 1,
              timestamp: 1000,
              name: '300-revert',
              hash,
              state: 'applied',
            },
          ],
          stepRows: [
            {
              migration_id: hash,
              step_index: 1,
              direction: 'up',
              state: 'applied',
              updated_at: new Date(1000),
            },
            {
              migration_id: hash,
              step_index: 2,
              direction: 'up',
              state: 'applied',
              updated_at: new Date(1000),
            },
          ],
          failOn: (sql) => (sql === 'DOWN s2' ? makeError() : undefined),
        });
        const runner = new YdbMigrationRunner(failingMock.executor);
        const error = await runner.revert([migration]).then(
          () => null,
          (e: Error) => e,
        );
        expect(error?.message).toMatch(
          /Revert of "300-revert" failed at step 2 \("s2"\)[\s\S]*no forward compensation/,
        );
        expect(stepRow(failingMock, hash, 2)).toEqual({
          direction: 'down',
          state: expectedState,
        });
        expect(stepRow(failingMock, hash, 1)).toEqual({
          direction: 'up',
          state: 'applied',
        });
        expect([...failingMock.mainRows.values()][0].state).toBe('started');
        expect(userSqls(failingMock)).not.toContain('DROP TABLE `s1`');
        // No forward `up` steps ran during revert.
        expect(userSqls(failingMock).some((sql) => sql.startsWith('UP '))).toBe(
          false,
        );
      }
    });

    it('delete failure after all down steps leaves main started and terminal step rows intact', async () => {
      const { migration, hash } = appliedSetup();
      let failDelete = false;
      // Recreate with failOn targeting DELETE.
      const failingMock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '300-revert',
            hash,
            state: 'applied',
          },
        ],
        stepRows: [
          {
            migration_id: hash,
            step_index: 1,
            direction: 'up',
            state: 'applied',
            updated_at: new Date(1000),
          },
          {
            migration_id: hash,
            step_index: 2,
            direction: 'up',
            state: 'applied',
            updated_at: new Date(1000),
          },
        ],
        failOn: (sql) => {
          if (failDelete && sql.startsWith('DELETE FROM `ydb_migrations`')) {
            return new Error('DELETE failed');
          }
          return undefined;
        },
      });
      failDelete = true;
      const runner = new YdbMigrationRunner(failingMock.executor);
      await expect(runner.revert([migration])).rejects.toThrow('DELETE failed');
      expect([...failingMock.mainRows.values()][0].state).toBe('started');
      expect(stepRowsArray(failingMock, hash)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'down',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'down',
          state: 'applied',
        }),
      ]);
    });

    it('re-applying the same content overwrites retained step PKs without duplicates', async () => {
      const { mock, migration, hash } = appliedSetup();
      const runner = new YdbMigrationRunner(mock.executor);

      const reverted = await runner.revert([migration]);
      expect(reverted).toBe('300-revert');
      expect(mock.mainRows.size).toBe(0);
      expect(mock.stepsTableCreateCount).toBe(1);

      const executed = await runner.run([migration]);
      expect(executed).toEqual(['300-revert']);
      expect(mock.mainRows.size).toBe(1);
      expect([...mock.mainRows.values()][0].state).toBe('applied');
      expect(mock.stepRows.size).toBe(2);
      expect(stepRowsArray(mock, hash)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'up',
          state: 'applied',
        }),
      ]);
    });

    it('blocks revert on any failed record before selecting the latest target', async () => {
      const hash1 = sha256('301-failed');
      const hash2 = sha256('302-next');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '301-failed',
            hash: hash1,
            state: 'failed',
          },
          {
            id: 2,
            timestamp: 2000,
            name: '302-next',
            hash: hash2,
            state: 'applied',
          },
        ],
      });
      const down1 = jest.fn(() => Promise.resolve());
      const down2 = jest.fn(() => Promise.resolve());
      const m1: YdbMigration = {
        name: '301-failed',
        hash: hash1,
        up: () => Promise.resolve(),
        down: down1,
      };
      const m2: YdbMigration = {
        name: '302-next',
        hash: hash2,
        up: () => Promise.resolve(),
        down: down2,
      };
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.revert([m1, m2])).rejects.toThrow(
        /"failed" state[\s\S]*"301-failed"/,
      );
      expect(down1).not.toHaveBeenCalled();
      expect(down2).not.toHaveBeenCalled();
    });
  });

  describe('failed state integration', () => {
    it('a failed record blocks run even for later pending migrations', async () => {
      const hash1 = sha256('400-failed');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '400-failed',
            hash: hash1,
            state: 'failed',
          },
        ],
      });
      const m1 = makeStepMigration('400-failed', [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
      ]);
      const m2 = makeStepMigration('401-pending', [
        ddlStep('s2', 'CREATE TABLE `s2` (`id` Int32)', 'DROP TABLE `s2`'),
      ]);
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.run([m1, m2])).rejects.toThrow(
        /Previous migration run did not finish[\s\S]*"400-failed" left in "failed" state/,
      );
      expect(m1.up).not.toHaveBeenCalled();
      expect(m2.up).not.toHaveBeenCalled();
      expect(userSqls(mock)).toEqual([]);
      expect(mock.mainRows.size).toBe(1);
    });

    it('computeMigrationStatuses reports failed/orphan-failed explicitly and never applied', () => {
      const hash = sha256('402');
      const failedMigration: YdbMigration = {
        name: '402-failed',
        hash,
        up: () => Promise.resolve(),
        down: () => Promise.resolve(),
      };
      const statuses = computeMigrationStatuses(
        [
          failedMigration,
          {
            name: '403-pending',
            up: () => Promise.resolve(),
            down: () => Promise.resolve(),
          },
        ],
        [
          {
            id: 1,
            timestamp: 1000,
            name: '402-failed',
            hash,
            state: 'failed',
          },
          {
            id: 2,
            timestamp: 2000,
            name: '404-orphan-failed',
            hash: sha256('404'),
            state: 'failed',
          },
        ],
      );

      expect(statuses[0]).toMatchObject({
        name: '402-failed',
        applied: false,
        failed: true,
        interrupted: false,
      });
      expect(statuses[1]).toEqual({ name: '403-pending', applied: false });
      expect(statuses[2]).toMatchObject({
        name: '404-orphan-failed',
        applied: false,
        orphan: true,
        failed: true,
      });

      const verdict = evaluateMigrationCheck(statuses);
      expect(verdict.state).toBe('failed');
      expect(verdict.ready).toBe(false);
      expect(verdict.failed).toEqual(['402-failed', '404-orphan-failed']);
      expect(verdict.pending).toEqual(['403-pending']);
      expect(verdict.appliedCount).toBe(0);
      expect(migrationStateExitCode(verdict.state)).toBe(2);
    });
  });

  describe('repair', () => {
    it('markMigrationApplied on a step migration runs no callbacks and upserts every step up/applied', async () => {
      const hash = sha256('500-repair');
      const callbacks = jest.fn(() => Promise.resolve());
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '500-repair',
            hash,
            state: 'failed',
          },
        ],
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', [], { up: callbacks, down: callbacks }),
      ];
      const migration = makeStepMigration('500-repair', steps, hash);
      const runner = new YdbMigrationRunner(mock.executor);

      await runner.markMigrationApplied(migration);

      expect(callbacks).not.toHaveBeenCalled();
      expect(migration.up).not.toHaveBeenCalled();
      expect(migration.down).not.toHaveBeenCalled();
      expect([...mock.mainRows.values()][0].state).toBe('applied');
      expect(mock.stepsTableCreateCount).toBe(1);
      expect(stepRowsArray(mock, hash)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'up',
          state: 'applied',
        }),
      ]);
      expect(userSqls(mock)).toEqual([]);
      expect([...mock.mainRows.values()][0]).toMatchObject({
        state: 'applied',
        kind: 'step',
      });
    });

    it('crash between claim and first step row: kind=step repair requires the file and writes all step rows atomically', async () => {
      const hash = sha256('500b-crash-window');
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', [], {
          up: jest.fn(() => Promise.resolve()),
          down: jest.fn(() => Promise.resolve()),
        }),
      ];
      const migration = makeStepMigration('500b-crash-window', steps, hash);

      for (const direction of ['as-applied', 'as-reverted'] as const) {
        const mock = createStepBookkeepingMock({
          rows: [
            {
              id: 1,
              timestamp: 1000,
              name: '500b-crash-window',
              hash,
              state: 'started',
              kind: 'step',
            },
          ],
        });
        const runner = new YdbMigrationRunner(mock.executor);

        // String target without declared steps must refuse before any write
        // even when zero step rows exist (kind persisted at claim time).
        const stepCall =
          direction === 'as-applied'
            ? runner.markMigrationApplied(hash)
            : runner.removeMigrationRecord(hash);
        const refusal = await stepCall.then(
          () => null,
          (error: Error) => error,
        );
        expect(refusal?.message).toMatch(
          /bookkeeping kind=step; no step rows yet/,
        );
        expect(refusal?.message).toMatch(
          /requires the migration file with declared steps/,
        );
        expect([...mock.mainRows.values()][0].state).toBe('started');
        expect(mock.stepsTableCreateCount).toBe(0);
        expect(mock.stepRows.size).toBe(0);

        if (direction === 'as-applied') {
          await runner.markMigrationApplied(migration);
          expect([...mock.mainRows.values()][0]).toMatchObject({
            state: 'applied',
            kind: 'step',
          });
          expect(stepRowsArray(mock, hash)).toEqual([
            expect.objectContaining({
              stepIndex: 1,
              direction: 'up',
              state: 'applied',
            }),
            expect.objectContaining({
              stepIndex: 2,
              direction: 'up',
              state: 'applied',
            }),
          ]);
        } else {
          await runner.removeMigrationRecord(migration);
          expect(mock.mainRows.size).toBe(0);
          expect(stepRowsArray(mock, hash)).toEqual([
            expect.objectContaining({
              stepIndex: 1,
              direction: 'down',
              state: 'applied',
            }),
            expect.objectContaining({
              stepIndex: 2,
              direction: 'down',
              state: 'applied',
            }),
          ]);
        }
        // Step rows + main-row transition committed in one transaction.
        expect(mock.transactionEvents.map((e) => e.type)).toEqual([
          'begin',
          'commit',
        ]);
      }
    });

    it('step repair is atomic: failure midway leaves no partial bookkeeping and retry succeeds', async () => {
      const hash = sha256('511-atomic');
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        ddlStep('s2', 'CREATE TABLE `s2` (`id` Int32)', 'DROP TABLE `s2`'),
        ddlStep('s3', 'CREATE TABLE `s3` (`id` Int32)', 'DROP TABLE `s3`'),
      ];
      const migration = makeStepMigration('511-atomic', steps, hash);

      for (const direction of ['as-applied', 'as-reverted'] as const) {
        let failMidway = true;
        const mock = createStepBookkeepingMock({
          rows: [
            {
              id: 1,
              timestamp: 1000,
              name: '511-atomic',
              hash,
              state: 'failed',
              kind: 'step',
            },
          ],
          failOn: (sql, params) =>
            failMidway &&
            sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
            params.step_index === 2
              ? schemeError('crash during repair')
              : undefined,
        });
        const runner = new YdbMigrationRunner(mock.executor);

        const error =
          direction === 'as-applied'
            ? await runner.markMigrationApplied(migration).then(
                () => null,
                (e: Error) => e,
              )
            : await runner.removeMigrationRecord(migration).then(
                () => null,
                (e: Error) => e,
              );

        expect(error?.message).toMatch(
          /Repair of migration "511-atomic" failed: the bookkeeping transaction did not commit[\s\S]*no partial step\/main-row repair is visible and nothing was changed[\s\S]*retry migration:repair/,
        );
        expect(error?.message).not.toMatch(
          /outcome of the bookkeeping transaction is unknown/,
        );
        expect(error?.cause).toMatchObject({
          code: StatusIds_StatusCode.SCHEME_ERROR,
        });
        // Half-written step 1 + main-row change were rolled back together.
        expect([...mock.mainRows.values()][0]).toMatchObject({
          state: 'failed',
          kind: 'step',
        });
        expect(mock.mainRows.size).toBe(1);
        expect(mock.stepRows.size).toBe(0);
        expect(mock.transactionEvents.map((event) => event.type)).toEqual([
          'begin',
          'rollback',
        ]);

        failMidway = false;
        if (direction === 'as-applied') {
          await runner.markMigrationApplied(migration);
          expect([...mock.mainRows.values()][0]).toMatchObject({
            state: 'applied',
            kind: 'step',
          });
          expect(stepRowsArray(mock, hash)).toEqual([
            expect.objectContaining({
              stepIndex: 1,
              direction: 'up',
              state: 'applied',
            }),
            expect.objectContaining({
              stepIndex: 2,
              direction: 'up',
              state: 'applied',
            }),
            expect.objectContaining({
              stepIndex: 3,
              direction: 'up',
              state: 'applied',
            }),
          ]);
        } else {
          await runner.removeMigrationRecord(migration);
          expect(mock.mainRows.size).toBe(0);
          expect(stepRowsArray(mock, hash)).toEqual([
            expect.objectContaining({
              stepIndex: 1,
              direction: 'down',
              state: 'applied',
            }),
            expect.objectContaining({
              stepIndex: 2,
              direction: 'down',
              state: 'applied',
            }),
            expect.objectContaining({
              stepIndex: 3,
              direction: 'down',
              state: 'applied',
            }),
          ]);
        }
        // All successful repair step upserts and the main-row write share
        // one transaction scope; the failed first attempt used another one.
        const lastCommit = [...mock.transactionEvents]
          .reverse()
          .find((event) => event.type === 'commit');
        expect(lastCommit).toBeDefined();
        const finalRepairCalls = mock.calls.filter(
          (call) =>
            call.scope === lastCommit?.label &&
            call.inTransaction &&
            ((call.sql.startsWith('UPSERT INTO `ydb_migration_steps`') &&
              call.params.state === 'applied') ||
              ((call.sql.startsWith('UPDATE `ydb_migrations`') ||
                call.sql.startsWith('DELETE FROM `ydb_migrations`')) &&
                call.sql.includes('$id'))),
        );
        expect(finalRepairCalls).toHaveLength(4);
      }
    });

    it('repair reports an indeterminate outcome for raw commit transport errors and leaves no partial rows', async () => {
      const hash = sha256('512-repair-indeterminate');
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        ddlStep('s2', 'CREATE TABLE `s2` (`id` Int32)', 'DROP TABLE `s2`'),
      ];
      const migration = makeStepMigration(
        '512-repair-indeterminate',
        steps,
        hash,
      );

      for (const direction of ['as-applied', 'as-reverted'] as const) {
        const mock = createStepBookkeepingMock({
          rows: [
            {
              id: 1,
              timestamp: 1000,
              name: '512-repair-indeterminate',
              hash,
              state: 'failed',
              kind: 'step',
            },
          ],
        });
        const commitTransportError = grpcClientError();
        mock.failNextCommit(commitTransportError);
        const runner = new YdbMigrationRunner(mock.executor);

        const error =
          direction === 'as-applied'
            ? await runner.markMigrationApplied(migration).then(
                () => null,
                (e: Error) => e,
              )
            : await runner.removeMigrationRecord(migration).then(
                () => null,
                (e: Error) => e,
              );

        expect(error?.message).toMatch(
          /Repair of migration "512-repair-indeterminate" failed: the outcome of the bookkeeping transaction is unknown \(indeterminate\)[\s\S]*may have committed or rolled back, though never partially[\s\S]*Inspect the bookkeeping record and step rows before retrying migration:repair/,
        );
        expect(error?.message).not.toMatch(
          /did not commit|nothing was changed/,
        );
        expect(error?.cause).toBe(commitTransportError);
        // No partial repair rows were left behind.
        expect([...mock.mainRows.values()][0]).toMatchObject({
          state: 'failed',
          kind: 'step',
        });
        expect(mock.mainRows.size).toBe(1);
        expect(mock.stepRows.size).toBe(0);
        expect(mock.transactionEvents.map((event) => event.type)).toEqual([
          'begin',
          'rollback',
        ]);
      }
    });

    it('removeMigrationRecord on a step migration deletes only main row and upserts steps down/applied', async () => {
      const hash = sha256('501-repair');
      const callbacks = jest.fn(() => Promise.resolve());
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '501-repair',
            hash,
            state: 'failed',
          },
        ],
        stepRows: [
          {
            migration_id: hash,
            step_index: 1,
            direction: 'up',
            state: 'failed',
            updated_at: new Date(1000),
          },
          {
            migration_id: hash,
            step_index: 2,
            direction: 'up',
            state: 'started',
            updated_at: new Date(1000),
          },
        ],
      });
      const steps = [
        ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
        txStep('s2', [], { up: callbacks, down: callbacks }),
      ];
      const migration = makeStepMigration('501-repair', steps, hash);
      const runner = new YdbMigrationRunner(mock.executor);

      await runner.removeMigrationRecord(migration);

      expect(callbacks).not.toHaveBeenCalled();
      expect(mock.mainRows.size).toBe(0);
      expect(mock.stepRows.size).toBe(2);
      expect(stepRowsArray(mock, hash)).toEqual([
        expect.objectContaining({
          stepIndex: 1,
          direction: 'down',
          state: 'applied',
        }),
        expect.objectContaining({
          stepIndex: 2,
          direction: 'down',
          state: 'applied',
        }),
      ]);
      expect(userSqls(mock)).toEqual([]);
    });

    it('kind=step string repair refuses with a probe-failure note when step-table inspection fails (no writes)', async () => {
      const hash = sha256('513-probe-fail');
      for (const direction of ['as-applied', 'as-reverted'] as const) {
        const probeError = unavailableError();
        const mock = createStepBookkeepingMock({
          rows: [
            {
              id: 1,
              timestamp: 1000,
              name: '513-probe-fail',
              hash,
              state: 'failed',
              kind: 'step',
            },
          ],
          stepsSelectError: probeError,
        });
        const runner = new YdbMigrationRunner(mock.executor);

        const repair =
          direction === 'as-applied'
            ? runner.markMigrationApplied(hash)
            : runner.removeMigrationRecord(hash);
        const error = await repair.then(
          () => null,
          (caught: unknown) => caught,
        );

        expect(error).toBeInstanceOf(YdbMigrationError);
        expect(error).toMatchObject({ code: 'MIGRATION_INVALID_STEP' });
        expect((error as Error).message).toMatch(
          /bookkeeping kind=step; step rows could not be inspected in ydb_migration_steps/,
        );
        expect((error as Error).message).toMatch(
          /requires the migration file with declared steps/,
        );
        // The probe actually ran against the steps table and failed (not a
        // short-circuited missing-table path).
        expect(
          mock.calls.some((call) =>
            call.sql.startsWith('SELECT `migration_id`'),
          ),
        ).toBe(true);
        // No bookkeeping mutation/writes occurred.
        expect(mock.mainRows.size).toBe(1);
        expect([...mock.mainRows.values()][0]).toMatchObject({
          state: 'failed',
          kind: 'step',
        });
        expect(mock.stepRows.size).toBe(0);
        expect(mock.stepsTableCreateCount).toBe(0);
        expect(
          mock.calls.some(
            (call) =>
              call.sql.startsWith('UPDATE `ydb_migrations`') ||
              call.sql.startsWith('DELETE FROM `ydb_migrations`') ||
              call.sql.startsWith('INSERT INTO `ydb_migrations`') ||
              call.sql.startsWith('UPSERT INTO `ydb_migration_steps`') ||
              call.sql.startsWith(
                'CREATE TABLE IF NOT EXISTS `ydb_migration_steps`',
              ),
          ),
        ).toBe(false);
      }
    });

    it('step repair without the declared migration object fails before any write when step rows exist', async () => {
      const hash = sha256('502-missing');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '502-missing',
            hash,
            state: 'failed',
            kind: 'step',
          },
        ],
        stepRows: [
          {
            migration_id: hash,
            step_index: 1,
            direction: 'up',
            state: 'applied',
            updated_at: new Date(1000),
          },
        ],
      });
      const describeTable = jest.fn((tableName: string): Promise<any> => {
        if (tableName === 'ydb_migration_steps') {
          return Promise.resolve({
            columns: new Map([
              ['migration_id', 4 as never],
              ['step_index', 3 as never],
              ['direction', 4 as never],
              ['state', 4 as never],
              ['updated_at', 3 as never],
            ]),
            primaryKey: ['migration_id', 'step_index'],
            indexes: [],
          });
        }
        return Promise.resolve({
          columns: new Map([
            ['id', 3 as never],
            ['timestamp', 3 as never],
            ['name', 4 as never],
            ['hash', 4 as never],
            ['state', 4 as never],
          ]),
          primaryKey: ['id'],
          indexes: [],
        });
      });
      const runner = new YdbMigrationRunner(
        mock.executor,
        undefined,
        describeTable,
      );

      await expect(runner.markMigrationApplied(hash)).rejects.toThrow(
        /bookkeeping kind=step; step rows present in ydb_migration_steps[\s\S]*requires the migration file with declared steps/,
      );
      expect([...mock.mainRows.values()][0].state).toBe('failed');
      expect(mock.stepsTableCreateCount).toBe(0);
      expect(
        mock.calls.some(
          (c) =>
            c.sql.startsWith('UPSERT') ||
            (c.sql.startsWith('UPDATE') &&
              c.sql.includes('`ydb_migrations`')) ||
            c.sql.startsWith('DELETE'),
        ),
      ).toBe(false);

      await expect(runner.removeMigrationRecord(hash)).rejects.toThrow(
        /requires the migration file with declared steps/,
      );
      expect(mock.mainRows.size).toBe(1);
      expect(mock.stepRows.size).toBe(1);
    });

    it('string repair without driver/seam fails closed when step rows exist (read-only probe, no writes)', async () => {
      const hash = sha256('506-nodriver');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '506-nodriver',
            hash,
            state: 'failed',
          },
        ],
        stepRows: [
          {
            migration_id: hash,
            step_index: 1,
            direction: 'up',
            state: 'applied',
            updated_at: new Date(1000),
          },
        ],
      });
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(runner.markMigrationApplied(hash)).rejects.toThrow(
        /requires the migration file with declared steps/,
      );
      expect([...mock.mainRows.values()][0].state).toBe('failed');
      expect(mock.stepRows.size).toBe(1);
      expect(mock.stepRows.get(`${hash}:1`)?.state).toBe('applied');
      expect(
        mock.calls.some(
          (call) =>
            call.sql.startsWith('UPDATE `ydb_migrations`') ||
            call.sql.startsWith('DELETE FROM `ydb_migrations`') ||
            call.sql.startsWith('UPSERT INTO `ydb_migration_steps`') ||
            call.sql.startsWith(
              'CREATE TABLE IF NOT EXISTS `ydb_migration_steps`',
            ),
        ),
      ).toBe(false);
      expect(mock.stepsTableCreateCount).toBe(0);

      await expect(
        runner.removeMigrationRecord('506-nodriver'),
      ).rejects.toThrow(/requires the migration file with declared steps/);
      expect(mock.mainRows.size).toBe(1);
      expect(mock.stepRows.size).toBe(1);
      expect(
        mock.calls.some(
          (call) =>
            call.sql.startsWith('UPDATE `ydb_migrations`') ||
            call.sql.startsWith('DELETE FROM `ydb_migrations`') ||
            call.sql.startsWith('UPSERT INTO `ydb_migration_steps`') ||
            call.sql.startsWith(
              'CREATE TABLE IF NOT EXISTS `ydb_migration_steps`',
            ),
        ),
      ).toBe(false);
    });

    it('string repair without driver/seam works when the probe proves steps table absent (no DDL)', async () => {
      const hash = sha256('507-absent');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '507-absent',
            hash,
            state: 'started',
          },
        ],
        stepsSelectError: ydbStatusError(
          StatusIds_StatusCode.SCHEME_ERROR,
          "path '/local/ydb_migration_steps' does not exist",
        ),
      });
      const runner = new YdbMigrationRunner(mock.executor);

      await runner.markMigrationApplied('507-absent');
      expect([...mock.mainRows.values()][0].state).toBe('applied');

      mock.mainRows.set('1', {
        id: '1',
        timestamp: 1000,
        name: '507-absent',
        hash,
        state: 'failed',
      });
      await runner.removeMigrationRecord(hash);
      expect(mock.mainRows.size).toBe(0);
      expect(mock.stepRows.size).toBe(0);
      expect(mock.stepsTableCreateCount).toBe(0);
      expect(
        mock.calls.some(
          (call) =>
            call.sql.startsWith(
              'CREATE TABLE IF NOT EXISTS `ydb_migration_steps`',
            ) || call.sql.startsWith('UPSERT INTO `ydb_migration_steps`'),
        ),
      ).toBe(false);
      // The probe was read-only SELECT(s) against the steps table.
      expect(
        mock.calls.some((call) => call.sql.startsWith('SELECT `migration_id`')),
      ).toBe(true);
    });

    it('string repair without driver/seam rethrows non-missing-table probe errors and writes nothing', async () => {
      const hash = sha256('508-probe-error');
      const probeError = unavailableError();
      for (const direction of ['as-applied', 'as-reverted'] as const) {
        const mock = createStepBookkeepingMock({
          rows: [
            {
              id: 1,
              timestamp: 1000,
              name: '508-probe-error',
              hash,
              state: 'failed',
            },
          ],
          stepsSelectError: probeError,
        });
        const runner = new YdbMigrationRunner(mock.executor);

        const promise =
          direction === 'as-applied'
            ? runner.markMigrationApplied('508-probe-error')
            : runner.removeMigrationRecord('508-probe-error');
        const error = await promise.then(
          () => null,
          (caught: Error) => caught,
        );
        expect(error?.message).toMatch(
          /Cannot inspect ydb_migration_steps[\s\S]*read-only probe failed[\s\S]*No bookkeeping was modified/,
        );
        expect(error?.cause).toBe(probeError);
        expect([...mock.mainRows.values()][0].state).toBe('failed');
        expect(mock.mainRows.size).toBe(1);
        expect(mock.stepRows.size).toBe(0);
        expect(mock.stepsTableCreateCount).toBe(0);
        expect(
          mock.calls.some(
            (call) =>
              call.sql.startsWith('UPDATE `ydb_migrations`') ||
              call.sql.startsWith('DELETE FROM `ydb_migrations`') ||
              call.sql.startsWith('UPSERT INTO `ydb_migration_steps`') ||
              call.sql.startsWith(
                'CREATE TABLE IF NOT EXISTS `ydb_migration_steps`',
              ),
          ),
        ).toBe(false);
      }
    });

    it('step repair rejects a mismatched content hash before writes', async () => {
      const hash = sha256('503-old');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '503-changed',
            hash,
            state: 'failed',
          },
        ],
      });
      const migration = makeStepMigration(
        '503-changed',
        [ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`')],
        sha256('503-changed'),
      );
      const runner = new YdbMigrationRunner(mock.executor);

      await expect(
        runner.markMigrationApplied(migration),
      ).rejects.toMatchObject({ code: 'MIGRATION_INVALID_STEP_IDENTITY' });
      expect(mock.stepsTableCreateCount).toBe(0);
      expect(mock.calls.some((c) => c.sql.startsWith('UPSERT'))).toBe(false);
      expect([...mock.mainRows.values()][0].state).toBe('failed');
    });

    it('legacy-only run/revert/repair never creates the steps table or step rows', async () => {
      const hash = sha256('504-legacy');
      const mock = createStepBookkeepingMock({
        rows: [
          {
            id: 1,
            timestamp: 1000,
            name: '504-legacy',
            hash,
            state: 'applied',
          },
        ],
      });
      const up = jest.fn(async (executor: YdbExecutor) => {
        await query(executor, 'LEGACY UP');
      });
      const down = jest.fn(async (executor: YdbExecutor) => {
        await query(executor, 'LEGACY DOWN');
      });
      const legacy: YdbMigration = {
        name: '504-legacy',
        hash,
        up,
        down,
      };
      const runner = new YdbMigrationRunner(mock.executor);

      await runner.revert([legacy]);
      expect(down).toHaveBeenCalledTimes(1);
      await runner.run([legacy]);
      expect(up).toHaveBeenCalledTimes(1);
      // legacy repair operations
      const failedHash = sha256('505-legacy-repair');
      mock.mainRows.set('2', {
        id: '2',
        timestamp: 2000,
        name: '505-legacy-repair',
        hash: failedHash,
        state: 'started',
      });
      await runner.markMigrationApplied('505-legacy-repair');
      await runner.removeMigrationRecord('505-legacy-repair');

      expect(mock.stepsTableCreateCount).toBe(0);
      expect(mock.stepRows.size).toBe(0);
      expect(
        mock.calls.some(
          (c) =>
            c.sql.startsWith(
              'CREATE TABLE IF NOT EXISTS `ydb_migration_steps`',
            ) || c.sql.startsWith('UPSERT INTO `ydb_migration_steps`'),
        ),
      ).toBe(false);
    });
  });
});
