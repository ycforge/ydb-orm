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
  VERIFICATION_REQUIRED_JOB_KINDS,
  YdbJobStore,
  sanitizeJobError,
  type JobCheckpointColumns,
  type YdbEncryptionJobRow,
  type YdbJobBatchOutcome,
} from './job-store.js';
import { assertKeysetColumns, resolveKeysetPageSize } from './keyset.js';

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
const MAX_VERIFICATION_PAGES = 10;
const MAX_VERIFICATION_ISSUES = 1000;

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

/** One bounded verification page request (contract I.7). */
export interface YdbJobVerificationInput {
  job: YdbEncryptionJobRow;
  /** Data checkpoint after the last batch. */
  checkpoint?: string;
  /** Resume pointer returned by the previous verification page. */
  verificationCheckpoint?: string;
  signal?: AbortSignal;
}

/**
 * Result of one verification page. Counters cover that page only; the runner
 * accumulates pages, so a verifier may stop at a bounded page budget and
 * continue from `checkpoint`.
 */
export interface YdbJobVerificationResult extends YdbEncryptionVerification {
  /** True only when every registered table was scanned to the end. */
  complete: boolean;
  /** Resume pointer while `complete` is false. */
  checkpoint?: string;
}

export interface YdbJobRunHandler {
  /** Processes at most `batchSize` rows; `done: true` ends the job. */
  runBatch(input: YdbJobBatchRunInput): Promise<YdbJobBatchOutcome>;
  /**
   * Completion verification (contract I.7). Mandatory for every kind in
   * VERIFICATION_REQUIRED_JOB_KINDS; returning `complete: false` keeps the job
   * resumable instead of completing it.
   */
  verify?(input: YdbJobVerificationInput): Promise<YdbJobVerificationResult>;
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
  /** Verification pages per run (default 10); remaining pages stay resumable. */
  maxVerificationPages?: number;
  signal?: AbortSignal;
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
    assertKeysetColumns(options.checkpointColumns);
    const maxVerificationPages =
      options.maxVerificationPages ?? MAX_VERIFICATION_PAGES;
    if (!Number.isInteger(maxVerificationPages) || maxVerificationPages < 1) {
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `maxVerificationPages must be a positive integer (got ${JSON.stringify(options.maxVerificationPages)})`,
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
    if (
      VERIFICATION_REQUIRED_JOB_KINDS.includes(job.kind) &&
      options.handler.verify === undefined
    ) {
      // I.7 verification is not optional for row-rewriting jobs.
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job kind "${job.kind}" requires a verification handler; refusing to run without one`,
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

    // Start from the CLAIMED row: another worker may have advanced the
    // checkpoint between the pre-claim read and the claim itself.
    let checkpoint = lease.row.checkpoint;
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

      if (options.handler.verify !== undefined) {
        const verified = await this.runVerification({
          job,
          handler: options.handler,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          signal: combined,
          maxPages: maxVerificationPages,
          batchesProcessed,
          rowsProcessed,
        });
        verification = verified.report;
        if (!verified.complete) {
          // Verification pages remain: never complete on a partial scan.
          return this.summarize(job, {
            batchesProcessed,
            rowsProcessed,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
            state: 'running',
            verification,
          });
        }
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

      await this.completeWithReconciliation({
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
      // Reconcile the persisted terminal state before recording anything: a
      // completion whose response was lost must not be replayed as a failure.
      const persisted = await this.store.get(options.jobId);
      if (persisted?.state === 'completed') {
        return this.summarize(persisted, {
          batchesProcessed,
          rowsProcessed,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          state: 'completed',
          ...(verification !== undefined ? { verification } : {}),
        });
      }
      if (!isLeaseOrStateError(target)) {
        if (persisted?.state === 'failed') {
          // The failure transition already committed (e.g. lost response).
          return this.summarize(job, {
            batchesProcessed,
            rowsProcessed,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
            state: 'failed',
            error:
              persisted.errorCode !== undefined
                ? {
                    code: persisted.errorCode,
                    message: persisted.errorMessage ?? persisted.errorCode,
                  }
                : sanitizeJobError(target),
            ...(verification !== undefined ? { verification } : {}),
          });
        }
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
      const startCheckpoint = input.checkpoint;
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
        if (
          persisted.checkpoint !== undefined &&
          persisted.checkpoint !== startCheckpoint
        ) {
          // The batch committed but the response was lost: confirmed
          // checkpoint advancement is progress, not a failed attempt.
          return {
            done: false,
            checkpoint: persisted.checkpoint,
            rowsProcessed: 0,
          };
        }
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

  /**
   * Runs verification pages until the handler reports a complete scan or the
   * per-run page budget is exhausted. Page results are disjoint, so counters
   * are summed and issues appended; coverage limitations are deduplicated.
   */
  private async runVerification(input: {
    job: YdbEncryptionJobRow;
    handler: YdbJobRunHandler;
    checkpoint?: string;
    signal: AbortSignal;
    maxPages: number;
    batchesProcessed: number;
    rowsProcessed: number;
  }): Promise<{ report: YdbEncryptionVerification; complete: boolean }> {
    if (input.handler.verify === undefined) {
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job "${input.job.jobId}" requires a verification handler`,
      );
    }
    const verify = input.handler.verify.bind(input.handler);
    let checkedRows = 0;
    let okRows = 0;
    const issues: YdbEncryptionVerification['issues'] = [];
    const coverageLimitations: string[] = [];
    let verificationCheckpoint: string | undefined;
    let truncated = false;

    const report = (): YdbEncryptionVerification => ({
      checkedRows,
      okRows,
      issues,
      coverageLimitations,
    });

    for (let page = 0; page < input.maxPages; page += 1) {
      if (input.signal.aborted) {
        return { report: report(), complete: false };
      }
      const result = await verify({
        job: input.job,
        ...(input.checkpoint !== undefined
          ? { checkpoint: input.checkpoint }
          : {}),
        ...(verificationCheckpoint !== undefined
          ? { verificationCheckpoint }
          : {}),
        signal: input.signal,
      });
      if (
        typeof result?.complete !== 'boolean' ||
        !Number.isInteger(result.checkedRows) ||
        result.checkedRows < 0 ||
        !Number.isInteger(result.okRows) ||
        result.okRows < 0 ||
        !Array.isArray(result.issues) ||
        !Array.isArray(result.coverageLimitations)
      ) {
        return fail(
          'ENCRYPTION_JOB_STATE_INVALID',
          'verification handler returned an invalid page result',
        );
      }
      checkedRows += result.checkedRows;
      okRows += result.okRows;
      const room = MAX_VERIFICATION_ISSUES - issues.length;
      if (result.issues.length > Math.max(room, 0)) truncated = true;
      if (room > 0) issues.push(...result.issues.slice(0, room));
      for (const limitation of result.coverageLimitations) {
        if (!coverageLimitations.includes(limitation)) {
          coverageLimitations.push(limitation);
        }
      }
      if (result.complete) {
        if (truncated) {
          coverageLimitations.push(
            `Verification stopped recording issues after ${MAX_VERIFICATION_ISSUES}.`,
          );
        }
        return { report: report(), complete: true };
      }
      if (result.checkpoint === undefined) {
        return fail(
          'ENCRYPTION_JOB_STATE_INVALID',
          'verification page is incomplete but returned no resume checkpoint',
        );
      }
      verificationCheckpoint = result.checkpoint;
    }
    // Bounded page budget reached: pages remain, so the job stays resumable.
    if (truncated) {
      coverageLimitations.push(
        `Verification stopped recording issues after ${MAX_VERIFICATION_ISSUES}.`,
      );
    }
    return { report: report(), complete: false };
  }

  /**
   * `complete()` with unknown-outcome reconciliation: a completion that
   * committed while the response was lost must not be reported as a failure.
   */
  private async completeWithReconciliation(input: {
    jobId: string;
    owner: string;
    fencingToken: string;
    checkpoint?: string;
    checkpointColumns: JobCheckpointColumns;
  }): Promise<void> {
    try {
      await this.store.complete(input);
    } catch (error) {
      const persisted = await this.store.get(input.jobId);
      if (persisted?.state === 'completed') return;
      throw error;
    }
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
