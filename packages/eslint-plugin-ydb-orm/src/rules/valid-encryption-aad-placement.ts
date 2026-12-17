import type { Rule, SourceCode } from 'eslint';

import { AAD_UNSAFE_TYPES, CORE_PACKAGE } from '../constants.js';
import { memberKeyName, staticString } from '../utils/ast.js';
import { resolveClassChain } from '../utils/inheritance.js';
import { findDecorators, getDecoratorRefs } from '../utils/imports.js';

function propertiesOnClass(
  classNode: any,
  propertyName: string | undefined,
): any[] {
  if (propertyName === undefined) return [];
  const body: any[] = classNode?.body?.body ?? [];
  return body.filter(
    (member) =>
      member?.type === 'PropertyDefinition' &&
      memberKeyName(member) === propertyName,
  );
}

function propertyHasDecorator(
  property: any,
  sourceCode: SourceCode,
  names: readonly string[],
): boolean {
  return findDecorators(property, sourceCode, CORE_PACKAGE, names).length > 0;
}

function localLiteralColumnTypes(
  property: any,
  sourceCode: SourceCode,
): string[] {
  const types: string[] = [];
  for (const ref of getDecoratorRefs(property, sourceCode)) {
    if (
      ref.packageName !== CORE_PACKAGE ||
      (ref.importedName !== 'YdbColumn' &&
        ref.importedName !== 'YdbPrimaryColumn')
    ) {
      continue;
    }
    const type = staticString(ref.args[0]);
    if (type !== undefined) types.push(type);
  }
  return types;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '@YdbSecurityAAD() must be placed on a scalar primary-key column',
      recommended: true,
    },
    schema: [],
    messages: {
      mustBePrimaryKey:
        "@YdbSecurityAAD() property '{{property}}' must be a primary key column (@YdbPrimaryColumn).",
      unsafeType:
        "@YdbSecurityAAD() property '{{property}}' has type {{type}}, which cannot be used as AAD; use a scalar type.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      PropertyDefinition(node: any) {
        const classBody = node.parent;
        const classNode = classBody?.parent;
        if (
          classBody?.type !== 'ClassBody' ||
          (classNode?.type !== 'ClassDeclaration' &&
            classNode?.type !== 'ClassExpression')
        ) {
          return;
        }
        const aadRefs = findDecorators(node, sourceCode, CORE_PACKAGE, [
          'YdbSecurityAAD',
        ]);
        if (aadRefs.length === 0) return;
        const propertyName = memberKeyName(node);
        const reportNode = aadRefs[0].decorator;

        const chain = resolveClassChain(classNode, sourceCode);
        const localPrimaryKey = propertyHasDecorator(node, sourceCode, [
          'YdbPrimaryColumn',
        ]);
        const inheritedPrimaryKey = chain.classes
          .slice(1)
          .some((cls) =>
            propertiesOnClass(cls, propertyName).some((property) =>
              propertyHasDecorator(property, sourceCode, ['YdbPrimaryColumn']),
            ),
          );

        if (!localPrimaryKey && !inheritedPrimaryKey && !chain.hasUnknownBase) {
          context.report({
            node: reportNode,
            messageId: 'mustBePrimaryKey',
            data: { property: propertyName ?? '<property>' },
          });
        }

        const unsafeType = localLiteralColumnTypes(node, sourceCode).find(
          (type) => (AAD_UNSAFE_TYPES as readonly string[]).includes(type),
        );
        if (unsafeType) {
          context.report({
            node: reportNode,
            messageId: 'unsafeType',
            data: {
              property: propertyName ?? '<property>',
              type: unsafeType,
            },
          });
        }
      },
    };
  },
};

export default rule;
