import type { Rule, SourceCode } from 'eslint';

import { CORE_PACKAGE } from '../constants.js';
import { memberKeyName } from '../utils/ast.js';
import { resolveClassChain } from '../utils/inheritance.js';
import { findDecorators } from '../utils/imports.js';

function hasNamedPrimaryKeyInBase(
  chain: any,
  propertyName: string | undefined,
  sourceCode: SourceCode,
): boolean {
  if (propertyName === undefined) return false;
  for (const cls of chain.classes.slice(1)) {
    const members: any[] = cls?.body?.body ?? [];
    for (const member of members) {
      if (
        member?.type !== 'PropertyDefinition' ||
        memberKeyName(member) !== propertyName
      ) {
        continue;
      }
      if (
        findDecorators(member, sourceCode, CORE_PACKAGE, ['YdbPrimaryColumn'])
          .length > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '@YdbEncrypted() cannot be combined with a primary key, @YdbSecurityAAD() or @YdbJson()',
      recommended: true,
    },
    schema: [],
    messages: {
      encryptedPrimaryKey:
        "@YdbEncrypted() property '{{property}}' cannot be a primary key column.",
      encryptedAadConflict:
        "@YdbEncrypted() property '{{property}}' cannot also be marked with @YdbSecurityAAD().",
      encryptedJsonConflict:
        "@YdbEncrypted() property '{{property}}' cannot be combined with @YdbJson().",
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
        const encryptedRefs = findDecorators(node, sourceCode, CORE_PACKAGE, [
          'YdbEncrypted',
        ]);
        if (encryptedRefs.length === 0) return;
        const reportNode = encryptedRefs[0].decorator;
        const propertyName = memberKeyName(node) ?? '<property>';
        const chain = resolveClassChain(classNode, sourceCode);

        const localPrimaryKey =
          findDecorators(node, sourceCode, CORE_PACKAGE, ['YdbPrimaryColumn'])
            .length > 0;
        const inheritedPrimaryKey = hasNamedPrimaryKeyInBase(
          chain,
          memberKeyName(node),
          sourceCode,
        );
        if (localPrimaryKey || inheritedPrimaryKey) {
          context.report({
            node: reportNode,
            messageId: 'encryptedPrimaryKey',
            data: { property: propertyName },
          });
        }

        if (
          findDecorators(node, sourceCode, CORE_PACKAGE, ['YdbSecurityAAD'])
            .length > 0
        ) {
          context.report({
            node: reportNode,
            messageId: 'encryptedAadConflict',
            data: { property: propertyName },
          });
        }

        if (
          findDecorators(node, sourceCode, CORE_PACKAGE, ['YdbJson']).length > 0
        ) {
          context.report({
            node: reportNode,
            messageId: 'encryptedJsonConflict',
            data: { property: propertyName },
          });
        }
      },
    };
  },
};

export default rule;
