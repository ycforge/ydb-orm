import type { SourceCode } from 'eslint';

import { findVariableForNode } from './imports.js';

const TS_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
]);

/** Unwraps TypeScript type assertions, satisfies, non-null and parentheses. */
export function unwrapExpression(node: any): any {
  let current = node;
  let guard = 0;
  while (current && TS_WRAPPERS.has(current.type) && guard < 32) {
    current = current.expression;
    guard += 1;
  }
  return current;
}

export function staticString(node: any): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === 'Literal' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0) {
    const quasi = expr.quasis[0];
    if (!quasi) return '';
    const value = quasi.value?.cooked ?? quasi.value?.raw;
    return typeof value === 'string' ? value : '';
  }
  return undefined;
}

export function isBooleanLiteral(node: any, expected?: boolean): boolean {
  const expr = unwrapExpression(node);
  if (!expr || expr.type !== 'Literal' || typeof expr.value !== 'boolean') {
    return false;
  }
  return expected === undefined ? true : expr.value === expected;
}

export function isNullLiteral(node: any): boolean {
  const expr = unwrapExpression(node);
  return Boolean(expr && expr.type === 'Literal' && expr.value === null);
}

export function isUndefinedLiteral(node: any): boolean {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === 'Identifier' && expr.name === 'undefined') return true;
  if (
    expr.type === 'UnaryExpression' &&
    expr.operator === 'void' &&
    expr.argument?.type === 'Literal'
  ) {
    return true;
  }
  return false;
}

export function propertyKeyName(
  key: any,
  computed = false,
): string | undefined {
  if (!key) return undefined;
  if (!computed && key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') {
    return key.value;
  }
  return undefined;
}

/** Name of a class/method/property member key, including non-computed keys. */
export function memberKeyName(node: any): string | undefined {
  if (!node || !node.key) return undefined;
  const name = propertyKeyName(node.key, Boolean(node.computed));
  if (name !== undefined) return name;
  if (node.key.type === 'Identifier') return node.key.name;
  if (node.key.type === 'Literal') return String(node.key.value);
  return undefined;
}

export function classNameOf(classNode: any): string {
  if (classNode?.id?.type === 'Identifier') return classNode.id.name;
  const parent = classNode?.parent;
  if (
    parent?.type === 'VariableDeclarator' &&
    parent.id?.type === 'Identifier'
  ) {
    return parent.id.name;
  }
  if (
    parent?.type === 'AssignmentExpression' &&
    parent.left?.type === 'Identifier'
  ) {
    return parent.left.name;
  }
  return 'anonymous';
}

/**
 * Resolves a same-file `const` identifier to its initializer. Returns
 * undefined for imports, `let`/`var`, reassigned bindings and destructuring.
 */
export function resolveConstInit(node: any, sourceCode: SourceCode): any {
  const expr = unwrapExpression(node);
  if (!expr || expr.type !== 'Identifier') return undefined;
  const variable = findVariableForNode(sourceCode, expr, expr.name);
  if (
    !variable ||
    !Array.isArray(variable.defs) ||
    variable.defs.length !== 1
  ) {
    return undefined;
  }
  const def = variable.defs[0];
  if (def.type !== 'Variable') return undefined;
  const declaration = def.parent;
  if (!declaration || declaration.kind !== 'const') return undefined;
  const declarator = def.node;
  if (!declarator || declarator.type !== 'VariableDeclarator') return undefined;
  if (!declarator.init) return undefined;
  if (
    declarator.id?.type !== 'Identifier' ||
    declarator.id.name !== expr.name
  ) {
    return undefined;
  }
  const references: any[] = Array.isArray(variable.references)
    ? variable.references
    : [];
  const writeRefs = references.filter((ref) => !ref.isReadOnly?.());
  if (writeRefs.length > 1) return undefined;
  return declarator.init;
}

/**
 * Static string or a same-file const binding of one (up to 5 steps, cycle
 * safe).
 */
export function resolveStaticString(
  node: any,
  sourceCode: SourceCode,
  depth = 0,
  seen: Set<any> = new Set(),
): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  const direct = staticString(expr);
  if (direct !== undefined) return direct;
  if (expr.type !== 'Identifier') return undefined;
  if (depth >= 5) return undefined;
  if (seen.has(expr)) return undefined;
  seen.add(expr);
  const init = resolveConstInit(expr, sourceCode);
  if (!init) return undefined;
  return resolveStaticString(init, sourceCode, depth + 1, seen);
}

/**
 * Resolves a boolean flag from an object-literal options argument:
 * `args[index] = { [propName]: true | false }`. Returns undefined when the
 * argument, property or value is not statically known.
 */
export function resolveOptionsFlag(
  args: any[],
  index: number,
  propName: string,
): boolean | undefined {
  const arg = args?.[index];
  if (!arg) return undefined;
  const expr = unwrapExpression(arg);
  if (!expr || expr.type !== 'ObjectExpression') return undefined;
  let result: boolean | undefined;
  for (const property of expr.properties ?? []) {
    if (!property || property.type !== 'Property') continue;
    if (property.computed || property.kind !== 'init') continue;
    const key = propertyKeyName(property.key, false);
    if (key !== propName) continue;
    const value = unwrapExpression(property.value);
    if (value?.type === 'Literal' && typeof value.value === 'boolean') {
      result = value.value;
    }
  }
  return result;
}

export function findObjectProperty(objectExpression: any, name: string): any {
  if (!objectExpression || objectExpression.type !== 'ObjectExpression') {
    return undefined;
  }
  let found: any;
  for (const property of objectExpression.properties ?? []) {
    if (!property || property.type !== 'Property') continue;
    if (property.computed || property.kind !== 'init') continue;
    if (propertyKeyName(property.key, false) === name) found = property;
  }
  return found;
}
