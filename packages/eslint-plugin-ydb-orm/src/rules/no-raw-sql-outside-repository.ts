import type { Rule, SourceCode } from 'eslint';

import { CORE_PACKAGE } from '../constants.js';
import { propertyKeyName, unwrapExpression } from '../utils/ast.js';
import {
  findVariableForNode,
  resolveImportedReference,
} from '../utils/imports.js';

const DEFAULT_EXECUTOR_NAMES = ['executor', 'trx', 'db'] as const;
const DEFAULT_INCLUDE = ['**/src/**'] as const;
const DEFAULT_ALLOWED_FILES = [
  '**/*repository.ts',
  '**/*-repo.ts',
  '**/*persistence*.ts',
] as const;

const RAW_SQL_DIRECTIVE = 'ydb-orm-raw-sql:';
const SERVER_TIME_SQL =
  /^\s*SELECT\s+CurrentUtcTimestamp\s*\(\s*\)(?:\s+(?:AS\s+)?(?:[A-Za-z_][A-Za-z0-9_]*|`[^`]+`))?\s*;?\s*$/i;

interface RawSqlOptions {
  include?: string[];
  executorNames?: string[];
  allow?: {
    files?: string[];
    tags?: string[];
  };
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/');
  const anchored = normalized.startsWith('/');
  const source = anchored
    ? normalized.slice(1)
    : normalized.replace(/^\.\//, '');
  let body = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '*') {
      if (source[index + 1] === '*') {
        index += 1;
        if (source[index + 1] === '/') {
          index += 1;
          body += '(?:.*/)?';
        } else {
          body += '.*';
        }
      } else {
        body += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      body += '[^/]';
      continue;
    }
    body += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  const prefix = anchored ? '^/' : source.startsWith('**/') ? '^' : '^(?:.*/)?';
  return new RegExp(`${prefix}${body}$`);
}

function compileGlobs(patterns: readonly string[]): RegExp[] {
  return patterns.map((pattern) => globToRegExp(pattern));
}

function matchesAnyGlob(
  filename: string,
  matchers: readonly RegExp[],
): boolean {
  const normalized = filename.replace(/\\/g, '/');
  return matchers.some((matcher) => matcher.test(normalized));
}

function memberName(member: any): string | undefined {
  if (!member || member.type !== 'MemberExpression') return undefined;
  const property = unwrapExpression(member.property);
  return propertyKeyName(property, Boolean(member.computed));
}

function coreImportedName(
  node: any,
  sourceCode: SourceCode,
): string | undefined {
  const ref = resolveImportedReference(node, sourceCode);
  if (!ref || ref.packageName !== CORE_PACKAGE) return undefined;
  return ref.importedName;
}

function isTableQueryReference(node: any, sourceCode: SourceCode): boolean {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === 'Identifier') {
    return (
      expr.name === 'tableQuery' ||
      coreImportedName(expr, sourceCode) === 'tableQuery'
    );
  }
  if (expr.type === 'MemberExpression') {
    return memberName(expr) === 'tableQuery';
  }
  return false;
}

function taggedTemplateApi(
  node: any,
  sourceCode: SourceCode,
  executorNames: readonly string[],
): string | undefined {
  const tag = unwrapExpression(node.tag);
  if (!tag) return undefined;

  if (tag.type === 'CallExpression') {
    const callee = unwrapExpression(tag.callee);
    return isTableQueryReference(callee, sourceCode) ? 'tableQuery' : undefined;
  }

  if (tag.type === 'Identifier') {
    const name: string | undefined =
      typeof tag.name === 'string' ? tag.name : undefined;
    const imported = coreImportedName(tag, sourceCode);
    if (name === 'tableQuery' || imported === 'tableQuery') {
      return 'tableQuery';
    }
    if (imported && executorNames.includes(imported)) return imported;
    if (name && executorNames.includes(name)) return name;
    return undefined;
  }

  if (tag.type === 'MemberExpression') {
    const name = memberName(tag);
    return name && executorNames.includes(name) ? name : undefined;
  }

  return undefined;
}

function isExecuteSqlCall(node: any, sourceCode: SourceCode): boolean {
  const callee = unwrapExpression(node.callee);
  if (!callee) return false;
  if (coreImportedName(callee, sourceCode) === 'executeSql') return true;
  if (callee.type === 'Identifier' && callee.name === 'executeSql') {
    return !findVariableForNode(sourceCode, callee, 'executeSql');
  }
  return false;
}

function isServerTimeTemplate(quasi: any): boolean {
  const expr = unwrapExpression(quasi);
  if (!expr || expr.type !== 'TemplateLiteral') return false;
  if (!Array.isArray(expr.expressions) || expr.expressions.length > 0) {
    return false;
  }
  const value = expr.quasis?.[0]?.value?.cooked ?? expr.quasis?.[0]?.value?.raw;
  return typeof value === 'string' && SERVER_TIME_SQL.test(value);
}

function findRawSqlDirective(
  sourceCode: SourceCode,
  node: any,
): { reason: string } | undefined {
  const line = node.loc?.start?.line;
  if (typeof line !== 'number') return undefined;
  for (const comment of sourceCode.getAllComments()) {
    if (comment.type !== 'Line') continue;
    if (comment.loc?.end?.line !== line - 1) continue;
    const text = comment.value.replace(/^\s+/, '');
    if (!text.startsWith(RAW_SQL_DIRECTIVE)) continue;
    return {
      reason: text.slice(RAW_SQL_DIRECTIVE.length).trim(),
    };
  }
  return undefined;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow raw SQL outside repository and persistence files, with an explicit opt-in reason comment',
      recommended: false,
    },
    schema: [
      {
        type: 'object',
        properties: {
          include: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            uniqueItems: true,
          },
          executorNames: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            uniqueItems: true,
          },
          allow: {
            type: 'object',
            properties: {
              files: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                uniqueItems: true,
              },
              tags: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                uniqueItems: true,
              },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      rawSql:
        "Do not execute raw SQL via '{{api}}' outside repository/persistence files; move it into a repository, use the query builder, or add '// ydb-orm-raw-sql: <reason>' on the line above. For server time use trx.serverTime() instead of 'SELECT CurrentUtcTimestamp()'.",
      missingReason:
        "The '// ydb-orm-raw-sql:' directive on the line above requires a non-empty reason.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const options = (context.options[0] ?? {}) as RawSqlOptions;
    const include = Array.isArray(options.include)
      ? compileGlobs(options.include)
      : compileGlobs(DEFAULT_INCLUDE);
    const allow = options.allow ?? {};
    const allowedFiles = Array.isArray(allow.files)
      ? compileGlobs(allow.files)
      : compileGlobs(DEFAULT_ALLOWED_FILES);
    const allowedTags = Array.isArray(allow.tags) ? allow.tags : [];
    const executorNames: readonly string[] = Array.isArray(
      options.executorNames,
    )
      ? options.executorNames
      : DEFAULT_EXECUTOR_NAMES;

    const filename = context.filename;
    if (
      !matchesAnyGlob(filename, include) ||
      matchesAnyGlob(filename, allowedFiles)
    ) {
      return {};
    }

    const reportIfFlagged = (node: any, api: string) => {
      if (allowedTags.includes(api)) return;
      const directive = findRawSqlDirective(sourceCode, node);
      if (directive) {
        if (directive.reason.length === 0) {
          context.report({ node, messageId: 'missingReason' });
        }
        return;
      }
      context.report({ node, messageId: 'rawSql', data: { api } });
    };

    return {
      TaggedTemplateExpression(node: any) {
        const api = taggedTemplateApi(node, sourceCode, executorNames);
        if (!api) return;
        if (isServerTimeTemplate(node.quasi)) return;
        reportIfFlagged(node, api);
      },
      CallExpression(node: any) {
        if (!isExecuteSqlCall(node, sourceCode)) return;
        reportIfFlagged(node, 'executeSql');
      },
    };
  },
};

export default rule;
