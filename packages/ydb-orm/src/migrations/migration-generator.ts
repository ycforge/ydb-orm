import {
  ExpectedTableSchema,
  YdbTableDescription,
  YdbTableTtl,
  checkTableSchema,
  describePrimaryKeyMismatch,
} from '../schema/schema-sync.js';
import {
  formatDdlStatement,
  formatRenameColumnYql,
  type YqlDdlStatement,
} from '../schema/yql-ddl.js';
import {
  microsecondsToIsoDuration,
  MICROSECONDS_PER_SECOND,
  YdbTtlMetadata,
} from '../decorators/ttl.decorator.js';

/** One paired up/down operation with a deterministic step name (#313). */
export interface PlannedMigrationOperation {
  readonly name: string;
  readonly up: string;
  readonly down: string;
}

/** Migration plan: DDL for up/down plus warnings about manual edits. */
export interface PlannedMigration {
  up: string[];
  down: string[];
  warnings: string[];
  /**
   * Likely column renames (#23): NOT executed and not applied automatically —
   * they are rendered as comments inside up()/down() of the generated file.
   * For each pair the corresponding ADD/DROP in up/down is suppressed:
   * applying the rename is an explicit decision.
   */
  suggestions?: string[];
  /**
   * Operation-level pairs (#313): each planning branch emits exactly one
   * deterministic pair `{ name, up, down }`. Flat up/down arrays are kept
   * unchanged for legacy rendering.
   */
  operations?: readonly PlannedMigrationOperation[];
}

/**
 * Operations built by planMigration. Their SQL is formatted once at plan time
 * and the objects are frozen, so rendering never reads the mutable input
 * schema again and always matches the captured up/down strings. Operations
 * outside this set are caller-supplied and their SQL is rendered verbatim.
 */
const generatedOperations = new WeakSet<PlannedMigrationOperation>();

function createOperation(
  name: string,
  upStatement: YqlDdlStatement,
  downStatement: YqlDdlStatement,
): PlannedMigrationOperation {
  const operation: PlannedMigrationOperation = Object.freeze({
    name,
    up: formatDdlStatement(upStatement),
    down: formatDdlStatement(downStatement),
  });
  generatedOperations.add(operation);
  return operation;
}

/** Reconstructs YdbTtlMetadata from the actual TTL settings in the DB. */
function ttlMetaFromActual(actual: YdbTableTtl): YdbTtlMetadata {
  return {
    // expire_after_seconds is whole seconds; conversion via microseconds
    // (the precision of the YDB Interval) is lossless
    interval: microsecondsToIsoDuration(
      actual.expireAfterSeconds * MICROSECONDS_PER_SECOND,
    ),
    column: actual.column,
    ...(actual.unit ? { unit: actual.unit } : {}),
  };
}

/**
 * Validates planMigration inputs (#102). Arrays are matched strictly by
 * index (expected[i] <-> existing[i]) — that is part of the public contract,
 * so a length mismatch must fail with a clear error rather than silently
 * producing wrong DDL.
 */
function validatePlanInputs(
  expected: ExpectedTableSchema[],
  existing: (YdbTableDescription | null)[],
): void {
  if (!Array.isArray(expected)) {
    throw new TypeError(
      'planMigration: "expected" must be an array of ExpectedTableSchema',
    );
  }
  if (!Array.isArray(existing)) {
    throw new TypeError(
      'planMigration: "existing" must be an array of YdbTableDescription or null',
    );
  }
  if (expected.length !== existing.length) {
    const expectedTables = expected
      .map((schema) => schema?.tableName)
      .filter(Boolean)
      .join(', ');
    throw new Error(
      `planMigration: "expected" (${expected.length}) and "existing" ` +
        `(${existing.length}) must have the same length — entries are matched ` +
        `positionally (expected[i] <-> existing[i])` +
        (expectedTables ? `; expected tables: ${expectedTables}` : ''),
    );
  }
}

/**
 * Pure function: builds a migration plan from expected entity schemas and the
 * current DB state (null — the table does not exist).
 * Used by `migration:generate`.
 *
 * Safety policy (#88):
 *  - missing indexes and TTL are created in up and rolled back in down;
 *  - extra indexes and TTL are not removed — only a warning;
 *  - a divergence of an existing index (unique/columns) is only diagnosed —
 *    recreating an index silently is unsafe;
 *  - PK, column types and extra columns are not changed (as before).
 *
 * Likely renames (#23): if exactly one extra DB column and one new entity
 * column match by type and do not touch PK/indexes/TTL/blind-index, the plan
 * does NOT generate ADD/DROP for that pair, and instead puts
 * `ALTER TABLE ... RENAME COLUMN ... TO ...` into suggestions (a comment in
 * the migration file). YQL does not support RENAME COLUMN yet — applying is
 * always manual. At the slightest ambiguity (several candidates, key columns
 * involved, etc.) the previous behavior applies: ADD/DROP + warning.
 */
export function planMigration(
  expected: ExpectedTableSchema[],
  existing: (YdbTableDescription | null)[],
): PlannedMigration {
  validatePlanInputs(expected, existing);

  const up: string[] = [];
  const down: string[] = [];
  const warnings: string[] = [];
  const suggestions: string[] = [];
  const operations: PlannedMigrationOperation[] = [];

  for (let i = 0; i < expected.length; i++) {
    const schema = expected[i];
    const current = existing[i];

    if (!current) {
      const operation = createOperation(
        `create-table-${schema.tableName}`,
        { kind: 'create-table', schema },
        { kind: 'drop-table', tableName: schema.tableName },
      );
      up.push(operation.up);
      down.unshift(operation.down);
      operations.push(operation);
      continue;
    }

    const check = checkTableSchema(schema, current);

    if (!check.primaryKeyMatches) {
      // #89: a reordering of PK columns is also a divergence (order matters),
      // but no DDL is generated: a PK cannot be altered in YDB, manual
      // migration required.
      warnings.push(
        `Table "${schema.tableName}": ${describePrimaryKeyMismatch(check)} — ` +
          `YDB cannot alter or reorder a primary key, manual rebuild required ` +
          `(create/copy/rename); no DDL is generated`,
      );
    }
    for (const mismatch of check.typeMismatches) {
      warnings.push(
        `Table "${schema.tableName}" column "${mismatch.column}": ` +
          `type mismatch (expected ${mismatch.expected}, actual ${mismatch.actual}) — ` +
          `YDB cannot alter a column type, manual migration required`,
      );
    }
    for (const extra of check.extraColumns) {
      warnings.push(
        `Table "${schema.tableName}" has extra column "${extra}" — not dropped automatically`,
      );
    }

    // #23: likely rename — only a hint, ADD/DROP for the pair is suppressed.
    // The extra column is still not dropped automatically.
    const renamedTargets = new Set(
      check.likelyRenames.map((rename) => rename.to),
    );
    for (const rename of check.likelyRenames) {
      suggestions.push(
        formatRenameColumnYql(schema.tableName, rename.from, rename.to),
      );
      warnings.push(
        `Table "${schema.tableName}" column "${rename.from}" may have been renamed ` +
          `to "${rename.to}" — ADD/DROP suppressed for this pair, ` +
          `see SUGGESTION in the generated migration`,
      );
    }

    if (check.missingColumns.length) {
      const autoAdd = check.missingColumns.filter(
        ([column]) => !renamedTargets.has(column),
      );
      if (autoAdd.length) {
        const operation = createOperation(
          `add-columns-${schema.tableName}`,
          {
            kind: 'add-columns',
            tableName: schema.tableName,
            columns: autoAdd.map(([name, type]) => ({ name, type })),
            optionalColumns: schema.optionalColumns,
          },
          {
            kind: 'drop-columns',
            tableName: schema.tableName,
            columns: [...autoAdd].reverse().map(([column]) => column),
          },
        );
        up.push(operation.up);
        // down — in reverse order via unshift, so that up/down stay symmetric
        for (const [column] of autoAdd) {
          down.unshift(
            formatDdlStatement({
              kind: 'drop-columns',
              tableName: schema.tableName,
              columns: [column],
            }),
          );
        }
        operations.push(operation);
      }
    }

    // Missing indexes: create in up, drop in down (#88).
    for (const idx of check.missingIndexes) {
      const operation = createOperation(
        `add-index-${schema.tableName}-${idx.name}`,
        { kind: 'add-index', tableName: schema.tableName, index: idx },
        {
          kind: 'drop-index',
          tableName: schema.tableName,
          indexName: idx.name,
        },
      );
      up.push(operation.up);
      down.unshift(operation.down);
      operations.push(operation);
    }

    // Existing index diverges from metadata — diagnose only.
    for (const mismatch of check.uniqueMismatches) {
      warnings.push(
        `Table "${schema.tableName}" index "${mismatch.name}": ` +
          `unique flag mismatch (expected ${mismatch.expected}, actual ${mismatch.actual}) — ` +
          `recreate the index manually if needed`,
      );
    }
    for (const mismatch of check.indexColumnsMismatches) {
      warnings.push(
        `Table "${schema.tableName}" index "${mismatch.name}": ` +
          `columns mismatch (expected [${mismatch.expected.join(', ')}], ` +
          `actual [${mismatch.actual.join(', ')}]) — ` +
          `recreate the index manually if needed`,
      );
    }
    for (const mismatch of check.coverMismatches) {
      warnings.push(
        `Table "${schema.tableName}" index "${mismatch.name}": ` +
          `cover mismatch (expected [${mismatch.expected.join(', ')}], ` +
          `actual [${mismatch.actual.join(', ')}]) — ` +
          `recreate the index manually if needed`,
      );
    }
    // Extra indexes are never dropped automatically.
    for (const extra of check.extraIndexes) {
      warnings.push(
        `Table "${schema.tableName}" has extra index "${extra.name}" — not dropped automatically`,
      );
    }

    // TTL: a missing one is set, a changed one is replaced; down restores the
    // previous DB state (reset or the old settings).
    if (check.missingTtl.length && check.missingTtl[0].expected) {
      const operation = createOperation(
        `set-ttl-${schema.tableName}`,
        {
          kind: 'set-ttl',
          tableName: schema.tableName,
          ttl: check.missingTtl[0].expected,
        },
        { kind: 'reset-ttl', tableName: schema.tableName },
      );
      up.push(operation.up);
      down.unshift(operation.down);
      operations.push(operation);
    }
    if (check.ttlMismatches.length && check.ttlMismatches[0].expected) {
      const operation = createOperation(
        `change-ttl-${schema.tableName}`,
        {
          kind: 'set-ttl',
          tableName: schema.tableName,
          ttl: check.ttlMismatches[0].expected,
        },
        {
          kind: 'set-ttl',
          tableName: schema.tableName,
          ttl: ttlMetaFromActual(check.ttlMismatches[0].actual),
        },
      );
      up.push(operation.up);
      down.unshift(operation.down);
      operations.push(operation);
    }
    // TTL that has no metadata in the entity is not reset automatically.
    for (const extra of check.extraTtl) {
      warnings.push(
        `Table "${schema.tableName}" has extra TTL on column "${extra.actual.column}" ` +
          `— not reset automatically`,
      );
    }
  }

  return { up, down, warnings, suggestions, operations };
}

const LINE_TERMINATOR_PATTERN = /\r\n|[\n\r\u2028\u2029]/;

const JS_RESERVED_CLASS_NAMES = new Set([
  'arguments',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'eval',
  'executeSql',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'YdbExecutor',
  'YdbMigration',
]);

/** ECMAScript IdentifierName start/continue rules (Unicode ID_Start/ID_Continue). */
const CLASS_NAME_PATTERN = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;

/** Splits diagnostic text on every JavaScript line terminator (#319). */
function physicalLines(text: string): string[] {
  return text.split(LINE_TERMINATOR_PATTERN);
}

/**
 * Renders diagnostic text as `//` comments: every physical line gets its own
 * prefix, so a line terminator in the text cannot end the comment early.
 * Safe text is emitted byte-for-byte; empty lines get no trailing space.
 */
function renderLineComments(text: string, indent: string): string {
  return physicalLines(text)
    .map((line) => (line === '' ? `${indent}//` : `${indent}// ${line}`))
    .join('\n');
}

/**
 * Renders diagnostic text as JSDoc lines. Every physical line is prefixed and
 * `*\/` is escaped, so the text cannot close the block comment. Safe text is
 * emitted byte-for-byte, including trailing spaces.
 */
function renderDocLines(text: string): string {
  return physicalLines(text)
    .map((line) => {
      if (line === '') return ' *';
      return ` * ${line.replace(/\*\//g, '*\\/')}`;
    })
    .join('\n');
}

/** Module JSDoc: the migration name and the planner warnings (#319). */
function renderModuleDoc(migrationName: string, warnings: string[]): string {
  const lines = [
    renderDocLines(`Migration: ${migrationName}`),
    ...warnings.map((warning) => renderDocLines(`WARNING: ${warning}`)),
  ];
  return `/**\n${lines.join('\n')}\n */`;
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates the migration name (#319): it ends up in comments, a JS string and
 * the file metadata, so it must be a non-empty single-line string.
 */
function assertMigrationName(migrationName: string): void {
  if (
    typeof migrationName !== 'string' ||
    migrationName.trim() === '' ||
    hasControlCharacter(migrationName)
  ) {
    throw new TypeError(
      'Migration name must be a non-empty single-line string without control characters',
    );
  }
}

/** Validates the generated class identifier (#319) before it is emitted. */
function assertClassName(className: string): void {
  if (
    typeof className !== 'string' ||
    !CLASS_NAME_PATTERN.test(className) ||
    JS_RESERVED_CLASS_NAMES.has(className)
  ) {
    throw new TypeError(
      `Migration class name ${JSON.stringify(String(className))} is not a valid JavaScript identifier`,
    );
  }
}

/**
 * Renders a comment block with rename hints (#23).
 * Hints never end up as executable statements: YQL has no RENAME COLUMN,
 * applying is done manually only after verification.
 */
function renderSuggestionsBlock(
  suggestions: string[] | undefined,
  indent: string,
): string | null {
  if (!suggestions?.length) return null;
  return [
    renderLineComments(
      'SUGGESTION (not applied automatically): possible column rename detected.',
      indent,
    ),
    renderLineComments(
      'YQL has no ALTER TABLE RENAME COLUMN yet — verify the data and migrate manually:',
      indent,
    ),
    ...suggestions.map((sql) => renderLineComments(`  ${sql};`, indent)),
  ].join('\n');
}

/**
 * Renders a migration file from a plan. If the plan is empty, up/down stay
 * empty with a comment. Rename hints are rendered as comments inside
 * up()/down(), not as executable statements (#23).
 */
export function renderMigrationFile(
  className: string,
  migrationName: string,
  plan: PlannedMigration,
): string {
  assertClassName(className);
  assertMigrationName(migrationName);

  const statements = (list: string[], indent: string) =>
    list
      .map(
        (sql) => `${indent}await executeSql(executor, ${JSON.stringify(sql)});`,
      )
      .join('\n');

  const body = (stmts: string[], indent: string): string => {
    const suggestionComment = renderSuggestionsBlock(plan.suggestions, indent);
    const parts: string[] = [];
    if (suggestionComment) {
      parts.push(suggestionComment);
    } else if (stmts.length === 0) {
      parts.push(`${indent}// no statements — fill in manually`);
    }
    if (stmts.length) parts.push(statements(stmts, indent));
    return parts.join('\n');
  };

  return `import type { YdbMigration, YdbExecutor } from '@ycforge/ydb-orm';
import { executeSql } from '@ycforge/ydb-orm';

${renderModuleDoc(migrationName, plan.warnings)}
export class ${className} implements YdbMigration {
  readonly name = ${JSON.stringify(migrationName)};

  async up(executor: YdbExecutor): Promise<void> {
${body(plan.up, '    ')}
  }

  async down(executor: YdbExecutor): Promise<void> {
${body(plan.down, '    ')}
  }
}
`;
}

/**
 * Escapes SQL for embedding into a TS template literal (#313). CR is escaped
 * too: template literals normalize raw CR/CRLF to LF, which would change SQL.
 */
export function escapeTemplateLiteral(sql: string): string {
  return sql
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
    .replace(/\r/g, '\\r');
}

function singleQuotedString(value: string): string {
  return (
    "'" +
    value
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029') +
    "'"
  );
}

const STEP_INDENT = '    ';
const STEP_PROPERTY_INDENT = '      ';

/**
 * Serializes SQL as a multiline template literal. Every non-empty SQL line is
 * indented two spaces deeper than the JS property that owns the `ddl(...)`
 * call; empty lines stay empty (no trailing whitespace). Escaping is performed
 * per line, so backslashes, backticks and template-literal interpolations
 * cannot break out of the string.
 */
function renderMultilineTemplateLiteral(
  sql: string,
  propertyIndent: string,
): string {
  const lines = sql.split('\n');
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const contentIndent = `${propertyIndent}  `;
  const body = lines
    .map((line) =>
      line.length === 0 ? '' : `${contentIndent}${escapeTemplateLiteral(line)}`,
    )
    .join('\n');
  return `\`\n${body}\n${propertyIndent}\``;
}

/**
 * Renders the `ddl(...)` argument. Generated SQL gets multiline indentation;
 * caller-supplied SQL is emitted as a template literal with only the escapes
 * needed, so the evaluated string is byte-identical to the original (#319).
 */
function renderDdlTemplate(
  sql: string,
  generated: boolean,
  propertyIndent: string,
): string {
  return generated
    ? renderMultilineTemplateLiteral(sql, propertyIndent)
    : `\`${escapeTemplateLiteral(sql)}\``;
}

/**
 * Renders a declarative micro-step migration file (#313): paired
 * `step('name', { up: ddl(\`…\`), down: ddl(\`…\`) })` entries from the
 * operation-level plan. Legacy `renderMigrationFile` stays byte-identical.
 * Generated SQL is formatted with nesting-aware multiline template literals
 * and never uses `force`.
 */
export function renderStepMigrationFile(
  className: string,
  migrationName: string,
  plan: PlannedMigration,
): string {
  assertMigrationName(migrationName);
  const operations = plan.operations ?? [];
  if (operations.length === 0) {
    throw new Error(
      'renderStepMigrationFile requires a non-empty plan.operations array',
    );
  }
  const suggestionBlock = renderSuggestionsBlock(plan.suggestions, '');
  const steps = operations
    .map((operation) => {
      const generated = generatedOperations.has(operation);
      const upTemplate = renderDdlTemplate(
        operation.up,
        generated,
        STEP_PROPERTY_INDENT,
      );
      const downTemplate = renderDdlTemplate(
        operation.down,
        generated,
        STEP_PROPERTY_INDENT,
      );
      return (
        `${STEP_INDENT}step(${singleQuotedString(operation.name)}, {\n` +
        `${STEP_PROPERTY_INDENT}up: ddl(${upTemplate}),\n` +
        `${STEP_PROPERTY_INDENT}down: ddl(${downTemplate}),\n` +
        `${STEP_INDENT}}),`
      );
    })
    .join('\n');

  return `import { ddl, step } from '@ycforge/ydb-orm';
import type { YdbStepMigrationDefinition } from '@ycforge/ydb-orm';

${renderModuleDoc(migrationName, plan.warnings)}
${suggestionBlock ? `${suggestionBlock}\n` : ''}const migration: YdbStepMigrationDefinition = {
  name: ${singleQuotedString(migrationName)},
  steps: [
${steps}
  ],
};

export default migration;
`;
}

/**
 * Renders a complete migration module: step migration when the plan has
 * operations, legacy class migration otherwise. This is the programmatic
 * counterpart of `migration:generate`/`migration:create`.
 */
export function renderMigrationModule(
  className: string,
  migrationName: string,
  plan: PlannedMigration,
): string {
  return plan.operations && plan.operations.length > 0
    ? renderStepMigrationFile(className, migrationName, plan)
    : renderMigrationFile(className, migrationName, plan);
}
