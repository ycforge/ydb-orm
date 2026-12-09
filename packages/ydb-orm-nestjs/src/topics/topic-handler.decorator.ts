import type { YdbTopicDefinition } from '@ycforge/ydb-orm';
import { appendHandlerMeta } from './topics.metadata.js';

/**
 * Method decorator: single-message delivery (the default). In typed mode the
 * argument is required and must match the class topic; the payload type is
 * inferred from `YdbTopicDefinition<T>`. In raw mode call it without an
 * argument; the value is a Uint8Array.
 */
export function OnTopicMessage<T>(
  topic: YdbTopicDefinition<T>,
): MethodDecorator;
export function OnTopicMessage(): MethodDecorator;
export function OnTopicMessage<T>(
  topic?: YdbTopicDefinition<T>,
): MethodDecorator {
  return (target: object, propertyKey: string | symbol): void => {
    appendHandlerMeta(target, {
      kind: 'message',
      methodName: String(propertyKey),
      ...(topic ? { topicPath: topic.path } : {}),
    });
  };
}

/**
 * Method decorator: batch delivery (explicit opt-in). batchSize/waitMs
 * override the class options; a transactional consumer may use batch delivery
 * with batchSize <= 100.
 */
export function OnTopicBatch<T>(
  topic: YdbTopicDefinition<T>,
  options?: { batchSize?: number; waitMs?: number },
): MethodDecorator {
  return (target: object, propertyKey: string | symbol): void => {
    appendHandlerMeta(target, {
      kind: 'batch',
      methodName: String(propertyKey),
      ...(topic ? { topicPath: topic.path } : {}),
      ...(options ? { batchOptions: { ...options } } : {}),
    });
  };
}
