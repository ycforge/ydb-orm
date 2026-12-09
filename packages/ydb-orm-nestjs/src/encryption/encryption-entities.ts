import type { YdbBaseEntity, YdbOrmScope } from '@ycforge/ydb-orm';

/**
 * Live entity list handed to the scoped encryption manager.
 *
 * The manager needs the entities of its configuration, but NestJS creates
 * the core module's providers before the `forFeature` providers of imported
 * modules run. A snapshot taken while the manager is constructed would
 * therefore be empty and `status()`/`verify()`/`init()` would silently see no
 * tables. Instead the manager receives this array by reference and
 * `forFeature` appends the entities it binds; the array is cleared when the
 * configuration is torn down.
 */
const entityLists = new WeakMap<YdbOrmScope, (typeof YdbBaseEntity)[]>();

/** Returns the live entity list of a scope (created on first use). */
export function getEncryptionEntityList(
  scope: YdbOrmScope,
): (typeof YdbBaseEntity)[] {
  let list = entityLists.get(scope);
  if (!list) {
    list = [];
    entityLists.set(scope, list);
  }
  return list;
}

/** Appends an entity once (idempotent re-bootstrap). */
export function addEncryptionEntity(
  scope: YdbOrmScope,
  entity: typeof YdbBaseEntity,
): void {
  const list = getEncryptionEntityList(scope);
  if (!list.includes(entity)) list.push(entity);
}

/** Removes entities after a rolled-back `forFeature` provider. */
export function removeEncryptionEntities(
  scope: YdbOrmScope,
  entities: readonly (typeof YdbBaseEntity)[],
): void {
  const list = entityLists.get(scope);
  if (!list) return;
  for (const entity of entities) {
    const index = list.indexOf(entity);
    if (index >= 0) list.splice(index, 1);
  }
}

/**
 * Clears the list without replacing the array: an already constructed manager
 * (about to be disposed) keeps a stable reference.
 */
export function clearEncryptionEntityList(scope: YdbOrmScope): void {
  const list = entityLists.get(scope);
  if (list) list.length = 0;
}
