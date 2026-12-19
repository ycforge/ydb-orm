import 'reflect-metadata';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  EagerLoad,
  JoinTable,
  ManyToMany,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbMigrationRunner,
  YdbSchemaSyncer,
  buildExpectedSchemas,
  configureEntities,
  createOrmScope,
  getEncryptionManager,
  mapToYdb,
  planMigration,
  readBookkeepingSnapshot,
  releaseOrmScope,
  type YdbMigration,
  type Uuid,
} from '../../src/index.js';
import { authenticatedStubEncryptionStack } from '../helpers/envelope-providers.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  hasYdbCredentials,
  writeCliConfig,
  type E2eContext,
} from './setup.js';

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TS = Date.now().toString(36);
const PREFIX_A = `p315a_${TS}_`;
const PREFIX_B = `p315b_${TS}_`;
const PREFIX_C = `p315c_${TS}_`;
const PREFIX_OWN = `p324own_${TS}_`;

const U1 = '11111111-1111-4111-8111-111111111111';
const T1 = '33333333-3333-4333-8333-333333333333';
const T2 = '44444444-4444-4444-8444-444444444444';
const SHARED_ID = '55555555-5555-4555-8555-555555555555';
const SECRET_ID = '66666666-6666-4666-8666-666666666666';
const SHARED_TABLE = `e2e_pfx_shared_${TS}`;
const MIGRATION_NAME = `315-noop-${TS}`;

@YdbEntity('e2e_pfx_users')
@EagerLoad(['tags'])
class PfxUserA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
  @ManyToMany(() => PfxTagA, (tag) => tag.users)
  @JoinTable('e2e_pfx_user_tags')
  declare tags?: any[];
}

@YdbEntity('e2e_pfx_tags')
class PfxTagA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
  @ManyToMany(() => PfxUserA, (user) => user.tags)
  declare users?: any[];
}

@YdbEntity('e2e_pfx_users')
@EagerLoad(['tags'])
class PfxUserB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
  @ManyToMany(() => PfxTagB, (tag) => tag.users)
  @JoinTable('e2e_pfx_user_tags')
  declare tags?: any[];
}

@YdbEntity('e2e_pfx_tags')
class PfxTagB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
  @ManyToMany(() => PfxUserB, (user) => user.tags)
  declare users?: any[];
}

@YdbEntity(SHARED_TABLE, { ignoreGlobalPrefix: true })
class PfxSharedA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare value: string;
}

@YdbEntity(SHARED_TABLE, { ignoreGlobalPrefix: true })
class PfxSharedB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare value: string;
}

@YdbEntity('e2e_pfx_generated')
class PfxGeneratedA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('e2e_pfx_secret')
class PfxSecretA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('e2e_pfx_secret')
class PfxSecretB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('e2e_pfx_own_plain')
class PfxOwnPlain extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
}

const ENTITIES_B = [PfxUserB, PfxTagB];

const cleanupTables: string[] = [];

let ctx: E2eContext | null = null;

async function execRaw(sql: string, params: Record<string, unknown> = {}) {
  const query = ctx!.executor([sql] as unknown as TemplateStringsArray);
  for (const [name, value] of Object.entries(params)) {
    query.parameter(name, value);
  }
  return (await query) as unknown as Record<string, unknown>[][];
}

async function dropIfExists(table: string): Promise<void> {
  await execRaw(`DROP TABLE IF EXISTS \`${table}\``).catch(() => undefined);
}

beforeAll(async () => {
  ctx = await createE2eContext();
});

afterAll(async () => {
  if (!ctx) return;
  for (const table of [...new Set(cleanupTables)].reverse()) {
    await dropIfExists(table);
  }
  for (const scope of scopes) releaseOrmScope(scope);
  closeE2eContext(ctx);
});

const scopes: ReturnType<typeof createOrmScope>[] = [];

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('table prefix e2e (#315)', () => {
  it('isolates two prefixed services in one DB: DDL/schema sync, CRUD, joins, shared ignored table', async () => {
    if (!ctx) return;
    // Service B: schema sync creates prefixed entity/join tables.
    const syncerB = new YdbSchemaSyncer(ctx.driver, ctx.executor, {
      prefix: PREFIX_B,
    });
    await syncerB.sync(ENTITIES_B);
    cleanupTables.push(
      `${PREFIX_B}e2e_pfx_users`,
      `${PREFIX_B}e2e_pfx_tags`,
      `${PREFIX_B}e2e_pfx_user_tags`,
    );

    // Service A: generated DDL (physical names) executed directly.
    const expectedA = buildExpectedSchemas([PfxUserA, PfxTagA, PfxGeneratedA], {
      prefix: PREFIX_A,
    });
    const plan = planMigration(
      expectedA,
      expectedA.map(() => null),
    );
    for (const sql of plan.up) {
      await ctx.executor([sql] as unknown as TemplateStringsArray);
    }
    cleanupTables.push(
      `${PREFIX_A}e2e_pfx_users`,
      `${PREFIX_A}e2e_pfx_tags`,
      `${PREFIX_A}e2e_pfx_user_tags`,
      `${PREFIX_A}e2e_pfx_generated`,
    );

    // Shared ignored table (no prefix).
    await createTableForEntity(ctx.executor, PfxSharedA);
    cleanupTables.push(SHARED_TABLE);

    const scopeA = createOrmScope('svc-a', { prefix: PREFIX_A });
    const scopeB = createOrmScope('svc-b', { prefix: PREFIX_B });
    scopes.push(scopeA, scopeB);
    configureEntities([PfxUserA, PfxTagA, PfxGeneratedA, PfxSharedA], {
      executor: ctx.executor,
      scope: scopeA,
    });
    configureEntities([PfxUserB, PfxTagB, PfxSharedB], {
      executor: ctx.executor,
      scope: scopeB,
    });

    await PfxUserA.insertMany([
      Object.assign(new PfxUserA(), { uuid: U1, name: 'A-user' }),
    ]);
    await PfxUserB.insertMany([
      Object.assign(new PfxUserB(), { uuid: U1, name: 'B-user' }),
    ]);
    await PfxTagA.insertMany([
      Object.assign(new PfxTagA(), { uuid: T1, name: 'A-tag' }),
    ]);
    await PfxTagB.insertMany([
      Object.assign(new PfxTagB(), { uuid: T1, name: 'B-tag' }),
      Object.assign(new PfxTagB(), { uuid: T2, name: 'B-tag-2' }),
    ]);

    // Join rows in each service namespace.
    await execRaw(
      `UPSERT INTO \`${PREFIX_A}e2e_pfx_user_tags\` (\`e2e_pfx_users_uuid\`, \`e2e_pfx_tags_uuid\`) VALUES ($u, $t)`,
      { u: mapToYdb('Uuid', U1), t: mapToYdb('Uuid', T1) },
    );
    await execRaw(
      `UPSERT INTO \`${PREFIX_B}e2e_pfx_user_tags\` (\`e2e_pfx_users_uuid\`, \`e2e_pfx_tags_uuid\`) VALUES ($u, $t)`,
      { u: mapToYdb('Uuid', U1), t: mapToYdb('Uuid', T2) },
    );

    const userA = await PfxUserA.find({ uuid: U1 });
    expect(userA?.name).toBe('A-user');
    expect(userA?.tags?.map((t: any) => t.name)).toEqual(['A-tag']);
    const userB = await PfxUserB.find({ uuid: U1 });
    expect(userB?.name).toBe('B-user');
    expect(userB?.tags?.map((t: any) => t.name)).toEqual(['B-tag-2']);

    // Shared ignored table readable from both configurations.
    await PfxSharedA.insertMany([
      Object.assign(new PfxSharedA(), { uuid: SHARED_ID, value: 'shared' }),
    ]);
    const sharedB = await PfxSharedB.find({ uuid: SHARED_ID });
    expect(sharedB?.value).toBe('shared');
  }, 60000);

  it('isolates migration bookkeeping, check/revert, and leaves unprefixed tables untouched', async () => {
    if (!ctx) return;
    const migration: YdbMigration = {
      name: MIGRATION_NAME,
      hash: `hash-${MIGRATION_NAME}`,
      async up() {},
      async down() {},
    };
    const runnerA = new YdbMigrationRunner(
      ctx.executor,
      ctx.driver,
      undefined,
      {
        prefix: PREFIX_A,
      },
    );
    const runnerB = new YdbMigrationRunner(
      ctx.executor,
      ctx.driver,
      undefined,
      {
        prefix: PREFIX_B,
      },
    );
    cleanupTables.push(
      `${PREFIX_A}ydb_migrations`,
      `${PREFIX_B}ydb_migrations`,
    );
    await runnerA.run([migration]);
    await runnerB.run([migration]);

    const snapA = await readBookkeepingSnapshot({
      driver: ctx.driver,
      executor: ctx.executor,
      prefix: PREFIX_A,
    });
    const snapB = await readBookkeepingSnapshot({
      driver: ctx.driver,
      executor: ctx.executor,
      prefix: PREFIX_B,
    });
    expect(snapA.exists).toBe(true);
    expect(snapA.records.map((r) => r.name)).toEqual([MIGRATION_NAME]);
    expect(snapB.records.map((r) => r.name)).toEqual([MIGRATION_NAME]);

    // Revert only service A.
    expect(await runnerA.revert([migration])).toBe(MIGRATION_NAME);
    const snapA2 = await readBookkeepingSnapshot({
      driver: ctx.driver,
      executor: ctx.executor,
      prefix: PREFIX_A,
    });
    const snapB2 = await readBookkeepingSnapshot({
      driver: ctx.driver,
      executor: ctx.executor,
      prefix: PREFIX_B,
    });
    expect(snapA2.records).toEqual([]);
    expect(snapB2.records.map((r) => r.name)).toEqual([MIGRATION_NAME]);

    // These runs created no unprefixed bookkeeping entries. The unprefixed
    // table may pre-exist from other tests, so check its content read-only
    // without modifying or dropping it.
    const unprefixed = await new YdbSchemaSyncer(
      ctx.driver,
      ctx.executor,
    ).describeTable('ydb_migrations');
    if (unprefixed) {
      const unprefixedRows = await execRaw(
        'SELECT `name` FROM `ydb_migrations` WHERE `name` = $name',
        { name: mapToYdb('Utf8', MIGRATION_NAME) },
      );
      expect(unprefixedRows[0] ?? []).toEqual([]);
    }
    const prefixedCheck = await execRaw(
      `SELECT name FROM \`${PREFIX_B}ydb_migrations\``,
    );
    expect(prefixedCheck[0]?.length).toBe(1);
  }, 60000);

  it('runs prefixed legacy and stepped migrations: compensation, check --json, repair', async () => {
    if (!ctx) return;
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'ydb-orm-prefix-steps-'),
    );
    const migrationsDir = path.join(tmpDir, 'migrations');
    fs.mkdirSync(migrationsDir, { recursive: true });
    const endpoint = process.env.YDB_ENDPOINT ?? '';
    writeCliConfig(tmpDir, endpoint, { prefix: PREFIX_C });

    const legacyTable = `${PREFIX_C}e2e_legacy_${TS}`;
    const stepTable = `${PREFIX_C}e2e_steps_${TS}`;
    const legacyName = '9223150000000-PrefixLegacy';
    const stepName = '9223150000001-PrefixStep';
    const legacyBody = `export default {
  async up(executor) {
    await executor\`CREATE TABLE \\\`${legacyTable}\\\` (\\\`id\\\` Int64, PRIMARY KEY (\\\`id\\\`))\`;
  },
  async down(executor) {
    await executor\`DROP TABLE \\\`${legacyTable}\\\`\`;
  },
};
`;
    fs.writeFileSync(
      path.join(migrationsDir, `${legacyName}.mjs`),
      legacyBody,
      'utf-8',
    );
    const stepBody = `import { ddl, step, tx } from '@ycforge/ydb-orm';

export default {
  name: '${stepName}',
  steps: [
    step('create', {
      up: ddl('CREATE TABLE \\\`${stepTable}\\\` (\\\`id\\\` Int64, PRIMARY KEY (\\\`id\\\`))'),
      down: ddl('DROP TABLE \\\`${stepTable}\\\`'),
    }),
    step('insert', {
      up: tx(async ({ executor }) => {
        await executor\`INSERT INTO \\\`${stepTable}\\\` (\\\`id\\\`) VALUES (1)\`;
      }),
      down: tx(async ({ executor }) => {
        await executor\`DELETE FROM \\\`${stepTable}\\\`\`;
      }),
    }),
    step('fail-missing', {
      up: ddl('DROP TABLE \\\`${stepTable}_missing_${TS}\\\`'),
      down: ddl('DROP TABLE IF EXISTS \\\`${stepTable}_down_${TS}\\\`'),
    }),
  ],
};
`;
    fs.writeFileSync(
      path.join(migrationsDir, `${stepName}.mjs`),
      stepBody,
      'utf-8',
    );
    const stepHash = createHash('sha256').update(stepBody).digest('hex');

    const cliBin = path.resolve(__dirname, '../../dist/cli/cli.js');
    const authKeyPath = process.env.YDB_AUTHORIZED_KEY_PATH ?? '';
    const cliEnv = {
      ...process.env,
      YDB_ENDPOINT: endpoint,
      YDB_AUTH_TYPE: process.env.YDB_AUTH_TYPE ?? 'anonymous',
      ...(authKeyPath ? { YDB_AUTHORIZED_KEY_PATH: authKeyPath } : {}),
    };
    const runCli = async (args: string[]) => {
      const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(
        cliBin,
      )} ${args.map((arg) => JSON.stringify(arg)).join(' ')}`;
      try {
        const result = await execAsync(command, {
          cwd: tmpDir,
          env: cliEnv,
          timeout: 60000,
        });
        return {
          code: 0,
          stdout: String(result.stdout ?? ''),
          stderr: String(result.stderr ?? ''),
        };
      } catch (error: any) {
        return {
          code: Number(error.code ?? 1),
          stdout: String(error.stdout ?? ''),
          stderr: String(error.stderr ?? ''),
        };
      }
    };
    const checkJson = async () => {
      const result = await runCli([
        'migration:check',
        '--json',
        '--dir',
        migrationsDir,
      ]);
      return {
        ...result,
        report: JSON.parse(result.stdout) as Record<string, any>,
      };
    };

    try {
      const run = await runCli(['migration:run', '--dir', migrationsDir]);
      expect(run.code).not.toBe(0);
      expect(run.stderr).toMatch(/failed at step 3[\s\S]*compensated/);
      expect(
        await new YdbSchemaSyncer(ctx.driver, ctx.executor).describeTable(
          legacyTable,
        ),
      ).not.toBeNull();
      expect(
        await new YdbSchemaSyncer(ctx.driver, ctx.executor).describeTable(
          stepTable,
        ),
      ).toBeNull();

      const failedCheck = await checkJson();
      expect(failedCheck.code).toBe(2);
      expect(failedCheck.report.state).toBe('failed');
      expect(failedCheck.report.failed).toContain(stepName);
      const failedLegacy = failedCheck.report.migrations.find(
        (m: any) => m.name === legacyName,
      );
      expect(failedLegacy).toMatchObject({ applied: true, kind: 'legacy' });
      const failedStep = failedCheck.report.migrations.find(
        (m: any) => m.name === stepName,
      );
      expect(failedStep).toMatchObject({
        applied: false,
        failed: true,
        kind: 'step',
      });
      expect(failedCheck.report.steps.records).toEqual([
        expect.objectContaining({
          migrationId: stepHash,
          stepIndex: 1,
          direction: 'down',
          state: 'applied',
        }),
        expect.objectContaining({
          migrationId: stepHash,
          stepIndex: 2,
          direction: 'down',
          state: 'applied',
        }),
        expect.objectContaining({
          migrationId: stepHash,
          stepIndex: 3,
          direction: 'up',
          state: 'failed',
        }),
      ]);

      const repairedApplied = await runCli([
        'migration:repair',
        stepName,
        '--as-applied',
        '--dir',
        migrationsDir,
      ]);
      expect(repairedApplied.code).toBe(0);
      expect(repairedApplied.stdout).toContain(
        `Marked as applied: ${stepName}`,
      );
      const afterRepair = await readBookkeepingSnapshot({
        driver: ctx.driver,
        executor: ctx.executor,
        prefix: PREFIX_C,
      });
      expect(
        afterRepair.records.find((record) => record.name === legacyName),
      ).toMatchObject({ state: 'applied', kind: 'legacy' });
      expect(
        afterRepair.records.find((record) => record.name === stepName),
      ).toMatchObject({ state: 'applied', kind: 'step' });
      expect(afterRepair.steps?.records).toEqual([
        expect.objectContaining({
          migrationId: stepHash,
          stepIndex: 1,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          migrationId: stepHash,
          stepIndex: 2,
          direction: 'up',
          state: 'applied',
        }),
        expect.objectContaining({
          migrationId: stepHash,
          stepIndex: 3,
          direction: 'up',
          state: 'applied',
        }),
      ]);

      const unprefixedMain = await execRaw(
        'SELECT `name` FROM `ydb_migrations`',
      ).catch(() => [[]]);
      expect(
        (unprefixedMain[0] ?? []).map((row: any) => row.name),
      ).not.toContain(legacyName);
      expect(
        (unprefixedMain[0] ?? []).map((row: any) => row.name),
      ).not.toContain(stepName);
      const unprefixedSteps = await execRaw(
        'SELECT `migration_id` FROM `ydb_migration_steps`',
      ).catch(() => [[]]);
      expect(
        (unprefixedSteps[0] ?? []).map((row: any) => row.migration_id),
      ).not.toContain(stepHash);
    } finally {
      await dropIfExists(stepTable);
      await dropIfExists(legacyTable);
      await dropIfExists(`${PREFIX_C}ydb_migration_steps`);
      await dropIfExists(`${PREFIX_C}ydb_migrations`);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 240000);

  it('isolates own-table withPrefix repositories from the configured table (#324)', async () => {
    if (!ctx) return;
    const baseTable = `${PREFIX_A}e2e_pfx_own_plain`;
    const overrideTable = `${PREFIX_OWN}e2e_pfx_own_plain`;
    for (const tableName of [baseTable, overrideTable]) {
      const sql = `CREATE TABLE \`${tableName}\` (\`uuid\` Uuid, \`name\` Utf8, PRIMARY KEY (\`uuid\`))`;
      await ctx.executor([sql] as unknown as TemplateStringsArray);
    }
    cleanupTables.push(baseTable, overrideTable);

    const scope = createOrmScope('e2e-own-prefix', { prefix: PREFIX_A });
    scopes.push(scope);
    configureEntities([PfxOwnPlain], {
      executor: ctx.executor,
      scope,
    });

    const ROW_A = '77777777-7777-4777-8777-777777777777';
    const ROW_B = '88888888-8888-4888-8888-888888888888';
    await PfxOwnPlain.insertMany([
      Object.assign(new PfxOwnPlain(), { uuid: ROW_A, name: 'base' }),
    ]);
    const override = PfxOwnPlain.withPrefix(PREFIX_OWN);
    await override.insertMany([
      Object.assign(new PfxOwnPlain(), { uuid: ROW_B, name: 'override' }),
    ]);

    expect((await PfxOwnPlain.find({ uuid: ROW_A }))?.name).toBe('base');
    expect(await PfxOwnPlain.find({ uuid: ROW_B })).toBeNull();
    expect((await override.find({ uuid: ROW_B }))?.name).toBe('override');
    expect(await override.find({ uuid: ROW_A })).toBeNull();

    await override.updateBy({ uuid: ROW_B }, { name: 'updated' });
    expect((await override.find({ uuid: ROW_B }))?.name).toBe('updated');
    expect((await PfxOwnPlain.find({ uuid: ROW_A }))?.name).toBe('base');
  }, 60000);

  it('creates envelope keys/jobs/audit per prefix and encrypts/reads rows in its own configuration', async () => {
    if (!ctx) return;
    cleanupTables.push(
      `${PREFIX_A}e2e_pfx_secret`,
      `${PREFIX_B}e2e_pfx_secret`,
      `${PREFIX_A}ydb_encryption_jobs`,
      `${PREFIX_A}ydb_encryption_audit`,
      `${PREFIX_B}ydb_encryption_jobs`,
      `${PREFIX_B}ydb_encryption_audit`,
    );
    const stackA = authenticatedStubEncryptionStack('pfxA');
    const stackB = authenticatedStubEncryptionStack('pfxB');
    const scopeA = createOrmScope('enc-a', { prefix: PREFIX_A });
    const scopeB = createOrmScope('enc-b', { prefix: PREFIX_B });
    scopes.push(scopeA, scopeB);
    const syncerA = new YdbSchemaSyncer(ctx.driver, ctx.executor, {
      prefix: PREFIX_A,
    });
    const syncerB = new YdbSchemaSyncer(ctx.driver, ctx.executor, {
      prefix: PREFIX_B,
    });
    configureEntities([PfxSecretA], {
      executor: ctx.executor,
      scope: scopeA,
      encryptionSchemaInspector: syncerA,
      encryption: {
        mode: 'per-entity',
        master: {
          readProviders: [stackA.master],
          writeProvider: stackA.master,
        },
        data: { readProviders: [stackA.data], writeProvider: stackA.data },
        blindIndex: {
          readProviders: [stackA.blindIndex],
          writeProvider: stackA.blindIndex,
        },
      },
    });
    configureEntities([PfxSecretB], {
      executor: ctx.executor,
      scope: scopeB,
      encryptionSchemaInspector: syncerB,
      encryption: {
        mode: 'per-entity',
        master: {
          readProviders: [stackB.master],
          writeProvider: stackB.master,
        },
        data: { readProviders: [stackB.data], writeProvider: stackB.data },
        blindIndex: {
          readProviders: [stackB.blindIndex],
          writeProvider: stackB.blindIndex,
        },
      },
    });
    const managerA = getEncryptionManager(scopeA);
    const managerB = getEncryptionManager(scopeB);
    await managerA.init();
    await managerB.init();
    await syncerA.sync([PfxSecretA], {
      encryption: { mode: 'per-entity', tenantDescriptors: [] },
    });
    await syncerB.sync([PfxSecretB], {
      encryption: { mode: 'per-entity', tenantDescriptors: [] },
    });

    await PfxSecretA.insertMany([
      Object.assign(new PfxSecretA(), { uuid: SECRET_ID, secret: 'secret-A' }),
    ]);
    await PfxSecretB.insertMany([
      Object.assign(new PfxSecretB(), { uuid: SECRET_ID, secret: 'secret-B' }),
    ]);
    const rowA = await PfxSecretA.find({ uuid: SECRET_ID });
    const rowB = await PfxSecretB.find({ uuid: SECRET_ID });
    expect(rowA?.secret).toBe('secret-A');
    expect(rowB?.secret).toBe('secret-B');

    const statusA = await managerA.status();
    expect(statusA.entities.map((e) => e.tableName)).toEqual([
      `${PREFIX_A}e2e_pfx_secret`,
    ]);
    const statusB = await managerB.status();
    expect(statusB.entities.map((e) => e.tableName)).toEqual([
      `${PREFIX_B}e2e_pfx_secret`,
    ]);
    const verifiedA = await managerA.verify({ entity: PfxSecretA.name });
    expect(verifiedA.complete).toBe(true);
    expect(verifiedA.issues).toEqual([]);
    // The raw row in service A is ciphertext, not plaintext.
    const raw = await execRaw(
      `SELECT secret FROM \`${PREFIX_A}e2e_pfx_secret\` WHERE uuid = $id`,
      { id: mapToYdb('Uuid', SECRET_ID) },
    );
    expect(raw[0]?.[0]?.secret).toBeInstanceOf(Uint8Array);
  }, 90000);
});
