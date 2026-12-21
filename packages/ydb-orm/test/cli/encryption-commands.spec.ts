/* eslint-disable @typescript-eslint/require-await -- mocks implement async contracts without awaiting */
import 'reflect-metadata';
import { jest } from '@jest/globals';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../../src/cli/args.js';
import {
  entityDiscoverySourceId,
  runEncryptionCommand,
  tenantsFileSourceId,
  type CliEncryptionManager,
} from '../../src/cli/encryption-commands.js';
import type { EncryptionIo } from '../../src/cli/encryption-output.js';
import { jobRunExitCode } from '../../src/cli/encryption-output.js';
import { cliFailure } from '../../src/cli/failure.js';
import { exitCodeOf } from '../../src/cli/exit-codes.js';
import type {
  YdbEncryptionJobHandle,
  YdbEncryptionJobRunResult,
  YdbEncryptionJobStatus,
  YdbTenantIdentityInput,
} from '../../src/encryption/jobs/job-types.js';
import type {
  YdbEncryptionStatus,
  YdbEncryptionVerifyReport,
} from '../../src/encryption/runtime/ydb-encryption-manager.js';
import { createScriptedExecutor } from '../helpers/ydb-mock.js';
import {
  DOC_ID,
  ORG_ID,
  ORG_PK,
  createManagerHarness,
  ManagerDocument,
} from '../helpers/encryption-manager-harness.js';
import type { YdbRetiredEekRecord } from '../../src/encryption/escrow/retired-eek.js';
import { buildRetiredEekRecord } from '../../src/encryption/escrow/jsonl-sink.js';
import { YdbEncryptionError } from '../../src/encryption/errors.js';

const PK = `["pk:v1",[["id","Uuid","550e8400-e29b-41d4-a716-446655440000"]]]`;
const TENANT = `{"name":"public","primaryKeyValue":${JSON.stringify(PK)}}`;
const TENANT_B = `{"name":"public","primaryKeyValue":${JSON.stringify(
  `["pk:v1",[["id","Uuid","11111111-1111-4111-8111-111111111111"]]]`,
)}}`;

interface Capture {
  io: EncryptionIo;
  stdout: string[];
  stderr: string[];
}

function capture(): Capture {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    stdout,
    stderr,
  };
}

function jsonOf(captured: Capture): Record<string, any> {
  return JSON.parse(captured.stdout.join('\n')) as Record<string, any>;
}

function cleanVerification(): YdbEncryptionVerifyReport {
  return {
    checkedRows: 1,
    okRows: 1,
    issues: [],
    coverageLimitations: [],
    complete: true,
    unverifiedRows: 0,
  };
}

function emptyStatus(): YdbEncryptionStatus {
  return {
    mode: 'full',
    keyspaces: [],
    entities: [],
    jobs: [],
    migrationCounts: [],
  };
}

function rotationStatus(mode: 'full' | 'per-tenant' = 'full') {
  return {
    ...emptyStatus(),
    keyspaces: [
      {
        name: 'public',
        keysTable: 'public_tenant_keys',
        tekId: 'tek-1',
        currentVersion: '1',
        latestVersion: '1',
        versions: [],
      },
    ],
    entities: [
      {
        entityName: 'order',
        tableName: 'orders',
        mode,
        eekLifetime: 'persistent',
        tenantBinding: 'public',
      },
    ],
  };
}

function completedResult(
  overrides: Partial<YdbEncryptionJobRunResult> = {},
): YdbEncryptionJobRunResult {
  return {
    jobId: 'job-1',
    kind: 'rotateTek',
    state: 'completed',
    batchesProcessed: 1,
    rowsProcessed: 1,
    ...overrides,
  };
}

function jobStatus(
  overrides: Partial<YdbEncryptionJobStatus> = {},
): YdbEncryptionJobStatus {
  return {
    jobId: 'job-1',
    kind: 'rotateTek',
    state: 'pending',
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function handle(
  result: YdbEncryptionJobRunResult = completedResult(),
): YdbEncryptionJobHandle {
  return {
    jobId: result.jobId,
    kind: result.kind,
    run: jest.fn(async () => result),
    status: jest.fn(async () => jobStatus()),
    result: jest.fn(async () => result),
  };
}

function createMockManager(
  overrides: Record<string, unknown> = {},
  // The mock methods are intentionally untyped: assertions read their captured
  // arguments, which differ per command.
): Record<string, any> {
  const manager = {
    init: jest.fn(async () => ({
      createdTables: [],
      createdColumns: [],
      verifiedTables: [],
    })),
    status: jest.fn(async () => emptyStatus()),
    verify: jest.fn(async () => cleanVerification()),
    createMissingTek: jest.fn(async () => handle()),
    rotateTek: jest.fn(async () => handle()),
    rewrapMek: jest.fn(async () => handle()),
    rotateEek: jest.fn(async () => handle()),
    moveTenant: jest.fn(async () => handle()),
    resetJobLeasesAfterRestore: jest.fn(async () => ({
      jobTable: 'ydb_encryption_jobs',
      resetJobs: 2,
    })),
    disableTek: jest.fn(async () => undefined),
    enableTek: jest.fn(async () => undefined),
    destroyTek: jest.fn(async () => ({
      destroyed: true as const,
      referencesScanned: 12,
      latestVersionPreserved: '3',
      auditId: 'audit-1',
    })),
    getJobHandle: jest.fn(async () => handle()),
    jobStatus: jest.fn(async () => jobStatus()),
    ...overrides,
  };
  return manager;
}

function deps(
  manager: ReturnType<typeof createMockManager>,
  io: EncryptionIo,
  extra: Record<string, unknown> = {},
) {
  return {
    manager: manager as unknown as CliEncryptionManager,
    io,
    ...extra,
  };
}

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ydb-orm-enc-cli-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function assertNoDml(calls: readonly { sql: string }[]): void {
  for (const call of calls) {
    expect(call.sql).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|UPSERT|CREATE|ALTER|DROP|TRUNCATE)\b/i,
    );
  }
}

async function expectExitCode(
  promise: Promise<unknown>,
  expected: number,
): Promise<unknown> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(exitCodeOf(error)).toBe(expected);
  return error;
}

describe('encryption:init', () => {
  it('calls init({dryRun:false}) and writes JSON only to stdout', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:init', '--json']),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.init).toHaveBeenCalledWith({ dryRun: false });
    expect(JSON.parse(captured.stdout.join('\n'))).toEqual({
      command: 'encryption:init',
      exitCode: 0,
      dryRun: false,
      result: { createdTables: [], createdColumns: [], verifiedTables: [] },
    });
    expect(captured.stderr).toEqual([]);
  });

  it('passes dryRun and renders the plan (text mode)', async () => {
    const manager = createMockManager({
      init: jest.fn(async () => ({
        createdTables: ['ydb_encryption_jobs'],
        createdColumns: [{ table: 'orders', columns: ['_ydb_envelope'] }],
        verifiedTables: [],
      })),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:init', '--dry-run']),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.init).toHaveBeenCalledWith({ dryRun: true });
    expect(captured.stdout.join('\n')).toContain('no DDL is executed');
    expect(captured.stdout.join('\n')).toContain(
      'would create tables: ydb_encryption_jobs',
    );
    expect(captured.stdout.join('\n')).toContain(
      'would add columns on orders: _ydb_envelope',
    );
  });
});

describe('encryption:status', () => {
  it('maps filters to the manager query and filters --job locally', async () => {
    const manager = createMockManager({
      status: jest.fn(async () => ({
        ...emptyStatus(),
        jobs: [statusJob('job-1', 'pending'), statusJob('job-2', 'failed')],
      })),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:status',
        '--keyspace',
        'public',
        '--entity',
        'order',
        '--state',
        'pending',
        '--job',
        'job-2',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.status).toHaveBeenCalledWith({
      keyspace: 'public',
      entity: 'order',
      state: 'pending',
    });
    const report = jsonOf(captured);
    expect(report.command).toBe('encryption:status');
    expect(report.exitCode).toBe(0);
    expect(
      report.status.jobs.map((job: { jobId: string }) => job.jobId),
    ).toEqual(['job-2']);
    expect(captured.stderr).toEqual([]);
  });

  it('distinguishes missing keys, disabled keys, provider failures and jobs', async () => {
    const manager = createMockManager({
      status: jest.fn(async () => ({
        mode: 'full' as const,
        keyspaces: [
          {
            name: 'public',
            keysTable: 'public_tenant_keys',
            versions: [],
            issues: ['KEY_STATE_MISSING'],
          },
          {
            name: 'acme',
            keysTable: 'acme_tenant_keys',
            tekId: 'tek-1',
            currentVersion: '2',
            latestVersion: '2',
            versions: [
              {
                version: '2',
                status: 'disabled' as const,
                mekProviderId: 'mek.old:v1',
                dataProviderId: 'data.old:v1',
                keyFormatId: 'fmt:v1',
              },
            ],
            issues: [
              'CURRENT_KEY_DISABLED',
              'MEK_PROVIDER_NOT_REGISTERED',
              'DATA_PROVIDER_NOT_REGISTERED',
            ],
          },
        ],
        entities: [],
        jobs: [statusJob('job-1', 'pending')],
        migrationCounts: [],
      })),
    });
    const captured = capture();

    await runEncryptionCommand(
      parseArgs(['encryption:status']),
      deps(manager, captured.io),
    );

    const text = captured.stdout.join('\n');
    expect(text).toContain('keys are missing for this tenant');
    expect(text).toContain('the current key version is disabled');
    expect(text).toContain('an MEK provider is not registered');
    expect(text).toContain('a data crypto provider is not registered');
    expect(text).toContain('job-1 rotateTek pending (not started)');
  });

  it('issues no DML/DDL (scripted executor)', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `mgr_local_tenant_keys`/).returns([]);
    db.expect(/FROM `mgr_org_tenant_keys`/).returns([]);
    db.expect(/^SELECT `job_id`, `kind`,/).returns([]);
    db.expect('SELECT COUNT(*) AS c FROM `mgr_documents`').returnsRows({
      c: 0n,
    });
    db.expect('`_ydb_enc_scheme` IS NULL').returnsRows({ c: 0n });
    db.expect('`_ydb_enc_scheme` IS NOT NULL').returnsRows({ c: 0n });
    db.expect('SELECT COUNT(*) AS c FROM `mgr_local_orgs`').returnsRows({
      c: 0n,
    });
    db.expect('`_ydb_enc_scheme` IS NULL').returnsRows({ c: 0n });
    db.expect('`_ydb_enc_scheme` IS NOT NULL').returnsRows({ c: 0n });
    const { manager } = createManagerHarness({ db });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:status', '--json']),
      deps(manager, captured.io),
    );

    db.assertComplete();
    expect(code).toBe(0);
    assertNoDml(db.calls);
    expect(jsonOf(captured).command).toBe('encryption:status');
  });
});

function statusJob(
  jobId: string,
  state: YdbEncryptionJobStatus['state'],
): YdbEncryptionJobStatus {
  return {
    jobId,
    kind: 'rotateTek',
    state,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
  };
}

describe('encryption:verify', () => {
  it('returns exit 2 and reports every issue without plaintext', async () => {
    const manager = createMockManager({
      verify: jest.fn(async () => ({
        ...cleanVerification(),
        checkedRows: 2,
        okRows: 1,
        issues: [
          {
            tableName: 'orders',
            pk: ORG_PK,
            code: 'ENVELOPE_PARSE_FAILED',
            detail: 'row envelope could not be parsed',
          },
        ],
      })),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:verify', '--json']),
      deps(manager, captured.io),
    );

    expect(code).toBe(2);
    const report = jsonOf(captured);
    expect(report.exitCode).toBe(2);
    expect(report.verification.issues).toHaveLength(1);
    expect(captured.stdout.join('\n')).not.toContain('secret');
    expect(captured.stderr).toEqual([]);
  });

  it('loops over resumable pages and merges counters', async () => {
    const verify = jest
      .fn<() => Promise<YdbEncryptionVerifyReport>>()
      .mockResolvedValueOnce({
        ...cleanVerification(),
        checkedRows: 2,
        okRows: 2,
        complete: false,
        checkpoint: 'cp-1',
      })
      .mockResolvedValueOnce({
        ...cleanVerification(),
        checkedRows: 1,
        okRows: 1,
        complete: true,
      });
    const manager = createMockManager({ verify });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:verify', '--batch-size', '2', '--json']),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenNthCalledWith(1, { batchSize: 2 });
    expect(verify).toHaveBeenNthCalledWith(2, {
      batchSize: 2,
      checkpoint: 'cp-1',
    });
    const report = jsonOf(captured);
    expect(report.verification.checkedRows).toBe(3);
    expect(report.verification.complete).toBe(true);
  });

  it('issues no DML/DDL for a legacy row (scripted executor)', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `mgr_documents`/).returnsRows({
      id: DOC_ID,
      orgId: ORG_ID,
      secret: null,
      lazySecret: null,
      _ydb_enc_scheme: null,
      _ydb_envelope: null,
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:verify', '--json']),
      deps(manager, captured.io),
    );

    db.assertComplete();
    expect(code).toBe(0);
    assertNoDml(db.calls);
    expect(jsonOf(captured).verification.unverifiedRows).toBe(1);
  });
});

describe('encryption:tek:create', () => {
  it('passes one explicit tenant and runs the job', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.createMissingTek).toHaveBeenCalledWith({
      keyspace: 'public',
      tenants: [{ name: 'public', primaryKeyValue: PK }],
    });
    expect(jsonOf(captured).job.state).toBe('completed');
  });

  it('streams --tenants-file with a stable sourceId and never echoes it', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    const secretTenant = 'sensitive-tenant-name';
    writeFileSync(
      file,
      `${JSON.stringify({ name: 'public', primaryKeyValue: PK })}\n` +
        `${JSON.stringify({ name: 'public', primaryKeyValue: PK })}\n`,
    );
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--tenants-file',
        file,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    const input = manager.createMissingTek.mock.calls[0][0] as {
      tenants: AsyncIterable<YdbTenantIdentityInput>;
      sourceId: string;
    };
    expect(input.sourceId).toBe(tenantsFileSourceId('public', file));
    const identities: YdbTenantIdentityInput[] = [];
    for await (const identity of input.tenants) identities.push(identity);
    expect(identities).toHaveLength(2);
    expect(captured.stdout.join('\n')).not.toContain(secretTenant);
    expect(captured.stdout.join('\n')).not.toContain(PK);
    expect(captured.stderr.join('\n')).not.toContain(PK);
  });

  it('dry-run counts the file without creating a job', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ name: 'public', primaryKeyValue: PK })}\n`,
    );
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--tenants-file',
        file,
        '--dry-run',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.createMissingTek).not.toHaveBeenCalled();
    const report = jsonOf(captured);
    expect(report.dryRun).toBe(true);
    expect(report.plan).toContain('tenants: 1');
  });

  it('labels --from-entity discovery as best-effort and incomplete', async () => {
    const discovered: YdbTenantIdentityInput[] = [
      { name: 'public', primaryKeyValue: PK },
    ];
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--from-entity',
        'order',
        '--json',
      ]),
      deps(manager, captured.io, {
        discoverTenants: () =>
          (async function* () {
            for (const identity of discovered) yield identity;
          })(),
      }),
    );

    expect(code).toBe(0);
    const input = manager.createMissingTek.mock.calls[0][0] as {
      tenants: AsyncIterable<YdbTenantIdentityInput>;
      sourceId: string;
    };
    expect(input.sourceId).toBe(entityDiscoverySourceId('public', 'order'));
    const identities: YdbTenantIdentityInput[] = [];
    for await (const identity of input.tenants) identities.push(identity);
    expect(identities).toEqual(discovered);
    const report = jsonOf(captured);
    expect(report.discovery).toMatchObject({
      mode: 'from-entity',
      bestEffort: true,
      complete: false,
    });
  });
});

describe('encryption:tek:rotate / mek:rewrap / eek:rotate', () => {
  it('maps rotation flags and closes a 0600 escrow file', async () => {
    const dir = tempDir();
    const output = join(dir, 'eek.jsonl');
    const manager = createMockManager({
      status: jest.fn(async () => rotationStatus()),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:rotate',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--strategy',
        'rewrap-eek',
        '--batch-size',
        '25',
        '--output',
        output,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    const input = manager.rotateTek.mock.calls[0][0] as {
      strategy: string;
      batchSize: number;
      escrow: { outputPath: string; sink: unknown };
    };
    expect(input.strategy).toBe('rewrap-eek');
    expect(input.batchSize).toBe(25);
    expect(input.escrow.outputPath).toBe(output);
    expect(input.escrow.sink).toBeDefined();
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(readFileSync(output, 'utf8')).toBe('');
    expect(jsonOf(captured).escrow).toEqual({ outputPath: output });
  });

  it('dry-run of rotation creates nothing', async () => {
    const manager = createMockManager({
      status: jest.fn(async () => rotationStatus()),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:rotate',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--strategy',
        'reencrypt-data',
        '--dry-run',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.rotateTek).not.toHaveBeenCalled();
    expect(manager.status).toHaveBeenCalledWith({ keyspace: 'public' });
    const report = jsonOf(captured);
    expect(report.dryRun).toBe(true);
    expect(report.statements.length).toBeGreaterThan(0);
    expect(report.plan.join('\n')).toContain('tables touched:');
  });

  it('rejects an invalid strategy for the keyspace mode in dry-run and execution', async () => {
    for (const dryRun of [true, false]) {
      const manager = createMockManager({
        status: jest.fn(async () => rotationStatus('per-tenant')),
      });
      const captured = capture();
      const argv = [
        'encryption:tek:rotate',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--strategy',
        'rewrap-eek',
        ...(dryRun ? ['--dry-run'] : []),
      ];

      await expect(
        runEncryptionCommand(parseArgs(argv), deps(manager, captured.io)),
      ).rejects.toThrow(/rewrap-eek is only valid for mode "full"/);
      expect(manager.rotateTek).not.toHaveBeenCalled();
    }
  });

  it('maps mek:rewrap filters', async () => {
    const manager = createMockManager();
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:mek:rewrap',
        '--keyspace',
        'public',
        '--entity',
        'order',
        '--batch-size',
        '10',
      ]),
      deps(manager, captured.io),
    );

    expect(manager.rewrapMek).toHaveBeenCalledWith({
      keyspaces: ['public'],
      entities: ['order'],
      batchSize: 10,
    });
  });

  it('maps eek:rotate entity/pk and opens the escrow file', async () => {
    const dir = tempDir();
    const output = join(dir, 'eek.jsonl');
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:eek:rotate',
        '--entity',
        'order',
        '--pk',
        PK,
        '--output',
        output,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    const input = manager.rotateEek.mock.calls[0][0] as {
      entity: string;
      pk: string;
      escrow: { outputPath: string };
    };
    expect(input.entity).toBe('order');
    expect(input.pk).toBe(PK);
    expect(input.escrow.outputPath).toBe(output);
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(captured.stdout.join('\n')).not.toContain('wrappedKey');
  });

  it('rejects --rewrap-provider without --output before any SQL', async () => {
    const manager = createMockManager();
    const captured = capture();

    await expect(
      runEncryptionCommand(
        parseArgs([
          'encryption:eek:rotate',
          '--entity',
          'order',
          '--pk',
          PK,
          '--rewrap-provider',
          'kms.v1',
        ]),
        deps(manager, captured.io),
      ),
    ).rejects.toThrow(/--rewrap-provider requires --output/);
    expect(manager.rotateEek).not.toHaveBeenCalled();
  });
});

describe('encryption:tenant:move', () => {
  it('maps an explicit pair', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tenant:move',
        '--entity',
        'order',
        '--from-tenant',
        TENANT,
        '--to-tenant',
        TENANT_B,
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    const input = manager.moveTenant.mock.calls[0][0] as {
      entity: string;
      from: { primaryKeyValue: string };
      to: { primaryKeyValue: string };
    };
    expect(input.entity).toBe('order');
    expect(input.from.primaryKeyValue).toBe(PK);
    expect(input.to.primaryKeyValue).toContain('11111111');
  });

  it('streams pairs from --tenants-file and flags the incomplete scope', async () => {
    const dir = tempDir();
    const file = join(dir, 'moves.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({
        from: { name: 'public', primaryKeyValue: PK },
        to: { name: 'public', primaryKeyValue: PK },
      })}\n`,
    );
    const manager = createMockManager();
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:tenant:move',
        '--entity',
        'order',
        '--tenants-file',
        file,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    const input = manager.moveTenant.mock.calls[0][0] as {
      pairs: AsyncIterable<unknown>;
    };
    const pairs: unknown[] = [];
    for await (const pair of input.pairs) pairs.push(pair);
    expect(pairs).toHaveLength(1);
    expect(jsonOf(captured).moveSource).toMatchObject({
      mode: 'stream',
      resumable: false,
      complete: false,
    });
    expect(captured.stdout.join('\n')).toContain('not persisted');
  });

  it('keeps a streamed move non-resumable even with a pending checkpoint', async () => {
    const dir = tempDir();
    const file = join(dir, 'moves.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({
        from: { name: 'public', primaryKeyValue: PK },
        to: { name: 'public', primaryKeyValue: PK },
      })}\n`,
    );
    const manager = createMockManager({
      moveTenant: jest.fn(async () =>
        handle(
          completedResult({
            kind: 'moveTenant',
            state: 'pending',
            checkpoint: '["pk:v1",[["id","Uuid","SENTINEL-MOVE-PK"]]]',
          }),
        ),
      ),
    });
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:tenant:move',
        '--entity',
        'order',
        '--tenants-file',
        file,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    const report = jsonOf(captured);
    expect(report.job.resumable).toBe(false);
    expect(report.job.checkpointPresent).toBe(true);
    expect(report.moveSource.resumable).toBe(false);
    expect(captured.stdout.join('\n')).not.toContain('SENTINEL-MOVE-PK');
  });

  it.each([
    ['pending', 'pending (not started)'],
    ['failed', 'failed (interrupted)'],
  ] as const)(
    'text mode %s heading makes no resumability claim',
    async (state, label) => {
      const dir = tempDir();
      const file = join(dir, 'moves.jsonl');
      writeFileSync(
        file,
        `${JSON.stringify({
          from: { name: 'public', primaryKeyValue: PK },
          to: { name: 'public', primaryKeyValue: PK },
        })}\n`,
      );
      const manager = createMockManager({
        moveTenant: jest.fn(async () =>
          handle(
            completedResult({
              kind: 'moveTenant',
              state,
              checkpoint: '["pk:v1",[["id","Uuid","SENTINEL-MOVE-PK"]]]',
            }),
          ),
        ),
      });
      const captured = capture();

      await runEncryptionCommand(
        parseArgs([
          'encryption:tenant:move',
          '--entity',
          'order',
          '--tenants-file',
          file,
        ]),
        deps(manager, captured.io),
      );

      // The state label itself must stay neutral: only the explicit
      // `resumable` field may carry the resumability claim.
      const heading = captured.stdout[0];
      expect(heading).toContain(label);
      expect(heading).not.toMatch(/resumable/i);
      expect(captured.stdout.join('\n')).toContain('resumable: no');
      expect(captured.stdout.join('\n')).not.toContain('SENTINEL-MOVE-PK');
    },
  );
});

describe('encryption:job:run', () => {
  it('runs an existing job by id', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:job:run', '--job', 'job-7', '--json']),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.jobStatus).toHaveBeenCalledWith('job-7');
    expect(manager.getJobHandle).toHaveBeenCalledWith('job-7');
    expect(jsonOf(captured).job.state).toBe('completed');
  });

  it('reattaches a streamed createMissingTek job through --tenants-file', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ name: 'public', primaryKeyValue: PK })}\n`,
    );
    const manager = createMockManager({
      jobStatus: jest.fn(async () =>
        jobStatus({ kind: 'createMissingTek', keyspace: 'public' }),
      ),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:job:run',
        '--job',
        'job-1',
        '--tenants-file',
        file,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    const input = manager.createMissingTek.mock.calls[0][0] as {
      keyspace: string;
      sourceId: string;
      reattach: { jobId: string; sourceId: string };
      tenants: AsyncIterable<unknown>;
    };
    expect(input.keyspace).toBe('public');
    expect(input.reattach.jobId).toBe('job-1');
    expect(input.reattach.sourceId).toBe(tenantsFileSourceId('public', file));
    expect(input.sourceId).toBe(input.reattach.sourceId);
    expect(manager.getJobHandle).not.toHaveBeenCalled();
  });

  it('dry-run reads the job status without running it', async () => {
    const manager = createMockManager();
    const captured = capture();

    await runEncryptionCommand(
      parseArgs(['encryption:job:run', '--job', 'job-1', '--dry-run']),
      deps(manager, captured.io),
    );

    expect(manager.jobStatus).toHaveBeenCalledWith('job-1');
    expect(manager.getJobHandle).not.toHaveBeenCalled();
  });
});

describe('encryption:tek:disable / enable', () => {
  const family = () => ({
    tekId: 'tek-1',
    currentVersion: '3',
    latestVersion: '3',
    versions: [{ version: '2', status: 'enabled' as const, tekId: 'tek-1' }],
  });

  it('resolves the current TEK family when --tek-id is omitted', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:disable',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '2',
      ]),
      deps(manager, captured.io, { loadKeyspaceFamily: async () => family() }),
    );

    expect(code).toBe(0);
    expect(manager.disableTek).toHaveBeenCalledWith({
      keyspace: 'public',
      tenant: { name: 'public', primaryKeyValue: PK },
      tekId: 'tek-1',
      tekVersion: '2',
    });
  });

  it('uses explicit --tek-id without reading status', async () => {
    const manager = createMockManager();
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:tek:enable',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '2',
        '--tek-id',
        'tek-9',
      ]),
      deps(manager, captured.io),
    );

    expect(manager.status).not.toHaveBeenCalled();
    expect(manager.enableTek).toHaveBeenCalledWith({
      keyspace: 'public',
      tenant: { name: 'public', primaryKeyValue: PK },
      tekId: 'tek-9',
      tekVersion: '2',
    });
  });

  it('dry-run validates the requested version through the targeted read', async () => {
    const manager = createMockManager();
    const captured = capture();

    await expect(
      runEncryptionCommand(
        parseArgs([
          'encryption:tek:enable',
          '--keyspace',
          'public',
          '--tenant',
          TENANT,
          '--tek-version',
          '9',
          '--tek-id',
          'tek-1',
          '--dry-run',
        ]),
        deps(manager, captured.io, {
          loadKeyspaceFamily: async () => family(),
        }),
      ),
    ).rejects.toThrow(/TEK tek-1:9 of keyspace "public" was not found/);
    expect(manager.enableTek).not.toHaveBeenCalled();
  });
});

describe('encryption:tek:destroy', () => {
  function destroyFamily(currentVersion = '3') {
    return {
      tekId: 'tek-1',
      currentVersion,
      latestVersion: '3',
      versions: [
        { version: '1', status: 'disabled' as const, tekId: 'tek-1' },
        { version: '3', status: 'enabled' as const, tekId: 'tek-1' },
      ],
    };
  }

  const destroyProof = () => ({
    referencesScanned: 12,
    tablesScanned: ['orders'],
    unfinishedJobs: 0,
  });

  function destroyDeps(
    manager: ReturnType<typeof createMockManager>,
    io: EncryptionIo,
    overrides: Record<string, unknown> = {},
  ) {
    return deps(manager, io, {
      loadKeyspaceFamily: async () => destroyFamily(),
      preflightDestroy: async () => destroyProof(),
      ...overrides,
    });
  }

  it('destroys a disabled non-current version with the exact token', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:destroy',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '1',
        '--force',
        '--confirm',
        'destroy:public:tek-1:1',
        '--json',
      ]),
      destroyDeps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.destroyTek).toHaveBeenCalledWith({
      keyspace: 'public',
      tenant: { name: 'public', primaryKeyValue: PK },
      tekId: 'tek-1',
      tekVersion: '1',
      force: true,
    });
    const report = jsonOf(captured);
    expect(report.destroyed).toBe(true);
    expect(report.coverageLimitations).toEqual(
      expect.arrayContaining([expect.stringContaining('raw SQL')]),
    );
  });

  it('refuses a wrong confirmation token with exit 5 before any write', async () => {
    const manager = createMockManager();
    const captured = capture();

    let error: unknown;
    try {
      await runEncryptionCommand(
        parseArgs([
          'encryption:tek:destroy',
          '--keyspace',
          'public',
          '--tenant',
          TENANT,
          '--tek-version',
          '1',
          '--force',
          '--confirm',
          'destroy:public:tek-1:2',
        ]),
        destroyDeps(manager, captured.io),
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(exitCodeOf(error)).toBe(5);
    expect(manager.destroyTek).not.toHaveBeenCalled();
  });

  it('refuses an enabled version with exit 5', async () => {
    const manager = createMockManager();
    const captured = capture();

    await expectExitCode(
      runEncryptionCommand(
        parseArgs([
          'encryption:tek:destroy',
          '--keyspace',
          'public',
          '--tenant',
          TENANT,
          '--tek-version',
          '3',
          '--force',
          '--confirm',
          'destroy:public:tek-1:3',
        ]),
        destroyDeps(manager, captured.io),
      ),
      5,
    );
    expect(manager.destroyTek).not.toHaveBeenCalled();
  });

  it('refuses the current version with exit 5', async () => {
    const manager = createMockManager();
    const captured = capture();

    await expectExitCode(
      runEncryptionCommand(
        parseArgs([
          'encryption:tek:destroy',
          '--keyspace',
          'public',
          '--tenant',
          TENANT,
          '--tek-version',
          '1',
          '--force',
          '--confirm',
          'destroy:public:tek-1:1',
        ]),
        destroyDeps(manager, captured.io, {
          loadKeyspaceFamily: async () => destroyFamily('1'),
        }),
      ),
      5,
    );
    expect(manager.destroyTek).not.toHaveBeenCalled();
  });

  it('dry-run performs guards and writes nothing', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:destroy',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '1',
        '--force',
        '--confirm',
        'destroy:public:tek-1:1',
        '--dry-run',
      ]),
      destroyDeps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.destroyTek).not.toHaveBeenCalled();
    expect(captured.stdout.join('\n')).toContain('would destroy');
  });
});

describe('encryption:job:reset-leases', () => {
  it('requires the exact job-table token', async () => {
    const manager = createMockManager();
    const captured = capture();

    await expect(
      runEncryptionCommand(
        parseArgs([
          'encryption:job:reset-leases',
          '--confirm',
          'reset:other_table',
        ]),
        deps(manager, captured.io),
      ),
    ).rejects.toThrow(/confirmation token mismatch/);
    expect(manager.resetJobLeasesAfterRestore).not.toHaveBeenCalled();
  });

  it('passes the stopped-worker precondition with the exact token', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:job:reset-leases',
        '--confirm',
        'reset:ydb_encryption_jobs',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(manager.resetJobLeasesAfterRestore).toHaveBeenCalledWith({
      workersStopped: true,
    });
    expect(jsonOf(captured).resetJobs).toBe(2);
  });

  it('accepts a custom job table token and dry-runs', async () => {
    const manager = createMockManager();
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:job:reset-leases',
        '--confirm',
        'reset:custom_jobs',
        '--dry-run',
      ]),
      deps(manager, captured.io, { jobTableName: 'custom_jobs' }),
    );

    expect(code).toBe(0);
    expect(manager.resetJobLeasesAfterRestore).not.toHaveBeenCalled();
    expect(captured.stdout.join('\n')).toContain('custom_jobs');
  });
});

describe('job exit codes (contract L.5)', () => {
  it.each([
    [{ state: 'completed' as const }, 0],
    [
      {
        state: 'completed' as const,
        verification: {
          checkedRows: 1,
          okRows: 0,
          issues: [{ tableName: 't', pk: 'p', code: 'ENVELOPE_INVALID' }],
          coverageLimitations: [],
        },
      },
      2,
    ],
    [{ state: 'pending' as const }, 3],
    [{ state: 'running' as const }, 3],
    [{ state: 'failed' as const, checkpoint: 'cp' }, 3],
    [
      {
        state: 'failed' as const,
        error: { code: 'ENCRYPTION_JOB_LEASE_LOST', message: '' },
      },
      4,
    ],
    [
      {
        state: 'failed' as const,
        error: { code: 'ENCRYPTION_ENVELOPE_INVALID', message: '' },
      },
      2,
    ],
  ])('maps %j to %i', (overrides, expected) => {
    expect(
      jobRunExitCode(
        completedResult(overrides as Partial<YdbEncryptionJobRunResult>),
      ),
    ).toBe(expected);
  });
});

describe('no key or plaintext material in any output', () => {
  const WRAPPED = Buffer.from('SENTINEL-WRAPPED-BYTE').toString('base64');

  function escrowSentinels(): YdbRetiredEekRecord {
    return buildRetiredEekRecord({
      entity: {
        entityName: 'order',
        tableName: 'orders',
        primaryKeyValue: PK,
      },
      eek: { id: 'eek-1', version: '1', keyFormatId: 'fmt:v1' },
      wrappedKey: WRAPPED,
      wrapping: {
        kind: 'mek',
        reference: {
          providerId: 'sensitive-provider:v1',
          mekId: 'mek-1',
          mekVersion: '1',
        },
      },
      fields: {
        secret: {
          providerId: 'SENTINEL-PROVIDER:v1',
          key: { kind: 'eek', eekId: 'eek-1', eekVersion: '1' },
        },
      },
      exportedAt: '2026-12-08T00:00:00.000Z',
    });
  }

  it('writes a real escrow record but nothing reaches stdout/stderr', async () => {
    const dir = tempDir();
    const output = join(dir, 'eek.jsonl');
    const manager = createMockManager({
      rotateEek: jest.fn(async (input: { escrow?: { sink: any } }) => {
        await input.escrow!.sink.write(escrowSentinels());
        return handle();
      }),
    });
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:eek:rotate',
        '--entity',
        'order',
        '--pk',
        PK,
        '--output',
        output,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    const file = readFileSync(output, 'utf8');
    expect(file).toContain('SENTINEL-PROVIDER:v1');
    expect(file).toContain(WRAPPED);
    const all = [...captured.stdout, ...captured.stderr].join('\n');
    expect(all).not.toContain('SENTINEL-PROVIDER:v1');
    expect(all).not.toContain('SENTINEL-WRAPPED-BYTE');
    expect(all).not.toContain(WRAPPED);
    expect(all).not.toContain('sensitive-provider:v1');
    expect(all).not.toMatch(/wrappedKey|keyMaterial|ciphertext/i);
  });

  it('the binary failure path withholds a sentinel escrow error', () => {
    // cliFailure is the exact renderer used by main(); the sentinel stands for
    // a provider/escrow message that must never reach stderr.
    const failure = cliFailure(
      parseArgs([
        'encryption:eek:rotate',
        '--entity',
        'order',
        '--pk',
        PK,
        '--verbose',
      ]),
      new Error('SENTINEL-ESCROW-MESSAGE', {
        cause: new Error('SENTINEL-ESCROW-CAUSE'),
      }),
    );
    expect(failure.diagnostic).not.toContain('SENTINEL-ESCROW-MESSAGE');
    expect(failure.diagnostic).not.toContain('SENTINEL-ESCROW-CAUSE');
    expect(failure.diagnostic).toContain('details withheld');
  });
});

describe('encryption:verify incomplete budget', () => {
  it('returns a nonzero resumable code instead of a false success', async () => {
    const verify = jest
      .fn<() => Promise<YdbEncryptionVerifyReport>>()
      .mockResolvedValueOnce({
        ...cleanVerification(),
        complete: false,
        checkpoint: 'cp-1',
      })
      .mockResolvedValueOnce({
        ...cleanVerification(),
        complete: false,
        checkpoint: 'cp-2',
      });
    const manager = createMockManager({ verify });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:verify', '--json']),
      deps(manager, captured.io, { maxVerifyCalls: 2 }),
    );

    expect(code).toBe(3);
    const report = jsonOf(captured);
    expect(report.exitCode).toBe(3);
    expect(report.verification.complete).toBe(false);
    expect(captured.stderr.join('\n')).toContain('Verification is incomplete');
    expect(captured.stderr.join('\n')).not.toContain('resume from');
  });

  it('makes no continuation claim in text stdout or stderr', async () => {
    const verify = jest
      .fn<() => Promise<YdbEncryptionVerifyReport>>()
      .mockResolvedValueOnce({
        ...cleanVerification(),
        complete: false,
        checkpoint: 'cp-1',
      })
      .mockResolvedValueOnce({
        ...cleanVerification(),
        complete: false,
        checkpoint: 'cp-2',
      });
    const manager = createMockManager({ verify });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs(['encryption:verify']),
      deps(manager, captured.io, { maxVerifyCalls: 2 }),
    );

    expect(code).toBe(3);
    const stdout = captured.stdout.join('\n');
    const stderr = captured.stderr.join('\n');
    expect(stdout).toContain('Checkpoint: present in this run only');
    expect(stdout).toContain('a fresh invocation starts from the beginning');
    expect(stdout).not.toMatch(/continue|rerun|resume|restart/i);
    expect(stderr).toContain('this run is not clean');
    expect(stderr).toContain('A fresh invocation starts from the beginning');
    expect(stderr).not.toMatch(/continue|rerun|resume|restart/i);
  });
});

describe('encryption:status --job selection filters', () => {
  it('does not show a job that does not match --keyspace', async () => {
    const manager = createMockManager({
      jobStatus: jest.fn(async () =>
        jobStatus({ jobId: 'job-2', keyspace: 'public', state: 'pending' }),
      ),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:status',
        '--keyspace',
        'other',
        '--job',
        'job-2',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(0);
    expect(jsonOf(captured).status.jobs).toEqual([]);
    expect(captured.stderr.join('\n')).toContain('does not match');
  });

  it('does not show a job that does not match --state', async () => {
    const manager = createMockManager({
      jobStatus: jest.fn(async () =>
        jobStatus({ jobId: 'job-2', keyspace: 'public', state: 'pending' }),
      ),
    });
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:status',
        '--state',
        'completed',
        '--job',
        'job-2',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(jsonOf(captured).status.jobs).toEqual([]);
  });

  it('shows a matching job fetched outside the status page', async () => {
    const manager = createMockManager({
      jobStatus: jest.fn(async () =>
        jobStatus({ jobId: 'job-2', keyspace: 'public', state: 'pending' }),
      ),
    });
    const captured = capture();

    await runEncryptionCommand(
      parseArgs([
        'encryption:status',
        '--keyspace',
        'public',
        '--state',
        'pending',
        '--job',
        'job-2',
        '--json',
      ]),
      deps(manager, captured.io),
    );

    const jobs = jsonOf(captured).status.jobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0].jobId).toBe('job-2');
    expect(jobs[0].checkpointPresent).toBe(false);
  });
});

describe('CLI-safe job reports', () => {
  it('streamed TEK creation hides the checkpoint and free-form error text', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ name: 'public', primaryKeyValue: PK })}\n`,
    );
    const checkpoint = '["pk:v1",[["id","Uuid","SENTINEL-TENANT-PK"]]]';
    const manager = createMockManager({
      createMissingTek: jest.fn(async () =>
        handle(
          completedResult({
            state: 'failed',
            checkpoint,
            error: {
              code: 'ENCRYPTION_JOB_LEASE_LOST',
              message: 'SENTINEL-RAW-ERROR-MESSAGE',
            },
          }),
        ),
      ),
    });
    const captured = capture();

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--tenants-file',
        file,
        '--json',
      ]),
      deps(manager, captured.io),
    );

    expect(code).toBe(4);
    const report = jsonOf(captured);
    expect(report.job).toMatchObject({
      resumable: true,
      checkpointPresent: true,
      errorCode: 'ENCRYPTION_JOB_LEASE_LOST',
    });
    expect(report.job.checkpoint).toBeUndefined();
    expect(report.job.error).toBeUndefined();
    const all = [...captured.stdout, ...captured.stderr].join('\n');
    expect(all).not.toContain('SENTINEL-TENANT-PK');
    expect(all).not.toContain('SENTINEL-RAW-ERROR-MESSAGE');
  });

  it('job status projections hide checkpoint values and error messages', async () => {
    const manager = createMockManager({
      status: jest.fn(async () => ({
        ...emptyStatus(),
        jobs: [
          jobStatus({
            checkpoint: '["pk:v1",[["id","Uuid","SENTINEL-STATUS-PK"]]]',
            errorMessage: 'SENTINEL-STATUS-ERROR',
            errorCode: 'ENCRYPTION_ENVELOPE_INVALID',
          }),
        ],
      })),
    });
    const captured = capture();

    await runEncryptionCommand(
      parseArgs(['encryption:status', '--json']),
      deps(manager, captured.io),
    );

    const text = captured.stdout.join('\n');
    expect(text).not.toContain('SENTINEL-STATUS-PK');
    expect(text).not.toContain('SENTINEL-STATUS-ERROR');
    expect(jsonOf(captured).status.jobs[0]).toMatchObject({
      checkpointPresent: true,
      errorCode: 'ENCRYPTION_ENVELOPE_INVALID',
    });
  });
});

describe('encryption:job:run reattachment guards', () => {
  it('rejects unsupported resume-source flags before dry-run and execution', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ name: 'public', primaryKeyValue: PK })}\n`,
    );
    for (const dryRun of [true, false]) {
      const manager = createMockManager({
        jobStatus: jest.fn(async () => jobStatus({ kind: 'rotateTek' })),
      });
      const captured = capture();

      await expect(
        runEncryptionCommand(
          parseArgs([
            'encryption:job:run',
            '--job',
            'job-1',
            '--tenants-file',
            file,
            ...(dryRun ? ['--dry-run'] : []),
          ]),
          deps(manager, captured.io),
        ),
      ).rejects.toThrow(/only supported when resuming a createMissingTek job/);
      expect(manager.getJobHandle).not.toHaveBeenCalled();
    }
  });

  it('reattaches --from-entity TEK creation through the stable source id', async () => {
    const manager = createMockManager({
      jobStatus: jest.fn(async () =>
        jobStatus({ kind: 'createMissingTek', keyspace: 'public' }),
      ),
    });
    const captured = capture();
    const identity = { name: 'public', primaryKeyValue: PK };

    const code = await runEncryptionCommand(
      parseArgs([
        'encryption:job:run',
        '--job',
        'job-1',
        '--from-entity',
        'order',
        '--json',
      ]),
      deps(manager, captured.io, {
        discoverTenants: () =>
          (async function* () {
            yield identity;
          })(),
      }),
    );

    expect(code).toBe(0);
    const input = manager.createMissingTek.mock.calls[0][0] as {
      sourceId: string;
      reattach: { jobId: string; sourceId: string };
      tenants: AsyncIterable<unknown>;
    };
    expect(input.sourceId).toBe(entityDiscoverySourceId('public', 'order'));
    expect(input.reattach).toEqual({
      jobId: 'job-1',
      sourceId: input.sourceId,
    });
    const identities: unknown[] = [];
    for await (const item of input.tenants) identities.push(item);
    expect(identities).toEqual([identity]);
  });
});

describe('streamed source bounds', () => {
  it('rejects an overlong --tenants-file record without echoing it', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    writeFileSync(file, `${'x'.repeat(65537)}\n`);
    const manager = createMockManager();
    const captured = capture();

    let message = '';
    try {
      await runEncryptionCommand(
        parseArgs([
          'encryption:tek:create',
          '--keyspace',
          'public',
          '--tenants-file',
          file,
          '--dry-run',
        ]),
        deps(manager, captured.io),
      );
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('exceeds the 65536-byte record bound');
    expect(message).not.toContain('xxxxxxxxxx');
  });

  it('rejects an oversized whitespace-only record without buffering it', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    writeFileSync(
      file,
      `${' '.repeat(65537)}
`,
    );
    const manager = createMockManager();
    const captured = capture();

    await expect(
      runEncryptionCommand(
        parseArgs([
          'encryption:tek:create',
          '--keyspace',
          'public',
          '--tenants-file',
          file,
          '--dry-run',
        ]),
        deps(manager, captured.io),
      ),
    ).rejects.toThrow(/exceeds the 65536-byte record bound/);
  });

  it('rejects a stream larger than the configured identity budget', async () => {
    const dir = tempDir();
    const file = join(dir, 'tenants.jsonl');
    const second =
      '["pk:v1",[["id","Uuid","11111111-1111-4111-8111-111111111111"]]]';
    const third =
      '["pk:v1",[["id","Uuid","22222222-2222-4222-8222-222222222222"]]]';
    writeFileSync(
      file,
      [PK, second, third]
        .map((pk) => JSON.stringify({ name: 'public', primaryKeyValue: pk }))
        .join('\n') + '\n',
    );
    const manager = createMockManager();
    const captured = capture();

    await expect(
      runEncryptionCommand(
        parseArgs([
          'encryption:tek:create',
          '--keyspace',
          'public',
          '--tenants-file',
          file,
          '--dry-run',
        ]),
        deps(manager, captured.io, { maxStreamedTenants: 2 }),
      ),
    ).rejects.toThrow(/exceeds the 2-identity CLI bound/);
  });
});

describe('encryption:tek lifecycle targeted reads', () => {
  it('does not fall back to another tenant family', async () => {
    const manager = createMockManager();
    const captured = capture();

    await expect(
      runEncryptionCommand(
        parseArgs([
          'encryption:tek:disable',
          '--keyspace',
          'public',
          '--tenant',
          TENANT,
          '--tek-version',
          '2',
        ]),
        deps(manager, captured.io, {
          loadKeyspaceFamily: async () => undefined,
        }),
      ),
    ).rejects.toThrow(/no TEK family was found/);
    expect(manager.disableTek).not.toHaveBeenCalled();
  });
});

describe('encryption:tek:destroy preflight', () => {
  const baseArgs = [
    'encryption:tek:destroy',
    '--keyspace',
    'public',
    '--tenant',
    TENANT,
    '--tek-version',
    '1',
    '--force',
    '--confirm',
    'destroy:public:tek-1:1',
  ];

  it('runs the reference/job proof for --dry-run', async () => {
    const manager = createMockManager();
    const captured = capture();
    const proof = jest.fn(async () => ({
      referencesScanned: 7,
      tablesScanned: ['orders'],
      unfinishedJobs: 0,
    }));

    const code = await runEncryptionCommand(
      parseArgs([...baseArgs, '--dry-run', '--json']),
      deps(manager, captured.io, {
        loadKeyspaceFamily: async () => ({
          tekId: 'tek-1',
          currentVersion: '3',
          versions: [
            { version: '1', status: 'disabled' as const, tekId: 'tek-1' },
          ],
        }),
        preflightDestroy: proof,
      }),
    );

    expect(code).toBe(0);
    expect(proof).toHaveBeenCalledWith({
      keyspace: 'public',
      tenant: { name: 'public', primaryKeyValue: PK },
      tekId: 'tek-1',
      tekVersion: '1',
    });
    const report = jsonOf(captured);
    expect(report.referencesScanned).toBe(7);
    expect(report.tablesScanned).toEqual(['orders']);
    expect(report.plan.join('\n')).toContain('reference scan: 7 row(s)');
  });

  it('refuses dry-run and execution when the proof finds references', async () => {
    const manager = createMockManager();
    const captured = capture();
    const preflightDestroy = jest.fn(async () => {
      throw new YdbEncryptionError(
        'ENCRYPTION_KEY_REFERENCED',
        'TEK tek-1:1 is referenced by row ...',
      );
    });
    const overrides = {
      loadKeyspaceFamily: async () => ({
        tekId: 'tek-1',
        currentVersion: '3',
        versions: [
          { version: '1', status: 'disabled' as const, tekId: 'tek-1' },
        ],
      }),
      preflightDestroy,
    };

    await expectExitCode(
      runEncryptionCommand(
        parseArgs([...baseArgs, '--dry-run']),
        deps(manager, captured.io, overrides),
      ),
      5,
    );
    await expectExitCode(
      runEncryptionCommand(
        parseArgs(baseArgs),
        deps(manager, captured.io, overrides),
      ),
      5,
    );
    expect(preflightDestroy).toHaveBeenCalledTimes(2);
    expect(manager.destroyTek).not.toHaveBeenCalled();
  });
});
