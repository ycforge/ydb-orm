import type { Rule } from 'eslint';

import { KNOWN_PACKAGES, PACKAGE_ALLOWED_SUBPATHS } from '../constants.js';
import { packageBaseForSource } from '../utils/imports.js';

interface AllowOption {
  allow?: string[];
}

function reportSpecifier(
  context: any,
  literalNode: any,
  specifier: string,
  allow: readonly string[],
): void {
  const packageName = packageBaseForSource(specifier);
  if (!packageName) return;
  const rest = specifier.slice(packageName.length);
  if (rest === '/internal' || rest.startsWith('/internal/')) {
    context.report({
      node: literalNode,
      messageId: 'internalSubpath',
      data: { specifier, packageName },
    });
    return;
  }
  if (allow.includes(specifier)) return;
  const allowedSubpaths = PACKAGE_ALLOWED_SUBPATHS[packageName] ?? [''];
  if (rest === '' || allowedSubpaths.includes(rest)) return;
  context.report({
    node: literalNode,
    messageId: 'nonPublicSubpath',
    data: { specifier, packageName },
  });
}

function literalSpecifier(node: any): string | undefined {
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  return undefined;
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow importing internal or non-public subpaths of ydb-orm packages',
      recommended: true,
    },
    schema: [
      {
        type: 'object',
        properties: {
          allow: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      internalSubpath:
        "'{{specifier}}' is internal API of '{{packageName}}' and must not be imported by applications.",
      nonPublicSubpath:
        "'{{specifier}}' is not a public entry point of '{{packageName}}'; import '{{packageName}}' instead.",
    },
  },
  create(context) {
    const options = (context.options[0] ?? {}) as AllowOption;
    const allow = Array.isArray(options.allow) ? options.allow : [];
    const visited = new Set<any>();

    const check = (literalNode: any) => {
      if (!literalNode || visited.has(literalNode)) return;
      const specifier = literalSpecifier(literalNode);
      if (specifier === undefined) return;
      visited.add(literalNode);
      if (
        !KNOWN_PACKAGES.some((pkg) => packageBaseForSource(specifier) === pkg)
      ) {
        return;
      }
      reportSpecifier(context, literalNode, specifier, allow);
    };

    const checkSource = (node: any) => {
      if (
        node &&
        (node.type === 'ImportDeclaration' ||
          node.type === 'ExportNamedDeclaration' ||
          node.type === 'ExportAllDeclaration')
      ) {
        check(node.source);
      }
    };

    return {
      ImportDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
      ImportExpression(node: any) {
        check(node.source);
      },
      TSExternalModuleReference(node: any) {
        check(node.expression);
      },
      CallExpression(node: any) {
        const callee = node.callee;
        if (
          callee?.type === 'Identifier' &&
          callee.name === 'require' &&
          node.arguments?.length >= 1
        ) {
          check(node.arguments[0]);
        }
      },
    };
  },
};

export default rule;
