import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn, exec } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { jest } from '@jest/globals';
import { TransactionCompletionError } from '@ydbjs/query/client';
import type { YdbExecutor } from '../../src/core/interfaces.js';
import {
  YdbMigrationRunner,
  MIGRATION_STEPS_TABLE,
  MIGRATIONS_TABLE,
  executeSql,
  mapToYdb,
  generateCreateTableYql,
  planMigration,
  step,
  ddl,
  tx,
  type ExpectedTableSchema,
  type YdbMigration,
} from '../../src/index.js';
import { YdbSchemaSyncer } from '../../src/schema/schema-sync.js';
import { deriveMigrationRowId } from '../../src/migrations/migration-runner.js';
import {
  createE2eContext,
  closeE2eContext,
  hasYdbCredentials,
  writeCliConfig,
  type E2eContext,
} from './setup.js';

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

jest.setTimeout(180_000);

let ctx: E2eContext | null = null;
const cleanupTables = new Set<string>();

beforeAll(async () => {
  ctx = await createE2eContext();
});

afterAll(async () => {
  if (ctx) {
    for (const table of cleanupTables) {
      await executeSql(ctx.executor, `DROP TABLE IF EXISTS \`${table}\``).catch(
        () => undefined,
      );
    }
    closeE2eContext(ctx);
  }
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const query = (executor: YdbExecutor, sql: string) =>
  executor([sql] as unknown as TemplateStringsArray);

async function dropTable(name: string): Promise<void> {
  if (!ctx) return;
  await executeSql(ctx.executor, `DROP TABLE IF EXISTS \`${name}\``).catch(
    () => undefined,
  );
}

async function cleanupBookkeeping(name: string, hash: string): Promise<void> {
  if (!ctx) return;
  try {
    const stepsDelete = ctx.executor([
      `DELETE FROM ${MIGRATION_STEPS_TABLE} WHERE \`migration_id\` = $hash`,
    ] as unknown as TemplateStringsArray);
    stepsDelete.parameter('hash', mapToYdb('Utf8', hash, 'hash'));
    await stepsDelete;
  } catch {
    // table may not exist in this scenario
  }
  try {
    const mainDelete = ctx.executor([
      `DELETE FROM ${MIGRATIONS_TABLE} WHERE \`name\` = $name`,
    ] as unknown as TemplateStringsArray);
    mainDelete.parameter('name', mapToYdb('Utf8', name, 'name'));
    await mainDelete;
  } catch {
    // table may not exist in this scenario
  }
}

async function stepStates(
  runner: YdbMigrationRunner,
  hash: string,
): Promise<Array<[number, string, string]>> {
  return (await runner.getStepRecords(hash)).map((row) => [
    row.stepIndex,
    row.direction,
    row.state,
  ]);
}

describeE2e()('Micro-step migrations e2e (#313)', () => {
  it('applies generated create/add-columns/index/TTL steps and reverts them against a real YDB', async () => {
    if (!ctx) return;
    const table = `e2e313_generated_${Date.now()}`;
    cleanupTables.add(table);
    await dropTable(table);
    const baseExpected: ExpectedTableSchema = {
      tableName: table,
      columns: { id: 'Uuid', title: 'Utf8' },
      primaryKey: ['id'],
      indexes: [],
    };
    await executeSql(ctx.executor, generateCreateTableYql(baseExpected));

    const fullExpected: ExpectedTableSchema = {
      tableName: table,
      columns: {
        id: 'Uuid',
        title: 'Utf8',
        display_name: 'Utf8',
        created_at: 'Timestamp',
      },
      primaryKey: ['id'],
      indexes: [{ name: `${table}__title`, columns: ['title'], unique: false }],
      ttl: { interval: 'PT2H', column: 'created_at' },
    };
    const syncer = new YdbSchemaSyncer(ctx.driver, ctx.executor);
    const existing = await syncer.describeTable(table);
    expect(existing).not.toBeNull();
    const plan = planMigration([fullExpected], [existing]);
    expect(plan.operations?.length).toBeGreaterThan(0);

    const hash = sha256(`generated-${table}`);
    const migration: YdbMigration = {
      name: `9003131000000-Generated-${table}`,
      hash,
      steps: (plan.operations ?? []).map((operation, index) =>
        step(`generated-${index + 1}`, {
          up: ddl(operation.up),
          down: ddl(operation.down),
        }),
      ),
      up: async () => {},
      down: async () => {},
    };
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);

    try {
      await runner.run([migration]);

      const described = await syncer.describeTable(table);
      expect(described?.columns.has('display_name')).toBe(true);
      expect(described?.columns.has('created_at')).toBe(true);
      expect(
        described?.indexes?.some((idx) => idx.name === `${table}__title`),
      ).toBe(true);
      expect(described?.ttl?.column).toBe('created_at');
      expect(await stepStates(runner, hash)).toEqual(
        (plan.operations ?? []).map((_, i) => [i + 1, 'up', 'applied']),
      );

      await runner.revert([migration]);

      const reverted = await syncer.describeTable(table);
      expect(reverted?.columns.has('display_name')).toBe(false);
      expect(reverted?.columns.has('created_at')).toBe(false);
      expect(
        reverted?.indexes?.some((idx) => idx.name === `${table}__title`),
      ).toBe(false);
      expect(reverted?.ttl).toBeUndefined();
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash),
      ).toBeUndefined();
      expect(await stepStates(runner, hash)).toEqual(
        (plan.operations ?? []).map((_, i) => [i + 1, 'down', 'applied']),
      );
    } finally {
      await cleanupBookkeeping(migration.name as string, hash);
      await dropTable(table);
    }
  });

  it('DML step success and its step row commit atomically; a failed callback rolls the DML back', async () => {
    if (!ctx) return;
    const table = `e2e313_atomic_${Date.now()}`;
    cleanupTables.add(table);
    await dropTable(table);
    await executeSql(
      ctx.executor,
      `CREATE TABLE \`${table}\` (\`id\` Int64, PRIMARY KEY (\`id\`))`,
    );
    const hash = sha256(`atomic-${table}`);
    const name = `9003132000000-Atomic-${table}`;
    const failing: YdbMigration = {
      name,
      hash,
      steps: [
        step('insert-then-throw', {
          up: tx(async ({ executor }) => {
            await query(
              executor,
              `INSERT INTO \`${table}\` (\`id\`) VALUES (1)`,
            );
            throw new Error('callback failure after insert');
          }),
          down: tx(async ({ executor }) => {
            await query(executor, `DELETE FROM \`${table}\``);
          }),
        }),
      ],
      up: async () => {},
      down: async () => {},
    };
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    try {
      await expect(runner.run([failing])).rejects.toThrow(/failed at step 1/);
      const rows = (
        await query(
          ctx.executor,
          `SELECT COUNT(*) AS \`cnt\` FROM \`${table}\``,
        ).then((sets) => sets as Record<string, any>[][])
      )[0];
      expect(Number(rows[0].cnt)).toBe(0);
      expect(await stepStates(runner, hash)).toEqual([[1, 'up', 'failed']]);
      const main = (await runner.getAppliedMigrations()).find(
        (row) => row.hash === hash,
      );
      expect(main?.state).toBe('failed');

      // Repair both directions against the real DB: no callbacks run.
      await runner.markMigrationApplied(failing);
      expect(await stepStates(runner, hash)).toEqual([[1, 'up', 'applied']]);
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash)
          ?.state,
      ).toBe('applied');

      await runner.removeMigrationRecord(failing);
      expect(await stepStates(runner, hash)).toEqual([[1, 'down', 'applied']]);
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash),
      ).toBeUndefined();
    } finally {
      await cleanupBookkeeping(name, hash);
      await dropTable(table);
    }
  });

  it('callback-thrown TransactionCompletionError lookalikes are not-applied in the real SDK: rollback + compensation', async () => {
    if (!ctx) return;
    for (const makeThrown of [
      () =>
        Object.assign(
          new Error('Transaction committed, but its completion hook failed.'),
          { name: 'TransactionCompletionError', committed: true },
        ),
      () => new TransactionCompletionError(new Error('third-party commit')),
    ]) {
      const table = `e2e313_fakecomp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      cleanupTables.add(table);
      await dropTable(table);
      const hash = sha256(`fake-completion-${table}`);
      const name = `9003132100000-FakeCompletion-${table}`;
      const thrown = makeThrown();
      const migration: YdbMigration = {
        name,
        hash,
        steps: [
          step('create', {
            up: ddl(
              `CREATE TABLE \`${table}\` (\`id\` Int64, PRIMARY KEY (\`id\`))`,
            ),
            down: ddl(`DROP TABLE \`${table}\``),
          }),
          step('insert-fake-completion', {
            up: tx(async ({ executor }) => {
              await query(
                executor,
                `INSERT INTO \`${table}\` (\`id\`) VALUES (1)`,
              );
              throw thrown;
            }),
            down: tx(async ({ executor }) => {
              await query(executor, `DELETE FROM \`${table}\``);
            }),
          }),
        ],
        up: async () => {},
        down: async () => {},
      };
      const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
      try {
        const error = await runner.run([migration]).then(
          () => null,
          (caught: Error) => caught,
        );
        expect(error?.message).toMatch(/failed at step 2/);
        expect(error?.cause).toBe(thrown);
        // Step 1 was compensated (table dropped); step 2 is failed, not
        // applied; the main record is failed.
        expect(
          await new YdbSchemaSyncer(ctx.driver, ctx.executor).describeTable(
            table,
          ),
        ).toBeNull();
        expect(await stepStates(runner, hash)).toEqual([
          [1, 'down', 'applied'],
          [2, 'up', 'failed'],
        ]);
        expect(
          (await runner.getAppliedMigrations()).find((row) => row.hash === hash)
            ?.state,
        ).toBe('failed');
      } finally {
        await cleanupBookkeeping(name, hash);
        await dropTable(table);
      }
    }
  });

  it('a late proven-not-applied failure compensates data and step rows in reverse order', async () => {
    if (!ctx) return;
    const table = `e2e313_comp_${Date.now()}`;
    cleanupTables.add(table);
    await dropTable(table);
    const hash = sha256(`comp-${table}`);
    const name = `9003133000000-Comp-${table}`;
    const migration: YdbMigration = {
      name,
      hash,
      steps: [
        step('create', {
          up: ddl(
            `CREATE TABLE \`${table}\` (\`id\` Int64, PRIMARY KEY (\`id\`))`,
          ),
          down: ddl(`DROP TABLE \`${table}\``),
        }),
        step('insert', {
          up: tx(async ({ executor }) => {
            await query(
              executor,
              `INSERT INTO \`${table}\` (\`id\`) VALUES (1)`,
            );
          }),
          down: tx(async ({ executor }) => {
            await query(executor, `DELETE FROM \`${table}\``);
          }),
        }),
        step('fail-on-missing-table', {
          // SCHEME_ERROR for a missing table is an explicit not-applied status.
          up: ddl(`DROP TABLE \`${table}_missing_${Date.now()}\``),
          down: ddl(`DROP TABLE IF EXISTS \`${table}_down\``),
        }),
      ],
      up: async () => {},
      down: async () => {},
    };
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    try {
      await expect(runner.run([migration])).rejects.toThrow(
        /failed at step 3[\s\S]*compensated/,
      );
      // Table was dropped by compensation of step 1.
      expect(
        await new YdbSchemaSyncer(ctx.driver, ctx.executor).describeTable(
          table,
        ),
      ).toBeNull();
      expect(await stepStates(runner, hash)).toEqual([
        [1, 'down', 'applied'],
        [2, 'down', 'applied'],
        [3, 'up', 'failed'],
      ]);
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash)
          ?.state,
      ).toBe('failed');
    } finally {
      await cleanupBookkeeping(name, hash);
      await dropTable(table);
    }
  });

  it('revert deletes only the main record, keeps terminal step rows, and re-apply overwrites the same PKs', async () => {
    if (!ctx) return;
    const table = `e2e313_reapply_${Date.now()}`;
    cleanupTables.add(table);
    await dropTable(table);
    const hash = sha256(`reapply-${table}`);
    const name = `9003134000000-Reapply-${table}`;
    const migration: YdbMigration = {
      name,
      hash,
      steps: [
        step('create', {
          up: ddl(
            `CREATE TABLE \`${table}\` (\`id\` Int64, PRIMARY KEY (\`id\`))`,
          ),
          down: ddl(`DROP TABLE \`${table}\``),
        }),
        step('insert', {
          up: tx(async ({ executor }) => {
            await query(
              executor,
              `INSERT INTO \`${table}\` (\`id\`) VALUES (2)`,
            );
          }),
          down: tx(async ({ executor }) => {
            await query(executor, `DELETE FROM \`${table}\``);
          }),
        }),
      ],
      up: async () => {},
      down: async () => {},
    };
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    try {
      await runner.run([migration]);
      await runner.revert([migration]);
      expect(
        await new YdbSchemaSyncer(ctx.driver, ctx.executor).describeTable(
          table,
        ),
      ).toBeNull();
      expect(await stepStates(runner, hash)).toEqual([
        [1, 'down', 'applied'],
        [2, 'down', 'applied'],
      ]);
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash),
      ).toBeUndefined();

      await runner.run([migration]);
      expect(await stepStates(runner, hash)).toEqual([
        [1, 'up', 'applied'],
        [2, 'up', 'applied'],
      ]);
      const rows = (
        await query(
          ctx.executor,
          `SELECT COUNT(*) AS \`cnt\` FROM \`${table}\``,
        ).then((sets) => sets as Record<string, any>[][])
      )[0];
      expect(Number(rows[0].cnt)).toBe(1);
    } finally {
      await cleanupBookkeeping(name, hash);
      await dropTable(table);
    }
  });
});

describeE2e()('Micro-step CLI crash recovery (#313)', () => {
  const cliBin = path.resolve(__dirname, '../../dist/cli/cli.js');
  const endpoint = process.env.YDB_ENDPOINT ?? '';
  const authType = process.env.YDB_AUTH_TYPE ?? 'anonymous';
  const authKeyPath = process.env.YDB_AUTHORIZED_KEY_PATH ?? '';

  function cliEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      YDB_ENDPOINT: endpoint,
      YDB_AUTH_TYPE: authType,
      ...(authKeyPath ? { YDB_AUTHORIZED_KEY_PATH: authKeyPath } : {}),
    };
  }

  it('killed subprocess leaves durable markers; another process does not resume compensation automatically', async () => {
    if (!ctx) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-e2e-steps-'));
    const migrationsDir = path.join(tmpDir, 'migrations');
    fs.mkdirSync(migrationsDir, { recursive: true });
    writeCliConfig(tmpDir, endpoint);
    const table = `e2e313_crash_${Date.now()}`;
    cleanupTables.add(table);
    await dropTable(table);
    const migrationFile = '9223130000000-CrashStep.mjs';
    const body = `import { ddl, step, tx } from '@ycforge/ydb-orm';

export default {
  name: '9223130000000-CrashStep',
  steps: [
    step('create', {
      up: ddl('CREATE TABLE \\\`${table}\\\` (\\\`id\\\` Int64, PRIMARY KEY (\\\`id\\\`))'),
      down: ddl('DROP TABLE \\\`${table}\\\`'),
    }),
    step('hang', {
      up: tx(async ({ executor }) => {
        await executor\`INSERT INTO \\\`${table}\\\` (\\\`id\\\`) VALUES (1)\`;
        await new Promise((resolve) => setTimeout(resolve, 60000));
      }),
      down: tx(async () => {}),
    }),
  ],
};
`;
    fs.writeFileSync(path.join(migrationsDir, migrationFile), body, 'utf-8');
    const hash = createHash('sha256').update(body).digest('hex');
    const name = '9223130000000-CrashStep';
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    let child: ReturnType<typeof spawn> | undefined;
    let output = '';
    try {
      // Clear any prior bookkeeping for this deterministic file.
      await cleanupBookkeeping(name, hash);

      child = spawn(
        process.execPath,
        [cliBin, 'migration:run', '--dir', migrationsDir],
        { cwd: tmpDir, env: cliEnv() },
      );
      child.stdout?.on('data', (chunk) => {
        output += String(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        output += String(chunk);
      });

      // Wait until the second step has started (durable marker), then kill.
      let observed: Array<[number, string, string]> = [];
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        try {
          const records = await runner.getStepRecords(hash);
          observed = records.map((row) => [
            row.stepIndex,
            row.direction,
            row.state,
          ]);
          if (
            observed.some(
              ([index, direction, state]) =>
                index === 2 && direction === 'up' && state === 'started',
            )
          ) {
            break;
          }
        } catch {
          // The steps table may not exist yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(output).not.toContain('Applied:');
      expect(observed).toEqual(expect.arrayContaining([[2, 'up', 'started']]));

      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child?.once('exit', () => resolve());
        setTimeout(resolve, 5000);
      });

      const afterCrash = await stepStates(runner, hash);
      expect(afterCrash).toEqual([
        [1, 'up', 'applied'],
        [2, 'up', 'started'],
      ]);
      const mainAfterCrash = (await runner.getAppliedMigrations()).find(
        (row) => row.hash === hash,
      );
      expect(mainAfterCrash?.state).toBe('started');

      // Another process must not resume/revert the interrupted step.
      const second = await execAsync(
        `node ${JSON.stringify(cliBin)} migration:run --dir ${JSON.stringify(
          migrationsDir,
        )}`,
        { cwd: tmpDir, env: cliEnv(), timeout: 60000 },
      ).then(
        (result) => ({ ...result, code: 0 }),
        (error: any) => ({
          stdout: String(error.stdout ?? ''),
          stderr: String(error.stderr ?? ''),
          code: error.code ?? 1,
        }),
      );
      expect(second.code).not.toBe(0);
      expect(second.stderr).toMatch(
        /Previous migration run did not finish[\s\S]*"9223130000000-CrashStep" left in "started" state/,
      );
      expect(await stepStates(runner, hash)).toEqual([
        [1, 'up', 'applied'],
        [2, 'up', 'started'],
      ]);

      // CLI repair: both directions, no callbacks (the hanging step would
      // never return if its callback ran).
      await execAsync(
        `node ${JSON.stringify(cliBin)} migration:repair ${name} --as-applied --dir ${JSON.stringify(
          migrationsDir,
        )}`,
        { cwd: tmpDir, env: cliEnv(), timeout: 60000 },
      );
      expect(await stepStates(runner, hash)).toEqual([
        [1, 'up', 'applied'],
        [2, 'up', 'applied'],
      ]);
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash)
          ?.state,
      ).toBe('applied');

      await execAsync(
        `node ${JSON.stringify(cliBin)} migration:repair ${name} --as-reverted --dir ${JSON.stringify(
          migrationsDir,
        )}`,
        { cwd: tmpDir, env: cliEnv(), timeout: 60000 },
      );
      expect(await stepStates(runner, hash)).toEqual([
        [1, 'down', 'applied'],
        [2, 'down', 'applied'],
      ]);
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash),
      ).toBeUndefined();
    } finally {
      try {
        child?.kill('SIGKILL');
      } catch {
        // already gone
      }
      await cleanupBookkeeping(name, hash);
      await dropTable(table);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('repairs a step migration by its old bookkeeping name after the file was renamed', async () => {
    if (!ctx) return;
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'ydb-orm-e2e-rename-'),
    );
    const migrationsDir = path.join(tmpDir, 'migrations');
    fs.mkdirSync(migrationsDir, { recursive: true });
    writeCliConfig(tmpDir, endpoint);
    const table = `e2e313_renamed_${Date.now()}`;
    cleanupTables.add(table);
    await dropTable(table);
    const oldName = '9223130000001-OldStepName';
    const oldFile = path.join(migrationsDir, `${oldName}.mjs`);
    const body = `import { ddl, step } from '@ycforge/ydb-orm';

export default {
  steps: [
    step('create', {
      up: ddl('CREATE TABLE \\\`${table}\\\` (\\\`id\\\` Int64, PRIMARY KEY (\\\`id\\\`))'),
      down: ddl('DROP TABLE \\\`${table}\\\`'),
    }),
  ],
};
`;
    fs.writeFileSync(oldFile, body, 'utf-8');
    const hash = createHash('sha256').update(body).digest('hex');
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    try {
      await execAsync(
        `node ${JSON.stringify(cliBin)} migration:run --dir ${JSON.stringify(
          migrationsDir,
        )}`,
        { cwd: tmpDir, env: cliEnv(), timeout: 60000 },
      );
      await expect(stepStates(runner, hash)).resolves.toEqual([
        [1, 'up', 'applied'],
      ]);
      const record = (await runner.getAppliedMigrations()).find(
        (row) => row.hash === hash,
      );
      expect(record?.name).toBe(oldName);

      // Rename the file: content hash stays the same, loader name changes.
      const newName = '9223130000999-RenamedStepName';
      fs.renameSync(oldFile, path.join(migrationsDir, `${newName}.mjs`));
      expect(fs.existsSync(path.join(migrationsDir, `${newName}.mjs`))).toBe(
        true,
      );

      // Repair by the old bookkeeping name from migration:check/status.
      const repaired = await execAsync(
        `node ${JSON.stringify(cliBin)} migration:repair ${oldName} --as-reverted --dir ${JSON.stringify(
          migrationsDir,
        )}`,
        { cwd: tmpDir, env: cliEnv(), timeout: 60000 },
      );
      expect(repaired.stdout).toContain(
        `Removed bookkeeping record: ${oldName}`,
      );
      expect(
        (await runner.getAppliedMigrations()).find((row) => row.hash === hash),
      ).toBeUndefined();
      expect(await stepStates(runner, hash)).toEqual([[1, 'down', 'applied']]);
    } finally {
      await cleanupBookkeeping(oldName, hash);
      await cleanupBookkeeping('9223130000999-RenamedStepName', hash);
      await dropTable(table);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CLI migration:repair treats a kind=step record with zero step rows as stepped (both directions)', async () => {
    if (!ctx) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-e2e-zero-'));
    const migrationsDir = path.join(tmpDir, 'migrations');
    fs.mkdirSync(migrationsDir, { recursive: true });
    writeCliConfig(tmpDir, endpoint);
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    await runner.ensureMigrationsTable();
    const stamp = Date.now();
    try {
      for (const direction of ['as-applied', 'as-reverted'] as const) {
        const suffix = direction === 'as-applied' ? 'Applied' : 'Reverted';
        const oldName = `92231300002${direction === 'as-applied' ? '00' : '01'}-CrashZero-${suffix}-${stamp}`;
        const table = `e2e313_zero_${direction.replace('-', '_')}_${stamp}`;
        cleanupTables.add(table);
        await dropTable(table);
        const body = `import { ddl, step } from '@ycforge/ydb-orm';

export default {
  name: '${oldName}',
  steps: [
    step('create', {
      up: ddl('CREATE TABLE \\\`${table}\\\` (\\\`id\\\` Int64, PRIMARY KEY (\\\`id\\\`))'),
      down: ddl('DROP TABLE \\\`${table}\\\`'),
    }),
  ],
};
`;
        fs.writeFileSync(
          path.join(migrationsDir, `${oldName}.mjs`),
          body,
          'utf-8',
        );
        const hash = createHash('sha256').update(body).digest('hex');
        const id = deriveMigrationRowId(hash);
        const insert = ctx.executor([
          `INSERT INTO ${MIGRATIONS_TABLE} (\`id\`, \`timestamp\`, \`name\`, \`hash\`, \`state\`, \`kind\`) ` +
            'VALUES ($id, $timestamp, $name, $hash, $state, $kind)',
        ] as unknown as TemplateStringsArray);
        insert.parameter('id', mapToYdb('Int64', id, 'id'));
        insert.parameter(
          'timestamp',
          mapToYdb('Int64', Date.now(), 'timestamp'),
        );
        insert.parameter('name', mapToYdb('Utf8', oldName, 'name'));
        insert.parameter('hash', mapToYdb('Utf8', hash, 'hash'));
        insert.parameter('state', mapToYdb('Utf8', 'started', 'state'));
        insert.parameter('kind', mapToYdb('Utf8', 'step', 'kind'));
        await insert;
        expect(await runner.getStepRecords(hash).catch(() => [])).toEqual([]);

        const result = await execAsync(
          `node ${JSON.stringify(cliBin)} migration:repair ${oldName} --${direction} --dir ${JSON.stringify(
            migrationsDir,
          )}`,
          { cwd: tmpDir, env: cliEnv(), timeout: 60000 },
        );
        expect(result.stdout).toContain(
          direction === 'as-applied'
            ? `Marked as applied: ${oldName}`
            : `Removed bookkeeping record: ${oldName}`,
        );

        const main = (await runner.getAppliedMigrations()).find(
          (row) => row.hash === hash,
        );
        if (direction === 'as-applied') {
          expect(main).toMatchObject({ state: 'applied', kind: 'step' });
          expect(await stepStates(runner, hash)).toEqual([
            [1, 'up', 'applied'],
          ]);
        } else {
          expect(main).toBeUndefined();
          expect(await stepStates(runner, hash)).toEqual([
            [1, 'down', 'applied'],
          ]);
        }
        await cleanupBookkeeping(oldName, hash);
      }
    } finally {
      await dropTable(`e2e313_zero_as_applied_${stamp}`);
      await dropTable(`e2e313_zero_as_reverted_${stamp}`);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
