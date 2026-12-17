import type { Rule, SourceCode } from 'eslint';

import { CORE_PACKAGE, DEFAULT_EXECUTOR_NAMES } from '../constants.js';
import {
  propertyKeyName,
  resolveConstInit,
  staticString,
  unwrapExpression,
} from '../utils/ast.js';
import { resolveImportedReference } from '../utils/imports.js';

interface SqlIssue {
  messageId: 'sqlInterpolation' | 'sqlConcatenation';
  node: any;
}

function isQuoteIdentifierCall(node: any, sourceCode: SourceCode): boolean {
  const expr = unwrapExpression(node);
  if (!expr || expr.type !== 'CallExpression') return false;
  const ref = resolveImportedReference(
    unwrapExpression(expr.callee),
    sourceCode,
  );
  return (
    Boolean(ref) &&
    ref!.packageName === CORE_PACKAGE &&
    ref!.importedName === 'quoteIdentifier'
  );
}

function flattenPlusOperands(node: any): any[] {
  const expr = unwrapExpression(node);
  if (expr && expr.type === 'BinaryExpression' && expr.operator === '+') {
    return [
      ...flattenPlusOperands(expr.left),
      ...flattenPlusOperands(expr.right),
    ];
  }
  return [expr];
}

function isStaticSqlOperand(node: any, sourceCode: SourceCode): boolean {
  return (
    staticString(node) !== undefined || isQuoteIdentifierCall(node, sourceCode)
  );
}

function collectSqlIssues(
  node: any,
  sourceCode: SourceCode,
  depth = 0,
  seen: Set<any> = new Set(),
): SqlIssue[] {
  const expr = unwrapExpression(node);
  if (!expr) return [];

  if (expr.type === 'TemplateLiteral') {
    if (!Array.isArray(expr.expressions) || expr.expressions.length === 0) {
      return [];
    }
    const issues: SqlIssue[] = [];
    for (const expression of expr.expressions) {
      if (isQuoteIdentifierCall(expression, sourceCode)) continue;
      issues.push({
        messageId: 'sqlInterpolation',
        node: unwrapExpression(expression) ?? expression,
      });
    }
    return issues;
  }

  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    const operands = flattenPlusOperands(expr);
    if (operands.every((operand) => isStaticSqlOperand(operand, sourceCode))) {
      return [];
    }
    return [{ messageId: 'sqlConcatenation', node: expr }];
  }

  if (expr.type === 'Identifier') {
    if (depth >= 5 || seen.has(expr)) return [];
    seen.add(expr);
    const init = resolveConstInit(expr, sourceCode);
    if (!init) return [];
    return collectSqlIssues(init, sourceCode, depth + 1, seen).map((issue) => ({
      ...issue,
      node: expr,
    }));
  }

  return [];
}

interface SqlOptions {
  executorNames?: string[];
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow interpolating values or concatenating strings in SQL passed to raw-SQL ydb-orm APIs',
      recommended: true,
    },
    schema: [
      {
        type: 'object',
        properties: {
          executorNames: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      sqlInterpolation:
        "Do not interpolate values into SQL passed to '{{api}}'; use bound parameters (executor`...` with expressions or query.parameter) or quoteIdentifier() for identifiers.",
      sqlConcatenation:
        "Do not build SQL for '{{api}}' by string concatenation; use bound parameters or quoteIdentifier() for identifiers.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const options = (context.options[0] ?? {}) as SqlOptions;
    const executorNames = Array.isArray(options.executorNames)
      ? options.executorNames
      : [...DEFAULT_EXECUTOR_NAMES];

    const reportIssues = (issues: SqlIssue[], api: string) => {
      for (const issue of issues) {
        context.report({
          node: issue.node,
          messageId: issue.messageId,
          data: { api },
        });
      }
    };

    return {
      CallExpression(node: any) {
        const callee = unwrapExpression(node.callee);
        if (!callee) return;
        const args: any[] = Array.isArray(node.arguments) ? node.arguments : [];

        const imported = resolveImportedReference(callee, sourceCode);
        let api: string | undefined;
        let sqlArg: any;
        if (
          imported &&
          imported.packageName === CORE_PACKAGE &&
          imported.importedName === 'executeSql'
        ) {
          api = 'executeSql';
          sqlArg = args[1];
        } else if (
          imported &&
          imported.packageName === CORE_PACKAGE &&
          imported.importedName === 'ddl'
        ) {
          api = 'ddl';
          sqlArg = args[0];
        } else if (callee.type === 'Identifier') {
          if (executorNames.includes(callee.name)) {
            api = callee.name;
            sqlArg = args[0];
          }
        } else if (callee.type === 'MemberExpression') {
          const name = callee.computed
            ? propertyKeyName(callee.property, true)
            : propertyKeyName(callee.property, false);
          if (name && executorNames.includes(name)) {
            api = name;
            sqlArg = args[0];
          }
        }

        if (!api || !sqlArg) return;
        const issues = collectSqlIssues(sqlArg, sourceCode);
        reportIssues(issues, api);
      },
    };
  },
};

export default rule;
