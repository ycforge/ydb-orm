import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { resolveEncryptedProjection } from '../encryption/encrypted-projection.js';
import { getShadowJoinColumns } from '../relations/relation-join-columns.js';
import { getEntityRuntime } from '../entity/entity-runtime.js';
import { resolveTenantBinding } from '../encryption/metadata/tenant-binding.js';
import { isEntityEnvelopeEnrolled } from './physical-columns.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../encryption/envelope/columns.js';

/**
 * Resolves an explicit SELECT projection: encrypted-field dependencies plus
 * every shadow relation FK column.
 *
 * Shadow columns are additive and invisible: they never change the user's
 * visible field set, but `loadRelations()` on the returned instances stays
 * functional. Undefined/empty selects keep the default projection, which
 * already contains shadow columns.
 *
 * For an enrolled entity with encrypted fields the projection also carries the
 * raw `_ydb_enc_scheme` / `_ydb_envelope` columns and every tenant binding
 * column (contract G.3): envelope metadata must be available before hydration.
 */
export function resolveReadProjection(
  meta: YdbEntityMetadata,
  select: string[] | undefined,
): string[] | undefined {
  if (!select?.length) return undefined;
  const result = [...(resolveEncryptedProjection(meta, select) ?? [])];

  const attached = getEntityRuntime(
    meta.target as typeof YdbBaseEntity,
  ).encryption;
  const enrolled = isEntityEnvelopeEnrolled(meta, attached?.runtime);
  if (enrolled && meta.encryptedFields.length) {
    for (const column of [ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN]) {
      if (!result.includes(column)) result.push(column);
    }
    // The reader authenticates every envelope field against the complete
    // entity PK and AAD binding, even when the projection carries no
    // encrypted value at all (e.g. a name-only projection).
    for (const column of [...meta.primaryKeys, ...meta.aadFields]) {
      if (!result.includes(column)) result.push(column);
    }
    let binding = attached?.config.tenantBinding;
    if (!binding) {
      try {
        binding = resolveTenantBinding(meta.target as typeof YdbBaseEntity);
      } catch {
        binding = undefined;
      }
    }
    for (const column of binding?.columns ?? []) {
      if (!result.includes(column.column)) result.push(column.column);
    }
  }

  for (const column of getShadowJoinColumns(
    meta.target as typeof YdbBaseEntity,
  )) {
    if (!result.includes(column.databaseName)) {
      result.push(column.databaseName);
    }
  }
  return result;
}
