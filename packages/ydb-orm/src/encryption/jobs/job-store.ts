import { v4 as uuidv4 } from 'uuid';
import type {
  YdbExecutor,
  YdbTransactionOptions,
} from '../../core/interfaces.js';
import { mapToYdb } from '../../core/mapper.js';
import { quoteIdentifier } from '../../core/sql-utils.js';
import { resolveRetrieveLimit } from '../../core/query-limits.js';
import {
  DEFAULT_ENCRYPTION_JOB_LEASE_MS,
  DEFAULT_ENCRYPTION_JOB_TABLE,
} from '../config/ydb-encryption-options.js';
import { YdbEncryptionError, isYdbEncryptionError } from '../errors.js';
import { ENCRYPTION_KNOWN_ERROR_CODES } from '../error-codes.js';
import type { YdbEncryptionMode } from '../config/ydb-encryption-options.js';
import {
  canonicalJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
} from '../envelope/canonical-json.js';
import type { YdbAuditEvent, YdbAuditStore } from '../keys/audit-store.js';
import { parseKeysetCheckpoint, type YdbKeysetColumn } from './keyset.js';
import {
  assertVerificationState,
  parseVerificationProgress,
  verificationCheckpointFingerprint,
} from './verification-state.js';
import type {
  YdbEncryptionJobKind,
  YdbEncryptionJobState,
  YdbEncryptionJobStatus,
  YdbResetJobLeasesInput,
  YdbResetJobLeasesResult,
  YdbTekRotationStrategy,
} from './job-types.js';

/**
 * Durable state machine over the encryption job table (spec §9.4, §16,
 * contract E.2 / I.1–I.5).
 *
 * Responsibilities are deliberately narrow: registration + dedupe, lease +
 * fencing, checkpoint CAS, terminal transitions and restore-time lease reset.
 * Rotation strategies, the public manager and CLI live in later workstreams and
 * only call the methods below.
 *
 * Invariants:
 * - every mutating statement runs in a `serializableReadWrite` transaction;
 * - `fencing_token` is Int64 and increments **only** on claim, so one worker
 *   owns a lease and a stale worker can never commit (contract I.2);
 * - batch data writes, the checkpoint update and the fencing CAS share one
 *   transaction — a failed CAS aborts the whole batch;
 * - nothing schedules timers here: a job runs only while a caller awaits it.
 */

/** Exact decimal Int64 (fencing tokens are never `Number`). */
export type YdbInt64String = string;

const INT64_MAX = 9223372036854775807n;

const JOB_KINDS: readonly YdbEncryptionJobKind[] = [
  'createMissingTek',
  'rotateTek',
  'rewrapMek',
  'rotateEek',
  'moveTenant',
  'backfillLegacy',
];

const TEK_ROTATION_STRATEGIES: readonly YdbTekRotationStrategy[] = [
  'rewrap-eek',
  'reencrypt-data',
];

/** Job kinds a worker may execute in 2.0.0 (`backfillLegacy` is reserved). */
export const RUNNABLE_JOB_KINDS: readonly YdbEncryptionJobKind[] = [
  'createMissingTek',
  'rotateTek',
  'rewrapMek',
  'rotateEek',
  'moveTenant',
];

/**
 * Job kinds whose completion requires the I.7 verification scan: every kind
 * that rewrites entity rows. `createMissingTek` only creates key state.
 */
export const VERIFICATION_REQUIRED_JOB_KINDS: readonly YdbEncryptionJobKind[] =
  ['rotateTek', 'rewrapMek', 'rotateEek', 'moveTenant'];

/** Physical column order of the job table (contract E.2). */
const JOB_COLUMNS = [
  'job_id',
  'kind',
  'state',
  'entity_name',
  'table_name',
  'keyspace',
  'tenant_pk',
  'strategy',
  'target_ref',
  'checkpoint',
  'lease_owner',
  'lease_expires_at',
  'fencing_token',
  'dedupe_key',
  'error_code',
  'error_message',
  'created_at',
  'updated_at',
  'completed_at',
  'manifest',
  'verification_state',
  'rows_processed',
  'batches_processed',
] as const;

type JobColumn = (typeof JOB_COLUMNS)[number];

const JOB_COLUMN_TYPES: Record<JobColumn, 'Utf8' | 'Timestamp' | 'Int64'> = {
  job_id: 'Utf8',
  kind: 'Utf8',
  state: 'Utf8',
  entity_name: 'Utf8',
  table_name: 'Utf8',
  keyspace: 'Utf8',
  tenant_pk: 'Utf8',
  strategy: 'Utf8',
  target_ref: 'Utf8',
  checkpoint: 'Utf8',
  lease_owner: 'Utf8',
  lease_expires_at: 'Timestamp',
  fencing_token: 'Int64',
  dedupe_key: 'Utf8',
  error_code: 'Utf8',
  error_message: 'Utf8',
  created_at: 'Timestamp',
  updated_at: 'Timestamp',
  completed_at: 'Timestamp',
  manifest: 'Utf8',
  verification_state: 'Utf8',
  rows_processed: 'Int64',
  batches_processed: 'Int64',
};

/** Maximum stored length of a sanitized job error message (contract E.2). */
export const MAX_JOB_ERROR_MESSAGE_LENGTH = 500;

/**
 * Fail-safe bucket for errors that are not part of the structured taxonomy:
 * their message is never persisted (it may contain plaintext or key bytes).
 */
export const UNKNOWN_JOB_ERROR_CODE = 'ENCRYPTION_JOB_STATE_INVALID';
export const UNKNOWN_JOB_ERROR_MESSAGE =
  'job failed with an unrecognized error';

/**
 * Every code that may be persisted in `error_code` (contract E.2 / N.1).
 * Exact membership from the shared taxonomy — never a prefix match.
 */
export const JOB_ERROR_CODES: ReadonlySet<string> =
  ENCRYPTION_KNOWN_ERROR_CODES;

/** Decoded job row. All key/version values stay exact strings. */
export interface YdbEncryptionJobRow {
  jobId: string;
  kind: YdbEncryptionJobKind;
  state: YdbEncryptionJobState;
  entityName?: string;
  tableName?: string;
  keyspace?: string;
  tenantPk?: string;
  strategy?: string;
  targetRef?: string;
  checkpoint?: string;
  leaseOwner?: string;
  leaseExpiresAt?: Date;
  /** Exact decimal Int64. */
  fencingToken: YdbInt64String;
  dedupeKey?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
  manifest?: string;
  /** Persisted completion-verification progress (canonical JSON). */
  verificationState?: string;
  /** Committed batches so far (0 for a never-run job). */
  batchesProcessed: number;
  /** Committed rows processed so far (0 for a never-run job). */
  rowsProcessed: number;
}

/** Active lease handed to a worker by `claim()`. */
export interface YdbJobLease {
  jobId: string;
  owner: string;
  /** Exact decimal Int64; must be presented on every guarded write. */
  fencingToken: YdbInt64String;
  leaseExpiresAt: Date;
  row: YdbEncryptionJobRow;
}

export interface YdbJobCreateInput {
  kind: YdbEncryptionJobKind;
  keyspace?: string;
  tenantPk?: string;
  entityName?: string;
  tableName?: string;
  /** Required for `rotateTek`, forbidden for every other kind (contract I.1). */
  strategy?: YdbTekRotationStrategy;
  /**
   * Resolved effective mode of the target keyspace/entity. Required for
   * `rotateTek` (persisted into `target_ref` and revalidated on claim), ignored
   * otherwise.
   */
  mode?: YdbEncryptionMode;
  /** Canonical JSON target reference of the kind (contract E.2). */
  targetRef?: Record<string, unknown> | string;
  /** Escrow/export metadata; never key material (contract E.2). */
  manifest?: Record<string, unknown> | string;
  /**
   * Runs inside the job-registration transaction, after the dedupe lookup and
   * before the row insert (contract I.5): target key state written by this
   * hook commits atomically with the job, and a deduped create never runs it.
   */
  prepare?: (context: {
    trx: YdbExecutor;
    jobId: string;
    row: YdbEncryptionJobRow;
  }) => Promise<
    | {
        targetRef?: Record<string, unknown>;
        manifest?: Record<string, unknown>;
      }
    | undefined
  >;
  /**
   * Additional work identity appended to the dedupe key (kind/keyspace alone
   * are not enough when one kind carries different work, e.g. createMissingTek
   * discovery vs. an explicit tenant list vs. a streamed source).
   */
  dedupeIdentity?: string;
  /**
   * Default true: a repeated create for the same kind/scope/strategy returns
   * the existing `pending`/`running` job. `completed`/`failed` never dedupe.
   */
  dedupe?: boolean;
  signal?: AbortSignal;
}

export interface YdbJobCreateResult {
  row: YdbEncryptionJobRow;
  /** false when an existing pending/running job was returned by dedupe. */
  created: boolean;
}

/** Read-only job listing filter (contract A.15 status query subset). */
export interface YdbJobListFilter {
  kind?: YdbEncryptionJobKind;
  state?: YdbEncryptionJobState;
  keyspace?: string;
  /** Matches either the entity name or the physical table name. */
  entity?: string;
  /** Default 100, capped at 1000 (`resolveRetrieveLimit` semantics). */
  limit?: number;
}

/** Context handed to a strategy's batch writer inside the batch transaction. */
export interface YdbJobBatchContext {
  trx: YdbExecutor;
  job: YdbEncryptionJobRow;
}

/** Result of one strategy batch: either more work was done or the job is done. */
export type YdbJobBatchOutcome =
  | {
      done: true;
      /**
       * Checkpoint after the terminal batch. Required whenever the terminal
       * batch wrote rows (`rowsProcessed > 0`), so its data and the job row
       * commit under the same CAS.
       */
      checkpoint?: string;
      rowsProcessed?: number;
    }
  | { done: false; checkpoint: string; rowsProcessed: number };

export interface YdbJobCommitBatchInput {
  jobId: string;
  owner: string;
  fencingToken: YdbInt64String;
  /** Extend the lease as part of the same commit; omit to keep it. */
  leaseMs?: number;
  /** Physical PK schema of the batch target (checkpoint validation). */
  checkpointColumns: JobCheckpointColumns;
  /**
   * Data writes of the batch. Runs inside the `serializableReadWrite`
   * transaction that also persists the checkpoint and validates the fencing
   * token; a thrown error (or a failed CAS) rolls back everything.
   */
  write: (context: YdbJobBatchContext) => Promise<YdbJobBatchOutcome>;
}

export interface YdbJobHeartbeatInput {
  jobId: string;
  owner: string;
  fencingToken: YdbInt64String;
  leaseMs?: number;
  signal?: AbortSignal;
}

export interface YdbJobStoreDeps {
  executor: YdbExecutor;
  /** Job table name; default `ydb_encryption_jobs`. */
  tableName?: string;
  /** Optional append-only audit sink (same connection). */
  audit?: YdbAuditStore;
  now?: () => Date;
  generateId?: () => string;
}

function fail(
  code: YdbEncryptionError['code'],
  detail: string,
  context?: Record<string, string | number | boolean>,
): never {
  throw new YdbEncryptionError(code, detail, context);
}

function stateInvalid(detail: string): never {
  fail('ENCRYPTION_JOB_STATE_INVALID', detail);
}

function leaseLost(detail: string, jobId: string): never {
  fail('ENCRYPTION_JOB_LEASE_LOST', detail, { jobId });
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  if (typeof value === 'string') return new Date(value);
  return new Date(0);
}

function optionalDate(value: unknown): Date | undefined {
  return value === null || value === undefined ? undefined : toDate(value);
}

/** Exact decimal Int64 of a raw row value; never a lossy `Number`. */
function toInt64String(value: unknown, what: string): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      stateInvalid(
        `${what} is not a safe integer (${String(value)}); Int64 values must be bigint or decimal strings`,
      );
    }
    return BigInt(value).toString();
  }
  if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed < 0n || parsed > INT64_MAX) {
      stateInvalid(`${what} is out of Int64 range (${value})`);
    }
    return parsed.toString();
  }
  return stateInvalid(`${what} is not an Int64 value (${typeof value})`);
}

function resolveLeaseMs(leaseMs: number | undefined): number {
  if (leaseMs === undefined) return DEFAULT_ENCRYPTION_JOB_LEASE_MS;
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    stateInvalid(
      `lease duration must be a positive integer (got ${JSON.stringify(leaseMs)})`,
    );
  }
  return leaseMs;
}

/** Decodes a persisted Int64 counter into a safe JS number (default 0). */
function toBoundedCount(value: unknown, what: string): number {
  if (value === null || value === undefined) return 0;
  const text =
    typeof value === 'bigint'
      ? value.toString()
      : typeof value === 'number'
        ? String(value)
        : typeof value === 'string'
          ? value
          : stateInvalid(`${what} is not an Int64 value`);
  if (!/^[0-9]+$/.test(text)) {
    stateInvalid(`${what} is not a non-negative Int64 value`);
  }
  const parsed = BigInt(text);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    stateInvalid(`${what} exceeds the safe integer range`);
  }
  return Number(parsed);
}

/** Validates the only legal kind ⇄ strategy combinations (contract I.1). */
export function assertJobKindStrategy(
  kind: YdbEncryptionJobKind,
  strategy: string | undefined,
): void {
  if (!JOB_KINDS.includes(kind)) {
    stateInvalid(`unknown job kind ${JSON.stringify(kind)}`);
  }
  if (kind === 'rotateTek') {
    if (strategy === undefined) {
      stateInvalid(
        'job kind "rotateTek" requires a strategy (rewrap-eek or reencrypt-data)',
      );
    }
    if (!TEK_ROTATION_STRATEGIES.includes(strategy as YdbTekRotationStrategy)) {
      stateInvalid(
        `unknown rotateTek strategy ${JSON.stringify(strategy)} (expected rewrap-eek or reencrypt-data)`,
      );
    }
    return;
  }
  if (strategy !== undefined) {
    stateInvalid(`job kind "${kind}" does not accept a strategy`);
  }
}

/**
 * Mode/strategy rule of TEK rotation (contract I.1, spec §16.4): the resolved
 * mode is required, rotation exists only for `full`/`per-tenant`, and
 * `rewrap-eek` is `full`-only. Returns the violation instead of throwing so
 * create-time (`ENCRYPTION_MODE_INVALID`) and claim-time
 * (`ENCRYPTION_JOB_STATE_INVALID`) can use the same predicate.
 */
export function rotationModeViolation(
  kind: YdbEncryptionJobKind,
  strategy: string | undefined,
  mode: YdbEncryptionMode | undefined,
): string | undefined {
  if (kind !== 'rotateTek') return undefined;
  if (mode === undefined) {
    return 'job kind "rotateTek" requires the resolved entity mode (full or per-tenant)';
  }
  if (mode !== 'full' && mode !== 'per-tenant') {
    return `TEK rotation is not available for mode "${mode}"`;
  }
  if (mode === 'per-tenant' && strategy === 'rewrap-eek') {
    return 'rewrap-eek is only valid for mode "full"; per-tenant uses reencrypt-data';
  }
  return undefined;
}

/** Create-time rotation validation (`ENCRYPTION_MODE_INVALID`). */
export function assertRotationMode(
  kind: YdbEncryptionJobKind,
  strategy: string | undefined,
  mode: YdbEncryptionMode | undefined,
): void {
  const violation = rotationModeViolation(kind, strategy, mode);
  if (violation !== undefined) {
    fail('ENCRYPTION_MODE_INVALID', violation);
  }
}

/**
 * Unwraps an SDK transaction wrapper (`Error('Transaction failed.', { cause })`
 * / `CommitError`) so a structured lease/state failure inside a failed
 * transaction is still recognized as that failure.
 */
export function unwrapJobError(error: unknown): unknown {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (isYdbEncryptionError(current)) return current;
    const cause = (current as { cause?: unknown } | undefined)?.cause;
    if (cause === undefined || cause === null || cause === current) break;
    current = cause;
  }
  return error;
}

/** Physical PK columns of the batch target, used for checkpoint validation. */
export type JobCheckpointColumns = readonly YdbKeysetColumn[];

/**
 * Validates a checkpoint against the batch's physical PK schema: exact
 * columns/types/order, canonical storage forms and canonical JSON encoding.
 */
export function assertCanonicalCheckpoint(
  checkpoint: string,
  columns: JobCheckpointColumns,
): void {
  // parseKeysetCheckpoint already rejects any string that is not the exact
  // canonical re-encoding of a valid tuple for these columns.
  parseKeysetCheckpoint(checkpoint, columns);
}

/** Canonical JSON of the dedupe identity (contract E.2). */
export function buildJobDedupeKey(input: {
  kind: YdbEncryptionJobKind;
  keyspace?: string;
  tenantPk?: string;
  tableName?: string;
  strategy?: string;
  dedupeIdentity?: string;
}): string {
  return canonicalJson([
    input.kind,
    input.keyspace ?? null,
    input.tenantPk ?? null,
    input.tableName ?? null,
    input.strategy ?? null,
    ...(input.dedupeIdentity !== undefined ? [input.dedupeIdentity] : []),
  ]);
}

/**
 * Canonicalizes an optional JSON column value. Strings must already be valid
 * canonical JSON (re-encoded, so a non-canonical spelling cannot create a
 * second dedupe/target identity).
 */
export function encodeJobJsonColumn(
  value: Record<string, unknown> | string | undefined,
  what: string,
): string | null {
  if (value === undefined) return null;
  if (typeof value === 'string') {
    let parsed: CanonicalJsonValue;
    try {
      parsed = parseCanonicalJson(value);
    } catch {
      return stateInvalid(`${what} is not canonical JSON`);
    }
    return canonicalJson(parsed);
  }
  return canonicalJson(value as CanonicalJsonValue);
}

function decodeJobObject(
  value: Record<string, unknown> | string | undefined,
  what: string,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value === 'string') {
    let parsed: CanonicalJsonValue;
    try {
      parsed = parseCanonicalJson(value);
    } catch {
      return stateInvalid(`${what} is not canonical JSON`);
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return stateInvalid(`${what} must be a JSON object`);
    }
    return parsed;
  }
  return value;
}

/**
 * Builds the canonical `target_ref` of a job. `rotateTek` persists the
 * validated resolved mode so the mode/strategy combination can be revalidated
 * on claim without a runtime lookup.
 */
function encodeJobTargetRef(
  kind: YdbEncryptionJobKind,
  targetRef: Record<string, unknown> | string | undefined,
  mode: YdbEncryptionMode | undefined,
): string | null {
  if (kind !== 'rotateTek') {
    return encodeJobJsonColumn(targetRef, 'targetRef');
  }
  if (mode === undefined) {
    return stateInvalid('rotateTek requires the resolved entity mode');
  }
  const base = decodeJobObject(targetRef, 'targetRef');
  return canonicalJson({ ...base, mode });
}

/**
 * Revalidates the persisted kind/strategy/mode combination before claim: a
 * hand-written or legacy row must never start a rotation that the mode matrix
 * forbids (contract I.1).
 */
function assertPersistedJobCombination(row: YdbEncryptionJobRow): void {
  if (!JOB_KINDS.includes(row.kind)) {
    stateInvalid(
      `job "${row.jobId}" has unknown kind ${JSON.stringify(row.kind)}`,
    );
  }
  if (row.kind !== 'rotateTek') {
    if (row.strategy !== undefined && row.strategy.length > 0) {
      stateInvalid(
        `job "${row.jobId}" of kind "${row.kind}" must not carry a strategy`,
      );
    }
    return;
  }
  if (row.strategy !== 'rewrap-eek' && row.strategy !== 'reencrypt-data') {
    stateInvalid(
      `job "${row.jobId}" has an invalid persisted rotateTek strategy`,
    );
  }
  const target = decodeJobObject(row.targetRef, 'persisted target_ref');
  const mode = target.mode;
  const violation = rotationModeViolation(
    row.kind,
    row.strategy,
    typeof mode === 'string' ? (mode as YdbEncryptionMode) : undefined,
  );
  if (violation !== undefined) {
    stateInvalid(
      `job "${row.jobId}" has an invalid persisted rotation combination: ${violation}`,
    );
  }
}

/** Sanitized error code/message pair of a failed job (contract E.2). */
export interface YdbJobSanitizedError {
  code: string;
  message: string;
}

function sanitizeText(value: string, maxLength: number): string {
  // Control characters (including newlines) would break log/JSON line
  // structure; collapse them to spaces before truncation.
  const flattened = value.replace(/\p{Cc}+/gu, ' ').trim();
  return flattened.length > maxLength
    ? flattened.slice(0, maxLength)
    : flattened;
}

/**
 * Trusted diagnostic identifiers. They are sourced from the job row the ORM
 * itself owns — never from a thrown error, whose context may be attacker- or
 * provider-controlled.
 */
export interface YdbJobErrorMetadata {
  jobId?: string;
  kind?: string;
  keyspace?: string;
  tableName?: string;
}

/** Identifier shape accepted from job metadata (short public identifiers). */
const SAFE_METADATA_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/**
 * Finds the nearest exact taxonomy code in the `cause` chain. Nothing else
 * from the error is read: messages and context are never trusted.
 */
function findErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = current as
      { code?: unknown; cause?: unknown } | undefined;
    if (
      typeof candidate?.code === 'string' &&
      JOB_ERROR_CODES.has(candidate.code)
    ) {
      return candidate.code;
    }
    const cause = candidate?.cause;
    if (cause === undefined || cause === null || cause === current) break;
    current = cause;
  }
  return undefined;
}

/**
 * Builds the persisted error code/message pair (contract E.2).
 *
 * The code must be an exact taxonomy member; the message is the code plus
 * trusted job metadata. `error.message` and `error.context` are never used:
 * an external error cannot persist plaintext, key bytes or token-shaped text.
 * Anything unrecognized collapses to a fixed fallback pair.
 */
export function sanitizeJobError(
  error: unknown,
  metadata?: YdbJobErrorMetadata,
): YdbJobSanitizedError {
  const code = findErrorCode(error);
  if (code === undefined) {
    return {
      code: UNKNOWN_JOB_ERROR_CODE,
      message: UNKNOWN_JOB_ERROR_MESSAGE,
    };
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (typeof value === 'string' && SAFE_METADATA_VALUE.test(value)) {
      parts.push(`${key}=${value}`);
    }
  }
  const message = parts.length > 0 ? `${code}: ${parts.join(' ')}` : code;
  return {
    code,
    message: sanitizeText(message, MAX_JOB_ERROR_MESSAGE_LENGTH),
  };
}

/** Operator warning of a `rewrap-eek` rotation (spec §16.4). */
export const REWRAP_EEK_WARNING =
  'rewrap-eek preserves the existing EEK material and every field ciphertext; ' +
  'it does not replace exposed key material or ciphertext';

/** Fixed operator warnings of a job row (no key material). */
export function jobWarnings(row: {
  kind: YdbEncryptionJobKind;
  strategy?: string;
}): string[] {
  return row.kind === 'rotateTek' && row.strategy === 'rewrap-eek'
    ? [REWRAP_EEK_WARNING]
    : [];
}

/** Maps a persisted row onto the public status projection (contract A.14). */
export function toJobStatus(row: YdbEncryptionJobRow): YdbEncryptionJobStatus {
  const warnings = jobWarnings(row);
  const token = BigInt(row.fencingToken);
  if (token > BigInt(Number.MAX_SAFE_INTEGER)) {
    // The public projection is a `number`; never truncate silently.
    stateInvalid(
      `fencing token of job "${row.jobId}" exceeds the safe integer range`,
    );
  }
  return {
    jobId: row.jobId,
    kind: row.kind,
    state: row.state,
    ...(row.strategy !== undefined ? { strategy: row.strategy } : {}),
    ...(row.keyspace !== undefined ? { keyspace: row.keyspace } : {}),
    ...(row.tenantPk !== undefined ? { tenantPk: row.tenantPk } : {}),
    ...(row.entityName !== undefined ? { entityName: row.entityName } : {}),
    ...(row.tableName !== undefined ? { tableName: row.tableName } : {}),
    ...(row.checkpoint !== undefined ? { checkpoint: row.checkpoint } : {}),
    ...(row.leaseOwner !== undefined ? { leaseOwner: row.leaseOwner } : {}),
    ...(row.leaseExpiresAt !== undefined
      ? { leaseExpiresAt: row.leaseExpiresAt.toISOString() }
      : {}),
    fencingToken: Number(token),
    ...(row.errorCode !== undefined ? { errorCode: row.errorCode } : {}),
    ...(row.errorMessage !== undefined
      ? { errorMessage: row.errorMessage }
      : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.completedAt !== undefined
      ? { completedAt: row.completedAt.toISOString() }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Completion proof of a row-rewriting job (contract I.7): the persisted
 * verification scan must be complete, clean and bound to the data checkpoint
 * being finalized. Key-only jobs (`createMissingTek`) have nothing to prove.
 */
function assertCompletionProof(
  row: YdbEncryptionJobRow,
  checkpoint: string | undefined,
): void {
  if (!VERIFICATION_REQUIRED_JOB_KINDS.includes(row.kind)) return;
  if (row.verificationState === undefined) {
    return stateInvalid(
      `job "${row.jobId}" cannot be completed without a persisted verification result`,
    );
  }
  // Fail closed on a corrupt record instead of repairing resume state.
  const progress = parseVerificationProgress(row.verificationState);
  if (!progress.complete) {
    return stateInvalid(
      `job "${row.jobId}" verification scan is incomplete; the job stays resumable`,
    );
  }
  if (!progress.clean || progress.issues.length > 0) {
    return stateInvalid(
      `job "${row.jobId}" verification found ${progress.issues.length} issue(s); the job cannot complete`,
    );
  }
  const expected =
    checkpoint !== undefined
      ? verificationCheckpointFingerprint(checkpoint)
      : undefined;
  if (progress.checkpointFingerprint !== expected) {
    return stateInvalid(
      `job "${row.jobId}" verification result is bound to another data checkpoint`,
    );
  }
}

export class YdbJobStore {
  private readonly executor: YdbExecutor;
  private readonly tableName: string;
  private readonly audit?: YdbAuditStore;
  private readonly now: () => Date;
  private readonly generateId: () => string;

  constructor(deps: YdbJobStoreDeps) {
    this.executor = deps.executor;
    this.tableName = deps.tableName ?? DEFAULT_ENCRYPTION_JOB_TABLE;
    this.audit = deps.audit;
    this.now = deps.now ?? (() => new Date());
    this.generateId = deps.generateId ?? (() => uuidv4());
  }

  /** Physical job table name (diagnostics / CLI report). */
  get jobTableName(): string {
    return this.tableName;
  }

  private table(): string {
    return quoteIdentifier(this.tableName);
  }

  private selectColumns(): string {
    return JOB_COLUMNS.map((column) => quoteIdentifier(column)).join(', ');
  }

  private async runTransaction<T>(
    fn: (trx: YdbExecutor) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const options: YdbTransactionOptions = {
      isolation: 'serializableReadWrite',
      ...(signal !== undefined ? { signal } : {}),
    };
    try {
      return await this.executor.transaction(options).execute(fn);
    } catch (error) {
      // The SDK wraps callback failures as `Error('Transaction failed.',
      // { cause })`; normalize at the store boundary so lease/state failures
      // stay recognizable to callers and the runner.
      throw unwrapJobError(error);
    }
  }

  private mapRow(row: Record<string, unknown>): YdbEncryptionJobRow {
    const jobId = String(row.job_id);
    return {
      jobId,
      kind: row.kind as YdbEncryptionJobKind,
      state: row.state as YdbEncryptionJobState,
      ...(optionalString(row.entity_name) !== undefined
        ? { entityName: optionalString(row.entity_name) }
        : {}),
      ...(optionalString(row.table_name) !== undefined
        ? { tableName: optionalString(row.table_name) }
        : {}),
      ...(optionalString(row.keyspace) !== undefined
        ? { keyspace: optionalString(row.keyspace) }
        : {}),
      ...(optionalString(row.tenant_pk) !== undefined
        ? { tenantPk: optionalString(row.tenant_pk) }
        : {}),
      ...(optionalString(row.strategy) !== undefined
        ? { strategy: optionalString(row.strategy) }
        : {}),
      ...(optionalString(row.target_ref) !== undefined
        ? { targetRef: optionalString(row.target_ref) }
        : {}),
      ...(optionalString(row.checkpoint) !== undefined
        ? { checkpoint: optionalString(row.checkpoint) }
        : {}),
      ...(optionalString(row.lease_owner) !== undefined
        ? { leaseOwner: optionalString(row.lease_owner) }
        : {}),
      ...(optionalDate(row.lease_expires_at) !== undefined
        ? { leaseExpiresAt: optionalDate(row.lease_expires_at) }
        : {}),
      fencingToken: toInt64String(
        row.fencing_token ?? 0n,
        `job "${jobId}" fencing_token`,
      ),
      ...(optionalString(row.dedupe_key) !== undefined
        ? { dedupeKey: optionalString(row.dedupe_key) }
        : {}),
      ...(optionalString(row.error_code) !== undefined
        ? { errorCode: optionalString(row.error_code) }
        : {}),
      ...(optionalString(row.error_message) !== undefined
        ? { errorMessage: optionalString(row.error_message) }
        : {}),
      createdAt: toDate(row.created_at),
      updatedAt: toDate(row.updated_at),
      ...(optionalDate(row.completed_at) !== undefined
        ? { completedAt: optionalDate(row.completed_at) }
        : {}),
      ...(optionalString(row.manifest) !== undefined
        ? { manifest: optionalString(row.manifest) }
        : {}),
      ...(optionalString(row.verification_state) !== undefined
        ? { verificationState: optionalString(row.verification_state) }
        : {}),
      batchesProcessed: toBoundedCount(
        row.batches_processed,
        `job "${jobId}" batches_processed`,
      ),
      rowsProcessed: toBoundedCount(
        row.rows_processed,
        `job "${jobId}" rows_processed`,
      ),
    };
  }

  private async selectRow(
    executor: YdbExecutor,
    jobId: string,
  ): Promise<YdbEncryptionJobRow | null> {
    const sql =
      `SELECT ${this.selectColumns()} FROM ${this.table()} ` +
      `WHERE job_id = $job_id`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    query.parameter('job_id', mapToYdb('Utf8', jobId));
    const result = (await query) as unknown as Record<string, unknown>[][];
    const rows = result[0] ?? [];
    return rows.length > 0 ? this.mapRow(rows[0]) : null;
  }

  private async selectActiveByDedupe(
    executor: YdbExecutor,
    dedupeKey: string,
  ): Promise<YdbEncryptionJobRow | null> {
    const sql =
      `SELECT ${this.selectColumns()} FROM ${this.table()} ` +
      `WHERE dedupe_key = $dedupe_key AND state IN ($state_pending, $state_running) ` +
      `ORDER BY created_at DESC, job_id ASC LIMIT 1`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    query.parameter('dedupe_key', mapToYdb('Utf8', dedupeKey));
    query.parameter('state_pending', mapToYdb('Utf8', 'pending'));
    query.parameter('state_running', mapToYdb('Utf8', 'running'));
    const result = (await query) as unknown as Record<string, unknown>[][];
    const rows = result[0] ?? [];
    return rows.length > 0 ? this.mapRow(rows[0]) : null;
  }

  private async insertRow(
    executor: YdbExecutor,
    row: YdbEncryptionJobRow,
  ): Promise<void> {
    const sql =
      `INSERT INTO ${this.table()} ` +
      `(${JOB_COLUMNS.map((column) => quoteIdentifier(column)).join(', ')}) ` +
      `VALUES (${JOB_COLUMNS.map((column) => `$${column}`).join(', ')})`;
    const query = executor([sql] as unknown as TemplateStringsArray);
    const valueOf = (column: JobColumn): unknown => {
      switch (column) {
        case 'job_id':
          return row.jobId;
        case 'kind':
          return row.kind;
        case 'state':
          return row.state;
        case 'entity_name':
          return row.entityName ?? null;
        case 'table_name':
          return row.tableName ?? null;
        case 'keyspace':
          return row.keyspace ?? null;
        case 'tenant_pk':
          return row.tenantPk ?? null;
        case 'strategy':
          return row.strategy ?? null;
        case 'target_ref':
          return row.targetRef ?? null;
        case 'checkpoint':
          return row.checkpoint ?? null;
        case 'lease_owner':
          return row.leaseOwner ?? null;
        case 'lease_expires_at':
          return row.leaseExpiresAt ?? null;
        case 'fencing_token':
          return row.fencingToken;
        case 'dedupe_key':
          return row.dedupeKey ?? null;
        case 'error_code':
          return row.errorCode ?? null;
        case 'error_message':
          return row.errorMessage ?? null;
        case 'created_at':
          return row.createdAt;
        case 'updated_at':
          return row.updatedAt;
        case 'completed_at':
          return row.completedAt ?? null;
        case 'manifest':
          return row.manifest ?? null;
        case 'verification_state':
          return row.verificationState ?? null;
        case 'rows_processed':
          return row.rowsProcessed;
        case 'batches_processed':
          return row.batchesProcessed;
      }
    };
    for (const column of JOB_COLUMNS) {
      query.parameter(
        column,
        mapToYdb(JOB_COLUMN_TYPES[column], valueOf(column)),
      );
    }
    await query;
  }

  private async auditJob(
    executor: YdbExecutor,
    event: YdbAuditEvent,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.audit) return;
    await this.audit.append(event, {
      trx: executor,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  /**
   * Registers a job. With dedupe enabled (default) the lookup and the INSERT
   * share one `serializableReadWrite` transaction, so two concurrent creates
   * cannot both insert: the loser aborts, re-reads and returns the winner.
   */
  async createJob(input: YdbJobCreateInput): Promise<YdbJobCreateResult> {
    assertJobKindStrategy(input.kind, input.strategy);
    assertRotationMode(input.kind, input.strategy, input.mode);
    const dedupeKey = buildJobDedupeKey({
      kind: input.kind,
      ...(input.keyspace !== undefined ? { keyspace: input.keyspace } : {}),
      ...(input.tenantPk !== undefined ? { tenantPk: input.tenantPk } : {}),
      ...(input.tableName !== undefined ? { tableName: input.tableName } : {}),
      ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      ...(input.dedupeIdentity !== undefined
        ? { dedupeIdentity: input.dedupeIdentity }
        : {}),
    });
    const now = this.now();
    const row: YdbEncryptionJobRow = {
      jobId: this.generateId(),
      kind: input.kind,
      state: 'pending',
      ...(input.entityName !== undefined
        ? { entityName: input.entityName }
        : {}),
      ...(input.tableName !== undefined ? { tableName: input.tableName } : {}),
      ...(input.keyspace !== undefined ? { keyspace: input.keyspace } : {}),
      ...(input.tenantPk !== undefined ? { tenantPk: input.tenantPk } : {}),
      ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      fencingToken: '0',
      dedupeKey,
      createdAt: now,
      updatedAt: now,
      batchesProcessed: 0,
      rowsProcessed: 0,
    };
    const baseTargetRef = decodeJobObject(input.targetRef, 'targetRef');
    const baseManifest = decodeJobObject(input.manifest, 'manifest');

    const dedupe = input.dedupe !== false;
    try {
      return await this.runTransaction(async (trx) => {
        if (dedupe) {
          const existing = await this.selectActiveByDedupe(trx, dedupeKey);
          if (existing) return { row: existing, created: false };
        }
        const prepared = input.prepare
          ? await input.prepare({ trx, jobId: row.jobId, row })
          : undefined;
        const targetRef = encodeJobTargetRef(
          input.kind,
          prepared?.targetRef
            ? { ...baseTargetRef, ...prepared.targetRef }
            : input.targetRef !== undefined
              ? baseTargetRef
              : undefined,
          input.mode,
        );
        const manifest = encodeJobJsonColumn(
          prepared?.manifest
            ? { ...baseManifest, ...prepared.manifest }
            : input.manifest !== undefined
              ? baseManifest
              : undefined,
          'manifest',
        );
        const finalRow: YdbEncryptionJobRow = {
          ...row,
          ...(targetRef !== null ? { targetRef } : {}),
          ...(manifest !== null ? { manifest } : {}),
        };
        await this.insertRow(trx, finalRow);
        await this.auditJob(trx, {
          operation: 'job.created',
          jobId: finalRow.jobId,
          kind: finalRow.kind,
          ...(finalRow.keyspace !== undefined
            ? { keyspace: finalRow.keyspace }
            : {}),
          actor: `job:${finalRow.jobId}`,
        });
        return { row: finalRow, created: true };
      }, input.signal);
    } catch (error) {
      if (error instanceof YdbEncryptionError) throw error;
      // An uncertain commit is reconciled by reading back persisted state: a
      // preparation hook may already have written the target key state inside
      // the same transaction as this row.
      if (input.prepare !== undefined) {
        const persisted = await this.selectRow(this.executor, row.jobId);
        if (persisted) return { row: persisted, created: false };
        // A prepared registration may also have lost a dedupe race: the winner
        // (created by another caller, with its own prepared target state) is
        // reconciled through the regular dedupe lookup below.
        if (!dedupe) throw error;
      }
      if (!dedupe) throw error;
      // Lost a serializable create race: the winner's row is now visible.
      const winner = await this.selectActiveByDedupe(this.executor, dedupeKey);
      if (winner) return { row: winner, created: false };
      throw error;
    }
  }

  /** Reads one job by `job_id`, or null when it does not exist. */
  async get(jobId: string): Promise<YdbEncryptionJobRow | null> {
    return this.selectRow(this.executor, jobId);
  }

  /** Reads one job, failing when it is missing. */
  async requireJob(jobId: string): Promise<YdbEncryptionJobRow> {
    const row = await this.get(jobId);
    if (!row) {
      return stateInvalid(`job "${jobId}" was not found`);
    }
    return row;
  }

  /** Lists jobs by the public status filter (read-only SELECT). */
  async list(
    filter: YdbJobListFilter = {},
    options: { executor?: YdbExecutor } = {},
  ): Promise<YdbEncryptionJobRow[]> {
    const conditions: string[] = [];
    const params: Array<{
      name: string;
      type: 'Utf8';
      value: string;
    }> = [];
    if (filter.kind !== undefined) {
      conditions.push('kind = $kind');
      params.push({ name: 'kind', type: 'Utf8', value: filter.kind });
    }
    if (filter.state !== undefined) {
      conditions.push('state = $state');
      params.push({ name: 'state', type: 'Utf8', value: filter.state });
    }
    if (filter.keyspace !== undefined) {
      conditions.push('keyspace = $keyspace');
      params.push({
        name: 'keyspace',
        type: 'Utf8',
        value: filter.keyspace,
      });
    }
    if (filter.entity !== undefined) {
      conditions.push('(entity_name = $entity OR table_name = $entity)');
      params.push({ name: 'entity', type: 'Utf8', value: filter.entity });
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')} ` : '';
    const limit = resolveRetrieveLimit(filter.limit);
    const sql =
      `SELECT ${this.selectColumns()} FROM ${this.table()} ${where}` +
      `ORDER BY created_at DESC, job_id ASC LIMIT ${limit}`;
    const executor = options.executor ?? this.executor;
    const query = executor([sql] as unknown as TemplateStringsArray);
    for (const param of params) {
      query.parameter(param.name, mapToYdb(param.type, param.value));
    }
    const result = (await query) as unknown as Record<string, unknown>[][];
    return (result[0] ?? []).map((row) => this.mapRow(row));
  }

  /** Public status projection of one job (read-only SELECT). */
  async status(jobId: string): Promise<YdbEncryptionJobStatus> {
    return toJobStatus(await this.requireJob(jobId));
  }

  /**
   * Claims a job for one worker: eligible when `pending`, `failed`, or
   * `running` with an expired/cleared lease. Increments `fencing_token` and
   * switches the state to `running` in one transaction.
   */
  async claim(input: {
    jobId: string;
    owner: string;
    leaseMs?: number;
    signal?: AbortSignal;
  }): Promise<YdbJobLease> {
    const leaseMs = resolveLeaseMs(input.leaseMs);
    const now = this.now();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);

    return this.runTransaction(async (trx) => {
      const row = await this.selectRow(trx, input.jobId);
      if (!row) {
        return stateInvalid(`job "${input.jobId}" was not found`);
      }
      assertPersistedJobCombination(row);
      if (row.state === 'completed') {
        return stateInvalid(
          `job "${input.jobId}" is completed and cannot be claimed again`,
        );
      }
      const leaseAlive =
        row.state === 'running' &&
        row.leaseExpiresAt !== undefined &&
        row.leaseExpiresAt.getTime() > now.getTime();
      if (leaseAlive) {
        return leaseLost(
          `job "${input.jobId}" is leased by another worker`,
          input.jobId,
        );
      }
      if (!['pending', 'failed', 'running'].includes(row.state)) {
        return stateInvalid(
          `job "${input.jobId}" is in unknown state "${String(row.state)}"`,
        );
      }

      const currentToken = BigInt(row.fencingToken);
      const nextToken = currentToken + 1n;
      if (nextToken > INT64_MAX) {
        return stateInvalid(
          `fencing token of job "${input.jobId}" is exhausted at Int64.MAX_VALUE`,
        );
      }

      const sql =
        `UPDATE ${this.table()} SET lease_owner = $lease_owner, ` +
        `lease_expires_at = $lease_expires_at, fencing_token = $fencing_token, ` +
        `state = $state, updated_at = $updated_at, completed_at = NULL, ` +
        `error_code = NULL, error_message = NULL ` +
        `WHERE job_id = $job_id AND fencing_token = $expected_token ` +
        `AND state = $expected_state RETURNING fencing_token`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter(
        'lease_expires_at',
        mapToYdb('Timestamp', leaseExpiresAt),
      );
      query.parameter('fencing_token', mapToYdb('Int64', nextToken.toString()));
      query.parameter('state', mapToYdb('Utf8', 'running'));
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('expected_token', mapToYdb('Int64', row.fencingToken));
      query.parameter('expected_state', mapToYdb('Utf8', row.state));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token changed during claim`,
          input.jobId,
        );
      }

      const {
        completedAt: _completedAt,
        errorCode: _errorCode,
        errorMessage: _errorMessage,
        ...carried
      } = row;
      const claimed: YdbEncryptionJobRow = {
        ...carried,
        state: 'running',
        leaseOwner: input.owner,
        leaseExpiresAt,
        fencingToken: nextToken.toString(),
        updatedAt: now,
      };
      return {
        jobId: input.jobId,
        owner: input.owner,
        fencingToken: claimed.fencingToken,
        leaseExpiresAt,
        row: claimed,
      };
    }, input.signal);
  }

  /**
   * Extends the lease of the current owner without touching the fencing token.
   * Zero updated rows mean the worker lost the lease.
   */
  async heartbeat(
    input: YdbJobHeartbeatInput,
  ): Promise<{ leaseExpiresAt: Date }> {
    const leaseMs = resolveLeaseMs(input.leaseMs);
    const now = this.now();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    return this.runTransaction(async (trx) => {
      const sql =
        `UPDATE ${this.table()} SET lease_expires_at = $lease_expires_at, ` +
        `updated_at = $updated_at ` +
        `WHERE job_id = $job_id AND lease_owner = $lease_owner ` +
        `AND fencing_token = $fencing_token AND state = $state ` +
        `RETURNING fencing_token`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      query.parameter(
        'lease_expires_at',
        mapToYdb('Timestamp', leaseExpiresAt),
      );
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter('fencing_token', mapToYdb('Int64', input.fencingToken));
      query.parameter('state', mapToYdb('Utf8', 'running'));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid`,
          input.jobId,
        );
      }
      return { leaseExpiresAt };
    }, input.signal);
  }

  /** Persists a checkpoint with an owner + fencing-token CAS. */
  async saveCheckpoint(input: {
    jobId: string;
    owner: string;
    fencingToken: YdbInt64String;
    checkpoint: string;
    /** Physical PK schema of the batch target. */
    checkpointColumns: JobCheckpointColumns;
    signal?: AbortSignal;
  }): Promise<void> {
    assertCanonicalCheckpoint(input.checkpoint, input.checkpointColumns);
    const now = this.now();
    await this.runTransaction(async (trx) => {
      const sql =
        `UPDATE ${this.table()} SET checkpoint = $checkpoint, ` +
        `updated_at = $updated_at ` +
        `WHERE job_id = $job_id AND lease_owner = $lease_owner ` +
        `AND fencing_token = $fencing_token AND state = $state ` +
        `RETURNING job_id`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      query.parameter('checkpoint', mapToYdb('Utf8', input.checkpoint));
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter('fencing_token', mapToYdb('Int64', input.fencingToken));
      query.parameter('state', mapToYdb('Utf8', 'running'));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid`,
          input.jobId,
        );
      }
    }, input.signal);
  }

  /**
   * Persists (or clears) completion-verification progress under the same
   * owner + fencing CAS as checkpoints, so a stale worker can never move the
   * resume cursor. `null` clears the state.
   */
  async saveVerificationState(input: {
    jobId: string;
    owner: string;
    fencingToken: YdbInt64String;
    state: string | null;
    signal?: AbortSignal;
  }): Promise<void> {
    if (input.state !== null) {
      assertVerificationState(input.state);
    }
    const now = this.now();
    await this.runTransaction(async (trx) => {
      const sql =
        `UPDATE ${this.table()} SET verification_state = $verification_state, ` +
        `updated_at = $updated_at ` +
        `WHERE job_id = $job_id AND lease_owner = $lease_owner ` +
        `AND fencing_token = $fencing_token AND state = $state ` +
        `RETURNING job_id`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      query.parameter('verification_state', mapToYdb('Utf8', input.state));
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter('fencing_token', mapToYdb('Int64', input.fencingToken));
      query.parameter('state', mapToYdb('Utf8', 'running'));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid; verification state rejected`,
          input.jobId,
        );
      }
    }, input.signal);
  }

  /**
   * One batch in one `serializableReadWrite` transaction (contract I.2–I.3):
   * fencing/state/owner guard → strategy data writes → checkpoint + lease +
   * fencing CAS. A failed CAS throws and rolls back every data write.
   *
   * The CAS runs for terminal batches too: `{ done: true }` is not an escape
   * hatch, and a terminal batch that wrote rows must report its checkpoint so
   * data and job state commit together.
   */
  async commitBatch(
    input: YdbJobCommitBatchInput,
  ): Promise<YdbJobBatchOutcome> {
    const now = this.now();
    const leaseExpiresAt =
      input.leaseMs === undefined
        ? undefined
        : new Date(now.getTime() + resolveLeaseMs(input.leaseMs));

    return this.runTransaction(async (trx) => {
      const row = await this.selectRow(trx, input.jobId);
      if (!row) {
        return stateInvalid(`job "${input.jobId}" was not found`);
      }
      if (
        row.fencingToken !== input.fencingToken ||
        row.state !== 'running' ||
        row.leaseOwner !== input.owner
      ) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid; batch aborted`,
          input.jobId,
        );
      }

      const outcome = await input.write({ trx, job: row });
      const rowsProcessed = outcome.rowsProcessed ?? 0;
      if (!Number.isInteger(rowsProcessed) || rowsProcessed < 0) {
        return stateInvalid(
          'batch rowsProcessed must be a non-negative integer',
        );
      }
      if (outcome.checkpoint === undefined) {
        if (outcome.done && rowsProcessed === 0) {
          // Nothing was written: the CAS below still validates the lease.
        } else if (outcome.done) {
          return stateInvalid(
            'terminal batch that processed rows must report a checkpoint',
          );
        } else {
          return stateInvalid('non-terminal batch must report a checkpoint');
        }
      } else {
        assertCanonicalCheckpoint(outcome.checkpoint, input.checkpointColumns);
      }

      const checkpointSql =
        outcome.checkpoint !== undefined ? 'checkpoint = $checkpoint, ' : '';
      const batchDelta = outcome.done ? (rowsProcessed > 0 ? 1 : 0) : 1;
      const rowsTotal = BigInt(row.rowsProcessed ?? 0) + BigInt(rowsProcessed);
      const batchesTotal =
        BigInt(row.batchesProcessed ?? 0) + BigInt(batchDelta);
      const sql =
        `UPDATE ${this.table()} SET ${checkpointSql}` +
        `lease_expires_at = $lease_expires_at, updated_at = $updated_at, ` +
        `rows_processed = $rows_processed, batches_processed = $batches_processed ` +
        `WHERE job_id = $job_id AND lease_owner = $lease_owner ` +
        `AND fencing_token = $fencing_token AND state = $state ` +
        `RETURNING job_id`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      if (outcome.checkpoint !== undefined) {
        query.parameter('checkpoint', mapToYdb('Utf8', outcome.checkpoint));
      }
      query.parameter(
        'rows_processed',
        mapToYdb('Int64', rowsTotal.toString()),
      );
      query.parameter(
        'batches_processed',
        mapToYdb('Int64', batchesTotal.toString()),
      );
      query.parameter(
        'lease_expires_at',
        mapToYdb(
          'Timestamp',
          leaseExpiresAt ?? row.leaseExpiresAt ?? new Date(0),
        ),
      );
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter('fencing_token', mapToYdb('Int64', input.fencingToken));
      query.parameter('state', mapToYdb('Utf8', 'running'));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lost its lease before the batch commit`,
          input.jobId,
        );
      }
      return outcome;
    });
  }

  /**
   * Marks the job `completed` (terminal) under the owner + fencing CAS.
   *
   * Row-rewriting jobs must present a durable completion proof: the persisted
   * `verification_state` is re-read **inside this transaction** and must be a
   * complete, clean scan bound to the job's current data checkpoint (contract
   * I.7). Missing, stale or dirty proof prevents completion — a clean page that
   * was never persisted can never authorize it.
   */
  async complete(input: {
    jobId: string;
    owner: string;
    fencingToken: YdbInt64String;
    checkpoint?: string;
    /** Required when a checkpoint is supplied. */
    checkpointColumns?: JobCheckpointColumns;
    /**
     * Last guarded check before the terminal UPDATE, in this same fenced
     * transaction (for example "the rotation target key is still current").
     * A thrown error rolls the completion back.
     */
    assert?: (context: YdbJobBatchContext) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<void> {
    if (input.checkpoint !== undefined) {
      if (input.checkpointColumns === undefined) {
        return stateInvalid(
          'complete() requires checkpointColumns to validate the checkpoint',
        );
      }
      assertCanonicalCheckpoint(input.checkpoint, input.checkpointColumns);
    }
    const now = this.now();
    await this.runTransaction(async (trx) => {
      const row = await this.selectRow(trx, input.jobId);
      if (!row) {
        return stateInvalid(`job "${input.jobId}" was not found`);
      }
      if (
        row.fencingToken !== input.fencingToken ||
        row.state !== 'running' ||
        row.leaseOwner !== input.owner
      ) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid; completion rejected`,
          input.jobId,
        );
      }
      // The row's checkpoint is the only authoritative data position: a caller
      // must not complete a job by re-supplying an older checkpoint that its
      // proof still matches (that would also roll the row back).
      if (
        input.checkpoint !== undefined &&
        input.checkpoint !== row.checkpoint
      ) {
        return stateInvalid(
          `job "${input.jobId}" completion checkpoint does not match the persisted checkpoint`,
        );
      }
      assertCompletionProof(row, row.checkpoint);
      if (input.assert !== undefined) {
        await input.assert({ trx, job: row });
      }

      const checkpointSql =
        input.checkpoint !== undefined ? 'checkpoint = $checkpoint, ' : '';
      const sql =
        `UPDATE ${this.table()} SET ${checkpointSql}state = $state, ` +
        `completed_at = $completed_at, updated_at = $updated_at, ` +
        `lease_owner = NULL, lease_expires_at = NULL, ` +
        `error_code = NULL, error_message = NULL ` +
        `WHERE job_id = $job_id AND lease_owner = $lease_owner ` +
        `AND fencing_token = $fencing_token AND state = $expected_state ` +
        `RETURNING job_id`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      if (input.checkpoint !== undefined) {
        query.parameter('checkpoint', mapToYdb('Utf8', input.checkpoint));
      }
      query.parameter('state', mapToYdb('Utf8', 'completed'));
      query.parameter('completed_at', mapToYdb('Timestamp', now));
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter('fencing_token', mapToYdb('Int64', input.fencingToken));
      query.parameter('expected_state', mapToYdb('Utf8', 'running'));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid; completion rejected`,
          input.jobId,
        );
      }
      await this.auditJob(
        trx,
        {
          operation: 'job.completed',
          jobId: input.jobId,
          actor: `job:${input.jobId}`,
          ...(input.checkpoint !== undefined
            ? { checkpoint: input.checkpoint }
            : {}),
        },
        input.signal,
      );
    }, input.signal);
  }

  /**
   * Marks the job `failed` with a sanitized error. `failed` is resumable:
   * a later claim clears the error and `completed_at`.
   */
  async fail(input: {
    jobId: string;
    owner: string;
    fencingToken: YdbInt64String;
    error: unknown;
    signal?: AbortSignal;
  }): Promise<void> {
    const sanitized = sanitizeJobError(input.error, {
      jobId: input.jobId,
    });
    const now = this.now();
    await this.runTransaction(async (trx) => {
      const sql =
        `UPDATE ${this.table()} SET state = $state, error_code = $error_code, ` +
        `error_message = $error_message, completed_at = $completed_at, ` +
        `updated_at = $updated_at, lease_owner = NULL, lease_expires_at = NULL, ` +
        `verification_state = NULL ` +
        `WHERE job_id = $job_id AND lease_owner = $lease_owner ` +
        `AND fencing_token = $fencing_token AND state = $expected_state ` +
        `RETURNING job_id`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      query.parameter('state', mapToYdb('Utf8', 'failed'));
      query.parameter('error_code', mapToYdb('Utf8', sanitized.code));
      query.parameter('error_message', mapToYdb('Utf8', sanitized.message));
      query.parameter('completed_at', mapToYdb('Timestamp', now));
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      query.parameter('job_id', mapToYdb('Utf8', input.jobId));
      query.parameter('lease_owner', mapToYdb('Utf8', input.owner));
      query.parameter('fencing_token', mapToYdb('Int64', input.fencingToken));
      query.parameter('expected_state', mapToYdb('Utf8', 'running'));
      const result = (await query) as unknown as Record<string, unknown>[][];
      if ((result[0] ?? []).length === 0) {
        return leaseLost(
          `job "${input.jobId}" lease/fencing token is no longer valid; failure transition rejected`,
          input.jobId,
        );
      }
      await this.auditJob(
        trx,
        {
          operation: 'job.failed',
          jobId: input.jobId,
          actor: `job:${input.jobId}`,
          errorCode: sanitized.code,
        },
        input.signal,
      );
    }, input.signal);
  }

  /**
   * Rotation-aware restore (spec §22.3, contract I.2): clears every lease while
   * preserving each fencing token, so a pre-restore worker can never commit.
   *
   * Fails closed without the explicit `{ workersStopped: true }` precondition —
   * the ORM cannot detect live distributed workers and must not guess.
   */
  async resetJobLeasesAfterRestore(
    input: YdbResetJobLeasesInput,
  ): Promise<YdbResetJobLeasesResult> {
    if (!input || input.workersStopped !== true) {
      return stateInvalid(
        'resetJobLeasesAfterRestore requires the explicit { workersStopped: true } precondition',
      );
    }
    const now = this.now();
    const epoch = new Date(0);
    return this.runTransaction(async (trx) => {
      // Spec §22.3 / AD-7: every restored row gets epoch-zero expiry while the
      // fencing token survives. Ownerless rows with NULL expiry (never leased
      // before the restore) are reset too; already-reset rows are skipped.
      const sql =
        `UPDATE ${this.table()} SET lease_owner = NULL, ` +
        `lease_expires_at = $lease_expires_at, updated_at = $updated_at ` +
        `WHERE lease_owner IS NOT NULL OR lease_expires_at IS NULL ` +
        `OR lease_expires_at > $epoch RETURNING job_id`;
      const query = trx([sql] as unknown as TemplateStringsArray);
      query.parameter('lease_expires_at', mapToYdb('Timestamp', epoch));
      query.parameter('epoch', mapToYdb('Timestamp', epoch));
      query.parameter('updated_at', mapToYdb('Timestamp', now));
      const result = (await query) as unknown as Record<string, unknown>[][];
      const resetJobs = (result[0] ?? []).length;
      await this.auditJob(trx, {
        operation: 'job.leases-reset',
        actor: 'sdk:resetJobLeasesAfterRestore',
        resetJobs,
      });
      return { jobTable: this.tableName, resetJobs };
    });
  }
}
