/**
 * Provenance of implicit relation navigation properties on hydrated instances.
 *
 * Hydration replaces the data property with an own enumerable accessor backed
 * by a WeakMap. Loader writes go through `setLoadedRelationValue` and do not
 * mark the property as application-written; normal assignments hit the setter
 * and are marked. Reads, `in`, `Object.keys`, spread and `toJSON` keep the
 * ordinary observable shape (`null` for a missing target included).
 */
const relationValues = new WeakMap<object, Map<string, unknown>>();
const applicationWritten = new WeakMap<object, Set<string>>();
const accessorProps = new WeakMap<object, Set<string>>();

function valuesOf(instance: object): Map<string, unknown> {
  let values = relationValues.get(instance);
  if (!values) {
    values = new Map();
    relationValues.set(instance, values);
  }
  return values;
}

function writtenOf(instance: object): Set<string> {
  let written = applicationWritten.get(instance);
  if (!written) {
    written = new Set();
    applicationWritten.set(instance, written);
  }
  return written;
}

function installAccessor(instance: object, property: string): void {
  const props = accessorProps.get(instance);
  if (props?.has(property)) return;
  const descriptor = Object.getOwnPropertyDescriptor(instance, property);
  if (descriptor && descriptor.configurable === false) return;

  const values = valuesOf(instance);
  Object.defineProperty(instance, property, {
    enumerable: true,
    configurable: true,
    get(): unknown {
      return values.get(property);
    },
    set(value: unknown): void {
      values.set(property, value);
      writtenOf(instance).add(property);
    },
  });
  if (!props) {
    accessorProps.set(instance, new Set([property]));
  } else {
    props.add(property);
  }
}

/** Installs provenance accessors for implicit relation properties. */
export function installRelationAccessors(
  instance: object,
  properties: readonly string[],
): void {
  for (const property of properties) installAccessor(instance, property);
}

/** Loader write: visible as a normal value, but not an application write. */
export function setLoadedRelationValue(
  instance: object,
  property: string,
  value: unknown,
): void {
  installAccessor(instance, property);
  valuesOf(instance).set(property, value);
  applicationWritten.get(instance)?.delete(property);
}

/**
 * True when the property holds a loader-produced value that the application
 * has not touched since hydration. Such values are excluded from write
 * derivation and conflict detection.
 */
export function isUntouchedLoadedRelation(
  instance: object,
  property: string,
): boolean {
  return (
    accessorProps.get(instance)?.has(property) === true &&
    applicationWritten.get(instance)?.has(property) !== true
  );
}

/** Clears provenance for all properties (tests / defensive reuse). */
export function clearRelationProvenance(instance: object): void {
  relationValues.delete(instance);
  applicationWritten.delete(instance);
  accessorProps.delete(instance);
}
