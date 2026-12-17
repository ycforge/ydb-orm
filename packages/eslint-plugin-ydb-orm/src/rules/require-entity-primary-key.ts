import type { Rule, SourceCode } from 'eslint';

import { CORE_PACKAGE } from '../constants.js';
import {
  isBooleanLiteral,
  unwrapExpression,
  classNameOf,
} from '../utils/ast.js';
import { findObjectProperty } from '../utils/ast.js';
import { resolveClassChain } from '../utils/inheritance.js';
import { findDecorators, getDecoratorRefs } from '../utils/imports.js';

function isPrimaryRelationDecorator(ref: any): boolean {
  if (
    ref.packageName !== CORE_PACKAGE ||
    (ref.importedName !== 'ManyToOne' && ref.importedName !== 'YdbTenant')
  ) {
    return false;
  }
  const optionsArg = ref.args?.[1];
  if (!optionsArg) return false;
  const object = unwrapExpression(optionsArg);
  if (!object || object.type !== 'ObjectExpression') return false;
  const primary = findObjectProperty(object, 'primary');
  return Boolean(primary && isBooleanLiteral(primary.value, true));
}

function classHasLocalPrimaryKey(
  classNode: any,
  sourceCode: SourceCode,
): boolean {
  const members: any[] = classNode?.body?.body ?? [];
  for (const member of members) {
    if (!member || member.type !== 'PropertyDefinition') continue;
    const refs = getDecoratorRefs(member, sourceCode);
    if (
      refs.some(
        (ref) =>
          ref.packageName === CORE_PACKAGE &&
          ref.importedName === 'YdbPrimaryColumn',
      )
    ) {
      return true;
    }
    if (refs.some(isPrimaryRelationDecorator)) return true;
  }
  return false;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require an @YdbEntity class to declare a statically detectable primary key',
      recommended: true,
    },
    schema: [],
    messages: {
      missingPrimaryKey:
        "Entity '{{className}}' must declare a primary key via @YdbPrimaryColumn or a primary relation ({ primary: true }).",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    const visitClass = (node: any) => {
      const entityDecorators = findDecorators(node, sourceCode, CORE_PACKAGE, [
        'YdbEntity',
      ]);
      if (entityDecorators.length === 0) return;
      const chain = resolveClassChain(node, sourceCode);
      for (const cls of chain.classes) {
        if (classHasLocalPrimaryKey(cls, sourceCode)) return;
      }
      if (chain.hasUnknownBase) return;
      context.report({
        node: node.id ?? node,
        messageId: 'missingPrimaryKey',
        data: { className: classNameOf(node) },
      });
    };

    return {
      ClassDeclaration: visitClass,
      ClassExpression: visitClass,
    };
  },
};

export default rule;
