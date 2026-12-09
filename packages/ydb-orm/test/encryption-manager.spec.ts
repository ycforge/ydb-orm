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
  mapToYdb,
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
import { getAttachedEncryptionRuntime } from '../src/internal.js';
import { createEncryptionRuntime } from '../src/encryption/runtime/encryption-runtime.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { commitError } from './helpers/ydb-responses.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';
import {
  BATCH_UPDATE,
  CLAIM_UPDATE,
  COMPLETE_UPDATE,
  FAIL_UPDATE,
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
  verifiedState,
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

function tekJob(input: {
  keyspace?: string;
  target: Record<string, unknown>;
  overrides?: Record<string, unknown>;
}): Record<string, unknown> {
  return jobRow({
    kind: 'createMissingTek',
    strategy: null,
    keyspace: input.keyspace ?? 'mgr-org',
    target_ref: JSON.stringify(input.target),
    ...input.overrides,
  });
}

function expectJobDedupeLookup(
  db: ReturnType<typeof createScriptedExecutor>,
): void {
  db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
    .inTransaction()
    .returnsRows();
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

  it('reconciles a concurrent CREATE TABLE through re-description', async () => {
    const db = createScriptedExecutor();
    const inspector = queuedInspector({
      [KEYS_TABLE]: [null, describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [describeSchema(schemaOf(JOB_TABLE))],
      [AUDIT_TABLE]: [describeSchema(schemaOf(AUDIT_TABLE))],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });
    db.expect(createTable(KEYS_TABLE))
      .outsideTransaction()
      .throws(new Error('path already exists'));

    const result = await manager.init();

    db.assertComplete();
    expect(result.createdTables).toContain(KEYS_TABLE);
    expect(result.verifiedTables).toEqual([JOB_TABLE, AUDIT_TABLE]);
  });

  it('fails when a created table is re-described without all columns', async () => {
    const db = createScriptedExecutor();
    const keysSchema = schemaOf(KEYS_TABLE);
    const incomplete = describeSchema(keysSchema, {
      columns: new Map(
        [...describeSchema(keysSchema).columns].filter(
          ([name]) => name !== 'tek_id',
        ),
      ),
    });
    const inspector = queuedInspector({
      [KEYS_TABLE]: [null, incomplete],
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
      /created table "mgr_org_tenant_keys" is missing columns tek_id/,
    );
    db.assertComplete();
  });

  it('detects a type mismatch introduced after ALTER TABLE', async () => {
    const db = createScriptedExecutor();
    const jobSchema = buildJobExpectedTableSchema();
    const missingManifest = describeSchema(jobSchema, {
      columns: new Map(
        [...describeSchema(jobSchema).columns].filter(
          ([name]) => name !== 'manifest',
        ),
      ),
    });
    const wrongType = describeSchema(jobSchema, {
      columns: new Map(
        [...describeSchema(jobSchema).columns].map(([name, type]) => [
          name,
          name === 'manifest' ? Type_PrimitiveTypeId.INT64 : type,
        ]),
      ),
    });
    const inspector = queuedInspector({
      [KEYS_TABLE]: [describeSchema(schemaOf(KEYS_TABLE))],
      [JOB_TABLE]: [missingManifest, wrongType],
      [AUDIT_TABLE]: [describeSchema(schemaOf(AUDIT_TABLE))],
    });
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      schemaInspector: inspector,
    });
    db.expect(/^ALTER TABLE `ydb_encryption_jobs`/)
      .outsideTransaction()
      .returnsRows();

    await expect(manager.init()).rejects.toThrow(/column type mismatch/);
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
          verification_state: verifiedState({
            checkedRows: 3,
            okRows: 3,
          }),
        }),
      );
    const persisted = await handle.result();
    db.assertComplete();
    expect(persisted).toMatchObject({
      state: 'completed',
      rowsProcessed: 3,
      batchesProcessed: 2,
      verification: { checkedRows: 3, okRows: 3, issues: [] },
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
    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .outsideTransaction()
      .returnsRows();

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
    // A decorated class outside the configured entity allowlist is rejected
    // exactly like an unknown string reference.
    await expect(
      manager.rewrapMek({ entities: [ManagerDevice] }),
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
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });

    const explicitTarget = {
      keyspace: 'mgr-org',
      tenantSource: 'explicit',
      tenants: [{ name: 'mgr-org', primaryKeyValue: ORG_PK }],
    };
    const job = tekJob({ target: explicitTarget });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        tekJob({
          target: explicitTarget,
          overrides: {
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
          },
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
        tekJob({
          target: explicitTarget,
          overrides: {
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
            checkpoint: ORG_PK,
          },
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
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({ keyspace: 'mgr-local' });

    const discoveryTarget = {
      keyspace: 'mgr-local',
      tenantSource: 'discover',
    };
    const job = tekJob({ keyspace: 'mgr-local', target: discoveryTarget });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        tekJob({
          keyspace: 'mgr-local',
          target: discoveryTarget,
          overrides: {
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
          },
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
        tekJob({
          keyspace: 'mgr-local',
          target: discoveryTarget,
          overrides: {
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
            checkpoint: ORG_PK,
          },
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
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });

    const explicitTarget = {
      keyspace: 'mgr-org',
      tenantSource: 'explicit',
      tenants: [{ name: 'mgr-org', primaryKeyValue: ORG_PK }],
    };
    const job = tekJob({ target: explicitTarget });
    const running = (checkpoint?: string) =>
      tekJob({
        target: explicitTarget,
        overrides: {
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          ...(checkpoint !== undefined ? { checkpoint } : {}),
        },
      });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB).inTransaction().returnsRows(running());
    // First attempt fails (transaction rolls back, no checkpoint).
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .throws(commitError(new Error('transport lost')));
    // The runner reconciles the persisted checkpoint before retrying.
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(running());
    // Retry replays the same tenant and succeeds.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running());
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB).inTransaction().returnsRows(running(ORG_PK));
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
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }],
    });
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: '11111111-1111-4111-8111-111111111111' }],
    });

    db.assertComplete();
    const dedupeLookups = db.calls.filter((call) =>
      call.sql.includes('dedupe_key = $dedupe_key'),
    );
    expect(dedupeLookups).toHaveLength(2);
    expect(
      (dedupeLookups[0].params.dedupe_key as { value?: string }).value,
    ).not.toBe(
      (dedupeLookups[1].params.dedupe_key as { value?: string }).value,
    );
    expect(db.calls.filter((call) => INSERT_JOB.test(call.sql))).toHaveLength(
      2,
    );
  });

  it('atomically dedupes equivalent explicit tenant sets regardless of order', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const first = [
      { id: ORG_ID },
      { id: '11111111-1111-4111-8111-111111111111' },
    ];
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const created = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: first,
    });

    // Same set in another order: the atomic dedupe lookup returns the winner,
    // so no second job is registered.
    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows(
        jobRow({ kind: 'createMissingTek', strategy: null, state: 'pending' }),
      );
    const same = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [...first].reverse(),
    });

    db.assertComplete();
    expect(same.jobId).toBe(created.jobId);
    expect(db.calls.filter((call) => INSERT_JOB.test(call.sql))).toHaveLength(
      1,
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

  it('replays a streamed batch after a retryable failure without skipping tenants', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    async function* source() {
      await Promise.resolve();
      yield { id: ORG_ID };
      yield { id: '11111111-1111-4111-8111-111111111111' };
    }
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: source(),
      sourceId: 'stream-retry',
      batchSize: 1,
    });

    const streamTarget = {
      keyspace: 'mgr-org',
      tenantSource: 'async',
      sourceId: 'stream-retry',
    };
    const job = tekJob({ target: streamTarget });
    const running = (checkpoint?: string) =>
      tekJob({
        target: streamTarget,
        overrides: {
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          ...(checkpoint !== undefined ? { checkpoint } : {}),
        },
      });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    // Batch 1 attempt 1 fails before committing.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running());
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .throws(commitError(new Error('transport lost')));
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(running());
    // Batch 1 retry must process the SAME tenant.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running());
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // Batch 2: the next tenant.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running(ORG_PK));
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    const secondPk = `["pk:v1",[["id","Uuid","11111111-1111-4111-8111-111111111111"]]]`;
    // The stream is exhausted: an empty terminal batch closes the job.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running(secondPk));
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB).inTransaction().returnsRows(running(secondPk));
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await handle.run();

    db.assertComplete();
    expect(result).toMatchObject({ state: 'completed', rowsProcessed: 2 });
    const inserts = db.calls.filter(
      (call) =>
        call.scope.includes('trx') &&
        call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
    );
    expect(inserts).toHaveLength(3);
    const serialized = (value: unknown) =>
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === 'bigint' ? item.toString() : item,
      );
    expect(serialized(inserts[0].params.r0_id)).toBe(
      serialized(inserts[1].params.r0_id),
    );
    expect(serialized(inserts[2].params.r0_id)).not.toBe(
      serialized(inserts[0].params.r0_id),
    );
  });

  it('rejects nonconsecutive repeated tenants before they can commit', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const secondId = '11111111-1111-4111-8111-111111111111';
    const secondPk = `["pk:v1",[["id","Uuid","${secondId}"]]]`;
    async function* source() {
      await Promise.resolve();
      yield { id: ORG_ID };
      yield { id: secondId };
      yield { id: ORG_ID };
      yield { id: '22222222-2222-4222-8222-222222222222' };
    }
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: source(),
      sourceId: 'stream-duplicate',
      batchSize: 1,
    });

    const streamTarget = {
      keyspace: 'mgr-org',
      tenantSource: 'async',
      sourceId: 'stream-retry',
    };
    const job = tekJob({ target: streamTarget });
    const running = (checkpoint?: string) =>
      tekJob({
        target: streamTarget,
        overrides: {
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          ...(checkpoint !== undefined ? { checkpoint } : {}),
        },
      });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    // First tenant commits normally.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running());
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // Second tenant commits, advancing the checkpoint past it.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running(ORG_PK));
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // The nonconsecutive duplicate is rejected before writing: every attempt
    // fails closed, so the ambiguous occurrence is never committed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      db.expect(SELECT_JOB).inTransaction().returnsRows(running(secondPk));
      db.expect(SELECT_JOB).outsideTransaction().returnsRows(running(secondPk));
    }
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await handle.run();

    db.assertComplete();
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('ENCRYPTION_JOB_STATE_INVALID');
    const keyInserts = db.calls.filter((call) =>
      call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
    );
    expect(keyInserts).toHaveLength(2);
    // The tenant scheduled after the duplicate is never written: a retry that
    // consumed the stream past the duplicate would insert it here.
    const serialized = (value: unknown) =>
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === 'bigint' ? item.toString() : item,
      );
    expect(
      keyInserts.some(
        (call) =>
          serialized(call.params.r0_id) ===
          serialized(mapToYdb('Uuid', '22222222-2222-4222-8222-222222222222')),
      ),
    ).toBe(false);
  });

  it('rejects an over-budget streamed batch before any key write', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      managerOptions: { streamIdentityBudget: 1 },
    });
    const secondId = '11111111-1111-4111-8111-111111111111';
    async function* source() {
      await Promise.resolve();
      yield { id: ORG_ID };
      yield { id: secondId };
    }
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: source(),
      sourceId: 'budget-stream',
      batchSize: 2,
    });

    const target = {
      keyspace: 'mgr-org',
      tenantSource: 'async',
      sourceId: 'budget-stream',
    };
    const job = tekJob({ target });
    const running = tekJob({
      target,
      overrides: {
        state: 'running',
        fencing_token: 1n,
        lease_owner: 'worker-1',
      },
    });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    // The whole batch is rejected before any key write; a budget checked only
    // after commit would insert both rows here.
    db.expect(SELECT_JOB).inTransaction().returnsRows(running);

    await expect(handle.run()).rejects.toThrow(
      /exceeded the 1-identity duplicate-tracking budget/,
    );

    db.assertComplete();
    expect(
      db.calls.some((call) =>
        call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
      ),
    ).toBe(false);
  });

  it('validates the replayed stream prefix through the committed checkpoint', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const secondId = '11111111-1111-4111-8111-111111111111';
    const secondPk = `["pk:v1",[["id","Uuid","${secondId}"]]]`;
    const sourceId = 'stream-prefix';
    async function* source() {
      await Promise.resolve();
      yield { id: ORG_ID };
      yield { id: secondId };
      yield { id: ORG_ID };
      yield { id: '22222222-2222-4222-8222-222222222222' };
    }
    // Resume a failed job whose checkpoint is the second tenant. The prefix
    // replay [A, B] is recorded (including B); the later A is therefore an
    // ambiguous duplicate and is rejected before any write.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        tekJob({
          target: {
            keyspace: 'mgr-org',
            tenantSource: 'async',
            sourceId,
          },
          overrides: {
            state: 'failed',
            fencing_token: 4n,
            checkpoint: secondPk,
          },
        }),
      );
    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: source(),
      reattach: { jobId: 'job-1', sourceId },
    });

    const job = tekJob({
      target: { keyspace: 'mgr-org', tenantSource: 'async', sourceId },
      overrides: {
        state: 'failed',
        fencing_token: 4n,
        checkpoint: secondPk,
      },
    });
    const running = tekJob({
      target: { keyspace: 'mgr-org', tenantSource: 'async', sourceId },
      overrides: {
        state: 'running',
        fencing_token: 5n,
        lease_owner: 'worker-1',
        checkpoint: secondPk,
      },
    });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 5n });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      db.expect(SELECT_JOB).inTransaction().returnsRows(running);
      db.expect(SELECT_JOB).outsideTransaction().returnsRows(running);
    }
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await handle.run();

    db.assertComplete();
    expect(result.state).toBe('failed');
    expect(
      db.calls.some((call) =>
        call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
      ),
    ).toBe(false);
  });

  it('fails retries when a duplicate is inside the replayed prefix', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const secondId = '11111111-1111-4111-8111-111111111111';
    const secondPk = `["pk:v1",[["id","Uuid","${secondId}"]]]`;
    const laterId = '22222222-2222-4222-8222-222222222222';
    const sourceId = 'stream-prefix-duplicate';
    async function* source() {
      await Promise.resolve();
      yield { id: ORG_ID };
      yield { id: ORG_ID };
      yield { id: secondId };
      yield { id: laterId };
    }
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        tekJob({
          target: { keyspace: 'mgr-org', tenantSource: 'async', sourceId },
          overrides: {
            state: 'failed',
            fencing_token: 4n,
            checkpoint: secondPk,
          },
        }),
      );
    const handle = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: source(),
      reattach: { jobId: 'job-1', sourceId },
    });

    const job = tekJob({
      target: { keyspace: 'mgr-org', tenantSource: 'async', sourceId },
      overrides: {
        state: 'failed',
        fencing_token: 4n,
        checkpoint: secondPk,
      },
    });
    const running = tekJob({
      target: { keyspace: 'mgr-org', tenantSource: 'async', sourceId },
      overrides: {
        state: 'running',
        fencing_token: 5n,
        lease_owner: 'worker-1',
        checkpoint: secondPk,
      },
    });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 5n });
    // Every retry fails on the same corrupt prefix without consuming the suffix.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      db.expect(SELECT_JOB).inTransaction().returnsRows(running);
      db.expect(SELECT_JOB).outsideTransaction().returnsRows(running);
    }
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await handle.run();

    db.assertComplete();
    expect(result.state).toBe('failed');
    expect(
      db.calls.some((call) =>
        call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
      ),
    ).toBe(false);
    const serialized = (value: unknown) =>
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === 'bigint' ? item.toString() : item,
      );
    expect(
      db.calls.some(
        (call) =>
          call.params.r0_id !== undefined &&
          serialized(call.params.r0_id) ===
            serialized(mapToYdb('Uuid', laterId)),
      ),
    ).toBe(false);
  });

  it('rejects an empty explicit tenant list before registering a job', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    await expect(
      manager.createMissingTek({ keyspace: 'mgr-org', tenants: [] }),
    ).rejects.toThrow(/tenant list is empty/);
    expect(db.calls).toHaveLength(0);
  });

  it('reattaches a streamed source only with the exact job id and source identity', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const sourceId = 'orders-stream-2026-12';
    const first = (async function* () {
      await Promise.resolve();
      yield { id: ORG_ID };
    })();
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const created = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: first,
      sourceId,
    });

    // A failed job is resumable and therefore reattachable.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          state: 'failed',
          target_ref: JSON.stringify({
            keyspace: 'mgr-org',
            tenantSource: 'async',
            sourceId,
          }),
        }),
      );
    const reattached = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: (async function* () {
        await Promise.resolve();
        yield { id: ORG_ID };
      })(),
      reattach: { jobId: created.jobId, sourceId },
    });

    db.assertComplete();
    expect(reattached.jobId).toBe(created.jobId);
    expect(db.calls.filter((call) => INSERT_JOB.test(call.sql))).toHaveLength(
      1,
    );
  });

  it('rejects reattachment with a mismatched source identity or completed job', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const stream = async function* () {
      await Promise.resolve();
      yield { id: ORG_ID };
    };
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          target_ref:
            '{"keyspace":"mgr-org","tenantSource":"async","sourceId":"other"}',
        }),
      );
    await expect(
      manager.createMissingTek({
        keyspace: 'mgr-org',
        tenants: stream(),
        reattach: { jobId: 'job-1', sourceId: 'expected' },
      }),
    ).rejects.toThrow(/source identity does not match/);

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          state: 'completed',
          target_ref:
            '{"keyspace":"mgr-org","tenantSource":"async","sourceId":"expected"}',
        }),
      );
    await expect(
      manager.createMissingTek({
        keyspace: 'mgr-org',
        tenants: stream(),
        reattach: { jobId: 'job-1', sourceId: 'expected' },
      }),
    ).rejects.toThrow(/cannot be reattached/);
    db.assertComplete();
  });

  it('never shares one job between two different streamed sources', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const stream = async function* () {
      await Promise.resolve();
      yield { id: ORG_ID };
    };
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const first = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: stream(),
      sourceId: 'stream-a',
    });
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const second = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: stream(),
      sourceId: 'stream-b',
    });

    db.assertComplete();
    expect(second.jobId).not.toBe(first.jobId);
    const lookups = db.calls.filter((call) =>
      call.sql.includes('dedupe_key = $dedupe_key'),
    );
    expect(lookups).toHaveLength(2);
  });

  it('rejects a repeated streamed submission that did not request reattachment', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const sourceId = 'orders-stream';
    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          strategy: null,
          state: 'running',
          target_ref: JSON.stringify({
            keyspace: 'mgr-org',
            tenantSource: 'async',
            sourceId,
          }),
        }),
      );

    await expect(
      manager.createMissingTek({
        keyspace: 'mgr-org',
        tenants: (async function* () {
          await Promise.resolve();
          yield { id: ORG_ID };
        })(),
        sourceId,
      }),
    ).rejects.toThrow(/resume it with reattach/);

    db.assertComplete();
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
  });

  it('requires a stable sourceId for a streamed source', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const stream = async function* () {
      await Promise.resolve();
      yield { id: ORG_ID };
    };

    await expect(
      manager.createMissingTek({ keyspace: 'mgr-org', tenants: stream() }),
    ).rejects.toThrow(/stable non-empty "sourceId"/);
    expect(db.calls).toHaveLength(0);
  });

  it('executes an explicit set in the persisted order, not the latest caller order', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    const secondId = '11111111-1111-4111-8111-111111111111';
    const secondPk = `["pk:v1",[["id","Uuid","${secondId}"]]]`;
    const persistedTarget = {
      keyspace: 'mgr-org',
      tenantSource: 'explicit',
      tenants: [
        { name: 'mgr-org', primaryKeyValue: ORG_PK },
        { name: 'mgr-org', primaryKeyValue: secondPk },
      ],
    };
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();
    const created = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: ORG_ID }, { id: secondId }],
    });

    // The same set in reverse order dedupes to the existing job.
    db.expect(/^SELECT `job_id`, `kind`, .*WHERE dedupe_key = \$dedupe_key/)
      .inTransaction()
      .returnsRows(
        tekJob({
          target: persistedTarget,
          overrides: { state: 'pending' },
        }),
      );
    const reversed = await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [{ id: secondId }, { id: ORG_ID }],
    });
    expect(reversed.jobId).toBe(created.jobId);

    const job = tekJob({ target: persistedTarget });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(job);
    db.expect(SELECT_JOB).inTransaction().returnsRows(job);
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        tekJob({
          target: persistedTarget,
          overrides: {
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
          },
        }),
      );
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `mgr_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        tekJob({
          target: persistedTarget,
          overrides: {
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
            checkpoint: secondPk,
          },
        }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await reversed.run({});
    db.assertComplete();
    expect(result.state).toBe('completed');
    const inserts = db.calls.filter(
      (call) =>
        call.scope.includes('trx') &&
        call.sql.startsWith('INSERT INTO `mgr_org_tenant_keys`'),
    );
    expect(inserts).toHaveLength(2);
    const serialized = (value: unknown) =>
      JSON.stringify(value, (_key, item: unknown) =>
        typeof item === 'bigint' ? item.toString() : item,
      );
    // Persisted order is [ORG, second]; the caller's reversed order is ignored.
    expect(serialized(inserts[0].params.r0_id)).toBe(
      serialized(mapToYdb('Uuid', ORG_ID)),
    );
    expect(serialized(inserts[1].params.r0_id)).toBe(
      serialized(mapToYdb('Uuid', secondId)),
    );
  });

  it('persists an explicit tenant list without duplicate identities', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    expectJobDedupeLookup(db);
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    await manager.createMissingTek({
      keyspace: 'mgr-org',
      tenants: [
        { id: ORG_ID },
        { id: ORG_ID },
        { id: '11111111-1111-4111-8111-111111111111' },
      ],
    });

    db.assertComplete();
    const insert = db.calls.find((call) => INSERT_JOB.test(call.sql))!;
    const target = JSON.parse(
      (insert.params.target_ref as { value?: string }).value as string,
    ) as { tenants: unknown[] };
    expect(target.tenants).toHaveLength(2);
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
      entities: [ManagerDevice],
      encryption: fullOptions(),
    });
    expect(getEncryptionManager(scope)).toBe(manager);
    expect(() => getEncryptionManager(createOrmScope('mgr-unused'))).toThrow(
      /configureEntities[\s\S]*createEncryptionManager/,
    );
  });

  it('is wired by configureEntities({ encryption }) and detached on reconfigure', async () => {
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

    configureEntities([ManagerDocument], {
      executor: db.executor,
      scope,
      encryptionProvider: {
        encrypt: () => Promise.resolve(new Uint8Array([1])),
        decrypt: () => Promise.resolve('x'),
      },
      blindIndexProvider: {
        hash: () => Promise.resolve('h'),
      },
    });
    expect(() => getEncryptionManager(scope)).toThrow(
      /No encryption manager is attached/,
    );
    // An already-issued manager must not keep using the replaced executor.
    await expect(manager.status()).rejects.toThrow(/is stale/);

    configureEntities([ManagerDocument], {
      executor: db.executor,
      scope,
      encryption: fullOptions(),
    });
    expect(getEncryptionManager(scope)).toBeDefined();
  });

  it('rejects a supplied runtime that is not attached to the requested scope', () => {
    const db = createScriptedExecutor();
    const scope = createOrmScope('mgr-foreign-runtime');
    const first = createEncryptionManager({
      executor: db.executor,
      scope,
      entities: [ManagerDevice],
      encryption: fullOptions(),
    });
    const runtimeBefore = getAttachedEncryptionRuntime(scope);
    const foreign = createEncryptionRuntime(scope, fullOptions());

    expect(() =>
      createEncryptionManager({
        executor: db.executor,
        scope,
        entities: [ManagerDevice],
        runtime: foreign,
      }),
    ).toThrow(/not attached to the requested ORM scope/);

    expect(getAttachedEncryptionRuntime(scope)).toBe(runtimeBefore);
    expect(getEncryptionManager(scope)).toBe(first.manager);
    void foreign.dispose();
  });

  it('does not replace a working runtime when factory validation fails', () => {
    const db = createScriptedExecutor();
    const scope = createOrmScope('mgr-atomic');
    const first = createEncryptionManager({
      executor: db.executor,
      scope,
      entities: [ManagerDevice],
      encryption: fullOptions(),
    });
    const runtimeBefore = getAttachedEncryptionRuntime(scope);
    expect(runtimeBefore).toBe(first.runtime);

    expect(() =>
      createEncryptionManager({
        executor: db.executor,
        scope,
        entities: [ManagerDevice],
        encryption: { mode: 'legacy' } as never,
      }),
    ).toThrow(/master and data write providers/);

    expect(getAttachedEncryptionRuntime(scope)).toBe(runtimeBefore);
    expect(getEncryptionManager(scope)).toBe(first.manager);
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
