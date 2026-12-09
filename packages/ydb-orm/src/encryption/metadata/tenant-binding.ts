import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getYdbEntityMetadata } from '../../metadata/entity-metadata.js';
import {
  getYdbRelationsMetadata,
  resolvePhysicalPrimaryKey,
} from '../../decorators/relation.decorators.js';
import { getYdbEnumMetadata } from '../../decorators/enum.decorator.js';
import { resolveRelationJoin } from '../../relations/relation-join-columns.js';
import {
  convertEnumToStorage,
  readOwnedTuple,
  readPhysicalKeyComponents,
} from '../../relations/relation-identity.js';
import { YdbEncryptionError } from '../errors.js';
import type {
  ResolvedTenantBinding,
  ResolvedTenantBindingColumnsItem,
} from '../config/effective-config.js';
import {
  getTenantBindingEntries,
  type YdbTenantBindingEntryScalar,
} from './tenant-decorators.js';
import {
  getLocalTenantDescriptor,
  getTenantDescriptor,
  type YdbTenantDescriptor,
  type YdbTenantDescriptorClass,
} from './tenant-metadata.js';

/** Non-throwing descriptor lookup for error-message shaping. */
function getTenantDescriptorSafe(
  target: object,
): YdbTenantDescriptor | undefined {
  try {
    return getTenantDescriptor(target as YdbTenantDescriptorClass);
  } catch {
    return undefined;
  }
}

/** Tenant binding values read from an instance or patch (descriptor PK order). */
export interface TenantBindingValues {
  /** Entity-facing values in descriptor PK order. */
  values: unknown[];
  /** Storage-normalized values (enum conversion applied) in descriptor PK order. */
  stored: unknown[];
}

/** True when the entity declares at least one explicit tenant binding entry. */
export function hasDeclaredTenantBinding(
  entity: typeof YdbBaseEntity,
): boolean {
  return getTenantBindingEntries(entity).length > 0;
}

function ambiguous(entity: typeof YdbBaseEntity, detail: string): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_TENANT_AMBIGUOUS',
    `${entity.name} declares more than one tenant binding (${detail})`,
    { entity: entity.name },
  );
}

function required(entity: typeof YdbBaseEntity, detail: string): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_TENANT_REQUIRED',
    `${detail} for ${entity.name}`,
    { entity: entity.name },
  );
}

function invalidMode(
  entity: typeof YdbBaseEntity,
  detail: string,
  context?: Record<string, string>,
): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_MODE_INVALID',
    `${detail} (entity ${entity.name})`,
    { entity: entity.name, ...(context ?? {}) },
  );
}

function selfBinding(entity: typeof YdbBaseEntity): ResolvedTenantBinding {
  const descriptor = getLocalTenantDescriptor(entity);
  if (!descriptor) {
    return invalidMode(
      entity,
      'an implicit self tenant binding requires @YdbTenantEntity',
    );
  }
  const columns: ResolvedTenantBindingColumnsItem[] = resolvePhysicalPrimaryKey(
    entity,
  ).map((component) => ({
    column: component.property,
    property: component.property,
    type: component.type,
    shadow: component.shadow,
  }));
  return { descriptor, kind: 'self', columns };
}

function navigationBinding(
  entity: typeof YdbBaseEntity,
  propertyKey: string,
): ResolvedTenantBinding {
  const relation = getYdbRelationsMetadata(entity).find(
    (candidate) => candidate.propertyKey === propertyKey,
  );
  if (!relation || relation.tenantBinding !== true) {
    return invalidMode(
      entity,
      `tenant navigation "${propertyKey}" has no @YdbTenant relation metadata`,
    );
  }
  const target = relation.target();
  let descriptor: YdbTenantDescriptor;
  try {
    descriptor = getTenantDescriptor(target);
  } catch {
    return invalidMode(
      entity,
      `tenant navigation "${propertyKey}" targets ${target.name}, which is not a tenant descriptor`,
    );
  }

  let join;
  try {
    join = resolveRelationJoin(entity, relation);
  } catch (error) {
    return invalidMode(entity, (error as Error).message);
  }
  if (join.direction !== 'owned') {
    return invalidMode(
      entity,
      `tenant navigation "${propertyKey}" must own its foreign key columns`,
    );
  }
  const descriptorPk = descriptor.primaryKey.map((entry) => entry.property);
  const resolvedPk = join.columns.map((column) => column.referencedProperty);
  if (
    descriptorPk.length !== resolvedPk.length ||
    descriptorPk.some((property, index) => property !== resolvedPk[index])
  ) {
    return invalidMode(
      entity,
      `tenant navigation "${propertyKey}" resolves columns for (${resolvedPk.join(', ')}), ` +
        `but tenant "${descriptor.name}" has primary key (${descriptorPk.join(', ')})`,
    );
  }

  return {
    descriptor,
    kind: 'navigation',
    relationProperty: propertyKey,
    columns: join.columns.map((column) => ({
      column: column.databaseName,
      property: column.referencedProperty,
      type: column.type,
      shadow: column.shadow,
    })),
  };
}

function scalarBinding(
  entity: typeof YdbBaseEntity,
  entries: readonly YdbTenantBindingEntryScalar[],
): ResolvedTenantBinding {
  const groups = new Map<
    YdbTenantDescriptorClass,
    YdbTenantBindingEntryScalar[]
  >();
  for (const entry of entries) {
    const descriptorClass = entry.descriptor();
    const group = groups.get(descriptorClass);
    if (group) group.push(entry);
    else groups.set(descriptorClass, [entry]);
  }
  if (groups.size > 1) {
    return ambiguous(
      entity,
      `scalar @YdbTenantKey properties target ${groups.size} different tenant descriptors`,
    );
  }
  const [descriptorClass, group] = [...groups.entries()][0];
  const descriptor = getTenantDescriptor(descriptorClass);
  const meta = getYdbEntityMetadata(entity);
  if (!meta) {
    return invalidMode(entity, 'entity metadata is missing');
  }

  const byDescriptorProperty = new Map<
    string,
    ResolvedTenantBindingColumnsItem
  >();
  for (const entry of group) {
    const pk = descriptor.primaryKey.find(
      (component) => component.property === entry.descriptorProperty,
    );
    if (!pk) {
      return invalidMode(
        entity,
        `@YdbTenantKey on "${entry.propertyKey}" selects "${entry.descriptorProperty}", ` +
          `which is not a primary-key component of tenant "${descriptor.name}"`,
      );
    }
    const columnType = meta.schema[entry.propertyKey];
    if (!columnType) {
      return invalidMode(
        entity,
        `@YdbTenantKey on "${entry.propertyKey}": the property is not a declared ` +
          `@YdbColumn/@YdbPrimaryColumn column`,
      );
    }
    if (columnType !== pk.type) {
      return invalidMode(
        entity,
        `@YdbTenantKey on "${entry.propertyKey}" has type ${columnType}, but ` +
          `tenant "${descriptor.name}".${pk.property} is ${pk.type}; ` +
          `tenant FK columns must match the referenced primary key type exactly`,
        { column: entry.propertyKey, expected: pk.type, actual: columnType },
      );
    }
    if (byDescriptorProperty.has(pk.property)) {
      return invalidMode(
        entity,
        `@YdbTenantKey: more than one property maps to tenant "${descriptor.name}".${pk.property}`,
      );
    }
    byDescriptorProperty.set(pk.property, {
      column: entry.propertyKey,
      property: pk.property,
      type: columnType,
      shadow: false,
    });
  }

  if (byDescriptorProperty.size !== descriptor.primaryKey.length) {
    const missing = descriptor.primaryKey
      .map((component) => component.property)
      .filter((property) => !byDescriptorProperty.has(property));
    return required(
      entity,
      `incomplete scalar tenant binding: missing @YdbTenantKey for ` +
        `tenant "${descriptor.name}" primary key component(s) ${missing.join(', ')}`,
    );
  }

  const columns = descriptor.primaryKey.map((component) =>
    byDescriptorProperty.get(component.property)!,
  );
  return {
    descriptor,
    kind: 'scalar',
    scalarProperties: columns.map((column) => column.column),
    columns,
  };
}

/**
 * Resolves the entity's single cryptographic tenant binding (contract B.7).
 *
 * - at most one binding: two relations, navigation + scalar, or two scalar
 *   descriptor groups fail ENCRYPTION_TENANT_AMBIGUOUS;
 * - a local `@YdbTenantEntity` entity without an explicit binding binds to
 *   itself; an explicit binding must target itself;
 * - an incomplete scalar binding fails ENCRYPTION_TENANT_REQUIRED.
 *
 * Returns undefined when the entity declares no binding and is not a local
 * tenant entity.
 */
export function resolveTenantBinding(
  entity: typeof YdbBaseEntity,
): ResolvedTenantBinding | undefined {
  const entries = getTenantBindingEntries(entity);
  const navigation = entries.filter((entry) => entry.kind === 'navigation');
  const scalar = entries.filter(
    (entry): entry is YdbTenantBindingEntryScalar => entry.kind === 'scalar',
  );
  const localDescriptor = getLocalTenantDescriptor(entity);

  if (navigation.length > 1) {
    return ambiguous(
      entity,
      `@YdbTenant on ${navigation
        .map((entry) => `"${entry.propertyKey}"`)
        .join(', ')}`,
    );
  }
  if (navigation.length > 0 && scalar.length > 0) {
    return ambiguous(entity, 'navigation @YdbTenant and scalar @YdbTenantKey');
  }

  if (navigation.length === 1) {
    if (localDescriptor) {
      const target = getYdbRelationsMetadata(entity)
        .find(
          (candidate) => candidate.propertyKey === navigation[0].propertyKey,
        )
        ?.target();
      const targetDescriptor = target
        ? (getLocalTenantDescriptor(target) ?? getTenantDescriptorSafe(target))
        : undefined;
      if (!targetDescriptor || targetDescriptor.name !== localDescriptor.name) {
        return ambiguous(
          entity,
          `the local tenant entity binds to foreign keyspace "${targetDescriptor?.name ?? target?.name ?? '?'}"`,
        );
      }
      return selfBinding(entity);
    }
    return navigationBinding(entity, navigation[0].propertyKey);
  }

  if (scalar.length > 0) {
    if (localDescriptor) {
      for (const entry of scalar) {
        if (entry.descriptor() !== entity) {
          return ambiguous(
            entity,
            `the local tenant entity binds to foreign keyspace "${entry.descriptor().name}"`,
          );
        }
      }
      return selfBinding(entity);
    }
    return scalarBinding(entity, scalar);
  }

  return localDescriptor ? selfBinding(entity) : undefined;
}

function enumFor(
  entity: typeof YdbBaseEntity,
  property: string,
): ReturnType<typeof getYdbEnumMetadata>[number] | undefined {
  return getYdbEnumMetadata(entity).find(
    (item) => item.propertyKey === property,
  );
}

/**
 * Reads the entity's tenant binding components from an instance or patch
 * (contract B.5): navigation components reuse the relation shadow-FK store,
 * scalar components read the declared columns, self bindings read the physical
 * PK. A missing/null component fails ENCRYPTION_TENANT_REQUIRED before SQL.
 *
 * Returns undefined when the entity has no tenant binding at all (per-entity
 * rows may still declare an optional binding).
 */
export function readTenantBindingComponents(
  entityClass: typeof YdbBaseEntity,
  source: Record<string, any>,
): TenantBindingValues | undefined {
  const binding = resolveTenantBinding(entityClass);
  if (!binding) return undefined;

  if (binding.kind === 'navigation') {
    const relation = getYdbRelationsMetadata(entityClass).find(
      (candidate) => candidate.propertyKey === binding.relationProperty,
    );
    if (!relation) {
      return required(entityClass, 'tenant navigation relation is missing');
    }
    const tuple = readOwnedTuple(
      entityClass,
      resolveRelationJoin(entityClass, relation),
      source,
    );
    if (tuple.state !== 'complete') {
      return required(
        entityClass,
        `incomplete tenant navigation "${binding.relationProperty}" (${tuple.state})`,
      );
    }
    return { values: tuple.values, stored: tuple.stored };
  }

  if (binding.kind === 'scalar') {
    const properties = binding.scalarProperties ?? [];
    const values: unknown[] = [];
    const stored: unknown[] = [];
    for (const property of properties) {
      const value = source[property];
      if (value === null || value === undefined) {
        return required(
          entityClass,
          `tenant binding column "${property}" is missing or null`,
        );
      }
      values.push(value);
      stored.push(convertEnumToStorage(value, enumFor(entityClass, property)));
    }
    return { values, stored };
  }

  const components = readPhysicalKeyComponents(entityClass, source);
  if (
    components.length === 0 ||
    components.some(
      (component) => !component.present || component.value === null,
    )
  ) {
    return required(entityClass, 'the complete tenant primary key is required');
  }
  return {
    values: components.map((component) => component.value),
    stored: components.map((component) => component.stored),
  };
}
