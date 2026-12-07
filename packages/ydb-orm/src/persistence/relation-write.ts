import type { YdbBaseEntity } from '../entity/base-entity.js';
import { YdbRelationError } from '../core/relation-error.js';
import { canonicalStoredValue } from '../core/canonical-value.js';
import {
  getYdbRelationsMetadata,
  type RelationMetadata,
} from '../decorators/relation.decorators.js';
import {
  resolveRelationJoin,
  type ResolvedRelationJoin,
  type YdbRelationJoinColumn,
} from '../relations/relation-join-columns.js';
import {
  convertEnumToStorage,
  readPhysicalKeyComponents,
} from '../relations/relation-identity.js';
import {
  getYdbEnumMetadata,
  type YdbEnumMeta,
} from '../decorators/enum.decorator.js';
import { getShadowValue, hasShadowValue } from './relation-shadow-store.js';
import {
  isUntouchedLoadedRelation,
  loadedRelationSnapshot,
} from './relation-load-state.js';

export type RelationWriteScope = 'insert' | 'update' | 'patch';

export interface RelationWriteValue {
  column: YdbRelationJoinColumn;
  /** Already enum-converted / storage-normalized. */
  value: unknown;
}

export interface RelationWritePlan {
  relation: RelationMetadata;
  join: ResolvedRelationJoin;
  /** Only columns the operation supplies. Empty means "leave unchanged". */
  values: RelationWriteValue[];
  /** All components explicitly NULL. */
  nullRelation: boolean;
}

function where(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): string {
  return `${relation.type} "${relation.propertyKey}" on ${owner.name}`;
}

function enumFor(
  target: new (...args: any[]) => any,
  property: string,
): YdbEnumMeta | undefined {
  return getYdbEnumMetadata(target).find(
    (item) => item.propertyKey === property,
  );
}

function targetComponent(
  join: ResolvedRelationJoin,
  column: YdbRelationJoinColumn,
  nav: Record<string, any>,
): { present: boolean; value: unknown; stored: unknown } {
  const component = readPhysicalKeyComponents(join.target, nav).find(
    (item) => item.field === column.referencedProperty,
  );
  if (!component || !component.present || component.value === undefined) {
    return { present: false, value: undefined, stored: undefined };
  }
  return {
    present: true,
    value: component.value,
    stored: component.stored,
  };
}

function declaredComponent(
  owner: typeof YdbBaseEntity,
  column: YdbRelationJoinColumn,
  source: Record<string, any>,
): { present: boolean; stored: unknown } {
  if (
    column.sourceProperty === undefined ||
    !Object.hasOwn(source, column.sourceProperty)
  ) {
    return { present: false, stored: undefined };
  }
  const value = source[column.sourceProperty];
  if (value === undefined) return { present: false, stored: undefined };
  return {
    present: true,
    stored:
      value === null
        ? null
        : convertEnumToStorage(value, enumFor(owner, column.sourceProperty)),
  };
}

function assertNoConflict(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  columns: readonly YdbRelationJoinColumn[],
  navStored: readonly unknown[],
  source: Record<string, any>,
): void {
  columns.forEach((column, index) => {
    const declared = declaredComponent(owner, column, source);
    if (!declared.present) return;
    if (
      canonicalStoredValue(column.type, declared.stored) !==
      canonicalStoredValue(column.type, navStored[index])
    ) {
      throw new YdbRelationError(
        'RELATION_VALUE_CONFLICT',
        `${where(owner, relation)}: declared "${column.sourceProperty}" and the navigation object disagree ` +
          `on the relation identity (component "${column.referencedProperty}")`,
      );
    }
  });
}

function assertDeclaredTupleComplete(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  join: ResolvedRelationJoin,
  declared: readonly { present: boolean; stored: unknown }[],
): void {
  const present = declared.filter((component) => component.present);
  if (present.length === 0 || present.length === join.columns.length) return;

  const missingColumns = join.columns.filter(
    (_, index) => !declared[index].present,
  );
  const primaryMissing = missingColumns.filter((column) => column.primary);
  if (primaryMissing.length) {
    throw new YdbRelationError(
      'RELATION_VALUE_REQUIRED',
      `${where(owner, relation)}: primary relation component(s) ${primaryMissing
        .map((column) => `"${column.databaseName}"`)
        .join(', ')} are not supplied`,
    );
  }
  throw new YdbRelationError(
    'RELATION_VALUE_INCOMPLETE',
    `${where(owner, relation)}: a composite foreign key must be supplied completely; ` +
      `missing component(s) ${missingColumns
        .map((column) => `"${column.databaseName}"`)
        .join(', ')}`,
  );
}

/**
 * Builds the relation write plan for one entity/patch.
 *
 * Deterministic and side-effect free (`REL-WRITE-05`): the same inputs always
 * produce the same plan, so a retry re-executes identical SQL/parameters.
 */
export function buildRelationWritePlan(
  owner: typeof YdbBaseEntity,
  source: Record<string, any>,
  scope: RelationWriteScope,
): readonly RelationWritePlan[] {
  const plans: RelationWritePlan[] = [];

  for (const relation of getYdbRelationsMetadata(owner)) {
    if (relation.type !== 'many-to-one' || relation.joinColumn !== undefined) {
      // Explicit relations (ManyToOne/OneToOne with a declared join column)
      // are scalar-driven: navigation values never write, override or clear the
      // declared FK. OneToOne has no shadow form.
      continue;
    }
    const join = resolveRelationJoin(owner, relation);
    const primaryRelation = join.columns.some((column) => column.primary);
    const declared = join.columns.map((column) =>
      declaredComponent(owner, column, source),
    );
    let untouchedLoaded = isUntouchedLoadedRelation(
      source,
      relation.propertyKey,
      join.target,
    );
    if (untouchedLoaded) {
      const snapshot = loadedRelationSnapshot(source, relation.propertyKey);
      if (snapshot) {
        join.columns.forEach((column, index) => {
          if (!column.shadow) return;
          if (!hasShadowValue(source, column.databaseName)) return;
          if (
            canonicalStoredValue(
              column.type,
              getShadowValue(source, column.databaseName),
            ) !== snapshot[index]
          ) {
            // loadRelations() refreshed a pending assignment: the property now
            // holds a different identity than the stored tuple.
            untouchedLoaded = false;
          }
        });
      }
    }
    if (untouchedLoaded) {
      // The loader value is untouched, but a partially supplied declared
      // scalar tuple is still invalid before SQL.
      assertDeclaredTupleComplete(owner, relation, join, declared);
      if (!(scope === 'insert' && primaryRelation)) {
        // Loader-produced values never derive, clear or conflict on writes.
        // A primary INSERT may still fall back to the stored physical tuple.
        continue;
      }
    }
    const navOwn = untouchedLoaded
      ? false
      : Object.hasOwn(source, relation.propertyKey);
    const nav = navOwn ? source[relation.propertyKey] : undefined;

    if (
      navOwn &&
      nav !== null &&
      nav !== undefined &&
      (typeof nav !== 'object' || Array.isArray(nav))
    ) {
      throw new YdbRelationError(
        'RELATION_VALUE_INCOMPLETE',
        `${where(owner, relation)}: a navigation value must be a target object, got ${Array.isArray(nav) ? 'array' : typeof nav}`,
      );
    }

    if (navOwn && nav === null) {
      plans.push(nullPlan(owner, relation, join));
      continue;
    }

    if (navOwn && nav !== undefined) {
      const navObject = nav as Record<string, any>;
      const components = join.columns.map((column) =>
        targetComponent(join, column, navObject),
      );
      const missingColumns = join.columns.filter(
        (_, index) => !components[index].present,
      );
      if (missingColumns.length) {
        const primaryMissing = missingColumns.filter(
          (column) => column.primary,
        );
        if (primaryMissing.length) {
          throw new YdbRelationError(
            'RELATION_VALUE_REQUIRED',
            `${where(owner, relation)}: primary relation component(s) ${primaryMissing
              .map((column) => `"${column.databaseName}"`)
              .join(', ')} are not supplied`,
          );
        }
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `${where(owner, relation)}: navigation object is missing target primary key component(s) ` +
            `${missingColumns.map((column) => `"${column.referencedProperty}"`).join(', ')} of ${join.target.name} ` +
            `(expected tuple: ${join.columns.map((column) => column.referencedProperty).join(', ')})`,
        );
      }
      const nullColumns = join.columns.filter(
        (_, index) => components[index].stored === null,
      );
      if (nullColumns.length > 0 && nullColumns.length < components.length) {
        const primaryNull = nullColumns.filter((column) => column.primary);
        if (primaryNull.length) {
          throw new YdbRelationError(
            'RELATION_VALUE_REQUIRED',
            `${where(owner, relation)}: primary relation component(s) ${primaryNull
              .map((column) => `"${column.databaseName}"`)
              .join(', ')} cannot be null`,
          );
        }
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `${where(owner, relation)}: navigation object mixes null and non-null target primary key components`,
        );
      }
      if (nullColumns.length === components.length) {
        plans.push(nullPlan(owner, relation, join));
        continue;
      }

      const navStored = components.map((component) => component.stored);
      assertNoConflict(owner, relation, join.columns, navStored, source);

      if (scope === 'patch' && join.columns.some((column) => column.primary)) {
        throw new Error(
          `Cannot update primary relation "${relation.propertyKey}" of ${owner.name}: ` +
            `primary key columns cannot be changed by updateBy(). ` +
            `Delete and re-insert the row instead.`,
        );
      }

      if (scope === 'update' && join.columns.some((column) => column.primary)) {
        const physicalKey = readPhysicalKeyComponents(owner, source);
        const supplied = new Set(
          join.columns.map((column) => column.databaseName),
        );
        for (const component of physicalKey) {
          if (
            component.shadow &&
            !supplied.has(component.field) &&
            !component.present
          ) {
            throw new YdbRelationError(
              'RELATION_VALUE_REQUIRED',
              `${where(owner, relation)}: component "${component.field}" is not supplied`,
            );
          }
        }
      }

      plans.push({
        relation,
        join,
        values: join.columns.map((column, index) => ({
          column,
          value: navStored[index],
        })),
        nullRelation: false,
      });
      continue;
    }

    // INSERT may persist an already-known stored shadow tuple (e.g. a row
    // loaded with a dangling FK). UPDATE/patch never rewrites stored values
    // unless the caller supplies them.
    const components =
      scope === 'insert' && primaryRelation
        ? join.columns.map((column, index) => {
            if (declared[index].present) return declared[index];
            if (hasShadowValue(source, column.databaseName)) {
              return {
                present: true,
                stored: getShadowValue(source, column.databaseName),
              };
            }
            return { present: false, stored: undefined };
          })
        : declared;
    const presentDeclared = components.filter((component) => component.present);
    const hasDeclared = presentDeclared.length > 0;

    if (
      scope === 'patch' &&
      hasDeclared &&
      join.columns.some((column) => column.primary)
    ) {
      throw new Error(
        `Cannot update primary relation "${relation.propertyKey}" of ${owner.name}: ` +
          `primary key columns cannot be changed by updateBy(). ` +
          `Delete and re-insert the row instead.`,
      );
    }

    if (hasDeclared) {
      const missingColumns = join.columns.filter(
        (_, index) => !components[index].present,
      );
      if (missingColumns.length) {
        const primaryMissing = missingColumns.filter(
          (column) => column.primary,
        );
        if (primaryMissing.length) {
          throw new YdbRelationError(
            'RELATION_VALUE_REQUIRED',
            `${where(owner, relation)}: primary relation component(s) ${primaryMissing
              .map((column) => `"${column.databaseName}"`)
              .join(', ')} are not supplied`,
          );
        }
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `${where(owner, relation)}: a composite foreign key must be supplied completely; ` +
            `missing component(s) ${missingColumns
              .map((column) => `"${column.databaseName}"`)
              .join(', ')}`,
        );
      }
      const nullColumns = join.columns.filter(
        (_, index) => components[index].stored === null,
      );
      if (nullColumns.length > 0 && nullColumns.length < components.length) {
        const primaryNull = nullColumns.filter((column) => column.primary);
        if (primaryNull.length) {
          throw new YdbRelationError(
            'RELATION_VALUE_REQUIRED',
            `${where(owner, relation)}: primary relation component(s) ${primaryNull
              .map((column) => `"${column.databaseName}"`)
              .join(', ')} cannot be null`,
          );
        }
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `${where(owner, relation)}: declared foreign key components mix null and non-null values`,
        );
      }
      if (nullColumns.length === components.length) {
        plans.push(nullPlan(owner, relation, join));
        continue;
      }
      plans.push({
        relation,
        join,
        values: join.columns.map((column, index) => ({
          column,
          value: components[index].stored,
        })),
        nullRelation: false,
      });
      continue;
    }

    if (scope === 'insert') {
      if (join.columns.some((column) => column.primary)) {
        const missing = join.columns
          .filter((column) => column.primary)
          .map((column) => column.databaseName);
        throw new YdbRelationError(
          'RELATION_VALUE_REQUIRED',
          `${where(owner, relation)}: primary relation component(s) ${missing
            .map((name) => `"${name}"`)
            .join(', ')} are not supplied`,
        );
      }
      continue;
    }

    if (scope === 'update' && join.columns.some((column) => column.primary)) {
      const physicalKey = readPhysicalKeyComponents(owner, source);
      const missing = physicalKey.filter(
        (component) => component.shadow && !component.present,
      );
      if (missing.length) {
        throw new YdbRelationError(
          'RELATION_VALUE_REQUIRED',
          `${where(owner, relation)}: primary relation component(s) ${missing
            .map((component) => `"${component.field}"`)
            .join(', ')} are not supplied`,
        );
      }
    }
  }

  return plans;
}

function nullPlan(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  join: ResolvedRelationJoin,
): RelationWritePlan {
  if (join.columns.some((column) => column.primary)) {
    throw new YdbRelationError(
      'RELATION_VALUE_REQUIRED',
      `${where(owner, relation)}: a primary relation cannot be null`,
    );
  }
  return {
    relation,
    join,
    values: join.columns.map((column) => ({ column, value: null })),
    nullRelation: true,
  };
}
