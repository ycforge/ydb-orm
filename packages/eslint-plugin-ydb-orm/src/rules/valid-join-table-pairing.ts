import type { Rule } from 'eslint';

import { CORE_PACKAGE, RELATION_DECORATORS } from '../constants.js';
import { memberKeyName } from '../utils/ast.js';
import { resolveClassChain } from '../utils/inheritance.js';
import { getDecoratorRefs } from '../utils/imports.js';

const RELATION_NAMES: ReadonlySet<string> = new Set(RELATION_DECORATORS);

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        '@JoinTable() must pair with a single @ManyToMany() relation decorator on the property',
      recommended: true,
    },
    schema: [],
    messages: {
      joinTableWithoutManyToMany:
        "@JoinTable() property '{{property}}' must also be decorated with @ManyToMany().",
      duplicateJoinTable:
        "Property '{{property}}' has more than one @JoinTable() decorator.",
      conflictingRelationDecorators:
        "Property '{{property}}' combines multiple relation decorators ({{relations}}); apply exactly one relation decorator.",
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
        const refs = getDecoratorRefs(node, sourceCode).filter(
          (ref) => ref.packageName === CORE_PACKAGE,
        );
        const joinTables = refs.filter(
          (ref) => ref.importedName === 'JoinTable',
        );
        if (joinTables.length === 0) return;
        const propertyName = memberKeyName(node) ?? '<property>';
        const relationRefs = refs.filter((ref) =>
          RELATION_NAMES.has(ref.importedName),
        );

        for (const duplicate of joinTables.slice(1)) {
          context.report({
            node: duplicate.decorator,
            messageId: 'duplicateJoinTable',
            data: { property: propertyName },
          });
        }

        if (relationRefs.length > 1) {
          context.report({
            node: node,
            messageId: 'conflictingRelationDecorators',
            data: {
              property: propertyName,
              relations: relationRefs.map((ref) => ref.importedName).join(', '),
            },
          });
        }

        const hasManyToMany = relationRefs.some(
          (ref) => ref.importedName === 'ManyToMany',
        );
        if (!hasManyToMany) {
          const chain = resolveClassChain(classNode, sourceCode);
          if (!chain.hasUnknownBase) {
            context.report({
              node: joinTables[0].decorator,
              messageId: 'joinTableWithoutManyToMany',
              data: { property: propertyName },
            });
          }
        }
      },
    };
  },
};

export default rule;
