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
  getStoredPhysicalKey,
  getStoredRelationTuple,
} from './relation-stored-state.js';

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
  /**
   * Columns to exclude from the effective SET. Used by a detached update with
   * `nav === null`: there is no stored tuple to prove a clear, so the FK
   * columns (including an adopted scalar) are omitted from the write.
   */
  suppress?: readonly string[];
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

/**
 * Captured (stored) value of one relation component. Sources, in order: the
 * relation tuple captured at the last read/write, the per-instance shadow
 * store, and the captured physical primary key (adopted/shadow PK components).
 * The physical-key fallback keeps an attached instance "attached" even when
 * the FK columns were omitted from an explicit projection.
 */
function capturedComponent(
  source: Record<string, any>,
  column: YdbRelationJoinColumn,
  storedTuple: ReadonlyMap<string, unknown> | undefined,
  physicalKey: Record<string, unknown> | undefined,
): { present: boolean; stored: unknown } {
  if (storedTuple?.has(column.databaseName)) {
    return { present: true, stored: storedTuple.get(column.databaseName) };
  }
  if (column.shadow && hasShadowValue(source, column.databaseName)) {
    return {
      present: true,
      stored: getShadowValue(source, column.databaseName),
    };
  }
  if (physicalKey && Object.hasOwn(physicalKey, column.databaseName)) {
    return { present: true, stored: physicalKey[column.databaseName] };
  }
  return { present: false, stored: undefined };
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
      canonicalOrNull(column.type, declared.stored) !==
      canonicalOrNull(column.type, navStored[index])
    ) {
      throw new YdbRelationError(
        'RELATION_VALUE_CONFLICT',
        `${where(owner, relation)}: declared "${column.sourceProperty}" and the navigation object disagree ` +
          `on the relation identity (component "${column.referencedProperty}")`,
      );
    }
  });
}

function canonicalOrNull(
  type: ResolvedRelationJoin['columns'][number]['type'],
  value: unknown,
): string {
  return value === null ? '\u0000null' : canonicalStoredValue(type, value);
}

/**
 * Validates a relation supplied only through declared (adopted) scalars
 * (contract §4). A tuple is either entirely absent, entirely present, or
 * rejected: partially present components keep the legacy required/incomplete
 * errors. When every component is present, an all-null tuple is a full clear
 * for a non-primary relation (written as typed `NULL` by the scalar path), a
 * null primary component is always `RELATION_VALUE_REQUIRED`, and a mixed
 * null/non-null tuple is never persisted as a partial FK.
 */
function assertDeclaredTupleComplete(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  join: ResolvedRelationJoin,
  declared: readonly { present: boolean; stored: unknown }[],
): void {
  const present = declared.filter((component) => component.present);
  if (present.length === 0) return;

  if (present.length !== join.columns.length) {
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

  const nullColumns = join.columns.filter(
    (_, index) => declared[index].stored === null,
  );
  if (nullColumns.length === 0) return;

  if (nullColumns.length === join.columns.length) {
    if (join.columns.some((column) => column.primary)) {
      throw primaryClearError(
        owner,
        relation,
        join.columns.filter((column) => column.primary),
      );
    }
    // A complete all-null tuple is an explicit full clear on the scalar path.
    return;
  }

  const primaryNull = nullColumns.filter((column) => column.primary);
  if (primaryNull.length) {
    throw primaryClearError(owner, relation, primaryNull);
  }
  throw new YdbRelationError(
    'RELATION_VALUE_INCOMPLETE',
    `${where(owner, relation)}: a composite foreign key mixes null and non-null components`,
  );
}

function rekeyError(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): Error {
  return new Error(
    `Cannot update primary relation "${relation.propertyKey}" of ${owner.name}: ` +
      `primary key columns cannot be changed. Delete and re-insert the row instead.`,
  );
}

function primaryClearError(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  columns: readonly YdbRelationJoinColumn[],
): YdbRelationError {
  return new YdbRelationError(
    'RELATION_VALUE_REQUIRED',
    `${where(owner, relation)}: primary relation component(s) ${columns
      .map((column) => `"${column.databaseName}"`)
      .join(', ')} cannot be null`,
  );
}

/**
 * One scope-aware clear decision for `nav === null` and an all-null navigation
 * object (contract §4): insert/patch and an attached update write typed `NULL`;
 * a fresh/detached update suppresses the FK columns (no stored identity to
 * prove a clear); a primary relation always requires a value.
 */
function clearPlan(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  join: ResolvedRelationJoin,
  scope: RelationWriteScope,
  attached: boolean,
): RelationWritePlan {
  if (join.columns.some((column) => column.primary)) {
    throw primaryClearError(
      owner,
      relation,
      join.columns.filter((column) => column.primary),
    );
  }
  if (scope === 'insert' || scope === 'patch' || attached) {
    return nullPlan(owner, relation, join);
  }
  return {
    relation,
    join,
    values: [],
    suppress: join.columns.map((column) => column.databaseName),
  };
}

/**
 * Rejects a changed/null supplied physical component of an attached primary
 * relation before the canonical-equal shortcut can hide it (I2/§5). Declared
 * (adopted) scalars and navigation components are both checked against the
 * captured tuple, so a scalar change is detected even when the navigation
 * still equals the stored tuple.
 */
function assertPrimaryComponentsUnchanged(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  join: ResolvedRelationJoin,
  declared: readonly { present: boolean; stored: unknown }[],
  navStored: readonly unknown[] | undefined,
  stored: readonly { present: boolean; stored: unknown }[],
): void {
  join.columns.forEach((column, index) => {
    const supplied = navStored?.[index];
    if (navStored !== undefined) {
      if (supplied === null) {
        throw primaryClearError(owner, relation, [column]);
      }
      if (
        stored[index].present &&
        canonicalOrNull(column.type, supplied) !==
          canonicalOrNull(column.type, stored[index].stored)
      ) {
        throw rekeyError(owner, relation);
      }
    }
    const declaredComponent = declared[index];
    if (!declaredComponent.present) return;
    if (declaredComponent.stored === null) {
      throw primaryClearError(owner, relation, [column]);
    }
    if (
      stored[index].present &&
      canonicalOrNull(column.type, declaredComponent.stored) !==
        canonicalOrNull(column.type, stored[index].stored)
    ) {
      throw rekeyError(owner, relation);
    }
  });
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
  // Attachment is defined by the captured physical key, not by whether the FK
  // tuple happened to be projected (contract §4/§5).
  const physicalKey = getStoredPhysicalKey(source);
  const attached = physicalKey !== undefined;

  for (const relation of getYdbRelationsMetadata(owner)) {
    if (relation.type !== 'many-to-one' || relation.joinColumn !== undefined) {
      // Explicit relations are scalar-driven: navigation values never write,
      // override or clear the declared FK.
      continue;
    }
    const join = resolveRelationJoin(owner, relation);
    const primaryRelation = join.columns.some((column) => column.primary);
    // Stored state only: a captured FK tuple, a captured shadow value, or a
    // captured physical key component. Declared scalars are input, never
    // stored state (detached updates).
    const storedTuple = getStoredRelationTuple(source, relation.propertyKey);
    const storedComponents = join.columns.map((column) =>
      capturedComponent(source, column, storedTuple, physicalKey),
    );
    const hasStoredTuple = storedComponents.every(
      (component) => component.present,
    );
    const declaredComponents = join.columns.map((column) =>
      declaredComponent(owner, column, source),
    );
    const navOwn = Object.hasOwn(source, relation.propertyKey);
    const nav = navOwn ? source[relation.propertyKey] : undefined;

    if (navOwn && nav !== null && nav !== undefined) {
      if (typeof nav !== 'object' || Array.isArray(nav)) {
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `${where(owner, relation)}: a navigation value must be a target object, got ${Array.isArray(nav) ? 'array' : typeof nav}`,
        );
      }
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
            `${missingColumns
              .map((column) => `"${column.referencedProperty}"`)
              .join(', ')} of ${join.target.name} ` +
            `(expected tuple: ${join.columns.map((column) => column.referencedProperty).join(', ')})`,
        );
      }
      const nullColumns = join.columns.filter(
        (_, index) => components[index].stored === null,
      );
      if (nullColumns.length > 0 && nullColumns.length < components.length) {
        const primaryNull = nullColumns.filter((column) => column.primary);
        if (primaryNull.length) {
          throw primaryClearError(owner, relation, primaryNull);
        }
        throw new YdbRelationError(
          'RELATION_VALUE_INCOMPLETE',
          `${where(owner, relation)}: navigation object mixes null and non-null target primary key components`,
        );
      }
      if (nullColumns.length === components.length) {
        // An all-null navigation object is the object form of `nav === null`
        // and goes through the same scope-aware clear decision (contract §4).
        plans.push(clearPlan(owner, relation, join, scope, attached));
        continue;
      }

      // A complete navigation object already supplies the full target PK; a
      // declared scalar subset (e.g. one adopted component of a composite
      // relation, the rest shadow) is only cross-checked below, never required
      // to be complete.
      const navStored = components.map((component) => component.stored);

      if (primaryRelation && scope === 'patch') {
        throw new Error(
          `Cannot update primary relation "${relation.propertyKey}" of ${owner.name}: ` +
            `primary key columns cannot be changed by updateBy(). ` +
            `Delete and re-insert the row instead.`,
        );
      }
      if (primaryRelation && scope === 'update' && attached) {
        // Check every supplied physical component against the captured tuple
        // BEFORE the canonical-equal shortcut: a changed adopted scalar must
        // not be hidden by an unchanged navigation object.
        assertPrimaryComponentsUnchanged(
          owner,
          relation,
          join,
          declaredComponents,
          navStored,
          storedComponents,
        );
      }

      const canonicalEqual =
        hasStoredTuple &&
        join.columns.every(
          (column, index) =>
            canonicalOrNull(column.type, storedComponents[index].stored) ===
            canonicalOrNull(column.type, navStored[index]),
        );
      // The no-op shortcut applies ONLY to an attached update with a captured
      // tuple. Insert and stateless patch always emit the supplied values.
      if (canonicalEqual && scope === 'update' && attached) {
        continue;
      }

      assertNoConflict(owner, relation, join.columns, navStored, source);

      plans.push({
        relation,
        join,
        values: join.columns.map((column, index) => ({
          column,
          value: navStored[index],
        })),
      });
      continue;
    }

    if (navOwn && nav === null) {
      plans.push(clearPlan(owner, relation, join, scope, attached));
      continue;
    }

    // nav is undefined / not supplied.
    if (declaredComponents.some((component) => component.present)) {
      assertDeclaredTupleComplete(owner, relation, join, declaredComponents);
      if (primaryRelation && scope === 'patch') {
        throw new Error(
          `Cannot update primary relation "${relation.propertyKey}" of ${owner.name}: ` +
            `primary key columns cannot be changed by updateBy(). ` +
            `Delete and re-insert the row instead.`,
        );
      }
      if (primaryRelation && scope === 'update' && attached) {
        // An unchanged attached tuple is a no-op; anything else (including an
        // explicit clear) redefines the primary key of an existing row.
        // Fresh/detached inputs address the row by their supplied key
        // (legacy save() semantics, contract §9.5).
        assertPrimaryComponentsUnchanged(
          owner,
          relation,
          join,
          declaredComponents,
          undefined,
          storedComponents,
        );
      }
      // Complete declared tuples are written by the normal scalar data path.
      continue;
    }

    if (scope === 'insert') {
      if (!primaryRelation) continue;
      const effective = join.columns.map((column, index) =>
        storedComponents[index].present
          ? storedComponents[index]
          : declaredComponents[index],
      );
      if (!effective.every((component) => component.present)) {
        throw new YdbRelationError(
          'RELATION_VALUE_REQUIRED',
          `${where(owner, relation)}: primary relation component(s) ` +
            `${join.columns
              .filter((_, index) => !effective[index].present)
              .map((column) => `"${column.databaseName}"`)
              .join(', ')} are not supplied`,
        );
      }
      if (effective.some((component) => component.stored === null)) {
        throw primaryClearError(owner, relation, join.columns);
      }
      plans.push({
        relation,
        join,
        values: join.columns.map((column, index) => ({
          column,
          value: effective[index].stored,
        })),
      });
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
    throw primaryClearError(
      owner,
      relation,
      join.columns.filter((column) => column.primary),
    );
  }
  return {
    relation,
    join,
    values: join.columns.map((column) => ({ column, value: null })),
  };
}
