import { createHash } from 'node:crypto';
import type { YdbEncryptionVerification } from './job-types.js';
import { YdbEncryptionError } from '../errors.js';
import {
  canonicalJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
} from '../envelope/canonical-json.js';

/**
 * Durable completion-verification progress (contract I.7).
 *
 * Verification is a bounded, resumable scan: between two `run()` calls the
 * cursor, counters and findings live in the job row (`verification_state`), so
 * a later worker continues the scan instead of restarting at page one. The
 * state is bound to the data checkpoint it was collected at through a bounded
 * fingerprint; the runner discards it when the data moved on.
 *
 * The encoding is canonical JSON (contract D.2), so the value is deterministic
 * and re-encoding can validate it exactly.
 */

/** Version tag of the persisted verification state. */
export const VERIFICATION_STATE_FORMAT = 'ydb-orm.verification/v1';

/** Hard bound of one persisted state value; larger states are compacted. */
export const MAX_VERIFICATION_STATE_BYTES = 512 * 1024;

/** Issue cap mirrored by the verifier/runner. */
const MAX_PERSISTED_ISSUES = 1000;

/** Exact hex shape of the persisted data-checkpoint fingerprint. */
const CHECKPOINT_FINGERPRINT = /^[0-9a-f]{64}$/;

/**
 * Per-text-field bound. The whole state is bounded separately, so a field may
 * use the entire budget: valid keyset checkpoints and verifier cursors are not
 * truncated to an arbitrary smaller size (a dropped cursor cannot resume).
 */
const MAX_TEXT_LENGTH = MAX_VERIFICATION_STATE_BYTES;

/**
 * Bounded fingerprint of the data checkpoint that verification progress is
 * bound to. The full checkpoint stays in the job table's `checkpoint` column;
 * persisting it twice would let a large composite PK exceed the state budget.
 */
export function verificationCheckpointFingerprint(checkpoint: string): string {
  return createHash('sha256').update(checkpoint, 'utf8').digest('hex');
}

/** Accumulated findings and resume cursor of a verification scan. */
export interface YdbVerificationProgress {
  /** Fingerprint of the data checkpoint the findings belong to. */
  checkpointFingerprint?: string;
  /** Resume pointer for the next `verify()` page. */
  cursor?: string;
  /** True once every registered table was scanned to the end. */
  complete: boolean;
  /** True when the completed scan found no issues. */
  clean: boolean;
  checkedRows: number;
  okRows: number;
  issues: YdbEncryptionVerification['issues'];
  coverageLimitations: string[];
}

function stateInvalid(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_JOB_STATE_INVALID', detail);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function buildState(
  progress: YdbVerificationProgress,
  issues: YdbEncryptionVerification['issues'],
  format: string,
): Record<string, unknown> {
  return {
    format,
    ...(progress.checkpointFingerprint !== undefined
      ? { checkpointFingerprint: progress.checkpointFingerprint }
      : {}),
    ...(progress.cursor !== undefined ? { cursor: progress.cursor } : {}),
    complete: progress.complete,
    clean: progress.clean,
    checkedRows: progress.checkedRows,
    okRows: progress.okRows,
    issues,
    coverageLimitations: progress.coverageLimitations,
  };
}

/**
 * Encodes verification progress for the job row. Oversized findings are
 * compacted deterministically (details first, then the issue tail DROPPED —
 * the runner's in-memory report keeps them for the current call) so persisting
 * progress can never block a job.
 */
export function encodeVerificationProgress(
  progress: YdbVerificationProgress,
): string {
  const format = VERIFICATION_STATE_FORMAT;
  const full = canonicalJson(
    buildState(progress, progress.issues, format) as CanonicalJsonValue,
  );
  if (byteLength(full) <= MAX_VERIFICATION_STATE_BYTES) return full;

  const withoutDetails = progress.issues.map((entry) => ({
    tableName: entry.tableName,
    pk: entry.pk,
    code: entry.code,
  }));
  const compacted = canonicalJson(
    buildState(progress, withoutDetails, format) as CanonicalJsonValue,
  );
  if (byteLength(compacted) <= MAX_VERIFICATION_STATE_BYTES) return compacted;

  const capped = withoutDetails.slice(0, MAX_PERSISTED_ISSUES);
  const bounded = canonicalJson(
    buildState(progress, capped, format) as CanonicalJsonValue,
  );
  if (byteLength(bounded) <= MAX_VERIFICATION_STATE_BYTES) return bounded;
  return stateInvalid(
    'verification state exceeds the persisted bound even after compaction',
  );
}

/** Validates the bounded data-checkpoint binding of the persisted state. */
function assertCheckpointFingerprint(value: string): void {
  if (!CHECKPOINT_FINGERPRINT.test(value)) {
    stateInvalid(
      'verification state checkpoint fingerprint is not a sha256 hex digest',
    );
  }
}

function readIssue(
  value: CanonicalJsonValue,
  index: number,
): YdbEncryptionVerification['issues'][number] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return stateInvalid(`verification state issue ${index} must be an object`);
  }
  const record = value as Record<string, CanonicalJsonValue>;
  const allowed = new Set(['tableName', 'pk', 'code', 'detail']);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      stateInvalid(
        `verification state issue ${index} has unexpected field "${key}"`,
      );
    }
  }
  for (const key of ['tableName', 'pk', 'code'] as const) {
    const field = record[key];
    if (
      typeof field !== 'string' ||
      field.length === 0 ||
      field.length > MAX_TEXT_LENGTH
    ) {
      stateInvalid(`verification state issue ${index}.${key} is invalid`);
    }
  }
  if (record.detail !== undefined) {
    if (
      typeof record.detail !== 'string' ||
      record.detail.length > MAX_TEXT_LENGTH
    ) {
      stateInvalid(`verification state issue ${index}.detail is invalid`);
    }
  }
  return {
    tableName: record.tableName as string,
    pk: record.pk as string,
    code: record.code as string,
    ...(record.detail !== undefined ? { detail: record.detail } : {}),
  };
}

/**
 * Parses and validates a persisted verification state. Anything that is not
 * byte-identical to its canonical re-encoding is rejected: resume state is
 * never repaired.
 */
export function parseVerificationProgress(
  value: string,
): YdbVerificationProgress {
  if (value.length === 0 || byteLength(value) > MAX_VERIFICATION_STATE_BYTES) {
    stateInvalid('verification state has an invalid size');
  }
  let parsed: CanonicalJsonValue;
  try {
    parsed = parseCanonicalJson(value);
  } catch {
    stateInvalid('verification state is not canonical JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    stateInvalid('verification state must be an object');
  }
  const record = parsed as Record<string, CanonicalJsonValue>;
  const allowed = new Set([
    'format',
    'checkpointFingerprint',
    'cursor',
    'complete',
    'clean',
    'checkedRows',
    'okRows',
    'issues',
    'coverageLimitations',
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      stateInvalid(`verification state has unexpected field "${key}"`);
    }
  }
  if (record.format !== VERIFICATION_STATE_FORMAT) {
    stateInvalid('verification state has an unknown format');
  }
  if (record.checkpointFingerprint !== undefined) {
    if (typeof record.checkpointFingerprint !== 'string') {
      stateInvalid(
        'verification state checkpoint fingerprint must be a string',
      );
    }
    assertCheckpointFingerprint(record.checkpointFingerprint);
  }
  if (record.cursor !== undefined) {
    if (
      typeof record.cursor !== 'string' ||
      record.cursor.length === 0 ||
      record.cursor.length > MAX_TEXT_LENGTH
    ) {
      stateInvalid('verification state cursor is invalid');
    }
  }
  if (typeof record.complete !== 'boolean') {
    stateInvalid('verification state complete flag is invalid');
  }
  if (typeof record.clean !== 'boolean') {
    stateInvalid('verification state clean flag is invalid');
  }
  if (!isCount(record.checkedRows) || !isCount(record.okRows)) {
    stateInvalid('verification state counters are invalid');
  }
  if (!Array.isArray(record.issues)) {
    stateInvalid('verification state issues must be an array');
  }
  if (record.issues.length > MAX_PERSISTED_ISSUES) {
    stateInvalid('verification state has too many issues');
  }
  const issues = record.issues.map((entry, index) => readIssue(entry, index));
  if (record.clean !== (issues.length === 0)) {
    stateInvalid('verification state clean flag disagrees with its findings');
  }
  if (!Array.isArray(record.coverageLimitations)) {
    stateInvalid('verification state coverage limitations must be an array');
  }
  const coverageLimitations = record.coverageLimitations.map((entry) => {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > MAX_TEXT_LENGTH
    ) {
      stateInvalid('verification state coverage limitation is invalid');
    }
    return entry;
  });
  const progress: YdbVerificationProgress = {
    complete: record.complete,
    clean: record.clean,
    checkedRows: record.checkedRows,
    okRows: record.okRows,
    issues,
    coverageLimitations,
    ...(record.checkpointFingerprint !== undefined
      ? { checkpointFingerprint: record.checkpointFingerprint }
      : {}),
    ...(record.cursor !== undefined ? { cursor: record.cursor } : {}),
  };
  // Reject equivalent-but-not-canonical spellings (whitespace, key order).
  if (
    canonicalJson(
      buildState(
        progress,
        progress.issues,
        VERIFICATION_STATE_FORMAT,
      ) as CanonicalJsonValue,
    ) !== value
  ) {
    stateInvalid('verification state is not the canonical encoding');
  }
  return progress;
}

/** Validates a stored verification-state value without returning it. */
export function assertVerificationState(value: string): void {
  parseVerificationProgress(value);
}
