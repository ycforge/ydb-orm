import type { YdbPrimitive } from '../core/types.js';
import { YdbQueryError } from '../core/query-error.js';

/** Global brand of every opaque write/query expression. */
export const YDB_EXPRESSION_BRAND: unique symbol = Symbol.for(
  'ydb-orm.expression',
) as unknown as typeof YDB_EXPRESSION_BRAND;

/** Opaque expression value; construct only through the expression helpers. */
export interface YdbExpression {
  readonly [YDB_EXPRESSION_BRAND]: true;
}

/** Fixed comparison operators accepted by cmp() and expression renderer. */
export type CompareOp = '=' | '!=' | '<' | '<=' | '>' | '>=';

/** Internal expression type (YDB primitives plus the Interval operand type). */
export type ExpressionType = YdbPrimitive | 'Interval';

/** Arithmetic/expression node discriminated union. */
export type ExpressionNode =
  | { readonly kind: 'column'; readonly column: string }
  | { readonly kind: 'columnOrLiteral'; readonly value: string }
  | { readonly kind: 'literal'; readonly value: unknown }
  | { readonly kind: 'now' }
  | {
      readonly kind: 'interval';
      readonly iso: string;
      readonly microseconds: number;
    }
  | {
      readonly kind: 'add';
      readonly left: ExpressionNode;
      readonly right: ExpressionNode;
    }
  | { readonly kind: 'inc'; readonly amount: number }
  | { readonly kind: 'setNull' }
  | {
      readonly kind: 'cast';
      readonly operand: ExpressionNode;
      readonly type: YdbPrimitive;
    }
  | {
      readonly kind: 'coalesce';
      readonly operands: readonly ExpressionNode[];
    }
  | {
      readonly kind: 'compare';
      readonly left: ExpressionNode;
      readonly op: CompareOp;
      readonly right: ExpressionNode;
    }
  | {
      readonly kind: 'aggregate';
      readonly fn: 'count' | 'sum' | 'min' | 'max' | 'avg';
      readonly operand?: ExpressionNode;
    };

const nodes = new WeakMap<object, ExpressionNode>();

const MAX_INTERVAL_MICROSECONDS = 4_291_747_199_999_999;
const INTERVAL_PATTERN =
  /^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d{1,6})?S)?)?$/;

const YDB_PRIMITIVE_TYPES: readonly YdbPrimitive[] = [
  'Uuid',
  'Utf8',
  'Bytes',
  'Int32',
  'Int64',
  'Bool',
  'Double',
  'Float',
  'Date',
  'Datetime',
  'Timestamp',
  'Json',
  'JsonDocument',
];

function deepFreezeNode(node: ExpressionNode): ExpressionNode {
  if (node.kind === 'add') {
    deepFreezeNode(node.left);
    deepFreezeNode(node.right);
  } else if (node.kind === 'cast') {
    deepFreezeNode(node.operand);
  } else if (node.kind === 'coalesce') {
    for (const operand of node.operands) deepFreezeNode(operand);
  } else if (node.kind === 'compare') {
    deepFreezeNode(node.left);
    deepFreezeNode(node.right);
  } else if (node.kind === 'aggregate' && node.operand) {
    deepFreezeNode(node.operand);
  }
  return Object.freeze(node);
}

class YdbExpressionValue implements YdbExpression {
  readonly [YDB_EXPRESSION_BRAND] = true as const;

  constructor(node: ExpressionNode) {
    const frozen = deepFreezeNode(node);
    nodes.set(this, frozen);
    Object.freeze(this);
  }
}

/** @internal Creates an opaque expression from a validated node tree. */
export function createExpression(node: ExpressionNode): YdbExpression {
  return new YdbExpressionValue(node);
}

/** Returns whether the value is an opaque ORM expression. */
export function isYdbExpression(value: unknown): value is YdbExpression {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as YdbExpression)[YDB_EXPRESSION_BRAND] === true &&
    nodes.has(value)
  );
}

/** @internal Returns the immutable node tree of an expression. */
export function getExpressionNode(expression: YdbExpression): ExpressionNode {
  const node = nodes.get(expression);
  if (!node) {
    throw new Error('Invalid YdbExpression: not created by the ORM');
  }
  return node;
}

/** @internal Wraps a value as an expression node; strings are column names. */
export function expressionOperandNode(
  value: string | YdbExpression,
  context: string,
): ExpressionNode {
  if (typeof value === 'string') return { kind: 'column', column: value };
  if (isYdbExpression(value)) return getExpressionNode(value);
  throw new YdbQueryError(
    'EXPRESSION_TYPE_MISMATCH',
    `${context} expects a column name or expression`,
  );
}

/**
 * Parses an ISO-8601 duration to YDB microseconds. The input must be a
 * primitive string (no coercion) with a full-string match.
 * @internal
 */
export function parseIntervalMicroseconds(iso: unknown): number {
  if (typeof iso !== 'string') {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_INTERVAL',
      'interval() requires an ISO-8601 duration string',
    );
  }
  const match = INTERVAL_PATTERN.exec(iso);
  if (!match || match[0].length !== iso.length) {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_INTERVAL',
      'interval() requires a valid ISO-8601 duration (P[nD][T[nH][nM][n[.f]S]])',
    );
  }
  const [, days, time] = match;
  const hourMatch = time ? /(\d+)H/.exec(time) : null;
  const minuteMatch = time ? /(\d+)M/.exec(time) : null;
  const secondMatch = time ? /(\d+(?:\.\d{1,6})?)S/.exec(time) : null;
  let micros = 0n;
  if (days) micros += BigInt(days.slice(0, -1)) * 86_400_000_000n;
  if (hourMatch) micros += BigInt(hourMatch[1]) * 3_600_000_000n;
  if (minuteMatch) micros += BigInt(minuteMatch[1]) * 60_000_000n;
  if (secondMatch) {
    const [intPart, fracPart] = secondMatch[1].split('.');
    micros += BigInt(intPart) * 1_000_000n;
    if (fracPart) {
      micros += BigInt(fracPart.padEnd(6, '0'));
    }
  }
  if (micros > BigInt(MAX_INTERVAL_MICROSECONDS)) {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_INTERVAL',
      'interval() duration is outside the YDB Interval range',
    );
  }
  return Number(micros);
}

/** Rechecks the interval node payload when rendering a runtime node. */
export function recheckIntervalNode(node: {
  readonly iso: string;
  readonly microseconds: number;
}): number {
  const parsed = parseIntervalMicroseconds(node.iso);
  if (parsed !== node.microseconds) {
    throw new YdbQueryError(
      'EXPRESSION_INVALID_INTERVAL',
      'interval() node payload is inconsistent',
    );
  }
  return parsed;
}

/** Current server UTC timestamp expression (Timestamp). */
export function now(): YdbExpression {
  return createExpression({ kind: 'now' });
}

/**
 * ISO-8601 duration expression bound as a typed YDB Interval parameter.
 * Only primitive strings are accepted; values are never coerced or inlined.
 */
export function interval(iso: string): YdbExpression {
  const microseconds = parseIntervalMicroseconds(iso);
  return createExpression({ kind: 'interval', iso, microseconds });
}

/** Adds Timestamp + Interval or Interval + Interval. */
export function add(
  left: string | YdbExpression,
  right: string | YdbExpression,
): YdbExpression {
  return createExpression({
    kind: 'add',
    left: expressionOperandNode(left, 'add()'),
    right: expressionOperandNode(right, 'add()'),
  });
}

/** SET-only increment of a numeric column by a safe integer. */
export function inc(amount: number): YdbExpression {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      'inc() requires a safe integer operand',
    );
  }
  return createExpression({ kind: 'inc', amount });
}

/** NULL assignment expression allowed only in SET/VALUES targets. */
export function setNull(): YdbExpression {
  return createExpression({ kind: 'setNull' });
}

/** Casts a column or expression to a YDB primitive type. */
export function cast(
  columnOrExpression: string | YdbExpression,
  type: YdbPrimitive,
): YdbExpression {
  if (
    typeof type !== 'string' ||
    !(YDB_PRIMITIVE_TYPES as readonly string[]).includes(type)
  ) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      `cast() target type must be a supported YDB primitive type`,
    );
  }
  return createExpression({
    kind: 'cast',
    operand: expressionOperandNode(columnOrExpression, 'cast()'),
    type,
  });
}

function coalesceOperand(value: unknown, index: number): ExpressionNode {
  if (typeof value === 'string') {
    return index === 0
      ? { kind: 'column', column: value }
      : { kind: 'columnOrLiteral', value };
  }
  if (isYdbExpression(value)) return getExpressionNode(value);
  return { kind: 'literal', value };
}

/** COALESCE over columns, expressions and literals (bound with inferred type). */
export function coalesce(...operands: unknown[]): YdbExpression {
  if (!operands.length) {
    throw new YdbQueryError(
      'EXPRESSION_TYPE_MISMATCH',
      'coalesce() requires at least one operand',
    );
  }
  return createExpression({
    kind: 'coalesce',
    operands: operands.map((operand, index) => coalesceOperand(operand, index)),
  });
}

/** @internal Normalizes public/alias comparison operator names. */
export function normalizeCompareOp(op: unknown): CompareOp {
  if (typeof op === 'string') {
    const normalized = op.trim().toLowerCase();
    switch (normalized) {
      case '=':
      case 'eq':
      case '$eq':
        return '=';
      case '!=':
      case '<>':
      case 'ne':
      case '$ne':
        return '!=';
      case '<':
      case 'lt':
      case '$lt':
        return '<';
      case '<=':
      case 'lte':
      case '$lte':
        return '<=';
      case '>':
      case 'gt':
      case '$gt':
        return '>';
      case '>=':
      case 'gte':
      case '$gte':
        return '>=';
      default:
        break;
    }
  }
  throw new YdbQueryError(
    'EXPRESSION_INVALID_OPERATOR',
    'Unsupported comparison operator; allowed: =, !=, <, <=, >, >=',
  );
}

function comparisonOperand(
  value: unknown,
  allowLiteral: boolean,
): ExpressionNode {
  if (isYdbExpression(value)) return getExpressionNode(value);
  if (typeof value === 'string') {
    return allowLiteral
      ? { kind: 'columnOrLiteral', value }
      : { kind: 'column', column: value };
  }
  if (allowLiteral) return { kind: 'literal', value };
  throw new YdbQueryError(
    'EXPRESSION_TYPE_MISMATCH',
    'Left comparison operand must be a column name or expression',
  );
}

/** Emits a `$expr` WHERE leaf comparing two columns/expressions. */
export function cmp(
  left: string | YdbExpression,
  op: CompareOp,
  right: unknown,
): Record<string, any> {
  const normalized = normalizeCompareOp(op);
  return {
    $expr: createExpression({
      kind: 'compare',
      left: comparisonOperand(left, false),
      op: normalized,
      right: comparisonOperand(right, true),
    }),
  };
}

/** Ordinary equality criteria accepting an expression RHS. */
export function eq(column: string, value: unknown): Record<string, any> {
  return { [column]: { $eq: value } };
}

/** Ordinary less-than-or-equal criteria accepting an expression RHS. */
export function lte(column: string, value: unknown): Record<string, any> {
  return { [column]: { $lte: value } };
}

/** Ordinary greater-than-or-equal criteria accepting an expression RHS. */
export function gte(column: string, value: unknown): Record<string, any> {
  return { [column]: { $gte: value } };
}
