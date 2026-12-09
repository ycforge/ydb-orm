/**
 * Top-level CLI failure rendering, shared by the binary and its tests.
 *
 * Encryption commands use an allowlist-only formatter (no raw causes, stacks
 * or argv); legacy commands keep the historical formatter.
 */

import { CliArgsError, formatError, type CliArgs } from './args.js';
import { isEncryptionCommand } from './command-catalog.js';
import {
  DEFAULT_EXIT_CODE,
  EXIT_COMMAND_ERROR,
  encryptionExitCodeOf,
  exitCodeOf,
} from './exit-codes.js';
import { formatEncryptionError } from './encryption-output.js';

/** Readiness-check commands: any of their failures is exit 5 (#152). */
const MIGRATION_VERIFY_COMMANDS = new Set([
  'migration:check',
  'migration:show',
  'migration:status',
]);

/** Result of rendering one top-level CLI failure. */
export interface CliFailureReport {
  exitCode: number;
  diagnostic: string;
  hint?: string;
}

/** Renders a top-level failure exactly as the binary does. */
export function cliFailure(args: CliArgs, error: unknown): CliFailureReport {
  // The exit code may carry a source marker (#152): for the verification
  // commands any execution failure (config, connection, unexpected crash)
  // is the dedicated code 5; the other commands keep the old 1.
  const code = exitCodeOf(error);
  let exitCode = code;
  if (code === DEFAULT_EXIT_CODE && args.command !== undefined) {
    // Encryption commands use their own mapping (contract L.5) and keep codes
    // 2–5 for their documented meanings; migration verification keeps code 5.
    if (MIGRATION_VERIFY_COMMANDS.has(args.command)) {
      exitCode = EXIT_COMMAND_ERROR;
    } else if (isEncryptionCommand(args.command)) {
      exitCode = encryptionExitCodeOf(error);
    }
  }
  const verbose = args.verbose === true;
  if (isEncryptionCommand(args.command)) {
    return {
      exitCode,
      diagnostic: formatEncryptionError(error, {
        verbose,
        context: [`cwd: ${process.cwd()}`, `node: ${process.version}`],
      }),
    };
  }
  return {
    exitCode,
    diagnostic: formatError(error, {
      verbose,
      // Useful environment diagnostics when verbose (#103).
      context: [
        `cwd: ${process.cwd()}`,
        `argv: ${JSON.stringify(process.argv.slice(2))}`,
        `node: ${process.version}`,
      ],
    }),
    ...(!verbose && !(error instanceof CliArgsError)
      ? { hint: '\nRun with --verbose for the full stack trace.' }
      : {}),
  };
}
