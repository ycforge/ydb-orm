import type { YdbTopicDefinition } from '@ycforge/ydb-orm';
import { setConsumerMeta } from './topics.metadata.js';
import type { YdbTopicConsumerOptions } from './topic-consumer.options.js';
import {
  duplicateTopicPathError,
  emptyTopicListError,
  invalidTopicArgumentError,
  mixedTopicListError,
  rawRequiresStringError,
  stringRequiresRawError,
} from './topics.validation.js';

/** One topic of a consumer: a typed definition or a raw absolute path. */
export type YdbConsumerTopic = YdbTopicDefinition<unknown> | string;

function isTopicDefinition(
  value: unknown,
): value is YdbTopicDefinition<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { path?: unknown }).path === 'string' &&
    typeof (value as { codec?: unknown }).codec === 'object'
  );
}

/**
 * Class decorator: declares a long-lived consumer of one or several topics.
 *
 * One logical consumer (connection + consumer name) may read N topics; offsets
 * stay per topic/partition, and the consumer name is shared. In multi-topic
 * mode every `@OnTopicMessage`/`@OnTopicBatch` must reference its topic;
 * `YdbTopicConsumerHost.process` is the single handler for all topics.
 *
 * @param topicOrTopics a typed `YdbTopicDefinition<T>`/absolute path string, or
 *   a readonly array of them (no mixing of definitions and strings).
 * @param options consumer options.
 *
 * The class MUST be a provider of its module and MUST be listed in
 * `YdbTopicsModule.forFeature([...])`.
 */
export function YdbTopicConsumer(
  topicOrTopics: YdbConsumerTopic | readonly YdbConsumerTopic[],
  options: YdbTopicConsumerOptions = {},
): ClassDecorator {
  const topics: readonly YdbConsumerTopic[] = Array.isArray(topicOrTopics)
    ? ([...topicOrTopics] as YdbConsumerTopic[])
    : [topicOrTopics as YdbConsumerTopic];

  // A homogeneous list of the wrong kind fails at decoration time, exactly as
  // before #303 (the class name is not needed for these messages).
  const mixed = topics.some((topic) => typeof topic === 'string')
    ? topics.some((topic) => typeof topic !== 'string')
    : false;
  if (!mixed) {
    const raw = options.raw === true;
    for (const topic of topics) {
      if (raw) {
        if (typeof topic !== 'string') throw rawRequiresStringError();
      } else if (typeof topic === 'string') {
        throw stringRequiresRawError();
      } else if (!isTopicDefinition(topic)) {
        throw invalidTopicArgumentError();
      }
    }
  }

  return (target): void => {
    const className = (target as { name?: string }).name ?? '<anonymous>';
    if (topics.length === 0) throw emptyTopicListError(className);
    if (mixed) throw mixedTopicListError(className);

    const hasString = topics.some((topic) => typeof topic === 'string');
    const hasDefinition = topics.some((topic) => typeof topic !== 'string');
    if (hasString && hasDefinition) throw mixedTopicListError(className);

    const raw = options.raw === true;
    const topicPaths: string[] = [];
    const definitions = new Map<string, YdbTopicDefinition<unknown>>();
    for (const topic of topics) {
      if (raw) {
        if (typeof topic !== 'string') throw rawRequiresStringError();
      } else if (typeof topic === 'string') {
        throw stringRequiresRawError();
      } else if (!isTopicDefinition(topic)) {
        throw invalidTopicArgumentError();
      }
      const topicPath = typeof topic === 'string' ? topic : topic.path;
      if (topicPaths.includes(topicPath))
        throw duplicateTopicPathError(className, topicPath);
      topicPaths.push(topicPath);
      if (typeof topic !== 'string') definitions.set(topicPath, topic);
    }

    setConsumerMeta(target, {
      topicPaths,
      raw,
      options: { ...options },
      ...(raw ? {} : { definitions }),
    });
  };
}
