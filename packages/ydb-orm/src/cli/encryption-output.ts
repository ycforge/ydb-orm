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

const JOB_STATE_LABELS: Record<YdbEncryptionJobState, string> = {
  pending: 'pending (not started; resumable)',
  running: 'running (lease held by a worker)',
  completed: 'completed',
  failed: 'failed (interrupted; resumable from the checkpoint)',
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

/** Appends one verification report to another (resumable scans). */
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
    lines.push(`Resume checkpoint: ${report.checkpoint}`);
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
export function renderJobResultText(
  result: YdbEncryptionJobRunResult,
): string[] {
  const lines = [
    `Job ${result.jobId} (${result.kind}): ${JOB_STATE_LABELS[result.state]}; ` +
      `batches=${result.batchesProcessed} rows=${result.rowsProcessed}`,
  ];
  if (result.checkpoint !== undefined) {
    lines.push(`  checkpoint: ${result.checkpoint}`);
  }
  if (result.error !== undefined) {
    lines.push(`  error: ${result.error.code}`);
  }
  if (result.verification !== undefined) {
    lines.push(
      `  verification: checked=${result.verification.checkedRows} ` +
        `ok=${result.verification.okRows} ` +
        `issues=${result.verification.issues.length}`,
    );
    for (const issue of result.verification.issues) {
      lines.push(
        `    ${issue.tableName} pk=${issue.pk} code=${issue.code}` +
          `${issue.detail !== undefined ? ` (${issue.detail})` : ''}`,
      );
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
