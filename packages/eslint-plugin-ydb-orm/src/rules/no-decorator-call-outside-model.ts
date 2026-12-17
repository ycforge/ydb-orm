import type { Rule } from 'eslint';

import {
  CORE_DECORATORS,
  NEST_DECORATORS,
  NEST_PACKAGE,
} from '../constants.js';
import { isCoreSource } from '../utils/imports.js';
import {
  isDecoratorPosition,
  resolveImportedReference,
} from '../utils/imports.js';

const CORE_NAMES: ReadonlySet<string> = new Set(CORE_DECORATORS);
const NEST_NAMES: ReadonlySet<string> = new Set(NEST_DECORATORS);

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow calling ydb-orm decorators as plain functions outside decorator position',
      recommended: true,
    },
    schema: [],
    messages: {
      decoratorCallOutsideDecorator:
        "Decorator '{{name}}' from '{{packageName}}' must only be called in decorator position (@{{name}}(...)).",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      CallExpression(node: any) {
        const callee = node.callee;
        if (!callee) return;
        const ref = resolveImportedReference(callee, sourceCode);
        if (!ref) return;
        const isDecorator =
          (ref.packageName === '@ycforge/ydb-orm' &&
            isCoreSource(ref.source) &&
            CORE_NAMES.has(ref.importedName)) ||
          (ref.packageName === NEST_PACKAGE &&
            NEST_NAMES.has(ref.importedName));
        if (!isDecorator) return;
        if (isDecoratorPosition(node)) return;
        context.report({
          node: node,
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: ref.importedName, packageName: ref.packageName },
        });
      },
    };
  },
};

export default rule;
