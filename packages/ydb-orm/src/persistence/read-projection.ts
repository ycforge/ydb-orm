import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { resolveEncryptedProjection } from '../encryption/encrypted-projection.js';
import { getShadowJoinColumns } from '../relations/relation-join-columns.js';

/**
 * Resolves an explicit SELECT projection: encrypted-field dependencies plus
 * every shadow relation FK column.
 *
 * Shadow columns are additive and invisible: they never change the user's
 * visible field set, but `loadRelations()` on the returned instances stays
 * functional. Undefined/empty selects keep the default projection, which
 * already contains shadow columns.
 */
export function resolveReadProjection(
  meta: YdbEntityMetadata,
  select: string[] | undefined,
): string[] | undefined {
  if (!select?.length) return undefined;
  const result = [...(resolveEncryptedProjection(meta, select) ?? [])];
  for (const column of getShadowJoinColumns(
    meta.target as typeof YdbBaseEntity,
  )) {
    if (!result.includes(column.databaseName)) {
      result.push(column.databaseName);
    }
  }
  return result;
}
