import type { YdbPrimitive } from '../core/types.js';
import { YdbQueryError } from '../core/query-error.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import {
  createExpression,
  expressionOperandNode,
  getExpressionNode,
  isYdbExpression,
  type ExpressionNode,
  type YdbExpression,
} from './expression.js';
import {
  createExpressionBinder,
  quoteAlias,
  renderExpression,
  validateAlias,
  type ExpressionParamSink,
} from './expression-sql.js';
import { getPhysicalDbSchema } from '../persistence/physical-columns.js';
import { classifyProtectedSource } from '../persistence/protected-sources.js';
import type {
  RawProjectionField,
  RawProjectionPlan,
} from '../persistence/raw-projection.js';

export type AggregateFn = 'count' | 'sum' | 'min' | 'max' | 'avg';

const AGGREGATE_FNS: readonly string[] = ['count', 'sum', 'min', 'max', 'avg'];

const NUMERIC_TYPES = new Set([
  'Int32',
  'Int64',
  'Uint32',
  'Uint64',
  'Float',
  'Double',
]);
const SIGNED_INTEGER_TYPES = new Set(['Int32', 'Int64']);
const UNSIGNED_INTEGER_TYPES = new Set(['Uint32', 'Uint64']);
const FLOATING_TYPES = new Set(['Float', 'Double']);

function aggregateExpression(
  fn: AggregateFn,
  operand?: string | YdbExpression,
): YdbExpression {
  if (operand === undefined) {
    if (fn === 'count') {
      return createExpression({ kind: 'aggregate', fn });
    }
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `${fn}() requires a column name or expression`,
    );
  }
  return createExpression({
    kind: 'aggregate',
    fn,
    operand: expressionOperandNode(operand, `${fn}()`),
  });
}

/** COUNT(*) or COUNT(column/expression), typed as Uint64. */
export function count(column?: string | YdbExpression): YdbExpression {
  if (arguments.length === 0) {
    return createExpression({ kind: 'aggregate', fn: 'count' });
  }
  if (column === undefined) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      'count() expects a column name or expression when an argument is provided',
    );
  }
  return aggregateExpression('count', column);
}

/** SUM over a numeric column/expression, cast to signed/unsigned/floating type. */
export function sum(column: string | YdbExpression): YdbExpression {
  return aggregateExpression('sum', column);
}

/** MIN over a column/expression, typed as its input type. */
export function min(column: string | YdbExpression): YdbExpression {
  return aggregateExpression('min', column);
}

/** MAX over a column/expression, typed as its input type. */
export function max(column: string | YdbExpression): YdbExpression {
  return aggregateExpression('max', column);
}

/** AVG over a numeric column/expression, typed as Double. */
export function avg(column: string | YdbExpression): YdbExpression {
  return aggregateExpression('avg', column);
}

function containsAggregate(node: ExpressionNode): boolean {
  switch (node.kind) {
    case 'aggregate':
      return true;
    case 'add':
      return containsAggregate(node.left) || containsAggregate(node.right);
    case 'cast':
      return containsAggregate(node.operand);
    case 'coalesce':
      return node.operands.some(containsAggregate);
    case 'compare':
      return containsAggregate(node.left) || containsAggregate(node.right);
    case 'inc':
    case 'now':
    case 'interval':
    case 'setNull':
    case 'column':
    case 'columnOrLiteral':
    case 'literal':
      return false;
  }
}

function makeColumnChecker(
  meta: YdbEntityMetadata,
  entityName: string,
): (column: string, _type: YdbPrimitive) => void {
  return (column) => {
    const source = classifyProtectedSource(meta, column);
    if (source.reason === 'unknown') {
      throw new YdbQueryError(
        'EXPRESSION_UNKNOWN_COLUMN',
        `Unknown column "${column}" in aggregate projection on entity ${entityName}`,
      );
    }
    if (source.protected) {
      throw new YdbQueryError(
        'RAW_PROJECTION_UNSUPPORTED_FIELD',
        `Column "${column}" (${source.reason}) is not selectable in an aggregate projection on entity ${entityName}`,
      );
    }
  };
}

/** Validates groupBy columns against the raw projection boundary. */
export function validateAggregateGroupColumns(
  meta: YdbEntityMetadata,
  entityName: string,
  columns: readonly unknown[],
): string[] {
  const checkColumn = makeColumnChecker(meta, entityName);
  const dbSchema = getPhysicalDbSchema(meta);
  const out: string[] = [];
  for (const column of columns) {
    if (typeof column !== 'string') {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `groupBy() expects column names on entity ${entityName}`,
      );
    }
    if (!Object.hasOwn(dbSchema, column)) {
      throw new YdbQueryError(
        'EXPRESSION_UNKNOWN_COLUMN',
        `Unknown column "${column}" in groupBy on entity ${entityName}`,
      );
    }
    checkColumn(column, dbSchema[column]);
    out.push(column);
  }
  return out;
}

function aggregateResultType(
  fn: string,
  inputType: string | undefined,
  alias: string,
  entityName: string,
): string {
  if (fn === 'count') return 'Uint64';
  if (fn === 'avg') {
    if (!inputType || !NUMERIC_TYPES.has(inputType)) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `avg() requires a numeric operand, got ${inputType ?? 'unknown'} for alias "${alias}" on entity ${entityName}`,
      );
    }
    return 'Double';
  }
  if (fn === 'sum') {
    if (!inputType || !NUMERIC_TYPES.has(inputType)) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `sum() requires a numeric operand, got ${inputType ?? 'unknown'} for alias "${alias}" on entity ${entityName}`,
      );
    }
    if (SIGNED_INTEGER_TYPES.has(inputType)) return 'Int64';
    if (UNSIGNED_INTEGER_TYPES.has(inputType)) return 'Uint64';
    if (FLOATING_TYPES.has(inputType)) return 'Double';
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `sum() unsupported operand type ${inputType} for alias "${alias}" on entity ${entityName}`,
    );
  }
  if (fn === 'min' || fn === 'max') {
    if (!inputType) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `${fn}() requires an operand for alias "${alias}" on entity ${entityName}`,
      );
    }
    return inputType;
  }
  throw new YdbQueryError(
    'EXPRESSION_INVALID_OPERATOR',
    `Unknown aggregate function "${fn}" for alias "${alias}" on entity ${entityName}`,
  );
}

/**
 * Builds the raw projection of a grouped/aggregate query. Group keys lead the
 * projection; aggregate cells are cast to their declared result types.
 */
export function buildAggregateProjection(
  meta: YdbEntityMetadata,
  entityName: string,
  groupBy: readonly unknown[],
  aggregates: Readonly<Record<string, unknown>>,
): RawProjectionPlan {
  const dbSchema = getPhysicalDbSchema(meta);
  const checkColumn = makeColumnChecker(meta, entityName);
  const sink: ExpressionParamSink = {
    values: {},
    keys: [],
    dbSchema: {},
    fields: {},
    nextParam: (() => {
      let counter = 0;
      return () => `a${counter++}`;
    })(),
  };
  const binder = createExpressionBinder(sink);
  const parts: string[] = [];
  const fields: RawProjectionField[] = [];
  const seenAliases = new Set<string>();

  const groupColumns = validateAggregateGroupColumns(meta, entityName, groupBy);
  for (const column of groupColumns) {
    if (seenAliases.has(column)) {
      throw new YdbQueryError(
        'EXPRESSION_INVALID_IDENTIFIER',
        `Duplicate projection alias "${column}" in aggregate query on entity ${entityName}`,
      );
    }
    seenAliases.add(column);
    parts.push(quoteIdentifier(column));
    fields.push({ alias: column, type: dbSchema[column] });
  }

  const entries = Object.entries(aggregates);
  if (!entries.length && !groupColumns.length) {
    throw new YdbQueryError(
      'RAW_PROJECTION_REQUIRED',
      `Aggregate query on entity ${entityName} requires at least one group key or aggregate expression`,
    );
  }

  for (const [alias, value] of entries) {
    validateAlias(alias);
    if (seenAliases.has(alias)) {
      throw new YdbQueryError(
        'EXPRESSION_INVALID_IDENTIFIER',
        `Duplicate projection alias "${alias}" in aggregate query on entity ${entityName}`,
      );
    }
    seenAliases.add(alias);
    if (!isYdbExpression(value)) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Invalid aggregate entry for alias "${alias}" on entity ${entityName}: expected an aggregate expression`,
      );
    }
    const node = getExpressionNode(value);
    if (node.kind !== 'aggregate') {
      throw new YdbQueryError(
        'EXPRESSION_INVALID_OPERATOR',
        `Unsupported aggregate expression for alias "${alias}" on entity ${entityName}`,
      );
    }
    if (!AGGREGATE_FNS.includes(node.fn)) {
      throw new YdbQueryError(
        'EXPRESSION_INVALID_OPERATOR',
        `Unknown aggregate function "${String(node.fn)}" for alias "${alias}" on entity ${entityName}`,
      );
    }
    if (node.fn !== 'count' && !node.operand) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `${node.fn}() requires an operand for alias "${alias}" on entity ${entityName}`,
      );
    }
    if (node.operand && containsAggregate(node.operand)) {
      throw new YdbQueryError(
        'EXPRESSION_INVALID_OPERATOR',
        `Nested aggregate functions are not allowed for alias "${alias}" on entity ${entityName}`,
      );
    }

    let operandSql: string | undefined;
    let operandType: string | undefined;
    if (node.operand) {
      const operandRendered = renderExpression(createExpression(node.operand), {
        target: 'select',
        entityName,
        schema: dbSchema,
        checkColumn,
        bind: binder,
      });
      operandSql = operandRendered.sql;
      operandType = operandRendered.type;
    }

    const resultType = aggregateResultType(
      node.fn,
      operandType,
      alias,
      entityName,
    );
    const fnSql =
      node.fn === 'count' && operandSql === undefined
        ? 'COUNT(*)'
        : `${node.fn.toUpperCase()}(${operandSql})`;
    const castSql = `CAST(${fnSql} AS ${resultType})`;
    parts.push(`${castSql} AS ${quoteAlias(alias)}`);
    fields.push({
      alias,
      type: resultType as RawProjectionField['type'],
    });
  }

  return {
    sql: parts.join(', '),
    fields,
    values: sink.values,
    keys: sink.keys,
    dbSchema: sink.dbSchema,
    paramFields: sink.fields,
  };
}
