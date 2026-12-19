import type { YdbBaseEntity } from '../entity/base-entity.js';
import type { YdbPrimitive } from '../core/types.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import {
  getYdbEnumMetadata,
  type YdbEnumMeta,
} from '../decorators/enum.decorator.js';
import { canonicalStoredValue } from '../core/canonical-value.js';
import { valueIdentityKey } from '../core/value-identity.js';
import {
  getEntityJoinModel,
  getShadowJoinColumns,
  type ResolvedRelationJoin,
  type YdbRelationJoinColumn,
} from './relation-join-columns.js';
import {
  getShadowValue,
  hasShadowValue,
} from '../persistence/relation-shadow-store.js';

export type OwnedTupleState = 'absent' | 'null' | 'partial' | 'complete';

export interface OwnedTuple {
  state: OwnedTupleState;
  /** Entity-facing values (enum string for Int32 enums), one per column. */
  values: unknown[];
  /** Storage values after enum conversion, one per column. */
  stored: unknown[];
  /** Canonical identity key; only for 'complete'. */
  key?: string;
}

function enumFor(
  target: new (...args: any[]) => any,
  property: string,
): YdbEnumMeta | undefined {
  return getYdbEnumMetadata(target).find(
    (item) => item.propertyKey === property,
  );
}

/**
 * Converts an entity-facing enum value (label/name) to the value actually
 * stored by YDB. The input must be entity-facing: raw `Int32` ordinals are not
 * interpreted and must be used directly where a stored value is expected.
 */
export function convertEnumToStorage(
  value: unknown,
  enumMeta: YdbEnumMeta | undefined,
): unknown {
  if (!enumMeta || value === null || value === undefined) return value;
  let str: string;
  if (typeof value === 'string') {
    str = value;
  } else if (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  ) {
    str = String(value);
  } else {
    throw new Error(
      `Invalid enum value for field "${enumMeta.propertyKey}": expected a string or number.`,
    );
  }
  if (!enumMeta.values.includes(str)) {
    throw new Error(
      `Invalid enum value "${String(value)}" for field "${enumMeta.propertyKey}". Allowed: ${enumMeta.values.join(', ')}`,
    );
  }
  return enumMeta.storage === 'Int32' ? enumMeta.values.indexOf(str) : str;
}

/**
 * Reads the relation FK tuple of an instance/patch. Per component the source
 * priority is declared (adopted) column → navigation object → shadow store;
 * an own navigation `null` short-circuits to a null relation.
 */
export function readOwnedTuple(
  owner: typeof YdbBaseEntity,
  join: ResolvedRelationJoin,
  source: Record<string, any>,
): OwnedTuple {
  const relation = join.relation;
  const navOwn = Object.hasOwn(source, relation.propertyKey);
  const nav = navOwn ? source[relation.propertyKey] : undefined;
  const navObject =
    nav !== null && typeof nav === 'object'
      ? (nav as Record<string, any>)
      : undefined;
  const mainIsExplicit =
    join.direction === 'owned' && join.relation.joinColumn !== undefined;
  if (!mainIsExplicit && navOwn && nav === null) {
    return {
      state: 'null',
      values: join.columns.map(() => null),
      stored: join.columns.map(() => null),
    };
  }
  const navComponents =
    navObject && !mainIsExplicit
      ? readPhysicalKeyComponents(join.target, navObject)
      : undefined;
  const declaredEntity =
    join.direction === 'inverse' ? join.target : join.owner;

  const values: unknown[] = [];
  const stored: unknown[] = [];
  let nulls = 0;
  let present = 0;

  for (const column of join.columns) {
    let value: unknown;
    let known = false;
    let fromNav = false;
    let navStored: unknown;

    if (
      column.sourceProperty !== undefined &&
      Object.hasOwn(source, column.sourceProperty)
    ) {
      value = source[column.sourceProperty];
      known = value !== undefined;
    }
    if (!known) {
      const navComponent = navComponents?.find(
        (component) => component.field === column.referencedProperty,
      );
      if (navComponent?.present) {
        value = navComponent.value;
        known = value !== undefined;
        fromNav = true;
        navStored = navComponent.stored;
      }
    }
    if (!known && hasShadowValue(source, column.databaseName)) {
      value = getShadowValue(source, column.databaseName);
      known = true;
    }

    if (!known) {
      values.push(undefined);
      stored.push(undefined);
      continue;
    }
    if (value === null) {
      nulls += 1;
      values.push(null);
      stored.push(null);
      continue;
    }

    present += 1;
    values.push(value);
    if (fromNav) {
      stored.push(navStored);
    } else if (column.sourceProperty !== undefined) {
      stored.push(
        convertEnumToStorage(
          value,
          enumFor(declaredEntity, column.sourceProperty),
        ),
      );
    } else {
      stored.push(value);
    }
  }

  // An all-null tuple means "no relation" only when EVERY component is known
  // and NULL. A component that was not projected/stored is unknown: the
  // navigation stays untouched instead of becoming `null` (contract §6).
  const known = present + nulls;
  let state: OwnedTupleState;
  if (known < join.columns.length) {
    state = 'absent';
  } else if (present === join.columns.length) {
    state = 'complete';
  } else if (nulls === join.columns.length) {
    state = 'null';
  } else {
    state = 'partial';
  }

  return {
    state,
    values,
    stored,
    key:
      state === 'complete'
        ? valueIdentityKey(
            stored.map((value, index) =>
              canonicalStoredValue(
                relationIdentityType(join, join.columns[index]),
                value,
              ),
            ),
          )
        : undefined,
  };
}

/**
 * Type used for relation identity comparison of a component. For declared
 * explicit columns the referenced target PK type wins: the owner column may
 * legitimately differ (legacy declarations are unchanged), while the identity
 * of the target row is defined by its PK type.
 */
function relationIdentityType(
  join: ResolvedRelationJoin,
  column: YdbRelationJoinColumn,
): YdbPrimitive {
  if (column.shadow) return column.type;
  const referencedEntity =
    join.direction === 'inverse' ? join.owner : join.target;
  const referencedType =
    getYdbEntityMetadata(referencedEntity)?.schema[column.referencedProperty];
  return referencedType ?? column.type;
}

/** Canonical key of an arbitrary complete stored tuple for the given columns. */
export function tupleKey(
  columns: readonly { type: YdbPrimitive }[],
  stored: readonly unknown[],
): string {
  return valueIdentityKey(
    stored.map((value, index) =>
      canonicalStoredValue(columns[index].type, value),
    ),
  );
}

/** Canonical key of a target entity's complete physical primary key tuple. */
export function targetTupleKey(
  target: typeof YdbBaseEntity,
  entity: Record<string, any>,
): string | undefined {
  return physicalTupleKey(target, entity);
}

export interface PhysicalKeyComponent {
  field: string;
  type: YdbPrimitive;
  shadow: boolean;
  present: boolean;
  /** Entity-facing value when present. */
  value: unknown;
  /** Storage-normalized value when present. */
  stored: unknown;
  relationProperty?: string;
}

function shadowColumnRelation(
  owner: typeof YdbBaseEntity,
  databaseName: string,
):
  | {
      column: YdbRelationJoinColumn;
      relationProperty: string;
      target: typeof YdbBaseEntity;
    }
  | undefined {
  const model = getEntityJoinModel(owner);
  for (const relation of model.byProperty.values()) {
    if (relation.direction !== 'owned') continue;
    const column = relation.columns.find(
      (candidate) => candidate.databaseName === databaseName,
    );
    if (column) {
      return {
        column,
        relationProperty: relation.relation.propertyKey,
        target: relation.target,
      };
    }
  }
  return undefined;
}

/**
 * Reads the physical primary key components of an instance/patch: declared
 * components first, then shadow components resolved from the navigation
 * object or the shadow store.
 */
export function readPhysicalKeyComponents(
  owner: typeof YdbBaseEntity,
  source: Record<string, any>,
): PhysicalKeyComponent[] {
  return readPhysicalKeyComponentsInner(owner, source, new Set());
}

function readPhysicalKeyComponentsInner(
  owner: typeof YdbBaseEntity,
  source: Record<string, any>,
  seen: ReadonlySet<typeof YdbBaseEntity>,
): PhysicalKeyComponent[] {
  if (seen.has(owner)) return [];
  const nextSeen = new Set(seen);
  nextSeen.add(owner);
  const meta = getYdbEntityMetadata(owner);
  if (!meta) return [];
  const model = getEntityJoinModel(owner);
  const result: PhysicalKeyComponent[] = [];

  for (const field of model.physicalPrimaryKeys) {
    const relationEntry = shadowColumnRelation(owner, field);
    const declaredType = meta.schema[field];
    const type = relationEntry?.column.type ?? declaredType;
    let value: unknown;
    let known = false;
    let enumMeta: YdbEnumMeta | undefined;
    let navStored: unknown;

    if (Object.hasOwn(source, field)) {
      value = source[field];
      known = value !== undefined;
      enumMeta = declaredType ? enumFor(owner, field) : undefined;
    }
    if (!known && relationEntry && hasShadowValue(source, field)) {
      // Stored physical identity wins over a later mutation of a loaded
      // target object: update/delete must address the row that was read.
      value = getShadowValue(source, field);
      known = value !== undefined;
      enumMeta = undefined;
    }
    if (!known && relationEntry) {
      const nav = source[relationEntry.relationProperty];
      if (nav !== null && typeof nav === 'object') {
        const nested = readPhysicalKeyComponentsInner(
          relationEntry.target,
          nav as Record<string, unknown>,
          nextSeen,
        );
        const component = nested.find(
          (item) => item.field === relationEntry.column.referencedProperty,
        );
        if (component?.present && component.value !== undefined) {
          value = component.value;
          known = true;
          navStored = component.stored;
        }
      }
    }

    result.push({
      field,
      type,
      shadow: !declaredType,
      present: known,
      value,
      stored: known
        ? navStored !== undefined
          ? navStored
          : convertEnumToStorage(value, enumMeta)
        : undefined,
      relationProperty: relationEntry?.relationProperty,
    });
  }

  return result;
}

/** Canonical key of the complete physical primary key, when fully present. */
export function physicalTupleKey(
  owner: typeof YdbBaseEntity,
  source: Record<string, any>,
): string | undefined {
  const components = readPhysicalKeyComponents(owner, source);
  if (
    components.length === 0 ||
    components.some((component) => !component.present)
  ) {
    return undefined;
  }
  return tupleKey(
    components.map((component) => ({
      name: component.field,
      type: component.type,
    })),
    components.map((component) => component.stored),
  );
}

/** Shadow join columns of an entity (re-exported for persistence callers). */
export function shadowColumnsOf(
  target: typeof YdbBaseEntity,
): readonly YdbRelationJoinColumn[] {
  return getShadowJoinColumns(target);
}
