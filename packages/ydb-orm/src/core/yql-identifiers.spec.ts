import { describe, expect, it } from '@jest/globals';
import { formatYqlIdentifier, quoteYqlIdentifier } from './yql-identifiers.js';

describe('formatYqlIdentifier', () => {
  it('leaves safe identifiers unquoted and preserves case', () => {
    for (const name of [
      'id_users',
      'email',
      'created_at',
      'uuid',
      'tenantId',
      '_private',
      'a1',
    ]) {
      expect(formatYqlIdentifier(name)).toBe(name);
    }
  });

  it('quotes YQL keywords case-insensitively', () => {
    for (const keyword of [
      'select',
      'TABLE',
      'Index',
      'PRIMARY',
      'key',
      'unique',
      'global',
      'sync',
      'cover',
      'with',
      'from',
      'where',
      'order',
      'group',
      'by',
      'insert',
      'values',
      'update',
      'delete',
      'not',
      'null',
      'secret',
      'data',
      'type',
      'column',
      'set',
      'reset',
      'using',
      'local',
      'async',
      'pragma',
      'declare',
      'return',
    ]) {
      expect(formatYqlIdentifier(keyword)).toBe(`\`${keyword}\``);
    }
  });

  it('quotes identifiers with spaces, paths, punctuation and unicode', () => {
    expect(formatYqlIdentifier('my table')).toBe('`my table`');
    expect(formatYqlIdentifier('my_dir/my_table')).toBe('`my_dir/my_table`');
    expect(formatYqlIdentifier('folder/table-name.v1')).toBe(
      '`folder/table-name.v1`',
    );
    expect(formatYqlIdentifier('1col')).toBe('`1col`');
    expect(formatYqlIdentifier('имя_колонки')).toBe('`имя_колонки`');
  });

  it('escapes backslashes, backticks and control characters in quoted ids', () => {
    expect(formatYqlIdentifier('a`b')).toBe('`a\\`b`');
    expect(formatYqlIdentifier('a\\b')).toBe('`a\\\\b`');
    expect(formatYqlIdentifier('line\nbreak')).toBe('`line\\nbreak`');
    expect(formatYqlIdentifier('tab\there')).toBe('`tab\\there`');
    expect(formatYqlIdentifier('ctrl\x01')).toBe('`ctrl\\x01`');
    // ${...} is not special in YQL and is escaped later by the JS serializer.
    expect(formatYqlIdentifier('col${x}')).toBe('`col${x}`');
  });

  it('rejects empty and non-string identifiers', () => {
    expect(() => formatYqlIdentifier('')).toThrow(
      /expected a non-empty string/,
    );
    expect(() => formatYqlIdentifier(42 as unknown as string)).toThrow(
      /expected a non-empty string/,
    );
  });
});

describe('quoteYqlIdentifier', () => {
  it('always quotes safe identifiers and applies C escaping', () => {
    expect(quoteYqlIdentifier('users')).toBe('`users`');
    expect(quoteYqlIdentifier('users`archive')).toBe('`users\\`archive`');
    expect(quoteYqlIdentifier('a\\b')).toBe('`a\\\\b`');
  });
});
