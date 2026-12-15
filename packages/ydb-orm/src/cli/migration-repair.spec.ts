import { describe, expect, it, jest } from '@jest/globals';
import type { YdbMigration } from '../migrations/migration.interface.js';
import type { AppliedMigration } from '../migrations/migration-runner.js';
import { resolveRepairTarget } from './migration-repair.js';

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
};

const stepRecord: AppliedMigration = {
  id: 2,
  timestamp: 2000,
  name: '2000-OldName',
  hash: 'b'.repeat(64),
  state: 'failed',
};

const stepMigration = (hash: string): YdbMigration => ({
  name: '9999-RenamedFile',
  hash,
  steps: [],
  up: () => Promise.resolve(),
  down: () => Promise.resolve(),
});

describe('resolveRepairTarget (#313)', () => {
  it('does not load the migrations directory for a legacy record', async () => {
    const runner = makeRunner({
      applied: [legacyRecord],
      hasStepRecords: false,
    });
    const loadMigrations = jest.fn(() =>
      Promise.reject(new Error('unrelated invalid migration file')),
    );

    const target = await resolveRepairTarget(
      runner,
      './migrations',
      '1000-Legacy',
      { loadMigrations, pathExists: () => true },
    );

    expect(target).toBe('1000-Legacy');
    expect(runner.hasMigrationStepRecords).toHaveBeenCalledWith(
      legacyRecord.hash!,
    );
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
    const loadMigrations = jest.fn(() => Promise.resolve([]));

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
    const loadMigrations = jest.fn(() => Promise.resolve([]));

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
});
