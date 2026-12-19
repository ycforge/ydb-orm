import type { YdbPrimitive } from '../core/types.js';
import { YdbQueryError } from '../core/query-error.js';
import { quoteIdentifier } from '../core/sql-utils.js';
import type { YdbEntityMetadata } from '../metadata/entity-metadata.js';
import type { ExpressionType, YdbExpression } from '../query/expression.js';
import { isYdbExpression } from '../query/expression.js';
import {
  createExpressionBinder,
  quoteAlias,
  renderExpression,
  type ExpressionParamSink,
} from '../query/expression-sql.js';
import { getPhysicalDbSchema } from './physical-columns.js';
import { classifyProtectedSource } from './protected-sources.js';

export type RawProjectionFieldType = ExpressionType | 'Uint64';

export interface RawProjectionField {
  alias: string;
  type: RawProjectionFieldType;
}

export interface RawProjectionPlan {
  sql: string;
  fields: RawProjectionField[];
  values: Record<string, unknown>;
  keys: string[];
  dbSchema: Record<string, YdbPrimitive>;
  paramFields: Record<string, string>;
}

export type RawSelectInput = string[] | Record<string, string | YdbExpression>;

/**
 * Validates a raw read projection before WHERE planning/SQL and renders only
 * the caller-selected columns/aliases. Protected sources are rejected.
 */
export function buildRawProjection(
  meta: YdbEntityMetadata,
  entityName: string,
  select: RawSelectInput,
): RawProjectionPlan {
  const dbSchema = getPhysicalDbSchema(meta);
  const checkColumn = (column: string, _type: YdbPrimitive): void => {
    const source = classifyProtectedSource(meta, column);
    if (source.reason === 'unknown') {
      throw new YdbQueryError(
        'EXPRESSION_UNKNOWN_COLUMN',
        `Unknown field in select: "${column}" on entity ${entityName}`,
      );
    }
    if (source.protected) {
      throw new YdbQueryError(
        'RAW_PROJECTION_UNSUPPORTED_FIELD',
        `Column "${column}" (${source.reason}) is not selectable in a raw projection on entity ${entityName}`,
      );
    }
  };
  const sink: ExpressionParamSink = {
    values: {},
    keys: [],
    dbSchema: {},
    fields: {},
    nextParam: (() => {
      let counter = 0;
      return () => `r${counter++}`;
    })(),
  };
  const binder = createExpressionBinder(sink);
  const parts: string[] = [];
  const fields: RawProjectionField[] = [];

  if (Array.isArray(select)) {
    for (const column of select) {
      checkColumn(column, dbSchema[column]);
      parts.push(quoteIdentifier(column));
      fields.push({ alias: column, type: dbSchema[column] });
    }
  } else {
    for (const [alias, value] of Object.entries(select)) {
      const quotedAlias = quoteAlias(alias);
      if (typeof value === 'string') {
        checkColumn(value, dbSchema[value]);
        parts.push(`${quoteIdentifier(value)} AS ${quotedAlias}`);
        fields.push({ alias, type: dbSchema[value] });
      } else if (isYdbExpression(value)) {
        const rendered = renderExpression(value, {
          target: 'select',
          entityName,
          schema: dbSchema,
          checkColumn,
          bind: binder,
        });
        parts.push(`${rendered.sql} AS ${quotedAlias}`);
        fields.push({ alias, type: rendered.type });
      } else {
        throw new YdbQueryError(
          'EXPRESSION_TYPE_MISMATCH',
          `Invalid raw projection entry for alias "${alias}" on entity ${entityName}: expected a column name or expression`,
        );
      }
    }
  }
  if (!fields.length) {
    throw new YdbQueryError(
      'EXPRESSION_CONTEXT',
      `Raw projection on entity ${entityName} requires at least one column or alias`,
    );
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
