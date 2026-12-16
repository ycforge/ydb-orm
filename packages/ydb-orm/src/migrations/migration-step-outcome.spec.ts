import { describe, expect, it } from '@jest/globals';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import {
  abortedSignalError,
  commitError,
  grpcClientError,
  sessionAbortedError,
  socketError,
  streamClosedError,
  timeoutError,
  transactionCompletionError,
  ydbStatusError,
} from '../../test/helpers/ydb-responses.js';
import {
  NOT_APPLIED_YDB_STATUS_CODES,
  classifyMigrationStepError,
} from './migration-step-outcome.js';

describe('migration step outcome classifier (#313)', () => {
  it('whitelists the explicit not-applied YDB status codes', () => {
    const expected = [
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
    ];
    expect(NOT_APPLIED_YDB_STATUS_CODES.size).toBe(expected.length);
    for (const code of expected) {
      expect(NOT_APPLIED_YDB_STATUS_CODES.has(code)).toBe(true);
      expect(classifyMigrationStepError(ydbStatusError(code))).toBe(
        'not-applied',
      );
    }
  });

  it('treats non-whitelisted YDB statuses (incl. UNDETERMINED) as indeterminate', () => {
    for (const code of [
      StatusIds_StatusCode.UNDETERMINED,
      StatusIds_StatusCode.TIMEOUT,
      StatusIds_StatusCode.CANCELLED,
      StatusIds_StatusCode.SESSION_EXPIRED,
      StatusIds_StatusCode.INTERNAL_ERROR,
      StatusIds_StatusCode.GENERIC_ERROR,
      StatusIds_StatusCode.UNSUPPORTED,
      StatusIds_StatusCode.EXTERNAL_ERROR,
      StatusIds_StatusCode.SUCCESS,
    ]) {
      expect(classifyMigrationStepError(ydbStatusError(code))).toBe(
        'indeterminate',
      );
    }
  });

  it('CommitError with whitelisted YDBError cause is not-applied, otherwise indeterminate', () => {
    expect(
      classifyMigrationStepError(
        commitError(ydbStatusError(StatusIds_StatusCode.UNAVAILABLE)),
      ),
    ).toBe('not-applied');
    expect(
      classifyMigrationStepError(
        commitError(ydbStatusError(StatusIds_StatusCode.PRECONDITION_FAILED)),
      ),
    ).toBe('not-applied');
    expect(
      classifyMigrationStepError(
        commitError(ydbStatusError(StatusIds_StatusCode.UNDETERMINED)),
      ),
    ).toBe('indeterminate');
    expect(classifyMigrationStepError(commitError(grpcClientError()))).toBe(
      'indeterminate',
    );
    expect(classifyMigrationStepError(commitError(new Error('plain')))).toBe(
      'indeterminate',
    );
  });

  it('TransactionCompletionError(committed=true) is applied', () => {
    expect(classifyMigrationStepError(transactionCompletionError())).toBe(
      'applied',
    );
  });

  it('plain user callback error after rollback is not-applied (incl. SDK wrapper)', () => {
    const boom = new Error('user callback failed');
    expect(classifyMigrationStepError(boom, { userCallbackError: boom })).toBe(
      'not-applied',
    );
    const wrapped = new Error('Transaction failed.', { cause: boom });
    expect(
      classifyMigrationStepError(wrapped, { userCallbackError: boom }),
    ).toBe('not-applied');
    // A different error than the callback error is not proven not-applied.
    expect(classifyMigrationStepError(boom, {})).toBe('indeterminate');
    expect(classifyMigrationStepError(boom)).toBe('indeterminate');
  });

  it('user callback throwing TransactionCompletionError committed=true is not-applied', () => {
    const realCompletion = transactionCompletionError();
    expect(
      classifyMigrationStepError(realCompletion, {
        userCallbackError: realCompletion,
      }),
    ).toBe('not-applied');
    const wrappedReal = new Error('Transaction failed.', {
      cause: realCompletion,
    });
    expect(
      classifyMigrationStepError(wrappedReal, {
        userCallbackError: realCompletion,
      }),
    ).toBe('not-applied');

    const fakeCompletion = Object.assign(
      new Error('Transaction committed, but its completion hook failed.'),
      { name: 'TransactionCompletionError', committed: true },
    );
    expect(
      classifyMigrationStepError(fakeCompletion, {
        userCallbackError: fakeCompletion,
      }),
    ).toBe('not-applied');
    const wrappedFake = new Error('Transaction failed.', {
      cause: fakeCompletion,
    });
    expect(
      classifyMigrationStepError(wrappedFake, {
        userCallbackError: fakeCompletion,
      }),
    ).toBe('not-applied');
    // Callback failed but the rejection is not derived from the callback
    // error: never applied (fail closed).
    expect(
      classifyMigrationStepError(new Error('unrelated failure'), {
        userCallbackError: fakeCompletion,
      }),
    ).toBe('indeterminate');
    // Completion-looking nested cause in a non-callback error is not applied.
    expect(
      classifyMigrationStepError(new Error('outer', { cause: fakeCompletion })),
    ).toBe('indeterminate');
  });

  it('completion error is applied only at the top level; nested completion causes are not', () => {
    const completion = transactionCompletionError();
    expect(classifyMigrationStepError(completion)).toBe('applied');
    // DDL has no transaction completion phase: allowApplied:false refuses it.
    expect(
      classifyMigrationStepError(completion, { allowApplied: false }),
    ).toBe('indeterminate');
    expect(
      classifyMigrationStepError(
        ydbStatusError(StatusIds_StatusCode.SCHEME_ERROR),
        { allowApplied: false },
      ),
    ).toBe('not-applied');
    expect(
      classifyMigrationStepError(
        new Error('Transaction failed.', { cause: completion }),
      ),
    ).toBe('indeterminate');
    expect(
      classifyMigrationStepError(
        new Error('Transaction failed.', {
          cause: commitError(ydbStatusError(StatusIds_StatusCode.UNAVAILABLE)),
        }),
      ),
    ).toBe('not-applied');
    expect(
      classifyMigrationStepError(
        new Error('Transaction failed.', {
          cause: ydbStatusError(StatusIds_StatusCode.UNDETERMINED),
        }),
      ),
    ).toBe('indeterminate');
  });

  it('raw transport/socket/stream/session errors stay indeterminate even from a callback', () => {
    const raw = [
      grpcClientError(),
      streamClosedError(new Error('underlying')),
      socketError('ECONNRESET'),
      sessionAbortedError('session aborted'),
      Object.assign(new Error('raw status'), { code: 'UNAVAILABLE' }),
    ];
    for (const error of raw) {
      expect(classifyMigrationStepError(error)).toBe('indeterminate');
      expect(
        classifyMigrationStepError(error, { userCallbackError: error }),
      ).toBe('indeterminate');
    }
  });

  it('AbortError / TimeoutError are indeterminate even from a callback', () => {
    for (const error of [abortedSignalError(), timeoutError()]) {
      expect(
        classifyMigrationStepError(error, { userCallbackError: error }),
      ).toBe('indeterminate');
    }
    const wrapped = new Error('wrapped', { cause: abortedSignalError() });
    expect(classifyMigrationStepError(wrapped)).toBe('indeterminate');
  });

  it('unknown errors default to indeterminate', () => {
    expect(classifyMigrationStepError(new Error('unknown'))).toBe(
      'indeterminate',
    );
    expect(classifyMigrationStepError('string failure')).toBe('indeterminate');
    expect(classifyMigrationStepError(null)).toBe('indeterminate');
  });
});
