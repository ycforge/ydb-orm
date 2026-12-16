/**
 * Default C++-mode YQL lexer and DDL statement validator (#313).
 *
 * The scanner is intentionally narrow: it recognizes only the lexical
 * constructs that affect top-level `;` boundaries and checks the leading
 * keyword phrase of a single statement against a frozen DDL whitelist.
 * It is not a YQL parser — identifiers, object existence, column types and
 * statement semantics are validated by YDB at execution time.
 */
import {
  YdbMigrationError,
  type DdlStatementSpan,
} from './migration-errors.js';

/** Frozen list of whitelisted leading DDL keyword phrases (YQL v26.3). */
export const DDL_WHITELIST_PHRASES: readonly string[] = Object.freeze([
  'CREATE TABLE',
  'DROP TABLE',
  'ALTER TABLE',
  'TRUNCATE TABLE',
  'CREATE TOPIC',
  'ALTER TOPIC',
  'DROP TOPIC',
  'CREATE ASYNC REPLICATION',
  'ALTER ASYNC REPLICATION',
  'DROP ASYNC REPLICATION',
  'CREATE BACKUP COLLECTION',
  'DROP BACKUP COLLECTION',
  'CREATE TRANSFER',
  'ALTER TRANSFER',
  'DROP TRANSFER',
  'CREATE VIEW',
  'ALTER VIEW',
  'DROP VIEW',
  'CREATE EXTERNAL DATA SOURCE',
  'CREATE EXTERNAL TABLE',
  'DROP EXTERNAL DATA SOURCE',
  'DROP EXTERNAL TABLE',
  'CREATE OBJECT',
  'DROP OBJECT',
  'UPSERT OBJECT',
  'CREATE RESOURCE POOL',
  'ALTER RESOURCE POOL',
  'DROP RESOURCE POOL',
  'CREATE RESOURCE POOL CLASSIFIER',
  'ALTER RESOURCE POOL CLASSIFIER',
  'DROP RESOURCE POOL CLASSIFIER',
  'CREATE USER',
  'ALTER USER',
  'DROP USER',
  'CREATE GROUP',
  'ALTER GROUP',
  'DROP GROUP',
  'GRANT',
  'REVOKE',
]);

const WHITELIST_TOKENS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, readonly string[]>();
  const phrases = [...DDL_WHITELIST_PHRASES].sort(
    (a, b) => b.split(' ').length - a.split(' ').length,
  );
  for (const phrase of phrases) {
    map.set(phrase, phrase.split(' '));
  }
  return map;
})();

function positionAt(
  sql: string,
  offset: number,
): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < sql.length; i++) {
    if (sql[i] === '\n') {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

function scanError(
  sql: string,
  offset: number,
  reason: string,
): YdbMigrationError {
  const { line, column } = positionAt(sql, offset);
  return new YdbMigrationError(
    'MIGRATION_DDL_SCAN_ERROR',
    `MIGRATION_DDL_SCAN_ERROR at line ${line}, column ${column} ` +
      `(offset ${offset}): ${reason}`,
    { offset, line, column, reason },
  );
}

function isWhitespace(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\f' ||
    ch === '\v'
  );
}

function isWordStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || (ch >= '0' && ch <= '9');
}

/**
 * Scans SQL using the default C++ YQL lexical mode and returns spans of
 * non-empty top-level statements. Throws MIGRATION_DDL_SCAN_ERROR on
 * unterminated literals/comments and on the `--!ansi_lexer` directive.
 */
export function scanYqlStatements(sql: string): DdlStatementSpan[] {
  const spans: DdlStatementSpan[] = [];
  const length = sql.length;
  let i = 0;
  let statementStart: number | undefined;
  let statementEnd = 0;

  const markContent = (start: number, end: number) => {
    if (statementStart === undefined) statementStart = start;
    statementEnd = end;
  };

  const finishStatement = () => {
    if (statementStart !== undefined) {
      const { line, column } = positionAt(sql, statementStart);
      spans.push({
        startOffset: statementStart,
        endOffset: statementEnd,
        startLine: line,
        startColumn: column,
      });
      statementStart = undefined;
    }
  };

  while (i < length) {
    const ch = sql[i];

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // Line comment (`--` and `--+` hints). The ANSI lexer directive changes
    // nested comment semantics and is rejected deterministically.
    if (ch === '-' && sql[i + 1] === '-') {
      const lineEnd = sql.indexOf('\n', i);
      const end = lineEnd === -1 ? length : lineEnd;
      const comment = sql.slice(i, end);
      if (/^--!ansi_lexer\b/i.test(comment)) {
        throw scanError(
          sql,
          i,
          'lexer directive --!ansi_lexer is not supported',
        );
      }
      i = end;
      continue;
    }

    // Non-nested block comment; the first `*/` closes it.
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close === -1) {
        throw scanError(sql, i, 'unterminated block comment');
      }
      i = close + 2;
      continue;
    }

    if (ch === ';') {
      finishStatement();
      i += 1;
      continue;
    }

    // String literal with C escapes.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < length) {
        const c = sql[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed || j > length) {
        throw scanError(
          sql,
          i,
          `unterminated ${quote === "'" ? 'single-quoted' : 'double-quoted'} string literal`,
        );
      }
      markContent(i, j);
      i = j;
      continue;
    }

    // Multiline literal `@@...@@`; an embedded `@@` is escaped by doubling
    // (`@@@@`).
    if (ch === '@' && sql[i + 1] === '@') {
      let j = i + 2;
      let closed = false;
      while (j < length) {
        if (sql[j] === '@' && sql[j + 1] === '@') {
          if (sql[j + 2] === '@' && sql[j + 3] === '@') {
            j += 4;
            continue;
          }
          closed = true;
          j += 2;
          break;
        }
        j += 1;
      }
      if (!closed) {
        throw scanError(sql, i, 'unterminated @@ multiline literal');
      }
      markContent(i, j);
      i = j;
      continue;
    }

    // Backtick-quoted identifier with C escapes.
    if (ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < length) {
        const c = sql[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '`') {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed || j > length) {
        throw scanError(sql, i, 'unterminated backtick-quoted identifier');
      }
      markContent(i, j);
      i = j;
      continue;
    }

    markContent(i, i + 1);
    i += 1;
  }

  finishStatement();
  return spans;
}

/** True when the SQL has at least one non-whitespace, non-comment byte. */
function hasSqlContent(sql: string): boolean {
  const length = sql.length;
  let i = 0;
  while (i < length) {
    const ch = sql[i];
    if (isWhitespace(ch) || ch === ';') {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const lineEnd = sql.indexOf('\n', i);
      i = lineEnd === -1 ? length : lineEnd + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close === -1) {
        // Unterminated comment-only input is still empty with `force`.
        return false;
      }
      i = close + 2;
      continue;
    }
    return true;
  }
  return false;
}

/** Extracts leading keyword tokens, skipping whitespace and comments. */
function leadingWords(sql: string, startOffset: number): string[] {
  const words: string[] = [];
  const length = sql.length;
  let i = startOffset;
  while (i < length && words.length < 6) {
    const ch = sql[i];
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const lineEnd = sql.indexOf('\n', i);
      i = lineEnd === -1 ? length : lineEnd + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close === -1) break;
      i = close + 2;
      continue;
    }
    if (!isWordStart(ch)) break;
    let j = i + 1;
    while (j < length && isWordPart(sql[j])) j += 1;
    words.push(sql.slice(i, j).toUpperCase());
    i = j;
  }
  return words;
}

function matchesWhitelist(words: string[]): boolean {
  for (const phrase of WHITELIST_TOKENS.values()) {
    if (words.length < phrase.length) continue;
    let ok = true;
    for (let i = 0; i < phrase.length; i++) {
      if (words[i] !== phrase[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function leadingText(sql: string, startOffset: number): string {
  const words = leadingWords(sql, startOffset);
  if (words.length) return words.slice(0, 4).join(' ');
  const snippet = sql.slice(startOffset).trimStart().slice(0, 32);
  return snippet.replace(/\s+/g, ' ');
}

/**
 * Validates SQL for `ddl(sql)` without `force`:
 *  1. full lexical scan;
 *  2. non-empty input;
 *  3. exactly one top-level statement;
 *  4. leading keyword phrase is in the DDL whitelist.
 */
export function assertSingleDdlStatement(sql: string): DdlStatementSpan {
  if (typeof sql !== 'string') {
    throw new TypeError('ddl(sql): sql must be a string');
  }
  const statements = scanYqlStatements(sql);
  if (statements.length === 0) {
    throw new YdbMigrationError(
      'MIGRATION_DDL_EMPTY',
      'MIGRATION_DDL_EMPTY: ddl() SQL is empty (no top-level SQL statement found)',
    );
  }
  if (statements.length > 1) {
    const positions = statements
      .map(
        (s) =>
          `line ${s.startLine}, column ${s.startColumn} (offset ${s.startOffset}..${s.endOffset})`,
      )
      .join('; ');
    throw new YdbMigrationError(
      'MIGRATION_DDL_MULTIPLE_STATEMENTS',
      `MIGRATION_DDL_MULTIPLE_STATEMENTS: ddl() accepts exactly one top-level ` +
        `statement, found ${statements.length}: ${positions}. ` +
        `Split statements into separate steps or use ddl(sql, { force: true }).`,
      { statements },
    );
  }
  const statement = statements[0];
  const words = leadingWords(sql, statement.startOffset);
  if (!matchesWhitelist(words)) {
    const actual = leadingText(sql, statement.startOffset);
    const { line, column } = positionAt(sql, statement.startOffset);
    throw new YdbMigrationError(
      'MIGRATION_DDL_NOT_DDL',
      `MIGRATION_DDL_NOT_DDL: leading statement "${actual}" is not a whitelisted ` +
        `DDL command (line ${line}, column ${column}). Use a DDL step or ` +
        `ddl(sql, { force: true }) to bypass the check.`,
      {
        leadingText: actual,
        offset: statement.startOffset,
        line,
        column,
      },
    );
  }
  return statement;
}

/** Validates SQL for `ddl(sql, { force: true })`: only rejects empty input. */
export function assertForceDdlNonEmpty(sql: string): void {
  if (typeof sql !== 'string') {
    throw new TypeError('ddl(sql): sql must be a string');
  }
  if (!hasSqlContent(sql)) {
    throw new YdbMigrationError(
      'MIGRATION_DDL_EMPTY',
      'MIGRATION_DDL_EMPTY: ddl() SQL is empty (even with force: true)',
    );
  }
}
