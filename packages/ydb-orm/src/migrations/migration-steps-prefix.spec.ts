import { createHash } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import type { YdbExecutor } from '../core/interfaces.js';
import { resolveRepairTarget } from '../cli/migration-repair.js';
import {
  createStepBookkeepingMock,
  type StepBookkeepingMock,
} from '../../test/helpers/step-bookkeeping-mock.js';
import { schemeError } from '../../test/helpers/ydb-responses.js';
import { ddl, step, tx, type YdbMigrationStep } from './migration-steps.js';
import { YdbMigrationRunner } from './migration-runner.js';
import type { YdbMigration } from './migration.interface.js';

const PREFIX = 'billing_';
const MIGRATIONS = 'billing_ydb_migrations';
const STEPS = 'billing_ydb_migration_steps';

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const query = (executor: YdbExecutor, sql: string) =>
  executor([sql] as unknown as TemplateStringsArray);

type StepMigrationFixture = Omit<YdbMigration, 'up' | 'down' | 'hash'> & {
  hash: string;
  up: jest.Mock<(...args: any[]) => Promise<void>>;
  down: jest.Mock<(...args: any[]) => Promise<void>>;
};

function makeStepMigration(
  name: string,
  steps: readonly YdbMigrationStep[],
  hash: string = sha256(name),
): StepMigrationFixture {
  return {
    name,
    hash,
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
  opts: { upSql?: string; downSql?: string } = {},
): YdbMigrationStep {
  const action = (direction: 'up' | 'down') =>
    tx(async (ctx) => {
      const sql =
        direction === 'up'
          ? (opts.upSql ?? `UP ${name}`)
          : (opts.downSql ?? `DOWN ${name}`);
      log.push(`${direction}:${name}`);
      await query(ctx.executor, sql);
    });
  return step(name, { up: action('up'), down: action('down') });
}

function expectOnlyPrefixedBookkeeping(mock: StepBookkeepingMock): void {
  expect(
    mock.calls.every(
      (call) =>
        !call.sql.includes('`ydb_migrations`') &&
        !call.sql.includes('`ydb_migration_steps`'),
    ),
  ).toBe(true);
  expect(
    mock.calls.some((call) => call.sql.includes(`\`${MIGRATIONS}\``)),
  ).toBe(true);
  expect(mock.calls.some((call) => call.sql.includes(`\`${STEPS}\``))).toBe(
    true,
  );
}

describe('prefixed micro-step migrations (#315, #313)', () => {
  it('runs and reverts a step migration using only prefixed bookkeeping tables', async () => {
    const mock = createStepBookkeepingMock({ prefix: PREFIX });
    const log: string[] = [];
    const steps = [
      ddlStep('create-t', 'CREATE TABLE `t` (`id` Int32)', 'DROP TABLE `t`'),
      txStep('insert', log, { upSql: 'INSERT A', downSql: 'DELETE A' }),
    ];
    const migration = makeStepMigration('100-prefixed', steps);
    const runner = new YdbMigrationRunner(mock.executor, undefined, undefined, {
      prefix: PREFIX,
    });

    expect(await runner.run([migration])).toEqual(['100-prefixed']);
    expect(log).toEqual(['up:insert']);
    expect(mock.stepsTableCreated).toBe(true);
    expect(mock.stepsTableCreateCount).toBe(1);
    const main = [...mock.mainRows.values()][0];
    expect(main).toMatchObject({ state: 'applied', kind: 'step' });
    expect(await runner.getStepRecords(migration.hash)).toEqual([
      {
        migrationId: migration.hash,
        stepIndex: 1,
        direction: 'up',
        state: 'applied',
        updatedAt: expect.any(Date),
      },
      {
        migrationId: migration.hash,
        stepIndex: 2,
        direction: 'up',
        state: 'applied',
        updatedAt: expect.any(Date),
      },
    ]);

    expect(await runner.revert([migration])).toBe('100-prefixed');
    expect(log).toEqual(['up:insert', 'down:insert']);
    expect(mock.mainRows.size).toBe(0);
    expect(
      (await runner.getStepRecords(migration.hash)).map((row) => [
        row.stepIndex,
        row.direction,
        row.state,
      ]),
    ).toEqual([
      [1, 'down', 'applied'],
      [2, 'down', 'applied'],
    ]);
    expectOnlyPrefixedBookkeeping(mock);
  });

  it('compensates a failed prefixed step and reports the physical step table', async () => {
    const failError = schemeError('bad table');
    const mock = createStepBookkeepingMock({
      prefix: PREFIX,
      failOn: (sql) => (sql.includes('`bad`') ? failError : undefined),
    });
    const steps = [
      ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
      ddlStep('s2', 'CREATE TABLE `bad` (`id` Int32)', 'DROP TABLE `bad`'),
    ];
    const migration = makeStepMigration('200-prefixed-fail', steps);
    const runner = new YdbMigrationRunner(mock.executor, undefined, undefined, {
      prefix: PREFIX,
    });

    const error = await runner.run([migration]).then(
      () => null,
      (caught: Error) => caught,
    );

    expect(error?.message).toMatch(/failed at step 2 \("s2"\)/);
    expect(error?.message).toContain(
      `inspect the step bookkeeping rows in ${STEPS}`,
    );
    expect(error?.message).not.toContain(
      'inspect the step bookkeeping rows in ydb_migration_steps',
    );
    expect(
      (await runner.getStepRecords(migration.hash)).map((row) => [
        row.stepIndex,
        row.direction,
        row.state,
      ]),
    ).toEqual([
      [1, 'down', 'applied'],
      [2, 'up', 'failed'],
    ]);
    expect([...mock.mainRows.values()][0].state).toBe('failed');
    expectOnlyPrefixedBookkeeping(mock);
  });

  it('uses the prefixed step table in revert failure hints', async () => {
    let failDown = false;
    const mock = createStepBookkeepingMock({
      prefix: PREFIX,
      failOn: (sql) =>
        failDown && sql === 'DROP TABLE `s1`'
          ? schemeError('drop failed')
          : undefined,
    });
    const migration = makeStepMigration('201-prefixed-revert-fail', [
      ddlStep('s1', 'CREATE TABLE `s1` (`id` Int32)', 'DROP TABLE `s1`'),
    ]);
    const runner = new YdbMigrationRunner(mock.executor, undefined, undefined, {
      prefix: PREFIX,
    });
    await runner.run([migration]);
    failDown = true;

    const error = await runner.revert([migration]).then(
      () => null,
      (caught: Error) => caught,
    );

    expect(error?.message).toMatch(
      /Revert of "201-prefixed-revert-fail" failed at step 1/,
    );
    expect(error?.message).toContain(
      `inspect the step bookkeeping rows in ${STEPS}`,
    );
    expect(error?.message).not.toContain(
      'inspect the step bookkeeping rows in ydb_migration_steps',
    );
    expect(
      (await runner.getStepRecords(migration.hash)).map((row) => [
        row.stepIndex,
        row.direction,
        row.state,
      ]),
    ).toEqual([[1, 'down', 'failed']]);
    expect([...mock.mainRows.values()][0].state).toBe('started');
    expectOnlyPrefixedBookkeeping(mock);
  });

  it('repairs a prefixed kind=step crash-window record with zero step rows by hash', async () => {
    const hash = sha256('crash-window');
    const record = {
      id: 7,
      timestamp: 1000,
      name: '300-prefixed-crash',
      hash,
      state: 'started',
      kind: 'step' as const,
    };
    const mock = createStepBookkeepingMock({
      prefix: PREFIX,
      rows: [record],
    });
    const migration = makeStepMigration(
      '9999-RenamedFile',
      [ddlStep('create', 'CREATE TABLE `t` (`id` Int64)', 'DROP TABLE `t`')],
      hash,
    );
    const runner = new YdbMigrationRunner(mock.executor, undefined, undefined, {
      prefix: PREFIX,
    });
    const loadMigrations = jest.fn(() => Promise.resolve([migration]));

    expect(mock.stepRows.size).toBe(0);
    const appliedTarget = await resolveRepairTarget(
      runner,
      './migrations',
      '300-prefixed-crash',
      { loadMigrations, pathExists: () => true },
    );
    expect(appliedTarget).toBe(migration);
    expect(loadMigrations).toHaveBeenCalledTimes(1);

    await runner.markMigrationApplied(appliedTarget);
    expect(mock.mainRows.get('7')).toMatchObject({
      state: 'applied',
      kind: 'step',
    });
    expect(
      (await runner.getStepRecords(hash)).map((row) => [
        row.stepIndex,
        row.direction,
        row.state,
      ]),
    ).toEqual([[1, 'up', 'applied']]);

    const revertedTarget = await resolveRepairTarget(
      runner,
      './migrations',
      '300-prefixed-crash',
      { loadMigrations, pathExists: () => true },
    );
    expect(revertedTarget).toBe(migration);
    await runner.removeMigrationRecord(revertedTarget);
    expect(mock.mainRows.get('7')).toBeUndefined();
    expect(
      (await runner.getStepRecords(hash)).map((row) => [
        row.stepIndex,
        row.direction,
        row.state,
      ]),
    ).toEqual([[1, 'down', 'applied']]);
    expect(mock.calls.some((call) => call.inTransaction)).toBe(true);
    expectOnlyPrefixedBookkeeping(mock);
  });

  it('fails closed with the physical step table when repair by string lacks the step file', async () => {
    const hash = sha256('has-rows');
    const mock = createStepBookkeepingMock({
      prefix: PREFIX,
      rows: [
        {
          id: 1,
          timestamp: 1000,
          name: '400-prefixed-step',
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
          updated_at: new Date(),
        },
      ],
    });
    const runner = new YdbMigrationRunner(mock.executor, undefined, undefined, {
      prefix: PREFIX,
    });

    const error = await runner.markMigrationApplied('400-prefixed-step').then(
      () => null,
      (caught: Error) => caught,
    );

    expect(error?.message).toContain(`step rows present in ${STEPS}`);
    expect(error?.message).not.toContain(
      'step rows present in ydb_migration_steps',
    );
    expect(
      mock.calls.some((call) =>
        /^(INSERT|UPDATE|DELETE|UPSERT)\b/.test(call.sql),
      ),
    ).toBe(false);
    expect(mock.calls.some((call) => call.sql.includes(`\`${STEPS}\``))).toBe(
      true,
    );
  });

  it('reports the physical step table when the read-only repair probe fails', async () => {
    const hash = sha256('probe-fail');
    const mock = createStepBookkeepingMock({
      prefix: PREFIX,
      rows: [
        {
          id: 1,
          timestamp: 1000,
          name: '500-prefixed-pre-kind',
          hash,
          state: 'started',
        },
      ],
      stepsSelectError: new Error('probe denied'),
    });
    const runner = new YdbMigrationRunner(mock.executor, undefined, undefined, {
      prefix: PREFIX,
    });

    const error = await runner
      .markMigrationApplied('500-prefixed-pre-kind')
      .then(
        () => null,
        (caught: Error) => caught,
      );

    expect(error?.message).toContain(`Cannot inspect ${STEPS} for migration`);
    expect(error?.message).not.toContain('Cannot inspect ydb_migration_steps');
    expect(
      mock.calls.some((call) =>
        /^(INSERT|UPDATE|DELETE|UPSERT)\b/.test(call.sql),
      ),
    ).toBe(false);
  });
});
