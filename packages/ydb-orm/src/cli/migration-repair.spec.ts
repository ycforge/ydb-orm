import { describe, expect, it, jest } from '@jest/globals';
import type { YdbMigration } from '../migrations/migration.interface.js';
import type { AppliedMigration } from '../migrations/migration-runner.js';
import { resolveRepairTarget } from './migration-repair.js';
import { ddl, step } from '../migrations/migration-steps.js';
import { getStepMigrationSteps } from '../migrations/migration-metadata.js';

type RunnerSeam = Parameters<typeof resolveRepairTarget>[0];

function makeRunner(options: {
  applied: AppliedMigration[];
  hasStepRecords?: boolean;
}): RunnerSeam & {
  getAppliedMigrations: jest.Mock<() => Promise<AppliedMigration[]>>;
  hasMigrationStepRecords: jest.Mock<(hash: string) => Promise<boolean>>;
} {
  return {
    getAppliedMigrations: jest.fn(() => Promise.resolve(options.applied)),
    hasMigrationStepRecords: jest.fn(() =>
      Promise.resolve(options.hasStepRecords ?? false),
    ),
  };
}

const legacyRecord: AppliedMigration = {
  id: 1,
  timestamp: 1000,
  name: '1000-Legacy',
  hash: 'a'.repeat(64),
  state: 'started',
  kind: 'legacy',
};

const stepRecord: AppliedMigration = {
  id: 2,
  timestamp: 2000,
  name: '2000-OldName',
  hash: 'b'.repeat(64),
  state: 'failed',
  kind: 'step',
};

const stepMigration = (hash: string): YdbMigration => ({
  name: '9999-RenamedFile',
  hash,
  steps: [],
  up: () => Promise.resolve(),
  down: () => Promise.resolve(),
});

const brandedStepMigration = (hash: string): YdbMigration => ({
  name: '9999-Branded',
  hash,
  steps: [
    step('s1', {
      up: ddl('DROP TABLE `t`'),
      down: ddl('DROP TABLE `t`'),
    }),
  ],
  up: () => Promise.resolve(),
  down: () => Promise.resolve(),
});

const plainLegacyMigration = (hash: string): YdbMigration => ({
  name: '9999-LegacyFile',
  hash,
  up: () => Promise.resolve(),
  down: () => Promise.resolve(),
});

const oldStepRecord: AppliedMigration = {
  id: 3,
  timestamp: 3000,
  name: '3000-PreKind',
  hash: 'c'.repeat(64),
  state: 'started',
};

const oldLegacyRecord: AppliedMigration = {
  id: 4,
  timestamp: 4000,
  name: '4000-PreKindLegacy',
  hash: 'd'.repeat(64),
  state: 'started',
};

describe('resolveRepairTarget (#313)', () => {
  it('does not load the migrations directory for a legacy record', async () => {
    const runner = makeRunner({
      applied: [legacyRecord],
      hasStepRecords: false,
    });
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.reject(new Error('unrelated invalid migration file')),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '1000-Legacy',
      { loadMigrations, pathExists: () => true },
    );

    expect(target).toBe('1000-Legacy');
    expect(runner.hasMigrationStepRecords).not.toHaveBeenCalled();
    expect(loadMigrations).not.toHaveBeenCalled();
  });

  it('finds a step migration by record hash even when the file was renamed', async () => {
    const runner = makeRunner({ applied: [stepRecord], hasStepRecords: true });
    const renamed = stepMigration(stepRecord.hash!);
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.resolve([
        {
          name: '1000-Other',
          hash: 'c'.repeat(64),
          up: () => Promise.resolve(),
          down: () => Promise.resolve(),
        },
        renamed,
      ]),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '2000-OldName',
      { loadMigrations, pathExists: () => true },
    );

    expect(target).toBe(renamed);
    expect(loadMigrations).toHaveBeenCalledWith('./migrations');
  });

  it('resolves records by hash target as well as by name', async () => {
    const runner = makeRunner({ applied: [stepRecord], hasStepRecords: true });
    const renamed = stepMigration(stepRecord.hash!);
    const target = await resolveRepairTarget(
      runner,
      './migrations',
      stepRecord.hash!,
      {
        loadMigrations: () => Promise.resolve([renamed]),
        pathExists: () => true,
      },
    );
    expect(target).toBe(renamed);
  });

  it('returns the original string target when the directory is missing', async () => {
    const runner = makeRunner({ applied: [stepRecord], hasStepRecords: true });
    const loadMigrations = jest.fn((_dir: string) => Promise.resolve([]));

    const target = await resolveRepairTarget(
      runner,
      './missing',
      '2000-OldName',
      { loadMigrations, pathExists: () => false },
    );

    expect(target).toBe('2000-OldName');
    expect(loadMigrations).not.toHaveBeenCalled();
  });

  it('returns the original string target when no migration matches the record hash', async () => {
    const runner = makeRunner({ applied: [stepRecord], hasStepRecords: true });
    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '2000-OldName',
      {
        loadMigrations: () => Promise.resolve([]),
        pathExists: () => true,
      },
    );
    expect(target).toBe('2000-OldName');
  });

  it('returns the original target when the record does not exist (runner reports the error)', async () => {
    const runner = makeRunner({ applied: [], hasStepRecords: false });
    const loadMigrations = jest.fn((_dir: string) => Promise.resolve([]));

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '404-Ghost',
      { loadMigrations, pathExists: () => true },
    );

    expect(target).toBe('404-Ghost');
    expect(runner.hasMigrationStepRecords).not.toHaveBeenCalled();
    expect(loadMigrations).not.toHaveBeenCalled();
  });

  it('kind=step loads the file by hash even with zero durable step rows (crash after claim)', async () => {
    const record: AppliedMigration = {
      id: 5,
      timestamp: 5000,
      name: '5000-CrashBeforeFirstStep',
      hash: 'e'.repeat(64),
      state: 'started',
      kind: 'step',
    };
    const runner = makeRunner({ applied: [record], hasStepRecords: false });
    const matched = brandedStepMigration(record.hash!);
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.resolve([matched]),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '5000-CrashBeforeFirstStep',
      { loadMigrations, pathExists: () => true },
    );

    expect(target).toBe(matched);
    expect(loadMigrations).toHaveBeenCalledWith('./migrations');
    expect(runner.hasMigrationStepRecords).not.toHaveBeenCalled();
  });

  it('kind=step with missing directory returns the string target (runner fails closed before writing)', async () => {
    const record: AppliedMigration = {
      id: 6,
      timestamp: 6000,
      name: '6000-Step',
      hash: 'f'.repeat(64),
      state: 'failed',
      kind: 'step',
    };
    const runner = makeRunner({ applied: [record], hasStepRecords: false });
    const loadMigrations = jest.fn((_dir: string) => Promise.resolve([]));

    const target = await resolveRepairTarget(runner, './missing', '6000-Step', {
      loadMigrations,
      pathExists: () => false,
    });
    expect(target).toBe('6000-Step');
    expect(loadMigrations).not.toHaveBeenCalled();
  });

  it('kind=legacy ignores its own steps declaration and never loads the directory', async () => {
    const record: AppliedMigration = {
      id: 7,
      timestamp: 7000,
      name: '7000-Legacy',
      hash: '1'.repeat(64),
      state: 'started',
      kind: 'legacy',
    };
    const runner = makeRunner({ applied: [record], hasStepRecords: false });
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.reject(new Error('unrelated invalid migration file')),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '7000-Legacy',
      { loadMigrations, pathExists: () => true },
    );
    expect(target).toBe('7000-Legacy');
    expect(loadMigrations).not.toHaveBeenCalled();
    expect(runner.hasMigrationStepRecords).not.toHaveBeenCalled();
  });

  it('kind absent: prefers a migration file with branded steps when available (zero rows)', async () => {
    const runner = makeRunner({
      applied: [oldStepRecord],
      hasStepRecords: false,
    });
    const matched = brandedStepMigration(oldStepRecord.hash!);
    expect(getStepMigrationSteps(matched)).toHaveLength(1);
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.resolve([matched]),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '3000-PreKind',
      { loadMigrations, pathExists: () => true },
    );
    expect(target).toBe(matched);
    expect(loadMigrations).toHaveBeenCalledTimes(1);
  });

  it('kind absent: a matching legacy file resolves as legacy without probing step rows', async () => {
    const runner = makeRunner({
      applied: [oldLegacyRecord],
      hasStepRecords: true,
    });
    const matched = plainLegacyMigration(oldLegacyRecord.hash!);
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.resolve([matched]),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '4000-PreKindLegacy',
      { loadMigrations, pathExists: () => true },
    );
    expect(target).toBe('4000-PreKindLegacy');
    expect(loadMigrations).toHaveBeenCalledTimes(1);
    expect(runner.hasMigrationStepRecords).not.toHaveBeenCalled();
  });

  it('kind absent: falls back to durable step rows when the directory is unavailable', async () => {
    const runner = makeRunner({
      applied: [oldLegacyRecord],
      hasStepRecords: false,
    });
    const loadMigrations = jest.fn((_dir: string) =>
      Promise.reject(new Error('unrelated invalid migration file')),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '4000-PreKindLegacy',
      { loadMigrations, pathExists: () => true },
    );
    expect(target).toBe('4000-PreKindLegacy');
    expect(loadMigrations).toHaveBeenCalledTimes(1);
    expect(runner.hasMigrationStepRecords).toHaveBeenCalledWith(
      oldLegacyRecord.hash!,
    );
  });

  it('kind absent: step rows present and file load error propagates before repair writes', async () => {
    const runner = makeRunner({
      applied: [oldStepRecord],
      hasStepRecords: true,
    });
    let attempts = 0;
    const loadMigrations = jest.fn((_dir: string): Promise<YdbMigration[]> => {
      attempts += 1;
      return Promise.reject(
        new Error(
          attempts === 1
            ? 'first load failed'
            : 'second load failed: step file required',
        ),
      );
    });

    await expect(
      resolveRepairTarget(runner, './migrations', '3000-PreKind', {
        loadMigrations,
        pathExists: () => true,
      }),
    ).rejects.toThrow('second load failed: step file required');
    expect(loadMigrations).toHaveBeenCalledTimes(2);
  });
});
