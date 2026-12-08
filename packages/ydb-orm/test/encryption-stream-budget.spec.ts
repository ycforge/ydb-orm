import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_STREAM_IDENTITY_BUDGET,
  assertStreamIdentityBudget,
} from '../src/encryption/runtime/ydb-encryption-manager.js';

describe('assertStreamIdentityBudget', () => {
  it('accepts sizes below the budget', () => {
    expect(() => assertStreamIdentityBudget(0, 1)).not.toThrow();
    expect(() => assertStreamIdentityBudget(99_999, 100_000)).not.toThrow();
  });

  it('fails closed at the budget with an actionable message', () => {
    expect(() => assertStreamIdentityBudget(2, 2)).toThrow(
      /exceeded the 2-identity duplicate-tracking budget/,
    );
  });

  it('documents the default bounded budget', () => {
    expect(DEFAULT_STREAM_IDENTITY_BUDGET).toBe(100_000);
  });
});
