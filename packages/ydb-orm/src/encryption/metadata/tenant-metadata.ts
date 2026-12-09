import type { YdbPrimitive } from '../../core/types.js';
import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getYdbEntityMetadata } from '../../metadata/entity-metadata.js';
import {
  getYdbRelationsMetadata,
  resolvePhysicalPrimaryKey,
} from '../../decorators/relation.decorators.js';
import { YdbEncryptionError } from '../errors.js';
import {
  getExtendedDescriptor,
  getLocalTenantOptions,
  getTenantBindingEntries,
} from './tenant-decorators.js';

/** One primary-key component of a tenant descriptor (declaration order). */
export interface YdbTenantDescriptorPrimaryKey {
  property: string;
  type: YdbPrimitive;
}

/**
 * Canonical tenant keyspace descriptor (spec §8, contract A.11).
 *
 * `name` is the stable keyspace name (public metadata, never random per
 * process); `keysTable` is the physical TEK table of this keyspace.
 */
export interface YdbTenantDescriptor {
  /** Keyspace name; stable public metadata. */
  name: string;
  /** `local` — an `@YdbTenantEntity` business entity; `extended` — a plain descriptor. */
  source: 'local' | 'extended';
  /** Physical TEK table; default `${name}_tenant_keys`. */
  keysTable: string;
  /** Complete tenant PK in declaration order. */
  primaryKey: readonly YdbTenantDescriptorPrimaryKey[];
  /** `source: 'local'` — the entity class owning the tenant business row. */
  localEntity?: typeof YdbBaseEntity;
  /** `source: 'local'` — the entity table name. */
  localTableName?: string;
}

/** A class usable as a tenant descriptor target (local entity or extended). */
export type YdbTenantDescriptorClass = new (...args: any[]) => object;

/** Process registry of extended descriptors, keyed by the exact class. */
const extendedTenantRegistry = new Map<object, YdbTenantDescriptor>();

/** Registry object backing `@YdbExtendedTenant` registration. */
export function getExtendedTenantRegistry(): Map<object, YdbTenantDescriptor> {
  return extendedTenantRegistry;
}

function className(target: object): string {
  return (target as { name?: string }).name ?? 'class';
}

/**
 * Registers an extended tenant descriptor. Re-registration of the same class
 * with a different keyspace is a configuration error (hot-reload or two
 * different declarations of one import path).
 */
export function registerExtendedTenantDescriptor(
  target: object,
  descriptor: YdbTenantDescriptor,
): void {
  const existing = extendedTenantRegistry.get(target);
  if (existing && existing.name !== descriptor.name) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      `@YdbExtendedTenant on ${className(target)}: the class was already registered with ` +
        `tenant name "${existing.name}" and cannot be re-declared as "${descriptor.name}"`,
      { entity: className(target) },
    );
  }
  extendedTenantRegistry.set(target, descriptor);
}

const localTenantDescriptors = new WeakMap<object, YdbTenantDescriptor>();

function buildLocalTenantDescriptor(
  target: object,
): YdbTenantDescriptor | undefined {
  const cached = localTenantDescriptors.get(target);
  if (cached) return cached;

  const options = getLocalTenantOptions(target);
  if (!options) return undefined;

  const meta = getYdbEntityMetadata(target as new (...args: any[]) => unknown);
  if (!meta) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      `@YdbTenantEntity on ${className(target)}: the class must extend YdbBaseEntity and be ` +
        `decorated with @YdbEntity`,
      { entity: className(target) },
    );
  }

  const name = options.name ?? meta.tableName;
  if (name.trim().length === 0) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      `@YdbTenantEntity on ${className(target)}: the keyspace name must be a non-empty string`,
      { entity: className(target) },
    );
  }

  const physical = resolvePhysicalPrimaryKey(
    target as unknown as typeof YdbBaseEntity,
  );
  if (physical.length === 0) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      `@YdbTenantEntity on ${className(target)}: a tenant keyspace requires at least one ` +
        `primary key component`,
      { entity: className(target) },
    );
  }

  const descriptor: YdbTenantDescriptor = Object.freeze({
    name,
    source: 'local' as const,
    keysTable: options.keysTable ?? `${name}_tenant_keys`,
    primaryKey: Object.freeze(
      physical.map((component) => ({
        property: component.property,
        type: component.type,
      })),
    ),
    localEntity: target as unknown as typeof YdbBaseEntity,
    localTableName: meta.tableName,
  });
  localTenantDescriptors.set(target, descriptor);
  return descriptor;
}

/** Local `@YdbTenantEntity` descriptor of a class, when it is marked. */
export function getLocalTenantDescriptor(
  target: object,
): YdbTenantDescriptor | undefined {
  return buildLocalTenantDescriptor(target);
}

/**
 * Resolves the descriptor of a class (local entity or extended descriptor).
 * Throws a configuration error when the class is not a tenant descriptor.
 */
export function getTenantDescriptor(
  cls: YdbTenantDescriptorClass,
): YdbTenantDescriptor;
export function getTenantDescriptor(cls: object): YdbTenantDescriptor;
export function getTenantDescriptor(cls: object): YdbTenantDescriptor {
  const local = buildLocalTenantDescriptor(cls);
  if (local) return local;
  const extended = getExtendedDescriptor(cls);
  if (extended) return extended;
  throw new YdbEncryptionError(
    'ENCRYPTION_MODE_INVALID',
    `${(cls as { name?: string }).name ?? 'class'} is not a tenant descriptor ` +
      `(expected @YdbTenantEntity or @YdbExtendedTenant)`,
    { entity: (cls as { name?: string }).name ?? 'class' },
  );
}

function compareByName(a: YdbTenantDescriptor, b: YdbTenantDescriptor): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Discovers the tenant descriptors actually referenced by a configuration
 * (contract A.11): local `@YdbTenantEntity` entities, descriptors named by an
 * entity's tenant binding, and descriptor classes passed directly. Importing an
 * unused extended descriptor creates no tables — it is not returned here.
 *
 * The result is sorted by tenant name so schema/dump output is deterministic.
 */
export function getReferencedTenantDescriptors(
  entities: readonly (typeof YdbBaseEntity | YdbTenantDescriptorClass)[],
): YdbTenantDescriptor[] {
  const found = new Map<string, YdbTenantDescriptor>();
  const add = (descriptor: YdbTenantDescriptor): void => {
    const existing = found.get(descriptor.name);
    if (!existing) {
      found.set(descriptor.name, descriptor);
      return;
    }
    if (existing.keysTable !== descriptor.keysTable) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `tenant descriptors "${descriptor.name}" and "${descriptor.name}" declare ` +
          `different keys tables ("${existing.keysTable}" and "${descriptor.keysTable}")`,
        { keyspace: descriptor.name },
      );
    }
  };

  for (const cls of entities) {
    const extended = getExtendedDescriptor(cls);
    if (extended) add(extended);

    const local = getLocalTenantDescriptor(cls);
    if (local) add(local);

    for (const entry of getTenantBindingEntries(cls)) {
      if (entry.kind === 'navigation') {
        const relation = getYdbRelationsMetadata(cls).find(
          (candidate) =>
            candidate.propertyKey === entry.propertyKey &&
            candidate.tenantBinding === true,
        );
        if (!relation) continue;
        const target = relation.target();
        const targetLocal = getLocalTenantDescriptor(target);
        if (targetLocal) {
          add(targetLocal);
          continue;
        }
        const targetExtended = getExtendedDescriptor(target);
        if (targetExtended) add(targetExtended);
        continue;
      }
      let descriptorClass: YdbTenantDescriptorClass | undefined;
      try {
        descriptorClass = entry.descriptor();
      } catch {
        descriptorClass = undefined;
      }
      if (!descriptorClass) continue;
      add(getTenantDescriptor(descriptorClass));
    }
  }

  return [...found.values()].sort(compareByName);
}
