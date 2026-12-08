import { v4 as uuidv4 } from 'uuid';
import type { YdbExecutor } from '../../core/interfaces.js';
import {
  DEFAULT_ENCRYPTION_JOB_BATCH_SIZE,
  DEFAULT_ENCRYPTION_JOB_HEARTBEAT_MS,
  DEFAULT_ENCRYPTION_JOB_LEASE_MS,
} from '../config/ydb-encryption-options.js';
import { YdbEncryptionError, isYdbEncryptionError } from '../errors.js';
import type {
  YdbEncryptionJobRunResult,
  YdbEncryptionJobState,
  YdbEncryptionVerification,
} from './job-types.js';
import {
  RUNNABLE_JOB_KINDS,
  YdbJobStore,
  sanitizeJobError,
  type JobCheckpointColumns,
  type YdbEncryptionJobRow,
  type YdbJobBatchOutcome,
} from './job-store.js';
import { resolveKeysetPageSize } from './keyset.js';

/**
 * Job runner (spec §16.1–16.4, contract I.2–I.4).
 *
 * `run()` owns exactly one worker lifetime: claim, heartbeat, resumable
 * batches, bounded retries, completion. Nothing schedules work: there is no
 * timer before `run()` and the heartbeat interval is cleared in `finally`, so
 * importing/constructing a runner can never start background traffic (AD-7).
 *
 * Failure model:
 * - lease/state violations reject (`ENCRYPTION_JOB_LEASE_LOST` /
 *   `ENCRYPTION_JOB_STATE_INVALID`) — this worker is not allowed to record
 *   anything anymore;
 * - a batch error after the retry cap, or a non-clean completion verification,
 *   fails the job through the fenced `fail()` transition and returns a
 *   `failed` result;
 * - a caller abort stops at the current batch boundary and returns a `running`
 *   result: the persisted checkpoint is resumable by a later `run()`.
 */

const MAX_BATCH_ATTEMPTS = 3;

/** Batch work of one strategy implementation (deferred workstreams). */
export interface YdbJobBatchRunInput {
  /** The batch transaction; all data writes must use it. */
  trx: YdbExecutor;
  job: YdbEncryptionJobRow;
  /** Resume position: the last fully committed row's canonical PK tuple. */
  checkpoint?: string;
  batchSize: number;
  signal?: AbortSignal;
}

export interface YdbJobRunHandler {
  /** Processes at most `batchSize` rows; `done: true` ends the job. */
  runBatch(input: YdbJobBatchRunInput): Promise<YdbJobBatchOutcome>;
  /**
   * Completion verification (contract I.7). When present and any issue is
   * found, the job is failed instead of completed (spec §16.4 step 5).
   */
  verify?(input: {
    job: YdbEncryptionJobRow;
    checkpoint?: string;
    signal?: AbortSignal;
  }): Promise<YdbEncryptionVerification>;
}

/** Injectable timer API: tests drive heartbeats without real waiting. */
export interface YdbJobRunnerTimers {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const systemTimers: YdbJobRunnerTimers = {
  setInterval(callback, ms) {
    const handle = setInterval(callback, ms);
    // Never keep a CLI process alive just because a lease is renewing.
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

export interface YdbJobRunnerDeps {
  store: YdbJobStore;
  timers?: YdbJobRunnerTimers;
  /** Worker id factory; uuid v4 per `run()` by default. */
  generateWorkerId?: () => string;
  /** Consecutive attempts per batch before the job is failed (default 3). */
  maxBatchAttempts?: number;
}

export interface YdbJobRunOptions {
  jobId: string;
  handler: YdbJobRunHandler;
  /** Physical PK schema of the job target (checkpoint validation). */
  checkpointColumns: JobCheckpointColumns;
  /** Default 100, capped at 1000 per page. */
  batchSize?: number;
  /** Default 120_000 ms. */
  leaseMs?: number;
  /** Default 30_000 ms; must be strictly below `leaseMs`. */
  heartbeatMs?: number;
  signal?: AbortSignal;
  /** Completion verification switch (default: whenever `handler.verify` exists). */
  verify?: boolean;
}

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function isLeaseOrStateError(error: unknown): boolean {
  return (
    isYdbEncryptionError(error) &&
    (error.code === 'ENCRYPTION_JOB_LEASE_LOST' ||
      error.code === 'ENCRYPTION_JOB_STATE_INVALID')
  );
}

function resolvePositiveMs(
  value: number | undefined,
  fallback: number,
  what: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    fail(
      'ENCRYPTION_JOB_STATE_INVALID',
      `${what} must be a positive integer (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

export class YdbJobRunner {
  private readonly store: YdbJobStore;
  private readonly timers: YdbJobRunnerTimers;
  private readonly generateWorkerId: () => string;
  private readonly maxBatchAttempts: number;

  constructor(deps: YdbJobRunnerDeps) {
    this.store = deps.store;
    this.timers = deps.timers ?? systemTimers;
    this.generateWorkerId = deps.generateWorkerId ?? (() => uuidv4());
    const attempts = deps.maxBatchAttempts ?? MAX_BATCH_ATTEMPTS;
    if (!Number.isInteger(attempts) || attempts < 1) {
      fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `maxBatchAttempts must be a positive integer (got ${JSON.stringify(deps.maxBatchAttempts)})`,
      );
    }
    this.maxBatchAttempts = attempts;
    // Constructor intentionally starts nothing: no timers, no queries.
  }

  /** Runs one job to a safe boundary; see the class-level failure model. */
  async run(options: YdbJobRunOptions): Promise<YdbEncryptionJobRunResult> {
    // Option validation is pure and happens before any query.
    const batchSize = resolveKeysetPageSize(
      options.batchSize ?? DEFAULT_ENCRYPTION_JOB_BATCH_SIZE,
    );
    const leaseMs = resolvePositiveMs(
      options.leaseMs,
      DEFAULT_ENCRYPTION_JOB_LEASE_MS,
      'lease duration',
    );
    const heartbeatMs = resolvePositiveMs(
      options.heartbeatMs,
      DEFAULT_ENCRYPTION_JOB_HEARTBEAT_MS,
      'heartbeat interval',
    );
    if (heartbeatMs >= leaseMs) {
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `heartbeat interval (${heartbeatMs} ms) must be below the lease duration (${leaseMs} ms)`,
      );
    }

    const job = await this.store.get(options.jobId);
    if (!job) {
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job "${options.jobId}" was not found`,
      );
    }
    if (!RUNNABLE_JOB_KINDS.includes(job.kind)) {
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job kind "${job.kind}" cannot be run in 2.0.0`,
      );
    }
    if (job.state === 'completed') {
      // Nothing to do; a completed job is never restarted.
      return this.summarize(job, {
        batchesProcessed: 0,
        rowsProcessed: 0,
      });
    }

    const workerId = this.generateWorkerId();
    const lease = await this.store.claim({
      jobId: options.jobId,
      owner: workerId,
      leaseMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });

    const leaseController = new AbortController();
    const combined =
      options.signal !== undefined
        ? AbortSignal.any([options.signal, leaseController.signal])
        : leaseController.signal;

    let heartbeatInFlight = false;
    let finished = false;
    let leaseFailure: Error | undefined;

    const heartbeatHandle = this.timers.setInterval(() => {
      if (finished || heartbeatInFlight) return;
      heartbeatInFlight = true;
      void this.store
        .heartbeat({
          jobId: options.jobId,
          owner: workerId,
          fencingToken: lease.fencingToken,
          leaseMs,
        })
        .catch((error: unknown) => {
          leaseFailure =
            error instanceof Error ? error : new Error(String(error));
          leaseController.abort(leaseFailure);
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, heartbeatMs);

    let checkpoint = job.checkpoint;
    let batchesProcessed = 0;
    let rowsProcessed = 0;
    let verification: YdbEncryptionVerification | undefined;

    try {
      let done = false;
      while (!done) {
        if (combined.aborted) break;
        const outcome = await this.runBatchWithRetries({
          jobId: options.jobId,
          workerId,
          fencingToken: lease.fencingToken,
          leaseMs,
          checkpointColumns: options.checkpointColumns,
          handler: options.handler,
          batchSize,
          signal: combined,
          checkpoint,
          onCheckpointAdopted: (adopted) => {
            checkpoint = adopted;
          },
        });
        if (outcome.done) {
          const terminalRows = outcome.rowsProcessed ?? 0;
          if (outcome.checkpoint !== undefined) checkpoint = outcome.checkpoint;
          if (terminalRows > 0) {
            batchesProcessed += 1;
            rowsProcessed += terminalRows;
          }
          done = true;
          break;
        }
        batchesProcessed += 1;
        rowsProcessed += outcome.rowsProcessed;
        checkpoint = outcome.checkpoint;
      }

      if (leaseFailure !== undefined) throw leaseFailure;
      if (combined.aborted) {
        // Caller abort at a safe boundary: the checkpoint is committed, a
        // later run() resumes exactly after it.
        return this.summarize(job, {
          batchesProcessed,
          rowsProcessed,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          state: 'running',
        });
      }

      if (options.handler.verify !== undefined && options.verify !== false) {
        verification = await options.handler.verify({
          job,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          signal: combined,
        });
        if (verification.issues.length > 0) {
          const error = new YdbEncryptionError(
            'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
            `verification found ${verification.issues.length} issue(s); ` +
              `job stays resumable and is not marked completed`,
            { issues: verification.issues.length },
          );
          const sanitized = sanitizeJobError(error);
          await this.store.fail({
            jobId: options.jobId,
            owner: workerId,
            fencingToken: lease.fencingToken,
            error,
          });
          return this.summarize(job, {
            batchesProcessed,
            rowsProcessed,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
            state: 'failed',
            error: sanitized,
            verification,
          });
        }
      }

      await this.store.complete({
        jobId: options.jobId,
        owner: workerId,
        fencingToken: lease.fencingToken,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        checkpointColumns: options.checkpointColumns,
      });
      return this.summarize(job, {
        batchesProcessed,
        rowsProcessed,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        state: 'completed',
        ...(verification !== undefined ? { verification } : {}),
      });
    } catch (error) {
      const target = leaseFailure ?? error;
      if (combined.aborted && leaseFailure === undefined) {
        // The caller aborted while this batch was in flight; the transaction
        // rolled back, so nothing needs recording.
        return this.summarize(job, {
          batchesProcessed,
          rowsProcessed,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          state: 'running',
        });
      }
      if (!isLeaseOrStateError(target)) {
        // Record the sanitized failure under the fenced transition; if the
        // lease was lost meanwhile, the transition itself rejects.
        const sanitized = sanitizeJobError(target);
        await this.store.fail({
          jobId: options.jobId,
          owner: workerId,
          fencingToken: lease.fencingToken,
          error: target,
        });
        return this.summarize(job, {
          batchesProcessed,
          rowsProcessed,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          state: 'failed',
          error: sanitized,
          ...(verification !== undefined ? { verification } : {}),
        });
      }
      throw target instanceof Error ? target : new Error(String(target));
    } finally {
      finished = true;
      if (heartbeatHandle !== undefined) {
        this.timers.clearInterval(heartbeatHandle);
      }
    }
  }

  /**
   * One batch with bounded retries and unknown-commit reconciliation: on any
   * error the job row is re-read by `job_id` and its persisted checkpoint is
   * adopted. A committed-but-unconfirmed batch therefore advances the
   * checkpoint (no rework), an uncommitted one repeats idempotently.
   */
  private async runBatchWithRetries(input: {
    jobId: string;
    workerId: string;
    fencingToken: string;
    leaseMs: number;
    checkpointColumns: JobCheckpointColumns;
    handler: YdbJobRunHandler;
    batchSize: number;
    signal: AbortSignal;
    checkpoint?: string;
    onCheckpointAdopted: (checkpoint: string | undefined) => void;
  }): Promise<YdbJobBatchOutcome> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxBatchAttempts; attempt += 1) {
      try {
        return await this.store.commitBatch({
          jobId: input.jobId,
          owner: input.workerId,
          fencingToken: input.fencingToken,
          leaseMs: input.leaseMs,
          checkpointColumns: input.checkpointColumns,
          write: ({ trx, job }) =>
            input.handler.runBatch({
              trx,
              job,
              ...(input.checkpoint !== undefined
                ? { checkpoint: input.checkpoint }
                : {}),
              batchSize: input.batchSize,
              signal: input.signal,
            }),
        });
      } catch (error) {
        lastError = error;
        if (input.signal.aborted) throw error;
        if (isLeaseOrStateError(error)) {
          const reconciled = await this.store.get(input.jobId);
          if (reconciled?.state === 'completed') return { done: true };
          throw error;
        }
        const persisted = await this.store.get(input.jobId);
        if (!persisted) throw error;
        if (persisted.state === 'completed') return { done: true };
        if (persisted.fencingToken !== input.fencingToken) {
          return fail(
            'ENCRYPTION_JOB_LEASE_LOST',
            `job "${input.jobId}" lease is owned by another worker`,
          );
        }
        input.onCheckpointAdopted(persisted.checkpoint);
        input.checkpoint = persisted.checkpoint;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(
          lastError === undefined
            ? 'encryption job batch failed'
            : `encryption job batch failed: ${typeof lastError}`,
        );
  }

  private summarize(
    job: YdbEncryptionJobRow,
    input: {
      batchesProcessed: number;
      rowsProcessed: number;
      checkpoint?: string;
      state?: YdbEncryptionJobState;
      error?: { code: string; message: string };
      verification?: YdbEncryptionVerification;
    },
  ): YdbEncryptionJobRunResult {
    return {
      jobId: job.jobId,
      kind: job.kind,
      state: input.state ?? 'completed',
      batchesProcessed: input.batchesProcessed,
      rowsProcessed: input.rowsProcessed,
      ...(input.checkpoint !== undefined
        ? { checkpoint: input.checkpoint }
        : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.verification !== undefined
        ? { verification: input.verification }
        : {}),
    };
  }
}
