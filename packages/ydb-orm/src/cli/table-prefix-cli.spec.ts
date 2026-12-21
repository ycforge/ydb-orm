import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { loadCliConfig, type YdbCliConfig } from './config.js';
import { runMigrationVerification } from './migration-verify.js';
import {
  schemaTableOptions,
  validatePrefixedConfigTables,
} from './schema-preflight.js';
import {
  INVALID_TABLE_PREFIX,
  PREFIX_UNSUPPORTED,
} from '../core/table-names.js';
import {
  JoinTable,
  ManyToMany,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantEntity,
  YdbTenantKey,
} from '../index.js';
import type { Driver } from '@ydbjs/core';
import type { YdbExecutor } from '../core/interfaces.js';

const LONG_TABLE = `l_${'x'.repeat(250)}`;

@YdbEntity(LONG_TABLE)
class CliLongEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

@YdbEntity('cli_ok_entities')
class CliOkEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('cli_envelope_entities')
class CliEnvelopeEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbEncrypted({ blindIndex: false })
  secret!: string;
}

@YdbTenantEntity({ name: 'cli-tenant' })
@YdbEntity('cli_tenant_entities')
class CliTenantEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

@YdbEntity('cli_bound_entities')
class CliBoundEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Uuid')
  @YdbTenantKey(() => CliTenantEntity, (tenant) => tenant.uuid)
  tenant_id!: string;
}

@YdbEntity('cli_m2m_parents')
class CliM2MParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @ManyToMany(() => CliM2MChild, (child) => child.parents)
  @JoinTable('cli_m2m_join')
  children?: any[];
}

@YdbEntity('cli_m2m_children')
class CliM2MChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @ManyToMany(() => CliM2MParent, (parent) => parent.children)
  parents?: any[];
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected error code ${code}`);
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-prefix-cli-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeConfig(body: string): void {
  fs.writeFileSync(
    path.join(dir, 'ydb-orm.config.mjs'),
    `export default {\n` +
      `  endpoint: 'grpc://cfg:2136/local',\n` +
      `  credentialsProvider: { getToken: async () => 'token' },\n` +
      `${body}\n};`,
    'utf-8',
  );
}

describe('CLI config prefix validation (#315)', () => {
  it('loads a valid prefix offline', async () => {
    writeConfig(`  prefix: 'billing_',`);
    const config = await loadCliConfig(undefined, dir);
    expect(config.prefix).toBe('billing_');
  });

  it('rejects an invalid prefix at config load before any connection', async () => {
    for (const value of ['', 'bad prefix', '9_']) {
      writeConfig(`  prefix: ${JSON.stringify(value)},`);
      await expect(loadCliConfig(undefined, dir)).rejects.toMatchObject({
        code: INVALID_TABLE_PREFIX,
      });
    }
  });

  it('rejects directly configured internal table collisions with reserved names', async () => {
    writeConfig(
      `  prefix: 'billing_',\n` +
        `  encryption: {\n` +
        `    mode: 'full',\n` +
        `    master: { readProviders: [], writeProvider: {} },\n` +
        `    data: { readProviders: [], writeProvider: {} },\n` +
        `    jobs: { tableName: 'ydb_migrations' },\n` +
        `  },`,
    );
    await expect(loadCliConfig(undefined, dir)).rejects.toThrow(
      /Duplicate table name "billing_ydb_migrations"/,
    );
  });

  it('passes the prefix into verification snapshot/schema callbacks and read-only path', async () => {
    const driver = {} as Driver;
    const executor = {} as YdbExecutor;
    const inspectBookkeeping = jest.fn((_deps: unknown) =>
      Promise.resolve({
        exists: false,
        legacy: false,
        records: [],
      }),
    );
    const verifySchema = jest.fn(() => Promise.resolve([]));
    const io = { stdout: jest.fn(), stderr: jest.fn() };
    await runMigrationVerification({
      command: 'migration:check',
      migrationsDir: dir,
      prefix: 'billing_',
      io,
      connect: () =>
        Promise.resolve({ driver, executor, close: () => undefined }),
      loadMigrations: () => Promise.resolve([]),
      inspectBookkeeping,
      verifySchema,
      entities: [],
    } as any);
    expect(inspectBookkeeping).toHaveBeenCalledWith({
      driver,
      executor,
      prefix: 'billing_',
    });
    // No entities → schema verification is not invoked.
    expect(verifySchema).not.toHaveBeenCalled();
  });

  it('resolves the --prefix preflight override without touching the configured prefix', () => {
    const overlongConfig = {
      endpoint: 'grpc://cfg:2136/local',
      prefix: 'billing_',
      entities: [CliLongEntity],
    };
    expectCode(
      () => validatePrefixedConfigTables(overlongConfig),
      INVALID_TABLE_PREFIX,
    );
    expect(() =>
      validatePrefixedConfigTables(overlongConfig, 's_'),
    ).not.toThrow();
    expect(schemaTableOptions(overlongConfig, 's_')).toEqual({
      prefix: 'billing_',
      ownTablePrefixOverride: 's_',
    });

    const plainConfig = {
      endpoint: 'grpc://cfg:2136/local',
      entities: [CliOkEntity],
    };
    expect(() =>
      validatePrefixedConfigTables(plainConfig, 'svc_'),
    ).not.toThrow();
    expect(schemaTableOptions(plainConfig, 'svc_')).toEqual({
      ownTablePrefixOverride: 'svc_',
    });
    expectCode(
      () => validatePrefixedConfigTables(plainConfig, 'bad prefix'),
      INVALID_TABLE_PREFIX,
    );
    expectCode(
      () => validatePrefixedConfigTables(plainConfig, ''),
      INVALID_TABLE_PREFIX,
    );
  });

  it('does not let a valid --prefix hide a configured internal-name error', () => {
    const config = {
      endpoint: 'grpc://cfg:2136/local',
      prefix: 'billing_',
      entities: [CliOkEntity],
      encryption: {
        mode: 'legacy',
        jobs: { tableName: 'ydb_migrations' },
      },
    };
    expect(() =>
      validatePrefixedConfigTables(config as unknown as YdbCliConfig, 'short_'),
    ).toThrow(/reserved migration table|Duplicate table name/);
  });

  it('rejects mixed eligible/ineligible lists for each restriction in CLI preflight', () => {
    const override = 'svc_';
    for (const entity of [
      CliEnvelopeEntity,
      CliTenantEntity,
      CliBoundEntity,
      CliM2MParent,
      CliM2MChild,
    ]) {
      const config = {
        endpoint: 'grpc://cfg:2136/local',
        entities: [CliOkEntity, entity],
      };
      expectCode(
        () => validatePrefixedConfigTables(config, override),
        PREFIX_UNSUPPORTED,
      );
    }
    // Without the override flag the configured prefix keeps supporting them.
    expect(() =>
      validatePrefixedConfigTables({
        endpoint: 'grpc://cfg:2136/local',
        prefix: 'billing_',
        entities: [CliEnvelopeEntity],
      }),
    ).not.toThrow();
  });

  it('renders the prefixed bookkeeping table name when it is missing', async () => {
    const out: string[] = [];
    await runMigrationVerification({
      command: 'migration:check',
      migrationsDir: dir,
      prefix: 'billing_',
      io: { stdout: (line: string) => out.push(line), stderr: () => undefined },
      connect: () =>
        Promise.resolve({
          driver: {} as Driver,
          executor: {} as YdbExecutor,
          close: () => undefined,
        }),
      loadMigrations: () => Promise.resolve([]),
      inspectBookkeeping: () =>
        Promise.resolve({ exists: false, legacy: false, records: [] }),
      entities: [],
    } as any);
    expect(out).toContain(
      'Bookkeeping table billing_ydb_migrations does not exist yet — ' +
        'no migrations have been applied (nothing was created).',
    );
  });
});
