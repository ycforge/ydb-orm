import type { Rule, SourceCode } from 'eslint';

import { NEST_PACKAGE } from '../constants.js';
import {
  classNameOf,
  isUndefinedLiteral,
  memberKeyName,
} from '../utils/ast.js';
import {
  findSameFileSubclasses,
  resolveClassChain,
  resolveTopicHost,
} from '../utils/inheritance.js';
import { findDecorators, getDecoratorRefs } from '../utils/imports.js';
import { parseConsumerTopics, resolveTopicPath } from '../utils/topics.js';

const HANDLER_DECORATORS = ['OnTopicMessage', 'OnTopicBatch'] as const;

interface HandlerEntry {
  methodName: string;
  decorator: any;
  args: any[];
  name: string;
}

function collectHandlerEntries(
  classNode: any,
  sourceCode: SourceCode,
): HandlerEntry[] {
  const entries: HandlerEntry[] = [];
  const members: any[] = classNode?.body?.body ?? [];
  for (const member of members) {
    if (member?.type !== 'MethodDefinition') continue;
    const refs = getDecoratorRefs(member, sourceCode);
    for (const ref of refs) {
      if (
        ref.packageName === NEST_PACKAGE &&
        (HANDLER_DECORATORS as readonly string[]).includes(ref.importedName)
      ) {
        entries.push({
          methodName: memberKeyName(member) ?? '<method>',
          decorator: ref.decorator,
          args: ref.args,
          name: ref.importedName,
        });
      }
    }
  }
  return entries;
}

function hasOwnClassDecorator(
  classNode: any,
  sourceCode: SourceCode,
  name: string,
): boolean {
  return findDecorators(classNode, sourceCode, NEST_PACKAGE, [name]).length > 0;
}

function hasDecoratedSubclass(classNode: any, sourceCode: SourceCode): boolean {
  return findSameFileSubclasses(classNode, sourceCode).some(
    (subclass) =>
      hasOwnClassDecorator(subclass, sourceCode, 'YdbTopicConsumer') ||
      hasOwnClassDecorator(subclass, sourceCode, 'YdbTopicEventsListener'),
  );
}

function hasMeaningfulTopicArg(args: any[]): boolean {
  return Array.isArray(args) && args.length > 0 && !isUndefinedLiteral(args[0]);
}

export const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Validate @YdbTopicConsumer handler declarations and topic binding',
      recommended: true,
    },
    schema: [],
    messages: {
      missingHandler:
        "Topic consumer '{{className}}' must declare a handler method decorated with @OnTopicMessage or @OnTopicBatch (or extend YdbTopicConsumerHost).",
      tooManyHandlers:
        "Topic consumer '{{className}}' must declare exactly one handler in single-topic mode; found {{count}}.",
      missingHandlerTopic: "Handler '{{method}}' must reference {{expected}}.",
      topicMismatch:
        "Handler '{{method}}' must reference the consumer's topic '{{expected}}', got '{{actual}}'.",
      rawHandlerTopicArg:
        "Raw topic consumer handler '{{method}}' must not pass a topic argument.",
      foreignTopic:
        "Handler '{{method}}' references topic '{{actual}}', which is not consumed by '{{className}}'.",
      duplicateTopicHandler:
        "Topic '{{path}}' has more than one handler in consumer '{{className}}'.",
      missingTopicHandler:
        "Topic '{{path}}' has no handler in consumer '{{className}}'.",
      hostWithHandler:
        "YdbTopicConsumerHost consumer '{{className}}' must not declare @OnTopicMessage/@OnTopicBatch handlers; implement process() instead.",
      listenerHandler:
        "Topic events listener '{{className}}' must not declare @OnTopicMessage/@OnTopicBatch handlers.",
      handlerOutsideConsumer:
        '@{{decorator}}() requires a class decorated with @YdbTopicConsumer() or @YdbTopicEventsListener().',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    const visitClass = (node: any) => {
      const className = classNameOf(node);
      const ownRefs = getDecoratorRefs(node, sourceCode);
      const consumerRef = ownRefs.find(
        (ref) =>
          ref.packageName === NEST_PACKAGE &&
          ref.importedName === 'YdbTopicConsumer',
      );
      const listenerRef = ownRefs.find(
        (ref) =>
          ref.packageName === NEST_PACKAGE &&
          ref.importedName === 'YdbTopicEventsListener',
      );

      const chain = resolveClassChain(node, sourceCode);
      const complete = !chain.hasUnknownBase;
      const localEntries = collectHandlerEntries(node, sourceCode);
      const allEntries = chain.classes.flatMap((cls) =>
        collectHandlerEntries(cls, sourceCode),
      );

      if (!consumerRef && !listenerRef) {
        if (localEntries.length === 0) return;
        const inheritedDecorated = chain.classes
          .slice(1)
          .some(
            (cls) =>
              hasOwnClassDecorator(cls, sourceCode, 'YdbTopicConsumer') ||
              hasOwnClassDecorator(cls, sourceCode, 'YdbTopicEventsListener'),
          );
        if (inheritedDecorated || chain.hasUnknownBase) return;
        if (hasDecoratedSubclass(node, sourceCode)) return;
        for (const entry of localEntries) {
          context.report({
            node: entry.decorator,
            messageId: 'handlerOutsideConsumer',
            data: { decorator: entry.name },
          });
        }
        return;
      }

      if (listenerRef) {
        for (const entry of localEntries) {
          context.report({
            node: entry.decorator,
            messageId: 'listenerHandler',
            data: { className },
          });
        }
        return;
      }

      const { host, hostKnown } = resolveTopicHost(node, sourceCode);
      if (host) {
        for (const entry of localEntries) {
          context.report({
            node: entry.decorator,
            messageId: 'hostWithHandler',
            data: { className },
          });
        }
        return;
      }

      const topicComplete = complete && hostKnown;
      const consumer = consumerRef!;
      const mode = parseConsumerTopics(consumer.args, sourceCode);
      if (mode.kind === 'empty') return;

      if (topicComplete && allEntries.length === 0) {
        context.report({
          node: consumer.decorator,
          messageId: 'missingHandler',
          data: { className },
        });
        return;
      }
      if (mode.kind === 'unknown') return;

      const entriesToCheck = topicComplete ? allEntries : localEntries;

      if (mode.kind === 'single') {
        if (topicComplete && allEntries.length > 1) {
          context.report({
            node: consumer.decorator,
            messageId: 'tooManyHandlers',
            data: { className, count: allEntries.length },
          });
          return;
        }
        const handlersForArgs = topicComplete
          ? allEntries.length === 1
            ? allEntries
            : []
          : localEntries;
        for (const entry of handlersForArgs) {
          if (mode.raw === true) {
            if (hasMeaningfulTopicArg(entry.args)) {
              context.report({
                node: entry.decorator,
                messageId: 'rawHandlerTopicArg',
                data: { method: entry.methodName },
              });
            }
          } else if (mode.raw === false) {
            if (mode.path === undefined) continue;
            if (!hasMeaningfulTopicArg(entry.args)) {
              context.report({
                node: entry.decorator,
                messageId: 'missingHandlerTopic',
                data: {
                  method: entry.methodName,
                  expected: `'${mode.path}'`,
                },
              });
            } else {
              const actual = resolveTopicPath(entry.args[0], sourceCode);
              if (actual !== undefined && actual !== mode.path) {
                context.report({
                  node: entry.decorator,
                  messageId: 'topicMismatch',
                  data: {
                    method: entry.methodName,
                    expected: mode.path,
                    actual,
                  },
                });
              }
            }
          }
        }
        return;
      }

      if (mode.kind === 'multi') {
        const expectedMissing =
          mode.allKnown && mode.topics.length > 0
            ? `one of: ${mode.topics.map((path) => `'${path}'`).join(', ')}`
            : 'a declared consumer topic';
        let allArgsResolved = true;
        const seenPaths = new Set<string>();
        const covered = new Set<string>();
        for (const entry of entriesToCheck) {
          if (!hasMeaningfulTopicArg(entry.args)) {
            allArgsResolved = false;
            context.report({
              node: entry.decorator,
              messageId: 'missingHandlerTopic',
              data: { method: entry.methodName, expected: expectedMissing },
            });
            continue;
          }
          const path = resolveTopicPath(entry.args[0], sourceCode);
          if (path === undefined) {
            allArgsResolved = false;
            continue;
          }
          covered.add(path);
          if (mode.allKnown && !mode.topics.includes(path)) {
            context.report({
              node: entry.decorator,
              messageId: 'foreignTopic',
              data: { method: entry.methodName, actual: path, className },
            });
          }
          if (topicComplete) {
            if (seenPaths.has(path)) {
              context.report({
                node: entry.decorator,
                messageId: 'duplicateTopicHandler',
                data: { path, className },
              });
            } else {
              seenPaths.add(path);
            }
          }
        }
        if (
          topicComplete &&
          mode.allKnown &&
          allEntries.length > 0 &&
          allArgsResolved
        ) {
          for (const topic of mode.topics) {
            if (!covered.has(topic)) {
              context.report({
                node: consumer.decorator,
                messageId: 'missingTopicHandler',
                data: { path: topic, className },
              });
            }
          }
        }
      }
    };

    return {
      ClassDeclaration: visitClass,
      ClassExpression: visitClass,
    };
  },
};

export default rule;
