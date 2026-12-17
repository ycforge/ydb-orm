import type { Rule, SourceCode } from 'eslint';

import {
  BLIND_INDEX_UNSUPPORTED_COLUMN_TYPES,
  CORE_PACKAGE,
  ENCRYPTED_OPTION_NAMES,
} from '../constants.js';
import {
  isNullLiteral,
  propertyKeyName,
  staticString,
  unwrapExpression,
} from '../utils/ast.js';
import { getDecoratorRefs, resolveDecorator } from '../utils/imports.js';

const ALLOWED_OPTIONS: ReadonlySet<string> = new Set(ENCRYPTED_OPTION_NAMES);

function unsupportedColumnType(
  parent: any,
  sourceCode: SourceCode,
): string | undefined {
  if (!parent || parent.type !== 'PropertyDefinition') return undefined;
  for (const ref of getDecoratorRefs(parent, sourceCode)) {
    if (ref.packageName !== CORE_PACKAGE || ref.importedName !== 'YdbColumn') {
      continue;
    }
    const type = staticString(ref.args[0]);
    if (
      type !== undefined &&
      (BLIND_INDEX_UNSUPPORTED_COLUMN_TYPES as readonly string[]).includes(type)
    ) {
      return type;
    }
  }
  return undefined;
}

interface LiteralValue {
  isLiteral: boolean;
  value?: unknown;
}

function literalOf(node: any): LiteralValue {
  const expr = unwrapExpression(node);
  if (!expr) return { isLiteral: false };
  if (expr.type === 'Literal') {
    return { isLiteral: true, value: expr.value };
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0) {
    return { isLiteral: true, value: staticString(expr) };
  }
  return { isLiteral: false };
}

function isPrimitiveOptionsArg(expr: any): boolean {
  if (!expr) return false;
  if (expr.type === 'Literal') {
    const kind = typeof expr.value;
    return kind === 'string' || kind === 'number' || kind === 'boolean';
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0) {
    return true;
  }
  return false;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Validate statically checkable @YdbEncrypted() options and blind index usage',
      recommended: true,
    },
    schema: [],
    messages: {
      unknownOption:
        "@YdbEncrypted() option '{{option}}' is not supported; allowed options are: blindIndex, aadOverride, lazy.",
      invalidOptionType:
        "@YdbEncrypted() option '{{option}}' has an invalid literal type; expected {{expected}}.",
      invalidOptionsArg: '@YdbEncrypted() options must be an object literal.',
      blindIndexUnsupportedType:
        "@YdbEncrypted() option 'blindIndex' cannot be enabled on a '{{type}}' column; blind index hashes scalar plaintext only.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Decorator(node: any) {
        const ref = resolveDecorator(node, sourceCode);
        if (
          !ref ||
          ref.packageName !== CORE_PACKAGE ||
          ref.importedName !== 'YdbEncrypted'
        ) {
          return;
        }
        if (!ref.call) return;
        const arg = ref.args[0];
        if (!arg) return;
        const expr = unwrapExpression(arg);
        if (!expr || isNullLiteral(expr)) return;

        if (isPrimitiveOptionsArg(expr)) {
          context.report({
            node: expr,
            messageId: 'invalidOptionsArg',
          });
          return;
        }

        if (expr.type !== 'ObjectExpression') return;

        const columnUnsupportedType = unsupportedColumnType(
          node.parent,
          sourceCode,
        );

        for (const property of expr.properties ?? []) {
          if (!property || property.type !== 'Property') continue;
          if (property.computed) continue;
          const optionName = propertyKeyName(property.key, false);
          if (optionName === undefined) continue;
          if (!ALLOWED_OPTIONS.has(optionName)) {
            context.report({
              node: property,
              messageId: 'unknownOption',
              data: { option: optionName },
            });
            continue;
          }

          const literal = literalOf(property.value);
          if (optionName === 'aadOverride') {
            if (literal.isLiteral && typeof literal.value !== 'string') {
              context.report({
                node: property,
                messageId: 'invalidOptionType',
                data: { option: optionName, expected: 'string' },
              });
            }
            continue;
          }

          if (literal.isLiteral && typeof literal.value !== 'boolean') {
            context.report({
              node: property,
              messageId: 'invalidOptionType',
              data: { option: optionName, expected: 'boolean' },
            });
            continue;
          }

          if (
            optionName === 'blindIndex' &&
            literal.isLiteral &&
            literal.value === true &&
            columnUnsupportedType !== undefined
          ) {
            context.report({
              node: property,
              messageId: 'blindIndexUnsupportedType',
              data: { type: columnUnsupportedType },
            });
          }
        }
      },
    };
  },
};

export default rule;
