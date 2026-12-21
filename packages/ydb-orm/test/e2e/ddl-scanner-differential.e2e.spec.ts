import { jest } from '@jest/globals';
import {
  createE2eContext,
  closeE2eContext,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';
import { ddl, executeSql } from '../../src/index.js';
import { scanYqlStatements } from '../../src/migrations/ddl-scanner.js';
import { YdbSchemaSyncer } from '../../src/schema/schema-sync.js';

/**
 * Differential tests: tricky SQL accepted by the default C++-mode scanner is
 * executed against real YDB, proving the scanner's lexical boundaries agree
 * with the real YQL parser for the representative constructs below.
 *
 * Known intentional differences (not exercised for execution):
 *  - `--!ansi_lexer` enables nested block comments in YDB; the scanner
 *    deliberately rejects the directive with MIGRATION_DDL_SCAN_ERROR
 *    because nested-comment semantics are not implemented in 2.0.0.
 *  - Default-mode block comments are non-nesting: a block closes at the
 *    nearest closing delimiter, matching YDB's default lexer (verified below).
 *  - Backtick C-escape handling is lexical only; identifier validity/quote
 *    syntax for exotic identifiers is validated by YDB, not by the scanner.
 */
jest.setTimeout(60_000);

let ctx: E2eContext | null = null;
const cleanupTables = new Set<string>();

beforeAll(async () => {
  ctx = await createE2eContext();
});

afterAll(async () => {
  if (ctx) {
    for (const table of cleanupTables) {
      await executeSql(ctx.executor, `DROP TABLE IF EXISTS \`${table}\``).catch(
        () => undefined,
      );
    }
    closeE2eContext(ctx);
  }
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

const asText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return String(value);
};

describeE2e()('DDL scanner differential against real YDB (#313)', () => {
  it('executes scanner-accepted DDL with comments, semicolon-containing backtick identifier and no final semicolon', async () => {
    if (!ctx) return;
    const stamp = Date.now();
    const semicolonTable = `e2e313_diff_semi_${stamp};part`;
    const commentedTable = `e2e313_diff_comment_${stamp}`;
    const trailingBlockTable = `e2e313_diff_block_${stamp}`;
    for (const table of [semicolonTable, commentedTable, trailingBlockTable]) {
      cleanupTables.add(table);
    }

    try {
      const semicolonDdl = ddl(
        `-- leading ; comment\n--+ some hint text\n/* block ; comment */\n` +
          `CREATE TABLE \`${semicolonTable}\` (\`id\` Int32, \`name\` Utf8, PRIMARY KEY (\`id\`)) -- trailing ; comment`,
      );
      await executeSql(ctx.executor, semicolonDdl.sql);
      const syncer = new YdbSchemaSyncer(ctx.driver, ctx.executor);
      expect(await syncer.describeTable(semicolonTable)).not.toBeNull();

      // Trailing block comment and no trailing semicolon.
      const trailingDdl = ddl(
        `/* комментарий ; */ CREATE TABLE \`${trailingBlockTable}\` (\`id\` Int32, PRIMARY KEY (\`id\`)) /* trailing ; block */`,
      );
      await executeSql(ctx.executor, trailingDdl.sql);
      expect(await syncer.describeTable(trailingBlockTable)).not.toBeNull();

      // Leading comments, explicit final `;` + trailing comments.
      const withSemicolon = ddl(
        `-- comment ;\nCREATE TABLE \`${commentedTable}\` (\`id\` Int32, PRIMARY KEY (\`id\`)) ; -- after ;\n/* after ; */`,
      );
      await executeSql(ctx.executor, withSemicolon.sql);
      expect(await syncer.describeTable(commentedTable)).not.toBeNull();
    } finally {
      for (const table of [
        semicolonTable,
        commentedTable,
        trailingBlockTable,
      ]) {
        await executeSql(
          ctx.executor,
          `DROP TABLE IF EXISTS \`${table}\``,
        ).catch(() => undefined);
      }
    }
  });

  it('agrees with YDB on strings, @@ literals, escapes, unicode, comments and backtick boundaries', async () => {
    if (!ctx) return;
    const table = `e2e313_diff_data_${Date.now()};part`;
    cleanupTables.add(table);
    try {
      const ddlAction = ddl(
        `CREATE TABLE \`${table}\` (` +
          '`id` Int32, `s` Utf8, `ml` Utf8, `esc` Utf8, `uni` Utf8, ' +
          'PRIMARY KEY (`id`))',
      );
      await executeSql(ctx.executor, ddlAction.sql);

      // Semicolons inside single/double-quoted strings, @@ multiline
      // literal (with doubled-@@ escape), C escapes, unicode, comments
      // around and within, no final semicolon.
      const upsertSql =
        `-- leading ; comment\n--+ hint ; text\n/* block ; comment */\n` +
        `UPSERT INTO \`${table}\` (\`id\`, \`s\`, \`ml\`, \`esc\`, \`uni\`) ` +
        `VALUES (1, 'a;b', @@multi;\nline@@, 'it\\'s; ok', 'привет; мир') -- trailing ; comment`;
      expect(scanYqlStatements(upsertSql)).toHaveLength(1);
      await executeSql(ctx.executor, upsertSql);

      // Backtick-quoted table identifier containing `;` is one identifier
      // for both scanner and YDB (not a statement separator).
      const selectSql =
        `SELECT \`id\`, \`s\`, \`ml\`, \`esc\`, \`uni\` ` +
        `FROM \`${table}\` WHERE \`id\` = 1 /* ; */ -- ;`;
      expect(scanYqlStatements(selectSql)).toHaveLength(1);
      const sets = (await ctx.executor([
        selectSql,
      ] as unknown as TemplateStringsArray)) as Record<string, any>[][];
      const row = sets[0][0];
      expect(Number(row.id)).toBe(1);
      expect(asText(row.s)).toBe('a;b');
      expect(asText(row.ml)).toBe('multi;\nline');
      expect(asText(row.esc)).toBe("it's; ok");
      expect(asText(row.uni)).toBe('привет; мир');

      // Double-quoted string escape, semicolons in double quotes, and
      // escaped @@ pair inside a multiline literal.
      const literalSql = `SELECT 'x;y' AS a, "q;r" AS b, @@a@@@@b;c@@ AS c, "a\\"; b" AS d`;
      expect(scanYqlStatements(literalSql)).toHaveLength(1);
      const literalSets = (await ctx.executor([
        literalSql,
      ] as unknown as TemplateStringsArray)) as Record<string, any>[][];
      const literalRow = literalSets[0][0];
      expect(asText(literalRow.a)).toBe('x;y');
      expect(asText(literalRow.b)).toBe('q;r');
      expect(asText(literalRow.c)).toBe('a@@b;c');
      expect(asText(literalRow.d)).toBe('a"; b');

      // Default non-nested block comment closes at the nearest closing
      // delimiter in both scanner and YDB: `1 AS x` is real SQL.
      const nestedSql = `SELECT /* outer /* inner */ 1 AS x`;
      expect(scanYqlStatements(nestedSql)).toEqual([
        expect.objectContaining({ startOffset: 0 }),
      ]);
      const nestedSets = (await ctx.executor([
        nestedSql,
      ] as unknown as TemplateStringsArray)) as Record<string, any>[][];
      expect(Number(nestedSets[0][0].x)).toBe(1);
    } finally {
      await executeSql(ctx.executor, `DROP TABLE IF EXISTS \`${table}\``).catch(
        () => undefined,
      );
    }
  });
});
