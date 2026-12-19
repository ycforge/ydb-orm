import {
  SERVER_TIME_CAPABILITY,
  type YdbExecutor,
  type YdbServerTimeExecutor,
} from './interfaces.js';

const SERVER_TIME_SQL = 'SELECT CurrentUtcTimestamp() AS ts';

/** Runs the single server-time query through the supplied callable. */
export async function queryServerTime(executor: YdbExecutor): Promise<Date> {
  const result = await executor`SELECT CurrentUtcTimestamp() AS ts`;
  const value = Array.isArray(result)
    ? result[0]?.[0]?.ts
    : (result as { ts?: unknown } | null | undefined)?.ts;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  throw new Error(
    `YDB server time query "${SERVER_TIME_SQL}" returned an invalid value (expected a Date).`,
  );
}

/** True when the executor carries the ORM capability marker. */
export function hasServerTimeMarker(executor: unknown): boolean {
  if (
    executor === null ||
    (typeof executor !== 'function' && typeof executor !== 'object')
  ) {
    return false;
  }
  return (
    (executor as { [SERVER_TIME_CAPABILITY]?: unknown })[
      SERVER_TIME_CAPABILITY
    ] === true
  );
}

/** True when the executor exposes a callable `serverTime()` method. */
export function hasServerTimeMethod(executor: unknown): boolean {
  if (
    executor === null ||
    (typeof executor !== 'function' && typeof executor !== 'object')
  ) {
    return false;
  }
  return (
    typeof (executor as { serverTime?: unknown }).serverTime === 'function'
  );
}

/** True when the executor is an ORM-marked server-time-capable executor. */
export function isServerTimeCapable(
  executor: unknown,
): executor is YdbServerTimeExecutor {
  return hasServerTimeMarker(executor) && hasServerTimeMethod(executor);
}

/**
 * Installs `serverTime()` on an ORM executor and marks it capable. The query
 * always goes through THIS callable, so wrappers (logging/retry) preserve
 * their behavior and transaction executors stay bound to their transaction.
 */
export function installServerTime<T extends YdbExecutor>(
  executor: T,
): T & YdbServerTimeExecutor {
  const callable = executor as T & YdbServerTimeExecutor;
  (callable as { serverTime?: () => Promise<Date> }).serverTime = () =>
    queryServerTime(executor);
  Object.defineProperty(callable, SERVER_TIME_CAPABILITY, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return callable;
}
