import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import { YdbEncryptionError } from '../src/index.js';
import {
  YdbJobStore,
  buildJobDedupeKey,
  sanitizeJobError,
} from '../src/encryption/jobs/job-store.js';
import {
  YdbAuditStore,
  buildAuditDetails,
  checkpointFingerprint,
} from '../src/encryption/keys/audit-store.js';
import {
  MAX_VERIFICATION_STATE_BYTES,
  encodeVerificationProgress,
  parseVerificationProgress,
  verificationCheckpointFingerprint,
} from '../src/encryption/jobs/verification-state.js';
import { YdbJobRunner } from '../src/encryption/jobs/job-runner.js';
import type {
  YdbJobRunHandler,
  YdbJobVerificationResult,
} from '../src/encryption/jobs/job-runner.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  abortedTransactionError,
  commitError,
  unavailableError,
} from './helpers/ydb-responses.js';

const NOW = new Date('2026-12-08T00:00:00.000Z');
const TENANT_PK = `["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]`;
const CHECKPOINT = `["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]`;
/** A checkpoint strictly after CHECKPOINT: the row advanced past the proof. */
const ADVANCED_CHECKPOINT = `["pk:v1",[["id","Uuid","99999999-9999-4999-8999-999999999999"]]]`;
const CHECKPOINT_COLUMNS = [{ column: 'id', type: 'Uuid' as const }];

const SELECT_JOB = /^SELECT `job_id`, `kind`, `state`, `entity_name`/;
const INSERT_JOB = /^INSERT INTO `ydb_encryption_jobs`/;
const CLAIM_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_owner = \$lease_owner, lease_expires_at = \$lease_expires_at, fencing_token = \$fencing_token/;
const BATCH_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET checkpoint = \$checkpoint, lease_expires_at/;
/** Terminal batch CAS: no checkpoint assignment, still fenced. */
const TERMINAL_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET lease_expires_at = \$lease_expires_at, updated_at = \$updated_at, rows_processed = \$rows_processed, batches_processed = \$batches_processed WHERE job_id = \$job_id AND lease_owner = \$lease_owner AND fencing_token = \$fencing_token AND state = \$state/;
const COMPLETE_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET (checkpoint = \$checkpoint, )?state = \$state, completed_at = \$completed_at/;
const FAIL_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET state = \$state, error_code = \$error_code/;
const VERIFY_STATE_UPDATE =
  /^UPDATE `ydb_encryption_jobs` SET verification_state = \$verification_state, updated_at = \$updated_at WHERE job_id = \$job_id AND lease_owner = \$lease_owner AND fencing_token = \$fencing_token AND state = \$state/;

/** Static heartbeat timers: tests never wait for a real interval. */
const silentTimers = {
  setInterval: () => 'handle',
  clearInterval: () => undefined,
};

function value(param: unknown): unknown {
  return (param as { value?: unknown }).value;
}

function item(param: unknown): unknown {
  return (param as { item?: unknown }).item;
}

function jobRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    job_id: 'job-1',
    kind: 'rotateTek',
    state: 'pending',
    entity_name: null,
    table_name: null,
    keyspace: 'org',
    tenant_pk: TENANT_PK,
    strategy: 'reencrypt-data',
    target_ref: '{"mode":"full"}',
    checkpoint: null,
    lease_owner: null,
    lease_expires_at: null,
    fencing_token: 0n,
    dedupe_key: null,
    error_code: null,
    error_message: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: null,
    manifest: null,
    verification_state: null,
    ...overrides,
  };
}

function createStore(db = createScriptedExecutor()) {
  const store = new YdbJobStore({
    executor: db.executor,
    generateId: () => 'job-1',
    now: () => NOW,
  });
  return { db, store };
}

/** Clean, complete verification page used by runner tests. */
function cleanVerification(
  overrides: Partial<YdbJobVerificationResult> = {},
): YdbJobVerificationResult {
  return {
    checkedRows: 0,
    okRows: 0,
    issues: [],
    coverageLimitations: [],
    complete: true,
    ...overrides,
  };
}

/** Persisted clean/complete verification state bound to a data checkpoint. */
function verifiedState(
  input: {
    checkpoint?: string;
    checkedRows?: number;
    okRows?: number;
    cursor?: string;
    coverageLimitations?: string[];
  } = {},
): string {
  return encodeVerificationProgress({
    ...(input.checkpoint !== undefined
      ? {
          checkpointFingerprint: verificationCheckpointFingerprint(
            input.checkpoint,
          ),
        }
      : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    complete: true,
    clean: true,
    checkedRows: input.checkedRows ?? 0,
    okRows: input.okRows ?? input.checkedRows ?? 0,
    issues: [],
    coverageLimitations: input.coverageLimitations ?? [],
  });
}

/** Completion-transaction read of a running, verified job row. */
function verifiedJobRow(
  input: {
    checkpoint?: string;
    verificationState?: string;
    fencingToken?: bigint;
    kind?: string;
    checkedRows?: number;
    coverageLimitations?: string[];
    cursor?: string;
  } = {},
): Record<string, unknown> {
  return jobRow({
    state: 'running',
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.checkpoint !== undefined ? { checkpoint: input.checkpoint } : {}),
    ...(input.fencingToken !== undefined
      ? { fencing_token: input.fencingToken }
      : {}),
    lease_owner: 'worker-1',
    verification_state:
      input.verificationState ??
      verifiedState({
        ...(input.checkpoint !== undefined
          ? { checkpoint: input.checkpoint }
          : {}),
        ...(input.checkedRows !== undefined
          ? { checkedRows: input.checkedRows }
          : {}),
        ...(input.coverageLimitations !== undefined
          ? { coverageLimitations: input.coverageLimitations }
          : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      }),
  });
}

describe('YdbJobStore.createJob', () => {
  it('registers a pending job with an exact Int64 fencing token and canonical dedupe key', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();

    const result = await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      mode: 'full',
      targetRef: {
        keyspace: 'org',
        tenantPk: TENANT_PK,
        tekId: 'tek-1',
        newVersion: '2',
        strategy: 'reencrypt-data',
      },
    });

    db.assertComplete();
    expect(result.created).toBe(true);
    expect(result.row).toMatchObject({
      jobId: 'job-1',
      kind: 'rotateTek',
      state: 'pending',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      fencingToken: '0',
    });
    expect(db.transactionOptions).toEqual([
      { isolation: 'serializableReadWrite' },
    ]);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);

    const insert = db.calls.find((call) => INSERT_JOB.test(call.sql))!;
    expect(insert.scope).toContain('trx');
    expect(insert.sql).toContain(
      '(`job_id`, `kind`, `state`, `entity_name`, `table_name`, `keyspace`, `tenant_pk`, `strategy`, `target_ref`, `checkpoint`, `lease_owner`, `lease_expires_at`, `fencing_token`, `dedupe_key`, `error_code`, `error_message`, `created_at`, `updated_at`, `completed_at`, `manifest`, `verification_state`, `rows_processed`, `batches_processed`)',
    );
    expect(value(insert.params.state)).toBe('pending');
    expect(value(insert.params.fencing_token)).toBe(0n);
    expect(value(insert.params.job_id)).toBe('job-1');
    expect(value(insert.params.dedupe_key)).toBe(
      buildJobDedupeKey({
        kind: 'rotateTek',
        keyspace: 'org',
        tenantPk: TENANT_PK,
        strategy: 'reencrypt-data',
      }),
    );
    expect(value(insert.params.dedupe_key)).toBe(
      `["rotateTek","org",${JSON.stringify(TENANT_PK)},null,"reencrypt-data"]`,
    );
    // target_ref is canonical JSON (deterministic key order, no whitespace)
    // and persists the validated resolved mode for claim-time revalidation.
    expect(value(insert.params.target_ref)).toBe(
      `{"keyspace":"org","mode":"full","newVersion":"2","strategy":"reencrypt-data","tekId":"tek-1","tenantPk":${JSON.stringify(TENANT_PK)}}`,
    );
    expect(item(insert.params.lease_owner)).toBeNull();
    expect(item(insert.params.checkpoint)).toBeNull();
  });

  it('returns the existing pending/running job instead of duplicating it', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ job_id: 'job-existing', state: 'running' }));

    const result = await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      mode: 'full',
    });

    db.assertComplete();
    expect(result.created).toBe(false);
    expect(result.row.jobId).toBe('job-existing');
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
    // Completed/failed jobs are never deduped: the lookup is state-scoped.
    const lookup = db.calls[0];
    expect(lookup.sql).toContain('state IN ($state_pending, $state_running)');
    expect(value(lookup.params.state_pending)).toBe('pending');
    expect(value(lookup.params.state_running)).toBe('running');
  });

  it('skips the dedupe lookup when dedupe is disabled', async () => {
    const { db, store } = createStore();
    db.expect(INSERT_JOB).inTransaction().returnsRows();

    const result = await store.createJob({
      kind: 'moveTenant',
      tableName: 'orders',
      dedupe: false,
    });

    db.assertComplete();
    expect(result.created).toBe(true);
    expect(db.calls).toHaveLength(1);
  });

  it('reconciles a lost serializable create race by reading the winner', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().throws(abortedTransactionError());
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ job_id: 'job-winner', state: 'pending' }));

    const result = await store.createJob({
      kind: 'rewrapMek',
      keyspace: 'org',
    });

    db.assertComplete();
    expect(result.created).toBe(false);
    expect(result.row.jobId).toBe('job-winner');
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });
});

describe('YdbJobStore kind/strategy validation (contract I.1)', () => {
  it.each([
    ['rotateTek without strategy', { kind: 'rotateTek' }],
    [
      'rotateTek with an unknown strategy',
      { kind: 'rotateTek', strategy: 'bogus' as never },
    ],
    [
      'moveTenant with a strategy',
      { kind: 'moveTenant', strategy: 'reencrypt-data' as never },
    ],
    ['an unknown kind', { kind: 'nope' }],
  ])('rejects %s with ENCRYPTION_JOB_STATE_INVALID', async (_label, input) => {
    const { db, store } = createStore();
    await expect(store.createJob(input as never)).rejects.toMatchObject({
      code: 'ENCRYPTION_JOB_STATE_INVALID',
    });
    // Rejected before any SQL: no job row, no key version.
    expect(db.calls).toHaveLength(0);
  });
});

describe('YdbJobStore rotation mode validation (contract I.1)', () => {
  it.each([
    [
      'rotateTek without the resolved mode',
      { kind: 'rotateTek', strategy: 'reencrypt-data' },
    ],
    [
      'rewrap-eek for a per-tenant keyspace',
      { kind: 'rotateTek', strategy: 'rewrap-eek', mode: 'per-tenant' },
    ],
    [
      'rotateTek for a legacy keyspace',
      { kind: 'rotateTek', strategy: 'reencrypt-data', mode: 'legacy' },
    ],
    [
      'rotateTek for a per-entity table',
      { kind: 'rotateTek', strategy: 'reencrypt-data', mode: 'per-entity' },
    ],
  ])('rejects %s with ENCRYPTION_MODE_INVALID', async (_label, input) => {
    const { db, store } = createStore();
    await expect(store.createJob(input as never)).rejects.toMatchObject({
      code: 'ENCRYPTION_MODE_INVALID',
    });
    // The mode matrix fails before any job row or key version is created.
    expect(db.calls).toHaveLength(0);
  });

  it('accepts rewrap-eek for a full-mode keyspace and persists the mode', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();

    await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'rewrap-eek',
      mode: 'full',
    });

    db.assertComplete();
    const insert = db.calls.find((call) => INSERT_JOB.test(call.sql))!;
    expect(value(insert.params.target_ref)).toBe('{"mode":"full"}');
  });

  it('rejects a persisted per-tenant rewrap-eek combination on claim', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          strategy: 'rewrap-eek',
          target_ref: '{"mode":"per-tenant"}',
        }),
      );

    await expect(
      store.claim({ jobId: 'job-1', owner: 'worker-1' }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    // No claim UPDATE: an invalid persisted combination never starts.
    expect(db.calls).toHaveLength(1);
  });

  it('rejects a persisted rotateTek row without a mode', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ target_ref: '{"tekId":"tek-1"}' }));
    await expect(
      store.claim({ jobId: 'job-1', owner: 'worker-1' }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
  });
});

describe('YdbJobStore state machine', () => {
  it('claims a pending job, incrementing the fencing token exactly once', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });

    const lease = await store.claim({
      jobId: 'job-1',
      owner: 'worker-1',
      leaseMs: 60_000,
    });

    db.assertComplete();
    expect(lease.fencingToken).toBe('1');
    expect(lease.row.state).toBe('running');
    expect(lease.row.leaseOwner).toBe('worker-1');
    expect(lease.leaseExpiresAt.toISOString()).toBe(
      new Date(NOW.getTime() + 60_000).toISOString(),
    );

    const update = db.calls.find((call) => CLAIM_UPDATE.test(call.sql))!;
    expect(value(update.params.lease_owner)).toBe('worker-1');
    expect(value(update.params.fencing_token)).toBe(1n);
    expect(value(update.params.expected_token)).toBe(0n);
    expect(value(update.params.expected_state)).toBe('pending');
    expect(value(update.params.state)).toBe('running');
    expect(
      (update.params.lease_expires_at as { constructor: { name: string } })
        .constructor.name,
    ).toBe('Timestamp');
    // A claim clears the previous terminal markers of a resumed job.
    expect(update.sql).toContain('completed_at = NULL');
    expect(update.sql).toContain('error_code = NULL');
  });

  it('rejects a claim of a completed job', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ state: 'completed', fencing_token: 3n }));

    await expect(
      store.claim({ jobId: 'job-1', owner: 'worker-1' }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    expect(db.calls).toHaveLength(1);
  });

  it('rejects a claim while another worker holds a live lease', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          lease_owner: 'worker-old',
          lease_expires_at: new Date(NOW.getTime() + 30_000),
          fencing_token: 1n,
        }),
      );

    await expect(
      store.claim({ jobId: 'job-1', owner: 'worker-new', leaseMs: 60_000 }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });
    db.assertComplete();
  });

  it('re-claims a running job whose lease expired', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          lease_owner: 'worker-old',
          lease_expires_at: new Date(NOW.getTime() - 1_000),
          fencing_token: 1n,
        }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 2n });

    const lease = await store.claim({ jobId: 'job-1', owner: 'worker-new' });

    db.assertComplete();
    expect(lease.fencingToken).toBe('2');
    const update = db.calls.find((call) => CLAIM_UPDATE.test(call.sql))!;
    expect(value(update.params.expected_token)).toBe(1n);
  });

  it('completes a running job and clears the lease and any error', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        verifiedJobRow({ checkpoint: CHECKPOINT, fencingToken: 1n }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    await store.complete({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      checkpoint: CHECKPOINT,
      checkpointColumns: CHECKPOINT_COLUMNS,
    });

    db.assertComplete();
    const update = db.calls.find((call) => COMPLETE_UPDATE.test(call.sql))!;
    expect(update.sql).toContain('checkpoint = $checkpoint');
    expect(update.sql).toContain('state = $state');
    expect(update.sql).toContain('lease_owner = NULL');
    expect(update.sql).toContain('lease_expires_at = NULL');
    expect(update.sql).toContain('error_code = NULL');
    // The verification proof is retained so result() can report it.
    expect(update.sql).not.toContain('verification_state = NULL');
    expect(update.sql).toContain(
      'WHERE job_id = $job_id AND lease_owner = $lease_owner AND fencing_token = $fencing_token AND state = $expected_state',
    );
    expect(value(update.params.state)).toBe('completed');
    expect(value(update.params.checkpoint)).toBe(CHECKPOINT);
    expect(value(update.params.fencing_token)).toBe(1n);
  });

  it('completes a key-only job without persisted verification proof', async () => {
    const { db, store } = createStore();
    // createMissingTek writes no entity rows, so I.7 verification does not apply.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'createMissingTek',
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          strategy: null,
          verification_state: null,
        }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    await store.complete({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
    });

    db.assertComplete();
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(true);
  });

  it('refuses completion without a persisted verification result', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: null,
        }),
      );

    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('refuses completion of a dirty or partial verification scan', async () => {
    const { db, store } = createStore();
    const dirty = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(CHECKPOINT),
      complete: true,
      clean: false,
      checkedRows: 2,
      okRows: 1,
      issues: [
        { tableName: 'orders', pk: CHECKPOINT, code: 'ENVELOPE_MISSING' },
      ],
      coverageLimitations: [],
    });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: dirty,
        }),
      );

    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });

    // A clean but incomplete scan must not complete either.
    const partial = encodeVerificationProgress({
      complete: false,
      clean: true,
      checkedRows: 1,
      okRows: 1,
      issues: [],
      coverageLimitations: [],
      cursor: 'page-2',
    });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: partial,
        }),
      );

    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('refuses completion backed by a stale data checkpoint', async () => {
    const { db, store } = createStore();
    const stale = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(
        `["pk:v1",[["id","Uuid","11111111-1111-4111-8111-111111111111"]]]`,
      ),
      complete: true,
      clean: true,
      checkedRows: 4,
      okRows: 4,
      issues: [],
      coverageLimitations: [],
    });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: stale,
        }),
      );

    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: CHECKPOINT,
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('rejects a supplied checkpoint that differs from the persisted checkpoint', async () => {
    const { db, store } = createStore();
    // The persisted checkpoint advanced past the proof the caller wants to
    // reuse: supplying the older (proof-matching) checkpoint must not complete
    // the job nor roll the row back to it.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: ADVANCED_CHECKPOINT,
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: verifiedState({ checkpoint: CHECKPOINT }),
        }),
      );

    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: CHECKPOINT,
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });

    // A supplied checkpoint is never authoritative, even when the proof is
    // bound to it: the row's checkpoint is the only valid target.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: verifiedState({
            checkpoint: ADVANCED_CHECKPOINT,
          }),
        }),
      );

    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: ADVANCED_CHECKPOINT,
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });

    db.assertComplete();
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('validates the proof against the persisted checkpoint when none is supplied', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        verifiedJobRow({ checkpoint: CHECKPOINT, fencingToken: 1n }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    await store.complete({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
    });

    db.assertComplete();
    const update = db.calls.find((call) => COMPLETE_UPDATE.test(call.sql))!;
    // No checkpoint was supplied, so the update must not rewrite it.
    expect(update.sql).not.toContain('checkpoint = $checkpoint');
    expect(value(update.params.state)).toBe('completed');
  });

  it('never persists plaintext or arbitrary error messages', async () => {
    const { db, store } = createStore();
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const long = `${'x'.repeat(700)}\nsecond line\u0000 super-secret-value`;
    await store.fail({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      error: new Error(long),
    });

    db.assertComplete();
    const update = db.calls[0];
    const message = value(update.params.error_message) as string;
    // Unknown errors collapse to a fixed, secret-free fallback pair.
    expect(message).toBe('job failed with an unrecognized error');
    expect(value(update.params.error_code)).toBe(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
    expect(message).not.toContain('super-secret-value');
    expect(message).not.toContain('xxxx');
    expect(value(update.params.state)).toBe('failed');
    expect(update.sql).toContain('completed_at = $completed_at');
    expect(update.sql).toContain('lease_owner = NULL');
  });

  it('keeps an allowlisted code and rebuilds the message from trusted job metadata', () => {
    const sanitized = sanitizeJobError(
      new YdbEncryptionError(
        'ENCRYPTION_JOB_LEASE_LOST',
        'job "job-1" lease/fencing token is no longer valid',
        { jobId: 'job-1' },
      ),
      { jobId: 'job-1', kind: 'rotateTek' },
    );
    expect(sanitized).toEqual({
      code: 'ENCRYPTION_JOB_LEASE_LOST',
      message: 'ENCRYPTION_JOB_LEASE_LOST: jobId=job-1 kind=rotateTek',
    });
  });

  it('drops unsafe job metadata instead of persisting it', () => {
    const sanitized = sanitizeJobError(
      new YdbEncryptionError('ENCRYPTION_KEY_NOT_FOUND', 'not found'),
      { jobId: 'tok_live secret/value' },
    );
    expect(sanitized).toEqual({
      code: 'ENCRYPTION_KEY_NOT_FOUND',
      message: 'ENCRYPTION_KEY_NOT_FOUND',
    });
  });

  it('never copies external error context or messages into the record', () => {
    const external = Object.assign(new Error('plaintext super-secret-value'), {
      code: 'CRYPTO_PROVIDER_UNAVAILABLE',
      context: {
        providerId: 'acme.mek:v1',
        tekId: 'tok_live_51H8xQ4eZv9Kp2mN7rT3',
        wrapped: 'AAECAwQFBgcICQ==',
      },
    });
    // External context is untrusted: only the exact code survives.
    expect(sanitizeJobError(external)).toEqual({
      code: 'CRYPTO_PROVIDER_UNAVAILABLE',
      message: 'CRYPTO_PROVIDER_UNAVAILABLE',
    });

    const spoofed = Object.assign(new Error('x'), {
      code: 'not-a-taxonomy-code',
      context: { jobId: 'job-1' },
    });
    expect(sanitizeJobError(spoofed, { jobId: 'job-1' })).toEqual({
      code: 'ENCRYPTION_JOB_STATE_INVALID',
      message: 'job failed with an unrecognized error',
    });
  });

  it('rejects a checkpoint that does not match the physical PK schema', async () => {
    const { db, store } = createStore();
    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: '{"not":"pk"}',
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    // Wrong column shape (another table's PK) is rejected too.
    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: `["pk:v1",[["tenant_id","Uuid","${'5e9d0693-5aa5-4c21-a511-b4de4cf20960'}"]]]`,
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    // Non-canonical JSON (whitespace) is rejected even with valid values.
    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: CHECKPOINT.replace('",[', '", ['),
        checkpointColumns: CHECKPOINT_COLUMNS,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });

  it('requires checkpoint columns whenever a checkpoint is supplied', async () => {
    const { db, store } = createStore();
    await expect(
      store.complete({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        checkpoint: CHECKPOINT,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('YdbJobRunner', () => {
  it('starts no timers at construction (no autonomous scheduler)', () => {
    const intervalSpy = jest.spyOn(globalThis, 'setInterval');
    const db = createScriptedExecutor();
    const store = new YdbJobStore({ executor: db.executor });

    new YdbJobRunner({ store });
    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
  });

  it('resumes from the persisted checkpoint and completes the job', async () => {
    const { db, store } = createStore();
    const seen: Array<string | undefined> = [];

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({ state: 'running', checkpoint: CHECKPOINT, fencing_token: 4n }),
      );
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({ state: 'running', checkpoint: CHECKPOINT, fencing_token: 4n }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 5n });
    // Batch 1: guard + checkpoint commit.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 5n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // Batch 2: nothing left to do; the terminal batch still commits under CAS.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 5n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // The clean final verification page is persisted before completion...
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    // ...and the fenced completion transaction re-reads that proof.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        verifiedJobRow({ checkpoint: CHECKPOINT, fencingToken: 5n }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch(input) {
        seen.push(input.checkpoint);
        if (seen.length === 1) {
          return Promise.resolve({
            done: false,
            checkpoint: CHECKPOINT,
            rowsProcessed: 7,
          });
        }
        return Promise.resolve({ done: true });
      },
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
      batchSize: 10,
    });

    db.assertComplete();
    expect(seen).toEqual([CHECKPOINT, CHECKPOINT]);
    expect(result).toMatchObject({
      jobId: 'job-1',
      kind: 'rotateTek',
      state: 'completed',
      batchesProcessed: 1,
      rowsProcessed: 7,
      checkpoint: CHECKPOINT,
    });
    const complete = db.calls.find((call) => COMPLETE_UPDATE.test(call.sql))!;
    expect(value(complete.params.checkpoint)).toBe(CHECKPOINT);
  });

  it('rejects a verification-required job without a verifier before claiming it', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    const runner = new YdbJobRunner({ store, timers: silentTimers });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: { runBatch: () => Promise.resolve({ done: true }) },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    // Fails before the claim: no lease, no data writes.
    expect(db.calls).toHaveLength(1);
  });

  it('starts from the claimed checkpoint, not the pre-claim read', async () => {
    const { db, store } = createStore();
    const seen: Array<string | undefined> = [];

    // Pre-claim read has no checkpoint; another worker advances it before the
    // claim, so the claim result is the authoritative resume position.
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ checkpoint: CHECKPOINT }));
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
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
      .returnsRows(
        verifiedJobRow({ checkpoint: CHECKPOINT, fencingToken: 1n }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch(input) {
        seen.push(input.checkpoint);
        return Promise.resolve({ done: true });
      },
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
    });

    db.assertComplete();
    expect(seen).toEqual([CHECKPOINT]);
    expect(result.state).toBe('completed');
  });

  it('keeps the job resumable while verification pages remain', async () => {
    const { db, store } = createStore();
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
    // Incomplete page: progress is persisted under the fence.
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: () =>
        Promise.resolve(
          cleanVerification({
            checkedRows: 40,
            okRows: 40,
            complete: false,
            checkpoint: 'verification-page-2',
          }),
        ),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
      maxVerificationPages: 1,
    });

    db.assertComplete();
    // No issues, but the scan is incomplete: the job must not complete.
    expect(result.state).toBe('running');
    expect(result.verification?.checkedRows).toBe(40);
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('completes only after a full paginated verification', async () => {
    const { db, store } = createStore();
    const checkpoints: Array<string | undefined> = [];
    let pages = 0;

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
    // Page 1 is incomplete: its progress is persisted before the next page.
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    // The clean final page is persisted as well, before any completion attempt.
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        verifiedJobRow({
          checkedRows: 12,
          cursor: 'page-2',
          coverageLimitations: ['raw SQL rows are outside this proof'],
          fencingToken: 1n,
        }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: (input) => {
        checkpoints.push(input.verificationCheckpoint);
        pages += 1;
        if (pages === 1) {
          return Promise.resolve(
            cleanVerification({
              checkedRows: 5,
              okRows: 5,
              complete: false,
              checkpoint: 'page-2',
              coverageLimitations: ['raw SQL rows are outside this proof'],
            }),
          );
        }
        return Promise.resolve(
          cleanVerification({
            checkedRows: 7,
            okRows: 7,
            complete: true,
            coverageLimitations: ['raw SQL rows are outside this proof'],
          }),
        );
      },
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
      maxVerificationPages: 5,
    });

    db.assertComplete();
    expect(checkpoints).toEqual([undefined, 'page-2']);
    expect(result.state).toBe('completed');
    expect(result.verification).toEqual({
      checkedRows: 12,
      okRows: 12,
      issues: [],
      coverageLimitations: ['raw SQL rows are outside this proof'],
    });
  });

  it('persists the clean final verification page before completing', async () => {
    const { db, store } = createStore();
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

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: {
        runBatch: () => Promise.resolve({ done: true }),
        verify: () => Promise.resolve(cleanVerification()),
      },
    });

    db.assertComplete();
    expect(result.state).toBe('completed');
    const persistIndex = db.calls.findIndex((call) =>
      VERIFY_STATE_UPDATE.test(call.sql),
    );
    const completeIndex = db.calls.findIndex((call) =>
      COMPLETE_UPDATE.test(call.sql),
    );
    expect(persistIndex).toBeGreaterThan(-1);
    // The proof is durable before the terminal transition starts.
    expect(persistIndex).toBeLessThan(completeIndex);
  });

  it('refuses to complete when the persisted verification proof vanished', async () => {
    const { db, store } = createStore();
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
    // The fenced read sees no proof (e.g. a restore or a foreign writer).
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          verification_state: null,
        }),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () => Promise.resolve({ done: true }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });

    db.assertComplete();
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('reconciles a completion whose response was lost', async () => {
    const { db, store } = createStore();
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
    db.expect(COMPLETE_UPDATE).inTransaction().throws(unavailableError());
    // Reconciliation read: the completion actually committed.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ state: 'completed', fencing_token: 1n }));

    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
    });

    db.assertComplete();
    expect(result.state).toBe('completed');
    // A lost response must never produce a failure transition.
    expect(db.calls.some((call) => FAIL_UPDATE.test(call.sql))).toBe(false);
  });

  it('does not accept a completion recorded under another fencing token', async () => {
    const { db, store } = createStore();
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
    db.expect(COMPLETE_UPDATE).inTransaction().throws(unavailableError());
    // Another worker re-claimed and completed the job: its row must not be
    // reported as this worker's success.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ state: 'completed', fencing_token: 2n }));

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () => Promise.resolve({ done: true }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
  });

  it('propagates a definitive lease error from the completion write without read-back', async () => {
    const { db, store } = createStore();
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
    db.expect(COMPLETE_UPDATE)
      .inTransaction()
      .throws(
        new YdbEncryptionError(
          'ENCRYPTION_JOB_LEASE_LOST',
          'job "job-1" completion rejected by the lease CAS',
        ),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () => Promise.resolve({ done: true }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    // Definitive lease loss: no reconciliation read of another worker's row.
    db.assertComplete();
    expect(db.calls.filter((call) => SELECT_JOB.test(call.sql))).toHaveLength(
      4,
    );
    expect(db.calls.some((call) => FAIL_UPDATE.test(call.sql))).toBe(false);
  });

  it('treats a failure CAS that updated no running row as definitive', async () => {
    const { db, store } = createStore();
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
    db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
    // Batch reconciliation sees the persisted failed state.
    const failedRow = jobRow({
      state: 'failed',
      fencing_token: 1n,
      lease_owner: null,
      error_code: 'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
      error_message: 'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE: jobId=job-1',
    });
    db.expect(SELECT_JOB).outsideTransaction().returnsRows(failedRow);
    // The failure CAS no longer matches a running row under this token: the
    // store reports a definite lease loss, which is not reconciled away.
    db.expect(FAIL_UPDATE).inTransaction().returnsRows();

    const handler: YdbJobRunHandler = {
      runBatch: () =>
        Promise.resolve({
          done: false,
          checkpoint: CHECKPOINT,
          rowsProcessed: 1,
        }),
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 1,
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    // No read-back follows the definitive failure CAS.
    expect(db.calls).toHaveLength(7);
    expect(db.calls.filter((call) => SELECT_JOB.test(call.sql))).toHaveLength(
      4,
    );
  });

  it('terminates on an SDK-wrapped lease loss without recording a failure', async () => {
    const { db, store } = createStore();
    let batches = 0;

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
    db.expect(BATCH_UPDATE)
      .inTransaction()
      .throws(
        commitError(
          new YdbEncryptionError(
            'ENCRYPTION_JOB_LEASE_LOST',
            'job "job-1" lease lost during batch',
          ),
        ),
      );
    const handler: YdbJobRunHandler = {
      runBatch() {
        batches += 1;
        return Promise.resolve({
          done: false,
          checkpoint: CHECKPOINT,
          rowsProcessed: 1,
        });
      },
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    expect(batches).toBe(1);
    expect(db.calls.some((call) => FAIL_UPDATE.test(call.sql))).toBe(false);
  });

  it('reconciles an unknown commit outcome by adopting the persisted checkpoint', async () => {
    const { db, store } = createStore();
    const seen: Array<string | undefined> = [];

    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    // First attempt: data + checkpoint written, but the commit is unconfirmed.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
    // Reconciliation: the row now carries the committed checkpoint.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    // The committed checkpoint is confirmed progress: the batch is adopted and
    // the next batch finds no more work (no failed attempt, no rework).
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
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
      .returnsRows(
        verifiedJobRow({ checkpoint: CHECKPOINT, fencingToken: 1n }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch(input) {
        seen.push(input.checkpoint);
        if (seen.length === 1) {
          return Promise.resolve({
            done: false,
            checkpoint: CHECKPOINT,
            rowsProcessed: 3,
          });
        }
        return Promise.resolve({ done: true });
      },
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 1,
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
    });

    db.assertComplete();
    expect(seen).toEqual([undefined, CHECKPOINT]);
    expect(result.state).toBe('completed');
    expect(result.checkpoint).toBe(CHECKPOINT);
    expect(result.rowsProcessed).toBe(0);
  });

  it('does not adopt a completed row written under another fencing token', async () => {
    const { db, store } = createStore();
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
    db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
    // Reconciliation sees a completion from a later claim (token 2), not the
    // unknown outcome of this batch (token 1).
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'completed',
          fencing_token: 2n,
          lease_owner: null,
        }),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 1,
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () =>
            Promise.resolve({
              done: false,
              checkpoint: CHECKPOINT,
              rowsProcessed: 1,
            }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    db.assertComplete();
    expect(db.calls.some((call) => FAIL_UPDATE.test(call.sql))).toBe(false);
  });

  it('fails the job after the bounded retry cap with a sanitized error', async () => {
    const { db, store } = createStore();

    db.expect(SELECT_JOB).outsideTransaction().returnsRows(jobRow());
    db.expect(SELECT_JOB).inTransaction().returnsRows(jobRow());
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(SELECT_JOB)
        .inTransaction()
        .returnsRows(
          jobRow({
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
          }),
        );
      db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
      db.expect(SELECT_JOB)
        .outsideTransaction()
        .returnsRows(
          jobRow({
            state: 'running',
            fencing_token: 1n,
            lease_owner: 'worker-1',
          }),
        );
    }
    // The shared failure path writes the sanitized transition first.
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch: () =>
        Promise.resolve({
          done: false,
          checkpoint: CHECKPOINT,
          rowsProcessed: 1,
        }),
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 2,
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
    });

    db.assertComplete();
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('ENCRYPTION_JOB_STATE_INVALID');
    const fail = db.calls.find((call) => FAIL_UPDATE.test(call.sql))!;
    // Transport messages are not persisted: only the fixed fallback pair.
    expect(value(fail.params.error_message)).toBe(
      'job failed with an unrecognized error',
    );
    expect(value(fail.params.error_code)).toBe('ENCRYPTION_JOB_STATE_INVALID');
  });

  it('stops at a batch boundary when the caller aborts and keeps the checkpoint', async () => {
    const { db, store } = createStore();
    const controller = new AbortController();
    const timers = {
      setInterval: jest.fn((_callback: () => void, _ms: number) => {
        return 'heartbeat-handle';
      }),
      clearInterval: jest.fn(),
    };
    let batches = 0;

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
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch() {
        batches += 1;
        controller.abort();
        return Promise.resolve({
          done: false,
          checkpoint: CHECKPOINT,
          rowsProcessed: 2,
        });
      },
      verify: () => Promise.resolve(cleanVerification()),
    };
    const runner = new YdbJobRunner({
      store,
      timers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
      signal: controller.signal,
    });

    db.assertComplete();
    expect(batches).toBe(1);
    expect(result.state).toBe('running');
    expect(result.checkpoint).toBe(CHECKPOINT);
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
    // The heartbeat timer exists only for the lifetime of run().
    expect(timers.setInterval).toHaveBeenCalledTimes(1);
    expect(timers.setInterval).toHaveBeenCalledWith(
      expect.any(Function),
      30_000,
    );
    expect(timers.clearInterval).toHaveBeenCalledWith('heartbeat-handle');
  });

  it('fails the job when completion verification reports issues', async () => {
    const { db, store } = createStore();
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
    // A dirty complete scan is persisted before the failure transition.
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: () =>
        Promise.resolve({
          checkedRows: 2,
          okRows: 1,
          issues: [
            {
              tableName: 'orders',
              pk: CHECKPOINT,
              code: 'TEK_REFERENCE_MISMATCH',
            },
          ],
          coverageLimitations: [],
          complete: true,
        }),
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
    });

    db.assertComplete();
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE');
    expect(result.verification?.issues).toHaveLength(1);
    // The job is not marked completed with outstanding issues.
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('fails a completed scan whose findings were all omitted from the state', async () => {
    const { db, store } = createStore();
    // A prior save kept the scan complete and dirty but could not fit any
    // finding; the omitted count is the only remaining evidence of dirtiness.
    const omitted = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(CHECKPOINT),
      complete: true,
      clean: false,
      checkedRows: 5,
      okRows: 2,
      issues: [],
      omittedIssues: 3,
      coverageLimitations: [],
    });

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: omitted,
        }),
      );
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: omitted,
        }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 2n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 2n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(FAIL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    let verifyCalls = 0;
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: {
        runBatch: () => Promise.resolve({ done: true }),
        verify: () => {
          verifyCalls += 1;
          return Promise.resolve(cleanVerification());
        },
      },
    });

    db.assertComplete();
    expect(verifyCalls).toBe(0);
    // Omitted findings keep the scan dirty: the job fails instead of completing.
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE');
    // The report states the loss even though no retained issue is left.
    expect(result.verification?.issues).toEqual([]);
    expect(result.verification?.coverageLimitations).toContain(
      'Verification omitted 3 finding(s) to stay within the persisted state bound.',
    );
    expect(db.calls.some((call) => COMPLETE_UPDATE.test(call.sql))).toBe(false);
  });

  it('reports the omitted finding count on a resumed compacted scan', async () => {
    const { db, store } = createStore();
    const omitted = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(CHECKPOINT),
      cursor: 'page-2',
      complete: false,
      clean: false,
      checkedRows: 2,
      okRows: 0,
      issues: [],
      omittedIssues: 2,
      coverageLimitations: ['raw SQL rows are outside this proof'],
    });

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: omitted,
        }),
      );
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: omitted,
        }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 2n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 2n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });

    const cursors: Array<string | undefined> = [];
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      maxVerificationPages: 1,
      handler: {
        runBatch: () => Promise.resolve({ done: true }),
        verify: (input) => {
          cursors.push(input.verificationCheckpoint);
          return Promise.resolve(
            cleanVerification({
              checkedRows: 1,
              okRows: 1,
              complete: false,
              checkpoint: 'page-3',
            }),
          );
        },
      },
    });

    db.assertComplete();
    // The compacted scan resumes from its persisted cursor...
    expect(cursors).toEqual(['page-2']);
    expect(result.state).toBe('running');
    // ...and the report distinguishes it from a genuinely clean scan: every
    // retained finding is gone, but the omitted count is still stated.
    expect(result.verification?.issues).toEqual([]);
    expect(result.verification?.coverageLimitations).toEqual([
      'raw SQL rows are outside this proof',
      'Verification omitted 2 finding(s) to stay within the persisted state bound.',
    ]);
  });

  it('resumes a verification scan across run() calls from the persisted cursor', async () => {
    const { db, store } = createStore();
    const cursors: Array<string | undefined> = [];

    // Run 1: one incomplete page is scanned and persisted under the fence.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ state: 'pending', checkpoint: CHECKPOINT }));
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ state: 'pending', checkpoint: CHECKPOINT }));
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });

    const handler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: (input) => {
        cursors.push(input.verificationCheckpoint);
        return Promise.resolve(
          cleanVerification({
            checkedRows: 40,
            okRows: 40,
            complete: false,
            checkpoint: 'page-2',
          }),
        );
      },
    };
    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const first = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler,
      maxVerificationPages: 1,
    });

    db.assertComplete();
    expect(first.state).toBe('running');
    const persistedState = value(
      db.calls.find((call) => VERIFY_STATE_UPDATE.test(call.sql))!.params
        .verification_state,
    ) as string;
    expect(parseVerificationProgress(persistedState)).toMatchObject({
      checkpointFingerprint: verificationCheckpointFingerprint(CHECKPOINT),
      cursor: 'page-2',
      complete: false,
      checkedRows: 40,
    });

    // Run 2: the next worker continues at page 2 instead of restarting.
    const resumed = createScriptedExecutor();
    const resumeStore = new YdbJobStore({
      executor: resumed.executor,
      generateId: () => 'job-1',
      now: () => NOW,
    });
    const restored = jobRow({
      state: 'running',
      checkpoint: CHECKPOINT,
      fencing_token: 1n,
      lease_owner: 'worker-a',
      lease_expires_at: new Date(NOW.getTime() - 1_000),
      verification_state: persistedState,
    });
    resumed.expect(SELECT_JOB).outsideTransaction().returnsRows(restored);
    resumed.expect(SELECT_JOB).inTransaction().returnsRows(restored);
    resumed
      .expect(CLAIM_UPDATE)
      .inTransaction()
      .returnsRows({ fencing_token: 2n });
    resumed
      .expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 2n,
          lease_owner: 'worker-1',
        }),
      );
    resumed
      .expect(TERMINAL_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    // The clean final page (accumulated across both runs) is persisted...
    resumed
      .expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    // ...and read back inside the fenced completion transaction.
    resumed
      .expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        verifiedJobRow({
          checkpoint: CHECKPOINT,
          fencingToken: 2n,
          checkedRows: 47,
          cursor: 'page-2',
        }),
      );
    resumed
      .expect(COMPLETE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });

    const resumedHandler: YdbJobRunHandler = {
      runBatch: () => Promise.resolve({ done: true }),
      verify: (input) => {
        cursors.push(input.verificationCheckpoint);
        return Promise.resolve(
          cleanVerification({ checkedRows: 7, okRows: 7, complete: true }),
        );
      },
    };
    const resumedRunner = new YdbJobRunner({
      store: resumeStore,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const second = await resumedRunner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: resumedHandler,
    });

    resumed.assertComplete();
    expect(cursors).toEqual([undefined, 'page-2']);
    expect(second.state).toBe('completed');
    // Counters accumulate across runs instead of restarting from zero.
    expect(second.verification?.checkedRows).toBe(47);
    expect(second.verification?.okRows).toBe(47);
  });

  it('completes from a persisted clean complete scan without rescanning', async () => {
    const { db, store } = createStore();
    let verifyCalls = 0;
    const persisted = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(CHECKPOINT),
      complete: true,
      clean: true,
      checkedRows: 10,
      okRows: 10,
      issues: [],
      coverageLimitations: [],
    });

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: persisted,
        }),
      );
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: persisted,
        }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 2n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 2n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // The existing clean complete proof is re-read under the fence, not rescanned.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 2n,
          lease_owner: 'worker-1',
          verification_state: persisted,
        }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: {
        runBatch: () => Promise.resolve({ done: true }),
        verify: () => {
          verifyCalls += 1;
          return Promise.resolve(cleanVerification());
        },
      },
    });

    db.assertComplete();
    expect(verifyCalls).toBe(0);
    expect(result.state).toBe('completed');
    expect(result.verification).toEqual({
      checkedRows: 10,
      okRows: 10,
      issues: [],
      coverageLimitations: [],
    });
  });

  it('discards verification progress collected at another data checkpoint', async () => {
    const { db, store } = createStore();
    const stale = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(
        `["pk:v1",[["id","Uuid","11111111-1111-4111-8111-111111111111"]]]`,
      ),
      cursor: 'stale-page-2',
      complete: false,
      clean: true,
      checkedRows: 99,
      okRows: 99,
      issues: [],
      coverageLimitations: [],
    });
    const observed: Array<string | undefined> = [];

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: stale,
        }),
      );
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 1n,
          verification_state: stale,
        }),
      );
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 2n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          checkpoint: CHECKPOINT,
          fencing_token: 2n,
          lease_owner: 'worker-1',
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });
    // The fresh scan is persisted (it replaced the stale progress)...
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    // ...and completion re-reads it under the fence.
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        verifiedJobRow({
          checkpoint: CHECKPOINT,
          fencingToken: 2n,
          checkedRows: 3,
        }),
      );
    db.expect(COMPLETE_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: {
        runBatch: () => Promise.resolve({ done: true }),
        verify: (input) => {
          observed.push(input.verificationCheckpoint);
          return Promise.resolve(
            cleanVerification({ checkedRows: 3, okRows: 3, complete: true }),
          );
        },
      },
    });

    db.assertComplete();
    expect(observed).toEqual([undefined]);
    expect(result.verification?.checkedRows).toBe(3);
  });

  it('confirms a lost failure transition by fencing token', async () => {
    const { db, store } = createStore();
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
    db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
    // Batch reconciliation sees a live job.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    // The failure write commits, but its response is lost.
    db.expect(FAIL_UPDATE).inTransaction().throws(unavailableError());
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'failed',
          fencing_token: 1n,
          lease_owner: null,
          error_code: 'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
          error_message:
            'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE: jobId=job-1',
        }),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 1,
    });
    const result = await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: {
        runBatch: () =>
          Promise.resolve({
            done: false,
            checkpoint: CHECKPOINT,
            rowsProcessed: 1,
          }),
        verify: () => Promise.resolve(cleanVerification()),
      },
    });

    db.assertComplete();
    expect(result.state).toBe('failed');
    expect(result.error).toEqual({
      code: 'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
      message: 'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE: jobId=job-1',
    });
  });

  it('propagates a definitive failure-transition lease loss without read-back', async () => {
    const { db, store } = createStore();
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
    db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    // The failure CAS itself reports a definitive lease loss.
    db.expect(FAIL_UPDATE)
      .inTransaction()
      .throws(
        new YdbEncryptionError(
          'ENCRYPTION_JOB_LEASE_LOST',
          'job "job-1" lease lost during failure transition',
        ),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 1,
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () =>
            Promise.resolve({
              done: false,
              checkpoint: CHECKPOINT,
              rowsProcessed: 1,
            }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    // No read-back after a definitive lease error: another worker's state
    // must never be accepted as this worker's outcome.
    db.assertComplete();
    expect(db.calls).toHaveLength(7);
    expect(db.calls.filter((call) => SELECT_JOB.test(call.sql))).toHaveLength(
      4,
    );
  });

  it('rejects a failure transition recorded under another fencing token', async () => {
    const { db, store } = createStore();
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
    db.expect(BATCH_UPDATE).inTransaction().throws(unavailableError());
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
        }),
      );
    // Unknown outcome: the failure write may have committed elsewhere.
    db.expect(FAIL_UPDATE).inTransaction().throws(unavailableError());
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({
          state: 'failed',
          fencing_token: 2n,
          lease_owner: null,
          error_code: 'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
        }),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
      maxBatchAttempts: 1,
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () =>
            Promise.resolve({
              done: false,
              checkpoint: CHECKPOINT,
              rowsProcessed: 1,
            }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });
    db.assertComplete();
  });

  it('propagates a lease loss without reading back another worker state', async () => {
    const { db, store } = createStore();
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
    db.expect(BATCH_UPDATE)
      .inTransaction()
      .throws(
        new YdbEncryptionError(
          'ENCRYPTION_JOB_LEASE_LOST',
          'job "job-1" lease lost during batch',
        ),
      );

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: {
          runBatch: () =>
            Promise.resolve({
              done: false,
              checkpoint: CHECKPOINT,
              rowsProcessed: 1,
            }),
          verify: () => Promise.resolve(cleanVerification()),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_LEASE_LOST' });

    // No read-back and no failure write: the loss is terminal for this worker.
    db.assertComplete();
    // get, claim SELECT, claim UPDATE, batch guard SELECT, failed batch UPDATE.
    expect(db.calls).toHaveLength(5);
    expect(db.calls.some((call) => FAIL_UPDATE.test(call.sql))).toBe(false);
  });

  it('passes the claimed row (not the pre-claim read) to verification', async () => {
    const { db, store } = createStore();
    let verifiedAgainst: string | undefined;

    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(
        jobRow({ target_ref: '{"mode":"full","tekId":"pre-claim"}' }),
      );
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ target_ref: '{"mode":"full","tekId":"claimed"}' }));
    db.expect(CLAIM_UPDATE).inTransaction().returnsRows({ fencing_token: 1n });
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          target_ref: '{"mode":"full","tekId":"claimed"}',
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

    const runner = new YdbJobRunner({
      store,
      timers: silentTimers,
      generateWorkerId: () => 'worker-1',
    });
    await runner.run({
      jobId: 'job-1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      handler: {
        runBatch: () => Promise.resolve({ done: true }),
        verify: (input) => {
          verifiedAgainst = input.job.targetRef;
          return Promise.resolve(cleanVerification());
        },
      },
    });

    db.assertComplete();
    expect(verifiedAgainst).toBe('{"mode":"full","tekId":"claimed"}');
  });

  it('rejects a reserved backfillLegacy job before claiming it', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ kind: 'backfillLegacy' }));
    const runner = new YdbJobRunner({ store, timers: silentTimers });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: { runBatch: () => Promise.resolve({ done: true }) },
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    db.assertComplete();
    expect(db.calls).toHaveLength(1);
  });

  it('rejects a heartbeat interval that is not shorter than the lease', async () => {
    const { db, store } = createStore();
    const runner = new YdbJobRunner({ store, timers: silentTimers });
    await expect(
      runner.run({
        jobId: 'job-1',
        checkpointColumns: CHECKPOINT_COLUMNS,
        handler: { runBatch: () => Promise.resolve({ done: true }) },
        heartbeatMs: 5_000,
        leaseMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    // Validation happens before any query.
    expect(db.calls).toHaveLength(0);
  });
});

describe('append-only audit (contract E.3)', () => {
  it('writes job.created inside the creation transaction with an id actor', async () => {
    const db = createScriptedExecutor();
    const audit = new YdbAuditStore({
      executor: db.executor,
      now: () => NOW,
      generateId: () => 'audit-1',
    });
    const store = new YdbJobStore({
      executor: db.executor,
      audit,
      generateId: () => 'job-1',
      now: () => NOW,
    });
    db.expect(SELECT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();
    db.expect(/^INSERT INTO `ydb_encryption_audit`/)
      .inTransaction()
      .returnsRows();

    await store.createJob({ kind: 'rotateEek', tableName: 'orders' });

    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    const insert = db.calls.find((call) =>
      call.sql.startsWith('INSERT INTO `ydb_encryption_audit`'),
    )!;
    expect(insert.scope).toContain('trx');
    expect(value(insert.params.audit_id)).toBe('audit-1');
    expect(value(insert.params.operation)).toBe('job.created');
    expect(value(insert.params.actor)).toBe('job:job-1');
    expect(value(insert.params.details)).toBe('{"kind":"rotateEek"}');
  });

  it('rejects arbitrary detail fields on an audit event', async () => {
    const db = createScriptedExecutor();
    const audit = new YdbAuditStore({
      executor: db.executor,
      now: () => NOW,
      generateId: () => 'audit-1',
    });

    await expect(
      audit.append({
        operation: 'job.created',
        jobId: 'job-1',
        kind: 'rotateEek',
        actor: 'job:job-1',
        // A caller cannot smuggle free-form data into `details`.
        plaintext: 'super-secret-value',
      } as never),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });

  it('rejects a code that only looks like a taxonomy code', async () => {
    const db = createScriptedExecutor();
    const audit = new YdbAuditStore({ executor: db.executor });
    // Matches the shape of a real code but is not an exact taxonomy member.
    await expect(
      audit.append({
        operation: 'job.failed',
        jobId: 'job-1',
        actor: 'job:job-1',
        errorCode: 'ENCRYPTION_NOT_A_REAL_CODE',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });

  it('stores a bounded fingerprint instead of the completion checkpoint', () => {
    const longCheckpoint = `["pk:v1",[["id","Utf8","${'x'.repeat(5000)}"]]]`;
    expect(
      buildAuditDetails({
        operation: 'job.completed',
        jobId: 'job-1',
        actor: 'job:job-1',
        checkpoint: longCheckpoint,
      }),
    ).toBe(
      `{"checkpointFingerprint":"${checkpointFingerprint(longCheckpoint)}"}`,
    );
  });

  it('builds details only from the allowlisted event fields', async () => {
    const db = createScriptedExecutor();
    const audit = new YdbAuditStore({
      executor: db.executor,
      now: () => NOW,
      generateId: () => 'audit-1',
    });
    db.expect(/^INSERT INTO `ydb_encryption_audit`/).returnsRows();
    db.expect(/^INSERT INTO `ydb_encryption_audit`/).returnsRows();
    db.expect(/^INSERT INTO `ydb_encryption_audit`/).returnsRows();

    await audit.append({
      operation: 'job.completed',
      jobId: 'job-1',
      actor: 'job:job-1',
      checkpoint: CHECKPOINT,
    });
    await audit.append({
      operation: 'job.failed',
      jobId: 'job-1',
      actor: 'job:job-1',
      errorCode: 'ENCRYPTION_JOB_LEASE_LOST',
    });
    await audit.append({
      operation: 'job.leases-reset',
      actor: 'sdk:resetJobLeasesAfterRestore',
      resetJobs: 2,
    });

    db.assertComplete();
    expect(db.calls.map((call) => value(call.params.details))).toEqual([
      `{"checkpointFingerprint":"${checkpointFingerprint(CHECKPOINT)}"}`,
      '{"errorCode":"ENCRYPTION_JOB_LEASE_LOST"}',
      '{"resetJobs":2}',
    ]);
  });
});

describe('verification state persistence (contract I.7)', () => {
  const PROGRESS = {
    checkpointFingerprint: verificationCheckpointFingerprint(CHECKPOINT),
    cursor: 'page-2',
    complete: false,
    clean: true,
    checkedRows: 40,
    okRows: 40,
    issues: [],
    coverageLimitations: ['raw SQL rows are outside this proof'],
  };

  it('round-trips progress and rejects a non-clean/clean disagreement', () => {
    const state = encodeVerificationProgress(PROGRESS);
    expect(parseVerificationProgress(state)).toEqual(PROGRESS);
    expect(() => parseVerificationProgress(state.replace('{', '{ '))).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );

    // `clean` must agree with the persisted findings.
    const inconsistent = JSON.stringify({
      format: 'ydb-orm.verification/v1',
      complete: true,
      clean: true,
      checkedRows: 1,
      okRows: 0,
      issues: [{ tableName: 'orders', pk: CHECKPOINT, code: 'X' }],
      coverageLimitations: [],
    });
    expect(() => parseVerificationProgress(inconsistent)).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
  });

  it('binds progress to the data checkpoint through a bounded fingerprint', () => {
    // A composite key with a long Utf8 component exceeds the old 4096 cap.
    const longCheckpoint = `["pk:v1",[["id","Utf8","${'x'.repeat(8000)}"],["zone","Utf8","eu"]]]`;
    const state = encodeVerificationProgress({
      checkpointFingerprint: verificationCheckpointFingerprint(longCheckpoint),
      complete: true,
      clean: true,
      checkedRows: 1,
      okRows: 1,
      issues: [],
      coverageLimitations: [],
    });

    const parsed = parseVerificationProgress(state);
    expect(parsed.checkpointFingerprint).toBe(
      verificationCheckpointFingerprint(longCheckpoint),
    );
    expect(parsed.checkpointFingerprint).toHaveLength(64);
    // The full checkpoint is not stored: the binding stays bounded.
    expect(state).not.toContain('xxxx');
    expect(Buffer.byteLength(state)).toBeLessThan(1024);
    // Another data position cannot match the fingerprint.
    expect(parsed.checkpointFingerprint).not.toBe(
      verificationCheckpointFingerprint(CHECKPOINT),
    );
  });

  it('keeps a long verifier cursor and a long issue PK intact', () => {
    const longCursor = `{"nextTable":"orders","pk":${JSON.stringify(
      `["pk:v1",[["id","Utf8","${'c'.repeat(9000)}"]]]`,
    )}}`;
    const longPk = `["pk:v1",[["id","Utf8","${'p'.repeat(5000)}"]]]`;
    const state = encodeVerificationProgress({
      cursor: longCursor,
      complete: false,
      clean: false,
      checkedRows: 2,
      okRows: 1,
      issues: [{ tableName: 'orders', pk: longPk, code: 'ENVELOPE_MISSING' }],
      coverageLimitations: [],
    });

    const parsed = parseVerificationProgress(state);
    // Resume state is never truncated: the next page needs the exact cursor.
    expect(parsed.cursor).toBe(longCursor);
    expect(parsed.issues[0]?.pk).toBe(longPk);
  });

  it('reserves the cursor and keeps whole findings when long PKs fill the budget', () => {
    const longCursor = `{"nextTable":"orders","pk":${JSON.stringify(
      `["pk:v1",[["id","Utf8","${'c'.repeat(12000)}"]]]`,
    )}}`;
    const issues = Array.from({ length: 300 }, (_, index) => ({
      tableName: 'orders',
      pk: `["pk:v1",[["id","Utf8","${index}-${'p'.repeat(4000)}"]]]`,
      code: 'ENVELOPE_MISSING',
    }));

    const state = encodeVerificationProgress({
      cursor: longCursor,
      complete: false,
      clean: false,
      checkedRows: issues.length,
      okRows: 0,
      issues,
      coverageLimitations: [],
    });

    // The record fits the persisted bound instead of failing the save.
    expect(Buffer.byteLength(state)).toBeLessThanOrEqual(
      MAX_VERIFICATION_STATE_BYTES,
    );
    const parsed = parseVerificationProgress(state);
    // The resume pointer always survives compaction.
    expect(parsed.cursor).toBe(longCursor);
    // Retained findings are whole, ordered and accounted for.
    expect(parsed.issues.length).toBeGreaterThan(0);
    expect(parsed.issues.length).toBeLessThan(issues.length);
    expect(parsed.issues[0]).toEqual(issues[0]);
    expect(parsed.issues.at(-1)).toEqual(issues[parsed.issues.length - 1]);
    expect(parsed.omittedIssues).toBe(issues.length - parsed.issues.length);
    // Findings were dropped, so the scan stays dirty.
    expect(parsed.clean).toBe(false);
    // Canonical re-encoding is stable and keeps the omission count.
    expect(
      parseVerificationProgress(encodeVerificationProgress(parsed)),
    ).toEqual(parsed);
  });

  it('keeps the dirty flag and reports every omitted finding when none fit', () => {
    const issues = Array.from({ length: 2 }, (_, index) => ({
      tableName: 'orders',
      pk: `["pk:v1",[["id","Utf8","${index}-${'z'.repeat(
        MAX_VERIFICATION_STATE_BYTES,
      )}"]]]`,
      code: 'ENVELOPE_MISSING',
    }));

    const state = encodeVerificationProgress({
      complete: true,
      clean: false,
      checkedRows: 2,
      okRows: 0,
      issues,
      coverageLimitations: [],
    });

    const parsed = parseVerificationProgress(state);
    // Not a single finding fits, but the persisted state still proves dirtiness.
    expect(parsed.issues).toEqual([]);
    expect(parsed.clean).toBe(false);
    expect(parsed.omittedIssues).toBe(2);
    expect(parsed.complete).toBe(true);
  });

  it('rejects a malformed or unbounded checkpoint fingerprint', () => {
    const withFingerprint = (fingerprint: string): string =>
      JSON.stringify({
        format: 'ydb-orm.verification/v1',
        checkpointFingerprint: fingerprint,
        complete: true,
        clean: true,
        checkedRows: 0,
        okRows: 0,
        issues: [],
        coverageLimitations: [],
      });

    expect(() =>
      parseVerificationProgress(withFingerprint('deadbeef')),
    ).toThrow('ENCRYPTION_JOB_STATE_INVALID');
    expect(() =>
      parseVerificationProgress(withFingerprint('z'.repeat(64))),
    ).toThrow('ENCRYPTION_JOB_STATE_INVALID');
    // The full checkpoint is no longer an accepted persisted field.
    expect(() =>
      parseVerificationProgress(
        JSON.stringify({
          format: 'ydb-orm.verification/v1',
          checkpoint: CHECKPOINT,
          complete: true,
          clean: true,
          checkedRows: 0,
          okRows: 0,
          issues: [],
          coverageLimitations: [],
        }),
      ),
    ).toThrow('ENCRYPTION_JOB_STATE_INVALID');
  });

  it('persists canonical progress under the owner+fencing CAS', async () => {
    const { db, store } = createStore();
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });
    const state = encodeVerificationProgress(PROGRESS);

    await store.saveVerificationState({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      state,
    });

    db.assertComplete();
    const update = db.calls[0];
    expect(value(update.params.verification_state)).toBe(state);
    expect(value(update.params.fencing_token)).toBe(1n);
    expect(value(update.params.lease_owner)).toBe('worker-1');
  });

  it('clears progress with null', async () => {
    const { db, store } = createStore();
    db.expect(VERIFY_STATE_UPDATE)
      .inTransaction()
      .returnsRows({ job_id: 'job-1' });

    await store.saveVerificationState({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      state: null,
    });

    db.assertComplete();
    expect(item(db.calls[0].params.verification_state)).toBeNull();
  });

  it('rejects invalid progress before any SQL', async () => {
    const { db, store } = createStore();
    await expect(
      store.saveVerificationState({
        jobId: 'job-1',
        owner: 'worker-1',
        fencingToken: '1',
        state: '{"not":"verification state"}',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('YdbJobStore.list/status projection', () => {
  it('lists jobs by kind/state/keyspace/entity with a bounded limit', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).returnsRows(
      jobRow({ state: 'failed', error_code: 'ENCRYPTION_JOB_LEASE_LOST' }),
    );
    const rows = await store.list({
      kind: 'rotateTek',
      state: 'failed',
      keyspace: 'org',
      entity: 'orders',
      limit: 5000,
    });
    db.assertComplete();
    expect(rows).toHaveLength(1);
    const call = db.calls[0];
    expect(call.sql).toContain(
      'WHERE kind = $kind AND state = $state AND keyspace = $keyspace AND (entity_name = $entity OR table_name = $entity)',
    );
    expect(call.sql).toContain(
      'ORDER BY created_at DESC, job_id ASC LIMIT 1000',
    );
    expect(call.scope).toBe('base');
  });

  it('projects a public status without lossy fencing-token conversion', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).returnsRows(
      jobRow({ state: 'running', fencing_token: 2n }),
    );
    const status = await store.status('job-1');
    db.assertComplete();
    expect(status).toEqual({
      jobId: 'job-1',
      kind: 'rotateTek',
      state: 'running',
      strategy: 'reencrypt-data',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      fencingToken: 2,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
  });

  it('rejects a status projection that would truncate an Int64 token', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).returnsRows(
      jobRow({ fencing_token: 9007199254740993n }),
    );
    await expect(store.status('job-1')).rejects.toMatchObject({
      code: 'ENCRYPTION_JOB_STATE_INVALID',
    });
    db.assertComplete();
  });
});

describe('YdbJobStore registration transaction (contract I.5)', () => {
  it('runs the preparation hook inside the same transaction and merges metadata', async () => {
    const { db, store } = createStore();
    const seenScopes: string[] = [];
    db.expect(SELECT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_JOB).inTransaction().returnsRows();

    const result = await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      mode: 'full',
      targetRef: { keyspace: 'org', tenantPk: TENANT_PK },
      manifest: { strategy: 'reencrypt-data' },
      prepare: ({ trx, jobId }) => {
        seenScopes.push(
          (trx as unknown as { __scope?: string }).__scope ?? 'trx',
        );
        expect(jobId).toBe('job-1');
        return Promise.resolve({
          targetRef: { tekId: 'tek-1', tekVersion: '2' },
          manifest: { note: 'prepared' },
        });
      },
    });

    db.assertComplete();
    expect(seenScopes).toEqual(['trx']);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(result.created).toBe(true);
    const insert = db.calls.find((call) => INSERT_JOB.test(call.sql))!;
    expect(insert.scope).toContain('trx');
    expect(value(insert.params.target_ref)).toBe(
      `{"keyspace":"org","mode":"full","tekId":"tek-1","tekVersion":"2","tenantPk":${JSON.stringify(TENANT_PK)}}`,
    );
    expect(value(insert.params.manifest)).toBe(
      '{"note":"prepared","strategy":"reencrypt-data"}',
    );
    expect(result.row.targetRef).toBe(value(insert.params.target_ref));
  });

  it('does not run the preparation hook when dedupe returns an existing job', async () => {
    const { db, store } = createStore();
    const prepare = jest.fn(() => Promise.resolve({}));
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(jobRow({ state: 'running' }));

    const result = await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      mode: 'full',
      prepare,
    });

    db.assertComplete();
    expect(prepare).not.toHaveBeenCalled();
    expect(result.created).toBe(false);
  });

  it('falls back to the dedupe winner when a prepared registration loses the race', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_JOB)
      .inTransaction()
      .throws(commitError(new Error('race lost')));
    // Own candidate id is absent...
    db.expect(SELECT_JOB).outsideTransaction().returnsRows();
    // ...so the dedupe winner is used instead of throwing.
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ job_id: 'winner-job', state: 'running' }));

    const result = await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      mode: 'full',
      prepare: () => Promise.resolve({ targetRef: { tekId: 'tek-1' } }),
    });

    db.assertComplete();
    expect(result.created).toBe(false);
    expect(result.row.jobId).toBe('winner-job');
  });

  it('reconciles an uncertain registration commit by reading the job back', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB).inTransaction().returnsRows();
    db.expect(INSERT_JOB)
      .inTransaction()
      .throws(commitError(new Error('transport lost')));
    db.expect(SELECT_JOB)
      .outsideTransaction()
      .returnsRows(jobRow({ target_ref: '{"tekId":"tek-1"}' }));

    const result = await store.createJob({
      kind: 'rotateTek',
      keyspace: 'org',
      tenantPk: TENANT_PK,
      strategy: 'reencrypt-data',
      mode: 'full',
      prepare: () => Promise.resolve({ targetRef: { tekId: 'tek-1' } }),
    });

    db.assertComplete();
    expect(result.created).toBe(false);
    expect(result.row.targetRef).toBe('{"tekId":"tek-1"}');
  });
});

describe('YdbJobStore persisted counters', () => {
  it('accumulates rows and batches under the batch fence', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          rows_processed: 5n,
          batches_processed: 2n,
        }),
      );
    db.expect(BATCH_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    const outcome = await store.commitBatch({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      write: () =>
        Promise.resolve({
          done: false,
          checkpoint: CHECKPOINT,
          rowsProcessed: 7,
        }),
    });

    db.assertComplete();
    expect(outcome).toMatchObject({ done: false, rowsProcessed: 7 });
    const update = db.calls.find((call) => BATCH_UPDATE.test(call.sql))!;
    expect(value(update.params.rows_processed)).toBe(12n);
    expect(value(update.params.batches_processed)).toBe(3n);
  });

  it('does not count an empty terminal batch', async () => {
    const { db, store } = createStore();
    db.expect(SELECT_JOB)
      .inTransaction()
      .returnsRows(
        jobRow({
          state: 'running',
          fencing_token: 1n,
          lease_owner: 'worker-1',
          rows_processed: 4n,
          batches_processed: 2n,
        }),
      );
    db.expect(TERMINAL_UPDATE).inTransaction().returnsRows({ job_id: 'job-1' });

    await store.commitBatch({
      jobId: 'job-1',
      owner: 'worker-1',
      fencingToken: '1',
      checkpointColumns: CHECKPOINT_COLUMNS,
      write: () => Promise.resolve({ done: true }),
    });

    db.assertComplete();
    const update = db.calls.find((call) => TERMINAL_UPDATE.test(call.sql))!;
    expect(value(update.params.rows_processed)).toBe(4n);
    expect(value(update.params.batches_processed)).toBe(2n);
  });
});
