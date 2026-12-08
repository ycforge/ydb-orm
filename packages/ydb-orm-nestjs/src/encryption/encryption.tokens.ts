import { Inject } from '@nestjs/common';
import { DEFAULT_CONNECTION_NAME, getScopedToken } from '../constants.js';

/**
 * Base token of the scoped envelope-encryption manager (contract K.2).
 *
 * The value is a `YdbEncryptionManager` for configurations that configure
 * `encryption` in an envelope mode (`full`, `per-tenant`, `per-entity`); a
 * legacy-only configuration has no key hierarchy to manage, so its token
 * resolves to `undefined` instead of failing bootstrap.
 *
 * Always a symbol — the Nest package never re-exports the core class.
 */
export const YDB_ENCRYPTION_MANAGER = Symbol('YDB_ENCRYPTION_MANAGER');

/**
 * Internal base token of the scoped encryption runtime. Not part of the
 * public API: `forFeature` uses it to attach the effective config to each
 * entity before metadata validation.
 */
export const YDB_ENCRYPTION_RUNTIME = Symbol('YDB_ENCRYPTION_RUNTIME');

/**
 * Base token of the optional rotation/move strategy set (WS4b2). Applications
 * provide an implementation through an imported module that exports this
 * token; without it the manager's rotation and move methods fail closed
 * exactly as the core manager does.
 *
 * This token and `getEncryptionStrategiesToken` are a deliberate, documented
 * extension of the K.2 barrel (which names only the manager token and
 * decorator): they are the supported DI path for WS4b2 strategies and expose
 * no core encryption API. The manager token itself remains the only public
 * manager access surface.
 */
export const YDB_ENCRYPTION_STRATEGIES = Symbol('YDB_ENCRYPTION_STRATEGIES');

/** Manager token of a configuration: memoized, always a symbol. */
export function getEncryptionManagerToken(
  name: string = DEFAULT_CONNECTION_NAME,
): symbol {
  return getScopedToken(YDB_ENCRYPTION_MANAGER, name);
}

/** Runtime token of a configuration (internal wiring of `forFeature`). */
export function getEncryptionRuntimeToken(
  name: string = DEFAULT_CONNECTION_NAME,
): symbol {
  return getScopedToken(YDB_ENCRYPTION_RUNTIME, name);
}

/** Strategy token of a configuration. */
export function getEncryptionStrategiesToken(
  name: string = DEFAULT_CONNECTION_NAME,
): symbol {
  return getScopedToken(YDB_ENCRYPTION_STRATEGIES, name);
}

/**
 * Injects the scoped `YdbEncryptionManager` of a named configuration.
 *
 * The manager type comes from `@ycforge/ydb-orm` (`YdbEncryptionManager`);
 * this decorator is the only Nest-side export.
 */
export function InjectEncryptionManager(
  name: string = DEFAULT_CONNECTION_NAME,
): ParameterDecorator {
  return Inject(getEncryptionManagerToken(name));
}
