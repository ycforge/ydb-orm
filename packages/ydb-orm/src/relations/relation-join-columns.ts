import type { YdbPrimitive } from '../core/types.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { validateIdentifier } from '../core/sql-utils.js';
import { YdbRelationError } from '../core/relation-error.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
} from '../metadata/entity-metadata.js';
import {
  getYdbRelationsMetadata,
  resolvePropertySelector,
  resolveRelationJoinColumn,
  type RelationMetadata,
} from '../decorators/relation.decorators.js';
import { blindIndexColumnName } from '../decorators/encryption.decorator.js';

/**
 * One physical component of a relation's foreign key.
 */
export interface YdbRelationJoinColumn {
  /** Physical database column name. */
  databaseName: string;
  /** Owning-entity property when the column is declared/adopted; undefined for shadow. */
  sourceProperty?: string;
  /** Property on the target entity referenced by this component. */
  referencedProperty: string;
  /** Exact YDB primitive copied from the referenced primary key column. */
  type: YdbPrimitive;
  /** Hidden from enumerable properties (not in meta.schema, not in toJSON). */
  shadow: boolean;
  /** Participates in the owning entity's primary key. */
  primary: boolean;
}

/** Resolved join metadata of one relation. */
export interface ResolvedRelationJoin {
  relation: RelationMetadata;
  owner: typeof YdbBaseEntity;
  target: typeof YdbBaseEntity;
  targetPrimaryKey: readonly string[];
  /** Ordered by target PK order (FK owner) and by parent PK order (inverse). */
  columns: readonly YdbRelationJoinColumn[];
  /** `owned` — FK columns live on `owner`; `inverse` — on the target. */
  direction: 'owned' | 'inverse';
  composite: boolean;
  hasShadow: boolean;
}

/** Aggregate join model of an entity: shadow columns and physical PK. */
export interface EntityJoinModel {
  readonly byProperty: ReadonlyMap<string, ResolvedRelationJoin>;
  readonly shadowColumns: readonly YdbRelationJoinColumn[];
  readonly shadowSchema: Readonly<Record<string, YdbPrimitive>>;
  readonly physicalPrimaryKeys: readonly string[];
}

/**
 * Splits an identifier into ASCII word tokens: camelCase, PascalCase,
 * snake_case, kebab-case and dotted names all decompose deterministically.
 * No locale-sensitive operations are used.
 */
function wordTokens(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/**
 * Default physical FK column name: `camelCase(`${relationProperty}_${referencedProperty}`)`.
 *
 * This is the single generator of relation-owned shadow names (`REL-NAME-03`).
 */
export function relationJoinColumnName(
  relationProperty: string,
  referencedProperty: string,
): string {
  const rel = wordTokens(relationProperty);
  const ref = wordTokens(referencedProperty);
  if (!rel.length || !ref.length) {
    throw new YdbRelationError(
      'RELATION_SHADOW_COLUMN_COLLISION',
      `cannot derive a column name from "${relationProperty}" + "${referencedProperty}"`,
    );
  }
  const head = rel[0].toLowerCase();
  const tail = [...rel.slice(1), ...ref].map(
    (word) => word[0].toUpperCase() + word.slice(1).toLowerCase(),
  );
  const name = head + tail.join('');
  try {
    validateIdentifier(name, `relation "${relationProperty}" foreign key`);
  } catch (error) {
    throw new YdbRelationError(
      'RELATION_SHADOW_COLUMN_COLLISION',
      `generated column name "${name}" is not a valid identifier: ${(error as Error).message}`,
    );
  }
  return name;
}

let joinModels = new WeakMap<typeof YdbBaseEntity, EntityJoinModel>();

function relationWhere(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): string {
  return `${relation.type} "${relation.propertyKey}" on ${owner.name}`;
}

function requireTargetMeta(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): { target: typeof YdbBaseEntity; targetMeta: YdbEntityMetadata } {
  const target = relation.target();
  const targetMeta = getYdbEntityMetadata(target);
  if (!targetMeta) {
    throw new YdbRelationError(
      'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
      `${relationWhere(owner, relation)}: targets ${target.name}, which is not decorated with @YdbEntity`,
    );
  }
  return { target, targetMeta };
}

/** Physical column names owned by other explicit relations of the same entity. */
function assertNoExplicitColumnCollision(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
  databaseName: string,
  generated: boolean,
): void {
  for (const other of getYdbRelationsMetadata(owner)) {
    if (other === relation || other.propertyKey === relation.propertyKey) {
      continue;
    }
    if (other.type === 'many-to-many' || other.joinColumn === undefined) {
      continue;
    }
    let otherName: string;
    try {
      otherName = resolveRelationJoinColumn(other.joinColumn, {
        entityName: owner.name,
        relationPropertyKey: other.propertyKey,
      });
    } catch {
      continue;
    }
    if (otherName === databaseName) {
      throw new YdbRelationError(
        'RELATION_SHADOW_COLUMN_COLLISION',
        `${relationWhere(owner, relation)}: ${generated ? 'generated' : 'adopted'} column "${databaseName}" ` +
          `is already used as the explicit join column of relation "${other.propertyKey}"`,
      );
    }
  }
}

/** Synthetic blind-index collision check for a generated shadow name. */
function assertNoSyntheticCollision(
  ownerMeta: YdbEntityMetadata,
  relation: RelationMetadata,
  owner: typeof YdbBaseEntity,
  databaseName: string,
): void {
  for (const ef of ownerMeta.encryptedFields) {
    if (
      ef.blindIndex &&
      blindIndexColumnName(ef.propertyKey) === databaseName
    ) {
      throw new YdbRelationError(
        'RELATION_SHADOW_COLUMN_COLLISION',
        `${relationWhere(owner, relation)}: generated column "${databaseName}" ` +
          `collides with synthetic blind-index column "${databaseName}"`,
      );
    }
  }
}

function resolveOwnedRelationJoin(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): ResolvedRelationJoin {
  const ownerMeta = getYdbEntityMetadata(owner);
  if (!ownerMeta) {
    throw new YdbRelationError(
      'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
      `${relation.propertyKey}: ${owner.name} is not decorated with @YdbEntity`,
    );
  }
  const { target, targetMeta } = requireTargetMeta(owner, relation);
  const targetPk = targetMeta.primaryKeys;
  if (targetPk.length === 0) {
    throw new YdbRelationError(
      'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
      `${relationWhere(owner, relation)}: target ${target.name} declares no primary key`,
    );
  }
  if (relation.type === 'one-to-one' && targetPk.length > 1) {
    throw new YdbRelationError(
      'RELATION_COMPOSITE_UNSUPPORTED',
      `one-to-one "${relation.propertyKey}" on ${owner.name}: target ${target.name} has composite primary key (${targetPk.join(', ')}), which is not supported in one-to-one relations`,
    );
  }

  if (relation.joinColumn !== undefined) {
    const databaseName = resolveRelationJoinColumn(relation.joinColumn, {
      entityName: owner.name,
      relationPropertyKey: relation.propertyKey,
    });
    const referencedProperty = targetPk[0];
    const type =
      ownerMeta.schema[databaseName] ?? targetMeta.schema[referencedProperty];
    const column: YdbRelationJoinColumn = {
      databaseName,
      sourceProperty: databaseName,
      referencedProperty,
      type: type,
      shadow: false,
      primary: ownerMeta.primaryKeys.includes(databaseName),
    };
    return {
      relation,
      owner,
      target,
      targetPrimaryKey: targetPk,
      columns: [column],
      direction: 'owned',
      composite: false,
      hasShadow: false,
    };
  }

  if (relation.type !== 'many-to-one') {
    throw new YdbRelationError(
      'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
      `${relationWhere(owner, relation)}: a join column is required for this relation type`,
    );
  }

  const columns: YdbRelationJoinColumn[] = targetPk.map((pkProp) => {
    const type = targetMeta.schema[pkProp];
    if (!type) {
      throw new YdbRelationError(
        'RELATION_SHADOW_COLUMN_TYPE_MISMATCH',
        `${relationWhere(owner, relation)}: referenced primary key column "${pkProp}" of ${target.name} is not declared`,
      );
    }
    const generated = relationJoinColumnName(relation.propertyKey, pkProp);
    if (Object.hasOwn(ownerMeta.schema, generated)) {
      const declaredType = ownerMeta.schema[generated];
      if (declaredType !== type) {
        throw new YdbRelationError(
          'RELATION_SHADOW_COLUMN_TYPE_MISMATCH',
          `${relationWhere(owner, relation)}: declared column "${generated}" has type ${declaredType}, ` +
            `but ${target.name}.${pkProp} is ${type}; adopted columns must match the referenced primary key type exactly`,
        );
      }
      assertNoExplicitColumnCollision(owner, relation, generated, false);
      assertNoSyntheticCollision(ownerMeta, relation, owner, generated);
      return {
        databaseName: generated,
        sourceProperty: generated,
        referencedProperty: pkProp,
        type,
        shadow: false,
        primary: ownerMeta.primaryKeys.includes(generated),
      };
    }

    assertNoExplicitColumnCollision(owner, relation, generated, true);
    assertNoSyntheticCollision(ownerMeta, relation, owner, generated);
    return {
      databaseName: generated,
      referencedProperty: pkProp,
      type,
      shadow: true,
      primary: relation.primary === true,
    };
  });

  return {
    relation,
    owner,
    target,
    targetPrimaryKey: targetPk,
    columns,
    direction: 'owned',
    composite: columns.length > 1,
    hasShadow: columns.some((column) => column.shadow),
  };
}

function resolveInverseRelationJoin(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): ResolvedRelationJoin {
  const ownerMeta = getYdbEntityMetadata(owner);
  if (!ownerMeta) {
    throw new YdbRelationError(
      'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
      `${relation.propertyKey}: ${owner.name} is not decorated with @YdbEntity`,
    );
  }
  const { target, targetMeta } = requireTargetMeta(owner, relation);
  const ownerPk = ownerMeta.primaryKeys;

  if (relation.joinColumn !== undefined && relation.inverse === undefined) {
    if (ownerPk.length > 1) {
      throw new YdbRelationError(
        'RELATION_INVERSE_MISMATCH',
        `one-to-many "${relation.propertyKey}" on ${owner.name}: the entity has a composite primary key (${ownerPk.join(', ')}); ` +
          `declare the relation as OneToMany(() => ${target.name}, { inverse: (item) => item.${'<manyToOne>'} })`,
      );
    }
    const databaseName = resolveRelationJoinColumn(relation.joinColumn, {
      entityName: owner.name,
      relationPropertyKey: relation.propertyKey,
    });
    const referencedProperty = ownerPk[0];
    return {
      relation,
      owner,
      target,
      targetPrimaryKey: ownerPk,
      columns: [
        {
          databaseName,
          referencedProperty,
          type: targetMeta.schema[databaseName] ?? '',
          shadow: false,
          primary: false,
        },
      ],
      direction: 'inverse',
      composite: false,
      hasShadow: false,
    };
  }

  if (relation.joinColumn === undefined && relation.inverse === undefined) {
    // Legacy configuration error text for an explicit one-to-many without a
    // join column (a missing declaration must not be guessed).
    resolveRelationJoinColumn(undefined, {
      entityName: owner.name,
      relationPropertyKey: relation.propertyKey,
    });
  }

  if (typeof relation.inverse !== 'function') {
    throw new YdbRelationError(
      'RELATION_INVERSE_MISMATCH',
      `one-to-many "${relation.propertyKey}" on ${owner.name}: an inverse selector is required (OneToMany(target, { inverse }))`,
    );
  }

  const where = relationWhere(owner, relation);
  const childProp = resolvePropertySelector(
    relation.inverse,
    'inverse selector',
    where,
  );
  const childRelation = getYdbRelationsMetadata(target).find(
    (candidate) => candidate.propertyKey === childProp,
  );
  if (!childRelation) {
    throw new YdbRelationError(
      'RELATION_INVERSE_MISMATCH',
      `${where}: selector "${childProp}" does not resolve to a declared relation on ${target.name}`,
    );
  }
  if (childRelation.type !== 'many-to-one') {
    throw new YdbRelationError(
      'RELATION_INVERSE_MISMATCH',
      `${where}: selected property "${childProp}" is a ${childRelation.type} relation, expected many-to-one`,
    );
  }
  if (childRelation.target() !== owner) {
    throw new YdbRelationError(
      'RELATION_INVERSE_MISMATCH',
      `${where}: selected relation "${childProp}" targets ${childRelation.target().name}, expected ${owner.name}`,
    );
  }

  const childJoin = resolveOwnedRelationJoin(target, childRelation);
  if (childJoin.columns.length !== ownerPk.length) {
    throw new YdbRelationError(
      'RELATION_INVERSE_MISMATCH',
      `${where}: relation "${childProp}" on ${target.name} has ${childJoin.columns.length} foreign key component(s), ` +
        `but ${owner.name} has ${ownerPk.length} primary key component(s)`,
    );
  }
  for (let i = 0; i < ownerPk.length; i += 1) {
    const column = childJoin.columns[i];
    if (column.referencedProperty !== ownerPk[i]) {
      throw new YdbRelationError(
        'RELATION_INVERSE_MISMATCH',
        `${where}: foreign key component ${i + 1} of "${childProp}" references "${column.referencedProperty}", ` +
          `expected "${ownerPk[i]}" (target primary key order)`,
      );
    }
    const ownerType = ownerMeta.schema[ownerPk[i]];
    if (column.type !== ownerType) {
      throw new YdbRelationError(
        'RELATION_INVERSE_MISMATCH',
        `${where}: foreign key component ${i + 1} of "${childProp}" has type ${column.type}, ` +
          `but ${owner.name}.${ownerPk[i]} is ${ownerType}`,
      );
    }
  }

  return {
    relation,
    owner,
    target,
    targetPrimaryKey: ownerPk,
    columns: childJoin.columns,
    direction: 'inverse',
    composite: childJoin.columns.length > 1,
    hasShadow: childJoin.hasShadow,
  };
}

/**
 * Central resolver of relation join metadata (`REL-8.2`): naming, target-PK
 * ordering and type derivation are implemented here exactly once.
 *
 * Throws a `YdbRelationError` for a relation that cannot be resolved; the
 * error is not cached, so callers always observe the same diagnostic.
 */
export function resolveRelationJoin(
  owner: typeof YdbBaseEntity,
  relation: RelationMetadata,
): ResolvedRelationJoin {
  if (relation.type === 'many-to-many') {
    const target = relation.target();
    const targetMeta = getYdbEntityMetadata(target);
    return {
      relation,
      owner,
      target,
      targetPrimaryKey: targetMeta?.primaryKeys ?? [],
      columns: [],
      direction: 'owned',
      composite: false,
      hasShadow: false,
    };
  }
  if (relation.type === 'one-to-many') {
    return resolveInverseRelationJoin(owner, relation);
  }
  return resolveOwnedRelationJoin(owner, relation);
}

/**
 * Join model of an entity: resolvable relations by property plus the shadow
 * column subset and the physical primary key.
 *
 * Invalid inverse relations are skipped here (validation reports them through
 * `resolveRelationJoin`); an invalid owned relation is deterministic and
 * throws. A failed model is never cached.
 */
export function getEntityJoinModel(
  target: typeof YdbBaseEntity,
): EntityJoinModel {
  const cached = joinModels.get(target);
  if (cached) return cached;

  const meta = getYdbEntityMetadata(target);
  if (!meta) {
    throw new Error(`Entity ${target.name} is not decorated with @YdbEntity.`);
  }

  const byProperty = new Map<string, ResolvedRelationJoin>();
  const shadowColumns: YdbRelationJoinColumn[] = [];
  for (const relation of getYdbRelationsMetadata(target)) {
    let resolved: ResolvedRelationJoin;
    try {
      resolved = resolveRelationJoin(target, relation);
    } catch {
      // Invalid relations are reported by validation (per-relation) and by the
      // runtime when that specific relation is accessed. The model stays usable
      // for the rest of the entity so a broken relation cannot break unrelated
      // queries or change existing error contracts.
      continue;
    }
    byProperty.set(relation.propertyKey, resolved);
    if (resolved.direction !== 'owned') continue;
    for (const column of resolved.columns) {
      if (!column.shadow) continue;
      if (!shadowColumns.some((c) => c.databaseName === column.databaseName)) {
        shadowColumns.push(column);
      }
    }
  }

  const shadowSchema: Record<string, YdbPrimitive> = {};
  for (const column of shadowColumns) {
    shadowSchema[column.databaseName] = column.type;
  }

  const physicalPrimaryKeys: string[] = [...meta.primaryKeys];
  for (const column of shadowColumns) {
    if (column.primary && !physicalPrimaryKeys.includes(column.databaseName)) {
      physicalPrimaryKeys.push(column.databaseName);
    }
  }

  const model: EntityJoinModel = {
    byProperty,
    shadowColumns,
    shadowSchema,
    physicalPrimaryKeys,
  };
  joinModels.set(target, model);
  return model;
}

/** Shadow join columns of an entity (never adopted declared columns). */
export function getShadowJoinColumns(
  target: typeof YdbBaseEntity,
): readonly YdbRelationJoinColumn[] {
  return getEntityJoinModel(target).shadowColumns;
}

/** Physical primary key: declared components, then shadow PK components. */
export function getPhysicalPrimaryKeys(
  meta: YdbEntityMetadata,
): readonly string[] {
  return getEntityJoinModel(meta.target as typeof YdbBaseEntity)
    .physicalPrimaryKeys;
}

/**
 * @internal Clears the resolver cache. Only for tests that re-decorate the
 * same class; production code never needs it.
 */
export function resetRelationJoinModelCache(): void {
  joinModels = new WeakMap<typeof YdbBaseEntity, EntityJoinModel>();
}
