import { cloneStoredValue } from './relation-stored-state.js';

/** Raw stored shadow FK values of one hydrated instance. */
export type ShadowValues = ReadonlyMap<string, unknown>;

/**
 * Weakly held per-instance shadow value stores: never enumerable, never
 * serialized, garbage-collected with the instance. A fresh map is created for
 * every hydration, so cache hits cannot share mutable state.
 */
const stores = new WeakMap<object, ShadowValues>();

/** Replaces the instance's shadow value store (empty map clears it). */
export function setShadowValues(
  instance: object,
  values: ReadonlyMap<string, unknown>,
): void {
  if (values.size) {
    const copy = new Map<string, unknown>();
    for (const [key, value] of values) copy.set(key, cloneStoredValue(value));
    stores.set(instance, copy);
  } else {
    stores.delete(instance);
  }
}

/** Merges values into the instance's store, keeping existing untouched keys. */
export function mergeShadowValues(
  instance: object,
  values: ReadonlyMap<string, unknown>,
): void {
  if (!values.size) return;
  const existing = stores.get(instance);
  const merged = new Map(existing ?? []);
  for (const [key, value] of values) {
    merged.set(key, cloneStoredValue(value));
  }
  stores.set(instance, merged);
}

/** Raw stored value for a shadow column, or undefined when not captured. */
export function getShadowValue(
  instance: object,
  databaseName: string,
): unknown {
  return cloneStoredValue(stores.get(instance)?.get(databaseName));
}

/** Whether the store contains the column (a captured `null` is present). */
export function hasShadowValue(
  instance: object,
  databaseName: string,
): boolean {
  return stores.get(instance)?.has(databaseName) ?? false;
}
