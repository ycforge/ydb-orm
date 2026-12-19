import { describe, expect, it } from '@jest/globals';
import { createScriptedExecutor } from '../../test/helpers/ydb-mock.js';
import {
  createGuardedTransactionExecutor,
  ddl,
  isMigrationStep,
  isMigrationStepAction,
  runStepActionsSequentially,
  step,
  tx,
  validateMigrationSteps,
} from './migration-steps.js';
import { YdbMigrationError } from './migration-errors.js';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof YdbMigrationError ? error.code : 'NOT_DOMAIN';
  }
}

describe('micro-step DSL (#313)', () => {
  it('creates branded immutable step and action objects', () => {
    const up = ddl('CREATE TABLE `t` (`id` Int32)');
    const down = ddl('DROP TABLE `t`');
    const descriptor = step('create-t', { up, down });

    expect(isMigrationStep(descriptor)).toBe(true);
    expect(isMigrationStepAction(up)).toBe(true);
    expect(isMigrationStepAction(down)).toBe(true);
    expect(isMigrationStepAction(descriptor)).toBe(false);
    expect(Object.isFrozen(descriptor)).toBe(true);
    expect(Object.isFrozen(up)).toBe(true);
    expect(descriptor).toMatchObject({ name: 'create-t', up, down });
    // Brand is module-private: structural look-alikes are rejected.
    expect(isMigrationStep({ name: 'x', up, down })).toBe(false);
  });

  it('rejects malformed step definitions synchronously', () => {
    expect(
      codeOf(() =>
        step('', { up: ddl('DROP TABLE `t`'), down: ddl('DROP TABLE `t`') }),
      ),
    ).toBe('MIGRATION_INVALID_STEP');
    expect(
      codeOf(() =>
        step('   ', { up: ddl('DROP TABLE `t`'), down: ddl('DROP TABLE `t`') }),
      ),
    ).toBe('MIGRATION_INVALID_STEP');
    const okAction = ddl('DROP TABLE `t`');
    expect(
      codeOf(() =>
        step('x', {
          up: { kind: 'ddl', sql: 'DROP TABLE `t`', force: false } as any,
          down: okAction,
        }),
      ),
    ).toBe('MIGRATION_INVALID_STEP');
    expect(
      codeOf(() => step('x', { up: (async () => {}) as any, down: okAction })),
    ).toBe('MIGRATION_INVALID_STEP');
    expect(codeOf(() => tx(null as any))).toBe('MIGRATION_INVALID_STEP');
  });

  it('validates a step list: non-empty, branded, unique names', () => {
    const a = step('a', {
      up: ddl('DROP TABLE `a`'),
      down: ddl('DROP TABLE `a`'),
    });
    const b = step('b', {
      up: ddl('DROP TABLE `b`'),
      down: ddl('DROP TABLE `b`'),
    });
    expect(validateMigrationSteps([a, b])).toEqual([a, b]);
    expect(codeOf(() => validateMigrationSteps([]))).toBe(
      'MIGRATION_INVALID_STEPS',
    );
    expect(codeOf(() => validateMigrationSteps(null))).toBe(
      'MIGRATION_INVALID_STEPS',
    );
    expect(
      codeOf(() =>
        validateMigrationSteps([{ name: 'fake', up: a.up, down: a.down }]),
      ),
    ).toBe('MIGRATION_INVALID_STEP');
    expect(codeOf(() => validateMigrationSteps([a, a]))).toBe(
      'MIGRATION_INVALID_STEPS',
    );
  });

  it('ddl captures sql/force by value and validates immediately', () => {
    const opts = { force: true };
    const action = ddl('SELECT 1; SELECT 2', opts);
    opts.force = false;
    expect(action.force).toBe(true);
    expect(action.sql).toBe('SELECT 1; SELECT 2');
    expect(codeOf(() => ddl('   '))).toBe('MIGRATION_DDL_EMPTY');
    expect(codeOf(() => ddl('   ', { force: true }))).toBe(
      'MIGRATION_DDL_EMPTY',
    );
  });

  it('guarded transaction executor throws MIGRATION_NESTED_TRANSACTION', async () => {
    const executed: string[] = [];
    const trx: any = (strings: TemplateStringsArray) => {
      executed.push(strings[0]);
      return Promise.resolve([[]]);
    };
    const guarded = createGuardedTransactionExecutor(trx);
    await guarded(['SELECT 1'] as unknown as TemplateStringsArray);
    expect(executed).toEqual(['SELECT 1']);
    expect(() => guarded.transaction()).toThrow();
    expect(codeOf(() => guarded.transaction())).toBe(
      'MIGRATION_NESTED_TRANSACTION',
    );
  });

  it('tx callback receives guarded executor + signal and cannot nest transactions', async () => {
    const db = createScriptedExecutor();
    db.expect('INSERT INTO `users`').inTransaction().returnsRows();
    const action = tx(async ({ executor, signal }) => {
      await executor([
        'INSERT INTO `users`',
      ] as unknown as TemplateStringsArray);
      expect(signal).toBeUndefined();
      expect(codeOf(() => executor.transaction())).toBe(
        'MIGRATION_NESTED_TRANSACTION',
      );
    });

    await runStepActionsSequentially(
      db.executor,
      [
        step('dml', {
          up: action,
          down: tx(async () => {}),
        }),
      ],
      'up',
    );

    db.assertComplete();
    expect(db.transactionOptions).toEqual([
      { isolation: 'serializableReadWrite', idempotent: false },
    ]);
    expect(db.transactionEvents.map((e) => e.type)).toEqual([
      'begin',
      'commit',
    ]);
    const insert = db.calls.find((c) => c.sql.includes('INSERT INTO `users`'));
    expect(insert?.scope).toBe('db-trx-1');
  });

  it('force ddl runs verbatim as one executor call outside a transaction', async () => {
    const sql = 'SELECT 1; SELECT 2';
    const db = createScriptedExecutor();
    db.expect(sql).outsideTransaction();
    const steps = [
      step('forced', {
        up: ddl(sql, { force: true }),
        down: ddl('DROP TABLE `t`'),
      }),
    ];
    await runStepActionsSequentially(db.executor, steps, 'up');
    db.assertComplete();
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0]).toMatchObject({ sql, scope: 'base' });
    expect(db.transactionEvents).toEqual([]);
  });

  it('standalone sequential engine runs down steps in reverse order', async () => {
    const steps = [
      step('a', {
        up: ddl('CREATE TABLE `a` (`id` Int32)'),
        down: ddl('DROP TABLE `a`'),
      }),
      step('b', {
        up: ddl('CREATE TABLE `b` (`id` Int32)'),
        down: ddl('DROP TABLE `b`'),
      }),
    ];
    const customDb = createScriptedExecutor();
    customDb.expect('DROP TABLE `b`').outsideTransaction();
    customDb.expect('DROP TABLE `a`').outsideTransaction();
    await runStepActionsSequentially(customDb.executor, steps, 'down');
    customDb.assertComplete();
    expect(customDb.calls.map((c) => c.sql)).toEqual([
      'DROP TABLE `b`',
      'DROP TABLE `a`',
    ]);
  });
});
