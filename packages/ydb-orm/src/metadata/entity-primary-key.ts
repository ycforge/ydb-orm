import type { YdbPrimitive } from '../core/types.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import { getYdbEntityMetadata } from './entity-metadata.js';
import { getStrictEntityJoinModel } from '../relations/relation-join-columns.js';

/** Where a physical primary-key column comes from. */
export type YdbPrimaryKeyColumnSource = 'declared' | 'relation-shadow';

/** One physical primary-key column in effective order (#300). */
export interface YdbPrimaryKeyColumn {
  readonly name: string;
  readonly type: YdbPrimitive;
  readonly source: YdbPrimaryKeyColumnSource;
  /** Owning relation property (shadow components only). */
  readonly relation?: string;
  /** Referenced target PK component (shadow components only). */
  readonly referencedProperty?: string;
}

/** Effective physical primary key of an entity (#300). */
export interface YdbEntityPrimaryKey {
  readonly entity: string;
  readonly tableName: string;
  /** Components in effective order; columns.map((c) => c.name) === order. */
  readonly columns: readonly YdbPrimaryKeyColumn[];
  readonly order: readonly string[];
  /** True when `@YdbEntity({ primaryKeyOrder })` supplied the order. */
  readonly explicit: boolean;
}

/**
 * Effective physical primary-key order: declared `@YdbPrimaryColumn`
 * components plus relation-owned shadow PK components, in the explicit
 * `primaryKeyOrder` when provided, otherwise in automatic declaration order.
 *
 * The result is the same tuple used by schema sync, migrations, persistence
 * (`WHERE`/`ORDER BY`) and the encryption `pk:v1` binding — the relation join
 * model is the single source of the order, not a second computation.
 */
export function getEntityPrimaryKeyColumns(
  entity: typeof YdbBaseEntity,
): readonly string[] {
  return getStrictEntityJoinModel(entity).physicalPrimaryKeys;
}

/**
 * Rich descriptor of the effective physical primary key: per-column type and
 * shadow provenance plus the entity/table/order flags (#300).
 */
export function describeEntityPrimaryKey(
  entity: typeof YdbBaseEntity,
): YdbEntityPrimaryKey {
  const meta = getYdbEntityMetadata(entity);
  if (!meta) {
    throw new Error(`Entity ${entity.name} is not decorated with @YdbEntity.`);
  }

  const joinModel = getStrictEntityJoinModel(entity);
  const order = [...joinModel.physicalPrimaryKeys];

  const shadowInfo = new Map<
    string,
    { relation: string; referencedProperty: string; type: YdbPrimitive }
  >();
  for (const resolved of joinModel.byProperty.values()) {
    if (resolved.direction !== 'owned') continue;
    for (const column of resolved.columns) {
      if (!column.shadow) continue;
      shadowInfo.set(column.databaseName, {
        relation: resolved.relation.propertyKey,
        referencedProperty: column.referencedProperty,
        type: column.type,
      });
    }
  }

  const columns: YdbPrimaryKeyColumn[] = order.map((name) => {
    const shadow = shadowInfo.get(name);
    if (shadow) {
      return {
        name,
        type: shadow.type,
        source: 'relation-shadow',
        relation: shadow.relation,
        referencedProperty: shadow.referencedProperty,
      } satisfies YdbPrimaryKeyColumn;
    }
    return {
      name,
      type: meta.schema[name],
      source: 'declared',
    } satisfies YdbPrimaryKeyColumn;
  });

  return {
    entity: meta.target.name,
    tableName: meta.tableName,
    columns,
    order,
    explicit: meta.primaryKeyOrder !== undefined,
  };
}
