import type { SourceCode } from 'eslint';

import { CORE_PACKAGE } from '../constants.js';
import {
  findObjectProperty,
  resolveConstInit,
  resolveOptionsFlag,
  resolveStaticString,
  staticString,
  unwrapExpression,
} from './ast.js';
import { resolveImportedReference } from './imports.js';

export interface TopicDescriptor {
  kind: 'raw' | 'typed';
  path?: string;
}

function resolveToObjectExpression(
  node: any,
  sourceCode: SourceCode,
  depth = 0,
): any {
  if (depth > 5) return undefined;
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === 'ObjectExpression') return expr;
  if (expr.type === 'Identifier') {
    const init = resolveConstInit(expr, sourceCode);
    if (!init) return undefined;
    return resolveToObjectExpression(init, sourceCode, depth + 1);
  }
  return undefined;
}

function resolveDefineTopicCall(
  expr: any,
  sourceCode: SourceCode,
): TopicDescriptor | undefined {
  const callee = unwrapExpression(expr.callee);
  const ref = resolveImportedReference(callee, sourceCode);
  if (
    !ref ||
    ref.packageName !== CORE_PACKAGE ||
    ref.importedName !== 'defineTopic'
  ) {
    return undefined;
  }
  const arg = expr.arguments?.[0];
  if (!arg) return { kind: 'typed' };
  const object = resolveToObjectExpression(arg, sourceCode);
  if (!object) return { kind: 'typed' };
  const pathProperty = findObjectProperty(object, 'path');
  if (!pathProperty) return { kind: 'typed' };
  const path = resolveStaticString(pathProperty.value, sourceCode);
  return path !== undefined ? { kind: 'typed', path } : { kind: 'typed' };
}

export function resolveTopicDescriptor(
  node: any,
  sourceCode: SourceCode,
  depth = 0,
  seen: Set<any> = new Set(),
): TopicDescriptor | undefined {
  if (depth > 8) return undefined;
  const expr = unwrapExpression(node);
  if (!expr) return undefined;

  const literal = staticString(expr);
  if (literal !== undefined) return { kind: 'raw', path: literal };

  if (expr.type === 'Identifier') {
    if (seen.has(expr)) return undefined;
    seen.add(expr);
    const init = resolveConstInit(expr, sourceCode);
    if (!init) return undefined;
    return resolveTopicDescriptor(init, sourceCode, depth + 1, seen);
  }

  if (expr.type === 'CallExpression') {
    return resolveDefineTopicCall(expr, sourceCode);
  }

  if (expr.type === 'ObjectExpression') {
    const pathProperty = findObjectProperty(expr, 'path');
    if (!pathProperty) return { kind: 'typed' };
    const path = resolveStaticString(pathProperty.value, sourceCode);
    return path !== undefined ? { kind: 'typed', path } : { kind: 'typed' };
  }

  return undefined;
}

export function resolveTopicPath(
  node: any,
  sourceCode: SourceCode,
): string | undefined {
  return resolveTopicDescriptor(node, sourceCode)?.path;
}

function resolveConstExpression(
  node: any,
  sourceCode: SourceCode,
  depth = 0,
  seen: Set<any> = new Set(),
): any {
  let expr = unwrapExpression(node);
  while (expr && expr.type === 'Identifier' && depth < 5) {
    if (seen.has(expr)) break;
    seen.add(expr);
    const init = resolveConstInit(expr, sourceCode);
    if (!init) break;
    expr = unwrapExpression(init);
    depth += 1;
  }
  return expr;
}

export type ConsumerTopicMode =
  | { kind: 'unknown'; raw?: boolean }
  | { kind: 'empty' }
  | { kind: 'single'; raw?: boolean; path?: string }
  | {
      kind: 'multi';
      paths: Array<string | undefined>;
      topics: string[];
      allKnown: boolean;
    };

export function parseConsumerTopics(
  args: any[],
  sourceCode: SourceCode,
): ConsumerTopicMode {
  const firstArg = args?.[0];
  const rawOption = resolveOptionsFlag(args, 1, 'raw');
  if (!firstArg) return { kind: 'unknown', raw: rawOption };
  const expr = resolveConstExpression(firstArg, sourceCode);
  if (!expr) return { kind: 'unknown', raw: rawOption };

  if (expr.type === 'ArrayExpression') {
    const elements: any[] = expr.elements ?? [];
    if (elements.some((element) => element?.type === 'SpreadElement')) {
      return { kind: 'unknown', raw: rawOption };
    }
    if (elements.length === 0) return { kind: 'empty' };
    if (elements.length === 1) {
      const descriptor = resolveTopicDescriptor(elements[0], sourceCode);
      const raw =
        rawOption !== undefined
          ? rawOption
          : descriptor
            ? descriptor.kind === 'raw'
            : undefined;
      return {
        kind: 'single',
        raw,
        path: descriptor?.path,
      };
    }
    const descriptors = elements.map((element) =>
      resolveTopicDescriptor(element, sourceCode),
    );
    const paths = descriptors.map((descriptor) => descriptor?.path);
    const allKnown = paths.every((path) => path !== undefined);
    const topics = paths.filter((path): path is string => path !== undefined);
    return { kind: 'multi', paths, topics, allKnown };
  }

  const descriptor = resolveTopicDescriptor(expr, sourceCode);
  if (!descriptor) return { kind: 'unknown', raw: rawOption };
  const raw =
    rawOption !== undefined
      ? rawOption
      : descriptor.kind === 'raw'
        ? true
        : false;
  return { kind: 'single', raw, path: descriptor.path };
}
