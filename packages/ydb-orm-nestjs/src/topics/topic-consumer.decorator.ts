import type { YdbTopicDefinition } from '@ycforge/ydb-orm';
import { setConsumerMeta } from './topics.metadata.js';
import type { YdbTopicConsumerOptions } from './topic-consumer.options.js';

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
 * Class decorator: declares a long-lived consumer of one topic.
 *
 * @param topic typed `YdbTopicDefinition<T>` or an absolute string path (raw
 *   mode only).
 * @param options consumer options.
 *
 * The class MUST be a provider of its module and MUST be listed in
 * `YdbTopicsModule.forFeature([...])`.
 */
export function YdbTopicConsumer(
  topic: YdbTopicDefinition<unknown> | string,
  options: YdbTopicConsumerOptions = {},
): ClassDecorator {
  if (options.raw === true) {
    if (typeof topic !== 'string') {
      throw new Error(
        'raw: true requires a topic path string; got a YdbTopicDefinition.',
      );
    }
  } else if (typeof topic === 'string') {
    throw new Error(
      'A string topic path requires { raw: true }; pass a YdbTopicDefinition ' +
        'for typed payloads.',
    );
  } else if (!isTopicDefinition(topic)) {
    throw new Error(
      '@YdbTopicConsumer() requires a YdbTopicDefinition or a raw string path.',
    );
  }

  const topicPath = typeof topic === 'string' ? topic : topic.path;
  return (target): void => {
    setConsumerMeta(target, {
      topicPath,
      raw: options.raw === true,
      options: { ...options },
      ...(typeof topic === 'string' ? {} : { definition: topic }),
    });
  };
}
