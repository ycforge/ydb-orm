import type { Rule } from 'eslint';

import {
  CORE_PACKAGE,
  MAX_TABLE_NAME_LENGTH,
  TABLE_NAME_PATTERN,
} from '../constants.js';
import { staticString } from '../utils/ast.js';
import { resolveDecorator } from '../utils/imports.js';

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '@YdbEntity() table name must be a string literal matching /^[a-zA-Z_][a-zA-Z0-9_]*$/ and at most 255 characters',
      recommended: true,
    },
    schema: [],
    messages: {
      nonLiteralName: '@YdbEntity() table name must be a string literal.',
      invalidName:
        "@YdbEntity() table name '{{name}}' must match /^[a-zA-Z_][a-zA-Z0-9_]*$/ and be at most 255 characters long.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Decorator(node: any) {
        const ref = resolveDecorator(node, sourceCode);
        if (!ref) return;
        if (
          ref.packageName !== CORE_PACKAGE ||
          ref.importedName !== 'YdbEntity'
        ) {
          return;
        }
        if (!ref.call) {
          context.report({
            node: node,
            messageId: 'nonLiteralName',
          });
          return;
        }
        const name = staticString(ref.args[0]);
        if (name === undefined) {
          context.report({
            node: ref.call,
            messageId: 'nonLiteralName',
          });
          return;
        }
        if (
          name.length === 0 ||
          name.length > MAX_TABLE_NAME_LENGTH ||
          !TABLE_NAME_PATTERN.test(name)
        ) {
          context.report({
            node: ref.call,
            messageId: 'invalidName',
            data: { name },
          });
        }
      },
    };
  },
};

export default rule;
