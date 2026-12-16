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
import { loadCliConfig } from './config.js';
import { runMigrationVerification } from './migration-verify.js';
import { INVALID_TABLE_PREFIX } from '../core/table-names.js';
import type { Driver } from '@ydbjs/core';
import type { YdbExecutor } from '../core/interfaces.js';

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
