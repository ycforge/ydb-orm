import {
  getManyToManyJoinTables,
  getYdbRelationsMetadata,
  resolveRelationJoinTableDefinition,
  type ManyToManyJoinTable,
} from '../decorators/relation.decorators.js';
import {
  getLocalTenantOptions,
  getTenantBindingEntries,
} from '../encryption/metadata/tenant-decorators.js';
import { getRegisteredYdbEntities } from './entity-registry.js';
import { TablePrefixUnsupportedError } from '../core/table-names.js';

/** Inputs of the own-table prefix eligibility assertion (#324). */
export interface OwnTablePrefixEligibility {
  enrolled: boolean;
  tenant: boolean;
  manyToMany: boolean;
}

/** True when the entity carries local or binding tenant metadata. */
export function hasEntityTenantMetadata(entity: object): boolean {
  return (
    getLocalTenantOptions(entity) !== undefined ||
    getTenantBindingEntries(entity).length > 0
  );
}

/**
 * Collects entities participating in many-to-many relations, both owning and
 * inverse sides from resolved join tables.
 */
export function collectManyToManyParticipants(
  entities: readonly object[],
  resolvedJoinTables?: readonly ManyToManyJoinTable[],
): Set<object> {
  const participants = new Set<object>();
  for (const entity of entities) {
    if (
      typeof entity === 'function' &&
      getYdbRelationsMetadata(entity).some(
        (relation) => relation.type === 'many-to-many',
      )
    ) {
      participants.add(entity);
    }
  }
  const joinTables =
    resolvedJoinTables ??
    getManyToManyJoinTables(
      entities as unknown as (new (...args: any[]) => any)[],
    );
  for (const joinTable of joinTables) {
    participants.add(joinTable.ownerEntity);
    participants.add(joinTable.inverseEntity);
  }
  // Resolve declarations from registered entities as well, so an inverse
  // side without its own relation metadata still counts as participation.
  for (const candidate of getRegisteredYdbEntities()) {
    for (const relation of getYdbRelationsMetadata(candidate)) {
      if (relation.type !== 'many-to-many') continue;
      try {
        const definition = resolveRelationJoinTableDefinition(
          candidate,
          relation,
        );
        if (!definition) continue;
        for (const entity of entities) {
          if (
            definition.ownerEntity === entity ||
            definition.inverseEntity === entity
          ) {
            participants.add(definition.ownerEntity);
            participants.add(definition.inverseEntity);
          }
        }
      } catch {
        // Invalid unrelated relation metadata is validated by its own paths.
      }
    }
  }
  return participants;
}

/**
 * Single eligibility assertion shared by the runtime repository override and
 * schema planning (#324).
 */
export function assertOwnTablePrefixSupported(
  entity: object,
  eligibility: OwnTablePrefixEligibility,
): void {
  const reasons: string[] = [];
  if (eligibility.enrolled) reasons.push('envelope encryption');
  if (eligibility.tenant) reasons.push('tenant metadata');
  if (eligibility.manyToMany) reasons.push('many-to-many relations');
  if (reasons.length === 0) return;
  const name =
    (entity as { name?: string }).name ??
    (entity as { entityClass?: { name?: string } }).entityClass?.name ??
    'entity';
  throw new TablePrefixUnsupportedError(
    `own table prefix override is not supported for ${name} (${reasons.join(', ')})`,
  );
}
