import 'reflect-metadata';
import type { YdbPrimitive } from '../../core/types.js';
import {
  defineRelation,
  resolvePropertySelector,
  type RelationMetadata,
} from '../../decorators/relation.decorators.js';
import type { YdbBaseEntity } from '../../entity/base-entity.js';
import { getYdbEntityMetadata } from '../../metadata/entity-metadata.js';
import { YdbEncryptionError } from '../errors.js';
import {
  getExtendedTenantRegistry,
  registerExtendedTenantDescriptor,
  type YdbTenantDescriptor,
  type YdbTenantDescriptorClass,
} from './tenant-metadata.js';

/** Metadata key of the `@YdbTenantEntity` marker. */
export const YDB_TENANT_DESCRIPTOR_KEY = 'ydb:tenant:descriptor';
/** Metadata key of the `@YdbExtendedTenantPK` primary-key list. */
export const YDB_EXTENDED_TENANT_PK_KEY = 'ydb:tenant:extendedPk';
/** Metadata key of the entity → tenant binding entries. */
export const YDB_TENANT_BINDING_KEY = 'ydb:tenant:binding';

/** Options of `@YdbTenantEntity`. */
export interface YdbTenantEntityOptions {
  /** Keyspace name; defaults to the `@YdbEntity` table name. */
  name?: string;
  /** TEK table name; defaults to `${name}_tenant_keys`. */
  keysTable?: string;
}

/** Options of `@YdbExtendedTenant`. */
export interface YdbExtendedTenantOptions {
  /** TEK table name; defaults to `${name}_tenant_keys`. */
  keysTable?: string;
}

/** Options of `@YdbTenant`. */
export interface YdbTenantOptions {
  /** Include every generated FK component in the owning primary key. */
  primary?: boolean;
}

/** One primary-key component of an extended tenant descriptor. */
export interface YdbExtendedTenantPkEntry {
  property: string;
  type: YdbPrimitive;
}

/** Navigation-based tenant binding (`@YdbTenant`). */
export interface YdbTenantBindingEntryNavigation {
  kind: 'navigation';
  propertyKey: string;
}

/** Scalar tenant binding (`@YdbTenantKey`). */
export interface YdbTenantBindingEntryScalar {
  kind: 'scalar';
  /** Decorated column on the owning entity. */
  propertyKey: string;
  /** Lazy identity of the tenant descriptor class. */
  descriptor: () => YdbTenantDescriptorClass;
  /** Referenced descriptor PK property. */
  descriptorProperty: string;
}

export type YdbTenantBindingEntry =
  YdbTenantBindingEntryNavigation | YdbTenantBindingEntryScalar;

const VALID_PRIMITIVES: ReadonlySet<string> = new Set([
  'Uuid',
  'Utf8',
  'Bytes',
  'Int32',
  'Int64',
  'Bool',
  'Double',
  'Float',
  'Date',
  'Datetime',
  'Timestamp',
  'Json',
  'JsonDocument',
]);

/** Structural check: does the class look like a YdbBaseEntity subclass? */
function looksLikeEntityClass(target: unknown): boolean {
  return (
    typeof target === 'function' &&
    typeof (target as { findAll?: unknown }).findAll === 'function'
  );
}

function className(target: object): string {
  return (target as { name?: string }).name ?? 'class';
}

function requireEntityShape(target: object, decorator: string): void {
  if (
    !looksLikeEntityClass(target) ||
    getYdbEntityMetadata(
      target as unknown as new (...args: any[]) => unknown,
    ) === undefined
  ) {
    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      `${decorator} on ${className(target)}: the class must extend YdbBaseEntity and be decorated with @YdbEntity`,
      { decorator },
    );
  }
}

/**
 * Marks an entity as a local tenant keyspace (spec §8.1, contract B.2).
 *
 * `name` defaults to the entity table name and `keysTable` to
 * `${name}_tenant_keys`; both are resolved at descriptor build time, when the
 * entity metadata already exists. A local tenant entity with encrypted fields
 * is its own tenant keyspace (implicit self-binding).
 */
export function YdbTenantEntity(
  options?: YdbTenantEntityOptions,
): ClassDecorator {
  return (target) => {
    requireEntityShape(target, '@YdbTenantEntity');
    const stored = Object.freeze({
      ...(options?.name !== undefined ? { name: options.name } : {}),
      ...(options?.keysTable !== undefined
        ? { keysTable: options.keysTable }
        : {}),
    });
    Reflect.defineMetadata(YDB_TENANT_DESCRIPTOR_KEY, stored, target);
  };
}

/** Reads the own `@YdbTenantEntity` options (undefined when not marked). */
export function getLocalTenantOptions(
  target: object,
): YdbTenantEntityOptions | undefined {
  return Reflect.getOwnMetadata(YDB_TENANT_DESCRIPTOR_KEY, target) as
    YdbTenantEntityOptions | undefined;
}

/**
 * Declares an extended tenant descriptor for a tenant owned by another service
 * (spec §8.2, contract B.3). The class must not be an entity: no repository
 * and no data table are created for it.
 */
export function YdbExtendedTenant(
  name: string,
  options?: YdbExtendedTenantOptions,
): ClassDecorator {
  return (target) => {
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `@YdbExtendedTenant on ${target.name}: the tenant name must be a non-empty string`,
      );
    }
    if (
      looksLikeEntityClass(target) ||
      getYdbEntityMetadata(
        target as unknown as new (...args: any[]) => unknown,
      ) !== undefined
    ) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `@YdbExtendedTenant on ${target.name}: an extended tenant descriptor must not extend ` +
          `YdbBaseEntity or be decorated with @YdbEntity (no repository/table is created)`,
      );
    }
    const primaryKey = getExtendedTenantPkEntries(target);
    if (primaryKey.length === 0) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `@YdbExtendedTenant("${name}") on ${target.name}: declare at least one ` +
          `@YdbExtendedTenantPK primary key component`,
      );
    }
    const descriptor: YdbTenantDescriptor = Object.freeze({
      name,
      source: 'extended',
      keysTable: options?.keysTable ?? `${name}_tenant_keys`,
      primaryKey: Object.freeze(
        primaryKey.map((entry) => Object.freeze({ ...entry })),
      ),
    });
    registerExtendedTenantDescriptor(target, descriptor);
  };
}

/**
 * Declares one primary-key component of an extended tenant descriptor
 * (contract B.4). Components keep source declaration order.
 */
export function YdbExtendedTenantPK(type: YdbPrimitive): PropertyDecorator {
  return (target, propertyKey) => {
    const property = propertyKey as string;
    if (typeof property !== 'string' || property.length === 0) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `@YdbExtendedTenantPK on ${target.constructor.name}: a tenant PK component ` +
          `must be declared as a string-named property`,
      );
    }
    if (typeof type !== 'string' || !VALID_PRIMITIVES.has(type)) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `@YdbExtendedTenantPK("${String(type)}") on ${target.constructor.name}.${property}: ` +
          `not a valid YdbPrimitive`,
      );
    }
    const constructor = target.constructor;
    const inherited: YdbExtendedTenantPkEntry[] =
      Reflect.getMetadata(YDB_EXTENDED_TENANT_PK_KEY, constructor) || [];
    if (inherited.some((entry) => entry.property === property)) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `@YdbExtendedTenantPK on ${constructor.name}.${property}: the property is ` +
          `declared more than once`,
      );
    }
    // Property decorators run in declaration order, so appending keeps the
    // declared component order (locked by a three-field test).
    Reflect.defineMetadata(
      YDB_EXTENDED_TENANT_PK_KEY,
      [...inherited, { property, type }],
      constructor,
    );
  };
}

/** Reads the declared extended descriptor PK components in declaration order. */
export function getExtendedTenantPkEntries(
  target: object,
): YdbExtendedTenantPkEntry[] {
  return (
    (Reflect.getMetadata(YDB_EXTENDED_TENANT_PK_KEY, target) as
      YdbExtendedTenantPkEntry[] | undefined) ?? []
  );
}

/** Registered extended descriptor of the exact class (no inheritance). */
export function getExtendedDescriptor(
  target: object,
): YdbTenantDescriptor | undefined {
  return getExtendedTenantRegistry().get(target);
}

/** True when the class was registered as an extended tenant descriptor. */
export function isExtendedTenantDescriptor(
  target: unknown,
): target is YdbTenantDescriptorClass {
  return (
    typeof target === 'function' && getExtendedDescriptor(target) !== undefined
  );
}

function readBindingEntries(constructor: object): YdbTenantBindingEntry[] {
  return (
    (Reflect.getMetadata(YDB_TENANT_BINDING_KEY, constructor) as
      YdbTenantBindingEntry[] | undefined) ?? []
  );
}

function writeBindingEntry(
  constructor: object,
  entry: YdbTenantBindingEntry,
): void {
  // Copy-on-write: the inherited array is never mutated in place.
  const inherited = readBindingEntries(constructor);
  const next = [
    ...inherited.filter((item) => item.propertyKey !== entry.propertyKey),
    entry,
  ];
  Reflect.defineMetadata(YDB_TENANT_BINDING_KEY, next, constructor);
}

/**
 * Declares an entity's cryptographic tenant binding through a navigation
 * relation (spec §8.3, contract B.5).
 *
 * Reuses `defineRelation` (ManyToOne, relation-owned shadow FK columns): this
 * decorator adds no relation rules of its own beyond marking the property as
 * the tenant binding. A second relation declaration on the property is
 * rejected in either decorator order.
 */
export function YdbTenant(
  target: () => typeof YdbBaseEntity,
  options?: YdbTenantOptions,
): PropertyDecorator {
  return (prototype, propertyKey) => {
    const property = propertyKey as string;
    const relation: RelationMetadata & { tenantBinding: true } = {
      propertyKey: property,
      type: 'many-to-one',
      target,
      shadow: true,
      primary: options?.primary === true,
      tenantBinding: true,
    };
    defineRelation(prototype, relation);
    writeBindingEntry((prototype as any).constructor, {
      kind: 'navigation',
      propertyKey: property,
    });
  };
}

/**
 * Declares a scalar tenant binding component (spec §8.4, contract B.6).
 *
 * Multiple declarations targeting different PK components of the same
 * descriptor form one composite binding. The decorated property must be a
 * declared column whose type equals the referenced descriptor PK type exactly.
 */
export function YdbTenantKey(
  target: () => YdbTenantDescriptorClass,
  selector: (tenant: any) => any,
): PropertyDecorator {
  return (prototype, propertyKey) => {
    const property = propertyKey as string;
    const where = `@YdbTenantKey on ${(prototype as any).constructor.name}.${property}`;
    const descriptorProperty = resolvePropertySelector(
      selector,
      'tenant key selector',
      where,
    );
    writeBindingEntry((prototype as any).constructor, {
      kind: 'scalar',
      propertyKey: property,
      descriptor: target,
      descriptorProperty,
    });
  };
}

/** Reads the entity's declared tenant binding entries (inherited entries included). */
export function getTenantBindingEntries(
  constructor: object,
): YdbTenantBindingEntry[] {
  return readBindingEntries(constructor);
}

/** Removes the entity's binding entries (test helper for re-decoration). */
export function clearTenantBindingEntries(constructor: object): void {
  Reflect.deleteMetadata(YDB_TENANT_BINDING_KEY, constructor);
}
