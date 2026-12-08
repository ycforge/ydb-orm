import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  ENVELOPE_FORMAT,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  createOrmScope,
  encodeBase64,
  encodeEnvelope,
  releaseEntitiesFromScope,
  type Utf8,
  type Uuid,
  type YdbEnvelopeV1,
} from '../src/index.js';
import { getAttachedEncryptionRuntime } from '../src/internal.js';
import type { YdbEncryptionStrategyContext } from '../src/index.js';
import { YdbJobStore } from '../src/encryption/jobs/job-store.js';
import { createEncryptionRotationStrategies } from '../src/encryption/rotate/rotation-strategies.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';
import {
  BATCH_UPDATE,
  SELECT_JOB,
  jobRow,
} from './helpers/encryption-manager-harness.js';
import { decodedJob, rawParam } from './helpers/rotation-fixtures.js';

/**
 * WS4b2 moveTenant job wiring (spec §12.2, contract H.2/I.6): from/to and
 * pairs, persisted destinations, page checkpoints committed through the job
 * store, resume and same-keyspace rejection.
 */

@YdbTenantEntity({ name: 'mvj-org', keysTable: 'mvj_org_tenant_keys' })
@YdbEntity('mvj_orgs')
class MvjOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('mvj_orders')
class MvjOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => MvjOrg, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted()
  declare secret: string;
}

@YdbExtendedTenant('mvj-region', { keysTable: 'mvj_region_tenant_keys' })
class MvjRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('mvj_composite_orders')
class MvjCompositeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => MvjRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => MvjRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbEncrypted()
  declare secret: string;
}

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORDER_ID = '33333333-3333-4333-8333-333333333333';

const ENTITIES = [MvjOrg, MvjOrder, MvjCompositeOrder] as const;
const NOW = new Date('2026-12-08T00:00:00.000Z');

function tenantPk(id: string): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', id]]]);
}

function orderPk(id = ORDER_ID): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', id]]]);
}

interface MoveHarness {
  db: ReturnType<typeof createScriptedExecutor>;
  context: YdbEncryptionStrategyContext;
  jobStore: YdbJobStore;
  scope: ReturnType<typeof createOrmScope>;
}

let current: MoveHarness | undefined;

afterEach(() => {
  if (current !== undefined) {
    releaseEntitiesFromScope(current.scope, [...ENTITIES]);
    current = undefined;
  }
});

function createMoveHarness(): MoveHarness {
  const db = createScriptedExecutor();
  const scope = createOrmScope(
    `mvj-${Math.random().toString(36).slice(2, 10)}`,
  );
  const stack = stubEncryptionStack('mvj');
  configureEntities([...ENTITIES], {
    executor: db.executor,
    scope,
    encryption: {
      mode: 'full',
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    },
  });
  const runtime = getAttachedEncryptionRuntime(scope)!;
  const context = {
    executor: db.executor,
    runtime,
    entities: ENTITIES,
    keyStore: {} as never,
    keyService: {} as never,
    jobStore: {} as never,
  } as unknown as YdbEncryptionStrategyContext;
  const harness: MoveHarness = {
    db,
    context,
    jobStore: new YdbJobStore({ executor: db.executor, now: () => NOW }),
    scope,
  };
  current = harness;
  return harness;
}

/** Fake move engine capturing the request of every page. */
function fakeEngine(results: Array<Record<string, unknown>>) {
  const calls: Array<Record<string, unknown>> = [];
  const factory = (() => ({
    run: (input: Record<string, unknown>) => {
      calls.push(input);
      const next = results.shift();
      if (!next) throw new Error('fake move engine: no scripted page');
      return Promise.resolve(next);
    },
  })) as unknown as import('../src/encryption/rotate/rotation-strategies.js').YdbRotationMoveEngineFactory;
  return { factory, calls };
}

function moveJob(input: {
  tableName: string;
  entityName: string;
  targetRef: Record<string, unknown>;
}) {
  return decodedJob({
    kind: 'moveTenant',
    keyspace:
      input.tableName === 'mvj_composite_orders' ? 'mvj-region' : 'mvj-org',
    tableName: input.tableName,
    entityName: input.entityName,
    targetRef: input.targetRef,
  });
}

function rawJob(checkpoint?: string) {
  return jobRow({
    kind: 'moveTenant',
    state: 'running',
    lease_owner: 'worker-1',
    fencing_token: 1n,
    ...(checkpoint !== undefined ? { checkpoint } : {}),
  });
}

describe('moveTenant job strategy', () => {
  it('moves from/to, commits the page checkpoint through the job store and resumes', async () => {
    const harness = createMoveHarness();
    const { db, context, jobStore } = harness;
    const from = { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_A) };
    const to = { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_B) };
    const job = moveJob({
      tableName: 'mvj_orders',
      entityName: 'MvjOrder',
      targetRef: {
        entity: 'MvjOrder',
        tableName: 'mvj_orders',
        keyspace: 'mvj-org',
        from,
        to,
      },
    });
    const { factory, calls } = fakeEngine([
      {
        moved: 2,
        pairs: [{ from, to, moved: 2, lastKey: orderPk(), done: false }],
      },
      {
        moved: 1,
        pairs: [{ from, to, moved: 1, lastKey: orderPk(), done: true }],
      },
    ]);
    const strategies = createEncryptionRotationStrategies({
      moveEngineFactory: factory,
    });
    const plan = await strategies.moveTenant.createHandler({
      context,
      job,
    });
    const signal = new AbortController().signal;

    db.expect(SELECT_JOB).inTransaction().returnsRows(rawJob());
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    const first = await jobStore.commitBatch({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      leaseMs: 120_000,
      checkpointColumns: plan.checkpointColumns,
      write: ({ trx, job: row }) =>
        plan.handler.runBatch({
          trx,
          job: row,
          batchSize: 10,
          signal,
          checkpoint: undefined,
        }),
    });
    db.assertComplete();
    expect(first.done).toBe(false);
    expect(calls[0]).toMatchObject({
      from,
      to,
      batchSize: 10,
      maxPages: 1,
    });
    const update = db.calls.find((call) => BATCH_UPDATE.test(call.sql))!;
    const committed = rawParam<string>(update, 'checkpoint');
    expect(committed).toContain('rotation_pair');
    const firstCheckpoint = first.done ? undefined : first.checkpoint;
    expect(firstCheckpoint).toBe(committed);

    // Resume: the next batch starts after the committed page key.
    db.expect(SELECT_JOB).inTransaction().returnsRows(rawJob(committed));
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    const second = await jobStore.commitBatch({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      leaseMs: 120_000,
      checkpointColumns: plan.checkpointColumns,
      write: ({ trx, job: row }) =>
        plan.handler.runBatch({
          trx,
          job: row,
          batchSize: 10,
          signal,
          checkpoint: committed,
        }),
    });
    db.assertComplete();
    expect(second.done).toBe(true);
    expect(calls[1]).toMatchObject({
      from,
      to,
      fromCheckpoint: { from, to, lastKey: orderPk(), done: false },
    });
  });

  it('iterates persisted pairs and records the destination scope for verification', async () => {
    const harness = createMoveHarness();
    const { db, context, jobStore } = harness;
    const pairOne = {
      from: { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_A) },
      to: { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_B) },
    };
    const pairTwo = {
      from: { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_B) },
      to: { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_A) },
    };
    const job = moveJob({
      tableName: 'mvj_orders',
      entityName: 'MvjOrder',
      targetRef: {
        entity: 'MvjOrder',
        tableName: 'mvj_orders',
        keyspace: 'mvj-org',
        pairs: [pairOne, pairTwo],
      },
    });
    const { factory, calls } = fakeEngine([
      {
        moved: 1,
        pairs: [{ ...pairOne, moved: 1, lastKey: orderPk(), done: true }],
      },
      {
        moved: 1,
        pairs: [{ ...pairTwo, moved: 1, lastKey: orderPk(), done: true }],
      },
    ]);
    const strategies = createEncryptionRotationStrategies({
      moveEngineFactory: factory,
    });
    const plan = await strategies.moveTenant.createHandler({ context, job });
    const signal = new AbortController().signal;

    db.expect(SELECT_JOB).inTransaction().returnsRows(rawJob());
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    const first = await jobStore.commitBatch({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      leaseMs: 120_000,
      checkpointColumns: plan.checkpointColumns,
      write: ({ trx, job: row }) =>
        plan.handler.runBatch({
          trx,
          job: row,
          batchSize: 10,
          signal,
          checkpoint: undefined,
        }),
    });
    db.assertComplete();
    expect(first.done).toBe(false);
    expect(calls[0]).toMatchObject({ from: pairOne.from, to: pairOne.to });

    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(rawJob(first.done ? undefined : first.checkpoint));
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    const second = await jobStore.commitBatch({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      leaseMs: 120_000,
      checkpointColumns: plan.checkpointColumns,
      write: ({ trx, job: row }) =>
        plan.handler.runBatch({
          trx,
          job: row,
          batchSize: 10,
          signal,
          checkpoint: first.done ? undefined : first.checkpoint,
        }),
    });
    db.assertComplete();
    expect(second.done).toBe(true);
    // The second pair starts at its own beginning (no cross-pair key).
    expect(calls[1]).toMatchObject({ from: pairTwo.from, to: pairTwo.to });
    expect(calls[1].fromCheckpoint).toBeUndefined();
  });

  it('supports composite tenant identities', async () => {
    const harness = createMoveHarness();
    const { context } = harness;
    const from = { regionId: ORG_A, regionZone: 'eu' as Utf8 };
    const to = { regionId: ORG_B, regionZone: 'us' as Utf8 };
    const job = moveJob({
      tableName: 'mvj_composite_orders',
      entityName: 'MvjCompositeOrder',
      targetRef: {
        entity: 'MvjCompositeOrder',
        tableName: 'mvj_composite_orders',
        keyspace: 'mvj-region',
        from: {
          name: 'mvj-region',
          primaryKeyValue: JSON.stringify([
            'pk:v1',
            [
              ['id', 'Uuid', ORG_A],
              ['zone', 'Utf8', 'eu'],
            ],
          ]),
        },
        to: {
          name: 'mvj-region',
          primaryKeyValue: JSON.stringify([
            'pk:v1',
            [
              ['id', 'Uuid', ORG_B],
              ['zone', 'Utf8', 'us'],
            ],
          ]),
        },
      },
    });
    const { factory, calls } = fakeEngine([
      { moved: 0, pairs: [{ from, to, moved: 0, done: true }] },
    ]);
    const strategies = createEncryptionRotationStrategies({
      moveEngineFactory: factory,
    });
    const plan = await strategies.moveTenant.createHandler({ context, job });
    const outcome = await plan.handler.runBatch({
      trx: harness.db.executor,
      job,
      batchSize: 10,
      signal: new AbortController().signal,
      checkpoint: undefined,
    });
    expect(outcome.done).toBe(true);
    expect(calls[0].from).toMatchObject({
      name: 'mvj-region',
      primaryKeyValue: job.targetRef
        ? JSON.parse(job.targetRef).from.primaryKeyValue
        : undefined,
    });
    expect(calls[0].to).toMatchObject({
      name: 'mvj-region',
      primaryKeyValue: job.targetRef
        ? JSON.parse(job.targetRef).to.primaryKeyValue
        : undefined,
    });
  });

  it('rejects pair identities of another keyspace before the job runs', async () => {
    const harness = createMoveHarness();
    const { db, context } = harness;
    const strategies = createEncryptionRotationStrategies();
    await expect(
      Promise.resolve().then(() =>
        strategies.moveTenant.prepareJob!({
          context,
          input: {
            entity: MvjOrder,
            from: { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_A) },
            to: { name: 'other-keyspace', primaryKeyValue: tenantPk(ORG_B) },
          },
          jobId: 'job-1',
          trx: db.executor,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_REQUIRED' });
    expect(db.calls).toHaveLength(0);
  });

  it('verifies destination rows against the persisted tenant tuples', async () => {
    const harness = createMoveHarness();
    const { db, context } = harness;
    const destination = {
      name: 'mvj-org',
      primaryKeyValue: tenantPk(ORG_B),
    };
    const job = moveJob({
      tableName: 'mvj_orders',
      entityName: 'MvjOrder',
      targetRef: {
        entity: 'MvjOrder',
        tableName: 'mvj_orders',
        keyspace: 'mvj-org',
        from: { name: 'mvj-org', primaryKeyValue: tenantPk(ORG_A) },
        to: destination,
      },
    });
    const plan =
      await createEncryptionRotationStrategies().moveTenant.createHandler({
        context,
        job,
      });

    const movedRow = {
      id: ORDER_ID,
      orgId: ORG_B,
      secret: new Uint8Array([1, 2, 3]),
      _ydb_enc_scheme: 'full',
      _ydb_envelope: encodeEnvelope(envelopeFor(destination)),
    };
    const staleRow = {
      id: ORDER_ID,
      orgId: ORG_A,
      secret: new Uint8Array([1, 2, 3]),
      _ydb_enc_scheme: 'full',
      _ydb_envelope: encodeEnvelope(
        envelopeFor({ name: 'mvj-org', primaryKeyValue: tenantPk(ORG_A) }),
      ),
    };
    const PAGE =
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `orgId` FROM `mvj_orders` WHERE \(`orgId` = \$t0\) ORDER BY `id` LIMIT 1000$/;
    db.expect(PAGE).returnsRows(movedRow);
    const clean = await plan.handler.verify!({
      job,
      signal: new AbortController().signal,
    });
    db.assertComplete();
    expect(clean).toMatchObject({
      complete: true,
      checkedRows: 1,
      okRows: 1,
      issues: [],
    });
    // I.7: destination verification never fetches ciphertext columns.
    const verifyPage = db.calls.find((call) => PAGE.test(call.sql))!;
    expect(verifyPage.sql).not.toContain('`secret`');

    db.expect(PAGE).returnsRows(staleRow);
    const dirty = await plan.handler.verify!({
      job,
      signal: new AbortController().signal,
    });
    db.assertComplete();
    expect(dirty.complete).toBe(true);
    expect(dirty.issues.map((issue) => issue.code)).toContain(
      'TENANT_MISMATCH',
    );
  });
});

/** Structurally valid full envelope for the move verification scan. */
function envelopeFor(tenant: {
  name: string;
  primaryKeyValue: string;
}): YdbEnvelopeV1 {
  const eekId = 'eek-move';
  const eekVersion = '1';
  return {
    format: ENVELOPE_FORMAT,
    mode: 'full',
    tenant,
    eek: {
      id: eekId,
      version: eekVersion,
      keyFormatId: 'ycforge.stub-raw-256:v1',
      wrappedKey: encodeBase64(new Uint8Array([1, 2, 3, 4])),
      wrapping: {
        kind: 'tek',
        reference: {
          providerId: 'acme.data-mvj:v1',
          tenantName: tenant.name,
          tenantPrimaryKeyValue: tenant.primaryKeyValue,
          tekId: 'tek-move',
          tekVersion: '1',
        },
      },
    },
    fields: {
      secret: {
        providerId: 'acme.data-mvj:v1',
        key: { kind: 'eek', eekId, eekVersion },
      },
    },
  };
}
