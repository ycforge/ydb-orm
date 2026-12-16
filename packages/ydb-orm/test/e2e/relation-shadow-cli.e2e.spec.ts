import 'reflect-metadata';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  createE2eContext,
  closeE2eContext,
  hasYdbCredentials,
  writeCliConfig,
  type E2eContext,
} from './setup.js';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  configureEntities,
} from '../../src/index.js';

@YdbEntity('cli_shadow_orgs')
class CliShadowOrgEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('cli_shadow_orders')
class CliShadowOrderEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => CliShadowOrgEntity)
  organization?: CliShadowOrgEntity;
}

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let ctx: E2eContext | null = null;
let tmpDir = '';

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

const ENTITIES_MODULE = `
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
} from '@ycforge/ydb-orm';

class CliShadowOrg extends YdbBaseEntity {}
YdbEntity('cli_shadow_orgs')(CliShadowOrg);
YdbPrimaryColumn('Uuid')(CliShadowOrg.prototype, 'id');
YdbPrimaryColumn('Utf8')(CliShadowOrg.prototype, 'region_id');
YdbColumn('Utf8')(CliShadowOrg.prototype, 'name');

class CliShadowOrder extends YdbBaseEntity {}
YdbEntity('cli_shadow_orders')(CliShadowOrder);
YdbPrimaryColumn('Uuid')(CliShadowOrder.prototype, 'id');
YdbColumn('Utf8')(CliShadowOrder.prototype, 'title');
ManyToOne(() => CliShadowOrg)(CliShadowOrder.prototype, 'organization');

export { CliShadowOrg, CliShadowOrder };
`;

function writeEntities(dir: string): void {
  fs.writeFileSync(path.join(dir, 'cli-entities.mjs'), ENTITIES_MODULE, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'ydb-orm.config.mjs'),
    `import { AnonymousCredentialsProvider } from '@ydbjs/auth/anonymous';
import { CliShadowOrg, CliShadowOrder } from './cli-entities.mjs';

export default {
  endpoint: ${JSON.stringify(process.env.YDB_ENDPOINT ?? '')},
  credentialsProvider: new AnonymousCredentialsProvider(),
  driverOptions: { 'ydb.sdk.enable_discovery': false },
  entities: [CliShadowOrg, CliShadowOrder],
};
`,
    'utf8',
  );
}

describeE2e()('relation shadow FK: CLI migration flow', () => {
  beforeAll(async () => {
    ctx = await createE2eContext();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-shadow-cli-'));
    writeCliConfig(
      tmpDir,
      process.env.YDB_ENDPOINT ?? 'grpc://localhost:2136/local',
    );
    writeEntities(tmpDir);
    if (ctx) {
      for (const table of ['cli_shadow_orders', 'cli_shadow_orgs']) {
        await ctx.executor([
          `DROP TABLE IF EXISTS \`${table}\``,
        ] as unknown as TemplateStringsArray);
      }
    }
  }, 60_000);

  afterAll(async () => {
    if (ctx) {
      for (const table of ['cli_shadow_orders', 'cli_shadow_orgs']) {
        await ctx.executor([
          `DROP TABLE IF EXISTS \`${table}\``,
        ] as unknown as TemplateStringsArray);
      }
      closeE2eContext(ctx);
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }, 60_000);

  it('generates, applies and then bootstraps/CRUDs shadow columns', async () => {
    if (!ctx) return;
    const cliBin = path.resolve(__dirname, '../../dist/cli/cli.js');
    const migrationsDir = path.join(tmpDir, 'migrations');
    fs.mkdirSync(migrationsDir, { recursive: true });

    const generated = await execAsync(
      `node ${cliBin} migration:generate InitShadow --dir ${migrationsDir}`,
      {
        cwd: tmpDir,
        timeout: 60_000,
        env: { ...process.env, YDB_ENDPOINT: process.env.YDB_ENDPOINT ?? '' },
      },
    );
    expect(generated.stdout).toContain('Migration generated');
    const files = fs.readdirSync(migrationsDir);
    expect(files).toHaveLength(1);
    const migration = fs.readFileSync(
      path.join(migrationsDir, files[0]),
      'utf8',
    );
    // #313: generated step migrations use ddl(`…`) template literals, so
    // backticks identifiers are TS-escaped in the source text.
    expect(migration).toContain('\\`organizationId\\` Uuid');
    expect(migration).toContain('\\`organizationRegionId\\` Utf8');

    await execAsync(`node ${cliBin} migration:run --dir ${migrationsDir}`, {
      cwd: tmpDir,
      timeout: 60_000,
      env: { ...process.env, YDB_ENDPOINT: process.env.YDB_ENDPOINT ?? '' },
    });

    configureEntities([CliShadowOrgEntity, CliShadowOrderEntity], {
      executor: ctx.executor,
    });

    const org = new CliShadowOrgEntity();
    org.id = crypto.randomUUID();
    org.region_id = 'eu';
    org.name = 'CLI Org';
    await CliShadowOrgEntity.insertMany([org]);

    const order = new CliShadowOrderEntity();
    order.id = crypto.randomUUID();
    order.title = 'CLI order';
    order.organization = { id: org.id, region_id: 'eu' } as CliShadowOrgEntity;
    await CliShadowOrderEntity.insertMany([order]);

    const found = await CliShadowOrderEntity.find({ id: order.id });
    expect(found).not.toBeNull();
    await found!.loadRelations(['organization']);
    expect(found!.organization?.name).toBe('CLI Org');

    const again = await execAsync(
      `node ${cliBin} migration:generate Second --dir ${migrationsDir}`,
      {
        cwd: tmpDir,
        timeout: 60_000,
        env: { ...process.env, YDB_ENDPOINT: process.env.YDB_ENDPOINT ?? '' },
      },
    );
    expect(again.stdout).toMatch(/no schema changes|No schema changes/i);
    expect(fs.readdirSync(migrationsDir)).toHaveLength(1);
  }, 120_000);
});
