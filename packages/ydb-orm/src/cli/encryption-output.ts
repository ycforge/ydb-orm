/**
 * Output helpers for the encryption CLI commands (spec §20.3, contract L.3).
 *
 * Rules enforced here:
 *  - `--json` writes exactly one machine-readable report to stdout; every
 *    diagnostic line goes to stderr;
 *  - no key bytes, wrapped keys or plaintext ever reach either stream — the
 *    renderers only receive manager projections, which are metadata-only;
 *  - reports distinguish missing keys, disabled keys, provider failures and
 *    incomplete jobs instead of collapsing them into one "unhealthy" label.
 */

import type {
  YdbEncryptionJobRunResult,
  YdbEncryptionJobState,
  YdbEncryptionJobStatus,
  YdbEncryptionVerification,
} from '../encryption/jobs/job-types.js';
import type {
  YdbEncryptionStatus,
  YdbEncryptionVerifyReport,
} from '../encryption/runtime/ydb-encryption-manager.js';
import type { YdbEncryptionInitResult } from '../encryption/jobs/job-types.js';
import { CliArgsError } from './args.js';
import { YdbEncryptionError } from '../encryption/errors.js';
import { isKnownEncryptionErrorCode } from '../encryption/error-codes.js';
import {
  EXIT_ENCRYPTION_ERROR,
  EXIT_ENCRYPTION_PENDING_JOB,
  EXIT_ENCRYPTION_VERIFICATION,
  encryptionExitCodeForErrorCode,
} from './exit-codes.js';

/** Reporting streams; injected so tests can assert the separation. */
export interface EncryptionIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

/** Default streams of the binary. */
export const consoleEncryptionIo: EncryptionIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

/** Common envelope of every `--json` encryption report. */
export interface EncryptionJsonReport {
  command: string;
  exitCode: number;
}

/** Writes one `--json` report to stdout (nothing else is printed). */
export function writeJsonReport(
  io: EncryptionIo,
  report: EncryptionJsonReport,
): void {
  io.stdout(JSON.stringify(report, null, 2));
}

/** One verification issue of a job report (no free-form provider detail). */
export interface CliJobIssue {
  tableName: string;
  pk: string;
  code: string;
}

/** CLI-safe projection of one job attempt (contract L.3). */
export interface CliJobRunReport {
  jobId: string;
  kind: YdbEncryptionJobRunResult['kind'];
  state: YdbEncryptionJobState;
  batchesProcessed: number;
  rowsProcessed: number;
  /** True when the job can continue from a persisted checkpoint. */
  resumable: boolean;
  /** Whether a checkpoint exists; the canonical value itself stays hidden. */
  checkpointPresent: boolean;
  errorCode?: string;
  verification?: {
    checkedRows: number;
    okRows: number;
    issueCount: number;
    issues: CliJobIssue[];
    coverageLimitations: string[];
  };
}

/** CLI-safe projection of one job status (no raw checkpoint/error message). */
export interface CliJobStatusReport {
  jobId: string;
  kind: YdbEncryptionJobStatus['kind'];
  state: YdbEncryptionJobState;
  resumable: boolean;
  checkpointPresent: boolean;
  strategy?: string;
  keyspace?: string;
  entityName?: string;
  tableName?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  errorCode?: string;
}

function isResumableState(
  state: YdbEncryptionJobState,
  checkpointPresent: boolean,
): boolean {
  return (
    state === 'pending' ||
    state === 'running' ||
    (state === 'failed' && checkpointPresent)
  );
}

/**
 * Removes the raw checkpoint (a canonical tenant/row PK) and free-form error
 * text from a job result before it reaches stdout. Resumability is reported
 * explicitly instead of by echoing the checkpoint value.
 */
export function toCliJobRunReport(
  result: YdbEncryptionJobRunResult,
): CliJobRunReport {
  const checkpointPresent = result.checkpoint !== undefined;
  return {
    jobId: result.jobId,
    kind: result.kind,
    state: result.state,
    batchesProcessed: result.batchesProcessed,
    rowsProcessed: result.rowsProcessed,
    resumable: isResumableState(result.state, checkpointPresent),
    checkpointPresent,
    ...(result.error?.code !== undefined
      ? { errorCode: result.error.code }
      : {}),
    ...(result.verification !== undefined
      ? {
          verification: {
            checkedRows: result.verification.checkedRows,
            okRows: result.verification.okRows,
            issueCount: result.verification.issues.length,
            issues: result.verification.issues.map((issue) => ({
              tableName: issue.tableName,
              pk: issue.pk,
              code: issue.code,
            })),
            coverageLimitations: [...result.verification.coverageLimitations],
          },
        }
      : {}),
  };
}

/** CLI-safe projection of a persisted job status. */
export function toCliJobStatus(
  job: YdbEncryptionJobStatus,
): CliJobStatusReport {
  const checkpointPresent = job.checkpoint !== undefined;
  return {
    jobId: job.jobId,
    kind: job.kind,
    state: job.state,
    resumable: isResumableState(job.state, checkpointPresent),
    checkpointPresent,
    ...(job.strategy !== undefined ? { strategy: job.strategy } : {}),
    ...(job.keyspace !== undefined ? { keyspace: job.keyspace } : {}),
    ...(job.entityName !== undefined ? { entityName: job.entityName } : {}),
    ...(job.tableName !== undefined ? { tableName: job.tableName } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
    ...(job.errorCode !== undefined ? { errorCode: job.errorCode } : {}),
  };
}

/** CLI-safe status report: jobs lose raw checkpoints and error messages. */
export function toCliStatusReport(
  status: YdbEncryptionStatus,
): Omit<YdbEncryptionStatus, 'jobs'> & { jobs: CliJobStatusReport[] } {
  return { ...status, jobs: status.jobs.map(toCliJobStatus) };
}

const JOB_STATE_LABELS: Record<YdbEncryptionJobState, string> = {
  pending: 'pending (not started)',
  running: 'running (lease held by a worker)',
  completed: 'completed',
  failed: 'failed (interrupted)',
};

/** Stable labels of the manager's keyspace issue codes (read-only report). */
const KEYSPACE_ISSUE_LABELS: Record<string, string> = {
  KEY_STATE_MISSING: 'no key state (keys are missing for this tenant)',
  KEY_SCAN_TRUNCATED: 'key listing was truncated; more versions exist',
  CURRENT_KEY_DISABLED: 'the current key version is disabled',
  MEK_PROVIDER_NOT_REGISTERED: 'an MEK provider is not registered',
  DATA_PROVIDER_NOT_REGISTERED: 'a data crypto provider is not registered',
};

function jobLine(job: YdbEncryptionJobStatus): string {
  const scope = [
    job.keyspace !== undefined ? `keyspace=${job.keyspace}` : undefined,
    job.entityName !== undefined ? `entity=${job.entityName}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(' ');
  const state = JOB_STATE_LABELS[job.state];
  const error = job.errorCode !== undefined ? ` error=${job.errorCode}` : '';
  return (
    `  ${job.jobId} ${job.kind} ${state}` +
    `${scope !== '' ? ` (${scope})` : ''}${error}`
  );
}

function keyspaceLine(
  keyspace: YdbEncryptionStatus['keyspaces'][number],
): string[] {
  const lines: string[] = [];
  const family =
    keyspace.tenantPk !== undefined ? ` tenant=${keyspace.tenantPk}` : '';
  const pointer =
    keyspace.currentVersion !== undefined
      ? ` current=${keyspace.currentVersion}`
      : '';
  const latest =
    keyspace.latestVersion !== undefined
      ? ` latest=${keyspace.latestVersion}`
      : '';
  lines.push(
    `  ${keyspace.name} (table ${keyspace.keysTable})${family}` +
      `${keyspace.tekId !== undefined ? ` tek=${keyspace.tekId}` : ''}` +
      `${pointer}${latest}`,
  );
  if (keyspace.versions.length === 0) {
    lines.push('    no key versions');
  }
  for (const version of keyspace.versions) {
    lines.push(
      `    v${version.version} ${version.status} ` +
        `mek=${version.mekProviderId} data=${version.dataProviderId} ` +
        `format=${version.keyFormatId}`,
    );
  }
  for (const issue of keyspace.issues ?? []) {
    lines.push(
      `    issue: ${issue} — ${KEYSPACE_ISSUE_LABELS[issue] ?? 'unknown issue'}`,
    );
  }
  return lines;
}

/** Human-readable `encryption:status` summary (stdout). */
export function renderStatusText(status: YdbEncryptionStatus): string[] {
  const lines: string[] = [`Encryption mode: ${status.mode}`];
  lines.push('', 'Keyspaces:');
  if (status.keyspaces.length === 0) {
    lines.push(
      '  (no tenant keyspace is referenced by the configured entities)',
    );
  }
  for (const keyspace of status.keyspaces) {
    lines.push(...keyspaceLine(keyspace));
  }
  lines.push('', 'Entities:');
  if (status.entities.length === 0) {
    lines.push('  (no encryption-configured entity)');
  }
  for (const entity of status.entities) {
    lines.push(
      `  ${entity.entityName} (table ${entity.tableName}) mode=${entity.mode} ` +
        `eek=${entity.eekLifetime} tenant=${entity.tenantBinding ?? 'none'}`,
    );
  }
  lines.push('', 'Jobs:');
  if (status.jobs.length === 0) {
    lines.push('  (no encryption job)');
  }
  for (const job of status.jobs) {
    lines.push(jobLine(job));
  }
  lines.push('', 'Migration counts:');
  if (status.migrationCounts.length === 0) {
    lines.push('  (no enrolled table)');
  }
  for (const count of status.migrationCounts) {
    lines.push(
      `  ${count.table}: total=${count.totalRows} ` +
        `legacy=${count.legacyRows} envelope=${count.envelopeRows}`,
    );
  }
  return lines;
}

/** Appends one verification report to another (paged scans). */
export function mergeVerificationReports(
  target: YdbEncryptionVerification,
  next: YdbEncryptionVerification,
): YdbEncryptionVerification {
  return {
    checkedRows: target.checkedRows + next.checkedRows,
    okRows: target.okRows + next.okRows,
    issues: [...target.issues, ...next.issues],
    coverageLimitations: [
      ...new Set([...target.coverageLimitations, ...next.coverageLimitations]),
    ],
  };
}

/** Human-readable `encryption:verify` summary (stdout). */
export function renderVerifyText(report: YdbEncryptionVerifyReport): string[] {
  const lines = [
    `Checked rows: ${report.checkedRows}; ok: ${report.okRows}; ` +
      `issues: ${report.issues.length}; unverified (legacy): ${report.unverifiedRows}; ` +
      `complete: ${report.complete ? 'yes' : 'no'}`,
  ];
  if (report.checkpoint !== undefined) {
    lines.push(
      'Checkpoint: present in this run only; a fresh invocation starts from ' +
        'the beginning',
    );
  }
  for (const issue of report.issues) {
    lines.push(
      `  issue: ${issue.tableName} pk=${issue.pk} code=${issue.code}` +
        `${issue.detail !== undefined ? ` (${issue.detail})` : ''}`,
    );
  }
  for (const limitation of report.coverageLimitations) {
    lines.push(`  coverage: ${limitation}`);
  }
  return lines;
}

/** Human-readable `encryption:init` summary (stdout). */
export function renderInitText(
  result: YdbEncryptionInitResult,
  dryRun: boolean,
): string[] {
  const lines: string[] = [];
  lines.push(
    dryRun
      ? 'Dry run: no DDL is executed; the plan below is what would change.'
      : 'Encryption schema is ready.',
  );
  if (result.createdTables.length > 0) {
    lines.push(
      `  ${dryRun ? 'would create' : 'created'} tables: ` +
        result.createdTables.join(', '),
    );
  }
  if (result.createdColumns.length > 0) {
    for (const entry of result.createdColumns) {
      lines.push(
        `  ${dryRun ? 'would add' : 'added'} columns on ${entry.table}: ` +
          entry.columns.join(', '),
      );
    }
  }
  if (result.verifiedTables.length > 0) {
    lines.push(`  verified tables: ${result.verifiedTables.join(', ')}`);
  }
  if (
    dryRun &&
    result.createdTables.length === 0 &&
    result.createdColumns.length === 0
  ) {
    lines.push('  nothing to change');
  }
  return lines;
}

/** Human-readable result of one `job.run()` attempt (stdout). */
export function renderJobResultText(result: CliJobRunReport): string[] {
  const lines = [
    `Job ${result.jobId} (${result.kind}): ${JOB_STATE_LABELS[result.state]}; ` +
      `batches=${result.batchesProcessed} rows=${result.rowsProcessed}`,
    `  resumable: ${result.resumable ? 'yes' : 'no'}; ` +
      `checkpoint: ${result.checkpointPresent ? 'present' : 'absent'}`,
  ];
  if (result.errorCode !== undefined) {
    lines.push(`  error: ${result.errorCode}`);
  }
  if (result.verification !== undefined) {
    lines.push(
      `  verification: checked=${result.verification.checkedRows} ` +
        `ok=${result.verification.okRows} ` +
        `issues=${result.verification.issueCount}`,
    );
    for (const issue of result.verification.issues) {
      lines.push(`    ${issue.tableName} pk=${issue.pk} code=${issue.code}`);
    }
    for (const limitation of result.verification.coverageLimitations) {
      lines.push(`    coverage: ${limitation}`);
    }
  }
  return lines;
}

/** Human-readable one-line plan of a dry-run (`--dry-run`). */
export function renderPlanText(lines: readonly string[]): string[] {
  return ['Dry run: nothing is written.', ...lines];
}

/** Whether a job's completion scan found any issue. */
export function jobVerificationIssues(
  result: YdbEncryptionJobRunResult,
): number {
  return result.verification?.issues.length ?? 0;
}

/**
 * Exit code of one job attempt (contract L.5):
 *  - completed → 0, or 2 when its completion verification found issues;
 *  - pending/running → 3 (resumable/interrupted);
 *  - failed → the mapped error code, else 3 when a checkpoint exists
 *    (resumable) and 2 otherwise (verification/decryption failure).
 */
export function jobRunExitCode(result: YdbEncryptionJobRunResult): number {
  switch (result.state) {
    case 'completed':
      return jobVerificationIssues(result) > 0
        ? EXIT_ENCRYPTION_VERIFICATION
        : 0;
    case 'pending':
    case 'running':
      return EXIT_ENCRYPTION_PENDING_JOB;
    case 'failed': {
      if (result.error !== undefined) {
        return encryptionExitCodeForErrorCode(result.error.code);
      }
      return result.checkpoint !== undefined
        ? EXIT_ENCRYPTION_PENDING_JOB
        : EXIT_ENCRYPTION_VERIFICATION;
    }
    default:
      return EXIT_ENCRYPTION_ERROR;
  }
}

/** Filters a status report down to one job id (contract L.1 `--job`). */
export function filterStatusByJob(
  status: YdbEncryptionStatus,
  jobId: string,
): YdbEncryptionStatus {
  return { ...status, jobs: status.jobs.filter((job) => job.jobId === jobId) };
}

const MAX_ERROR_TEXT = 400;

/**
 * Fixed, actionable text for every recognized encryption code. A
 * `YdbEncryptionError` detail is arbitrary (it can embed row PKs, provider
 * text or filesystem paths), so it is never rendered.
 */
const ENCRYPTION_CODE_LABELS: ReadonlyMap<string, string> = new Map([
  [
    'ENCRYPTION_MODE_INVALID',
    'invalid encryption mode, provider or key-hierarchy configuration',
  ],
  [
    'ENCRYPTION_PROVIDER_ID_DUPLICATE',
    'two incompatible providers share one provider id',
  ],
  [
    'ENCRYPTION_PROVIDER_NOT_REGISTERED',
    'a referenced provider is not registered',
  ],
  [
    'ENCRYPTION_PROVIDER_INCOMPATIBLE',
    'a provider or key format is incompatible with the request',
  ],
  ['ENCRYPTION_TENANT_REQUIRED', 'a required tenant binding is missing'],
  [
    'ENCRYPTION_TENANT_AMBIGUOUS',
    'more than one tenant binding or keyspace was resolved',
  ],
  [
    'ENCRYPTION_TENANT_UNRESOLVED',
    'the tenant cannot be resolved without additional data',
  ],
  [
    'ENCRYPTION_TENANT_BINDING_MISMATCH',
    'the raw foreign key and the envelope tenant identities differ',
  ],
  [
    'ENCRYPTION_ENVELOPE_INVALID',
    'envelope parsing or consistency validation failed',
  ],
  [
    'ENCRYPTION_KEY_NOT_FOUND',
    'the referenced key or key version was not found',
  ],
  ['ENCRYPTION_KEY_DISABLED', 'the referenced key is disabled'],
  [
    'ENCRYPTION_CURRENT_KEY_DISABLED',
    'new writes require a current key that is disabled',
  ],
  [
    'ENCRYPTION_LEGACY_DISABLED',
    'legacy ciphertext exists but the legacy fallback is disabled',
  ],
  [
    'ENCRYPTION_LEGACY_PROVIDER_MISSING',
    'legacy fallback is enabled without its required provider',
  ],
  [
    'ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE',
    'a provider is still referenced by live data',
  ],
  [
    'ENCRYPTION_ROTATION_CONFLICT',
    'rotation or current-version state changed concurrently',
  ],
  [
    'ENCRYPTION_JOB_LEASE_LOST',
    'the job lease or fencing token is no longer valid',
  ],
  [
    'ENCRYPTION_JOB_STATE_INVALID',
    'the requested job transition or strategy is invalid',
  ],
  [
    'ENCRYPTION_KEY_REFERENCED',
    'the key is still referenced or an unfinished dependent job exists',
  ],
  [
    'ENCRYPTION_ESCROW_WRITE_FAILED',
    'an escrow record could not be written; the batch was not committed',
  ],
  [
    'ENCRYPTION_RECOVERY_INCOMPATIBLE',
    'the export, row, provider and binding cannot be used together',
  ],
  [
    'ENCRYPTION_CACHE_INVALID',
    'a cached raw value is invalid or has no binding column',
  ],
  [
    'ENCRYPTION_TENANT_MOVE_REQUIRED',
    'the row must be moved to the target tenant with an explicit move operation',
  ],
  [
    'CRYPTO_AUTHENTICATION_FAILED',
    'a provider reported an authentication failure',
  ],
  ['CRYPTO_KEY_NOT_FOUND', 'a provider reported the key is missing'],
  ['CRYPTO_KEY_DISABLED', 'a provider reported the key is disabled'],
  ['CRYPTO_INVALID_KEY_REFERENCE', 'a provider rejected the key reference'],
  ['CRYPTO_PROVIDER_UNAVAILABLE', 'a provider is unavailable'],
  [
    'CRYPTO_UNSUPPORTED_OPERATION',
    'a provider does not support the requested operation',
  ],
]);

/** Safe filesystem categories (a raw filesystem message is never printed). */
const SAFE_ERROR_CATEGORIES: ReadonlyMap<string, string> = new Map([
  ['EACCES', 'permission denied'],
  ['EPERM', 'permission denied'],
  ['EEXIST', 'the output file already exists'],
  ['EISDIR', 'the output path is a directory'],
  ['EMFILE', 'too many open files'],
  ['ENFILE', 'too many open files'],
  ['ENOENT', 'a required file was not found'],
  ['ENOSPC', 'no space left on device'],
  ['EROFS', 'the filesystem is read-only'],
  ['EIO', 'I/O error'],
]);

function sanitizeErrorText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_TEXT);
}

/**
 * Picks only allowlisted diagnostic text: a CLI usage message (generated by
 * this package), a fixed label for a recognized encryption code, or a known
 * filesystem category. No error detail, cause or stack is ever rendered.
 */
function describeEncryptionError(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof CliArgsError) {
      return sanitizeErrorText(current.message);
    }
    if (current instanceof YdbEncryptionError) {
      // `code` is typed but a JS caller can pass an arbitrary string. Only a
      // recognized code may be rendered; anything else falls back to the
      // generic withheld message.
      return isKnownEncryptionErrorCode(current.code)
        ? encryptionCodeText(current.code)
        : undefined;
    }
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === 'string' && isKnownEncryptionErrorCode(code)) {
      return encryptionCodeText(code);
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return undefined;
}

function encryptionCodeText(code: string): string {
  return `${code}: ${
    ENCRYPTION_CODE_LABELS.get(code) ?? 'encryption operation failed'
  }`;
}

function safeErrorCategory(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === 'string') {
      const category = SAFE_ERROR_CATEGORIES.get(code);
      if (category !== undefined) return category;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Stack-free, allowlist-only error rendering for encryption commands
 * (contract L.3): no raw causes, no stacks (even with `--verbose`), no argv.
 */
export function formatEncryptionError(
  error: unknown,
  options?: { verbose?: boolean; context?: readonly string[] },
): string {
  const lines: string[] = [];
  if (options?.verbose && options.context?.length) {
    lines.push(...options.context.map((line) => `[ydb-orm] ${line}`), '');
  }
  const described = describeEncryptionError(error);
  if (described !== undefined) {
    lines.push(described);
    return lines.join('\n');
  }
  const category = safeErrorCategory(error);
  lines.push(
    category !== undefined
      ? `Encryption command failed: ${category}.`
      : 'Encryption command failed: unexpected failure (details withheld).',
  );
  return lines.join('\n');
}
