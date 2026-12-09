import 'reflect-metadata';
import type { YdbEntityEncryptionOptions } from '../config/ydb-encryption-options.js';

/** Reflect metadata key of the per-entity `@YdbEncryption` options. */
export const YDB_ENCRYPTION_KEY = 'ydb:encryption';

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    deepFreeze(item);
  }
  return Object.freeze(value);
}

/**
 * Per-entity envelope encryption override (spec §7.3, contract B.1).
 *
 * Provider references are IDs only; the connection configuration owns the
 * instances. Inheritance is copy-on-write by construction: the stored options
 * object is frozen and each declaration assigns a new object on its own
 * constructor, so a subclass never mutates the parent's options.
 *
 * @example
 * ```ts
 * @YdbEncryption({
 *   mode: 'full',
 *   providers: { data: { write: 'acme.aes-gcm:v2' } },
 * })
 * @YdbEntity('orders')
 * class Order extends YdbBaseEntity {}
 * ```
 */
export function YdbEncryption(
  options?: YdbEntityEncryptionOptions,
): ClassDecorator {
  return (target) => {
    const stored = deepFreeze({ ...(options ?? {}) });
    Reflect.defineMetadata(YDB_ENCRYPTION_KEY, stored, target);
  };
}

/**
 * Reads the effective `@YdbEncryption` options of an entity. Uses the
 * prototype walk: a subclass without its own decorator inherits the parent's
 * frozen options object.
 */
export function getEntityEncryptionOptions(
  target: object,
): YdbEntityEncryptionOptions | undefined {
  return Reflect.getMetadata(YDB_ENCRYPTION_KEY, target) as
    YdbEntityEncryptionOptions | undefined;
}

/** True when the class declares its own `@YdbEncryption` decorator. */
export function hasOwnEntityEncryptionOptions(target: object): boolean {
  return Reflect.getOwnMetadata(YDB_ENCRYPTION_KEY, target) !== undefined;
}
