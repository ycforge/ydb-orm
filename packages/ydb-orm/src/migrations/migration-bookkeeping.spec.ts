import { describe, expect, it, jest } from '@jest/globals';
import type { Driver } from '@ydbjs/core';
import {
  readBookkeepingSnapshot,
  type MigrationBookkeepingDeps,
} from './migration-bookkeeping.js';
import { MIGRATIONS_TABLE, MIGRATION_STEPS_TABLE } from './migration-runner.js';

/** Executor mock: records SQL, returns rows for SELECT. */
function makeExecutor(
  rows: Record<string, unknown>[] = [],
  stepsRows: Record<string, unknown>[] = [],
) {
  const executedSql: string[] = [];
  const executor: any = jest.fn((strings: TemplateStringsArray) => {
    const sql = strings[0];
    const query: any = {
      parameter() {
        return query;
      },
      timeout() {
        return query;
      },
      signal() {
        return query;
      },
      cancel() {
        return query;
      },
      then(
        onFulfilled?: ((value: unknown[][]) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) {
        return Promise.resolve()
          .then(() => {
            executedSql.push(sql);
            if (sql.trimStart().startsWith('SELECT')) {
              return [sql.includes(MIGRATION_STEPS_TABLE) ? stepsRows : rows];
            }
            throw new Error(`Unexpected SQL in read-only path: ${sql}`);
          })
          .then(onFulfilled ?? undefined, onRejected ?? undefined);
      },
    };
    return query;
  });
  return { executor: executor as unknown, executedSql };
}

const depsOf = (executor: unknown): MigrationBookkeepingDeps => ({
  driver: {} as Driver,
  executor: executor as any,
});

const modernColumns = () =>
  new Map<string, unknown>([
    ['id', 3],
    ['timestamp', 3],
    ['name', 4],
    ['hash', 4],
    ['state', 4],
    ['kind', 4],
  ]);

/** Table-aware DescribeTable seam: steps table is absent by default. */
function describeMainOnly(main: unknown) {
  return jest.fn((tableName: string): Promise<any> =>
    Promise.resolve(tableName === MIGRATIONS_TABLE ? main : null),
  );
}

const stepColumns = () =>
  new Map<string, unknown>([
    ['migration_id', 4],
    ['step_index', 3],
    ['direction', 4],
    ['state', 4],
    ['updated_at', 3],
  ]);

describe('readBookkeepingSnapshot (#152, read-only)', () => {
  it('missing table: exists=false, records=[], executor is never touched', async () => {
    const mock = makeExecutor();
    const describeTable = jest.fn((_tableName: string): Promise<null> =>
      Promise.resolve(null),
    );

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });

    expect(snapshot).toEqual({ exists: false, legacy: false, records: [] });
    expect(describeTable).toHaveBeenCalledWith(MIGRATIONS_TABLE);
    expect(describeTable).toHaveBeenCalledWith(MIGRATION_STEPS_TABLE);
    // No queries at all: no table — nothing to read, nothing to create.
    expect(mock.executedSql).toEqual([]);
  });

  it('modern table: bare SELECT of all columns, rows mapped and sorted', async () => {
    const rows = [
      { id: 2, timestamp: 2000, name: '2-B', hash: 'hb', state: 'applied' },
      { id: 1, timestamp: 1000, name: '1-A', hash: 'ha', state: 'applied' },
    ];
    const mock = makeExecutor(rows);
    const describeTable = describeMainOnly({
      columns: modernColumns(),
      primaryKey: ['id'],
      indexes: [],
    });

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });

    expect(snapshot.exists).toBe(true);
    expect(snapshot.legacy).toBe(false);
    expect(snapshot.records.map((r) => r.name)).toEqual(['1-A', '2-B']);
    // No `steps` section without the step table.
    expect(snapshot).not.toHaveProperty('steps');

    // Exactly one bare SELECT, no CREATE/ALTER/probe.
    expect(mock.executedSql).toHaveLength(1);
    const sql = mock.executedSql[0];
    expect(sql).toMatch(
      /^SELECT `id`, `timestamp`, `name`, `hash`, `state`, `kind` FROM `ydb_migrations`$/,
    );
  });

  it('pre-#313 modern table (hash/state, no kind): reads without kind and leaves it undefined', async () => {
    const rows = [
      { id: 1, timestamp: 1000, name: '1-A', hash: 'ha', state: 'applied' },
    ];
    const mock = makeExecutor(rows);
    const describeTable = describeMainOnly({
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

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });

    expect(snapshot.exists).toBe(true);
    expect(snapshot.legacy).toBe(false);
    expect(snapshot.records[0].kind).toBeUndefined();
    expect(mock.executedSql).toEqual([
      'SELECT `id`, `timestamp`, `name`, `hash`, `state` FROM `ydb_migrations`',
    ]);
  });

  it('reads and validates the kind column (#313)', async () => {
    const mock = makeExecutor([
      {
        id: 1,
        timestamp: 1000,
        name: '1-A',
        hash: 'ha',
        state: 'applied',
        kind: 'step',
      },
      {
        id: 2,
        timestamp: 2000,
        name: '2-B',
        hash: 'hb',
        state: 'applied',
        kind: 'legacy',
      },
    ]);
    const describeTable = describeMainOnly({
      columns: modernColumns(),
      primaryKey: ['id'],
      indexes: [],
    });

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });
    expect(snapshot.records.map((r) => r.kind)).toEqual(['step', 'legacy']);

    const invalid = makeExecutor([
      {
        id: 1,
        timestamp: 1000,
        name: '1-A',
        hash: 'ha',
        state: 'applied',
        kind: 'bogus',
      },
    ]);
    await expect(
      readBookkeepingSnapshot(depsOf(invalid.executor), { describeTable }),
    ).rejects.toMatchObject({ code: 'MIGRATION_BOOKKEEPING_INVALID' });
  });

  it('legacy table (no hash/state columns): SELECT without them, no ALTER (#101)', async () => {
    const rows = [{ id: 7, timestamp: 5000, name: 'only-name' }];
    const mock = makeExecutor(rows);
    const describeTable = describeMainOnly({
      // Legacy table before #101: only the base columns.
      columns: new Map([
        ['id', 3 as never],
        ['timestamp', 3 as never],
        ['name', 4 as never],
      ]),
      primaryKey: ['id'],
      indexes: [],
    });

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });

    expect(snapshot.exists).toBe(true);
    expect(snapshot.legacy).toBe(true);
    expect(snapshot.records).toEqual([
      {
        id: 7,
        timestamp: 5000,
        name: 'only-name',
        hash: undefined,
        state: 'applied',
      },
    ]);

    const sql = mock.executedSql[0];
    // The hash/state columns are NOT requested and NOTHING is added.
    expect(sql).toBe('SELECT `id`, `timestamp`, `name` FROM `ydb_migrations`');
    expect(mock.executedSql.every((s) => !/ALTER/i.test(s))).toBe(true);
  });

  it('partial legacy (only state column) still counts as legacy and reads safely', async () => {
    const mock = makeExecutor([{ id: 1, timestamp: 1, name: 'x' }]);
    const describeTable = describeMainOnly({
      columns: new Map([
        ['id', 3 as never],
        ['timestamp', 3 as never],
        ['name', 4 as never],
        ['state', 4 as never],
      ]),
      primaryKey: ['id'],
      indexes: [],
    });

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });

    expect(snapshot.legacy).toBe(true);
    expect(mock.executedSql[0]).not.toContain('`state`');
    expect(mock.executedSql[0]).not.toContain('`hash`');
  });

  it('DescribeTable errors propagate as-is (nothing swallowed)', async () => {
    const mock = makeExecutor();
    const describeTable = jest.fn((): Promise<null> =>
      Promise.reject(new Error('SCHEME_ERROR: access denied')),
    );

    await expect(
      readBookkeepingSnapshot(depsOf(mock.executor), { describeTable }),
    ).rejects.toThrow('access denied');
    expect(mock.executedSql).toEqual([]);
  });

  it('SELECT failure propagates as-is (read-only path has no fallback DDL)', async () => {
    const failing: any = jest.fn(() => {
      const query: any = {
        parameter() {
          return query;
        },
        timeout() {
          return query;
        },
        signal() {
          return query;
        },
        cancel() {
          return query;
        },
        then(
          _onFulfilled?: unknown,
          onRejected?: ((r: unknown) => unknown) | null,
        ) {
          return Promise.reject(new Error('table is unavailable')).then(
            undefined,
            onRejected,
          );
        },
      };
      return query;
    });
    const describeTable = jest.fn((tableName: string): Promise<any> =>
      Promise.resolve(
        tableName === MIGRATIONS_TABLE
          ? {
              columns: new Map([['id', 3 as never]]),
              primaryKey: ['id'],
              indexes: [],
            }
          : null,
      ),
    );

    await expect(
      readBookkeepingSnapshot(depsOf(failing), { describeTable }),
    ).rejects.toThrow('table is unavailable');
  });

  it('reads failed records explicitly (never as applied)', async () => {
    const mock = makeExecutor([
      { id: 1, timestamp: 1000, name: 'm', hash: 'h', state: 'failed' },
    ]);
    const describeTable = describeMainOnly({
      columns: modernColumns(),
      primaryKey: ['id'],
      indexes: [],
    });

    const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
      describeTable,
    });

    expect(snapshot.records[0].state).toBe('failed');
  });

  it('unknown state fails closed as a bookkeeping error', async () => {
    const mock = makeExecutor([
      { id: 1, timestamp: 1000, name: 'm', hash: 'h', state: 'weird' },
    ]);
    const describeTable = describeMainOnly({
      columns: modernColumns(),
      primaryKey: ['id'],
      indexes: [],
    });

    await expect(
      readBookkeepingSnapshot(depsOf(mock.executor), { describeTable }),
    ).rejects.toMatchObject({ code: 'MIGRATION_BOOKKEEPING_INVALID' });
  });

  describe('optional steps section (#313)', () => {
    it('present step table: reads records sorted by migration id and numeric step index', async () => {
      const stepRows = [
        {
          migration_id: 'bbbb',
          step_index: 10,
          direction: 'up',
          state: 'applied',
          updated_at: new Date('2026-12-13T10:00:00.000Z'),
        },
        {
          migration_id: 'aaaa',
          step_index: 2,
          direction: 'down',
          state: 'applied',
          updated_at: new Date('2026-12-13T10:11:00.000Z'),
        },
        {
          migration_id: 'aaaa',
          step_index: 10,
          direction: 'up',
          state: 'applied',
          updated_at: new Date('2026-12-13T10:10:00.000Z'),
        },
        {
          migration_id: 'aaaa',
          step_index: 1,
          direction: 'up',
          state: 'failed',
          updated_at: new Date('2026-12-13T10:09:00.000Z'),
        },
      ];
      const mock = makeExecutor(
        [{ id: 1, timestamp: 1000, name: 'm', hash: 'h', state: 'applied' }],
        stepRows,
      );
      const describeTable = jest.fn((tableName: string): Promise<any> =>
        Promise.resolve(
          tableName === MIGRATIONS_TABLE
            ? { columns: modernColumns(), primaryKey: ['id'], indexes: [] }
            : {
                columns: stepColumns(),
                primaryKey: ['migration_id', 'step_index'],
                indexes: [],
              },
        ),
      );

      const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
        describeTable,
      });

      expect(
        snapshot.steps?.records.map((r) => [r.migrationId, r.stepIndex]),
      ).toEqual([
        ['aaaa', 1],
        ['aaaa', 2],
        ['aaaa', 10],
        ['bbbb', 10],
      ]);
      expect(snapshot.steps?.records[1]).toEqual({
        migrationId: 'aaaa',
        stepIndex: 2,
        direction: 'down',
        state: 'applied',
        updatedAt: new Date('2026-12-13T10:11:00.000Z'),
      });
      expect(mock.executedSql).toEqual([
        'SELECT `id`, `timestamp`, `name`, `hash`, `state`, `kind` FROM `ydb_migrations`',
        'SELECT `migration_id`, `step_index`, `direction`, `state`, `updated_at` FROM `ydb_migration_steps`',
      ]);
      expect(
        mock.executedSql.every(
          (s) =>
            !/^\s*(CREATE|ALTER|DROP|UPSERT|INSERT|UPDATE|DELETE)\b/i.test(s),
        ),
      ).toBe(true);
    });

    it('absent step table: property omitted, no SELECT against steps', async () => {
      const mock = makeExecutor([]);
      const describeTable = describeMainOnly({
        columns: modernColumns(),
        primaryKey: ['id'],
        indexes: [],
      });

      const snapshot = await readBookkeepingSnapshot(depsOf(mock.executor), {
        describeTable,
      });

      expect(snapshot).not.toHaveProperty('steps');
      expect(mock.executedSql).toHaveLength(1);
    });

    it('step SELECT failure propagates as operational error (no DDL fallback)', async () => {
      const failingOnSteps: any = jest.fn((strings: TemplateStringsArray) => {
        const sql = strings[0];
        const query: any = {
          parameter() {
            return query;
          },
          timeout() {
            return query;
          },
          signal() {
            return query;
          },
          cancel() {
            return query;
          },
          then(
            onFulfilled?: unknown,
            onRejected?: ((r: unknown) => unknown) | null,
          ) {
            const promise = sql.includes(MIGRATION_STEPS_TABLE)
              ? Promise.reject(new Error('steps table unavailable'))
              : Promise.resolve([[]]);
            return promise.then(onFulfilled as any, onRejected ?? undefined);
          },
        };
        return query;
      });
      const describeTable = jest.fn((tableName: string): Promise<any> =>
        Promise.resolve(
          tableName === MIGRATIONS_TABLE
            ? { columns: modernColumns(), primaryKey: ['id'], indexes: [] }
            : {
                columns: stepColumns(),
                primaryKey: ['migration_id', 'step_index'],
                indexes: [],
              },
        ),
      );

      await expect(
        readBookkeepingSnapshot(depsOf(failingOnSteps), { describeTable }),
      ).rejects.toThrow('steps table unavailable');
    });
  });
});
