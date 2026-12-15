/**
 * Public DSL for declarative micro-step migrations (#313):
 * paired `step(name, { up, down })` with `ddl(sql)` and `tx(fn)` actions.
 *
 * Step and action objects carry module-private Symbol brands so the loader
 * can exclude reusable step helpers from migration candidates and reject
 * plain objects that only look like steps.
 */
import type { YdbExecutor } from '../core/interfaces.js';
import {
  assertForceDdlNonEmpty,
  assertSingleDdlStatement,
} from './ddl-scanner.js';
import { YdbMigrationError } from './migration-errors.js';

// Global symbol registry keys keep brands compatible across duplicated
// package instances (e.g. a linked workspace + a published copy); the brand
// is still a Symbol and is never exported as part of the public API.
const STEP_BRAND: symbol = Symbol.for('ydb-orm.migration.step');
const ACTION_BRAND: symbol = Symbol.for('ydb-orm.migration.stepAction');

/** Options of the free-form `ddl(sql)` action. */
export interface YdbMigrationDdlOptions {
  /** Skip the lexical statement count and the DDL whitelist check. */
  readonly force?: boolean;
}

/** A free-form SQL DDL action executed outside an ORM transaction. */
export interface YdbMigrationDdlAction {
  readonly kind: 'ddl';
  readonly sql: string;
  readonly force: boolean;
}

/** Context handed to a transactional DML step callback. */
export interface YdbMigrationTxContext {
  /** Transaction-scoped executor of the current physical attempt. */
  readonly executor: YdbExecutor;
  /** SDK signal of the current attempt when available. */
  readonly signal?: AbortSignal;
}

/** A transactional DML action: the whole callback is one logical transaction. */
export interface YdbMigrationTxAction {
  readonly kind: 'tx';
  readonly run: (ctx: YdbMigrationTxContext) => Promise<void>;
}

/** Action of one step direction (`up` or `down`). */
export type YdbMigrationStepAction =
  YdbMigrationDdlAction | YdbMigrationTxAction;

/** One named step of a migration with a paired up/down action. */
export interface YdbMigrationStep {
  readonly name: string;
  readonly up: YdbMigrationStepAction;
  readonly down: YdbMigrationStepAction;
}

/** Declarative migration definition exported by a step migration file. */
export interface YdbStepMigrationDefinition {
  readonly name?: string;
  readonly hash?: string;
  readonly steps: readonly YdbMigrationStep[];
}

/** Builds a `ddl(sql)` action with synchronous fail-fast validation. */
export function ddl(
  sql: string,
  opts?: YdbMigrationDdlOptions,
): YdbMigrationDdlAction {
  const force = opts?.force === true;
  if (force) {
    assertForceDdlNonEmpty(sql);
  } else {
    assertSingleDdlStatement(sql);
  }
  const action: YdbMigrationDdlAction = { kind: 'ddl', sql, force };
  Object.defineProperty(action, ACTION_BRAND, { value: true });
  Object.freeze(action);
  return action;
}

/**
 * Builds a transactional DML action. The callback may execute several
 * statements through `ctx.executor`; they all run in one logical
 * `serializableReadWrite` transaction (the SDK may physically replay the
 * callback on retryable errors — callbacks should be deterministic and must
 * not have unsafe side effects). Close over the outer executor at your own
 * peril: a captured external executor is an escape from the step transaction.
 */
export function tx(
  run: (ctx: YdbMigrationTxContext) => Promise<void>,
): YdbMigrationTxAction {
  if (typeof run !== 'function') {
    throw new YdbMigrationError(
      'MIGRATION_INVALID_STEP',
      'tx(run): run must be a function',
    );
  }
  const action: YdbMigrationTxAction = { kind: 'tx', run };
  Object.defineProperty(action, ACTION_BRAND, { value: true });
  Object.freeze(action);
  return action;
}

/** Builds a named migration step with exactly one up and one down action. */
export function step(
  name: string,
  actions: {
    readonly up: YdbMigrationStepAction;
    readonly down: YdbMigrationStepAction;
  },
): YdbMigrationStep {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new YdbMigrationError(
      'MIGRATION_INVALID_STEP',
      'step(name, actions): step name must be a non-empty string',
    );
  }
  if (!actions || typeof actions !== 'object') {
    throw new YdbMigrationError(
      'MIGRATION_INVALID_STEP',
      `step("${name}"): actions object with up/down is required`,
    );
  }
  assertStepAction(actions.up, `step("${name}").up`);
  assertStepAction(actions.down, `step("${name}").down`);
  const descriptor: YdbMigrationStep = {
    name,
    up: actions.up,
    down: actions.down,
  };
  Object.defineProperty(descriptor, STEP_BRAND, { value: true });
  Object.freeze(descriptor);
  return descriptor;
}

/** Internal: true for objects created by `step()` (even across copies). */
export function isMigrationStep(value: unknown): value is YdbMigrationStep {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[STEP_BRAND] === true
  );
}

/** Internal: true for action objects created by `ddl()`/`tx()`. */
export function isMigrationStepAction(
  value: unknown,
): value is YdbMigrationStepAction {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[ACTION_BRAND] === true
  );
}

function assertStepAction(
  action: unknown,
  label: string,
): asserts action is YdbMigrationStepAction {
  if (!isMigrationStepAction(action)) {
    throw new YdbMigrationError(
      'MIGRATION_INVALID_STEP',
      `${label}: expected an action created by ddl() or tx()`,
    );
  }
  if (action.kind === 'ddl') {
    if (typeof action.sql !== 'string' || typeof action.force !== 'boolean') {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP',
        `${label}: malformed ddl action`,
      );
    }
    return;
  }
  if (action.kind === 'tx') {
    if (typeof action.run !== 'function') {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP',
        `${label}: malformed tx action`,
      );
    }
    return;
  }
  throw new YdbMigrationError(
    'MIGRATION_INVALID_STEP',
    `${label}: unsupported action kind "${String((action as { kind?: unknown }).kind)}"`,
  );
}

/** Validates a declarative step list: non-empty, unique non-empty names. */
export function validateMigrationSteps(
  steps: unknown,
): readonly YdbMigrationStep[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new YdbMigrationError(
      'MIGRATION_INVALID_STEPS',
      'A step migration must declare a non-empty "steps" array',
    );
  }
  const seen = new Set<string>();
  const validated: YdbMigrationStep[] = [];
  for (let index = 0; index < steps.length; index++) {
    const candidate = steps[index];
    if (!isMigrationStep(candidate)) {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP',
        `steps[${index}] is not a step created by step(name, { up, down })`,
      );
    }
    const stepName = candidate.name;
    if (typeof stepName !== 'string' || stepName.trim() === '') {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEP',
        `steps[${index}].name must be a non-empty string`,
      );
    }
    if (seen.has(stepName)) {
      throw new YdbMigrationError(
        'MIGRATION_INVALID_STEPS',
        `Duplicate step name "${stepName}" inside one migration`,
      );
    }
    seen.add(stepName);
    assertStepAction(candidate.up, `step("${stepName}").up`);
    assertStepAction(candidate.down, `step("${stepName}").down`);
    validated.push(candidate);
  }
  return validated;
}

/**
 * Throws the domain error for a nested `.transaction()` call on the
 * transaction-scoped step executor.
 */
export function nestedTransactionError(): YdbMigrationError {
  return new YdbMigrationError(
    'MIGRATION_NESTED_TRANSACTION',
    'MIGRATION_NESTED_TRANSACTION: nested transactions are not allowed inside ' +
      'a migration step callback — execute all statements through the ' +
      'provided ctx.executor',
  );
}

/**
 * Wraps the transaction-scoped SDK executor so that a nested
 * `.transaction()` call fails with the domain error MIGRATION_NESTED_TRANSACTION
 * instead of a raw TypeError.
 */
export function createGuardedTransactionExecutor(
  trx: YdbExecutor,
): YdbExecutor {
  const guarded = ((strings: TemplateStringsArray, ...args: unknown[]) =>
    trx(strings, ...args)) as unknown as YdbExecutor;
  (guarded as { transaction?: unknown }).transaction = () => {
    throw nestedTransactionError();
  };
  return guarded;
}

/** Executes one ddl action verbatim in a single executor call. */
export async function executeDdlAction(
  executor: YdbExecutor,
  action: YdbMigrationDdlAction,
): Promise<void> {
  await executor([action.sql] as unknown as TemplateStringsArray);
}

/** Executes one tx action as a single logical serializable transaction. */
export async function executeTxAction(
  executor: YdbExecutor,
  action: YdbMigrationTxAction,
): Promise<void> {
  await executor
    .transaction({ isolation: 'serializableReadWrite', idempotent: false })
    .execute(async (trx, signal) => {
      const guarded = createGuardedTransactionExecutor(trx);
      await action.run({
        executor: guarded,
        ...(signal !== undefined ? { signal } : {}),
      });
    });
}

/**
 * Standalone engine used by synthesized `up`/`down` methods of a loaded
 * step migration: executes every declared step action sequentially.
 */
export async function runStepActionsSequentially(
  executor: YdbExecutor,
  steps: readonly YdbMigrationStep[],
  direction: 'up' | 'down',
): Promise<void> {
  const ordered = direction === 'up' ? [...steps] : [...steps].reverse();
  for (const current of ordered) {
    const action = direction === 'up' ? current.up : current.down;
    if (action.kind === 'ddl') {
      await executeDdlAction(executor, action);
    } else {
      await executeTxAction(executor, action);
    }
  }
}
