import type { YdbConsumerRestartOptions } from './topic-consumer.options.js';
import {
  criticalBooleanError,
  invalidRestartOptionError,
  restartBackoffError,
  restartMaxAttemptsError,
  restartMaxBackoffError,
  restartResetAfterError,
} from './topics.validation.js';

/** Normalized restart policy (validated, with every default applied). */
export interface ResolvedRestartPolicy {
  readonly enabled: boolean;
  readonly maxAttempts: number;
  readonly backoffMs: number;
  readonly maxBackoffMs: number;
  readonly resetAfterMs: number;
}

/** Defaults of the #303 restart policy. */
export const DEFAULT_RESTART_POLICY = Object.freeze({
  maxAttempts: 5,
  backoffMs: 500,
  maxBackoffMs: 30_000,
  resetAfterMs: 60_000,
});

const MAX_TIMER_MS = 2_147_483_647;

function isInteger(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

/**
 * Validates and normalizes the `restart` option before any SDK resource is
 * created. `undefined` enables the defaults; `false` disables restarts.
 */
export function resolveRestartPolicy(
  name: string,
  restart: YdbConsumerRestartOptions | false | undefined,
): ResolvedRestartPolicy {
  if (restart === false) {
    return { enabled: false, ...defaults() };
  }
  if (restart === undefined) {
    return { enabled: true, ...defaults() };
  }
  if (typeof restart !== 'object' || restart === null) {
    throw invalidRestartOptionError(name, restart);
  }

  const backoffMs = restart.backoffMs ?? DEFAULT_RESTART_POLICY.backoffMs;
  if (!isInteger(backoffMs, 1)) throw restartBackoffError(name);

  const maxBackoffMs =
    restart.maxBackoffMs ?? DEFAULT_RESTART_POLICY.maxBackoffMs;
  if (!isInteger(maxBackoffMs, backoffMs) || maxBackoffMs > MAX_TIMER_MS) {
    throw restartMaxBackoffError(name);
  }

  const maxAttempts = restart.maxAttempts ?? DEFAULT_RESTART_POLICY.maxAttempts;
  if (!isInteger(maxAttempts, 0)) throw restartMaxAttemptsError(name);

  const resetAfterMs =
    restart.resetAfterMs ?? DEFAULT_RESTART_POLICY.resetAfterMs;
  if (!isInteger(resetAfterMs, 1)) throw restartResetAfterError(name);

  return {
    enabled: maxAttempts > 0,
    maxAttempts,
    backoffMs,
    maxBackoffMs,
    resetAfterMs,
  };
}

function defaults(): Omit<ResolvedRestartPolicy, 'enabled'> {
  return {
    maxAttempts: DEFAULT_RESTART_POLICY.maxAttempts,
    backoffMs: DEFAULT_RESTART_POLICY.backoffMs,
    maxBackoffMs: DEFAULT_RESTART_POLICY.maxBackoffMs,
    resetAfterMs: DEFAULT_RESTART_POLICY.resetAfterMs,
  };
}

/**
 * Exponential backoff with jitter: `base = min(maxBackoffMs, backoffMs *
 * 2 ** (attempts - 1))`, `delay = round(base / 2 + random * (base / 2))`, so a
 * delay always lands in [50%, 100%] of the exponential base.
 *
 * @param attempts 1-based number of consecutive failures
 * @param random   injected `Math.random` seam (tests pin it)
 */
export function backoffDelay(
  attempts: number,
  policy: ResolvedRestartPolicy,
  random: () => number = Math.random,
): number {
  const base = Math.min(
    policy.maxBackoffMs,
    policy.backoffMs * 2 ** (attempts - 1),
  );
  return Math.round(base / 2 + random() * (base / 2));
}

/** Validates the readiness flag (`critical` must be boolean when present). */
export function validateCriticalOption(name: string, critical: unknown): void {
  if (critical !== undefined && typeof critical !== 'boolean')
    throw criticalBooleanError(name);
}
