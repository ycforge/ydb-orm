import type { YdbBaseEntity } from '../entity/base-entity.js';
import { getEntityRuntime } from '../entity/entity-runtime.js';

/**
 * Rejects a relation runtime access whose target entity is already bound to a
 * DIFFERENT ORM configuration when at least one of the two configurations is
 * prefixed (#315). Without prefixes the historical behavior (sharing a table
 * across configurations) is preserved; with a prefix a foreign-scope target
 * would silently address the wrong namespace, so it fails before any SQL.
 */
export function assertRelationTargetScopeCompatible(
  owner: typeof YdbBaseEntity,
  target: typeof YdbBaseEntity,
): void {
  const ownerScope = getEntityRuntime(owner).scope;
  const targetScope = getEntityRuntime(target).scope;
  if (
    !ownerScope ||
    !targetScope ||
    ownerScope === targetScope ||
    (ownerScope.prefix === undefined && targetScope.prefix === undefined)
  ) {
    return;
  }
  throw new Error(
    `Relation target ${target.name} belongs to another YDB configuration ` +
      `("${targetScope.name}"), while ${owner.name} belongs to "${ownerScope.name}". ` +
      `Prefixed configurations cannot share an entity class through a relation; ` +
      `declare a separate entity class in this configuration instead.`,
  );
}
