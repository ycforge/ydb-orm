import type { Rule } from 'eslint';

import { COLUMN_TYPES, CORE_PACKAGE, TENANT_PK_TYPES } from '../constants.js';
import { staticString } from '../utils/ast.js';
import { resolveDecorator } from '../utils/imports.js';

const COLUMN_DECORATORS = ['YdbColumn', 'YdbPrimaryColumn'] as const;

function allowedTypesFor(decoratorName: string): readonly string[] {
  if (decoratorName === 'YdbExtendedTenantPK') return TENANT_PK_TYPES;
  return COLUMN_TYPES;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require @YdbColumn/@YdbPrimaryColumn/@YdbExtendedTenantPK type arguments to be supported string literals',
      recommended: true,
    },
    schema: [],
    messages: {
      nonLiteralType: '@{{decorator}}() column type must be a string literal.',
      invalidType:
        "@{{decorator}}() column type '{{type}}' is not supported; expected one of: {{allowed}}.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Decorator(node: any) {
        const ref = resolveDecorator(node, sourceCode);
        if (!ref || ref.packageName !== CORE_PACKAGE) return;
        if (
          !COLUMN_DECORATORS.includes(
            ref.importedName as (typeof COLUMN_DECORATORS)[number],
          ) &&
          ref.importedName !== 'YdbExtendedTenantPK'
        ) {
          return;
        }
        const decorator = ref.importedName;
        if (!ref.call) {
          context.report({
            node: node,
            messageId: 'nonLiteralType',
            data: { decorator },
          });
          return;
        }
        const type = staticString(ref.args[0]);
        if (type === undefined) {
          context.report({
            node: ref.call,
            messageId: 'nonLiteralType',
            data: { decorator },
          });
          return;
        }
        const allowed = allowedTypesFor(decorator);
        if (!allowed.includes(type)) {
          context.report({
            node: ref.call,
            messageId: 'invalidType',
            data: {
              decorator,
              type,
              allowed: allowed.join(', '),
            },
          });
        }
      },
    };
  },
};

export default rule;
