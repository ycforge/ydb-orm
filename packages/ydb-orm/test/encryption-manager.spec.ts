import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import { Type_PrimitiveTypeId } from '@ydbjs/api/value';
import {
  buildJobExpectedTableSchema,
  YdbEncryptionError,
} from '../src/index.js';
import type {
  YdbEncryptionJobRunResult,
  YdbEncryptionRotationStrategies,
  YdbEncryptionStrategyPlan,
  YdbTableDescription,
} from '../src/index.js';
import type {
  YdbJobRunHandler,
  YdbJobVerificationResult,
} from '../src/encryption/jobs/job-runner.js';
import type { YdbEncryptionJobRow } from '../src/encryption/jobs/job-store.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  BATCH_UPDATE,
  CLAIM_UPDATE,
  COMPLETE_UPDATE,
  DEDUPE_SELECT,
  INSERT_AUDIT,
  INSERT_JOB,
  ManagerDocument,
  ORG_ID,
  ORG_PK,
  SELECT_JOB,
  TERMINAL_UPDATE,
  VERIFY_STATE_UPDATE,
  createManagerHarness,
  jobRow,
  verifiedJobRow,
} from './helpers/encryption-manager-harness.js';

/** Table names of the internal encryption schema for a single-keyspace setup. */
const KEYS_TABLE = 'mgr_org_tenant_keys';
const JOB_TABLE = 'ydb_encryption_jobs';
const AUDIT_TABLE = 'ydb_encryption_audit';

function probe(table: string): RegExp {
  return new RegExp(`^SELECT .* FROM \`${table}\` LIMIT 0$`);
}

function createTable(table: string): RegExp {
  return new RegExp(`^CREATE TABLE \`${table}\``);
}

function expectProbeMissing(
  db: ReturnType<typeof createScriptedExecutor>,
  table: string,
): void {
  db.expect(probe(table))
    .outsideTransaction()
    .throws(new Error(`Table "${table}" does not exist`));
}

function cleanVerification(): YdbJobVerificationResult {
  return {
    checkedRows: 0,
    okRows: 0,
    issues: [],
    coverageLimitations: [],
    complete: true,
  };
}

function fakeStrategies(handler: YdbJobRunHandler): {
  strategies: YdbEncryptionRotationStrategies;
  prepared: unknown[];
  handled: Array<{ job: YdbEncryptionJobRow; input?: unknown }>;
} {
  const prepared: unknown[] = [];
  const handled: Array<{ job: YdbEncryptionJobRow; input?: unknown }> = [];
  const unreachable = (): never => {
    throw new Error('unexpected strategy call');
  };
  const strategies: YdbEncryptionRotationStrategies = {
    rotateTek: {
      prepareJob({ input }) {
        prepared.push(input);
        return {
          targetRef: { tekId: 'tek-1', tekVersion: '2' },
          manifest: { note: 'prepared' },
        };
      },
      createHandler({ job, input }) {
        handled.push({ job, ...(input !== undefined ? { input } : {}) });
        return {
          checkpointColumns: [{ column: 'id', type: 'Uuid' }],
          handler,
        };
      },
    },
    rewrapMek: { createHandler: unreachable },
    rotateEek: { createHandler: unreachable },
    moveTenant: { createHandler: unreachable },
  };
  return { strategies, prepared, handled };
}

describe('YdbEncryptionManager.init', () => {
  it('creates the internal tables idempotently through readable probes', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });

    for (const table of [KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]) {
      expectProbeMissing(db, table);
      db.expect(createTable(table)).outsideTransaction().returnsRows();
    }

    const first = await manager.init();

    db.assertComplete();
    expect(first.createdTables).toEqual([KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]);
    expect(first.verifiedTables).toEqual([]);
    expect(
      db.calls.filter((call) => call.sql.startsWith('CREATE TABLE')),
    ).toHaveLength(3);
  });

  it('is a no-op on a second run (no DDL when every table is readable)', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    for (const table of [KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]) {
      db.expect(probe(table)).outsideTransaction().returnsRows();
    }

    const result = await manager.init();

    db.assertComplete();
    expect(result.createdTables).toEqual([]);
    expect(result.createdColumns).toEqual([]);
    expect(result.verifiedTables).toEqual([KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]);
    expect(
      db.calls.some((call) =>
        /CREATE|ALTER|INSERT|UPDATE|DELETE/.test(call.sql),
      ),
    ).toBe(false);
  });

  it('dryRun validates without issuing DDL', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    for (const table of [KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]) {
      expectProbeMissing(db, table);
    }

    const result = await manager.init({ dryRun: true });

    db.assertComplete();
    expect(result.createdTables).toEqual([KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]);
    expect(db.calls.some((call) => call.sql.startsWith('CREATE'))).toBe(false);
  });

  it('adds a missing column and reports exact drift through a schema inspector', async () => {
    const db = createScriptedExecutor();
    const jobSchema = buildJobExpectedTableSchema();
    const primitiveTypes: Record<string, Type_PrimitiveTypeId> = {
      Utf8: Type_PrimitiveTypeId.UTF8,
      Int64: Type_PrimitiveTypeId.INT64,
      Timestamp: Type_PrimitiveTypeId.TIMESTAMP,
    };
    const description = (
      table: typeof jobSchema,
      omit: string[] = [],
    ): YdbTableDescription => ({
      columns: new Map(
        Object.entries(table.columns)
          .filter(([name]) => !omit.includes(name))
          .map(([name, type]) => [
            name,
            primitiveTypes[type as string] ?? Type_PrimitiveTypeId.UTF8,
          ]),
      ),
      primaryKey: table.primaryKey,
      indexes: [],
    });
    const inspector = {
      describeTable: (tableName: string) =>
        Promise.resolve(
          tableName === JOB_TABLE
            ? description(jobSchema, ['manifest'])
            : tableName === AUDIT_TABLE
              ? null
              : description(jobSchema),
        ),
    };
    const { manager } = createManagerHarness({
      db,
      entities: [],
      schemaInspector: inspector,
    });

    db.expect(/^ALTER TABLE `ydb_encryption_jobs` ADD COLUMN `manifest`/)
      .outsideTransaction()
      .returnsRows();
    db.expect(createTable(AUDIT_TABLE)).outsideTransaction().returnsRows();

    const result = await manager.init();

    db.assertComplete();
    expect(result.createdColumns).toEqual([
      { table: JOB_TABLE, columns: ['manifest'] },
    ]);
    expect(result.createdTables).toEqual([AUDIT_TABLE]);
    expect(result.verifiedTables).toEqual([JOB_TABLE]);
  });

  it('fails closed on a column type mismatch instead of rewriting data', async () => {
    const db = createScriptedExecutor();
    const jobSchema = buildJobExpectedTableSchema();
    const auditor = {
      describeTable: (tableName: string) =>
        Promise.resolve(
          tableName === JOB_TABLE
            ? {
                columns: new Map(
                  Object.entries(jobSchema.columns).map(([name, type]) => [
                    name,
                    name === 'fencing_token'
                      ? Type_PrimitiveTypeId.UTF8
                      : type === 'Utf8'
                        ? Type_PrimitiveTypeId.UTF8
                        : type === 'Timestamp'
                          ? Type_PrimitiveTypeId.TIMESTAMP
                          : Type_PrimitiveTypeId.INT64,
                  ]),
                ),
                primaryKey: jobSchema.primaryKey,
                indexes: [],
              }
            : null,
        ),
    };
    const { manager } = createManagerHarness({
      db,
      entities: [],
      schemaInspector: auditor,
    });

    await expect(manager.init()).rejects.toMatchObject({
      code: 'ENCRYPTION_MODE_INVALID',
    });
    await expect(manager.init()).rejects.toThrow(/column type mismatch/);
    expect(db.calls.some((call) => call.sql.startsWith('CREATE'))).toBe(false);
  });
});

describe('YdbEncryptionManager rotation delegation', () => {
  it('creates the job, runs the injected strategy and completes it', async () => {
    const db = createScriptedExecutor();
    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: () => Promise.resolve(cleanVerification()),
    };
    const { strategies, prepared, handled } = fakeStrategies(handler);
    const { manager } = createManagerHarness({ db, strategies });

    db.expect(DEDUPE_SELECT).inTransaction().returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.rotateTek({
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });

    expect(handle.jobId).toBe('job-1');
    expect(handle.kind).toBe('rotateTek');
    expect(prepared).toEqual([
      {
        keyspace: 'mgr-org',
        tenant: { id: ORG_ID },
        strategy: 'reencrypt-data',
      },
    ]);
    const insert = db.calls.find((call) => INSERT_JOB.test(call.sql))!;
    expect((insert.params.kind as { value?: unknown }).value).toBe('rotateTek');
    expect((insert.params.keyspace as { value?: unknown }).value).toBe(
      'mgr-org',
    );
    expect((insert.params.tenant_pk as { value?: unknown }).value).toBe(ORG_PK);
    expect((insert.params.strategy as { value?: unknown }).value).toBe(
      'reencrypt-data',
    );
    expect((insert.params.target_ref as { value?: unknown }).value).toBe(
      `{"keyspace":"mgr-org","mode":"full","strategy":"reencrypt-data","tekId":"tek-1","tekVersion":"2","tenant":{"name":"mgr-org","primaryKeyValue":${JSON.stringify(ORG_PK)}}}`,
    );

    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(verifiedJobRow({ fencingToken: 1n }));
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result: YdbEncryptionJobRunResult = await handle.run();

    db.assertComplete();
    expect(result).toMatchObject({
      jobId: 'job-1',
      kind: 'rotateTek',
      state: 'completed',
      batchesProcessed: 0,
      rowsProcessed: 0,
    });
    expect(handled).toHaveLength(1);
    expect(handled[0].job.jobId).toBe('job-1');
    expect(handled[0].input).toBeDefined();
  });

  it('resumes a job by id from the persisted checkpoint without a call input', async () => {
    const db = createScriptedExecutor();
    const seen: Array<string | undefined> = [];
    const handler: YdbJobRunHandler = {
      runBatch: (input) => {
        seen.push(input.checkpoint);
        return Promise.resolve({ done: true });
      },
      verify: () => Promise.resolve(cleanVerification()),
    };
    const { strategies, handled } = fakeStrategies(handler);
    const { manager } = createManagerHarness({ db, strategies });

    const checkpoint = `["pk:v1",[["id","Uuid","${ORG_ID}"]]]`;
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint,
          fencing_token: 4n,
        }),
      );

    const handle = await manager.getJobHandle('job-1');

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ state: 'running', checkpoint, fencing_token: 4n }));
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ state: 'running', checkpoint, fencing_token: 4n }));
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ state: 'running', checkpoint, fencing_token: 4n }));
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 5n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint,
          fencing_token: 5n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(verifiedJobRow({ checkpoint, fencingToken: 5n }));
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await handle.run();

    db.assertComplete();
    expect(result).toMatchObject({ state: 'completed', checkpoint });
    expect(seen).toEqual([checkpoint]);
    expect(handled).toHaveLength(1);
    expect(handled[0].input).toBeUndefined();
  });

  it('rejects a second identical rotateTek request that only loses the dedupe race', async () => {
    const db = createScriptedExecutor();
    const { strategies } = fakeStrategies({
      runBatch: () => Promise.resolve({ done: true }),
      verify: () => Promise.resolve(cleanVerification()),
    });
    const { manager } = createManagerHarness({ db, strategies });

    db.expect(DEDUPE_SELECT)
      .inTransaction()
      .returnsRows(jobRow({ state: 'pending', strategy: 'reencrypt-data' }));

    const handle = await manager.rotateTek({
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });

    db.assertComplete();
    expect(handle.jobId).toBe('job-1');
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
  });
});

describe('YdbEncryptionManager createMissingTek', () => {
  it('creates the initial TEK family for an explicit tenant as a job', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    db.expect(DEDUPE_SELECT).inTransaction().returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });
    expect(handle.kind).toBe('createMissingTek');

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ kind: 'createMissingTek', strategy: null }));
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ kind: 'createMissingTek', strategy: null }));
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ kind: 'createMissingTek', strategy: null }));
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    // The key store reads the family and inserts state + version 1.
    db.expect(/^SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          checkpoint: ORG_PK,
        }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await handle.run();

    db.assertComplete();
    expect(result).toMatchObject({
      state: 'completed',
      rowsProcessed: 1,
      checkpoint: ORG_PK,
    });
    const insert = db.calls.find((call) =>
      call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
    )!;
    expect(insert.sql).toContain('($r0_id, $r0_key_version');
    expect(insert.sql).toContain('($r1_id, $r1_key_version');
  });

  it('fails closed when an extended keyspace is asked to discover tenants', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    await expect(
      manager.createMissingTek({ keyspace: 'mgr-org' }),
    ).rejects.toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*pass explicit tenants/);
    expect(db.calls).toHaveLength(0);
  });

  it('requires the local tenant business row for explicit tenants', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(/^SELECT `id` FROM `mgr_local_orgs` WHERE `id` = \$p0 LIMIT 1$/)
      .outsideTransaction()
      .returnsRows();

    await expect(
      manager.createMissingTek({
        keyspace: 'mgr-local',
        tenants: [{ id: ORG_ID }],
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_REQUIRED' });
    db.assertComplete();
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
  });
});

describe('YdbEncryptionManager fail-closed rotation', () => {
  it('rejects rotation without injected strategies before any SQL', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    await expect(
      manager.rotateTek({
        keyspace: 'mgr-org',
        tenant: { id: ORG_ID },
        strategy: 'reencrypt-data',
      }),
    ).rejects.toThrow(/YdbEncryptionRotationStrategies/);
    await expect(manager.rewrapMek()).rejects.toThrow(
      /YdbEncryptionRotationStrategies/,
    );
    await expect(
      manager.moveTenant({
        entity: ManagerDocument,
        from: { id: ORG_ID },
        to: { id: ORG_ID },
      }),
    ).rejects.toThrow(/YdbEncryptionRotationStrategies/);
    expect(db.calls).toHaveLength(0);
  });

  it('rejects resuming a rotation job without injected strategies', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());

    const handle = await manager.getJobHandle('job-1');
    await expect(handle.run()).rejects.toThrow(
      /YdbEncryptionRotationStrategies/,
    );
    db.assertComplete();
  });

  it('rejects per-tenant rewrap-eek before creating a job or version', async () => {
    const db = createScriptedExecutor();
    const { strategies, prepared } = fakeStrategies({
      runBatch: () => Promise.resolve({ done: true }),
    });
    const { manager, runtime } = createManagerHarness({ db, strategies });
    // Force the per-tenant mode for this keyspace.
    const config = runtime.getEntityConfig(ManagerDocument);
    (
      runtime as unknown as {
        getEntityConfig: (entity: typeof ManagerDocument) => unknown;
      }
    ).getEntityConfig = () => ({
      ...config,
      mode: 'per-tenant',
    });

    await expect(
      manager.rotateTek({
        keyspace: 'mgr-org',
        tenant: { id: ORG_ID },
        strategy: 'rewrap-eek',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_MODE_INVALID' });
    expect(prepared).toHaveLength(0);
    expect(db.calls).toHaveLength(0);
  });

  it('constructs no timers (no autonomous scheduler)', () => {
    const intervalSpy = jest.spyOn(globalThis, 'setInterval');
    const db = createScriptedExecutor();
    createManagerHarness({ db });
    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });
});

describe('YdbEncryptionManager resetJobLeasesAfterRestore', () => {
  it('clears leases while preserving fencing tokens and requires the precondition', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    await expect(
      manager.resetJobLeasesAfterRestore({} as never),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);

    db.expect(
      /^UPDATE `ydb_encryption_jobs` SET lease_owner = NULL, lease_expires_at = \$lease_expires_at/,
    )
      .inTransaction()
      .returnsRows({ job_id: 'job-a' }, { job_id: 'job-b' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await manager.resetJobLeasesAfterRestore({
      workersStopped: true,
    });

    db.assertComplete();
    expect(result).toEqual({
      jobTable: 'ydb_encryption_jobs',
      resetJobs: 2,
    });
    const update = db.calls[0];
    expect(update.sql).not.toContain('fencing_token =');
    expect(update.sql).toContain('WHERE lease_owner IS NOT NULL');
    const audit = db.calls.find((call) => INSERT_AUDIT.test(call.sql))!;
    expect((audit.params.operation as { value?: unknown }).value).toBe(
      'job.leases-reset',
    );
  });
});

describe('YdbEncryptionManager type surface', () => {
  it('exposes the plan shape expected by strategy implementations', () => {
    const plan: YdbEncryptionStrategyPlan = {
      checkpointColumns: [{ column: 'id', type: 'Uuid' }],
      handler: { runBatch: () => Promise.resolve({ done: true }) },
    };
    expect(plan.checkpointColumns[0]).toEqual({ column: 'id', type: 'Uuid' });
  });

  it('throws structured encryption errors', () => {
    expect(new YdbEncryptionError('ENCRYPTION_MODE_INVALID', 'x').message).toBe(
      'ENCRYPTION_MODE_INVALID: x',
    );
  });
});
