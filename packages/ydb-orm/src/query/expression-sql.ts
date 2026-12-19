import { Interval } from '@ydbjs/value/primitive';
import type { YdbPrimitive } from '../core/types.js';
import { YdbQueryError } from '../core/query-error.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import { isReservedEncryptionColumn } from '../encryption/envelope/columns.js';
import {
  getExpressionNode,
  isYdbExpression,
  recheckIntervalNode,
  normalizeCompareOp,
  type CompareOp,
  type ExpressionNode,
  type ExpressionType,
  type YdbExpression,
} from './expression.js';

export type ExpressionTarget =
  'where' | 'set' | 'values' | 'select' | 'groupBy' | 'aggregate';

export interface ExpressionRenderContext {
  target: ExpressionTarget;
  entityName: string;
  /** Physical column types of the target entity. */
  schema: Readonly<Record<string, YdbPrimitive>>;
  encryptedFields?: ReadonlySet<string>;
  /** Target column for SET/VALUES assignment expressions. */
  targetColumn?: string;
  /**
   * Optional column policy. When provided it replaces the default
   * encrypted/managed column rejection (used by raw projections).
   */
  checkColumn?: (column: string, type: YdbPrimitive) => void;
  bind: (value: unknown, type: ExpressionType, sourceColumn?: string) => string;
  /**
   * Optional replacement for quoted column references. Used when column
   * values must be supplied as parameters (for example a rekey INSERT ...
   * VALUES where table columns cannot be referenced in the VALUES list).
   */
  columnReference?: (column: string, type: ExpressionType) => string;
  normalizeLiteral?: (
    value: unknown,
    type: ExpressionType,
    column?: string,
  ) => unknown;
}

export interface RenderedExpression {
  sql: string;
  type: ExpressionType;
}

export interface ExpressionParamSink {
  values: Record<string, unknown>;
  keys: string[];
  dbSchema: Record<string, YdbPrimitive>;
  fields: Record<string, string>;
  nextParam: () => string;
}

const NUMERIC_TYPES: readonly YdbPrimitive[] = [
  'Int32',
  'Int64',
  'Double',
  'Float',
];

const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;

export function validateAlias(alias: unknown): string {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_IDENTIFIER',
      'Invalid select alias: expected an ASCII identifier matching ^[A-Za-z_][A-Za-z0-9_]{0,254}$',
    );
  }
  return alias;
}

export function quoteAlias(alias: unknown): string {
  return quoteIdentifier(validateAlias(alias));
}

/** Binds typed expression parameters into a shared parameter context. */
export function createExpressionBinder(
  sink: ExpressionParamSink,
  options?: { usedNames?: Set<string> },
): ExpressionRenderContext['bind'] {
  const used = options?.usedNames;
  return (value, type, sourceColumn) => {
    let name = sink.nextParam();
    if (used) {
      while (used.has(name)) name = sink.nextParam();
      used.add(name);
    }
    sink.values[name] =
      type === 'Interval' ? new Interval(value as number) : value;
    sink.keys.push(name);
    sink.dbSchema[name] = type === 'Interval' ? 'Int64' : type;
    if (sourceColumn !== undefined) sink.fields[name] = sourceColumn;
    return `$${name}`;
  };
}

function isNumericType(type: ExpressionType): boolean {
  return (NUMERIC_TYPES as readonly string[]).includes(type);
}

function literalCompatible(type: ExpressionType, value: unknown): boolean {
  if (value === null) return true;
  if (type === 'Interval') return false;
  switch (type) {
    case 'Int32':
      return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= -2147483648 &&
        value <= 2147483647
      );
    case 'Int64':
      return (
        (typeof value === 'number' && Number.isSafeInteger(value)) ||
        typeof value === 'bigint' ||
        (typeof value === 'string' && /^-?\d+$/.test(value))
      );
    case 'Double':
    case 'Float':
      return typeof value === 'number' && Number.isFinite(value);
    case 'Utf8':
    case 'Uuid':
      return typeof value === 'string';
    case 'Bool':
      return typeof value === 'boolean';
    case 'Bytes':
      return value instanceof Uint8Array;
    case 'Date':
    case 'Datetime':
    case 'Timestamp':
      return (
        value instanceof Date ||
        typeof value === 'number' ||
        typeof value === 'string'
      );
    case 'Json':
    case 'JsonDocument':
      return true;
    default:
      return false;
  }
}

function assertComparisonTypes(
  left: ExpressionType,
  right: ExpressionType,
  detail: string,
): void {
  if (left !== right) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `Comparison type mismatch ${detail}: ${left} vs ${right}`,
    );
  }
}

function resolveColumn(
  column: string,
  ctx: ExpressionRenderContext,
): RenderedExpression {
  if (typeof column !== 'string' || !Object.hasOwn(ctx.schema, column)) {
    throw new YdbQueryError(
      'EXPRESSION_UNKNOWN_COLUMN',
      `Unknown column "${String(column)}" on entity ${ctx.entityName}`,
    );
  }
  const type = ctx.schema[column];
  if (ctx.checkColumn) {
    ctx.checkColumn(column, type);
  } else {
    if (isReservedEncryptionColumn(column)) {
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Managed column "${column}" cannot be referenced by an expression on entity ${ctx.entityName}`,
      );
    }
    if (ctx.encryptedFields?.has(column)) {
      throw new YdbQueryError(
        'EXPRESSION_ENCRYPTED_FIELD',
        `Encrypted field "${column}" cannot be referenced by an expression on entity ${ctx.entityName}`,
      );
    }
  }
  if (ctx.columnReference) {
    return { sql: ctx.columnReference(column, type), type };
  }
  return { sql: quoteIdentifier(column), type };
}

function bindTypedLiteral(
  value: unknown,
  type: ExpressionType,
  column: string | undefined,
  ctx: ExpressionRenderContext,
): string {
  if (!literalCompatible(type, value)) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `Literal is not compatible with ${column ? `column "${column}" type` : 'inferred type'} ${type} on entity ${ctx.entityName}`,
    );
  }
  const normalized =
    value === null
      ? null
      : (ctx.normalizeLiteral?.(value, type, column) ?? value);
  if (value !== null && !literalCompatible(type, normalized)) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `Literal is not compatible with ${column ? `column "${column}" type` : 'inferred type'} ${type} on entity ${ctx.entityName}`,
    );
  }
  return ctx.bind(normalized, type, column);
}

function renderNode(
  node: ExpressionNode,
  ctx: ExpressionRenderContext,
  nested: boolean,
): RenderedExpression {
  switch (node.kind) {
    case 'column':
      return resolveColumn(node.column, ctx);
    case 'columnOrLiteral':
      if (Object.hasOwn(ctx.schema, node.value)) {
        return resolveColumn(node.value, ctx);
      }
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Cannot infer a type for string literal "${node.value}" on entity ${ctx.entityName}`,
      );
    case 'literal':
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Cannot infer a type for literal on entity ${ctx.entityName}`,
      );
    case 'now':
      return { sql: 'CurrentUtcTimestamp()', type: 'Timestamp' };
    case 'interval': {
      const micros = recheckIntervalNode(node);
      return { sql: ctx.bind(micros, 'Interval'), type: 'Interval' };
    }
    case 'add': {
      const left = renderNode(node.left, ctx, true);
      const right = renderNode(node.right, ctx, true);
      let type: ExpressionType;
      if (left.type === 'Timestamp' && right.type === 'Interval') {
        type = 'Timestamp';
      } else if (left.type === 'Interval' && right.type === 'Interval') {
        type = 'Interval';
      } else {
        throw new YdbQueryError(
          'EXPRESSION_TYPE_MISMATCH',
          `add() supports Timestamp + Interval or Interval + Interval on entity ${ctx.entityName}, got ${left.type} + ${right.type}`,
        );
      }
      return { sql: `(${left.sql} + ${right.sql})`, type };
    }
    case 'inc': {
      if (ctx.target !== 'set') {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `inc() is only allowed in a SET target on entity ${ctx.entityName}`,
        );
      }
      if (nested) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `inc() must be the top-level SET value on entity ${ctx.entityName}`,
        );
      }
      if (
        typeof node.amount !== 'number' ||
        !Number.isSafeInteger(node.amount)
      ) {
        throw new YdbQueryError(
          'EXPRESSION_TYPE_MISMATCH',
          `inc() requires a safe integer operand on entity ${ctx.entityName}`,
        );
      }
      const column = ctx.targetColumn;
      if (!column || !Object.hasOwn(ctx.schema, column)) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `inc() requires a target column on entity ${ctx.entityName}`,
        );
      }
      const type = ctx.schema[column];
      if (!isNumericType(type)) {
        throw new YdbQueryError(
          'EXPRESSION_TYPE_MISMATCH',
          `inc() requires a numeric column, "${column}" is ${type} on entity ${ctx.entityName}`,
        );
      }
      if (ctx.checkColumn) ctx.checkColumn(column, type);
      const placeholder = bindTypedLiteral(node.amount, type, column, ctx);
      const current = ctx.columnReference
        ? ctx.columnReference(column, type)
        : quoteIdentifier(column);
      return {
        sql: `COALESCE(${current}, CAST(0 AS ${type})) + ${placeholder}`,
        type,
      };
    }
    case 'setNull': {
      if (ctx.target !== 'set' && ctx.target !== 'values') {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `setNull() is only allowed in SET or VALUES targets on entity ${ctx.entityName}`,
        );
      }
      const column = ctx.targetColumn;
      if (!column || !Object.hasOwn(ctx.schema, column)) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `setNull() requires a target column on entity ${ctx.entityName}`,
        );
      }
      return { sql: 'NULL', type: ctx.schema[column] };
    }
    case 'cast': {
      const operand = renderNode(node.operand, ctx, true);
      return { sql: `CAST(${operand.sql} AS ${node.type})`, type: node.type };
    }
    case 'coalesce': {
      const prepared: Array<
        | { kind: 'rendered'; rendered: RenderedExpression }
        | { kind: 'literal'; value: unknown; maybeColumn: boolean }
      > = [];
      const typed: Array<{ type: ExpressionType; column?: string }> = [];
      for (const operand of node.operands) {
        if (operand.kind === 'column') {
          const rendered = resolveColumn(operand.column, ctx);
          typed.push({ type: rendered.type, column: operand.column });
          prepared.push({ kind: 'rendered', rendered });
        } else if (operand.kind === 'columnOrLiteral') {
          if (Object.hasOwn(ctx.schema, operand.value)) {
            const rendered = resolveColumn(operand.value, ctx);
            typed.push({ type: rendered.type, column: operand.value });
            prepared.push({ kind: 'rendered', rendered });
          } else {
            prepared.push({
              kind: 'literal',
              value: operand.value,
              maybeColumn: false,
            });
          }
        } else if (operand.kind === 'literal') {
          prepared.push({
            kind: 'literal',
            value: operand.value,
            maybeColumn: false,
          });
        } else {
          const rendered = renderNode(operand, ctx, true);
          typed.push({ type: rendered.type });
          prepared.push({ kind: 'rendered', rendered });
        }
      }
      if (!typed.length) {
        throw new YdbQueryError(
          'EXPRESSION_TYPE_MISMATCH',
          `coalesce() cannot infer a column type on entity ${ctx.entityName}`,
        );
      }
      const inferred = typed[0].type;
      const inferredColumn = typed[0].column;
      for (const item of typed.slice(1)) {
        if (item.type !== inferred) {
          throw new YdbQueryError(
            'EXPRESSION_TYPE_MISMATCH',
            `coalesce() operands have incompatible types ${inferred} and ${item.type} on entity ${ctx.entityName}`,
          );
        }
      }
      const parts: string[] = [];
      for (const item of prepared) {
        if (item.kind === 'rendered') {
          parts.push(item.rendered.sql);
        } else {
          parts.push(
            bindTypedLiteral(item.value, inferred, inferredColumn, ctx),
          );
        }
      }
      return {
        sql: `COALESCE(${parts.join(', ')})`,
        type: inferred,
      };
    }
    case 'compare': {
      if (ctx.target !== 'where') {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `cmp() is only allowed in WHERE on entity ${ctx.entityName}`,
        );
      }
      const op: CompareOp = normalizeCompareOp(node.op);
      let left: RenderedExpression;
      if (node.left.kind === 'column') {
        left = resolveColumn(node.left.column, ctx);
      } else {
        left = renderNode(node.left, ctx, true);
      }
      let right: RenderedExpression;
      if (node.right.kind === 'column') {
        right = resolveColumn(node.right.column, ctx);
      } else if (node.right.kind === 'columnOrLiteral') {
        if (Object.hasOwn(ctx.schema, node.right.value)) {
          right = resolveColumn(node.right.value, ctx);
        } else {
          right = {
            sql: bindTypedLiteral(node.right.value, left.type, undefined, ctx),
            type: left.type,
          };
        }
      } else if (node.right.kind === 'literal') {
        right = {
          sql: bindTypedLiteral(node.right.value, left.type, undefined, ctx),
          type: left.type,
        };
      } else {
        right = renderNode(node.right, ctx, true);
      }
      assertComparisonTypes(
        left.type,
        right.type,
        `in cmp() on entity ${ctx.entityName}`,
      );
      return { sql: `(${left.sql} ${op} ${right.sql})`, type: 'Bool' };
    }
    case 'aggregate': {
      if (ctx.target !== 'aggregate' && ctx.target !== 'select') {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `Aggregate functions are not allowed in this target on entity ${ctx.entityName}`,
        );
      }
      const allowed = ['count', 'sum', 'min', 'max', 'avg'];
      if (!allowed.includes(node.fn)) {
        throw new YdbQueryError(
          'EXPRESSION_INVALID_OPERATOR',
          `Unsupported aggregate function on entity ${ctx.entityName}`,
        );
      }
      if (node.fn === 'count' && !node.operand) {
        return { sql: 'COUNT(*)', type: 'Int64' };
      }
      if (!node.operand) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `${node.fn}() requires an operand on entity ${ctx.entityName}`,
        );
      }
      const operand = renderNode(node.operand, ctx, true);
      const type: ExpressionType =
        node.fn === 'count'
          ? 'Int64'
          : node.fn === 'avg'
            ? 'Double'
            : operand.type;
      return {
        sql: `${node.fn.toUpperCase()}(${operand.sql})`,
        type,
      };
    }
    default:
      throw new YdbQueryError(
        'EXPRESSION_CONTEXT',
        `Unsupported expression node on entity ${ctx.entityName}`,
      );
  }
}

/** Renders an expression for a target context and validates its type/context. */
export function renderExpression(
  expression: YdbExpression,
  ctx: ExpressionRenderContext,
): RenderedExpression {
  if (!isYdbExpression(expression)) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `Expected an ORM expression on entity ${ctx.entityName}`,
    );
  }
  const node = getExpressionNode(expression);
  if (ctx.target === 'set' || ctx.target === 'values') {
    if (!ctx.targetColumn || !Object.hasOwn(ctx.schema, ctx.targetColumn)) {
      throw new YdbQueryError(
        'EXPRESSION_UNKNOWN_COLUMN',
        `Unknown target column for expression on entity ${ctx.entityName}`,
      );
    }
    const columnType = ctx.schema[ctx.targetColumn];
    if (ctx.checkColumn) ctx.checkColumn(ctx.targetColumn, columnType);
    else {
      if (isReservedEncryptionColumn(ctx.targetColumn)) {
        throw new YdbQueryError(
          'EXPRESSION_CONTEXT',
          `Managed column "${ctx.targetColumn}" cannot be assigned an expression on entity ${ctx.entityName}`,
        );
      }
      if (ctx.encryptedFields?.has(ctx.targetColumn)) {
        throw new YdbQueryError(
          'EXPRESSION_ENCRYPTED_FIELD',
          `Encrypted field "${ctx.targetColumn}" cannot be assigned an expression on entity ${ctx.entityName}`,
        );
      }
    }
    const rendered = renderNode(node, ctx, false);
    if (rendered.type !== columnType) {
      throw new YdbQueryError(
        'EXPRESSION_TYPE_MISMATCH',
        `Expression type ${rendered.type} is not assignable to column "${ctx.targetColumn}" (${columnType}) on entity ${ctx.entityName}`,
      );
    }
    return rendered;
  }
  return renderNode(node, ctx, false);
}

/** Renders an expression used as a comparison RHS against a field type. */
export function renderComparisonRhs(
  expression: YdbExpression,
  field: string,
  fieldType: YdbPrimitive,
  ctx: ExpressionRenderContext,
): RenderedExpression {
  const rendered = renderExpression(expression, { ...ctx, target: 'where' });
  assertComparisonTypes(
    fieldType,
    rendered.type,
    `comparing field "${field}" on entity ${ctx.entityName}`,
  );
  return rendered;
}
