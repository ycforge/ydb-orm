import type { SourceCode } from 'eslint';

import { CORE_PACKAGE, NEST_PACKAGE } from '../constants.js';
import { unwrapExpression } from './ast.js';
import { findVariableForNode, resolveImportedReference } from './imports.js';

export type ClassNode = any;

export interface BaseResolution {
  kind: 'none' | 'class' | 'ydbBaseEntity' | 'unknown';
  classNode?: ClassNode;
}

export interface ClassChain {
  /** Self followed by same-file base classes, nearest first. */
  classes: ClassNode[];
  /** True when the chain reaches an imported/global/unresolvable base. */
  hasUnknownBase: boolean;
}

export function resolveDirectBase(
  classNode: ClassNode,
  sourceCode: SourceCode,
): BaseResolution {
  const superClass = classNode?.superClass;
  if (!superClass) return { kind: 'none' };
  const expr = unwrapExpression(superClass);
  if (!expr) return { kind: 'unknown' };

  if (expr.type === 'MemberExpression') {
    const ref = resolveImportedReference(expr, sourceCode);
    if (
      ref &&
      ref.packageName === CORE_PACKAGE &&
      ref.importedName === 'YdbBaseEntity'
    ) {
      return { kind: 'ydbBaseEntity' };
    }
    return { kind: 'unknown' };
  }

  if (expr.type !== 'Identifier') {
    return { kind: 'unknown' };
  }

  const variable = findVariableForNode(sourceCode, expr, expr.name);
  if (
    !variable ||
    !Array.isArray(variable.defs) ||
    variable.defs.length === 0
  ) {
    return { kind: 'unknown' };
  }

  const importDef = variable.defs.find(
    (def: any) => def.type === 'ImportBinding',
  );
  if (importDef) {
    const ref = resolveImportedReference(expr, sourceCode);
    if (
      ref &&
      ref.packageName === CORE_PACKAGE &&
      ref.importedName === 'YdbBaseEntity'
    ) {
      return { kind: 'ydbBaseEntity' };
    }
    return { kind: 'unknown' };
  }

  const classDef = variable.defs.find(
    (def: any) =>
      def.type === 'ClassName' &&
      (def.node?.type === 'ClassDeclaration' ||
        def.node?.type === 'ClassExpression'),
  );
  if (classDef) {
    return { kind: 'class', classNode: classDef.node };
  }

  const variableDef = variable.defs.find((def: any) => def.type === 'Variable');
  if (variableDef?.node?.type === 'VariableDeclarator') {
    const init = unwrapExpression(variableDef.node.init);
    if (init?.type === 'ClassExpression' || init?.type === 'ClassDeclaration') {
      return { kind: 'class', classNode: init };
    }
  }

  return { kind: 'unknown' };
}

export function resolveClassChain(
  classNode: ClassNode,
  sourceCode: SourceCode,
): ClassChain {
  const classes: ClassNode[] = [];
  const visited = new Set<ClassNode>();
  let current: ClassNode = classNode;
  let hasUnknownBase = false;

  while (current && !visited.has(current)) {
    visited.add(current);
    classes.push(current);
    const base = resolveDirectBase(current, sourceCode);
    if (base.kind === 'class') {
      current = base.classNode;
      continue;
    }
    if (base.kind === 'unknown') hasUnknownBase = true;
    current = undefined;
  }

  return { classes, hasUnknownBase };
}

export function findSameFileSubclasses(
  classNode: ClassNode,
  sourceCode: SourceCode,
): ClassNode[] {
  const subclasses: ClassNode[] = [];
  const visitorKeys = sourceCode.visitorKeys ?? {};
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (
      node !== classNode &&
      (node.type === 'ClassDeclaration' || node.type === 'ClassExpression')
    ) {
      const chain = resolveClassChain(node, sourceCode);
      if (chain.classes.slice(1).includes(classNode)) {
        subclasses.push(node);
      }
    }
    for (const key of visitorKeys[node.type] ?? []) {
      const child = node[key];
      if (child && typeof child === 'object') visit(child);
    }
  };
  visit(sourceCode.ast);
  return subclasses;
}

export function resolveTopicHost(
  classNode: ClassNode,
  sourceCode: SourceCode,
): { host: boolean; hostKnown: boolean } {
  const chain = resolveClassChain(classNode, sourceCode);
  for (const cls of chain.classes) {
    const superClass = cls?.superClass;
    if (!superClass) continue;
    const ref = resolveImportedReference(
      unwrapExpression(superClass),
      sourceCode,
    );
    if (
      ref &&
      ref.packageName === NEST_PACKAGE &&
      ref.importedName === 'YdbTopicConsumerHost'
    ) {
      return { host: true, hostKnown: true };
    }
  }
  return { host: false, hostKnown: !chain.hasUnknownBase };
}
