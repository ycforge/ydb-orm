import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { Type_PrimitiveTypeId } from '@ydbjs/api/value';
import {
  buildAuditExpectedTableSchema,
  buildEncryptionExpectedSchemas,
  buildJobExpectedTableSchema,
  configureEntities,
  createEncryptionManager,
  createOrmScope,
  getEncryptionManager,
  getReferencedTenantDescriptors,
  YdbEncryptionError,
} from '../src/index.js';
import type {
  ExpectedTableSchema,
  YdbEncryptionRotationStrategies,
  YdbEncryptionSchemaInspector,
  YdbTableDescription,
} from '../src/index.js';
import type {
  YdbJobRunHandler,
  YdbJobVerificationResult,
} from '../src/encryption/jobs/job-runner.js';
import type { YdbEncryptionJobRow } from '../src/encryption/jobs/job-store.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { commitError } from './helpers/ydb-responses.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';
import {
  BATCH_UPDATE,
  CLAIM_UPDATE,
  COMPLETE_UPDATE,
  INSERT_AUDIT,
  INSERT_JOB,
  ManagerDevice,
  ManagerDocument,
  ORG_ID,
  ORG_PK,
  SELECT_JOB,
  STATE_SELECT,
  TERMINAL_UPDATE,
  VERIFY_STATE_UPDATE,
  createManagerHarness,
  jobRow,
  verifiedJobRow,
} from './helpers/encryption-manager-harness.js';

const KEYS_TABLE = 'mgr_org_tenant_keys';
const JOB_TABLE = 'ydb_encryption_jobs';
const AUDIT_TABLE = 'ydb_encryption_audit';

const PRIMITIVE_TYPES: Record<string, Type_PrimitiveTypeId> = {
  Uuid: Type_PrimitiveTypeId.UUID,
  Utf8: Type_PrimitiveTypeId.UTF8,
  Int64: Type_PrimitiveTypeId.INT64,
  Int32: Type_PrimitiveTypeId.INT32,
  Timestamp: Type_PrimitiveTypeId.TIMESTAMP,
  Bytes: Type_PrimitiveTypeId.STRING,
  Bool: Type_PrimitiveTypeId.BOOL,
  Json: Type_PrimitiveTypeId.JSON,
  JsonDocument: Type_PrimitiveTypeId.JSON_DOCUMENT,
};

function describeSchema(
  schema: ExpectedTableSchema,
  overrides: Partial<YdbTableDescription> = {},
): YdbTableDescription {
  return {
    columns: new Map(
      Object.entries(schema.columns).map(([name, type]) => [
        name,
        PRIMITIVE_TYPES[type as string] ?? Type_PrimitiveTypeId.UTF8,
      ]),
    ),
    primaryKey: [...schema.primaryKey],
    indexes: [],
    ...overrides,
  };
}

/** Inspector whose describeTable returns queued answers (last one repeats). */
function queuedInspector(
  answers: Record<string, Array<YdbTableDescription | null>>,
): YdbEncryptionSchemaInspector & { calls: string[] } {
  const queues = new Map(
    Object.entries(answers).map(([name, values]) => [name, [...values]]),
  );
  const calls: string[] = [];
  return {
    calls,
    describeTable: (tableName: string) => {
      calls.push(tableName);
      const queue = queues.get(tableName) ?? [null];
      const value = queue.length > 1 ? queue.shift()! : queue[0];
      return Promise.resolve(value);
    },
  };
}

function expectedSchemas(): ExpectedTableSchema[] {
  return buildEncryptionExpectedSchemas({
    mode: 'full',
    tenantDescriptors: getReferencedTenantDescriptors([ManagerDocument]),
  });
}

function schemaOf(tableName: string): ExpectedTableSchema {
  const found = expectedSchemas().find(
    (schema) => schema.tableName === tableName,
  );
  if (!found) throw new Error(`missing expected schema ${tableName}`);
  return found;
}

function createTable(table: string): RegExp {
  return new RegExp(`^CREATE TABLE \`${table}\``);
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

interface StrategyDouble {
  strategies: YdbEncryptionRotationStrategies;
  prepared: Array<{ jobId: string; scope: string; input: unknown }>;
  handled: Array<{ job: YdbEncryptionJobRow; input?: unknown }>;
}

function fakeStrategies(handler: YdbJobRunHandler): StrategyDouble {
  const prepared: StrategyDouble['prepared'] = [];
  const handled: StrategyDouble['handled'] = [];
  const unreachable = (): never => {
    throw new Error('unexpected strategy call');
  };
  const strategies: YdbEncryptionRotationStrategies = {
    rotateTek: {
      prepareJob({ input, jobId, trx }) {
        prepared.push({
          jobId,
          scope: (trx as unknown as { __scope?: string }).__scope ?? 'trx',
          input,
        });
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
    rewrapMek: {
      prepareJob: () => ({ targetRef: { mekProviderId: 'acme.mek-mgr:v1' } }),
      createHandler: unreachable,
    },
    rotateEek: { createHandler: unreachable },
    moveTenant: {
      prepareJob: () => undefined,
      createHandler: unreachable,
    },
  };
  return { strategies, prepared, handled };
}

/** Scripts the standard claim → one terminal batch → verify → complete run. */
function scriptCompletion(
  db: ReturnType<typeof createScriptedExecutor>,
  input: {
    jobId?: string;
    checkpoint?: string;
    fencingToken?: bigint;
  } = {},
): void {
  const jobId = input.jobId ?? 'job-1';
  const fencing = input.fencingToken ?? 4n;
  const claimed = fencing + 1n;
  const row = (overrides: Record<string, unknown> = {}) =>
    jobRow({
      job_id: jobId,
      ...(input.checkpoint !== undefined
        ? { checkpoint: input.checkpoint }
        : {}),
      ...overrides,
    });
  db.expect(SELECT_JOB)
    .outsideTransaction()
    .returnsRows(row({ state: 'running', fencing_token: fencing }));
  db.expect(SELECT_JOB)
    .outsideTransaction()
    .returnsRows(row({ state: 'running', fencing_token: fencing }));
  db.expect(SELECT_JOB)
    .inTransaction()
    .returnsRows(row({ state: 'running', fencing_token: fencing }));
  db.expect(CLAIM_UPDATE)
    .inTransaction()
    .returnsRows({ fencing_token: claimed });
  db.expect(SELECT_JOB)
    .inTransaction()
    .returnsRows(
      row({
        state: 'running',
        fencing_token: claimed,
        lease_owner: 'worker-1',
      }),
    );
  db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: jobId });
  db.expect(VERIFY_STATE_UPDATE).inTransaction().returnsRows({ job_id: jobId });
  db.expect(SELECT_JOB)
    .inTransaction()
    .returnsRows(
      verifiedJobRow({
        ...(input.checkpoint !== undefined
          ? { checkpoint: input.checkpoint }
          : {}),
        fencingToken: claimed,
      }),
    );
  db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: jobId });
  db.expect(INSERT_AUDIT).inTransaction().returnsRows();
}

describe('YdbEncryptionManager.init', () => {
  it('requires an authoritative schema inspector', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });

    await expect(manager.init()).rejects.toThrow(
      /ENCRYPTION_MODE_INVALID[\s\S]*schema inspector/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('creates tables and re-describes them before reporting success', async () => {
    const db = createScriptedExecutor();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [null, describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [null, describeSchema(schemaOf(JOB_TABLE))],
      [AUDIT_TABLE]: [null, describeSchema(schemaOf(AUDIT_TABLE))],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });
    for (const table of [KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]) {
      db.expect(createTable(table)).outsideTransaction().returnsRows();
    }

    const result = await manager.init();

    db.assertComplete();
    expect(result.createdTables).toEqual([KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]);
    expect(result.verifiedTables).toEqual([]);
    expect(inspector.calls.filter((name) => name === KEYS_TABLE)).toHaveLength(
      2,
    );
  });

  it('does not claim success when a created table cannot be re-described', async () => {
    const db = createScriptedExecutor();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [null],
      [JOB_TABLE]: [describeSchema(schemaOf(JOB_TABLE))],
      [AUDIT_TABLE]: [describeSchema(schemaOf(AUDIT_TABLE))],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });
    db.expect(createTable(KEYS_TABLE)).outsideTransaction().returnsRows();

    await expect(manager.init()).rejects.toThrow(
      /still missing after CREATE TABLE/,
    );
    db.assertComplete();
  });

  it('is a no-op on a second run', async () => {
    const db = createScriptedExecutor();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [describeSchema(schemaOf(JOB_TABLE))],
      [AUDIT_TABLE]: [describeSchema(schemaOf(AUDIT_TABLE))],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });

    const result = await manager.init();

    expect(result.createdTables).toEqual([]);
    expect(result.createdColumns).toEqual([]);
    expect(result.verifiedTables).toEqual([KEYS_TABLE, JOB_TABLE, AUDIT_TABLE]);
    expect(db.calls).toHaveLength(0);
  });

  it('dryRun plans without DDL', async () => {
    const db = createScriptedExecutor();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [null],
      [AUDIT_TABLE]: [describeSchema(schemaOf(AUDIT_TABLE))],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });

    const result = await manager.init({ dryRun: true });

    expect(result.createdTables).toEqual([JOB_TABLE]);
    expect(db.calls).toHaveLength(0);
  });

  it('adds a missing column and re-describes the table', async () => {
    const db = createScriptedExecutor();
    const jobSchema = buildJobExpectedTableSchema();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [
        describeSchema(jobSchema, {
          columns: new Map(
            [...describeSchema(jobSchema).columns].filter(
              ([name]) => name !== 'manifest',
            ),
          ),
        }),
        describeSchema(jobSchema),
      ],
      [AUDIT_TABLE]: [describeSchema(buildAuditExpectedTableSchema())],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });
    db.expect(/^ALTER TABLE `ydb_encryption_jobs` ADD COLUMN `manifest`/)
      .outsideTransaction()
      .returnsRows();

    const result = await manager.init();

    db.assertComplete();
    expect(result.createdColumns).toEqual([
      { table: JOB_TABLE, columns: ['manifest'] },
    ]);
    expect(result.verifiedTables).toContain(JOB_TABLE);
  });

  it('fails closed on a column type mismatch without rewriting data', async () => {
    const db = createScriptedExecutor();
    const jobSchema = buildJobExpectedTableSchema();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [
        describeSchema(jobSchema, {
          columns: new Map(
            [...describeSchema(jobSchema).columns].map(([name, type]) => [
              name,
              name === 'fencing_token' ? Type_PrimitiveTypeId.UTF8 : type,
            ]),
          ),
        }),
      ],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });

    await expect(manager.init()).rejects.toThrow(/column type mismatch/);
    expect(db.calls).toHaveLength(0);
  });

  it('fails closed on a primary key mismatch', async () => {
    const db = createScriptedExecutor();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [
        describeSchema(schemaOf(KEYS_TABLE), { primaryKey: ['key_version'] }),
      ],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });

    await expect(manager.init()).rejects.toThrow(/primary key differs/);
  });
});

describe('YdbEncryptionManager rotation delegation', () => {
  it('registers the target inside the job transaction and completes with persisted counters', async () => {
    const db = createScriptedExecutor();
    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: () => Promise.resolve(cleanVerification()),
    };
    const { strategies, prepared, handled } = fakeStrategies(handler);
    const { manager } = createManagerHarness({ db, strategies });

    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.rotateTek({
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });

    expect(prepared).toHaveLength(1);
    expect(prepared[0].jobId).toBe('job-1');
    const insert = db.calls.find((call) => INSERT_JOB.test(call.sql))!;
    // The preparation hook ran in the same transaction as the job insert.
    expect(db.transactionOptions).toEqual([
      { isolation: 'serializableReadWrite' },
    ]);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect((insert.params.target_ref as { value?: unknown }).value).toBe(
      `{"keyspace":"mgr-org","mode":"full","strategy":"reencrypt-data","tekId":"tek-1","tekVersion":"2","tenant":{"name":"mgr-org","primaryKeyValue":${JSON.stringify(ORG_PK)}}}`,
    );

    scriptCompletion(db);
    const result = await handle.run();
    expect(result).toMatchObject({ state: 'completed' });
    expect(handled).toHaveLength(1);

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'completed',
          rows_processed: 3n,
          batches_processed: 2n,
        }),
      );
    const persisted = await handle.result();
    db.assertComplete();
    expect(persisted).toMatchObject({
      state: 'completed',
      rowsProcessed: 3,
      batchesProcessed: 2,
    });
  });

  it('reconciles an uncertain job commit by reading the job back', async () => {
    const db = createScriptedExecutor();
    const { strategies, prepared } = fakeStrategies({
      runBatch: () => Promise.resolve({ done: true }),
      verify: () => Promise.resolve(cleanVerification()),
    });
    const { manager } = createManagerHarness({ db, strategies });

    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows();
    db.expect(INSERT_JOB)
      .inTransaction()
      .throws(commitError(new Error('transport lost')));
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ target_ref: '{"mode":"full"}' }));

    const handle = await manager.rotateTek({
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });

    db.assertComplete();
    expect(prepared).toHaveLength(1);
    expect(handle.jobId).toBe('job-1');
  });

  it('rolls back the registration transaction when the preparation hook fails', async () => {
    const db = createScriptedExecutor();
    const noopHandler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
    };
    const failingStrategies: YdbEncryptionRotationStrategies = {
      ...fakeStrategies(noopHandler).strategies,
      rotateTek: {
        prepareJob: () => {
          throw new Error('target allocation failed');
        },
        createHandler: () => ({
          checkpointColumns: [{ column: 'id', type: 'Uuid' }],
          handler: noopHandler,
        }),
      },
    };
    const { manager } = createManagerHarness({
      db,
      strategies: failingStrategies,
    });
    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows();
    db.expect(SELECT_JOB).outsideTransaction().returnsRows();

    await expect(
      manager.rotateTek({
        keyspace: 'mgr-org',
        tenant: { id: ORG_ID },
        strategy: 'reencrypt-data',
      }),
    ).rejects.toThrow(/target allocation failed/);
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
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
      .returnsRows(jobRow({ state: 'running', checkpoint, fencing_token: 4n }));
    const handle = await manager.getJobHandle('job-1');

    scriptCompletion(db, { checkpoint, fencingToken: 4n });
    const result = await handle.run();

    db.assertComplete();
    expect(result).toMatchObject({ state: 'completed', checkpoint });
    expect(seen).toEqual([checkpoint]);
    expect(handled[0].input).toBeUndefined();
  });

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

  it('validates rewrapMek filters before invoking the strategy', async () => {
    const db = createScriptedExecutor();
    const { strategies, prepared } = fakeStrategies({
      runBatch: () => Promise.resolve({ done: true }),
    });
    const { manager } = createManagerHarness({ db, strategies });

    await expect(
      manager.rewrapMek({ targetMasterProviderId: 'missing-provider:v1' }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_PROVIDER_NOT_REGISTERED' });
    await expect(
      manager.rewrapMek({ entities: ['not-configured'] }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_MODE_INVALID' });
    expect(prepared).toHaveLength(0);
    expect(db.calls).toHaveLength(0);
  });

  it('rejects moveTenant for an entity without a tenant binding', async () => {
    const db = createScriptedExecutor();
    const { strategies } = fakeStrategies({
      runBatch: () => Promise.resolve({ done: true }),
    });
    const { manager } = createManagerHarness({
      db,
      strategies,
      entities: [ManagerDevice],
    });

    await expect(
      manager.moveTenant({
        entity: ManagerDevice,
        from: { id: ORG_ID },
        to: { id: ORG_ID },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_REQUIRED' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('YdbEncryptionManager createMissingTek', () => {
  it('creates the initial TEK family inside the fenced batch transaction', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });

    const job = jobRow({ kind: 'createMissingTek', strategy: null });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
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
    db.expect(STATE_SELECT).inTransaction().returnsRows();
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
    expect(insert.scope).toContain('trx');
    const stateRead = db.calls.find((call) => STATE_SELECT.test(call.sql))!;
    expect(stateRead.scope).toContain('trx');
  });

  it('discovers local tenants and creates their families in the batch transaction', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({ keyspace: 'mgr-local' });

    const job = jobRow({
      kind: 'createMissingTek',
      keyspace: 'mgr-local',
      strategy: null,
    });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          keyspace: 'mgr-local',
          strategy: null,
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(/^SELECT `id` FROM `mgr_local_orgs` ORDER BY `id` LIMIT 100$/)
      .inTransaction()
      .returnsRows({ id: ORG_ID });
    db.expect(/^SELECT `id` FROM `mgr_local_orgs` WHERE `id` = \$p0 LIMIT 1$/)
      .inTransaction()
      .returnsRows({ id: ORG_ID });
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_local_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          keyspace: 'mgr-local',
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
    expect(result).toMatchObject({ state: 'completed', checkpoint: ORG_PK });
    expect(
      db.calls.some(
        (call) =>
          call.sql.includes('INSERT INTO `mgr_local_tenant_keys`') &&
          call.scope.includes('trx'),
      ),
    ).toBe(true);
  });

  it('replays the same batch after a retryable failure', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });

    const job = jobRow({ kind: 'createMissingTek', strategy: null });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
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
    // First attempt fails (transaction rolls back, no checkpoint).
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .throws(commitError(new Error('transport lost')));
    // The runner reconciles the persisted checkpoint before retrying.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    // Retry replays the same tenant and succeeds.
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
    db.expect(STATE_SELECT).inTransaction().returnsRows();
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
    expect(result.state).toBe('completed');
    expect(
      db.calls.filter(
        (call) =>
          call.scope.includes('trx') &&
          call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
      ),
    ).toHaveLength(2);
  });

  it('does not dedupe explicit tenant lists with different work', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: '11111111-1111-4111-8111-111111111111' }],
    });

    db.assertComplete();
    expect(
      db.calls.filter((call) => call.sql.includes('dedupe_key = $dedupe_key')),
    ).toHaveLength(0);
    expect(db.calls.filter((call) => INSERT_JOB.test(call.sql))).toHaveLength(
      2,
    );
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

  it('fails closed when resuming a streamed tenant source by id', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const job = jobRow({
      kind: 'createMissingTek',
      keyspace: 'mgr-org',
      strategy: null,
      target_ref: '{"keyspace":"mgr-org","tenantSource":"async"}',
    });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);

    const handle = await manager.getJobHandle('job-1');
    await expect(handle.run()).rejects.toThrow(/re-supply the tenants/);
    db.assertComplete();
  });

  it('fails closed when an extended keyspace is asked to discover tenants', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    await expect(
      manager.createMissingTek({ keyspace: 'mgr-org' }),
    ).rejects.toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*pass explicit tenants/);
    expect(db.calls).toHaveLength(0);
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
      jobTable: JOB_TABLE,
      resetJobs: 2,
    });
    const update = db.calls[0];
    expect(update.sql).not.toContain('fencing_token =');
    expect(update.sql).toContain('WHERE lease_owner IS NOT NULL');
  });
});

describe('YdbEncryptionManager scope-owned construction', () => {
  it('attaches a manager to a scope and looks it up', () => {
    const db = createScriptedExecutor();
    const scope = createOrmScope('mgr-factory');
    const { manager } = createEncryptionManager({
      executor: db.executor,
      scope,
      entities: [ManagerDocument],
      encryption: fullOptions(),
    });
    expect(getEncryptionManager(scope)).toBe(manager);
    expect(() => getEncryptionManager(createOrmScope('mgr-unused'))).toThrow(
      /configureEntities[\s\S]*createEncryptionManager/,
    );
  });

  it('is wired by configureEntities({ encryption })', () => {
    const db = createScriptedExecutor();
    const scope = createOrmScope('mgr-configure');
    configureEntities([ManagerDocument], {
      executor: db.executor,
      scope,
      encryption: fullOptions(),
    });
    const manager = getEncryptionManager(scope);
    expect(manager).toBeDefined();
    expect(typeof manager.status).toBe('function');
  });
});

function fullOptions() {
  const stack = stubEncryptionStack('factory');
  return {
    mode: 'full' as const,
    master: {
      readProviders: [stack.master],
      writeProvider: stack.master,
    },
    data: {
      readProviders: [stack.data],
      writeProvider: stack.data,
    },
    blindIndex: {
      readProviders: [stack.blindIndex],
      writeProvider: stack.blindIndex,
    },
  };
}

describe('YdbEncryptionManager diagnostics', () => {
  it('formats encryption errors without provider text', () => {
    expect(new YdbEncryptionError('ENCRYPTION_MODE_INVALID', 'x').message).toBe(
      'ENCRYPTION_MODE_INVALID: x',
    );
  });
});
