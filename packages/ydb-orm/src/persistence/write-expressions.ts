import type { YdbPrimitive } from '../core/types.js';
import type { YdbExpression } from '../query/expression.js';
import { isYdbExpression } from '../query/expression.js';
import {
  createExpressionBinder,
  renderExpression,
  type ExpressionParamSink,
  type ExpressionRenderContext,
  type RenderedExpression,
} from '../query/expression-sql.js';

/**
 * Expression-aware write input (#320): a homomorphic mapped type preserving
 * required/optional and readonly modifiers, widening data properties to
 * `T[K] | YdbExpression` while leaving methods unchanged.
 */
export type YdbWriteInput<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any
    ? T[K]
    : T[K] | YdbExpression;
};

/** Direct own properties of a write input that hold expressions. */
export function collectWriteExpressionFields(
  source: Record<string, unknown>,
): Set<string> {
  const fields = new Set<string>();
  for (const key of Object.keys(source)) {
    if (isYdbExpression(source[key])) fields.add(key);
  }
  return fields;
}

export function createWriteParamSink(
  nextParam: () => string,
): ExpressionParamSink {
  return {
    values: {},
    keys: [],
    dbSchema: {},
    fields: {},
    nextParam,
  };
}

export function renderWriteAssignment(input: {
  expression: YdbExpression;
  target: 'set' | 'values';
  column: string;
  entityName: string;
  schema: Readonly<Record<string, YdbPrimitive>>;
  encryptedFields?: ReadonlySet<string>;
  checkColumn?: ExpressionRenderContext['checkColumn'];
  bind: ExpressionRenderContext['bind'];
  columnReference?: ExpressionRenderContext['columnReference'];
  normalizeLiteral?: ExpressionRenderContext['normalizeLiteral'];
}): RenderedExpression {
  return renderExpression(input.expression, {
    target: input.target,
    entityName: input.entityName,
    schema: input.schema,
    targetColumn: input.column,
    bind: input.bind,
    ...(input.encryptedFields
      ? { encryptedFields: input.encryptedFields }
      : {}),
    ...(input.checkColumn ? { checkColumn: input.checkColumn } : {}),
    ...(input.columnReference
      ? { columnReference: input.columnReference }
      : {}),
    ...(input.normalizeLiteral
      ? { normalizeLiteral: input.normalizeLiteral }
      : {}),
  });
}

export { createExpressionBinder };
