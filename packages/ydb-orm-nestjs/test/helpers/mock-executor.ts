import { jest } from '@jest/globals';
import type { YdbExecutor } from '@ycforge/ydb-orm';

export interface RecordedQuery {
  sql: string;
  params: Record<string, unknown>;
}

export interface MockExecutor {
  executor: YdbExecutor;
  /** All executed queries (SQL + params). */
  queries: RecordedQuery[];
  /**
   * Options of every transaction(options) call (#98): isolation/signal/
   * idempotent, etc. — to verify option forwarding into the SDK.
   */
  transactionOptions: Array<Record<string, unknown>>;
}

/**
 * YdbExecutor mock: records SQL and params, resolves with predefined rows.
 * transaction().execute(fn) invokes fn with the same mock as trx.
 * No network — used in NestJS integration tests via overrideProvider.
 *
 * options.sequential — every query gets its OWN result sets
 * (rows[0] — first query, rows[1] — second, etc.; the last element
 * is reused for extra queries). By default all queries get
 * the same result-set array.
 */
export function createMockExecutor(
  rows: any[][] = [[]],
  options?: { sequential?: boolean },
): MockExecutor {
  const queries: RecordedQuery[] = [];
  const transactionOptions: Array<Record<string, unknown>> = [];
  let callIndex = 0;

  const executor: any = jest.fn((strings: TemplateStringsArray) => {
    const recorded: RecordedQuery = { sql: strings[0], params: {} };
    queries.push(recorded);

    const resultRows = options?.sequential
      ? (rows[Math.min(callIndex++, rows.length - 1)] ?? [])
      : rows;

    const query: any = {
      parameter(name: string, value: unknown) {
        recorded.params[name] = value;
        return query;
      },
      timeout() {
        return query;
      },
      signal() {
        return query;
      },
      cancel() {
        return query;
      },
      then(onFulfilled: any, onRejected: any) {
        return Promise.resolve(resultRows).then(onFulfilled, onRejected);
      },
    };
    return query;
  });

  executor.transaction = (options?: Record<string, unknown>) => {
    transactionOptions.push(options ?? {});
    return {
      execute: async (fn: (trx: YdbExecutor) => Promise<unknown>) =>
        fn(executor as YdbExecutor),
    };
  };

  return { executor: executor as YdbExecutor, queries, transactionOptions };
}
