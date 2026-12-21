import {
  Int64,
  Primitive,
  TimestampType,
  Uint32,
  Uint64,
} from '@ydbjs/value/primitive';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import type { YdbPrimitive } from '../core/types.js';
import { YdbQueryError } from '../core/query-error.js';
import { quoteIdentifier, validateIdentifier } from '../core/sql-utils.js';
import { resolveRetrieveLimit } from '../core/query-limits.js';
import {
  getYdbEntityMetadata,
  type YdbEntityMetadata,
} from '../metadata/entity-metadata.js';
import {
  getYdbIndexesMetadata,
  resolveIndexName,
} from '../decorators/index.decorator.js';
import {
  buildPhysicalDefaultSelect,
  getPhysicalDbSchema,
  isEntityEnvelopeEnrolled,
} from '../persistence/physical-columns.js';
import {
  classifyProtectedSource,
  getEntityTenantBindingColumns,
} from '../persistence/protected-sources.js';
import {
  getPhysicalPrimaryKeys,
  getShadowJoinColumns,
} from '../relations/relation-join-columns.js';
import { normalizeOrderDirection, type OrderDirection } from './order.js';
import { mapToYdb } from '../core/mapper.js';

export type KeysetOrderBy = string | readonly [string, OrderDirection];

export interface KeysetOptions {
  orderBy: readonly KeysetOrderBy[];
  after?: readonly unknown[];
  limit?: number;
  where?: Record<string, any>;
  view?: string;
}

export interface KeysetPage<T> {
  items: T[];
  nextAfter: readonly unknown[] | null;
}

type PhysicalType = YdbPrimitive | 'Uint32' | 'Uint64' | 'DyNumber';

export interface KeysetOrderColumn {
  readonly column: string;
  readonly direction: OrderDirection;
  readonly type: PhysicalType;
}

export interface KeysetCursorBinding {
  readonly name: string;
  readonly value: unknown;
}

export interface KeysetPlan {
  readonly entityName: string;
  readonly tableName: string;
  readonly orderColumns: readonly KeysetOrderColumn[];
  readonly projectionSql: readonly string[];
  readonly cursorAliases: readonly (string | undefined)[];
  readonly hasCursor: boolean;
  readonly cursorPredicate: string;
  readonly cursorBindings: readonly KeysetCursorBinding[];
  readonly limit: number;
  readonly viewName?: string;
}

const MAX_KEYSET_LIMIT = 999;
const SUPPORTED_ORDER_TYPES = new Set<PhysicalType>([
  'Uuid',
  'Utf8',
  'Bytes',
  'Int32',
  'Int64',
  'Bool',
  'Date',
  'Datetime',
  'Timestamp',
  'Uint32',
  'Uint64',
]);
const UINT32_MAX = 4294967295;
const UINT64_MAX = 18446744073709551615n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

function invalidCursor(entityName: string, detail: string): YdbQueryError {
  return new YdbQueryError(
    'EXPRESSION_INVALID_CURSOR',
    `Invalid keyset cursor on entity ${entityName}: ${detail}`,
  );
}

function isShadowJoinColumn(meta: YdbEntityMetadata, column: string): boolean {
  return getShadowJoinColumns(meta.target as typeof YdbBaseEntity).some(
    (shadow) => shadow.databaseName === column,
  );
}

function hasEncryptionBinding(meta: YdbEntityMetadata): boolean {
  return (
    meta.encryptedFields.length > 0 ||
    isEntityEnvelopeEnrolled(meta) ||
    meta.aadFields.length > 0
  );
}

function validateCallerOrderColumn(
  meta: YdbEntityMetadata,
  entityName: string,
  column: string,
  dbSchema: Record<string, YdbPrimitive>,
): void {
  if (!Object.hasOwn(dbSchema, column)) {
    throw new YdbQueryError(
      'EXPRESSION_UNKNOWN_COLUMN',
      `Unknown column "${column}" in keyset orderBy on entity ${entityName}`,
    );
  }
  const source = classifyProtectedSource(meta, column);
  if (source.protected) {
    throw new YdbQueryError(
      'KEYSET_PROTECTED_ORDER_COLUMN',
      `Column "${column}" (${source.reason}) cannot be used in keyset orderBy on entity ${entityName}`,
    );
  }
}

function validateImplicitPrimaryKey(
  meta: YdbEntityMetadata,
  entityName: string,
  column: string,
  dbSchema: Record<string, YdbPrimitive>,
): void {
  if (!Object.hasOwn(dbSchema, column)) {
    throw new YdbQueryError(
      'EXPRESSION_UNKNOWN_COLUMN',
      `Unknown primary-key column "${column}" in keyset ordering on entity ${entityName}`,
    );
  }
  const source = classifyProtectedSource(meta, column);
  if (!source.protected) return;
  if (source.reason === 'managed' && isShadowJoinColumn(meta, column)) {
    const protectedShadow =
      meta.encryptedFields.some((field) => field.propertyKey === column) ||
      meta.aadFields.includes(column) ||
      getEntityTenantBindingColumns(meta.target as typeof YdbBaseEntity).has(
        column,
      ) ||
      (hasEncryptionBinding(meta) &&
        getPhysicalPrimaryKeys(meta).includes(column));
    if (!protectedShadow) return;
  }
  throw new YdbQueryError(
    'KEYSET_PROTECTED_ORDER_COLUMN',
    `Primary-key column "${column}" (${source.reason}) cannot be used for keyset ordering on entity ${entityName}`,
  );
}

function validateKeysetView(
  meta: YdbEntityMetadata,
  entityName: string,
  view: unknown,
  userOrderColumns: readonly string[],
): string {
  if (typeof view !== 'string' || view.length === 0) {
    throw new YdbQueryError(
      'KEYSET_INVALID_VIEW',
      `Invalid keyset view on entity ${entityName}`,
    );
  }
  let viewValidIdentifier = true;
  try {
    validateIdentifier(view, 'VIEW');
  } catch {
    viewValidIdentifier = false;
  }
  if (!viewValidIdentifier) {
    throw new YdbQueryError(
      'KEYSET_INVALID_VIEW',
      `Invalid keyset view identifier on entity ${entityName}`,
    );
  }
  const logicalMeta = getYdbEntityMetadata(meta.target) ?? meta;
  const indexes = getYdbIndexesMetadata(meta.target);
  const match = indexes.find(
    (index) =>
      (index.name ?? resolveIndexName(logicalMeta.tableName, index.columns)) ===
      view,
  );
  if (!match) {
    throw new YdbQueryError(
      'KEYSET_INVALID_VIEW',
      `Unknown keyset view on entity ${entityName}`,
    );
  }
  const indexColumns = match.columns;
  if (indexColumns.length === 0 || userOrderColumns.length === 0) {
    throw new YdbQueryError(
      'KEYSET_INVALID_VIEW',
      `Keyset view requires an explicit user ordering on entity ${entityName}`,
    );
  }
  const userPrefixOfIndex = userOrderColumns.every(
    (column, i) => indexColumns[i] === column,
  );
  const indexPrefixOfUser = indexColumns.every(
    (column, i) => userOrderColumns[i] === column,
  );
  if (!userPrefixOfIndex && !indexPrefixOfUser) {
    throw new YdbQueryError(
      'KEYSET_INVALID_VIEW',
      `Keyset view leading columns do not match user ordering on entity ${entityName}`,
    );
  }
  try {
    quoteIdentifier(view);
  } catch {
    throw new YdbQueryError(
      'KEYSET_INVALID_VIEW',
      `Invalid keyset view identifier on entity ${entityName}`,
    );
  }
  return view;
}

function convertCursorValue(
  entityName: string,
  column: string,
  type: PhysicalType,
  value: unknown,
): unknown {
  try {
    switch (type) {
      case 'Utf8':
        if (typeof value !== 'string') throw new Error('not Utf8');
        return mapToYdb('Utf8', value, column);
      case 'Uuid':
        if (typeof value !== 'string') throw new Error('not Uuid');
        return mapToYdb('Uuid', value, column);
      case 'Bytes':
        if (!(value instanceof Uint8Array)) throw new Error('not Bytes');
        return mapToYdb('Bytes', value, column);
      case 'Bool':
        if (typeof value !== 'boolean') throw new Error('not Bool');
        return mapToYdb('Bool', value, column);
      case 'Int32':
        return mapToYdb('Int32', value, column);
      case 'Int64': {
        let big: bigint;
        if (typeof value === 'bigint') {
          big = value;
        } else if (typeof value === 'number') {
          if (!Number.isSafeInteger(value)) throw new Error('not Int64');
          big = BigInt(value);
        } else if (typeof value === 'string' && /^-?\d+$/.test(value)) {
          big = BigInt(value);
        } else {
          throw new Error('not Int64');
        }
        if (big < INT64_MIN || big > INT64_MAX) throw new Error('not Int64');
        return new Int64(big);
      }
      case 'Uint32': {
        if (
          typeof value !== 'number' ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > UINT32_MAX
        ) {
          throw new Error('not a Uint32');
        }
        return new Uint32(value);
      }
      case 'Uint64': {
        let big: bigint;
        if (typeof value === 'bigint') {
          big = value;
        } else if (
          typeof value === 'number' &&
          Number.isSafeInteger(value) &&
          value >= 0
        ) {
          big = BigInt(value);
        } else if (typeof value === 'string' && /^\d+$/.test(value)) {
          big = BigInt(value);
        } else {
          throw new Error('not a Uint64');
        }
        if (big < 0n || big > UINT64_MAX) throw new Error('not a Uint64');
        return new Uint64(big);
      }
      case 'Timestamp': {
        if (typeof value === 'bigint') {
          if (value < 0n || value > UINT64_MAX) {
            throw new Error('not a Timestamp');
          }
          return new Primitive(
            { value: { case: 'uint64Value', value } },
            new TimestampType(),
          );
        }
        if (!(
          value instanceof Date ||
          (typeof value === 'number' && Number.isFinite(value)) ||
          (typeof value === 'string' && value.trim().length > 0)
        )) {
          throw new Error('not a Timestamp');
        }
        return mapToYdb('Timestamp', value, column);
      }
      case 'Date':
      case 'Datetime': {
        if (!(
          value instanceof Date ||
          (typeof value === 'number' && Number.isFinite(value)) ||
          (typeof value === 'string' && value.trim().length > 0)
        )) {
          throw new Error(`not a ${type}`);
        }
        return mapToYdb(type, value, column);
      }
      default:
        throw new Error(`unsupported type ${type}`);
    }
  } catch {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_CURSOR',
      `Invalid cursor component for column "${column}" (${type}) on entity ${entityName}`,
    );
  }
}

function prepareCursor(
  entityName: string,
  orderColumns: readonly KeysetOrderColumn[],
  after: unknown,
): {
  bindings: KeysetCursorBinding[];
  predicate: string;
} {
  if (!Array.isArray(after)) {
    throw invalidCursor(entityName, 'cursor must be an array of components');
  }
  if (after.length !== orderColumns.length) {
    throw invalidCursor(
      entityName,
      `expected ${orderColumns.length} component(s), got ${after.length}`,
    );
  }
  const values: unknown[] = [];
  const bindings: KeysetCursorBinding[] = [];
  for (let index = 0; index < orderColumns.length; index += 1) {
    const raw = after[index];
    if (raw === undefined) {
      throw invalidCursor(entityName, `missing component at position ${index}`);
    }
    if (raw === null) {
      values.push(null);
      continue;
    }
    const column = orderColumns[index];
    const typed = convertCursorValue(
      entityName,
      column.column,
      column.type,
      raw,
    );
    values.push(raw);
    bindings.push({ name: `p${index}`, value: typed });
  }

  const terms: string[] = [];
  for (let index = 0; index < orderColumns.length; index += 1) {
    if (values[index] === null) continue;
    const current = orderColumns[index];
    const factors: string[] = [];
    for (let prefix = 0; prefix < index; prefix += 1) {
      const q = quoteIdentifier(orderColumns[prefix].column);
      if (values[prefix] === null) {
        factors.push(`${q} IS NULL`);
      } else {
        factors.push(`${q} = $p${prefix}`);
      }
    }
    const q = quoteIdentifier(current.column);
    const op = current.direction === 'ASC' ? '>' : '<';
    factors.push(`(${q} ${op} $p${index} OR ${q} IS NULL)`);
    terms.push(
      factors.length === 1 ? factors[0] : `(${factors.join(' AND ')})`,
    );
  }

  let predicate: string;
  if (terms.length === 0) {
    predicate = '1 = 0';
  } else if (terms.length === 1) {
    predicate = terms[0];
  } else {
    predicate = `(${terms.join(' OR ')})`;
  }
  return { bindings, predicate };
}

function buildProjection(
  meta: YdbEntityMetadata,
  orderColumns: readonly KeysetOrderColumn[],
): {
  projectionSql: string[];
  cursorAliases: (string | undefined)[];
} {
  const physical = buildPhysicalDefaultSelect(meta);
  const projectionSql = physical.map(quoteIdentifier);
  const used = new Set(physical);
  const cursorAliases: (string | undefined)[] = [];
  for (let index = 0; index < orderColumns.length; index += 1) {
    const column = orderColumns[index];
    if (column.type !== 'Timestamp') {
      cursorAliases.push(undefined);
      continue;
    }
    let alias = `__ydb_keyset_cursor_${index}`;
    while (used.has(alias)) alias = `_${alias}`;
    used.add(alias);
    cursorAliases.push(alias);
    projectionSql.push(
      `CAST(${quoteIdentifier(column.column)} AS Uint64) AS ${quoteIdentifier(alias)}`,
    );
  }
  return { projectionSql, cursorAliases };
}

export function planKeyset(
  meta: YdbEntityMetadata,
  options: KeysetOptions,
): KeysetPlan {
  const entityName = meta.target.name;
  const dbSchema = getPhysicalDbSchema(meta);
  if (options === null || typeof options !== 'object') {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `keyset() expects an options object on entity ${entityName}`,
    );
  }
  const resolvedLimit = resolveRetrieveLimit(options.limit);
  if (resolvedLimit > MAX_KEYSET_LIMIT) {
    throw new YdbQueryError(
      'KEYSET_LIMIT_EXCEEDED',
      `Keyset limit must be at most ${MAX_KEYSET_LIMIT} on entity ${entityName}`,
    );
  }
  if (!Array.isArray(options.orderBy)) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `keyset() requires an orderBy array on entity ${entityName}`,
    );
  }

  const orderColumns: KeysetOrderColumn[] = [];
  const userOrderColumns: string[] = [];
  for (const entry of options.orderBy) {
    let column: string;
    let direction: OrderDirection;
    if (typeof entry === 'string') {
      column = entry;
      direction = 'ASC';
    } else if (
      Array.isArray(entry) &&
      entry.length === 2 &&
      typeof entry[0] === 'string'
    ) {
      column = entry[0];
      direction = normalizeOrderDirection(entry[1]);
    } else {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Invalid keyset orderBy entry on entity ${entityName}`,
      );
    }
    validateCallerOrderColumn(meta, entityName, column, dbSchema);
    userOrderColumns.push(column);
    orderColumns.push({
      column,
      direction,
      type: dbSchema[column],
    });
  }

  const present = new Set(userOrderColumns);
  for (const pkColumn of getPhysicalPrimaryKeys(meta)) {
    if (present.has(pkColumn)) continue;
    validateImplicitPrimaryKey(meta, entityName, pkColumn, dbSchema);
    present.add(pkColumn);
    orderColumns.push({
      column: pkColumn,
      direction: 'ASC',
      type: dbSchema[pkColumn],
    });
  }

  for (const column of orderColumns) {
    if (!SUPPORTED_ORDER_TYPES.has(column.type)) {
      throw new YdbQueryError(
        'KEYSET_UNSUPPORTED_ORDER_TYPE',
        `Column "${column.column}" has unsupported keyset order type ${column.type} on entity ${entityName}`,
      );
    }
  }

  let viewName: string | undefined;
  if (options.view !== undefined) {
    viewName = validateKeysetView(
      meta,
      entityName,
      options.view,
      userOrderColumns,
    );
  }

  let hasCursor = false;
  let cursorPredicate = '';
  let cursorBindings: KeysetCursorBinding[] = [];
  if (options.after !== undefined) {
    hasCursor = true;
    const prepared = prepareCursor(entityName, orderColumns, options.after);
    cursorPredicate = prepared.predicate;
    cursorBindings = prepared.bindings;
  }

  const { projectionSql, cursorAliases } = buildProjection(meta, orderColumns);
  return {
    entityName,
    tableName: meta.tableName,
    orderColumns,
    projectionSql,
    cursorAliases,
    hasCursor,
    cursorPredicate,
    cursorBindings,
    limit: resolvedLimit,
    ...(viewName !== undefined ? { viewName } : {}),
  };
}

export function buildKeysetSql(
  plan: KeysetPlan,
  userWhereClause: string,
): string {
  const projection = plan.projectionSql.join(', ');
  const table = quoteIdentifier(plan.tableName);
  const viewClause =
    plan.viewName !== undefined
      ? ` VIEW ${quoteIdentifier(plan.viewName)}`
      : '';
  let whereSql = '';
  if (plan.hasCursor) {
    if (userWhereClause) {
      const userWhere = userWhereClause.replace(/^WHERE\s+/, '');
      whereSql = ` WHERE (${userWhere}) AND ${plan.cursorPredicate}`;
    } else {
      whereSql = ` WHERE ${plan.cursorPredicate}`;
    }
  } else if (userWhereClause) {
    whereSql = ` ${userWhereClause}`;
  }
  const orderSql = plan.orderColumns
    .map((column) => {
      const q = quoteIdentifier(column.column);
      return `CASE WHEN ${q} IS NULL THEN 1 ELSE 0 END ASC, ${q} ${column.direction}`;
    })
    .join(', ');
  return (
    `SELECT ${projection} FROM ${table}${viewClause}${whereSql} ` +
    `ORDER BY ${orderSql} LIMIT ${plan.limit + 1}`
  );
}

export function extractKeysetNextAfter(
  plan: KeysetPlan,
  rawRow: Record<string, unknown>,
): readonly unknown[] {
  return plan.orderColumns.map((column, index) => {
    const alias = plan.cursorAliases[index];
    if (alias !== undefined) {
      const exact = rawRow[alias];
      if (exact !== undefined && exact !== null) return exact;
    }
    const value = rawRow[column.column];
    return value === undefined ? null : value;
  });
}
