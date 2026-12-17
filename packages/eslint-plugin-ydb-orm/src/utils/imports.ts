import type { SourceCode } from 'eslint';

import { CORE_PACKAGE, KNOWN_PACKAGES, NEST_PACKAGE } from '../constants.js';
import { unwrapExpression } from './ast.js';

export interface ImportedReference {
  /** Exported name of the symbol (e.g. YdbEntity). */
  importedName: string;
  /** Full module specifier as written in the import. */
  source: string;
  /** Base package name (e.g. @ycforge/ydb-orm). */
  packageName: string;
}

export interface DecoratorRef extends ImportedReference {
  decorator: any;
  expression: any;
  call: any;
  args: any[];
}

export function packageBaseForSource(source: string): string | undefined {
  for (const pkg of KNOWN_PACKAGES) {
    if (source === pkg || source.startsWith(`${pkg}/`)) return pkg;
  }
  return undefined;
}

export function isCoreSource(source: string): boolean {
  return source === CORE_PACKAGE || source.startsWith(`${CORE_PACKAGE}/`);
}

export function isNestSource(source: string): boolean {
  return source === NEST_PACKAGE || source.startsWith(`${NEST_PACKAGE}/`);
}

/**
 * Finds the scope variable bound to `name` starting from the scope of `node`.
 * Returns undefined when the identifier is not resolved by the scope manager.
 */
export function findVariableForNode(
  sourceCode: SourceCode,
  node: any,
  name: string,
): any {
  let scope: any = sourceCode.getScope(node);
  while (scope) {
    const variable = scope.set?.get(name);
    if (variable) return variable;
    scope = scope.upper;
  }
  return undefined;
}

function importBindingOf(variable: any): any {
  if (!variable || !Array.isArray(variable.defs)) return undefined;
  return variable.defs.find((def: any) => def.type === 'ImportBinding');
}

function sourceOfImportDef(def: any): string | undefined {
  const parent = def.parent ?? def.node?.parent;
  const source = parent?.source?.value;
  return typeof source === 'string' ? source : undefined;
}

function importedNameOfSpecifier(specifier: any): string | undefined {
  if (!specifier) return undefined;
  if (specifier.type === 'ImportNamespaceSpecifier') return undefined;
  if (specifier.type === 'ImportDefaultSpecifier') return 'default';
  if (specifier.type === 'ImportSpecifier') {
    const imported = specifier.imported;
    if (!imported) return undefined;
    if (imported.type === 'Identifier') return imported.name;
    if (imported.type === 'Literal' && typeof imported.value === 'string') {
      return imported.value;
    }
  }
  return undefined;
}

function resolveNamespaceIdentifier(
  node: any,
  sourceCode: SourceCode,
): { source: string; packageName: string } | null {
  if (!node || node.type !== 'Identifier') return null;
  const variable = findVariableForNode(sourceCode, node, node.name);
  if (!variable) return null;
  const importDef = importBindingOf(variable);
  if (!importDef) return null;
  if (importDef.node?.type !== 'ImportNamespaceSpecifier') return null;
  const source = sourceOfImportDef(importDef);
  if (!source) return null;
  const packageName = packageBaseForSource(source);
  if (!packageName) return null;
  return { source, packageName };
}

/**
 * Resolves an identifier or a namespace member (`ns.YdbEntity`) to a known
 * package import. Shadowed bindings and non-imported objects do not resolve.
 */
export function resolveImportedReference(
  node: any,
  sourceCode: SourceCode,
): ImportedReference | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;

  if (expr.type === 'Identifier') {
    const variable = findVariableForNode(sourceCode, expr, expr.name);
    if (!variable) return null;
    const importDef = importBindingOf(variable);
    if (!importDef) return null;
    if (importDef.node?.type !== 'ImportSpecifier') return null;
    const source = sourceOfImportDef(importDef);
    if (!source) return null;
    const packageName = packageBaseForSource(source);
    if (!packageName) return null;
    const importedName = importedNameOfSpecifier(importDef.node);
    if (!importedName) return null;
    return { importedName, source, packageName };
  }

  if (expr.type === 'MemberExpression') {
    const object = unwrapExpression(expr.object);
    const namespace = resolveNamespaceIdentifier(object, sourceCode);
    if (!namespace) return null;
    let propertyName: string | undefined;
    if (!expr.computed && expr.property?.type === 'Identifier') {
      propertyName = expr.property.name;
    } else if (
      expr.computed &&
      expr.property?.type === 'Literal' &&
      typeof expr.property.value === 'string'
    ) {
      propertyName = expr.property.value;
    }
    if (!propertyName) return null;
    return {
      importedName: propertyName,
      source: namespace.source,
      packageName: namespace.packageName,
    };
  }

  return null;
}

export function resolveDecorator(
  decorator: any,
  sourceCode: SourceCode,
): DecoratorRef | null {
  if (!decorator) return null;
  const expression = unwrapExpression(decorator.expression);
  if (!expression) return null;
  if (expression.type === 'CallExpression') {
    const callee = unwrapExpression(expression.callee);
    const ref = resolveImportedReference(callee, sourceCode);
    if (!ref) return null;
    return {
      ...ref,
      decorator,
      expression,
      call: expression,
      args: Array.isArray(expression.arguments) ? expression.arguments : [],
    };
  }
  const ref = resolveImportedReference(expression, sourceCode);
  if (!ref) return null;
  return {
    ...ref,
    decorator,
    expression,
    call: null,
    args: [],
  };
}

export function getDecoratorRefs(
  node: any,
  sourceCode: SourceCode,
): DecoratorRef[] {
  const decorators: any[] = Array.isArray(node?.decorators)
    ? node.decorators
    : [];
  const refs: DecoratorRef[] = [];
  for (const decorator of decorators) {
    const ref = resolveDecorator(decorator, sourceCode);
    if (ref) refs.push(ref);
  }
  return refs;
}

export function findDecorators(
  node: any,
  sourceCode: SourceCode,
  packageName: string,
  names: readonly string[],
): DecoratorRef[] {
  return getDecoratorRefs(node, sourceCode).filter(
    (ref) =>
      ref.packageName === packageName && names.includes(ref.importedName),
  );
}

/**
 * True when the call expression is directly the expression of a Decorator node
 * (optionally wrapped in ChainExpression/ParenthesizedExpression).
 */
export function isDecoratorPosition(node: any): boolean {
  let current = node;
  while (current && current.parent) {
    const parent = current.parent;
    if (
      parent.type === 'ChainExpression' ||
      parent.type === 'ParenthesizedExpression'
    ) {
      current = parent;
      continue;
    }
    return parent.type === 'Decorator' && parent.expression === current;
  }
  return false;
}
