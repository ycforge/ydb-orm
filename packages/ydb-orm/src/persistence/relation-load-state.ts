/**
 * Per-instance marks for relation properties assigned by the loader.
 *
 * A loader-produced `null` (missing target / all-null FK) must not be mistaken
 * for an explicit user clear during a later write. The weak store is never
 * enumerable and follows the instance lifetime.
 */
const loaderAssigned = new WeakMap<object, Set<string>>();

/** Marks a relation property whose current value was assigned by the loader. */
export function markLoaderAssignedRelation(
  instance: object,
  property: string,
): void {
  const existing = loaderAssigned.get(instance);
  if (existing) {
    existing.add(property);
    return;
  }
  loaderAssigned.set(instance, new Set([property]));
}

/** Whether the property's current value was assigned by the loader. */
export function isLoaderAssignedRelation(
  instance: object,
  property: string,
): boolean {
  return loaderAssigned.get(instance)?.has(property) ?? false;
}

/** Clears the loader mark for a property (tests / explicit reassignment). */
export function clearLoaderAssignedRelation(
  instance: object,
  property: string,
): void {
  const existing = loaderAssigned.get(instance);
  if (!existing) return;
  existing.delete(property);
  if (!existing.size) loaderAssigned.delete(instance);
}
