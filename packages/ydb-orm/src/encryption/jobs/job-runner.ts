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
import {
  encodeVerificationProgress,
  parseVerificationProgress,
  verificationCheckpointFingerprint,
  type YdbVerificationProgress,
} from './verification-state.js';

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
  /**
   * Final guarded check inside the fenced completion transaction, before the
   * terminal UPDATE. A job target that changed between the verification scan
   * and completion must fail the completion (I.2/I.7).
   */
  assertCompletion?(input: {
    trx: YdbExecutor;
    job: YdbEncryptionJobRow;
  }): void | Promise<void>;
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

/**
 * Coverage note for findings that did not fit the persisted verification
 * state. It is derived on every report so an omission is always visible, even
 * when the compacted record retained no finding at all.
 */
function omittedFindingsNote(count: number): string {
  return `Verification omitted ${count} finding(s) to stay within the persisted state bound.`;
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

    // Progress of an earlier, interrupted verification scan (bound to the data
    // checkpoint collected below; loaded from the claimed row).
    let verificationProgress: YdbVerificationProgress | undefined;
    const workerId = this.generateWorkerId();
    const lease = await this.store.claim({
      jobId: options.jobId,
      owner: workerId,
      leaseMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });

    if (lease.row.verificationState !== undefined) {
      // A corrupt resume state is fail-closed, before any timer exists.
      verificationProgress = parseVerificationProgress(
        lease.row.verificationState,
      );
    }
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
          job: lease.row,
          handler: options.handler,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          signal: combined,
          maxPages: maxVerificationPages,
          progress: verificationProgress,
          persist: (progress) =>
            this.store.saveVerificationState({
              jobId: options.jobId,
              owner: workerId,
              fencingToken: lease.fencingToken,
              state: encodeVerificationProgress(progress),
            }),
        });
        verification = verified.report;
        if (!verified.complete) {
          // Verification pages remain: never complete on a partial scan; the
          // persisted progress lets the next run() continue the scan.
          return this.summarize(job, {
            batchesProcessed,
            rowsProcessed,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
            state: 'running',
            verification,
          });
        }
        if (verified.dirty) {
          // Omitted findings count as dirty even when none fit the persisted
          // budget, so a scan is never completed with unreported findings.
          const issueCount =
            verification.issues.length + verified.omittedIssues;
          const error = new YdbEncryptionError(
            'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
            `verification found ${issueCount} issue(s); ` +
              `job stays resumable and is not marked completed`,
            { issues: issueCount },
          );
          const outcome = await this.recordFailure({
            jobId: options.jobId,
            owner: workerId,
            fencingToken: lease.fencingToken,
            error,
          });
          if (outcome.state === 'completed') {
            return this.summarize(job, {
              batchesProcessed,
              rowsProcessed,
              ...(checkpoint !== undefined ? { checkpoint } : {}),
              state: 'completed',
              ...(verification !== undefined ? { verification } : {}),
            });
          }
          return this.summarize(job, {
            batchesProcessed,
            rowsProcessed,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
            state: 'failed',
            error: outcome.error,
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
        ...(options.handler.assertCompletion !== undefined
          ? {
              assert: async (context) => {
                await options.handler.assertCompletion!(context);
              },
            }
          : {}),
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
      // A lease/state violation is terminal for this worker. It is propagated
      // directly: a read-back must never mask it (nor replace it with a
      // transport error) — a job completed by another worker is still a lost
      // lease for this one.
      if (isLeaseOrStateError(target)) {
        throw target instanceof Error ? target : new Error(String(target));
      }
      const outcome = await this.recordFailure({
        jobId: options.jobId,
        owner: workerId,
        fencingToken: lease.fencingToken,
        error: target,
      });
      if (outcome.state === 'completed') {
        return this.summarize(job, {
          batchesProcessed,
          rowsProcessed,
          ...(checkpoint !== undefined ? { checkpoint } : {}),
          state: 'completed',
          ...(verification !== undefined ? { verification } : {}),
        });
      }
      return this.summarize(job, {
        batchesProcessed,
        rowsProcessed,
        ...(checkpoint !== undefined ? { checkpoint } : {}),
        state: 'failed',
        error: outcome.error,
        ...(verification !== undefined ? { verification } : {}),
      });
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
          // Terminal for this worker: propagate directly, never reconciled
          // against another worker's state.
          throw error;
        }
        const persisted = await this.store.get(input.jobId);
        if (!persisted) throw error;
        // A terminal row is only ours when the fencing token still matches:
        // a completion written by a later claim is that worker's outcome.
        if (persisted.fencingToken !== input.fencingToken) {
          return fail(
            'ENCRYPTION_JOB_LEASE_LOST',
            `job "${input.jobId}" lease is owned by another worker`,
          );
        }
        if (persisted.state === 'completed') return { done: true };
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
   * per-run page budget is exhausted. Progress (cursor, counters, findings) is
   * persisted under the job fence after every page — including the clean final
   * one — so a later `run()` continues the scan instead of restarting at page
   * one and completion can prove the scan from the persisted record.
   */
  private async runVerification(input: {
    job: YdbEncryptionJobRow;
    handler: YdbJobRunHandler;
    checkpoint?: string;
    signal: AbortSignal;
    maxPages: number;
    progress?: YdbVerificationProgress;
    persist: (progress: YdbVerificationProgress) => Promise<void>;
  }): Promise<{
    report: YdbEncryptionVerification;
    complete: boolean;
    /** True when findings were found or omitted: the scan is never clean. */
    dirty: boolean;
    /** Findings omitted from the persisted record (kept dirty). */
    omittedIssues: number;
  }> {
    if (input.handler.verify === undefined) {
      return fail(
        'ENCRYPTION_JOB_STATE_INVALID',
        `job "${input.job.jobId}" requires a verification handler`,
      );
    }
    const verify = input.handler.verify.bind(input.handler);
    // Progress is bound to the exact data position it was collected at; only
    // its bounded fingerprint is persisted (a large composite PK is not
    // duplicated into the state row).
    const binding =
      input.checkpoint !== undefined
        ? verificationCheckpointFingerprint(input.checkpoint)
        : undefined;
    const fresh = (): YdbVerificationProgress => ({
      ...(binding !== undefined ? { checkpointFingerprint: binding } : {}),
      complete: false,
      clean: true,
      checkedRows: 0,
      okRows: 0,
      issues: [],
      coverageLimitations: [],
    });
    // Verification progress is only valid for the data position it was
    // collected at; anything else is stale and restarts from scratch.
    let progress: YdbVerificationProgress =
      input.progress !== undefined &&
      input.progress.checkpointFingerprint === binding
        ? input.progress
        : fresh();

    const report = (): YdbEncryptionVerification => {
      const coverageLimitations = [...progress.coverageLimitations];
      const omitted = progress.omittedIssues ?? 0;
      if (omitted > 0) {
        // A compacted scan can return no retained finding at all: the note is
        // the only difference between it and a genuinely clean report.
        const note = omittedFindingsNote(omitted);
        if (!coverageLimitations.includes(note)) coverageLimitations.push(note);
      }
      return {
        checkedRows: progress.checkedRows,
        okRows: progress.okRows,
        issues: progress.issues,
        coverageLimitations,
      };
    };
    const outcome = (): {
      report: YdbEncryptionVerification;
      complete: boolean;
      dirty: boolean;
      omittedIssues: number;
    } => ({
      report: report(),
      complete: progress.complete,
      dirty: !progress.clean || (progress.omittedIssues ?? 0) > 0,
      omittedIssues: progress.omittedIssues ?? 0,
    });

    if (progress.complete) {
      // A previous run finished the scan (clean or dirty) but did not record
      // the terminal transition.
      return outcome();
    }

    for (let page = 0; page < input.maxPages; page += 1) {
      if (input.signal.aborted) {
        return outcome();
      }
      const result = await verify({
        job: input.job,
        ...(input.checkpoint !== undefined
          ? { checkpoint: input.checkpoint }
          : {}),
        ...(progress.cursor !== undefined
          ? { verificationCheckpoint: progress.cursor }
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

      const mergedIssues = [...progress.issues, ...result.issues];
      let droppedIssues = 0;
      if (mergedIssues.length > MAX_VERIFICATION_ISSUES) {
        droppedIssues = mergedIssues.length - MAX_VERIFICATION_ISSUES;
        mergedIssues.length = MAX_VERIFICATION_ISSUES;
      }
      const coverageLimitations = [...progress.coverageLimitations];
      for (const limitation of result.coverageLimitations) {
        if (!coverageLimitations.includes(limitation)) {
          coverageLimitations.push(limitation);
        }
      }
      if (droppedIssues > 0) {
        const note = `Verification stopped recording issues after ${MAX_VERIFICATION_ISSUES}.`;
        if (!coverageLimitations.includes(note)) coverageLimitations.push(note);
      }
      if (!result.complete && result.checkpoint === undefined) {
        return fail(
          'ENCRYPTION_JOB_STATE_INVALID',
          'verification page is incomplete but returned no resume checkpoint',
        );
      }

      // Findings omitted by this or an earlier save stay counted: a scan with
      // omissions is never clean, even when no finding fits the state budget.
      const omittedIssues = (progress.omittedIssues ?? 0) + droppedIssues;

      progress = {
        ...(binding !== undefined ? { checkpointFingerprint: binding } : {}),
        ...(result.complete
          ? progress.cursor !== undefined
            ? { cursor: progress.cursor }
            : {}
          : { cursor: result.checkpoint }),
        complete: result.complete,
        clean: mergedIssues.length === 0 && omittedIssues === 0,
        checkedRows: progress.checkedRows + result.checkedRows,
        okRows: progress.okRows + result.okRows,
        issues: mergedIssues,
        ...(omittedIssues > 0 ? { omittedIssues } : {}),
        coverageLimitations,
      };

      // Persist every page — including the clean final one: completion proves
      // success by re-reading this record inside its fenced transaction, so a
      // page that is never persisted can never authorize completion.
      await input.persist(progress);
      if (progress.complete) {
        return outcome();
      }
    }
    // Bounded page budget reached: pages remain, so the job stays resumable
    // from the persisted progress.
    return outcome();
  }

  /**
   * Shared failure path of batch and verification failures: `fail()` under the
   * fence, with read-back reconciliation when its response is lost. A
   * definitive lease/state error is propagated directly (no read-back), and a
   * reconciled outcome is only accepted when its fencing token is still ours:
   * a transition recorded under a different token means this worker is stale.
   */
  private async recordFailure(input: {
    jobId: string;
    owner: string;
    fencingToken: string;
    error: unknown;
  }): Promise<
    | { state: 'failed'; error: { code: string; message: string } }
    | { state: 'completed' }
  > {
    const sanitized = sanitizeJobError(input.error, { jobId: input.jobId });
    try {
      await this.store.fail(input);
      return { state: 'failed', error: sanitized };
    } catch (error) {
      if (isLeaseOrStateError(error)) {
        // Definitive: this worker may not record anything anymore, and another
        // worker's row must not be adopted as our outcome.
        throw error;
      }
      let persisted: YdbEncryptionJobRow | null;
      try {
        persisted = await this.store.get(input.jobId);
      } catch {
        // A read-back failure must not mask the failure-write error.
        throw error;
      }
      if (persisted?.state === 'failed') {
        if (persisted.fencingToken !== input.fencingToken) {
          return fail(
            'ENCRYPTION_JOB_LEASE_LOST',
            `job "${input.jobId}" failed under another fencing token`,
          );
        }
        return {
          state: 'failed',
          error:
            persisted.errorCode !== undefined
              ? {
                  code: persisted.errorCode,
                  message: persisted.errorMessage ?? persisted.errorCode,
                }
              : sanitized,
        };
      }
      if (persisted?.state === 'completed') {
        if (persisted.fencingToken !== input.fencingToken) {
          return fail(
            'ENCRYPTION_JOB_LEASE_LOST',
            `job "${input.jobId}" completed under another fencing token`,
          );
        }
        return { state: 'completed' };
      }
      throw error;
    }
  }

  /**
   * `complete()` with unknown-outcome reconciliation: a completion that
   * committed while the response was lost must not be reported as a failure.
   * Definitive lease/state errors are propagated directly, and a reconciled
   * `completed` row is accepted only under this worker's fencing token.
   */
  private async completeWithReconciliation(input: {
    jobId: string;
    owner: string;
    fencingToken: string;
    checkpoint?: string;
    checkpointColumns: JobCheckpointColumns;
    assert?: (context: {
      trx: YdbExecutor;
      job: YdbEncryptionJobRow;
    }) => Promise<void>;
  }): Promise<void> {
    try {
      await this.store.complete(input);
    } catch (error) {
      if (isLeaseOrStateError(error)) {
        // Includes a missing/stale/dirty verification proof: never completed.
        throw error;
      }
      let persisted: YdbEncryptionJobRow | null;
      try {
        persisted = await this.store.get(input.jobId);
      } catch {
        // A read-back failure must not mask the completion-write error.
        throw error;
      }
      if (persisted?.state === 'completed') {
        if (persisted.fencingToken !== input.fencingToken) {
          return fail(
            'ENCRYPTION_JOB_LEASE_LOST',
            `job "${input.jobId}" completed under another fencing token`,
          );
        }
        return;
      }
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
