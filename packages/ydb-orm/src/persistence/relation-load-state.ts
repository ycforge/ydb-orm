import type { YdbBaseEntity } from '../entity/base-entity.js';
import { canonicalStoredValue } from '../core/canonical-value.js';
import {
  physicalTupleKey,
  readPhysicalKeyComponents,
} from '../relations/relation-identity.js';

/**
 * Loader-assigned navigation values of hydrated instances. Provenance is a
 * WeakMap of plain values/snapshots — no accessors and no added keys.
 */
interface LoadedRelationRecord {
  value: unknown;
  /** Canonical physical tuple snapshot for object values. */
  snapshot?: string;
  /** Canonical per-component snapshot for object values. */
  snapshotValues?: readonly string[];
  target?: typeof YdbBaseEntity;
}

const loadedRelations = new WeakMap<
  object,
  Map<string, LoadedRelationRecord>
>();

function recordsOf(instance: object): Map<string, LoadedRelationRecord> {
  let records = loadedRelations.get(instance);
  if (!records) {
    records = new Map();
    loadedRelations.set(instance, records);
  }
  return records;
}

/** Records a value assigned by the relation loader. */
export function setLoadedRelationValue(
  instance: object,
  property: string,
  value: unknown,
  target?: typeof YdbBaseEntity,
): void {
  const record: LoadedRelationRecord = { value, target };
  if (target && value !== null && typeof value === 'object') {
    record.snapshot = physicalTupleKey(target, value as Record<string, any>);
    record.snapshotValues = readPhysicalKeyComponents(
      target,
      value as Record<string, any>,
    ).map((component) =>
      canonicalStoredValue(component.type, component.stored),
    );
  }
  recordsOf(instance).set(property, record);
}

/** Canonical per-component snapshot of the loader-assigned tuple, if any. */
export function loadedRelationSnapshot(
  instance: object,
  property: string,
): readonly string[] | undefined {
  return loadedRelations.get(instance)?.get(property)?.snapshotValues;
}

/** Clears provenance for a relation property (loader miss / absent tuple). */
export function clearLoadedRelationValue(
  instance: object,
  property: string,
): void {
  loadedRelations.get(instance)?.delete(property);
}

/**
 * True when the current property value is still the loader-assigned one:
 * reference-equal, or an object with the same canonical physical tuple.
 */
export function isUntouchedLoadedRelation(
  instance: object,
  property: string,
  target: typeof YdbBaseEntity,
): boolean {
  const record = loadedRelations.get(instance)?.get(property);
  if (!record) return false;
  const current = (instance as Record<string, unknown>)[property];
  if (current === record.value) return true;
  if (
    record.snapshot !== undefined &&
    current !== null &&
    typeof current === 'object'
  ) {
    return (
      physicalTupleKey(target, current as Record<string, any>) ===
      record.snapshot
    );
  }
  return false;
}
