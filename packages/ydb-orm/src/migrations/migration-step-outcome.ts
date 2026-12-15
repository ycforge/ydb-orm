/**
 * Three-way outcome classifier for migration step execution (#313).
 *
 * Deliberately separate from core/retry.ts: the retry classifier maps every
 * non-YDBError to "fatal", which is the wrong polarity for commit safety.
 *
 * - `applied` — the transaction definitely committed (success return or
 *   TransactionCompletionError with committed=true). Never compensate.
 * - `not-applied` — the failure is proven to have left no effects:
 *   explicitly whitelisted YDB status codes, CommitError with a whitelisted
 *   YDBError cause, or an ordinary user callback error after rollback.
 * - `indeterminate` — everything else: raw transport/stream/socket/session
 *   errors, unknown errors, AbortError/TimeoutError, UNDETERMINED and any
 *   unrecognized status. Never compensate; leave started markers.
 *
 * The SDK may wrap transaction failures in `Error('Transaction failed.',
 * { cause })`; classification therefore inspects the whole cause chain
 * structurally, never message text.
 */
import { CommitError, YDBError } from '@ydbjs/error';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import { TransactionCompletionError } from '@ydbjs/query/client';

export type MigrationStepOutcome = 'applied' | 'not-applied' | 'indeterminate';

/**
 * Explicit whitelist of YDB status codes that prove the statement/transaction
 * was rejected or aborted and therefore was not applied.
 */
export const NOT_APPLIED_YDB_STATUS_CODES: ReadonlySet<number> = new Set([
  StatusIds_StatusCode.ABORTED,
  StatusIds_StatusCode.OVERLOADED,
  StatusIds_StatusCode.UNAVAILABLE,
  StatusIds_StatusCode.BAD_SESSION,
  StatusIds_StatusCode.SESSION_BUSY,
  StatusIds_StatusCode.SCHEME_ERROR,
  StatusIds_StatusCode.BAD_REQUEST,
  StatusIds_StatusCode.PRECONDITION_FAILED,
  StatusIds_StatusCode.ALREADY_EXISTS,
  StatusIds_StatusCode.NOT_FOUND,
] as const);

const TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UNAVAILABLE',
  'CANCELLED',
  'DEADLINE_EXCEEDED',
  'INTERNAL',
  'UNKNOWN',
  'UNDETERMINED',
]);

const TRANSPORT_ERROR_NAME_RE =
  /(ClientError|StreamClosed|SessionAborted|Transport|Connection|Grpc|Rpc)/i;

const MAX_CAUSE_DEPTH = 16;

/** Ordered error + cause chain (cycle-safe, bounded). */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null;
    depth++
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    chain.push(current);
    if (!(current instanceof Error)) break;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return chain;
}

function isAbortOrTimeoutValue(value: unknown): boolean {
  return (
    value instanceof Error &&
    (value.name === 'AbortError' || value.name === 'TimeoutError')
  );
}

/** Structural signs of a raw gRPC/stream/socket/session transport error. */
export function isRawTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const e = error as Error & {
    code?: unknown;
    errno?: unknown;
    syscall?: unknown;
    details?: unknown;
  };
  if (typeof e.code === 'number') return true;
  if (typeof e.code === 'string') {
    const upper = e.code.toUpperCase();
    if (
      TRANSPORT_ERROR_CODES.has(upper) ||
      upper.startsWith('ERR_STREAM') ||
      upper.startsWith('ECONN')
    ) {
      return true;
    }
  }
  if (e.errno !== undefined || e.syscall !== undefined) return true;
  if (TRANSPORT_ERROR_NAME_RE.test(e.name)) return true;
  if (typeof e.details === 'string' && 'metadata' in e) return true;
  return false;
}

export function isTransactionCompletionCommitted(error: unknown): boolean {
  if (error instanceof TransactionCompletionError) {
    return (
      (error as TransactionCompletionError & { committed?: unknown })
        .committed === true
    );
  }
  return (
    error instanceof Error &&
    error.name === 'TransactionCompletionError' &&
    (error as Error & { committed?: unknown }).committed === true
  );
}

function findYdbError(chain: unknown[]): YDBError | undefined {
  return chain.find((entry): entry is YDBError => entry instanceof YDBError);
}

function classifyYdbError(error: YDBError): MigrationStepOutcome {
  return NOT_APPLIED_YDB_STATUS_CODES.has(error.code)
    ? 'not-applied'
    : 'indeterminate';
}

/**
 * Classifies a thrown step error into `applied`, `not-applied` or
 * `indeterminate`.
 *
 * `options.userCallbackError` is the exact error captured from inside the
 * user's transaction callback. The SDK may wrap it into
 * `Error('Transaction failed.', { cause })`; the wrapper's cause chain
 * identifies the proven rollback of an ordinary application error.
 */
export function classifyMigrationStepError(
  error: unknown,
  options?: { userCallbackError?: unknown },
): MigrationStepOutcome {
  const chain = causeChain(error);

  if (chain.some((entry) => isTransactionCompletionCommitted(entry))) {
    return 'applied';
  }
  if (chain.some((entry) => isAbortOrTimeoutValue(entry))) {
    return 'indeterminate';
  }
  if (chain.some((entry) => entry instanceof AggregateError)) {
    return 'indeterminate';
  }

  const commitError = chain.find(
    (entry): entry is CommitError => entry instanceof CommitError,
  );
  if (commitError) {
    const causeChainOfCommit = causeChain(commitError.cause);
    const ydbCause = findYdbError(causeChainOfCommit);
    if (ydbCause) return classifyYdbError(ydbCause);
    return 'indeterminate';
  }

  const ydbError = findYdbError(chain);
  if (ydbError) {
    return classifyYdbError(ydbError);
  }

  if (chain.some((entry) => isRawTransportError(entry))) {
    return 'indeterminate';
  }

  if (
    options &&
    'userCallbackError' in options &&
    chain.includes(options.userCallbackError)
  ) {
    return 'not-applied';
  }
  return 'indeterminate';
}

/** Convenience predicate: whether the error proves the action was applied. */
export function isAppliedStepError(error: unknown): boolean {
  return classifyMigrationStepError(error) === 'applied';
}
