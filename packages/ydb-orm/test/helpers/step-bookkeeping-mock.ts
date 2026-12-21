import type { YdbExecutor, YdbTransactionOptions } from '../../src/index.js';
import { resolveMigrationTableNames } from '../../src/migrations/migration-table-names.js';

/**
 * In-memory stateful mock for micro-step migration runner tests (#313).
 *
 * Models the main bookkeeping table, the durable step rows and transactions
 * (step-row mutations inside a transaction commit/roll back atomically with
 * the callback). It is intentionally independent from the legacy stateful
 * mock in migration-runner.spec.ts (which has no .transaction()).
 */
export interface MockMainRow {
  id: string;
  timestamp: number;
  name: string;
  hash: string | null;
  state: string | null;
  kind?: string | null;
}

export interface MockStepRow {
  migration_id: string;
  step_index: number;
  direction: string;
  state: string;
  updated_at: Date;
}

export interface MockCall {
  sql: string;
  params: Record<string, unknown>;
  raw: Record<string, any>;
  scope: string;
  inTransaction: boolean;
}

export interface MockTransactionEvent {
  type: 'begin' | 'commit' | 'rollback';
  label: string;
  options?: YdbTransactionOptions;
  error?: unknown;
}

export interface StepMockFailureContext {
  scope: string;
  inTransaction: boolean;
}

export interface StepBookkeepingMockOptions {
  /** Table prefix (#315); omitted — unprefixed bookkeeping tables. */
  prefix?: string;
  rows?: Array<
    Omit<Partial<MockMainRow>, 'id'> & {
      id?: string | number;
      timestamp: number;
      name: string;
    }
  >;
  stepRows?: MockStepRow[];
  /**
   * Simulate @ydbjs/query's transaction() wrapper for callback failures:
   * `Error('Transaction failed.', { cause: callbackError })`.
   */
  wrapTransactionCallbackErrors?: boolean;
  /** When set, a read of `ydb_migration_steps` rejects with this error. */
  stepsSelectError?: Error;
  failOn?: (
    sql: string,
    params: Record<string, unknown>,
    context: StepMockFailureContext,
  ) => Error | undefined;
}

export interface StepBookkeepingMock {
  executor: YdbExecutor;
  calls: MockCall[];
  transactionEvents: MockTransactionEvent[];
  transactionOptions: Array<YdbTransactionOptions | undefined>;
  mainRows: Map<string, MockMainRow>;
  stepRows: Map<string, MockStepRow>;
  stepsTableCreated: boolean;
  stepsTableCreateCount: number;
  failNextCommit(error: Error): void;
}

const valueOf = (param: unknown): unknown =>
  (param as { value?: unknown } | undefined)?.value;

const scalarString = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'bigint'
      ? String(value)
      : '';

function stepKey(migrationId: string, stepIndex: number): string {
  return `${migrationId}:${stepIndex}`;
}

function cloneStepRows(
  rows: Map<string, MockStepRow>,
): Map<string, MockStepRow> {
  const copy = new Map<string, MockStepRow>();
  for (const [key, row] of rows) copy.set(key, { ...row });
  return copy;
}

export function createStepBookkeepingMock(
  options: StepBookkeepingMockOptions = {},
): StepBookkeepingMock {
  const { migrationsTable, stepsTable } = resolveMigrationTableNames(
    options.prefix,
  );
  const migrations = `\`${migrationsTable}\``;
  const steps = `\`${stepsTable}\``;
  const mainRows = new Map<string, MockMainRow>();
  (options.rows ?? []).forEach((row, index) => {
    const id = String(row.id ?? index + 1);
    mainRows.set(id, {
      id,
      timestamp: row.timestamp,
      name: row.name,
      hash: row.hash ?? null,
      state: row.state ?? 'applied',
      kind: row.kind ?? null,
    });
  });
  const stepRows = new Map<string, MockStepRow>();
  for (const row of options.stepRows ?? []) {
    stepRows.set(stepKey(row.migration_id, row.step_index), { ...row });
  }

  const calls: MockCall[] = [];
  const transactionEvents: MockTransactionEvent[] = [];
  const transactionOptions: Array<YdbTransactionOptions | undefined> = [];
  let nextCommitFailure: Error | undefined;
  let txCounter = 0;
  let stepsTableCreated = false;
  let stepsTableCreateCount = 0;

  function runSql(sql: string, raw: Record<string, any>): any[][] {
    const params: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw))
      params[key] = valueOf(value);

    if (sql.startsWith(`CREATE TABLE IF NOT EXISTS ${migrations}`)) {
      return [[]];
    }
    if (sql.startsWith(`CREATE TABLE IF NOT EXISTS ${steps}`)) {
      stepsTableCreated = true;
      stepsTableCreateCount += 1;
      return [[]];
    }
    if (sql.startsWith('ALTER TABLE')) return [[]];
    if (sql.startsWith('SELECT `hash`, `state`')) {
      return [[]];
    }
    if (sql.startsWith('SELECT `id`, `timestamp`, `name`, `hash`, `state`')) {
      return [Array.from(mainRows.values()).map((row) => ({ ...row }))];
    }
    if (sql.startsWith('SELECT `migration_id`')) {
      if (options.stepsSelectError) throw options.stepsSelectError;
      const migrationId = scalarString(params.migration_id);
      return [
        Array.from(stepRows.values())
          .filter((row) => row.migration_id === migrationId)
          .map((row) => ({ ...row })),
      ];
    }
    if (sql.startsWith(`INSERT INTO ${migrations}`)) {
      const id = scalarString(params.id);
      if (mainRows.has(id)) {
        throw new Error(`Duplicate key lookup: id=${id} already exists`);
      }
      mainRows.set(id, {
        id,
        timestamp: Number(params.timestamp),
        name: scalarString(params.name),
        hash:
          params.hash === null || params.hash === undefined
            ? null
            : scalarString(params.hash),
        state:
          params.state === null || params.state === undefined
            ? null
            : scalarString(params.state),
        kind:
          params.kind === null || params.kind === undefined
            ? null
            : scalarString(params.kind),
      });
      return [[]];
    }
    if (sql.startsWith(`UPDATE ${migrations}`)) {
      const row = mainRows.get(scalarString(params.id));
      if (row) {
        row.state = scalarString(params.state);
        row.timestamp = Number(params.timestamp);
        if (params.kind !== undefined && params.kind !== null) {
          row.kind = scalarString(params.kind);
        }
      }
      return [[]];
    }
    if (sql.startsWith(`DELETE FROM ${migrations}`)) {
      mainRows.delete(scalarString(params.id));
      return [[]];
    }
    if (sql.startsWith(`UPSERT INTO ${steps}`)) {
      const migrationId = scalarString(params.migration_id);
      const stepIndex = Number(params.step_index);
      const updatedRaw = params.updated_at;
      let updatedAt: Date;
      if (updatedRaw instanceof Date) {
        updatedAt = updatedRaw;
      } else if (typeof updatedRaw === 'bigint') {
        // Timestamp Value carries microseconds since epoch.
        updatedAt = new Date(Number(updatedRaw / 1000n));
      } else {
        updatedAt = new Date();
      }
      stepRows.set(stepKey(migrationId, stepIndex), {
        migration_id: migrationId,
        step_index: stepIndex,
        direction: scalarString(params.direction),
        state: scalarString(params.state),
        updated_at: updatedAt,
      });
      return [[]];
    }
    return [[]];
  }

  function makeScoped(scope: string, inTransaction: boolean): YdbExecutor {
    const scoped: any = (strings: TemplateStringsArray) => {
      const sql = strings[0];
      const record: MockCall = {
        sql,
        params: {},
        raw: {},
        scope,
        inTransaction,
      };
      calls.push(record);
      const query: any = {
        parameter(name: string, value: unknown) {
          record.raw[name] = value;
          record.params[name] = valueOf(value);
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
        idempotent() {
          return query;
        },
        then(
          onFulfilled?: ((value: any[][]) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) {
          return Promise.resolve()
            .then(() => {
              const injected = options.failOn?.(sql, record.params, {
                scope,
                inTransaction,
              });
              if (injected) throw injected;
              return runSql(sql, record.raw);
            })
            .then(onFulfilled ?? undefined, onRejected ?? undefined);
        },
      };
      return query;
    };
    return scoped as YdbExecutor;
  }

  const executor = makeScoped('base', false);
  (executor as any).transaction = (
    txOpts?: YdbTransactionOptions,
  ): {
    execute<T>(
      fn: (trx: YdbExecutor, signal?: AbortSignal) => Promise<T>,
    ): Promise<T>;
  } => {
    transactionOptions.push(txOpts);
    return {
      execute: async <T>(
        fn: (trx: YdbExecutor, signal?: AbortSignal) => Promise<T>,
      ): Promise<T> => {
        const label = `mock-trx-${++txCounter}`;
        transactionEvents.push({
          type: 'begin',
          label,
          options: txOpts,
        });
        const mainSnapshot = new Map(
          Array.from(mainRows.entries()).map(([k, row]) => [k, { ...row }]),
        );
        const stepSnapshot = cloneStepRows(stepRows);
        const trx = makeScoped(label, true);
        let completionAfterCommit = false;
        const rollback = (error: unknown) => {
          mainRows.clear();
          for (const [k, row] of mainSnapshot) mainRows.set(k, row);
          stepRows.clear();
          for (const [k, row] of stepSnapshot) stepRows.set(k, row);
          transactionEvents.push({ type: 'rollback', label, error });
        };
        // A real transaction-scoped executor has no .transaction at runtime.
        let result: T;
        try {
          result = await fn(trx, undefined);
        } catch (error) {
          rollback(error);
          if (
            options.wrapTransactionCallbackErrors === true &&
            !(error instanceof AggregateError) &&
            (error as { name?: unknown } | null)?.name !==
              'TransactionCompletionError'
          ) {
            throw new Error('Transaction failed.', { cause: error });
          }
          throw error;
        }
        try {
          if (nextCommitFailure) {
            const failure = nextCommitFailure;
            nextCommitFailure = undefined;
            if ((failure as { committed?: unknown }).committed === true) {
              // TransactionCompletionError(committed=true): the transaction
              // committed, the failure happened in a completion hook.
              completionAfterCommit = true;
              transactionEvents.push({ type: 'commit', label });
              throw failure;
            }
            throw failure;
          }
          transactionEvents.push({ type: 'commit', label });
          return result;
        } catch (error) {
          if (completionAfterCommit) throw error;
          rollback(error);
          throw error;
        }
      },
    };
  };

  return {
    executor,
    calls,
    transactionEvents,
    transactionOptions,
    mainRows,
    stepRows,
    get stepsTableCreated() {
      return stepsTableCreated;
    },
    get stepsTableCreateCount() {
      return stepsTableCreateCount;
    },
    failNextCommit(error: Error) {
      nextCommitFailure = error;
    },
  };
}
