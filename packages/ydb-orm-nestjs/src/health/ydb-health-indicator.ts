import type { ModuleRef } from '@nestjs/core';
import type { YdbExecutor } from '@ycforge/ydb-orm';
import {
  DEFAULT_CONNECTION_NAME,
  YDB_QUERY,
  getScopedToken,
} from '../constants.js';

/**
 * Default hard timeout of a single probe, milliseconds (the same default as
 * the TypeORM health indicator).
 */
export const DEFAULT_YDB_HEALTH_TIMEOUT_MS = 1000;

/** Probe status: 'up' on success, 'down' on any health failure. */
export type YdbHealthIndicatorStatus = 'up' | 'down';

/** Payload of one probe, structurally compatible with Terminus >= 11. */
export interface YdbHealthIndicatorData {
  status: YdbHealthIndicatorStatus;
  /** Failure reason; absent on success. */
  message?: string;
  /** Numeric YDB status code from the SDK error, when present. */
  code?: number;
  /** Probe duration in ms (integer, >= 0). */
  responseTime: number;
}

/** Terminus-compatible result: the check key maps to its payload. */
export type YdbHealthIndicatorResult<TKey extends string = string> = Record<
  TKey,
  YdbHealthIndicatorData
>;

/** Per-call settings of {@link YdbHealthIndicator.pingCheck}. */
export interface YdbPingCheckSettings {
  /** Configuration name (#199). Defaults to the indicator's own configuration. */
  connection?: string;
  /**
   * Hard deadline in ms. Default 1000. Positive finite number not greater
   * than Node's setTimeout limit (2_147_483_647).
   */
  timeout?: number;
}

/** Construction options of {@link YdbHealthIndicator}. */
export interface YdbHealthIndicatorOptions {
  /** Configuration this indicator belongs to. Default 'default'. */
  connection?: string;
  /** Required only for `connection` overrides in pingCheck(). */
  moduleRef?: ModuleRef;
}

const YDB_HEALTH_INDICATOR_BASE = Symbol('YDB_HEALTH_INDICATOR');

/**
 * DI token of the indicator of a configuration (#199): for 'default' — the
 * class token (backward-compatible single-configuration behavior), for named
 * configurations — a memoized scoped symbol.
 */
export function getHealthIndicatorToken(
  name: string = DEFAULT_CONNECTION_NAME,
): symbol | typeof YdbHealthIndicator {
  return name === DEFAULT_CONNECTION_NAME
    ? YdbHealthIndicator
    : getScopedToken(YDB_HEALTH_INDICATOR_BASE, name);
}

const PROBE_TIMEOUT_MESSAGE = (timeout: number) =>
  `timeout of ${timeout}ms exceeded`;

/** Node's maximum setTimeout delay; larger values overflow and fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Reads a diagnostic property without ever throwing: SDK wrappers may expose
 * `message`/`code`/`cause` via getters, and a broken getter must not turn a
 * health failure into a rejected probe.
 */
function safeGet(target: unknown, key: string): unknown {
  if (target === null || target === undefined) return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  const message = safeGet(error, 'message');
  if (typeof message === 'string' && message.length > 0) return message;
  if (typeof error === 'string') {
    return error.length > 0 ? error : 'unknown error';
  }
  if (
    typeof error === 'number' ||
    typeof error === 'boolean' ||
    typeof error === 'bigint'
  ) {
    return String(error);
  }
  return 'unknown error';
}

/**
 * Structural extraction of a numeric YDB status code: the error itself, then
 * its `cause` up to three levels deep (covers CommitError-style wrappers)
 * without importing @ydbjs/* into published declarations. Every property read
 * is guarded: a throwing getter is treated as an absent value.
 */
function extractErrorCode(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = safeGet(current, 'code');
    if (typeof code === 'number') return code;
    current = safeGet(current, 'cause');
  }
  return undefined;
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function downResult<TKey extends string>(
  key: TKey,
  message: string,
  code: number | undefined,
  startedAt: number,
): YdbHealthIndicatorResult<TKey> {
  return {
    [key]: {
      status: 'down',
      message,
      ...(code === undefined ? {} : { code }),
      responseTime: elapsedMs(startedAt),
    },
  } as YdbHealthIndicatorResult<TKey>;
}

/**
 * YDB health indicator for Terminus >= 11.
 *
 * The class is intentionally NOT decorated with `@Injectable()`: it is created
 * by `YdbCoreModule.forRootAsync` factory, and the constructor is the
 * standalone escape hatch (unit tests, scripts). `pingCheck()` always resolves
 * a plain Terminus-compatible result — a down database is a health result, not
 * an exception; only invalid programmer input is rejected.
 */
export class YdbHealthIndicator {
  private readonly executor: YdbExecutor;
  private readonly connection: string;
  private readonly moduleRef: ModuleRef | undefined;

  constructor(executor: YdbExecutor, options: YdbHealthIndicatorOptions = {}) {
    if (typeof executor !== 'function') {
      throw new TypeError(
        'YdbHealthIndicator: "executor" must be a YdbExecutor function',
      );
    }
    if (
      options.connection !== undefined &&
      !isNonEmptyString(options.connection)
    ) {
      throw new TypeError(
        'YdbHealthIndicator: "connection" must be a non-empty string',
      );
    }
    if (
      options.moduleRef !== undefined &&
      typeof (options.moduleRef as { get?: unknown }).get !== 'function'
    ) {
      throw new TypeError('YdbHealthIndicator: "moduleRef" must expose get()');
    }
    this.executor = executor;
    this.connection = options.connection ?? DEFAULT_CONNECTION_NAME;
    this.moduleRef = options.moduleRef;
  }

  /**
   * Executes `SELECT 1;` through the configuration executor within a hard
   * deadline and resolves a plain health result.
   *
   * @param key - result key expected by Terminus (non-empty string)
   * @param options - target configuration and timeout
   */
  async pingCheck<TKey extends string>(
    key: TKey,
    options: YdbPingCheckSettings = {},
  ): Promise<YdbHealthIndicatorResult<TKey>> {
    if (!isNonEmptyString(key)) {
      throw new Error(
        'YdbHealthIndicator.pingCheck(): "key" must be a non-empty string',
      );
    }
    const timeout =
      options.timeout === undefined
        ? DEFAULT_YDB_HEALTH_TIMEOUT_MS
        : options.timeout;
    if (
      typeof timeout !== 'number' ||
      !Number.isFinite(timeout) ||
      timeout <= 0 ||
      timeout > MAX_TIMEOUT_MS
    ) {
      throw new Error(
        `YdbHealthIndicator.pingCheck(): "timeout" must be a positive finite number <= ${MAX_TIMEOUT_MS}`,
      );
    }
    // The cap is applied to the ORIGINAL timeout (fractions are accepted by
    // the public contract). ceil() of a valid value cannot exceed the cap,
    // while the SDK/AbortSignal require an integer delay.
    const delayMs = Math.ceil(timeout);
    if (
      options.connection !== undefined &&
      !isNonEmptyString(options.connection)
    ) {
      throw new Error(
        'YdbHealthIndicator.pingCheck(): "connection" must be a non-empty string',
      );
    }

    // Monotonic clock: wall-clock Date.now() can move backwards.
    const startedAt = performance.now();
    const resolved = this.resolveExecutor(options.connection);
    if ('message' in resolved) {
      return downResult(key, resolved.message, undefined, startedAt);
    }

    const controller = new AbortController();
    const timeoutError = new Error(PROBE_TIMEOUT_MESSAGE(timeout));
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      // Arm the deadline BEFORE touching the executor: its tagged-template
      // setup is arbitrary user/SDK code and must already be bounded. The
      // timer is not the only bound (the race is), but an overdue timer must
      // have fired before the query can be reported up.
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject BEFORE abort: the timeout must win the race even when
          // aborting rejects the SDK query synchronously.
          reject(timeoutError);
          controller.abort();
        }, delayMs);
      });

      const execution = Promise.resolve(
        resolved.executor`SELECT 1;`.timeout(delayMs).signal(controller.signal),
      );

      await Promise.race([execution, deadline]);

      // Synchronous setup cannot be interrupted, but a success that arrived
      // after the deadline must not be reported as up.
      if (performance.now() - startedAt >= timeout) {
        controller.abort();
        return downResult(key, timeoutError.message, undefined, startedAt);
      }

      return {
        [key]: {
          status: 'up',
          responseTime: elapsedMs(startedAt),
        },
      } as YdbHealthIndicatorResult<TKey>;
    } catch (error) {
      const timedOut = error === timeoutError;
      return downResult(
        key,
        timedOut ? timeoutError.message : errorMessage(error),
        timedOut ? undefined : extractErrorCode(error),
        startedAt,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private resolveExecutor(
    connection: string | undefined,
  ): { executor: YdbExecutor } | { message: string } {
    if (connection === undefined || connection === this.connection) {
      return { executor: this.executor };
    }
    if (!this.moduleRef) {
      return {
        message:
          `YDB configuration "${connection}" cannot be resolved: ` +
          'the indicator was created without a ModuleRef',
      };
    }
    try {
      const executor = this.moduleRef.get<YdbExecutor>(
        getScopedToken(YDB_QUERY, connection),
        { strict: false },
      );
      if (typeof executor !== 'function') {
        return {
          message: `YDB configuration "${connection}" is not registered`,
        };
      }
      return { executor };
    } catch {
      return {
        message: `YDB configuration "${connection}" is not registered`,
      };
    }
  }
}
