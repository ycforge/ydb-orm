/**
 * CLI command-line argument parsing (#103).
 *
 * Unknown flags used to be silently treated as positional arguments
 * (`migration:create --nme foo` created a migration named "--nme"), and a
 * `--config`/`--dir` without a value quietly fell back to defaults/env.
 * Parsing is now strict: an unknown flag or an empty value is an error.
 *
 * Encryption flags (contract L.2) are validated at parse time: batch size,
 * strategy, job state, provider id, TEK version and canonical JSON/PK tuples.
 * Required/conflicting combinations are checked against `command-catalog.ts`.
 */

import {
  canonicalJson,
  parseCanonicalJson,
} from '../encryption/envelope/canonical-json.js';
import type { CanonicalJsonValue } from '../encryption/envelope/canonical-json.js';
import {
  isEncryptionCommand,
  validateCommandFlags,
} from './command-catalog.js';

/** Argument-parsing error — printed without a stack trace but with a hint. */
export class CliArgsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgsError';
  }
}

/** TEK rotation strategies accepted by `--strategy` (spec §16.4). */
export const ENCRYPTION_STRATEGIES = ['rewrap-eek', 'reencrypt-data'] as const;

export type CliEncryptionStrategy = (typeof ENCRYPTION_STRATEGIES)[number];

/** Job states accepted by `--state` (contract A.14). */
export const CLI_JOB_STATES = [
  'pending',
  'running',
  'completed',
  'failed',
] as const;

export type CliJobState = (typeof CLI_JOB_STATES)[number];

/** Bounds of `--batch-size` (contract L.2). */
export const BATCH_SIZE_MIN = 1;
export const BATCH_SIZE_MAX = 10000;

/**
 * Canonical tenant identity accepted by `--tenant`/`--from-tenant`/`--to-tenant`.
 * Structurally identical to `YdbTenantIdentity` (contract A.14) without
 * importing the job-engine module.
 */
export interface CliTenantIdentity {
  name: string;
  primaryKeyValue: string;
}

/** Parsed CLI arguments. */
export interface CliArgs {
  command?: string;
  positional?: string;
  config?: string;
  dir?: string;
  output?: string;
  json?: boolean;
  asApplied?: boolean;
  asReverted?: boolean;
  verbose?: boolean;
  help?: boolean;
  // Encryption flags (contract L.2; command table L.1).
  keyspace?: string;
  tenant?: CliTenantIdentity;
  tenantsFile?: string;
  entity?: string;
  /** Canonical `pk:v1` tuple text (normalized at parse time). */
  pk?: string;
  job?: string;
  strategy?: CliEncryptionStrategy;
  batchSize?: number;
  dryRun?: boolean;
  rewrapProvider?: string;
  force?: boolean;
  confirm?: string;
  fromEntity?: string;
  fromTenant?: CliTenantIdentity;
  toTenant?: CliTenantIdentity;
  tekVersion?: string;
  tekId?: string;
  state?: CliJobState;
}

/** Flags that take a value (arity 1). */
const VALUE_FLAGS = new Set<string>([
  '--config',
  '--dir',
  '--output',
  '--keyspace',
  '--tenant',
  '--tenants-file',
  '--entity',
  '--pk',
  '--job',
  '--strategy',
  '--batch-size',
  '--rewrap-provider',
  '--confirm',
  '--from-entity',
  '--from-tenant',
  '--to-tenant',
  '--tek-version',
  '--tek-id',
  '--state',
]);

/** Boolean flags (arity 0). */
const BOOLEAN_FLAGS = new Set<string>([
  '--json',
  '--dry-run',
  '--force',
  '--as-applied',
  '--as-reverted',
  '--verbose',
  '--help',
  '-h',
]);

/** Provider id format shared with key references (contract A.4). */
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Positive decimal TEK version (contract A.4). */
const TEK_VERSION_PATTERN = /^[1-9][0-9]*$/;

function isFlagLike(token: string): boolean {
  return token.startsWith('-') && token !== '-';
}

function requireValue(flag: string, value?: string): string {
  if (value === undefined || value.trim() === '') {
    throw new CliArgsError(
      `Option ${flag} requires a non-empty value ` +
        `(example: ydb-orm migration:run ${flag} ./migrations).`,
    );
  }
  return value;
}

function parseBatchSize(flag: string, raw: string): number {
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) {
    throw new CliArgsError(
      `Option ${flag} must be an integer between ${BATCH_SIZE_MIN} and ` +
        `${BATCH_SIZE_MAX}.`,
    );
  }
  const value = Number(text);
  if (
    !Number.isSafeInteger(value) ||
    value < BATCH_SIZE_MIN ||
    value > BATCH_SIZE_MAX
  ) {
    throw new CliArgsError(
      `Option ${flag} must be an integer between ${BATCH_SIZE_MIN} and ` +
        `${BATCH_SIZE_MAX}.`,
    );
  }
  return value;
}

function parseStrategy(flag: string, raw: string): CliEncryptionStrategy {
  if (!(ENCRYPTION_STRATEGIES as readonly string[]).includes(raw)) {
    throw new CliArgsError(
      `Option ${flag} must be one of: ${ENCRYPTION_STRATEGIES.join(', ')}.`,
    );
  }
  return raw as CliEncryptionStrategy;
}

function parseJobState(flag: string, raw: string): CliJobState {
  if (!(CLI_JOB_STATES as readonly string[]).includes(raw)) {
    throw new CliArgsError(
      `Option ${flag} must be one of: ${CLI_JOB_STATES.join(', ')}.`,
    );
  }
  return raw as CliJobState;
}

function parseTekVersion(flag: string, raw: string): string {
  if (!TEK_VERSION_PATTERN.test(raw)) {
    throw new CliArgsError(
      `Option ${flag} must be a positive decimal integer (for example 2).`,
    );
  }
  return raw;
}

function parseProviderId(flag: string, raw: string): string {
  if (!PROVIDER_ID_PATTERN.test(raw)) {
    throw new CliArgsError(
      `Option ${flag} must be a provider id (letters, digits, ".", "_", ":" or "-").`,
    );
  }
  return raw;
}

/**
 * Parses a JSON value with the canonical parser (duplicate keys, trailing
 * garbage and out-of-range nesting are rejected). The original text is never
 * echoed: tenant identities and PKs may contain business identifiers.
 */
function parseJsonStrict(flag: string): (raw: string) => unknown {
  return (raw: string) => {
    try {
      return parseCanonicalJson(raw.trim());
    } catch {
      throw new CliArgsError(
        `Option ${flag} requires valid canonical JSON ` +
          `(no duplicate keys or trailing garbage).`,
      );
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates the canonical `pk:v1` tuple shape and returns its canonical text
 * (normalized: no insignificant whitespace, stable key order).
 */
function parsePkTuple(flag: string, raw: string): string {
  const parsed = parseJsonStrict(flag)(raw);

  const fail = (): never => {
    throw new CliArgsError(
      `Option ${flag} must be a canonical pk:v1 JSON tuple ` +
        `(for example ["pk:v1",[["id","Uuid","..."]]]).`,
    );
  };

  if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== 'pk:v1') {
    return fail();
  }
  const components = parsed[1];
  if (!Array.isArray(components) || components.length === 0) {
    return fail();
  }
  for (const component of components) {
    if (
      !Array.isArray(component) ||
      component.length !== 3 ||
      typeof component[0] !== 'string' ||
      component[0] === '' ||
      typeof component[1] !== 'string' ||
      component[1] === '' ||
      typeof component[2] !== 'string'
    ) {
      return fail();
    }
  }
  return canonicalJson(parsed as CanonicalJsonValue);
}

/** Validates a tenant identity object: `{ name, primaryKeyValue }` only. */
function parseTenantIdentity(flag: string, raw: string): CliTenantIdentity {
  const parsed = parseJsonStrict(flag)(raw);

  const fail = (): never => {
    throw new CliArgsError(
      `Option ${flag} must be a canonical tenant identity JSON object: ` +
        `{"name":string,"primaryKeyValue":"pk:v1-..."}.`,
    );
  };

  if (!isRecord(parsed)) return fail();
  const keys = Object.keys(parsed).sort();
  if (
    keys.length !== 2 ||
    keys[0] !== 'name' ||
    keys[1] !== 'primaryKeyValue'
  ) {
    return fail();
  }
  const { name, primaryKeyValue } = parsed;
  if (typeof name !== 'string' || name.trim() === '') return fail();
  if (typeof primaryKeyValue !== 'string' || primaryKeyValue.trim() === '') {
    return fail();
  }
  return {
    name,
    primaryKeyValue: parsePkTuple(`${flag}.primaryKeyValue`, primaryKeyValue),
  };
}

/** Assigns a parsed value-flag to the result object. */
function assignValueFlag(result: CliArgs, flag: string, raw: string): void {
  switch (flag) {
    case '--config':
      result.config = requireValue(flag, raw);
      return;
    case '--dir':
      result.dir = requireValue(flag, raw);
      return;
    case '--output':
      result.output = requireValue(flag, raw);
      return;
    case '--keyspace':
      result.keyspace = requireValue(flag, raw);
      return;
    case '--tenant':
      result.tenant = parseTenantIdentity(flag, requireValue(flag, raw));
      return;
    case '--tenants-file':
      result.tenantsFile = requireValue(flag, raw);
      return;
    case '--entity':
      result.entity = requireValue(flag, raw);
      return;
    case '--pk':
      result.pk = parsePkTuple(flag, requireValue(flag, raw));
      return;
    case '--job':
      result.job = requireValue(flag, raw);
      return;
    case '--strategy':
      result.strategy = parseStrategy(flag, requireValue(flag, raw));
      return;
    case '--batch-size':
      result.batchSize = parseBatchSize(flag, requireValue(flag, raw));
      return;
    case '--rewrap-provider':
      result.rewrapProvider = parseProviderId(flag, requireValue(flag, raw));
      return;
    case '--confirm':
      result.confirm = requireValue(flag, raw);
      return;
    case '--from-entity':
      result.fromEntity = requireValue(flag, raw);
      return;
    case '--from-tenant':
      result.fromTenant = parseTenantIdentity(flag, requireValue(flag, raw));
      return;
    case '--to-tenant':
      result.toTenant = parseTenantIdentity(flag, requireValue(flag, raw));
      return;
    case '--tek-version':
      result.tekVersion = parseTekVersion(flag, requireValue(flag, raw));
      return;
    case '--tek-id':
      result.tekId = requireValue(flag, raw);
      return;
    case '--state':
      result.state = parseJobState(flag, requireValue(flag, raw));
      return;
    default:
      throw new CliArgsError(`Unknown option: ${flag}.`);
  }
}

/** Parsed-field → flag mapping used for catalog combination validation. */
const ARG_FLAG_ENTRIES: readonly (readonly [keyof CliArgs, string])[] = [
  ['config', '--config'],
  ['dir', '--dir'],
  ['output', '--output'],
  ['json', '--json'],
  ['asApplied', '--as-applied'],
  ['asReverted', '--as-reverted'],
  ['verbose', '--verbose'],
  ['help', '--help'],
  ['keyspace', '--keyspace'],
  ['tenant', '--tenant'],
  ['tenantsFile', '--tenants-file'],
  ['entity', '--entity'],
  ['pk', '--pk'],
  ['job', '--job'],
  ['strategy', '--strategy'],
  ['batchSize', '--batch-size'],
  ['dryRun', '--dry-run'],
  ['rewrapProvider', '--rewrap-provider'],
  ['force', '--force'],
  ['confirm', '--confirm'],
  ['fromEntity', '--from-entity'],
  ['fromTenant', '--from-tenant'],
  ['toTenant', '--to-tenant'],
  ['tekVersion', '--tek-version'],
  ['tekId', '--tek-id'],
  ['state', '--state'],
];

/** Flags present in parsed arguments (false/undefined are absent). */
export function flagsOfArgs(args: CliArgs): string[] {
  const flags: string[] = [];
  for (const [key, flag] of ARG_FLAG_ENTRIES) {
    const value = args[key];
    if (value !== undefined && value !== false) flags.push(flag);
  }
  return flags;
}

/**
 * Validates required/conflicting flag combinations for encryption commands
 * against `command-catalog.ts`. Non-encryption commands and `--help` are
 * exempt. Throws the first aggregated `CliArgsError`.
 */
export function validateParsedArgs(args: CliArgs): void {
  if (!args.command || args.help || !isEncryptionCommand(args.command)) {
    return;
  }
  const issues = validateCommandFlags(args.command, flagsOfArgs(args));
  if (issues.length > 0) {
    throw new CliArgsError(issues.map((issue) => issue.message).join(' '));
  }
}

/**
 * Strictly parses argv:
 *  - an unknown flag (`--nme`, `-x`) is an error, not a positional argument;
 *  - `--config`/`--dir`/`--output` with no value, an empty string, or the next
 *    flag in place of a value is an error, not a silent default;
 *  - `--flag=value` syntax is supported;
 *  - more than one positional argument after the command is an error —
 *    extra arguments are no longer silently ignored.
 */
export function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {};
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (!isFlagLike(token)) {
      rest.push(token);
      continue;
    }

    let flag = token;
    let inlineValue: string | undefined;
    const eqIndex = token.indexOf('=');
    if (eqIndex > 0) {
      flag = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    if (VALUE_FLAGS.has(flag)) {
      if (inlineValue === undefined) {
        const next = argv[i + 1];
        // A following flag instead of a value is almost certainly a typo:
        // `--config --dir x` must not turn into config="--dir".
        if (next === undefined || isFlagLike(next)) {
          throw new CliArgsError(
            `Option ${flag} requires a non-empty value ` +
              `(example: ydb-orm migration:run ${flag} ./migrations).`,
          );
        }
        assignValueFlag(result, flag, next);
        i++;
        continue;
      }
      assignValueFlag(result, flag, inlineValue);
      continue;
    }

    if (BOOLEAN_FLAGS.has(flag)) {
      switch (flag) {
        case '--json':
          result.json = true;
          break;
        case '--dry-run':
          result.dryRun = true;
          break;
        case '--force':
          result.force = true;
          break;
        case '--as-applied':
          result.asApplied = true;
          break;
        case '--as-reverted':
          result.asReverted = true;
          break;
        case '--verbose':
          result.verbose = true;
          break;
        case '--help':
        case '-h':
          result.help = true;
          break;
      }
      continue;
    }

    throw new CliArgsError(
      `Unknown option: ${flag}. ` +
        "Run 'ydb-orm --help' to list available options.",
    );
  }

  if (rest.length > 2) {
    throw new CliArgsError(
      `Unexpected extra argument(s): ${rest.slice(2).join(', ')}.`,
    );
  }
  [result.command, result.positional] = rest;
  validateParsedArgs(result);
  return result;
}

interface ErrorWithCause {
  message: string;
  stack?: string;
  cause?: unknown;
}

function errorChain(error: unknown): ErrorWithCause[] {
  const chain: ErrorWithCause[] = [];
  let current = error;
  while (current instanceof Error && chain.length < 10) {
    chain.push(current);
    current = (current as ErrorWithCause).cause;
  }
  return chain;
}

/**
 * Formats an error for stderr output (#103):
 *  - by default — the message and the cause chain ("Caused by: ...");
 *  - with verbose — context lines first, then the full stack of every link
 *    in the chain.
 * Previously only error.message was printed — the stack and the cause were lost.
 */
export function formatError(
  error: unknown,
  options?: { verbose?: boolean; context?: string[] },
): string {
  const lines: string[] = [];

  if (options?.verbose && options.context?.length) {
    lines.push(...options.context.map((line) => `[ydb-orm] ${line}`), '');
  }

  if (!(error instanceof Error)) {
    lines.push(`Unexpected error: ${String(error)}`);
    return lines.join('\n');
  }

  const chain = errorChain(error);
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const prefix = i === 0 ? '' : 'Caused by: ';
    if (options?.verbose && entry.stack) {
      lines.push(prefix + entry.stack);
    } else if (i === 0) {
      lines.push(entry.message);
    } else {
      lines.push(`${prefix}${entry.message}`);
    }
  }

  return lines.join('\n');
}
