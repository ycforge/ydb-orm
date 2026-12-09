import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { toJs } from '@ydbjs/value';
import { YdbEncryptionError } from '../src/index.js';
import { YdbJobStore } from '../src/encryption/jobs/job-store.js';
import type { YdbJobBatchContext } from '../src/encryption/jobs/job-store.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { commitError } from './helpers/ydb-responses.js';

const NOW = new Date('2026-12-08T00:00:00.000Z');
const TENANT_PK = `["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]`;
const CHECKPOINT = `["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]`;
const CHECKPOINT_COLUMNS = [{ column: 'id', type: 'Uuid' as const }];

const SELECT_JOB = /^SELECT `job_id`, `kind`, `state`, `entity_name`/;
const CLAIM_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_owner = \$lease_owner, lease_expires_at = \$lease_expires_at, fencing_token = \$fencing_token/;
const HEARTBEAT_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_expires_at = \$lease_expires_at/;
const BATCH_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET checkpoint = \$checkpoint, lease_expires_at/;
const CHECKPOINT_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET checkpoint = \$checkpoint, updated_at = \$updated_at WHERE job_id = \$job_id AND lease_owner = \$lease_owner AND fencing_token = \$fencing_token AND state = \$state/;
const TERMINAL_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_expires_at = \$lease_expires_at, updated_at = \$updated_at, rows_processed = \$rows_processed, batches_processed = \$batches_processed WHERE job_id = \$job_id AND lease_owner = \$lease_owner AND fencing_token = \$fencing_token AND state = \$state/;
const DATA_UPDATE = /^UPDATE `orders`/;
const RESET_UPDATE = /^UPDATE `ydb_encryption_jobs` SET lease_owner = NULL/;

function value(param: unknown): unknown {
  return (param as { value?: unknown }).value;
}

function jobRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    job_id: 'job-1',
    kind: 'rotateTek',
    state: 'running',
    entity_name: null,
    table_name: 'orders',
    keyspace: 'org',
    tenant_pk: TENANT_PK,
    strategy: 'reencrypt-data',
    target_ref: '{"mode":"full"}',
    checkpoint: null,
    lease_owner: 'worker-a',
    // Expired by default: a claim may take over a crashed worker's job.
    lease_expires_at: new Date(NOW.getTime() - 1_000),
    fencing_token: 1n,
    dedupe_key: null,
    error_code: null,
    error_message: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: null,
    manifest: null,
    ...overrides,
  };
}

function createStore() {
  const db = createScriptedExecutor();
  const store = new YdbJobStore({
    executor: db.executor,
    generateId: () => 'job-1',
    now: () => NOW,
  });
  return { db, store };
}

describe('lease claim and heartbeat (contract I.2)', () => {
  it('increments the fencing token only on claim and extends the lease on heartbeat', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 2n });
    db.expect(HEARTBEAT_UPDATE)
      .inTransaction()
      .returnsRows({ fencing_token: 2n });

    const lease = await store.claim({
      jobId: 'job-1',
      owner: 'worker-b',
      leaseMs: 60_000,
    });
    const renewed = await store.heartbeat({
      jobId: 'job-1',
      owner: 'worker-b',
      fencingToken: lease.fencingToken,
      leaseMs: 90_000,
    });

    db.assertComplete();
    expect(lease.fencingToken).toBe('2');
    expect(renewed.leaseExpiresAt.toISOString()).toBe(
      new Date(NOW.getTime() + 90_000).toISOString(),
    );

    const claim = db.calls.find((call) => CLAIM_UPDATE.test(call.sql))!;
    expect(value(claim.params.fencing_token)).toBe(2n);
    expect(value(claim.params.expected_token)).toBe(1n);

    const heartbeat = db.calls.find((call) => HEARTBEAT_UPDATE.test(call.sql))!;
    const [setPart] = heartbeat.sql.split(' WHERE ');
    // Heartbeat validates the token; it never increments it.
    expect(setPart).not.toContain('fencing_token');
    expect(heartbeat.sql).toContain(
      'WHERE job_id = $job_id AND lease_owner = $lease_owner AND fencing_token = $fencing_token AND state = $state',
    );
    expect(value(heartbeat.params.fencing_token)).toBe(2n);
    expect(value(heartbeat.params.lease_owner)).toBe('worker-b');
    expect(value(heartbeat.params.state)).toBe('running');
  });

  it('fails the heartbeat when the lease is no longer owned by the worker', async () => {
    const { db, store } = createStore();
    db.expect(HEARTBEAT_UPDATE).inTransaction().returnsRows();

    await expect(
      store.heartbeat({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });
    db.assertComplete();
  });
});

describe('fencing CAS in the batch transaction (contract I.2–I.3)', () => {
  it('commits data writes, checkpoint and the lease under one fencing guard', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(DATA_UPDATE).inTransaction().returnsRows();
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    let context: YdbJobBatchContext | undefined;
    const outcome = await store.commitBatch({
      jobId: 'job-1',
      owner: 'worker-a',
      fencingToken: '1',
      leaseMs: 60_000,
      checkpointColumns: CHECKPOINT_COLUMNS,
      write: async ({ trx, job }) => {
        context = { trx, job };
        const query = trx([
          'UPDATE `orders` SET `secret` = $secret WHERE `id` = $id',
        ] as unknown as TemplateStringsArray);
        query.parameter('secret', new Uint8Array([1, 2, 3]));
        query.parameter('id', 'row-1');
        await query;
        return { done: false, checkpoint: CHECKPOINT, rowsProcessed: 1 };
      },
    });

    db.assertComplete();
    expect(outcome).toEqual({
      done: false,
      checkpoint: CHECKPOINT,
      rowsProcessed: 1,
    });
    expect(context?.job.checkpoint).toBeUndefined();

    // Exactly one transaction: SELECT guard → data write → job CAS.
    expect(db.transactionOptions).toEqual([
      { isolation: 'serializableReadWrite' },
    ]);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    const [guard, data, commit] = db.calls;
    expect(guard.sql).toMatch(SELECT_JOB);
    expect(data.sql).toMatch(DATA_UPDATE);
    expect(commit.sql).toMatch(BATCH_UPDATE);
    expect(data.scope).toBe(commit.scope);
    expect(data.scope).toContain('trx');

    expect(commit.sql).toContain(
      'WHERE job_id = $job_id AND lease_owner = $lease_owner AND fencing_token = $fencing_token AND state = $state',
    );
    expect(value(commit.params.checkpoint)).toBe(CHECKPOINT);
    expect(value(commit.params.fencing_token)).toBe(1n);
    expect(value(commit.params.lease_owner)).toBe('worker-a');
    expect(value(commit.params.state)).toBe('running');
  });

  it('rejects a stale worker before any data write (token moved on)', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ fencing_token: 2n, lease_owner: 'worker-b' }));

    let wrote = false;
    await expect(
      store.commitBatch({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        write: () => {
          wrote = true;
          return Promise.resolve({ done: true });
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    expect(wrote).toBe(false);
    expect(db.calls).toHaveLength(1);
  });

  it('aborts the whole batch when the checkpoint CAS updates zero rows', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(DATA_UPDATE).inTransaction().returnsRows();
    // The lease was taken between the guard SELECT and the commit.
    db.expect(BATCH_UPDATE).inTransaction().returnsRows();

    await expect(
      store.commitBatch({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        write: async ({ trx }) => {
          const query = trx([
            'UPDATE `orders` SET `secret` = $secret WHERE `id` = $id',
          ] as unknown as TemplateStringsArray);
          query.parameter('secret', new Uint8Array([1, 2, 3]));
          query.parameter('id', 'row-1');
          await query;
          return { done: false, checkpoint: CHECKPOINT, rowsProcessed: 1 };
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    // The data write ran inside the transaction that was rolled back.
    expect(db.calls[1].scope).toBe(db.calls[2].scope);
  });

  it('applies the fencing CAS to a terminal batch that wrote rows', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(DATA_UPDATE).inTransaction().returnsRows();
    // The worker lost the lease after the guard: the terminal batch must abort.
    db.expect(BATCH_UPDATE).inTransaction().returnsRows();

    await expect(
      store.commitBatch({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        write: async ({ trx }) => {
          const query = trx([
            'UPDATE `orders` SET `secret` = $secret WHERE `id` = $id',
          ] as unknown as TemplateStringsArray);
          query.parameter('secret', new Uint8Array([1, 2, 3]));
          query.parameter('id', 'row-1');
          await query;
          return { done: true, checkpoint: CHECKPOINT, rowsProcessed: 1 };
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    // The terminal data write and the job CAS shared the rolled-back tx.
    const jobUpdate = db.calls.find((call) => BATCH_UPDATE.test(call.sql))!;
    expect(jobUpdate.sql).toContain('fencing_token = $fencing_token');
    expect(db.calls[1].scope).toBe(jobUpdate.scope);
  });

  it('requires a checkpoint from a terminal batch that reports processed rows', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(DATA_UPDATE).inTransaction().returnsRows();

    await expect(
      store.commitBatch({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        write: async ({ trx }) => {
          const query = trx([
            'UPDATE `orders` SET `secret` = $secret WHERE `id` = $id',
          ] as unknown as TemplateStringsArray);
          query.parameter('secret', new Uint8Array([1, 2, 3]));
          query.parameter('id', 'row-1');
          await query;
          return { done: true, rowsProcessed: 3 };
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });

    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    // No checkpoint-less terminal commit is possible.
    expect(db.calls.some((call) => TERMINAL_UPDATE.test(call.sql))).toBe(false);
  });

  it('still fences a terminal batch that writes nothing', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const outcome = await store.commitBatch({
      jobId: 'job-1',
      owner: 'worker-a',
      fencingToken: '1',
      leaseMs: 60_000,
      checkpointColumns: CHECKPOINT_COLUMNS,
      write: () => Promise.resolve({ done: true }),
    });

    db.assertComplete();
    expect(outcome).toEqual({ done: true });
    const update = db.calls.find((call) => TERMINAL_UPDATE.test(call.sql))!;
    expect(value(update.params.fencing_token)).toBe(1n);
    expect(value(update.params.lease_owner)).toBe('worker-a');
    expect(value(update.params.state)).toBe('running');
  });

  it('rejects a batch checkpoint that does not match the target PK schema', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(DATA_UPDATE).inTransaction().returnsRows();

    await expect(
      store.commitBatch({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        write: async ({ trx }) => {
          const query = trx([
            'UPDATE `orders` SET `secret` = $secret WHERE `id` = $id',
          ] as unknown as TemplateStringsArray);
          query.parameter('secret', new Uint8Array([1, 2, 3]));
          query.parameter('id', 'row-1');
          await query;
          return {
            done: false,
            checkpoint: `["pk:v1",[["other","Uuid","${'5e9d0693-5aa5-4c21-a511-b4de4cf20960'}"]]]`,
            rowsProcessed: 1,
          };
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });

    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });

  it('unwraps an SDK transaction wrapper around a lease loss', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(CLAIM_UPDATE)
      .inTransaction()
      .throws(
        commitError(
          new YdbEncryptionError(
            'ENCRYPTION_JOB_LEASE_LOST',
            'job "job-1" lease lost during claim',
          ),
        ),
      );

    const failure = await store
      .claim({ jobId: 'job-1', owner: 'worker-b' })
      .catch((error: unknown) => error);

    db.assertComplete();
    expect(failure).toBeInstanceOf(YdbEncryptionError);
    expect(failure).toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });
    // The SDK wrapper message ("Transaction failed.") never wins.
    expect((failure as Error).message).toContain('ENCRYPTION_JOB_LEASE_LOST');
  });

  it('persists a checkpoint under the owner+fencing CAS', async () => {
    const { db, store } = createStore();
    db.expect(CHECKPOINT_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });

    await store.saveCheckpoint({
      jobId: 'job-1',
      owner: 'worker-a',
      fencingToken: '1',
      checkpoint: CHECKPOINT,
      checkpointColumns: CHECKPOINT_COLUMNS,
    });

    db.assertComplete();
    const update = db.calls[0];
    expect(value(update.params.checkpoint)).toBe(CHECKPOINT);
    expect(value(update.params.fencing_token)).toBe(1n);
    expect(value(update.params.lease_owner)).toBe('worker-a');
    // The guard validates every ownership dimension.
    expect(update.sql).toContain(
      'WHERE job_id = $job_id AND lease_owner = $lease_owner AND fencing_token = $fencing_token AND state = $state',
    );
  });

  it('rejects a checkpoint that does not match the target PK schema', async () => {
    const { db, store } = createStore();
    await expect(
      store.saveCheckpoint({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '1',
        checkpoint: `["pk:v1",[["other","Uuid","${'5e9d0693-5aa5-4c21-a511-b4de4cf20960'}"]]]`,
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('restore-time lease reset (spec §22.3, contract I.2)', () => {
  it('fails closed without the explicit stopped-worker precondition', async () => {
    const { db, store } = createStore();
    await expect(
      store.resetJobLeasesAfterRestore({} as never),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    await expect(
      store.resetJobLeasesAfterRestore({ workersStopped: false } as never),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });

  it('resets owner/expiry to epoch zero, preserves fencing tokens and reports the count', async () => {
    const { db, store } = createStore();
    db.expect(RESET_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' }, { job_id: 'job-2' });

    const result = await store.resetJobLeasesAfterRestore({
      workersStopped: true,
    });

    db.assertComplete();
    expect(result).toEqual({
      jobTable: 'ydb_encryption_jobs',
      resetJobs: 2,
    });
    const update = db.calls[0];
    const [setPart] = update.sql.split(' WHERE ');
    expect(setPart).toContain('lease_owner = NULL');
    // Spec §22.3 / AD-7: expiry becomes epoch zero, not NULL.
    expect(setPart).toContain('lease_expires_at = $lease_expires_at');
    expect(setPart).not.toContain('lease_expires_at = NULL');
    expect(toJs(update.params.lease_expires_at as never)).toEqual(new Date(0));
    // The fencing token is the restore evidence: it must survive untouched.
    expect(setPart).not.toContain('fencing_token');
    expect(update.sql).toContain(
      'WHERE lease_owner IS NOT NULL OR lease_expires_at IS NULL OR lease_expires_at > $epoch',
    );
  });

  it('blocks a pre-restore worker from renewing or committing', async () => {
    const { db, store } = createStore();
    // After the reset the row has no owner, epoch expiry and keeps token 7.
    const restored = jobRow({
      lease_owner: null,
      lease_expires_at: new Date(0),
      fencing_token: 7n,
    });
    db.expect(HEARTBEAT_UPDATE).inTransaction().returnsRows();
    db.expect(SELECT_JOB).inTransaction().returnsRows(restored);

    await expect(
      store.heartbeat({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '7',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    let wrote = false;
    await expect(
      store.commitBatch({
        jobId: 'job-1',
        owner: 'worker-a',
        fencingToken: '7',
        checkpointColumns: CHECKPOINT_COLUMNS,
        write: () => {
          wrote = true;
          return Promise.resolve({ done: true });
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    expect(wrote).toBe(false);
  });

  it('lets a post-restore worker claim the preserved token without resetting it', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          lease_owner: null,
          lease_expires_at: new Date(0),
          fencing_token: 7n,
        }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 8n });

    const lease = await store.claim({ jobId: 'job-1', owner: 'worker-c' });

    db.assertComplete();
    expect(lease.fencingToken).toBe('8');
    const update = db.calls.find((call) => CLAIM_UPDATE.test(call.sql))!;
    // The claim compares against the preserved token, so the pre-restore
    // worker's token 7 can never be reused.
    expect(value(update.params.expected_token)).toBe(7n);
  });
});
