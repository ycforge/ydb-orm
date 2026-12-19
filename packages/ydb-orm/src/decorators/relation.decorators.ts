import 'reflect-metadata';
import { YdbPrimitive } from '../core/types.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { YdbRelationError } from '../core/relation-error.js';
import { relationJoinColumnName } from '../core/relation-naming.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import { orderPrimaryKeyColumns } from '../metadata/primary-key-order.js';
import { getRegisteredYdbEntities } from '../metadata/entity-registry.js';
import { getEntityOrmScope } from '../core/orm-scope.js';
import { resolveEffectiveTableName } from '../core/table-names.js';

/** Metadata key for relations (`@OneToMany`/`@ManyToOne`/`@OneToOne`/`@ManyToMany`). */
export const YDB_RELATIONS_KEY = 'ydb:relations';
/** Metadata key for join tables (`@JoinTable`). */
export const YDB_JOIN_TABLES_KEY = 'ydb:joinTables';

export type RelationType =
  'one-to-many' | 'many-to-one' | 'one-to-one' | 'many-to-many';

export interface RelationMetadata {
  propertyKey: string;
  type: RelationType;
  target: () => typeof YdbBaseEntity;
  /** For one-to-many/many-to-one/one-to-one — the FK column. Not used for many-to-many. */
  joinColumn?: string | ((target: any) => any);
  /** For many-to-many — a selector of the inverse property (bidirectional relations). */
  inverseSide?: (target: any) => string;
  /** Many-to-one without a join column: FK columns are generated and hidden. */
  shadow?: boolean;
  /** Shadow many-to-one: every generated FK component joins the owning PK. */
  primary?: boolean;
  /** One-to-many: selector of the child many-to-one (single and composite). */
  inverse?: (target: any) => any;
  /**
   * Internal marker: the relation was declared by `@YdbTenant` and owns the
   * cryptographic tenant binding. At most one such relation per entity.
   */
  tenantBinding?: true;
}

/** Options of the implicit (relation-owned shadow FK) many-to-one form. */
export interface YdbShadowManyToOneOptions {
  /**
   * Include every generated shadow FK component in the owning entity's PK.
   * Default: false.
   */
  primary?: boolean;
}

/** Options of the inverse one-to-many form. */
export interface YdbOneToManyInverseOptions {
  /** Must select a many-to-one navigation property on the target entity. */
  inverse: (target: any) => any;
}

export interface JoinTableMetadata {
  propertyKey: string;
  tableName: string;
  /**
   * Column referring to the owning entity
   * (default `{ownerTable}_{pkProperty}`, #90).
   */
  joinColumn?: string;
  /**
   * Column referring to the inverse entity
   * (default `{inverseTable}_{pkProperty}`, #90).
   */
  inverseJoinColumn?: string;
}

/** Join-table description of a many-to-many relation, computed from entity metadata. */
export interface ManyToManyJoinTable {
  tableName: string;
  joinColumn: string;
  inverseJoinColumn: string;
  /**
   * YDB type of the column referring to the owner (#90/#87): derived from the
   * owner entity's actual PK. Required: resolution always derives the type
   * from the PK or throws a clear configuration error — there is no silent
   * fallback to Uuid (#87).
   */
  joinColumnType: YdbPrimitive;
  /** YDB type of the column referring to the inverse entity (analogous to #87). */
  inverseJoinColumnType: YdbPrimitive;
  ownerEntity: typeof YdbBaseEntity;
  ownerTableName: string;
  ownerProperty: string;
  inverseEntity: typeof YdbBaseEntity;
  inverseTableName: string;
}

/**
 * Default join-column name: `{tableName}_{pkProperty}` (#90).
 * For a PK named `uuid` this is the historical `{tableName}_uuid` — existing
 * relations keep their names; for a non-uuid PK the name is derived from the
 * real PK property instead of silently assuming `_uuid`.
 */
export function defaultJoinColumnName(
  tableName: string,
  pkProperty: string,
): string {
  return `${tableName}_${pkProperty}`;
}

/**
 * Context for join-column configuration error messages (#87).
 */
export interface JoinColumnResolutionContext {
  /** Name of the entity class owning the relation. */
  entityName: string;
  /** The relation property (@OneToMany/@ManyToOne/@OneToOne). */
  relationPropertyKey: string;
}

/**
 * Strict resolution of a relation's join-column declaration (#87).
 *
 * Exactly two forms are supported:
 *  - a non-empty string — the column name;
 *  - a property selector: `(target) => target.property` (dot or bracket
 *    notation with a single property read).
 *
 * Everything else is a configuration error, not a silently guessed string:
 * property chains (`x.a.b`), method calls (`x.getFk()`), constants
 * (`() => 'col'`) and an unused argument are rejected with an error that
 * names the entity and the relation.
 *
 * The single resolution point: used by the relations runtime and
 * validateEntityMetadata — no divergence between the paths (#87).
 *
 * @param joinColumn - The join column declaration (string or selector).
 * @param ctx - Resolution context for error messages.
 * @returns Resolved column name.
 * @throws If joinColumn is invalid or missing.
 */
export function resolveRelationJoinColumn(
  joinColumn: string | ((target: any) => any) | undefined | null,
  ctx: JoinColumnResolutionContext,
): string {
  const where = `relation "${ctx.relationPropertyKey}" on ${ctx.entityName}`;

  if (joinColumn === undefined || joinColumn === null) {
    throw new Error(
      `Join column is required for ${where}: ` +
        `pass a column name or a property selector (target) => target.property.`,
    );
  }

  if (typeof joinColumn === 'string') {
    if (joinColumn.trim().length === 0) {
      throw new Error(
        `Invalid join column declaration for ${where}: ` +
          `column name must be a non-empty string.`,
      );
    }
    return joinColumn;
  }

  if (typeof joinColumn !== 'function') {
    throw new Error(
      `Invalid join column declaration for ${where}: ` +
        `expected a non-empty string or a property selector ` +
        `(target) => target.property, got ${typeof joinColumn}.`,
    );
  }

  return resolvePropertySelector(joinColumn, 'join column selector', where);
}

/**
 * Strict resolution of the `(target) => target.property` selector: a proxy
 * recorder reads exactly one property access. Any other form (chain, call,
 * symbol, computed value) yields a clear error instead of a guessed column
 * string (#87).
 *
 * The single resolution point for property selectors: used by join columns
 * (#87) and the many-to-many inverseSide selector (metadata:dump, #37) —
 * no divergence between the paths. `what` is the selector's label in error
 * text ("join column selector", "inverseSide selector").
 *
 * @param selector - Property selector function.
 * @param what - Selector label for error messages.
 * @param where - Context for error messages.
 * @returns Resolved property name.
 * @throws If selector is not a direct property access.
 */
export function resolvePropertySelector(
  selector: (target: any) => any,
  what: string,
  where: string,
): string {
  const accessedProps: string[] = [];
  let lastNode: unknown;

  /** Marker of the recorder's internal error: distinguished from user errors. */
  class SelectorRejected extends Error {}

  const makeNode = (): unknown =>
    new Proxy(function joinColumnSelectorTarget() {}, {
      get: (_target, prop) => {
        if (typeof prop === 'symbol') throw new SelectorRejected();
        accessedProps.push(prop);
        lastNode = makeNode();
        return lastNode;
      },
      apply: () => {
        throw new SelectorRejected();
      },
      construct: () => {
        throw new SelectorRejected();
      },
    });

  let result: unknown;
  try {
    result = selector(makeNode());
  } catch (err) {
    if (!(err instanceof SelectorRejected)) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`${invalidSelectorMessage(what, where)} (${detail}).`);
    }
    throw new Error(invalidSelectorMessage(what, where));
  }

  if (accessedProps.length !== 1 || result !== lastNode) {
    const detail = accessedProps.length
      ? `unsupported selector form (target.${accessedProps.join('.')})`
      : 'the target argument was not used to select a property';
    throw new Error(`${invalidSelectorMessage(what, where)} — ${detail}.`);
  }

  return accessedProps[0];
}

function invalidSelectorMessage(what: string, where: string): string {
  return (
    `Invalid ${what} for ${where}: ` +
    `only direct property access is supported — (target) => target.property`
  );
}

/**
 * Appends/replaces one relation entry with copy-on-write semantics: the
 * inherited array and its metadata objects are never mutated. Re-declaring a
 * relation on the same property in a subclass replaces the inherited entry in
 * place (last declaration wins), so an override never produces two FK sets.
 *
 * A second declaration on the same property is rejected when either the
 * existing or the incoming relation carries the `@YdbTenant` binding marker
 * (both decorator orders — ENTITY_TENANT_BINDING_CONFLICT): two relation rule
 * sets on one property could silently produce two tenant bindings.
 *
 * Exported for the `@YdbTenant` decorator (`src/encryption/metadata`): tenant
 * binding semantics are owned by the relation layer, not duplicated there.
 */
export function defineRelation(
  prototype: object,
  metadata: RelationMetadata,
): void {
  const constructor = (prototype as any).constructor;
  const inherited: RelationMetadata[] =
    Reflect.getMetadata(YDB_RELATIONS_KEY, constructor) || [];
  const index = inherited.findIndex(
    (r) => r.propertyKey === metadata.propertyKey,
  );
  if (index >= 0) {
    const existing = inherited[index];
    if (existing.tenantBinding === true || metadata.tenantBinding === true) {
      throw new YdbRelationError(
        'RELATION_TENANT_BINDING_CONFLICT',
        `relation "${metadata.propertyKey}" on ${constructor.name} is declared more than once, ` +
          `and one of the declarations is a @YdbTenant binding; ` +
          `a tenant binding owns the property relation exclusively`,
      );
    }
  }
  const relations =
    index >= 0
      ? inherited.map((r, i) => (i === index ? metadata : r))
      : [...inherited, metadata];
  Reflect.defineMetadata(YDB_RELATIONS_KEY, relations, constructor);
}

/** True for a plain options object (not an array and not a selector function). */
function isOptionsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNoExtraOptions(
  options: Record<string, unknown>,
  allowed: readonly string[],
  detail: string,
): void {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new YdbRelationError('RELATION_JOIN_OPTIONS_CONFLICT', detail);
    }
  }
}

/**
 * Declares a one-to-many relation: each row in the target table references
 * this entity via the FK column (or a property selector resolving to one), or
 * through the inverse navigation property (`{ inverse }`).
 *
 * @param target - Lazy identity of the related entity class.
 * @param joinColumn - The FK column name / property selector, or `{ inverse }`.
 * @returns Property decorator function.
 */
export function OneToMany(
  target: () => typeof YdbBaseEntity,
  joinColumn: string | ((target: any) => any),
): PropertyDecorator;
export function OneToMany(
  target: () => typeof YdbBaseEntity,
  options: YdbOneToManyInverseOptions,
): PropertyDecorator;
export function OneToMany(
  target: () => typeof YdbBaseEntity,
  joinColumnOrOptions?:
    string | ((target: any) => any) | YdbOneToManyInverseOptions,
): PropertyDecorator {
  if (arguments.length > 2) {
    throw new YdbRelationError(
      'RELATION_JOIN_OPTIONS_CONFLICT',
      'OneToMany accepts at most two arguments: OneToMany(target, joinColumn) or OneToMany(target, { inverse }).',
    );
  }
  return (prototype, propertyKey) => {
    const property = propertyKey as string;
    const where = `OneToMany "${property}"`;
    if (isOptionsObject(joinColumnOrOptions)) {
      const options = joinColumnOrOptions;
      assertNoExtraOptions(
        options,
        ['inverse'],
        `${where}: only { inverse } is supported; a join column and options cannot be combined.`,
      );
      if (typeof options.inverse !== 'function') {
        throw new YdbRelationError(
          'RELATION_INVERSE_MISMATCH',
          `${where}: { inverse } must be a function selecting a ManyToOne navigation property on the target entity.`,
        );
      }
      defineRelation(prototype, {
        propertyKey: property,
        type: 'one-to-many',
        target,
        inverse: options.inverse as (target: any) => any,
      });
      return;
    }
    defineRelation(prototype, {
      propertyKey: property,
      type: 'one-to-many',
      target,
      joinColumn: joinColumnOrOptions as string | ((target: any) => any),
    });
  };
}

/**
 * Declares a many-to-one relation.
 *
 * Three forms are supported:
 * - `ManyToOne(target)` — implicit shadow FK columns derived from the target PK;
 * - `ManyToOne(target, { primary })` — same, with the generated components
 *   participating in the owning primary key;
 * - `ManyToOne(target, joinColumn)` — explicit declared FK column (unchanged).
 *
 * @param target - Lazy identity of the related entity class.
 * @param joinColumnOrOptions - Join column declaration or shadow options.
 * @returns Property decorator function.
 */
export function ManyToOne(
  target: () => typeof YdbBaseEntity,
): PropertyDecorator;
export function ManyToOne(
  target: () => typeof YdbBaseEntity,
  options: YdbShadowManyToOneOptions,
): PropertyDecorator;
export function ManyToOne(
  target: () => typeof YdbBaseEntity,
  joinColumn: string | ((target: any) => any),
): PropertyDecorator;
export function ManyToOne(
  target: () => typeof YdbBaseEntity,
  joinColumnOrOptions?:
    string | ((target: any) => any) | YdbShadowManyToOneOptions,
): PropertyDecorator {
  if (arguments.length > 2) {
    throw new YdbRelationError(
      'RELATION_JOIN_OPTIONS_CONFLICT',
      'ManyToOne accepts at most two arguments: ManyToOne(target), ManyToOne(target, { primary }) or ManyToOne(target, joinColumn).',
    );
  }
  return (prototype, propertyKey) => {
    const property = propertyKey as string;
    if (isOptionsObject(joinColumnOrOptions)) {
      const options = joinColumnOrOptions;
      assertNoExtraOptions(
        options,
        ['primary'],
        `ManyToOne "${property}": options cannot be combined with a join column declaration; use ManyToOne(target) or ManyToOne(target, joinColumn).`,
      );
      if (
        options.primary !== undefined &&
        typeof options.primary !== 'boolean'
      ) {
        throw new YdbRelationError(
          'RELATION_JOIN_OPTIONS_CONFLICT',
          `ManyToOne "${property}": { primary } must be a boolean.`,
        );
      }
      defineRelation(prototype, {
        propertyKey: property,
        type: 'many-to-one',
        target,
        shadow: true,
        primary: options.primary === true,
      });
      return;
    }
    if (joinColumnOrOptions === undefined) {
      defineRelation(prototype, {
        propertyKey: property,
        type: 'many-to-one',
        target,
        shadow: true,
        primary: false,
      });
      return;
    }
    defineRelation(prototype, {
      propertyKey: property,
      type: 'many-to-one',
      target,
      joinColumn: joinColumnOrOptions as string | ((target: any) => any),
    });
  };
}

/**
 * Declares a one-to-one relation between this entity and the target via the
 * FK column (or a property selector resolving to one).
 *
 * @param target - Lazy identity of the related entity class.
 * @param joinColumn - The FK column name or a `(target) => target.property` selector.
 * @returns Property decorator function.
 */
export function OneToOne(
  target: () => typeof YdbBaseEntity,
  joinColumn: string | ((target: any) => any),
): PropertyDecorator {
  return (prototype, propertyKey) => {
    defineRelation(prototype, {
      propertyKey: propertyKey as string,
      type: 'one-to-one',
      target,
      joinColumn,
    });
  };
}

/**
 * Declares a many-to-many relation backed by a join table. Combine with
 * @JoinTable on the owning side; the inverse side may provide an
 * `inverseSide` selector for bidirectional navigation.
 *
 * @param target - Lazy identity of the related entity class.
 * @param inverseSide - Optional selector resolving the inverse relation property.
 * @returns Property decorator function.
 */
export function ManyToMany(
  target: () => typeof YdbBaseEntity,
  inverseSide?: (target: any) => string,
): PropertyDecorator {
  return (prototype, propertyKey) => {
    defineRelation(prototype, {
      propertyKey: propertyKey as string,
      type: 'many-to-many',
      target,
      inverseSide,
    });
  };
}

/**
 * Sets the join table for a many-to-many relation. Applied to the owning
 * side of the relation.
 *
 * @param tableName - Join table name.
 * @param options - Optional join column and inverse join column names.
 * @returns Property decorator function.
 * @example
 *   @ManyToMany(() => Tag)
 *   @JoinTable('photo_tag')
 *   tags: Tag[];
 */
export function JoinTable(
  tableName: string,
  options?: Omit<JoinTableMetadata, 'propertyKey' | 'tableName'>,
): PropertyDecorator {
  return (prototype, propertyKey) => {
    const constructor = (prototype as any).constructor;
    const inherited: JoinTableMetadata[] =
      Reflect.getMetadata(YDB_JOIN_TABLES_KEY, constructor) || [];
    const metadata: JoinTableMetadata = {
      propertyKey: propertyKey as string,
      tableName,
      ...options,
    };
    const index = inherited.findIndex(
      (jt) => jt.propertyKey === metadata.propertyKey,
    );
    const joinTables: JoinTableMetadata[] =
      index >= 0
        ? inherited.map((jt, i) => (i === index ? metadata : jt))
        : [...inherited, metadata];
    Reflect.defineMetadata(YDB_JOIN_TABLES_KEY, joinTables, constructor);
  };
}

/**
 * Returns the relations metadata declared on an entity class.
 *
 * @param target - Entity class constructor.
 * @returns Array of relation metadata entries.
 */
export function getYdbRelationsMetadata(target: any): RelationMetadata[] {
  return Reflect.getMetadata(YDB_RELATIONS_KEY, target) || [];
}

/**
 * Returns the join-table metadata declared on an entity class.
 *
 * @param target - Entity class constructor.
 * @returns Array of join table metadata entries.
 */
export function getYdbJoinTableMetadata(target: any): JoinTableMetadata[] {
  return Reflect.getMetadata(YDB_JOIN_TABLES_KEY, target) || [];
}

/**
 * One component of an entity's physical primary key. Shadow components are
 * relation-owned FK columns that participate in the PK.
 */
export interface YdbPhysicalKeyComponent {
  property: string;
  type: YdbPrimitive;
  shadow: boolean;
}

/**
 * Resolves the complete physical primary key: declared components first, then
 * shadow components of `{ primary: true }` many-to-one relations (in relation
 * declaration order and target PK order).
 *
 * Recurses into targets so a parent whose PK contains a shadow component still
 * yields the full tuple. Cyclic physical PK definitions are rejected.
 */
export function resolvePhysicalPrimaryKey(
  entity: typeof YdbBaseEntity,
  seen: ReadonlySet<typeof YdbBaseEntity> = new Set(),
): YdbPhysicalKeyComponent[] {
  if (seen.has(entity)) {
    throw new YdbRelationError(
      'RELATION_COMPOSITE_UNSUPPORTED',
      `cyclic physical primary key involving ${entity.name}: a primary relation chain returns to the same entity`,
    );
  }
  const meta = getYdbEntityMetadata(entity);
  if (!meta) {
    throw new YdbRelationError(
      'RELATION_JOIN_COLUMN_NOT_ON_SOURCE',
      `${entity.name} is not decorated with @YdbEntity`,
    );
  }

  const components: YdbPhysicalKeyComponent[] = [];
  const add = (component: YdbPhysicalKeyComponent): void => {
    if (components.some((item) => item.property === component.property)) {
      return;
    }
    components.push(component);
  };

  for (const property of meta.primaryKeys) {
    add({
      property,
      type: meta.schema[property],
      shadow: false,
    });
  }

  const nextSeen = new Set(seen);
  nextSeen.add(entity);
  for (const relation of getYdbRelationsMetadata(entity)) {
    if (relation.type !== 'many-to-one') continue;
    if (relation.shadow !== true || relation.primary !== true) continue;
    const targetKey = resolvePhysicalPrimaryKey(relation.target(), nextSeen);
    for (const component of targetKey) {
      const generated = relationJoinColumnName(
        relation.propertyKey,
        component.property,
      );
      // Adoption: a declared column with the generated name keeps its own PK
      // participation. Non-PK declared columns are not added as shadow PK
      // components; declared PK components are already in `meta.primaryKeys`.
      if (Object.hasOwn(meta.schema, generated)) continue;
      add({
        property: generated,
        type: component.type,
        shadow: true,
      });
    }
  }

  // #300: the explicit physical PK order applies to the same tuple as the
  // join model, so persistence/encryption/tenant descriptors follow it.
  const names = components.map((component) => component.property);
  const ordered = orderPrimaryKeyColumns(
    entity.name,
    names,
    meta.primaryKeyOrder,
  );
  if (ordered === names) return components;

  const byName = new Map(
    components.map((component) => [component.property, component]),
  );
  return ordered.map((property) => byName.get(property)!);
}

/**
 * Resolves a SINGLE join-table declaration: owner + the specific m2m relation
 * with @JoinTable. Validates the PKs of both sides, derives default column
 * names from the actual PKs and their YDB types (#90).
 *
 * The single resolution point for a declaration: used both by schema
 * generation (getManyToManyJoinTables) and the relations runtime (#139) —
 * the open/validation algorithm is not duplicated anywhere.
 *
 * @param Entity - Owner entity class.
 * @param relation - The many-to-many relation metadata.
 * @returns Resolved join table definition or undefined if not applicable.
 * @throws If PKs are missing, composite, or types cannot be derived.
 */
export function resolveRelationJoinTableDefinition(
  Entity: new (...args: any[]) => any,
  relation: RelationMetadata,
): ManyToManyJoinTable | undefined {
  if (relation.type !== 'many-to-many') return undefined;

  const meta = getYdbEntityMetadata(Entity);
  if (!meta) return undefined;

  const joinTable = getYdbJoinTableMetadata(Entity).find(
    (jt) => jt.propertyKey === relation.propertyKey,
  );
  if (!joinTable) return undefined;

  const InverseEntity = relation.target();
  const inverseMeta = getYdbEntityMetadata(InverseEntity);
  if (!inverseMeta) {
    throw new Error(
      `ManyToMany relation "${relation.propertyKey}" on ${Entity.name} ` +
        `targets ${InverseEntity.name}, which is not decorated with @YdbEntity`,
    );
  }

  // Relation context for configuration errors (#87): the error always names
  // the entities, the relation property and the join table, not just one entity.
  const relationDesc =
    `${Entity.name}.${relation.propertyKey} -> ${InverseEntity.name} ` +
    `(join table "${joinTable.tableName}")`;

  const ownerPhysical = resolvePhysicalPrimaryKey(
    Entity as typeof YdbBaseEntity,
  );
  const inversePhysical = resolvePhysicalPrimaryKey(InverseEntity);

  if (ownerPhysical.length === 0) {
    throw new Error(
      `Cannot build many-to-many join table for relation "${relationDesc}": ` +
        `owner entity ${Entity.name} declares no primary key. ` +
        `Mark at least one column with @YdbPrimaryColumn.`,
    );
  }
  if (inversePhysical.length === 0) {
    throw new Error(
      `Cannot build many-to-many join table for relation "${relationDesc}": ` +
        `inverse entity ${InverseEntity.name} declares no primary key. ` +
        `Mark at least one column with @YdbPrimaryColumn.`,
    );
  }

  // The runtime many-to-many model links rows by exactly one PK value on
  // each side; a composite PK would produce a join table that does not match
  // what the relations code reads — we refuse explicitly (#90/#87). The
  // refusal is deterministic: the same resolver is used by schema generation,
  // metadata validation, eager loading, loadRelations and the join-table
  // runtime — there is no path with partial support.
  if (ownerPhysical.length > 1) {
    throw new YdbRelationError(
      'RELATION_COMPOSITE_UNSUPPORTED',
      `Cannot build many-to-many join table for relation "${relationDesc}": ` +
        `owner entity ${Entity.name} has composite primary keys ` +
        `(${ownerPhysical.map((component) => component.property).join(', ')}) that are not supported in ` +
        `many-to-many relations. Declare a single-column @YdbPrimaryColumn.`,
    );
  }
  if (inversePhysical.length > 1) {
    throw new YdbRelationError(
      'RELATION_COMPOSITE_UNSUPPORTED',
      `Cannot build many-to-many join table for relation "${relationDesc}": ` +
        `inverse entity ${InverseEntity.name} has composite primary keys ` +
        `(${inversePhysical.map((component) => component.property).join(', ')}) that are not supported in ` +
        `many-to-many relations. Declare a single-column @YdbPrimaryColumn.`,
    );
  }

  const ownerPk = ownerPhysical[0].property;
  const inversePk = inversePhysical[0].property;

  // Default names are derived from the actual PK columns (#90):
  // for a "uuid" PK this is the previous `{table}_uuid`, for others — `{table}_{pk}`.
  const resolvedJoinColumn =
    joinTable.joinColumn ?? defaultJoinColumnName(meta.tableName, ownerPk);
  const resolvedInverseJoinColumn =
    joinTable.inverseJoinColumn ??
    defaultJoinColumnName(inverseMeta.tableName, inversePk);

  // Join-column type = the entity's exact PK column type (#90/#87).
  // If the type cannot be derived — a configuration error; there is no silent
  // fallback to Uuid: it would produce a schema incompatible with the data.
  const ownerPkType = ownerPhysical[0].type;
  if (!ownerPkType) {
    throw new Error(
      `Cannot derive type of join column "${resolvedJoinColumn}" ` +
        `for relation "${relationDesc}": primary key "${ownerPk}" of ` +
        `${Entity.name} is not declared via @YdbColumn/@YdbPrimaryColumn. ` +
        `Join-table columns reuse the exact primary key type — ` +
        `there is no implicit fallback.`,
    );
  }
  const inversePkType = inversePhysical[0].type;
  if (!inversePkType) {
    throw new Error(
      `Cannot derive type of inverse join column "${resolvedInverseJoinColumn}" ` +
        `for relation "${relationDesc}": primary key "${inversePk}" of ` +
        `${InverseEntity.name} is not declared via @YdbColumn/@YdbPrimaryColumn. ` +
        `Join-table columns reuse the exact primary key type — ` +
        `there is no implicit fallback.`,
    );
  }

  return {
    tableName: joinTable.tableName,
    joinColumn: resolvedJoinColumn,
    inverseJoinColumn: resolvedInverseJoinColumn,
    joinColumnType: ownerPkType,
    inverseJoinColumnType: inversePkType,
    ownerEntity: Entity as typeof YdbBaseEntity,
    ownerTableName: meta.tableName,
    ownerProperty: relation.propertyKey,
    inverseEntity: InverseEntity,
    inverseTableName: inverseMeta.tableName,
  };
}

/**
 * Returns the many-to-many join tables owned by the given entities.
 * The inverse side (without @JoinTable) does not produce a separate table.
 *
 * One join-table name may be declared multiple times (e.g. mirrored on both
 * sides of the relation, or when the class repeats in the input list).
 * Repeated declarations are safely deduplicated only when they describe an
 * identical physical table (#139); diverging ones are an error listing all
 * definitions: otherwise sync/migrations would silently build a schema from
 * the first declaration while relations code reads by a different one.
 *
 * @param entities - Array of entity classes.
 * @returns Array of resolved join table definitions.
 * @throws If conflicting declarations for the same table name exist.
 */
export function getManyToManyJoinTables(
  entities: (new (...args: any[]) => any)[],
): ManyToManyJoinTable[] {
  const groups = new Map<string, ManyToManyJoinTable[]>();

  for (const Entity of entities) {
    const relations = getYdbRelationsMetadata(Entity);

    for (const relation of relations) {
      const definition = resolveRelationJoinTableDefinition(Entity, relation);
      if (!definition) continue;

      const group = groups.get(definition.tableName);
      if (!group) {
        groups.set(definition.tableName, [definition]);
      } else if (
        !group.some((d) => joinTableDefinitionsEquivalent(d, definition))
      ) {
        group.push(definition);
      }
    }
  }

  // Diverging declarations of one table name are a conflict: a physical
  // table cannot be built in two different ways (#139).
  for (const group of groups.values()) {
    if (group.length > 1) {
      throw new Error(formatJoinTableConflict(group));
    }
  }

  return [...groups.values()].map(([first]) => first);
}

/**
 * Global reconciliation of a join-table declaration against all registered
 * entities (#139): if the same table name is declared by another relation
 * with a different physical description — an error enumerating the
 * definitions.
 *
 * Called by the relations runtime so that a conflict which schema
 * sync/verify/migrations would reject does not pass silently on read:
 * locally for the (owner, inverse) pair the declaration may be the only one,
 * but the table name is already taken by a diverging declaration elsewhere
 * in the model.
 */
export function assertNoForeignJoinTableConflicts(
  canonical: ManyToManyJoinTable,
  prefix?: string,
): void {
  const canonicalTable = resolveEffectiveTableName(
    canonical.tableName,
    prefix,
    false,
  );
  for (const Entity of getRegisteredYdbEntities()) {
    // Each declaration belongs to its owning configuration's table namespace
    // (#315): use the owning scope's prefix when claimed, falling back to the
    // current prefix for unclaimed classes (preserves #139 strictness inside
    // one unscoped model). A claimed scope with no prefix stays unprefixed.
    const otherScope = getEntityOrmScope(Entity);
    const otherPrefix = otherScope ? otherScope.prefix : prefix;
    const relations = getYdbRelationsMetadata(Entity);
    for (const relation of relations) {
      // Broken irrelevant declarations must not break reading another
      // relation: a full model scan (schema sync/verify/migrations) will
      // reject them with the same error. Only a real table-name conflict
      // fails this check.
      let other: ManyToManyJoinTable | undefined;
      let otherTable: string;
      try {
        other = resolveRelationJoinTableDefinition(Entity, relation);
        if (!other) continue;
        otherTable = resolveEffectiveTableName(
          other.tableName,
          otherPrefix,
          false,
        );
      } catch {
        continue;
      }
      if (otherTable !== canonicalTable) continue;
      // Equivalent (e.g. mirrored) declarations are allowed.
      if (joinTableDefinitionsEquivalent(canonical, other)) continue;
      throw new Error(
        formatJoinTableConflict([canonical, other]) +
          `\nDetected while resolving runtime relation access — the same ` +
          `conflict would fail schema sync/verify/migration generation.`,
      );
    }
  }
}

/**
 * Compares two join-table descriptions as a PHYSICAL table (#139): the
 * "entity → column name + type" pairs match; the declaration direction does
 * not matter (mirrored declarations on both sides are equivalent). Types are
 * derived from the specific entities' PKs, so the comparison also covers PK
 * semantics; entity identity guarantees the same default name/type source.
 *
 * @param a - First join table definition.
 * @param b - Second join table definition.
 * @returns True if definitions describe the same physical table.
 */
export function joinTableDefinitionsEquivalent(
  a: Pick<
    ManyToManyJoinTable,
    | 'ownerEntity'
    | 'joinColumn'
    | 'joinColumnType'
    | 'inverseEntity'
    | 'inverseJoinColumn'
    | 'inverseJoinColumnType'
  >,
  b: Pick<
    ManyToManyJoinTable,
    | 'ownerEntity'
    | 'joinColumn'
    | 'joinColumnType'
    | 'inverseEntity'
    | 'inverseJoinColumn'
    | 'inverseJoinColumnType'
  >,
): boolean {
  const sameSide = (
    e1: typeof YdbBaseEntity,
    c1: string | undefined,
    t1: YdbPrimitive | undefined,
    e2: typeof YdbBaseEntity,
    c2: string | undefined,
    t2: YdbPrimitive | undefined,
  ) => e1 === e2 && c1 === c2 && t1 === t2;

  return (
    (sameSide(
      a.ownerEntity,
      a.joinColumn,
      a.joinColumnType,
      b.ownerEntity,
      b.joinColumn,
      b.joinColumnType,
    ) &&
      sameSide(
        a.inverseEntity,
        a.inverseJoinColumn,
        a.inverseJoinColumnType,
        b.inverseEntity,
        b.inverseJoinColumn,
        b.inverseJoinColumnType,
      )) ||
    (sameSide(
      a.ownerEntity,
      a.joinColumn,
      a.joinColumnType,
      b.inverseEntity,
      b.inverseJoinColumn,
      b.inverseJoinColumnType,
    ) &&
      sameSide(
        a.inverseEntity,
        a.inverseJoinColumn,
        a.inverseJoinColumnType,
        b.ownerEntity,
        b.joinColumn,
        b.joinColumnType,
      ))
  );
}

/** Human-readable description of one join-table definition (for errors). */
function formatJoinTableDefinition(d: ManyToManyJoinTable): string {
  return (
    `- ${d.ownerEntity.name}.${d.ownerProperty} -> ${d.inverseEntity.name} ` +
    `(columns: ${d.joinColumn}:${d.joinColumnType}, ` +
    `${d.inverseJoinColumn}:${d.inverseJoinColumnType})`
  );
}

function formatJoinTableConflict(group: ManyToManyJoinTable[]): string {
  return (
    `Conflicting definitions for many-to-many join table ` +
    `"${group[0].tableName}" (${group.length} declarations):\n` +
    group.map(formatJoinTableDefinition).join('\n') +
    `\nAll @JoinTable declarations sharing a table name must describe the ` +
    `same physical table: identical columns, types and entity pairs.`
  );
}
