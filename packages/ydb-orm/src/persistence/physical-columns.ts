import type { YdbPrimitive } from '../core/types.js';
import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import { blindIndexColumnName } from '../decorators/encryption.decorator.js';
import { getShadowJoinColumns } from '../relations/relation-join-columns.js';
import { getEntityRuntime } from '../entity/entity-runtime.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { getEntityEncryptionOptions as getDecoratorOptions } from '../encryption/decorators/entity-encryption.decorator.js';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
} from '../encryption/envelope/columns.js';

/**
 * Physical column helpers shared by SELECT projections, the query builder,
 * relation fetch and schema tooling (plan AD-4).
 */

/**
 * Enrollment rule (contract E.4): an entity receives envelope columns when it
 * has `@YdbEncryption` (with a non-Legacy effective mode) or its effective mode
 * for the current configuration is not `legacy`. Legacy-only entities without
 * the decorator keep their exact physical schema.
 */
export function isEntityEnvelopeEnrolled(
  meta: YdbEntityMetadata,
  runtime?: { getEntityConfig(entity: typeof YdbBaseEntity): { mode: string } },
): boolean {
  const decorator = getDecoratorOptions(meta.target);
  if (decorator?.mode !== undefined) {
    return decorator.mode !== 'legacy';
  }
  const attached = getEntityRuntime(
    meta.target as typeof YdbBaseEntity,
  ).encryption;
  if (attached) return attached.config.mode !== 'legacy';
  if (runtime) {
    try {
      return (
        runtime.getEntityConfig(meta.target as typeof YdbBaseEntity).mode !==
        'legacy'
      );
    } catch {
      return false;
    }
  }
  // Metadata-only usage (dump/schema without a bootstrapped runtime): presence
  // of the decorator is the strongest signal available.
  return decorator !== undefined;
}

/** Synthetic envelope columns for an enrolled entity. */
export function getEncryptionSyntheticColumns(
  _meta: YdbEntityMetadata,
  enrolled: boolean,
): Record<string, YdbPrimitive> {
  if (!enrolled) return {};
  return {
    [ENVELOPE_SCHEME_COLUMN]: 'Utf8',
    [ENVELOPE_COLUMN]: 'Bytes',
  };
}

/**
 * Complete physical schema: declared columns, blind-index columns, relation
 * shadow FKs and (for enrolled entities) the envelope columns.
 */
export function getPhysicalDbSchema(
  meta: YdbEntityMetadata,
): Record<string, YdbPrimitive> {
  const schema: Record<string, YdbPrimitive> = { ...meta.schema };
  for (const ef of meta.encryptedFields) {
    if (ef.blindIndex) schema[blindIndexColumnName(ef.propertyKey)] = 'Utf8';
  }
  for (const column of getShadowJoinColumns(
    meta.target as typeof YdbBaseEntity,
  )) {
    schema[column.databaseName] = column.type;
  }
  Object.assign(
    schema,
    getEncryptionSyntheticColumns(meta, isEntityEnvelopeEnrolled(meta)),
  );
  return schema;
}

/** Default SELECT projection as physical column names. */
export function buildPhysicalDefaultSelect(meta: YdbEntityMetadata): string[] {
  const columns = [
    ...Object.keys(meta.schema),
    ...getShadowJoinColumns(meta.target as typeof YdbBaseEntity).map(
      (column) => column.databaseName,
    ),
    ...Object.keys(
      getEncryptionSyntheticColumns(meta, isEntityEnvelopeEnrolled(meta)),
    ),
  ];
  return columns;
}
