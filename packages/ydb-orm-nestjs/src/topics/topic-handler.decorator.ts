import type { YdbTopicDefinition } from '@ycforge/ydb-orm';
import { appendHandlerMeta } from './topics.metadata.js';

function handlerTopicPath(topic: YdbTopicDefinition<unknown> | string): string {
  return typeof topic === 'string' ? topic : topic.path;
}

/**
 * Method decorator: single-message delivery (the default).
 *
 * In typed mode the argument is recommended: it is required in multi-topic
 * mode (it selects the topic the handler serves) and optional for a
 * single-topic consumer (when present it must match the class topic). In raw
 * mode pass the raw path string for a multi-topic consumer, or no argument for
 * a single-topic one; the value is a Uint8Array.
 */
export function OnTopicMessage<T>(
  topic: YdbTopicDefinition<T> | string,
): MethodDecorator;
export function OnTopicMessage(): MethodDecorator;
export function OnTopicMessage<T>(
  topic?: YdbTopicDefinition<T> | string,
): MethodDecorator {
  return (target: object, propertyKey: string | symbol): void => {
    appendHandlerMeta(target, {
      kind: 'message',
      methodName: String(propertyKey),
      ...(topic === undefined ? {} : { topicPath: handlerTopicPath(topic) }),
    });
  };
}

/**
 * Method decorator: batch delivery (explicit opt-in). batchSize/waitMs
 * override the class options; a transactional consumer may use batch delivery
 * with batchSize <= 100. In multi-topic mode the topic argument is required.
 */
export function OnTopicBatch<T>(
  topic: YdbTopicDefinition<T> | string,
  options?: { batchSize?: number; waitMs?: number },
): MethodDecorator;
export function OnTopicBatch(): MethodDecorator;
export function OnTopicBatch<T>(
  topic?: YdbTopicDefinition<T> | string,
  options?: { batchSize?: number; waitMs?: number },
): MethodDecorator {
  return (target: object, propertyKey: string | symbol): void => {
    appendHandlerMeta(target, {
      kind: 'batch',
      methodName: String(propertyKey),
      ...(topic === undefined ? {} : { topicPath: handlerTopicPath(topic) }),
      ...(options ? { batchOptions: { ...options } } : {}),
    });
  };
}
