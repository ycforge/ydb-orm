/**
 * Three-way outcome classifier for migration step execution (#313).
 *
 * Deliberately separate from core/retry.ts: the retry classifier maps every
 * non-YDBError to "fatal", which is the wrong polarity for commit safety.
 *
 * - `applied` — THIS step's transaction definitely committed: the SDK threw
 *   its own top-level TransactionCompletionError(committed=true) from the
 *   completion/close phase after a successful callback and commit. Never
 *   compensate.
 * - `not-applied` — the failure is proven to have left no effects:
 *   explicitly whitelisted YDB status codes, CommitError with a whitelisted
 *   YDBError cause, or an ordinary user callback error after rollback.
 * - `indeterminate` — everything else: raw transport/stream/socket/session
 *   errors, unknown errors, AbortError/TimeoutError, UNDETERMINED and any
 *   unrecognized status. Never compensate; leave started markers.
 *
 * The SDK's transaction() wrapper wraps non-retryable callback failures as
 * `Error('Transaction failed.', { cause: callbackError })` after rollback.
 * Origin is established from the captured callback error identity (direct
 * rejection or direct SDK wrapper cause), never by scanning arbitrary user
 * cause chains. In particular, a user callback that throws an arbitrary
 * object named TransactionCompletionError with committed=true is a normal
 * not-applied callback failure: it is wrapped by the SDK and the transaction
 * rolls back. Only a top-level SDK-owned TransactionCompletionError can mean
 * this step's transaction committed.
 */
import { CommitError, YDBError } from '@ydbjs/error';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import { TransactionCompletionError } from '@ydbjs/query/client';

export type MigrationStepOutcome = 'applied' | 'not-applied' | 'indeterminate';

/**
 * Explicit whitelist of YDB status codes that prove the statement/transaction
 * was rejected or aborted and therefore not applied.
 *
 * Phase justification:
 *  - DDL step: it runs as ONE statement outside an ORM transaction. The
 *    listed statuses are deterministic request/schema/precondition
 *    rejections or explicit server aborts, so the single DDL statement was
 *    not applied (YDB DDL statements are not transactional across multiple
 *    statements, but an individual rejected/aborted statement has no effect;
 *    the step is still single-statement by the ddl() scanner contract or
 *    `force` operator responsibility).
 *  - DML/TX step: it runs inside one serializableReadWrite transaction with
 *    auto-commit. For errors from the callback/body, YDB rejected or aborted
 *    the statement/transaction and the SDK rolled the transaction back; the
 *    failed step-success row in the same transaction is rolled back with it.
 *    For CommitError, its cause is inspected: only a whitelisted YDBError
 *    cause proves the commit RPC was explicitly rejected (not committed).
 *    Raw transport errors during commit are NOT whitelisted and stay
 *    indeterminate.
 *
 * Why each code is safe:
 *  - ABORTED: server aborted the transaction/statement; SDK rolls back (or
 *    commit was rejected with ABORTED).
 *  - OVERLOADED / UNAVAILABLE / BAD_SESSION / SESSION_BUSY: request rejected
 *    at session/server admission before execution (server guarantee); some
 *    are SDK-retryable, but after the final rejection no effects remain.
 *  - SCHEME_ERROR / BAD_REQUEST: schema/request validation rejected the
 *    statement before execution (e.g. missing table/column, malformed SQL).
 *  - PRECONDITION_FAILED / ALREADY_EXISTS / NOT_FOUND: deterministic
 *    DDL/DML rejection with no partial effects.
 * Deliberately NOT whitelisted (indeterminate): UNDETERMINED (commit outcome
 * unknown), TIMEOUT/CANCELLED (cancellation may race with server execution /
 * commit), SESSION_EXPIRED/INTERNAL_ERROR/GENERIC_ERROR/UNSUPPORTED/
 * EXTERNAL_ERROR (may be raised after partial execution or by transport),
 * and every unrecognized code/error. Unknown defaults to indeterminate.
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

/**
 * True only for a top-level TransactionCompletionError(committed=true):
 * the form emitted by the SDK transaction wrapper after this transaction
 * committed but a completion/close hook failed. Never applied to nested
 * causes of arbitrary errors.
 */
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

function findCommitError(chain: unknown[]): CommitError | undefined {
  return chain.find(
    (entry): entry is CommitError => entry instanceof CommitError,
  );
}

function classifyYdbError(error: YDBError): MigrationStepOutcome {
  return NOT_APPLIED_YDB_STATUS_CODES.has(error.code)
    ? 'not-applied'
    : 'indeterminate';
}

/**
 * Shared structural classification without ever returning `applied`:
 * used for callback failures and for rejections not proven to originate
 * from this transaction's completion phase.
 */
function classifyWithoutApplied(error: unknown): MigrationStepOutcome {
  const chain = causeChain(error);
  if (chain.some((entry) => isAbortOrTimeoutValue(entry))) {
    return 'indeterminate';
  }
  if (chain.some((entry) => entry instanceof AggregateError)) {
    return 'indeterminate';
  }
  const commitError = findCommitError(chain);
  if (commitError) {
    const ydbCause = findYdbError(causeChain(commitError.cause));
    return ydbCause ? classifyYdbError(ydbCause) : 'indeterminate';
  }
  const ydbError = findYdbError(chain);
  if (ydbError) {
    return classifyYdbError(ydbError);
  }
  if (chain.some((entry) => isRawTransportError(entry))) {
    return 'indeterminate';
  }
  return 'indeterminate';
}

/**
 * Classification of an error thrown BY the user callback after the SDK
 * rolled the transaction back. It can never be `applied`; an ordinary
 * application error is `not-applied`, while abort/timeout/YDB/transport
 * signals keep their conservative classification.
 */
function classifyCallbackFailure(callbackError: unknown): MigrationStepOutcome {
  const chain = causeChain(callbackError);
  if (chain.some((entry) => isAbortOrTimeoutValue(entry))) {
    return 'indeterminate';
  }
  if (chain.some((entry) => entry instanceof AggregateError)) {
    return 'indeterminate';
  }
  const commitError = findCommitError(chain);
  if (commitError) {
    const ydbCause = findYdbError(causeChain(commitError.cause));
    return ydbCause ? classifyYdbError(ydbCause) : 'indeterminate';
  }
  const ydbError = findYdbError(chain);
  if (ydbError) {
    return classifyYdbError(ydbError);
  }
  if (chain.some((entry) => isRawTransportError(entry))) {
    return 'indeterminate';
  }
  // Ordinary callback/application error after successful rollback —
  // including user-thrown lookalikes of TransactionCompletionError.
  return 'not-applied';
}

/**
 * Whether `error` is the rejection produced from the captured callback error:
 * either the callback error itself (SDK retryable path) or the SDK's direct
 * `Error('Transaction failed.', { cause: callbackError })` wrapper.
 */
function isCallbackOrigin(
  error: unknown,
  hasCallbackError: boolean,
  callbackError: unknown,
): boolean {
  if (!hasCallbackError) return false;
  if (error === callbackError) return true;
  return (
    error instanceof Error &&
    error.cause === callbackError &&
    !(error instanceof TransactionCompletionError)
  );
}

/**
 * Classifies a thrown step error into `applied`, `not-applied` or
 * `indeterminate`.
 *
 * `options.userCallbackError` must be present (own property) when the error
 * originated in the user's transaction callback. The runner records the
 * exact callback error captured inside the transaction callback and resets
 * it on every SDK retry attempt.
 */
export function classifyMigrationStepError(
  error: unknown,
  options?: {
    userCallbackError?: unknown;
    /**
     * Whether a top-level TransactionCompletionError(committed=true) may be
     * classified as `applied` (only for transactional DML steps). DDL steps
     * run outside any ORM transaction, so completion errors are never
     * evidence that the DDL was applied (`allowApplied: false`).
     */
    allowApplied?: boolean;
  },
): MigrationStepOutcome {
  const hasCallbackError =
    options !== undefined && 'userCallbackError' in options;
  if (hasCallbackError) {
    if (isCallbackOrigin(error, true, options.userCallbackError)) {
      return classifyCallbackFailure(options.userCallbackError);
    }
    // Callback failed, but rejection is not the expected SDK-derived
    // callback error (e.g. rollback cleanup AggregateError): never applied.
    return classifyWithoutApplied(error);
  }

  // Only the top-level SDK-owned completion error after a successful
  // callback+commit proves the step's transaction committed.
  if (
    options?.allowApplied !== false &&
    isTransactionCompletionCommitted(error)
  ) {
    return 'applied';
  }
  return classifyWithoutApplied(error);
}

/** Convenience predicate: whether the error proves the action was applied. */
export function isAppliedStepError(error: unknown): boolean {
  return classifyMigrationStepError(error) === 'applied';
}
