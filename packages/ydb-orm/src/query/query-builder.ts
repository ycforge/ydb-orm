import { getEntityDbSchema } from '../persistence/entity-persistence.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
} from '../metadata/entity-metadata.js';
import { resolveEntityTableMetadata } from '../core/table-names.js';
import { getEntityRuntime } from '../entity/entity-runtime.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import type { QueryOptions } from '../core/query-options.js';
import {
  assertKnownOrderField,
  normalizeOrderDirection,
  validateOrderClauses,
  type OrderDirection,
} from './order.js';
import { assertValidCacheTtl } from '../core/query-cache.js';
import type { QueryCacheOption } from '../core/query-cache.js';
import type { YdbPrimitive } from '../core/types.js';
import { resolveReadProjection } from '../persistence/read-projection.js';
import { buildPhysicalDefaultSelect } from '../persistence/physical-columns.js';
import { isReservedEncryptionColumn } from '../encryption/envelope/columns.js';
import {
  resolveRetrieveLimit,
  resolveRetrieveOffset,
  UNBOUNDED_RETRIEVE_LIMIT,
} from '../core/query-limits.js';
import { YdbQueryError } from '../core/query-error.js';
import { isYdbExpression, type YdbExpression } from './expression.js';
import { validateAlias } from './expression-sql.js';
import {
  buildAggregateProjection,
  validateAggregateGroupColumns,
} from './aggregate.js';
import type { RawDecodeOptions } from '../persistence/raw-query.js';
import {
  buildRawProjection,
  type RawProjectionPlan,
} from '../persistence/raw-projection.js';

// The canonical constants live in core/query-limits.ts (single definition point
// of LIMIT/OFFSET semantics for the builder and persistence); re-export keeps
// the public API intact.
export {
  DEFAULT_RETRIEVE_LIMIT,
  MAX_RETRIEVE_LIMIT,
} from '../core/query-limits.js';

/** Sort direction for ORDER BY clauses. */
export type { OrderDirection } from './order.js';

/** Result of toYql(): the assembled SQL and parameter values (before mapping to YDB types). */
export interface BuiltQuery {
  sql: string;
  values: Record<string, any>;
}

interface CompiledQuery extends BuiltQuery {
  keys: string[];
  dbSchema: Record<string, YdbPrimitive>;
  fields: Record<string, string>;
}

type EntityClass<T extends YdbBaseEntity> = {
  new (): T;
} & typeof YdbBaseEntity;

/** Logical WHERE combinators that must never overwrite an accumulated group. */
function isLogicalNode(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const record = node as Record<string, any>;
  return (
    record.$and !== undefined ||
    record.$or !== undefined ||
    record.$expr !== undefined
  );
}

/**
 * Chainable query builder over an Active Record entity.
 * `where()` / `andWhere()` add conditions that support the same WHERE
 * operators as the persistence layer, including comparison operators,
 * `$in`, `$like`, `$between`, `$and` / `$or`, JSON predicates, and
 * related-entity filters where supported.
 *
 * Accumulated predicates are kept as an AND-joined list of expression
 * factors (#233): a new criteria carrying a logical key is appended as a
 * separate factor instead of overwriting an existing root `$and`/`$or`.
 * So `.where({ $or: [A, B] }).andWhere({ $or: [C, D] })` yields
 * `(A OR B) AND (C OR D)`.
 *
 * JSON predicates (`andWhereJsonExists` / `andWhereJsonValue`) for the same
 * column do NOT overwrite each other — they compose via AND (#201).
 * Encrypted fields with a blind index are supported just like in find/findAll.
 *
 * The builder is reusable: builder methods (where/orderBy/limit/... ) and
 * execution methods (getMany/getOne/toYql) do not mutate each other's state.
 * The same builder can be executed multiple times — the result is identical.
 *
 * @example
 *   const photos = await PhotoEntity.query()
 *     .where({ is_public: true })
 *     .orderBy('rating', 'DESC')
 *     .limit(20)
 *     .getMany();
 */
export class YdbQueryBuilder<T extends YdbBaseEntity> {
  private factors: Record<string, any>[] = [];
  private orderClauses: { field: string; direction: OrderDirection }[] = [];
  private limitValue?: number;
  private offsetValue?: number;
  private queryOptions?: QueryOptions;
  private selectColumns?: string[];
  private selectMap?: Record<string, string | YdbExpression>;
  private groupByColumns: string[] = [];
  private aggregateDefinition?: Record<string, YdbExpression>;
  private cacheOption?: QueryCacheOption;

  constructor(private readonly entity: EntityClass<T>) {}

  /** Adds equality conditions (AND). Repeated calls append to the conditions. */
  where(criteria: Record<string, any>): this {
    this.addAndCriteria(criteria);
    return this;
  }

  /** Alias of where() for readable chains. */
  andWhere(criteria: Record<string, any>): this {
    return this.where(criteria);
  }

  /**
   * Adds a condition OR-ed with the ENTIRE accumulated predicate
   * (#173): `.where(A).orWhere(B)` yields `A OR B`, not `A AND (B)`.
   *
   * Repeated orWhere calls build a flat chain `A OR B OR C`; a subsequent
   * andWhere/where is combined via AND: `(A OR B OR C) AND D`.
   */
  orWhere(criteria: Record<string, any>): this {
    const current = this.materialize();
    const keys = current
      ? Object.keys(current).filter((key) => current[key] !== undefined)
      : [];
    // No accumulated predicate — the first orWhere just sets the predicate.
    if (!current || keys.length === 0) {
      this.factors = [{ ...criteria }];
      return this;
    }
    // The accumulated predicate is exactly $or: append to the existing list,
    // keeping the flat `A OR B OR C` chain without nesting.
    if (keys.length === 1 && keys[0] === '$or') {
      const existing = current.$or;
      const list = Array.isArray(existing) ? existing : [existing];
      this.factors = [{ $or: [...list, criteria] }];
      return this;
    }
    this.factors = [{ $or: [current, criteria] }];
    return this;
  }

  /**
   * Combines a new criteria node with the accumulated predicate via AND (#233).
   *
   * Plain criteria are merged into the last plain factor by key (preserving
   * the previous scalar semantics exactly). A criteria carrying a logical key
   * is appended as a separate factor, so repeated root `$and`/`$or` groups are
   * never overwritten.
   */
  private addAndCriteria(criteria: Record<string, any>): void {
    const last = this.factors[this.factors.length - 1];
    if (
      last !== undefined &&
      !isLogicalNode(last) &&
      !isLogicalNode(criteria)
    ) {
      this.factors[this.factors.length - 1] = { ...last, ...criteria };
      return;
    }
    this.factors.push({ ...criteria });
  }

  /**
   * Materializes the AND-joined factors into a single WHERE node. A lone
   * factor is used as-is; several factors become a root `$and` group. The
   * WHERE compiler renders `$and` without redundant outer parentheses, so the
   * result is `(A OR B) AND (C OR D)` rather than `((A OR B) AND (C OR D))`.
   */
  private materialize(): Record<string, any> | undefined {
    if (this.factors.length === 0) return undefined;
    if (this.factors.length === 1) return this.factors[0];
    return { $and: this.factors };
  }

  /**
   * Adds a JSON_EXISTS condition for a JSON column (#201).
   * The column must be declared as `@YdbColumn('Json')`, `@YdbColumn('JsonDocument')`
   * or `@YdbJson()`.
   *
   * Multiple JSON predicates for the same column are preserved and combined
   * via AND (`$and` composition), not overwriting each other.
   */
  andWhereJsonExists(column: string, path: string): this {
    return this.appendJsonCondition(column, { $jsonExists: path });
  }

  /**
   * Adds a JSON_VALUE = value condition for a JSON column (#201).
   * The value is compared as a string (Utf8).
   *
   * Multiple JSON predicates for the same column are preserved and combined
   * via AND (`$and` composition), not overwriting each other.
   */
  andWhereJsonValue(column: string, path: string, value: any): this {
    return this.appendJsonCondition(column, {
      $jsonValue: { path, equals: value },
    });
  }

  /**
   * Accumulates a JSON predicate for a column (#201). An existing predicate
   * for the same column is not overwritten: the first is stored as-is, every
   * subsequent one is appended via `$and` (explicit AND semantics).
   */
  private appendJsonCondition(
    column: string,
    predicate: Record<string, any>,
  ): this {
    const target = this.ensurePlainFactor();
    const existing: unknown = target[column];
    const isJsonGroup =
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      Object.keys(existing).length === 1 &&
      Array.isArray((existing as { $and: unknown }).$and);
    let next: unknown;
    if (existing === undefined) {
      next = predicate;
    } else if (isJsonGroup) {
      // Already-accumulated group — append to the flat `$and` list.
      const members = (existing as { $and: unknown[] }).$and;
      next = { $and: [...members, predicate] };
    } else {
      // Any previous value of the same column is preserved into the group.
      next = { $and: [existing, predicate] };
    }
    target[column] = next;
    return this;
  }

  /**
   * Returns the last factor if it is plain (no logical key) so a JSON
   * predicate can be merged into it; otherwise starts a new plain factor.
   * Keeps `appendJsonCondition` composing with ordinary where/andWhere
   * criteria while never writing into a logical group (#233).
   */
  private ensurePlainFactor(): Record<string, any> {
    const last = this.factors[this.factors.length - 1];
    if (last !== undefined && !isLogicalNode(last)) return last;
    const factor: Record<string, any> = {};
    this.factors.push(factor);
    return factor;
  }

  /** Sets the ORDER BY clause, replacing any previously set order. */
  orderBy(
    field: Extract<keyof T, string>,
    direction: OrderDirection = 'ASC',
  ): this {
    this.assertOrderField(field);
    this.orderClauses = [
      { field, direction: this.normalizeDirection(direction) },
    ];
    return this;
  }

  /** Appends an additional ORDER BY clause. */
  addOrderBy(
    field: Extract<keyof T, string>,
    direction: OrderDirection = 'ASC',
  ): this {
    this.assertOrderField(field);
    this.orderClauses.push({
      field,
      direction: this.normalizeDirection(direction),
    });
    return this;
  }

  /**
   * Runtime validation of the sort direction: trim + uppercase,
   * whitelist ASC|DESC. Protects against SQL injection via a direction
   * passed as any/from JS, bypassing the TS OrderDirection type.
   */
  private normalizeDirection(direction: unknown): OrderDirection {
    return normalizeOrderDirection(direction);
  }

  /**
   * Selects specific columns for the query (instead of SELECT *).
   *
   * Empty-projection semantics (#202): `select([])` is explicitly rejected
   * with an error rather than silently falling back to the default
   * projection. Omitting `select()` keeps the default projection of all
   * declared columns (#164).
   */
  select(columns: string[] | Record<string, string | YdbExpression>): this {
    if (Array.isArray(columns)) {
      if (columns.length === 0) {
        throw new Error(
          `Invalid select: expected a non-empty array of column names. ` +
            `Received ${JSON.stringify(columns)}. ` +
            `To use the default projection, omit select() entirely.`,
        );
      }
      this.selectColumns = columns;
      this.selectMap = undefined;
      return this;
    }
    if (columns !== null && typeof columns === 'object') {
      const entries = Object.entries(columns);
      if (entries.length === 0) {
        throw new Error(
          `Invalid select: expected a non-empty alias-to-column/expression map. ` +
            `To use the default projection, omit select() entirely.`,
        );
      }
      const map: Record<string, string | YdbExpression> = {};
      for (const [alias, value] of entries) {
        validateAlias(alias);
        if (
          typeof value !== 'string' &&
          !(value !== null && typeof value === 'object')
        ) {
          throw new YdbQueryError(
            'EXPRESSION_TYPE_MISMATCH',
            `Invalid select entry for alias "${alias}": expected a column name or expression`,
          );
        }
        map[alias] = value;
      }
      this.selectMap = map;
      this.selectColumns = undefined;
      return this;
    }
    throw new Error(
      `Invalid select: expected a non-empty array of column names. ` +
        `Received ${JSON.stringify(columns)}. ` +
        `To use the default projection, omit select() entirely.`,
    );
  }

  /**
   * Groups raw aggregate results by one or more columns.
   * Accepts variadic column names or arrays of column names.
   */
  groupBy(...columns: (string | readonly string[])[]): this {
    const flat: string[] = [];
    for (const value of columns) {
      if (Array.isArray(value)) {
        for (const item of value) flat.push(item as string);
      } else {
        flat.push(value as string);
      }
    }
    this.groupByColumns = flat;
    return this;
  }

  /**
   * Defines the aggregate raw projection (alias -> aggregate expression).
   * Replaces any previous aggregate definition; requires getRawMany/getRawOne.
   */
  aggregate(definition: Record<string, YdbExpression>): this {
    if (
      definition === null ||
      typeof definition !== 'object' ||
      Array.isArray(definition)
    ) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `aggregate() expects an alias-to-aggregate-expression map on entity ${this.entity.name}`,
      );
    }
    const entries = Object.entries(definition);
    if (!entries.length) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `aggregate() requires at least one aggregate expression on entity ${this.entity.name}`,
      );
    }
    const map: Record<string, YdbExpression> = {};
    for (const [alias, value] of entries) {
      validateAlias(alias);
      if (!isYdbExpression(value)) {
        throw new YdbQueryError(
          'EXPRESSION_TYPE_MISMATCH',
          `Invalid aggregate entry for alias "${alias}" on entity ${this.entity.name}: expected an aggregate expression`,
        );
      }
      map[alias] = value;
    }
    this.aggregateDefinition = map;
    return this;
  }

  /**
   * Limits the number of returned rows (LIMIT).
   *
   * Explicit semantics (no silent clamp into the 1..1000 range):
   * - `limit(0)` — `LIMIT 0`: guaranteed empty result `[]`;
   * - positive integer `n` — up to `n` rows, capped at
   *   MAX_RETRIEVE_LIMIT (safety ceiling);
   * - limit not set — the safety default DEFAULT_RETRIEVE_LIMIT applies
   *   (see resolveLimit);
   * - negative, fractional or non-finite value — error.
   *
   * The value is stored on the builder and does not change during execution:
   * getOne()/getMany()/toYql() read it but never overwrite it.
   */
  limit(limit: number): this {
    this.limitValue = limit;
    return this;
  }

  /** Sets the offset for the query. Fractional values are floored; negatives become 0. */
  offset(offset: number): this {
    this.offsetValue = offset;
    return this;
  }

  /** QueryOptions: trx, signal, timeout. Builder limit/offset take precedence. */
  options(options: QueryOptions): this {
    this.queryOptions = options;
    return this;
  }

  /**
   * Enables the read-through cache for this query (TTL required).
   * The key must be a non-empty string and tags an array of non-empty
   * strings when provided; violations throw `Invalid cache key/tags`.
   */
  cache(
    ttlMs: number | { ttlMs: number; key?: string; tags?: string[] },
  ): this {
    if (typeof ttlMs === 'number') {
      assertValidCacheTtl(ttlMs);
      this.cacheOption = { ttlMs };
    } else {
      assertValidCacheTtl(ttlMs.ttlMs);
      if (ttlMs.key !== undefined && ttlMs.key !== null) {
        if (typeof ttlMs.key !== 'string' || !ttlMs.key.length) {
          throw new Error(
            `Invalid cache key: ${String(ttlMs.key)}. Expected a non-empty string.`,
          );
        }
      }
      if (ttlMs.tags !== undefined && ttlMs.tags !== null) {
        if (
          !Array.isArray(ttlMs.tags) ||
          ttlMs.tags.some((t) => typeof t !== 'string' || !t.length)
        ) {
          throw new Error(
            'Invalid cache tags: expected an array of non-empty strings.',
          );
        }
      }
      this.cacheOption = { ...ttlMs };
    }
    return this;
  }

  /** Disables the read-through cache for this query (bypasses @YdbCache). */
  noCache(): this {
    this.cacheOption = false;
    return this;
  }

  /** Assembles the SQL and parameter values without executing. */
  async toYql(): Promise<BuiltQuery> {
    if (this.selectMap || this.aggregateDefinition) {
      const { sql, values } = await this.buildRawSql();
      return { sql, values };
    }
    const { sql, values } = await this.build();
    return { sql, values };
  }

  /** Executes the query and returns entities (with eager relations). */
  async getMany(): Promise<T[]> {
    if (this.selectMap || this.aggregateDefinition) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Aliased, expression or aggregate projections on entity ${this.entity.name} require getRawMany()/getRawOne()`,
      );
    }
    const { sql, values, keys, dbSchema, fields } = await this.build();
    const rows = await this.entity._executeSelect(
      sql,
      values,
      keys,
      dbSchema,
      this.effectiveOptions(),
      fields,
    );
    return rows as T[];
  }

  /** Alias of getMany(). */
  execute(): Promise<T[]> {
    return this.getMany();
  }

  /**
   * Returns the first row or null.
   *
   * Does not mutate the source builder: LIMIT 1 is applied to a clone.
   * A later getMany()/toYql() on the same builder keeps the user-set limit.
   */
  async getOne(): Promise<T | null> {
    const result = await this.clone().limit(1).getMany();
    return result[0] ?? null;
  }

  /** COUNT(*) over the same conditions (ignores limit/offset/order). */
  async getCount(): Promise<number> {
    const meta = this.getMeta();
    const { whereClause, values, keys, dbSchema, fields } =
      await this.entity._buildWhereClause(
        this.materialize() ?? {},
        this.effectiveOptions(),
      );
    const sql =
      `SELECT COUNT(*) AS cnt FROM ${quoteIdentifier(meta.tableName)}` +
      `${whereClause ? ` ${whereClause}` : ''}`;
    return this.entity._executeCount(
      sql,
      values,
      keys,
      dbSchema,
      this.effectiveOptions(),
      fields,
    );
  }

  /**
   * Executes a raw projection: columns or aliased expressions selected by
   * select(). Requires an explicit projection; rows are not hydrated.
   */
  async getRawMany<R = Record<string, any>>(
    options?: RawDecodeOptions,
  ): Promise<R[]> {
    const { plan: rawPlan, groupBySql } = this.createRawProjection();
    const meta = this.getMeta();
    const {
      whereClause,
      values: whereValues,
      keys: whereKeys,
      dbSchema: whereDbSchema,
      fields: whereFields,
    } = await this.entity._buildWhereClause(
      this.materialize() ?? {},
      this.effectiveOptions(),
    );
    this.validateOrderFields(whereDbSchema);
    const orderClause = this.orderClauses.length
      ? ' ORDER BY ' +
        this.orderClauses
          .map((o) => `${quoteIdentifier(o.field)} ${o.direction}`)
          .join(', ')
      : '';
    const sql =
      `SELECT ${rawPlan.sql} FROM ${quoteIdentifier(meta.tableName)}` +
      `${whereClause ? ` ${whereClause}` : ''}${groupBySql}${orderClause}` +
      this.rawLimitClause();
    const values: Record<string, any> = {
      ...whereValues,
      ...rawPlan.values,
    };
    const keys = [...whereKeys, ...rawPlan.keys];
    const dbSchema = { ...whereDbSchema, ...rawPlan.dbSchema };
    const fields = { ...whereFields, ...rawPlan.paramFields };
    const rows = await this.entity._executeRaw(
      sql,
      values,
      keys,
      dbSchema,
      this.effectiveOptions(),
      fields,
      rawPlan.fields,
      options,
    );
    return rows as R[];
  }

  /** Returns the first raw row or null when the result is empty. */
  async getRawOne<R = Record<string, any>>(
    options?: RawDecodeOptions,
  ): Promise<R | null> {
    const rows = await this.clone().limit(1).getRawMany<R>(options);
    return rows[0] ?? null;
  }

  private createRawProjection(): {
    plan: RawProjectionPlan;
    groupBySql: string;
  } {
    const meta = this.getMeta();
    if (this.aggregateDefinition) {
      if (this.selectMap || this.selectColumns?.length) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `select() cannot be combined with aggregate() on entity ${this.entity.name}`,
        );
      }
      const plan = buildAggregateProjection(
        meta,
        this.entity.name,
        this.groupByColumns,
        this.aggregateDefinition,
      );
      return { plan, groupBySql: this.buildGroupBySql(meta) };
    }
    if (!this.selectMap && !this.selectColumns?.length) {
      throw new YdbQueryError(
        'RAW_PROJECTION_REQUIRED',
        `Raw getters require an explicit projection via select() or aggregate() on entity ${this.entity.name}`,
      );
    }
    if (this.groupByColumns.length) {
      validateAggregateGroupColumns(
        meta,
        this.entity.name,
        this.groupByColumns,
      );
    }
    const input = this.selectMap ?? this.selectColumns;
    return {
      plan: buildRawProjection(meta, this.entity.name, input!),
      groupBySql: this.buildGroupBySql(meta),
    };
  }

  private buildGroupBySql(meta: YdbEntityMetadata): string {
    if (!this.groupByColumns.length) return '';
    validateAggregateGroupColumns(meta, this.entity.name, this.groupByColumns);
    return ' GROUP BY ' + this.groupByColumns.map(quoteIdentifier).join(', ');
  }

  private rawLimitClause(): string {
    if (!this.aggregateDefinition) {
      return ` LIMIT ${this.resolveLimit()} OFFSET ${this.resolveOffset()}`;
    }
    const hasExplicitLimit =
      this.limitValue !== undefined || this.queryOptions?.limit !== undefined;
    const hasExplicitOffset =
      this.offsetValue !== undefined || this.queryOptions?.offset !== undefined;
    if (!hasExplicitLimit && !hasExplicitOffset) return '';
    if (!hasExplicitLimit) {
      return ` LIMIT ${UNBOUNDED_RETRIEVE_LIMIT} OFFSET ${this.resolveOffset()}`;
    }
    return ` LIMIT ${this.resolveLimit()} OFFSET ${this.resolveOffset()}`;
  }

  private async buildRawSql(): Promise<BuiltQuery> {
    const { plan: rawPlan, groupBySql } = this.createRawProjection();
    const meta = this.getMeta();
    const {
      whereClause,
      values: whereValues,
      dbSchema: whereDbSchema,
    } = await this.entity._buildWhereClause(
      this.materialize() ?? {},
      this.effectiveOptions(),
    );
    this.validateOrderFields(whereDbSchema);
    const orderClause = this.orderClauses.length
      ? ' ORDER BY ' +
        this.orderClauses
          .map((o) => `${quoteIdentifier(o.field)} ${o.direction}`)
          .join(', ')
      : '';
    return {
      sql:
        `SELECT ${rawPlan.sql} FROM ${quoteIdentifier(meta.tableName)}` +
        `${whereClause ? ` ${whereClause}` : ''}${groupBySql}${orderClause}` +
        this.rawLimitClause(),
      values: { ...whereValues, ...rawPlan.values },
    };
  }

  private effectiveOptions(): QueryOptions | undefined {
    if (this.cacheOption === undefined) return this.queryOptions;
    return { ...this.queryOptions, cache: this.cacheOption };
  }

  /** Clone of the builder: executing the clone does not change the source's state. */
  private clone(): YdbQueryBuilder<T> {
    const copy = new YdbQueryBuilder<T>(this.entity);
    copy.factors = this.factors.map((factor) => ({ ...factor }));
    copy.orderClauses = this.orderClauses.map((o) => ({ ...o }));
    copy.limitValue = this.limitValue;
    copy.offsetValue = this.offsetValue;
    copy.selectColumns = this.selectColumns
      ? [...this.selectColumns]
      : undefined;
    copy.selectMap = this.selectMap ? { ...this.selectMap } : undefined;
    copy.groupByColumns = [...this.groupByColumns];
    copy.aggregateDefinition = this.aggregateDefinition
      ? { ...this.aggregateDefinition }
      : undefined;
    copy.queryOptions = this.queryOptions;
    copy.cacheOption =
      this.cacheOption === undefined || this.cacheOption === false
        ? this.cacheOption
        : { ...this.cacheOption };
    return copy;
  }

  private async build(): Promise<CompiledQuery> {
    if (this.selectMap || this.aggregateDefinition) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Aliased, expression or aggregate projections on entity ${this.entity.name} require getRawMany()/getRawOne()`,
      );
    }
    const meta = this.getMeta();
    const { whereClause, values, keys, dbSchema, fields } =
      await this.entity._buildWhereClause(
        this.materialize() ?? {},
        this.effectiveOptions(),
      );
    this.validateOrderFields(dbSchema);
    this.validateSelectFields(dbSchema);

    const effectiveSelect = resolveReadProjection(meta, this.selectColumns);

    const orderClause = this.orderClauses.length
      ? ' ORDER BY ' +
        this.orderClauses
          .map((o) => `${quoteIdentifier(o.field)} ${o.direction}`)
          .join(', ')
      : '';

    const selectClause = effectiveSelect?.length
      ? effectiveSelect.map(quoteIdentifier).join(', ')
      : // Default projection — declared columns, shadow FK columns and (for
        // enrolled entities) the reserved envelope columns. SELECT * would also
        // pull columns removed from the metadata.
        buildPhysicalDefaultSelect(meta).map(quoteIdentifier).join(', ');

    const sql =
      `SELECT ${selectClause} FROM ${quoteIdentifier(meta.tableName)}` +
      `${whereClause ? ` ${whereClause}` : ''}${orderClause}` +
      ` LIMIT ${this.resolveLimit()} OFFSET ${this.resolveOffset()}`;

    return { sql, values, keys, dbSchema, fields };
  }

  private getMeta() {
    const meta = getYdbEntityMetadata(this.entity);
    if (!meta) {
      throw new Error(
        `Class ${this.entity.name} is not decorated with @YdbEntity. ` +
          `Add @YdbEntity('table_name') to the class and declare its columns ` +
          `via @YdbColumn/@YdbPrimaryColumn.`,
      );
    }
    return resolveEntityTableMetadata(
      meta,
      getEntityRuntime(this.entity).scope?.prefix,
    );
  }

  private assertOrderField(field: string): void {
    const schema = getEntityDbSchema(this.getMeta());
    assertKnownOrderField(field, schema, this.entity.name);
  }

  private validateOrderFields(dbSchema: Record<string, YdbPrimitive>): void {
    validateOrderClauses(
      this.orderClauses,
      dbSchema,
      this.entity.name,
      isReservedEncryptionColumn,
    );
  }

  private validateSelectFields(dbSchema: Record<string, YdbPrimitive>): void {
    for (const field of this.selectColumns ?? []) {
      if (isReservedEncryptionColumn(field)) {
        throw new Error(
          `Reserved encryption column "${field}" cannot be used in select on entity ${this.entity.name}.`,
        );
      }
      if (!Object.hasOwn(dbSchema, field)) {
        throw new Error(
          `Unknown field in select: "${field}" on entity ` +
            `${this.entity.name}. Known fields: ${this.knownFields(dbSchema)}. ` +
            `Check for a typo in the property name.`,
        );
      }
    }
  }

  private knownFields(dbSchema: Record<string, YdbPrimitive>): string {
    return Object.keys(dbSchema).join(', ');
  }

  // LIMIT/OFFSET semantics are shared with persistence (core/query-limits.ts):
  // builder limit() takes precedence over queryOptions.limit; 0 → LIMIT 0;
  // negative/fractional → error; ceiling MAX_RETRIEVE_LIMIT.
  private resolveLimit(): number {
    return resolveRetrieveLimit(this.limitValue ?? this.queryOptions?.limit);
  }

  private resolveOffset(): number {
    return resolveRetrieveOffset(this.offsetValue ?? this.queryOptions?.offset);
  }
}
