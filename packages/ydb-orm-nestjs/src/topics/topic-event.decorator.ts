import { appendEventMeta, setTopicEventsListener } from './topics.metadata.js';
import type {
  YdbTopicConsumerEventName,
  YdbTopicListenerEventName,
} from './topic-consumer.options.js';

/**
 * Method decorator for a consumer event. On a consumer class the name comes
 * from YdbTopicConsumerEventName; on a @YdbTopicEventsListener class — from
 * YdbTopicListenerEventName. Mixing them is a deterministic discovery error.
 */
export function OnTopicEvent(
  name: YdbTopicConsumerEventName | YdbTopicListenerEventName,
): MethodDecorator {
  return (target: object, propertyKey: string | symbol): void => {
    appendEventMeta(target, { event: name, methodName: String(propertyKey) });
  };
}

/**
 * Class decorator of a connection-level listener (the @QueueEventsListener
 * analogue). It is registered in YdbTopicsModule.forFeature like consumers and
 * is bound to the configuration of the module that declares forFeature.
 */
export function YdbTopicEventsListener(): ClassDecorator {
  return (target): void => {
    setTopicEventsListener(target);
  };
}
