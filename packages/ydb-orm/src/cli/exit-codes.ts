/**
 * CLI exit codes (#152).
 *
 * For `migration:check` / `migration:status` the code is determined
 * by the verification state (see migrations/migration-check.ts), so CI
 * can distinguish different "not ready" reasons from an actual command failure:
 *
 *  0 — ready: all migrations applied; schema matches if checked;
 *  1 — pending migrations exist;
 *  2 — interrupted (`state='started'`, #101) or failed (`state='failed'`,
 *      #313) migrations exist;
 *  3 — DB schema diverges from entity metadata (requires entities in config);
 *  4 — applied migration content changed (#101);
 *  5 — command execution error (connection, config, unexpected crash).
 *
 * Other commands: 0 — success/help, 1 — any error (as before).
 *
 * Encryption commands reuse 2–5 with their own meaning (spec §20.5); see the
 * EXIT_ENCRYPTION_* constants below. Migration commands are untouched.
 */

/** Ready (success or help). */
export const EXIT_OK = 0;
/** Pending migrations exist. */
export const EXIT_PENDING_MIGRATIONS = 1;
/** Interrupted (#101) or failed (#313) migrations exist. */
export const EXIT_INTERRUPTED_MIGRATIONS = 2;
/** Failed step migrations exist (#313); same code as interrupted. */
export const EXIT_FAILED_MIGRATIONS = 2;
/** DB schema diverges from entity metadata. */
export const EXIT_SCHEMA_DRIFT = 3;
/** Applied migration content changed (#101). */
export const EXIT_MODIFIED_MIGRATION = 4;
/** Command execution error (check/status); other commands — 1. */
export const EXIT_COMMAND_ERROR = 5;

/** Default exit code for errors outside check/status. */
export const DEFAULT_EXIT_CODE = 1;

/*
 * Encryption commands (spec §20.5, contract L.5) reuse codes 2–5 with a
 * different meaning than migration:check/status. Both families are kept in
 * one module on purpose: `main()` already remaps migration verification
 * failures, so the two meanings never apply to the same command.
 *
 *  0 — success, verification clean (EXIT_OK);
 *  1 — usage/config/provider/unexpected failure;
 *  2 — verification/decryption failure or schema drift;
 *  3 — pending/resumable/interrupted job;
 *  4 — lease/fencing/concurrency/key-state conflict;
 *  5 — unsafe destroy, live key references or data-loss guard.
 */

/** Usage, configuration, provider or unexpected failure. */
export const EXIT_ENCRYPTION_ERROR = 1;
/** Verification/decryption failure or schema drift. */
export const EXIT_ENCRYPTION_VERIFICATION = 2;
/** Pending, resumable or interrupted encryption job. */
export const EXIT_ENCRYPTION_PENDING_JOB = 3;
/** Lease, fencing, concurrency or key-state conflict. */
export const EXIT_ENCRYPTION_CONFLICT = 4;
/** Unsafe destroy, live key references or data-loss guard. */
export const EXIT_ENCRYPTION_UNSAFE = 5;

/**
 * Maps a `YdbEncryptionErrorCode`-shaped string to the encryption exit code
 * (contract L.5). Pending/resumable job states have no error code of their
 * own — the handler returns `EXIT_ENCRYPTION_PENDING_JOB` from the job status.
 */
export function encryptionExitCodeForErrorCode(code: string): number {
  switch (code) {
    case 'ENCRYPTION_ROTATION_CONFLICT':
    case 'ENCRYPTION_JOB_LEASE_LOST':
    case 'ENCRYPTION_PROVIDER_ID_DUPLICATE':
      return EXIT_ENCRYPTION_CONFLICT;
    case 'ENCRYPTION_ENVELOPE_INVALID':
      return EXIT_ENCRYPTION_VERIFICATION;
    case 'ENCRYPTION_KEY_REFERENCED':
      return EXIT_ENCRYPTION_UNSAFE;
    default:
      return EXIT_ENCRYPTION_ERROR;
  }
}

const EXIT_CODE_TAG = Symbol('ydb-orm.cli.exitCode');

/**
 * Tags the original error with an exit code, without wrapping it: the cause
 * chain, stack, and message remain intact (formatError prints as before).
 */
export function tagExitCode<T>(error: T, exitCode: number): T {
  if (error instanceof Error) {
    Object.assign(error, { [EXIT_CODE_TAG]: exitCode });
  }
  return error;
}

/**
 * Extracts the exit code from a tagged error (or from its cause chain);
 * unknown errors — DEFAULT_EXIT_CODE.
 */
export function exitCodeOf(error: unknown): number {
  let current: unknown = error;
  while (current instanceof Error) {
    const tagged = (current as unknown as Record<symbol, unknown>)[
      EXIT_CODE_TAG
    ];
    if (typeof tagged === 'number' && Number.isInteger(tagged) && tagged >= 0) {
      return tagged;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return DEFAULT_EXIT_CODE;
}

/**
 * Exit code of an untagged encryption-command failure (contract L.5): the
 * first recognized `code` in the cause chain decides; everything else is 1.
 */
export function encryptionExitCodeOf(error: unknown): number {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return encryptionExitCodeForErrorCode(code);
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return EXIT_ENCRYPTION_ERROR;
}
