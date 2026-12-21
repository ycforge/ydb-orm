import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  executeSql,
  planMigration,
  renderMigrationModule,
  type ExpectedTableSchema,
} from '../../src/index.js';
import { YdbSchemaSyncer } from '../../src/schema/schema-sync.js';
// Generated migration modules import the published package entrypoint, so
// load and execute them through the built package as real applications do.
import { loadMigrationsFromDir, YdbMigrationRunner } from '../../dist/index.js';
import {
  createE2eContext,
  closeE2eContext,
  hasYdbCredentials,
  writeCliConfig,
  type E2eContext,
} from './setup.js';

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let ctx: E2eContext | null = null;
let tmpDir: string;

beforeAll(async () => {
  ctx = await createE2eContext();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-e2e-mig-'));
  writeCliConfig(
    tmpDir,
    process.env.YDB_ENDPOINT ?? 'grpc://localhost:2136/local',
  );
  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  fs.mkdirSync(path.join(tmpDir, 'migrations'), { recursive: true });
});

afterAll(() => {
  if (ctx) closeE2eContext(ctx);
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('Migrations e2e', () => {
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

  it('migration:create generates a migration file', async () => {
    const outDir = path.join(tmpDir, 'migrations');
    fs.mkdirSync(outDir, { recursive: true });

    const result = await execAsync(
      `node ${cliBin} migration:create TestMigration --dir ${outDir}`,
      { cwd: tmpDir, timeout: 30000, env: cliEnv() },
    );

    expect(result.stdout).toContain('created');
    const files = fs.readdirSync(outDir);
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/TestMigration/);

    const content = fs.readFileSync(path.join(outDir, files[0]), 'utf-8');
    expect(content).toContain('up');
    expect(content).toContain('down');
  });

  it('migration:show lists no migrations initially', async () => {
    const emptyDir = path.join(tmpDir, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const result = await execAsync(
      `node ${cliBin} migration:show --dir ${emptyDir}`,
      { cwd: tmpDir, timeout: 30000, env: cliEnv() },
    );

    // On success, execAsync resolves (exitCode undefined for 0)
    expect(result.stdout).toBeDefined();
  });

  it('runs and reverts sequential formatted migrations without .schema.json snapshots', async () => {
    if (!ctx) return;
    const suffix = Date.now();
    const table = `e2e_fmt_users_${suffix}`;
    const baselineName = `0001-baseline-${suffix}`;
    const secondName = `0002-add-note-index-${suffix}`;
    const dir = path.join(tmpDir, `formatted-${suffix}`);
    fs.mkdirSync(dir, { recursive: true });
    const syncer = new YdbSchemaSyncer(ctx.driver, ctx.executor);
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    const dropTable = () =>
      executeSql(ctx!.executor, `DROP TABLE IF EXISTS \`${table}\``).catch(
        () => undefined,
      );

    const baseSchema: ExpectedTableSchema = {
      tableName: table,
      columns: {
        id: 'Uuid',
        email: 'Utf8',
        created_at: 'Timestamp',
      },
      primaryKey: ['id'],
      indexes: [],
    };

    try {
      await dropTable();
      const baseline = renderMigrationModule(
        'Baseline0001',
        baselineName,
        planMigration([baseSchema], [null]),
      );
      fs.writeFileSync(path.join(dir, `${baselineName}.ts`), baseline, 'utf-8');
      expect(fs.readdirSync(dir)).toEqual([`${baselineName}.ts`]);
      expect(fs.readdirSync(dir).some((file) => file.endsWith('.json'))).toBe(
        false,
      );

      await runner.run(await loadMigrationsFromDir(dir));
      const v1 = await syncer.describeTable(table);
      expect(v1).not.toBeNull();
      expect(v1!.columns.has('email')).toBe(true);
      expect(v1!.indexes ?? []).toEqual([]);
      expect(v1!.ttl).toBeUndefined();

      const v2Schema: ExpectedTableSchema = {
        ...baseSchema,
        columns: { ...baseSchema.columns, note: 'Utf8' },
        optionalColumns: ['note'],
        indexes: [{ name: 'by_email', columns: ['email'], unique: false }],
        ttl: { interval: 'PT2H', column: 'created_at' },
      };
      const second = renderMigrationModule(
        'AddNoteIndex0002',
        secondName,
        planMigration([v2Schema], [v1]),
      );
      fs.writeFileSync(path.join(dir, `${secondName}.ts`), second, 'utf-8');
      expect(fs.readdirSync(dir).sort()).toEqual(
        [`${baselineName}.ts`, `${secondName}.ts`].sort(),
      );

      const secondMigrations = await loadMigrationsFromDir(dir);
      await runner.run(secondMigrations);
      const v2 = await syncer.describeTable(table);
      expect(v2!.columns.has('note')).toBe(true);
      expect(v2!.indexes).toEqual([
        { name: 'by_email', columns: ['email'], unique: false },
      ]);
      expect(v2!.ttl).toEqual({
        column: 'created_at',
        expireAfterSeconds: 7200,
      });

      // History is read from ydb_migrations/bookkeeping, not from snapshots.
      const applied = await runner.getAppliedMigrations();
      expect(applied.map((record) => record.name)).toEqual(
        expect.arrayContaining([baselineName, secondName]),
      );
      expect(fs.readdirSync(dir).some((file) => file.endsWith('.json'))).toBe(
        false,
      );

      await runner.revert(secondMigrations);
      const reverted = await syncer.describeTable(table);
      expect(reverted!.columns.has('note')).toBe(false);
      expect(reverted!.indexes ?? []).toEqual([]);
      expect(reverted!.ttl).toBeUndefined();

      await runner.revert(secondMigrations);
      expect(await syncer.describeTable(table)).toBeNull();
    } finally {
      await dropTable();
    }
  });

  it('executes a previously generated legacy migration unchanged', async () => {
    if (!ctx) return;
    const table = `e2e_legacy_${Date.now()}`;
    const dir = path.join(tmpDir, `legacy-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const syncer = new YdbSchemaSyncer(ctx.driver, ctx.executor);
    const runner = new YdbMigrationRunner(ctx.executor, ctx.driver);
    const migrationName = `1755000000000-LegacyStyle-${Date.now()}`;
    const legacyUpSql =
      `CREATE TABLE \`${table}\` (\n` +
      '  `id` Uuid,\n' +
      '  PRIMARY KEY (`id`)\n' +
      ')';
    const legacyDownSql = `DROP TABLE \`${table}\``;
    const legacyModule =
      `import type { YdbMigration, YdbExecutor } from '@ycforge/ydb-orm';\n` +
      `import { executeSql } from '@ycforge/ydb-orm';\n\n` +
      `export class LegacyStyle1755000000000 implements YdbMigration {\n` +
      `  readonly name = ${JSON.stringify(migrationName)};\n\n` +
      `  async up(executor: YdbExecutor): Promise<void> {\n` +
      `    await executeSql(executor, ${JSON.stringify(legacyUpSql)});\n` +
      `  }\n\n` +
      `  async down(executor: YdbExecutor): Promise<void> {\n` +
      `    await executeSql(executor, ${JSON.stringify(legacyDownSql)});\n` +
      `  }\n` +
      `}\n`;
    const dropTable = () =>
      executeSql(ctx!.executor, `DROP TABLE IF EXISTS \`${table}\``).catch(
        () => undefined,
      );

    try {
      await dropTable();
      fs.writeFileSync(
        path.join(dir, `${migrationName}.ts`),
        legacyModule,
        'utf-8',
      );

      const migrations = await loadMigrationsFromDir(dir);
      await runner.run(migrations);
      expect(await syncer.describeTable(table)).not.toBeNull();

      await runner.revert(migrations);
      expect(await syncer.describeTable(table)).toBeNull();
    } finally {
      await dropTable();
    }
  });
});
