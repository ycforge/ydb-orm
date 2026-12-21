import type { YdbBaseEntity } from '../entity/base-entity.js';
import { getEntityRuntime } from '../entity/entity-runtime.js';
import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import { blindIndexColumnName } from '../decorators/encryption.decorator.js';
import { isReservedEncryptionColumn } from '../encryption/envelope/columns.js';
import { resolveTenantBinding } from '../encryption/metadata/tenant-binding.js';
import {
  getPhysicalPrimaryKeys,
  getShadowJoinColumns,
} from '../relations/relation-join-columns.js';
import {
  getPhysicalDbSchema,
  isEntityEnvelopeEnrolled,
} from './physical-columns.js';

export type ProtectedSourceReason =
  'encrypted' | 'managed' | 'binding' | 'unknown';

export interface ProtectedSourceInfo {
  protected: boolean;
  reason?: ProtectedSourceReason;
}

/** Physical tenant-binding columns of an entity, when one is declared. */
export function getEntityTenantBindingColumns(
  entityClass: typeof YdbBaseEntity,
): Set<string> {
  const columns = new Set<string>();
  const attached = getEntityRuntime(entityClass).encryption;
  let binding = attached?.config.tenantBinding;
  if (!binding) {
    try {
      binding = resolveTenantBinding(entityClass);
    } catch {
      binding = undefined;
    }
  }
  for (const column of binding?.columns ?? []) columns.add(column.column);
  return columns;
}

/**
 * Shared protected-source classification for raw projections, updateWhere
 * returning and keyset ordering.
 */
export function classifyProtectedSource(
  meta: YdbEntityMetadata,
  column: string,
): ProtectedSourceInfo {
  if (isReservedEncryptionColumn(column)) {
    return { protected: true, reason: 'managed' };
  }
  const dbSchema = getPhysicalDbSchema(meta);
  if (!Object.hasOwn(dbSchema, column)) {
    return { protected: true, reason: 'unknown' };
  }
  const encrypted = meta.encryptedFields.some(
    (field) => field.propertyKey === column,
  );
  if (encrypted) return { protected: true, reason: 'encrypted' };

  const blindIndexColumns = new Set(
    meta.encryptedFields
      .filter((field) => field.blindIndex)
      .map((field) => blindIndexColumnName(field.propertyKey)),
  );
  const shadowColumns = new Set(
    getShadowJoinColumns(meta.target as typeof YdbBaseEntity).map(
      (shadow) => shadow.databaseName,
    ),
  );
  if (blindIndexColumns.has(column) || shadowColumns.has(column)) {
    return { protected: true, reason: 'managed' };
  }

  const hasEncryption =
    meta.encryptedFields.length > 0 ||
    isEntityEnvelopeEnrolled(meta) ||
    meta.aadFields.length > 0;
  if (meta.aadFields.includes(column)) {
    return { protected: true, reason: 'binding' };
  }
  if (
    getEntityTenantBindingColumns(meta.target as typeof YdbBaseEntity).has(
      column,
    )
  ) {
    return { protected: true, reason: 'binding' };
  }
  if (hasEncryption && getPhysicalPrimaryKeys(meta).includes(column)) {
    return { protected: true, reason: 'binding' };
  }
  return { protected: false };
}
