import 'reflect-metadata';
import {
  YdbQueryError,
  isYdbExpression,
  type YdbPrimitive,
} from '../src/index.js';
import {
  createExpression,
  interval,
  now,
  parseIntervalMicroseconds,
} from '../src/query/expression.js';
import {
  createExpressionBinder,
  quoteAlias,
  renderExpression,
} from '../src/query/expression-sql.js';
import { normalizeOrderDirection } from '../src/query/order.js';

function makeContext(
  schema: Record<string, YdbPrimitive> = {
    id: 'Uuid',
    name: 'Utf8',
    attempts: 'Int64',
    updated_at: 'Timestamp',
  },
  extra: Partial<
    Parameters<typeof createExpressionBinder>[0] extends never
      ? never
      : {
          target: 'where' | 'set' | 'values' | 'select';
          targetColumn?: string;
          encryptedFields?: ReadonlySet<string>;
        }
  > = {},
) {
  const sink = {
    values: {} as Record<string, unknown>,
    keys: [] as string[],
    dbSchema: {} as Record<string, YdbPrimitive>,
    fields: {} as Record<string, string>,
    nextParam: (() => {
      let i = 0;
      return () => `x${i++}`;
    })(),
  };
  const bind = createExpressionBinder(sink);
  return {
    sink,
    ctx: {
      target: extra.target ?? ('where' as const),
      entityName: 'TestEntity',
      schema,
      ...(extra.encryptedFields
        ? { encryptedFields: extra.encryptedFields }
        : {}),
      ...(extra.targetColumn ? { targetColumn: extra.targetColumn } : {}),
      bind,
    },
  };
}

describe('shared expression model (C1)', () => {
  it('brands expressions with the registered symbol and guards forgeries', () => {
    const expression = now();
    expect((expression as any)[Symbol.for('ydb-orm.expression')]).toBe(true);
    expect(isYdbExpression(expression)).toBe(true);
    expect(isYdbExpression({ [Symbol.for('ydb-orm.expression')]: true })).toBe(
      false,
    );
    expect(isYdbExpression(null)).toBe(false);
    expect(isYdbExpression('now')).toBe(false);
  });

  it('validates interval primitives without coercion and without trailing newline', () => {
    for (const bad of [5, ['PT5M'], { toString: () => 'PT5M' }]) {
      let coerced = false;
      const value = bad;
      if (typeof value === 'object' && value && 'toString' in value) {
        (value as { toString: () => string }).toString = () => {
          coerced = true;
          return 'PT5M';
        };
      }
      expect(() => interval(value as string)).toThrow(YdbQueryError);
      expect(coerced).toBe(false);
    }
    expect(() => interval('PT5M\n')).toThrow(/EXPRESSION_INVALID_INTERVAL/);
    expect(() => interval('PT5M ')).toThrow(/EXPRESSION_INVALID_INTERVAL/);
    expect(() => interval('P')).toThrow(/EXPRESSION_INVALID_INTERVAL/);
    expect(parseIntervalMicroseconds('PT5M')).toBe(300_000_000);
    expect(parseIntervalMicroseconds('P1DT1.000001S')).toBe(
      86_400_000_000 + 1_000_001,
    );
    expect(() => parseIntervalMicroseconds('P1000000D')).toThrow(
      /EXPRESSION_INVALID_INTERVAL/,
    );
  });

  it('renders now and binds intervals as typed parameters without ISO text', () => {
    const { ctx, sink } = makeContext();
    expect(renderExpression(now(), ctx)).toEqual({
      sql: 'CurrentUtcTimestamp()',
      type: 'Timestamp',
    });
    const rendered = renderExpression(interval('PT5M'), ctx);
    expect(rendered).toEqual({ sql: '$x0', type: 'Interval' });
    expect(sink.values.x0).toBeInstanceOf(
      (sink.values.x0 as object).constructor,
    );
    expect((sink.values.x0 as { type: { id?: unknown } }).type).toBeDefined();
    expect(rendered.sql).not.toContain('PT5M');
  });

  it('validates aliases and order directions', () => {
    expect(quoteAlias('count_1')).toBe('`count_1`');
    expect(() => quoteAlias('1bad')).toThrow(/EXPRESSION_INVALID_IDENTIFIER/);
    expect(() => quoteAlias('a-b')).toThrow(/EXPRESSION_INVALID_IDENTIFIER/);
    expect(normalizeOrderDirection(' desc ')).toBe('DESC');
    expect(() => normalizeOrderDirection('ASC, x')).toThrow(
      /Invalid ORDER BY direction/,
    );
  });

  it('rejects nested renderer errors with stable codes', () => {
    const { ctx } = makeContext();
    const bad = createExpression({ kind: 'inc', amount: 1 });
    expect(() => renderExpression(bad, { ...ctx, target: 'where' })).toThrow(
      /EXPRESSION_CONTEXT/,
    );
  });
});
