import type { Rule, SourceCode } from 'eslint';

import { CORE_PACKAGE, ENTITY_REQUIRED_DECORATORS } from '../constants.js';
import { resolveClassChain } from '../utils/inheritance.js';
import { findDecorators, getDecoratorRefs } from '../utils/imports.js';

const REQUIRED_NAMES: ReadonlySet<string> = new Set(ENTITY_REQUIRED_DECORATORS);

function collectCheckedDecorators(
  classNode: any,
  sourceCode: SourceCode,
): any[] {
  const refs = [];
  for (const ref of getDecoratorRefs(classNode, sourceCode)) {
    if (
      ref.packageName === CORE_PACKAGE &&
      REQUIRED_NAMES.has(ref.importedName)
    ) {
      refs.push(ref);
    }
  }
  const members: any[] = classNode?.body?.body ?? [];
  for (const member of members) {
    for (const ref of getDecoratorRefs(member, sourceCode)) {
      if (
        ref.packageName === CORE_PACKAGE &&
        REQUIRED_NAMES.has(ref.importedName)
      ) {
        refs.push(ref);
      }
    }
  }
  return refs;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require @YdbEntity() on classes that use entity, column, relation or lifecycle decorators',
      recommended: true,
    },
    schema: [],
    messages: {
      missingEntityDecorator:
        '@{{decorator}}() can only be used on a class decorated with @YdbEntity().',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    const visitClass = (node: any) => {
      const checked = collectCheckedDecorators(node, sourceCode);
      if (checked.length === 0) return;
      const chain = resolveClassChain(node, sourceCode);
      const hasEntity = chain.classes.some(
        (cls) =>
          findDecorators(cls, sourceCode, CORE_PACKAGE, ['YdbEntity']).length >
          0,
      );
      if (hasEntity || chain.hasUnknownBase) return;
      for (const ref of checked) {
        context.report({
          node: ref.decorator,
          messageId: 'missingEntityDecorator',
          data: { decorator: ref.importedName },
        });
      }
    };

    return {
      ClassDeclaration: visitClass,
      ClassExpression: visitClass,
    };
  },
};

export default rule;
