import type { YdbConsumerFailure, YdbInvalidMessage } from '@ycforge/ydb-orm';
import type { YdbTopicDefinition } from '@ycforge/ydb-orm';
import type {
  YdbTopicConsumerEventName,
  YdbTopicListenerEventName,
  YdbTopicConsumerOptions,
} from './topic-consumer.options.js';

export const YDB_TOPIC_CONSUMER_META = Symbol('YDB_TOPIC_CONSUMER_META');
export const YDB_TOPIC_HANDLER_META = Symbol('YDB_TOPIC_HANDLER_META');
export const YDB_TOPIC_EVENTS_META = Symbol('YDB_TOPIC_EVENTS_META');
export const YDB_TOPIC_LISTENER_META = Symbol('YDB_TOPIC_LISTENER_META');

export interface YdbTopicConsumerMeta {
  /** Absolute topic paths, in declaration order (first one is the compat path). */
  readonly topicPaths: readonly string[];
  readonly raw: boolean;
  readonly options: YdbTopicConsumerOptions;
  /** Typed definitions by path (absent in raw mode). */
  readonly definitions?: ReadonlyMap<string, YdbTopicDefinition<unknown>>;
}

export type TopicHandlerKind = 'message' | 'batch';

export interface YdbTopicHandlerMeta {
  readonly kind: TopicHandlerKind;
  readonly methodName: string;
  /** Undefined in raw mode. */
  readonly topicPath?: string;
  readonly batchOptions?: { batchSize?: number; waitMs?: number };
}

export interface YdbTopicEventMeta {
  readonly event: YdbTopicConsumerEventName | YdbTopicListenerEventName;
  readonly methodName: string;
}

/**
 * Copy-on-write append of decorator metadata. A subclass that gets a new
 * decorator must not mutate the array inherited from its parent: when there is
 * no own value but there is an inherited one, the inherited array is cloned and
 * stored as own.
 */
export function appendOwnMetadata<T>(
  key: symbol,
  target: object,
  entry: T,
): void {
  const own = Reflect.hasOwnMetadata(key, target)
    ? (Reflect.getOwnMetadata(key, target) as readonly T[] | undefined)
    : undefined;
  const inherited =
    own ?? (Reflect.getMetadata(key, target) as readonly T[] | undefined);
  Reflect.defineMetadata(key, [...(inherited ?? []), entry], target);
}

export function getConsumerMeta(
  target: object,
): YdbTopicConsumerMeta | undefined {
  return Reflect.getMetadata(YDB_TOPIC_CONSUMER_META, target) as
    YdbTopicConsumerMeta | undefined;
}

export function setConsumerMeta(
  target: object,
  meta: YdbTopicConsumerMeta,
): void {
  Reflect.defineMetadata(YDB_TOPIC_CONSUMER_META, meta, target);
}

export function getHandlerMetas(
  target: object | undefined,
): readonly YdbTopicHandlerMeta[] {
  if (target === undefined || target === null) return [];
  return (
    (Reflect.getMetadata(YDB_TOPIC_HANDLER_META, target) as
      readonly YdbTopicHandlerMeta[] | undefined) ?? []
  );
}

export function appendHandlerMeta(
  target: object,
  meta: YdbTopicHandlerMeta,
): void {
  appendOwnMetadata(YDB_TOPIC_HANDLER_META, target, meta);
}

export function getEventMetas(
  target: object | undefined,
): readonly YdbTopicEventMeta[] {
  if (target === undefined || target === null) return [];
  return (
    (Reflect.getMetadata(YDB_TOPIC_EVENTS_META, target) as
      readonly YdbTopicEventMeta[] | undefined) ?? []
  );
}

export function appendEventMeta(target: object, meta: YdbTopicEventMeta): void {
  appendOwnMetadata(YDB_TOPIC_EVENTS_META, target, meta);
}

export function isTopicEventsListener(target: object): boolean {
  return Reflect.getMetadata(YDB_TOPIC_LISTENER_META, target) === true;
}

export function setTopicEventsListener(target: object): void {
  Reflect.defineMetadata(YDB_TOPIC_LISTENER_META, true, target);
}

/** Failure shape of a start-time error (the core never saw a delivery). */
export function startFailure(
  error: unknown,
  context: {
    connectionName: string;
    topicPath: string;
    consumer: string;
  },
): YdbConsumerFailure {
  return {
    phase: 'read',
    error,
    connectionName: context.connectionName,
    topicPath: context.topicPath,
    consumer: context.consumer,
    attempt: 1,
  };
}

/**
 * Failure shape passed to `deadLetterInvalid`: the poisoned message's own
 * phase and coordinates, with the commit still not applied.
 */
export function invalidFailure(
  invalid: YdbInvalidMessage,
  context: { connectionName: string; consumer: string },
): YdbConsumerFailure {
  return {
    phase: invalid.phase,
    error: invalid.error,
    connectionName: context.connectionName,
    topicPath: invalid.topicPath,
    consumer: context.consumer,
    attempt: 1,
    offsets: [
      {
        topicPath: invalid.topicPath,
        partitionId: invalid.partitionId,
        first: invalid.offset,
        last: invalid.offset,
      },
    ],
    commitCertainty: 'not-applied',
  };
}
