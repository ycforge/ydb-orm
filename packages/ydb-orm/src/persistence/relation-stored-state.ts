import type { YdbBaseEntity } from '../entity/base-entity.js';
import { getYdbRelationsMetadata } from '../decorators/relation.decorators.js';
import {
  getEntityJoinModel,
  resolveRelationJoin,
} from '../relations/relation-join-columns.js';

/**
 * Stored relation state captured from the last read/write:
 * - the physical primary-key tuple used to identify the row;
 * - per-relation FK tuples as they exist in the database.
 *
 * This is state, not assignment provenance: the current field values define
 * intent, this snapshot defines the stored identity.
 */
export interface StoredRelationState {
  physicalKey: Map<string, unknown>;
  /**
   * Original object reference of each physical-key component as hydrated.
   * Used to distinguish an in-place mutation of a mutable captured component
   * (Date/Bytes — `I5`) from replacing it with a different value (a rekey).
   */
  physicalKeyRefs: Map<string, unknown>;
  relations: Map<string, Map<string, unknown>>;
}

const states = new WeakMap<object, StoredRelationState>();

/** Deep-copies mutable YDB value components so later mutation cannot alias. */
export function cloneStoredValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(cloneStoredValue);
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    // Plain objects/records (JSON columns, nested operator values) are
    // snapshotted structurally; class instances are identity-preserving.
    if (prototype === Object.prototype || prototype === null) {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(
        value as Record<string, unknown>,
      )) {
        // defineProperty keeps keys like "__proto__" as own data properties.
        Object.defineProperty(copy, key, {
          value: cloneStoredValue(item),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return copy;
    }
  }
  return value;
}

function stateOf(instance: object): StoredRelationState {
  let state = states.get(instance);
  if (!state) {
    state = {
      physicalKey: new Map(),
      physicalKeyRefs: new Map(),
      relations: new Map(),
    };
    states.set(instance, state);
  }
  return state;
}

/** Captures stored state from a raw DB row at hydration time. */
export function captureStoredState(
  instance: object,
  row: Record<string, any>,
  entityClass: typeof YdbBaseEntity,
): void {
  const state = stateOf(instance);
  const model = getEntityJoinModel(entityClass);
  for (const field of model.physicalPrimaryKeys) {
    if (Object.hasOwn(row, field)) {
      state.physicalKey.set(field, cloneStoredValue(row[field]));
      // Keep the original reference: the hydrated instance owns this same
      // object until the application replaces it.
      state.physicalKeyRefs.set(field, row[field]);
    }
  }
  for (const relation of getYdbRelationsMetadata(entityClass)) {
    if (relation.shadow !== true) continue;
    const join = resolveRelationJoin(entityClass, relation);
    const tuple = new Map<string, unknown>();
    for (const column of join.columns) {
      if (Object.hasOwn(row, column.databaseName)) {
        tuple.set(
          column.databaseName,
          cloneStoredValue(row[column.databaseName]),
        );
      }
    }
    state.relations.set(relation.propertyKey, tuple);
  }
}

/** Replaces stored state from a returned row after a successful write. */
export function replaceStoredState(
  instance: object,
  row: Record<string, any>,
  entityClass: typeof YdbBaseEntity,
  references?: Readonly<Record<string, unknown>>,
): void {
  states.delete(instance);
  captureStoredState(instance, row, entityClass);
  if (references) {
    const state = stateOf(instance);
    for (const [field, reference] of Object.entries(references)) {
      if (state.physicalKey.has(field)) {
        state.physicalKeyRefs.set(field, reference);
      }
    }
  }
}

/** Stored physical key values, when the instance came from a read/write. */
export function getStoredPhysicalKey(
  instance: object,
): Record<string, unknown> | undefined {
  const state = states.get(instance);
  if (!state?.physicalKey.size) return undefined;
  return Object.fromEntries(state.physicalKey);
}

/**
 * Original object references of the captured physical-key components (as
 * hydrated). A same-reference mutable component means an in-place mutation.
 */
export function getStoredPhysicalKeyRefs(
  instance: object,
): Record<string, unknown> | undefined {
  const state = states.get(instance);
  if (!state?.physicalKeyRefs.size) return undefined;
  return Object.fromEntries(state.physicalKeyRefs);
}

/**
 * Re-binds captured-key references to the instance's current own fields after
 * a write: the application keeps mutating the instance, not the returned row.
 *
 * Deprecated in favour of passing the references captured at preparation time;
 * reading the live instance after async work can misclassify a replacement as
 * an in-place mutation.
 */
export function syncStoredPhysicalKeyRefs(instance: object): void {
  const state = states.get(instance);
  if (!state) return;
  for (const field of state.physicalKey.keys()) {
    if (Object.hasOwn(instance, field)) {
      state.physicalKeyRefs.set(
        field,
        (instance as Record<string, unknown>)[field],
      );
    }
  }
}

/** Stored FK tuple of an implicit relation (raw database values). */
export function getStoredRelationTuple(
  instance: object,
  property: string,
): ReadonlyMap<string, unknown> | undefined {
  return states.get(instance)?.relations.get(property);
}

/** Merges relation tuple values after a successful write. */
export function mergeStoredRelationTuple(
  instance: object,
  property: string,
  values: ReadonlyMap<string, unknown>,
): void {
  const state = stateOf(instance);
  let tuple = state.relations.get(property);
  if (!tuple) {
    tuple = new Map();
    state.relations.set(property, tuple);
  }
  for (const [key, value] of values) tuple.set(key, cloneStoredValue(value));
}

/** Replaces stored physical-key components after a write. */
export function mergeStoredPhysicalKey(
  instance: object,
  values: Record<string, unknown>,
  references?: Readonly<Record<string, unknown>>,
): void {
  const state = stateOf(instance);
  for (const [field, value] of Object.entries(values)) {
    state.physicalKey.set(field, cloneStoredValue(value));
    if (references && Object.hasOwn(references, field)) {
      state.physicalKeyRefs.set(field, references[field]);
    } else if (!references && Object.hasOwn(instance, field)) {
      state.physicalKeyRefs.set(
        field,
        (instance as Record<string, unknown>)[field],
      );
    } else {
      state.physicalKeyRefs.delete(field);
    }
  }
}
