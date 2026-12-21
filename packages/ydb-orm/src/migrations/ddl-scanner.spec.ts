import { describe, expect, it } from '@jest/globals';
import {
  DDL_WHITELIST_PHRASES,
  assertForceDdlNonEmpty,
  assertSingleDdlStatement,
  scanYqlStatements,
} from './ddl-scanner.js';
import { YdbMigrationError } from './migration-errors.js';
import { ddl } from './migration-steps.js';

function expectError(fn: () => unknown, code: string): YdbMigrationError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(YdbMigrationError);
  expect((caught as YdbMigrationError).code).toBe(code);
  return caught as YdbMigrationError;
}

describe('ddl-scanner: statement splitting and lexer', () => {
  it('splits statements only at top-level semicolons', () => {
    const sql =
      'SELECT \';\' AS a, ";" AS b FROM @@multi;line@@ WHERE `weird;id` = 1; DROP TABLE `t`';
    const spans = scanYqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toBe(
      'SELECT \';\' AS a, ";" AS b FROM @@multi;line@@ WHERE `weird;id` = 1',
    );
    expect(sql.slice(spans[1].startOffset, spans[1].endOffset)).toBe(
      'DROP TABLE `t`',
    );
  });

  it('C escapes do not terminate string literals or backtick identifiers', () => {
    const sql =
      'SELECT \'it\\\'s; still string\', "a\\"; b" FROM `tab\\`;le`; SELECT 2';
    const spans = scanYqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toContain(
      'still string',
    );
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toContain(
      'tab\\`;le',
    );
    expect(sql.slice(spans[1].startOffset, spans[1].endOffset)).toBe(
      'SELECT 2',
    );
  });

  it('@@...@@ supports doubled @@ escaping and swallows semicolons/comments', () => {
    const sql = 'SELECT @@a@@@@b; -- not a comment /* nope */@@; SELECT 2';
    const spans = scanYqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toBe(
      'SELECT @@a@@@@b; -- not a comment /* nope */@@',
    );
  });

  it('comment markers inside literals are content', () => {
    const sql =
      "SELECT '-- not comment', '/* not comment */', @@-- @@, `/* x */`; SELECT 2";
    const spans = scanYqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toContain(
      "'-- not comment'",
    );
    expect(sql.slice(spans[1].startOffset, spans[1].endOffset)).toBe(
      'SELECT 2',
    );
  });

  it('ignores semicolons inside --, --+ and /* */ comments', () => {
    const sql =
      '-- leading; comment\n--+ hint; semicolon\nSELECT 1 /* no;pe */; SELECT 2;';
    const spans = scanYqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toBe(
      'SELECT 1',
    );
    expect(sql.slice(spans[1].startOffset, spans[1].endOffset)).toBe(
      'SELECT 2',
    );
  });

  it('block comments close at the nearest */ (non-nested default mode)', () => {
    const sql = 'SELECT /* outer /* inner */ 1; SELECT 2';
    const spans = scanYqlStatements(sql);
    expect(spans).toHaveLength(2);
    expect(sql.slice(spans[0].startOffset, spans[0].endOffset)).toBe(
      'SELECT /* outer /* inner */ 1',
    );
  });

  it('rejects --!ansi_lexer deterministically with position', () => {
    const sql = 'CREATE TABLE `t` (`id` Int32);\n--!ansi_lexer\nSELECT 1';
    const error = expectError(
      () => scanYqlStatements(sql),
      'MIGRATION_DDL_SCAN_ERROR',
    );
    expect(error.line).toBe(2);
    expect(error.column).toBe(1);
    expect(error.offset).toBe(sql.indexOf('--!ansi_lexer'));
    expect(error.reason).toContain('ansi_lexer');
  });

  it('reports positioned errors for unterminated constructs', () => {
    const cases: Array<[string, string, number, number]> = [
      ['CREATE TABLE t\n  /* never closed', 'unterminated block comment', 2, 3],
      ["SELECT 'abc", 'unterminated single-quoted', 1, 8],
      ['SELECT "abc', 'unterminated double-quoted', 1, 8],
      ['SELECT @@abc', 'unterminated @@ multiline', 1, 8],
      ['SELECT `abc', 'unterminated backtick', 1, 8],
    ];
    for (const [sql, reason, line, column] of cases) {
      const error = expectError(
        () => scanYqlStatements(sql),
        'MIGRATION_DDL_SCAN_ERROR',
      );
      expect(error.reason).toContain(reason);
      expect(error.line).toBe(line);
      expect(error.column).toBe(column);
      expect(typeof error.offset).toBe('number');
    }
  });

  it('accepts comments before/after a single statement and optional final semicolon', () => {
    expect(
      assertSingleDdlStatement(
        '-- before\nCREATE TABLE `t` (`id` Int32) -- after\n/* trailing */',
      ).startOffset,
    ).toBe('-- before\n'.length);
    expect(() => assertSingleDdlStatement('DROP TABLE `t`')).not.toThrow();
    expect(() => assertSingleDdlStatement('DROP TABLE `t`;;;')).not.toThrow();
  });

  it('reports all spans with correct offsets/line/column for multiple statements', () => {
    const sql =
      'SELECT 1;\n  CREATE TABLE `t` (`id` Int32);\n\n/* c */ DROP TABLE `t`';
    const error = expectError(
      () => assertSingleDdlStatement(sql),
      'MIGRATION_DDL_MULTIPLE_STATEMENTS',
    );
    expect(error.statements).toHaveLength(3);
    const [first, second, third] = error.statements!;
    expect(first).toEqual({
      startOffset: 0,
      endOffset: 'SELECT 1'.length,
      startLine: 1,
      startColumn: 1,
    });
    const secondStart = sql.indexOf('CREATE TABLE');
    expect(second.startOffset).toBe(secondStart);
    expect(second.endOffset).toBe(sql.indexOf(';', secondStart));
    expect(second.startLine).toBe(2);
    expect(second.startColumn).toBe(3);
    const thirdStart = sql.indexOf('DROP TABLE');
    expect(third.startOffset).toBe(thirdStart);
    expect(third.startLine).toBe(4);
    expect(third.startColumn).toBe('/* c */ '.length + 1);
    expect(sql.slice(third.startOffset, third.endOffset)).toBe(
      'DROP TABLE `t`',
    );
  });

  it('empty / whitespace / comments-only input gives MIGRATION_DDL_EMPTY', () => {
    for (const sql of [
      '',
      '   \n\t',
      ';;;',
      '-- just a comment\n/* another */',
    ]) {
      expectError(() => assertSingleDdlStatement(sql), 'MIGRATION_DDL_EMPTY');
    }
  });
});

describe('ddl-scanner: DDL whitelist', () => {
  it('contains the 39 frozen phrases', () => {
    expect(DDL_WHITELIST_PHRASES).toHaveLength(39);
  });

  it.each(DDL_WHITELIST_PHRASES.map((phrase) => [phrase]))(
    'accepts %s',
    (phrase) => {
      expect(() => ddl(`${phrase} \`obj\` (\`id\` Int32)`)).not.toThrow();
    },
  );

  it('accepts mixed case and comments between phrase words', () => {
    expect(() => ddl('cReAtE /* c */ tAbLe `t` (`id` Int32)')).not.toThrow();
    expect(() =>
      ddl('AlTeR -- comment\n\tTABLE `t` ADD COLUMN `x` Utf8'),
    ).not.toThrow();
    expect(() =>
      ddl('create\n/* x */\nresource /* y */ pool `p`'),
    ).not.toThrow();
  });

  it('accepts UPSERT OBJECT and rejects UPSERT INTO / plain UPSERT', () => {
    expect(() => ddl('UPSERT OBJECT `o`')).not.toThrow();
    const into = expectError(
      () => ddl('UPSERT INTO `t` VALUES (1)'),
      'MIGRATION_DDL_NOT_DDL',
    );
    expect(into.leadingText).toBe('UPSERT INTO');
    expect(into.message).toContain('UPSERT INTO');

    const plain = expectError(() => ddl('UPSERT `t`'), 'MIGRATION_DDL_NOT_DDL');
    expect(plain.leadingText).toBe('UPSERT');
  });

  it.each([
    ['SHOW CREATE TABLE `t`', 'SHOW CREATE'],
    ['ANALYZE `t`', 'ANALYZE'],
    ['BACKUP `t`', 'BACKUP'],
    ['RESTORE `t`', 'RESTORE'],
    ['COMMIT', 'COMMIT'],
    ['PRAGMA TablePathPrefix("/x")', 'PRAGMA'],
    ['DECLARE $x AS Utf8', 'DECLARE'],
    ['SELECT 1', 'SELECT'],
    ['INSERT INTO `t` VALUES (1)', 'INSERT'],
    ['UPDATE `t` SET a = 1', 'UPDATE'],
    ['DELETE FROM `t`', 'DELETE'],
    ['REPLACE INTO `t` VALUES (1)', 'REPLACE'],
    ['BATCH DELETE FROM `t`', 'BATCH DELETE'],
  ])('rejects non-DDL leading phrase: %s', (sql, keyword) => {
    const error = expectError(() => ddl(sql), 'MIGRATION_DDL_NOT_DDL');
    expect(error.leadingText).toContain(keyword);
    expect(error.message).toContain(keyword);
  });

  it('unknown future CREATE families fail closed instead of prefix matching', () => {
    for (const sql of [
      'CREATE TEMP TABLE `t` (`id` Int32)',
      'CREATE SEQUENCE `s`',
      'CREATE SOMETHING `x`',
      'ALTER INDEX `i`',
    ]) {
      expectError(() => ddl(sql), 'MIGRATION_DDL_NOT_DDL');
    }
  });
});

describe('ddl() action and force bypass', () => {
  it('validates synchronously at definition time and captures primitive values', () => {
    const opts = { force: true };
    const action = ddl('SELECT 1; SELECT 2', opts);
    opts.force = false;
    expect(action).toMatchObject({
      kind: 'ddl',
      sql: 'SELECT 1; SELECT 2',
      force: true,
    });

    expectError(
      () => ddl('SELECT 1; SELECT 2'),
      'MIGRATION_DDL_MULTIPLE_STATEMENTS',
    );
    expectError(() => ddl('SELECT 1'), 'MIGRATION_DDL_NOT_DDL');
    // Non-literal truthy `force` does not enable the bypass.
    expectError(
      () => ddl('SELECT 1', { force: 1 as unknown as boolean }),
      'MIGRATION_DDL_NOT_DDL',
    );
  });

  it('force bypasses statement count, whitelist and scan errors', () => {
    expect(() => ddl('SELECT 1; SELECT 2', { force: true })).not.toThrow();
    expect(() =>
      ddl('--!ansi_lexer\nSELECT 1; /* unclosed', { force: true }),
    ).not.toThrow();
    expect(() =>
      ddl('CREATE TEMP TABLE t (id Int32); DROP TABLE t', { force: true }),
    ).not.toThrow();
  });

  it('empty input is rejected even with force (whitespace/comments/separators only)', () => {
    for (const sql of ['', '   ', ';;;', '-- x\n/* y */']) {
      expectError(() => ddl(sql, { force: true }), 'MIGRATION_DDL_EMPTY');
      expectError(() => assertForceDdlNonEmpty(sql), 'MIGRATION_DDL_EMPTY');
    }
    expect(() => assertForceDdlNonEmpty('SELECT 1')).not.toThrow();
  });
});
