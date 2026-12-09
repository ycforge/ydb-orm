import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Scope, type Type } from '@nestjs/common';
import type { DiscoveryService, ModuleRef } from '@nestjs/core';
import { defineTopic } from '@ycforge/ydb-orm';
import {
  OnTopicBatch,
  OnTopicEvent,
  OnTopicMessage,
  YdbTopicConsumer,
  YdbTopicConsumerHost,
  YdbTopicEventsListener,
} from '../src/topics/index.js';
import {
  getConsumerMeta,
  getEventMetas,
  getHandlerMetas,
} from '../src/topics/topics.metadata.js';
import {
  registerLiveConsumerList,
  resetLiveConsumerLists,
  resolveTopicPlans,
  type TopicPlan,
} from '../src/topics/topic-consumer.registry.js';
import type { ConsumerPlan } from '../src/topics/topic-consumer.registry.js';

const notifications = defineTopic<{ id: string }>({
  path: '/local/notifications',
});
const other = defineTopic<{ id: string }>({ path: '/local/other' });

let releases: Array<() => void> = [];

afterEach(() => {
  for (const release of releases) release();
  releases = [];
  resetLiveConsumerLists();
});

function resolve(
  specs: readonly Type<unknown>[],
  options: {
    providers?: readonly Type<unknown>[];
    scopes?: Map<Type<unknown>, Scope>;
    listed?: readonly Type<unknown>[];
  } = {},
): TopicPlan[] {
  const providers = (options.providers ?? specs).map((metatype) => ({
    metatype,
    scope: options.scopes?.get(metatype),
  }));
  const discovery = {
    getProviders: () => providers,
  } as unknown as DiscoveryService;
  const moduleRef = {
    get: (target: Type<unknown>) => {
      if (!providers.some((entry) => entry.metatype === target))
        throw new Error(`No provider ${target.name}`);
      return new target();
    },
  } as unknown as ModuleRef;
  const listed = options.listed ?? specs;
  releases.push(registerLiveConsumerList('default', listed));
  return resolveTopicPlans({
    moduleRef,
    discoveryService: discovery,
    specs,
    connectionName: 'default',
  });
}

function consumerPlan(plans: TopicPlan[]): ConsumerPlan {
  const plan = plans.find(
    (entry): entry is ConsumerPlan => entry.kind === 'consumer',
  );
  if (!plan) throw new Error('expected a consumer plan');
  return plan;
}

describe('topic consumer decorators and metadata', () => {
  it('stores consumer, handler and event metadata', () => {
    @YdbTopicConsumer(notifications, { consumer: 'worker' })
    class Worker {
      @OnTopicMessage(notifications)
      onMessage(): void {}

      @OnTopicEvent('error')
      onError(): void {}
    }

    const meta = getConsumerMeta(Worker);
    expect(meta).toMatchObject({
      topicPath: '/local/notifications',
      raw: false,
      options: { consumer: 'worker' },
    });
    expect(getHandlerMetas(Worker.prototype)).toEqual([
      {
        kind: 'message',
        methodName: 'onMessage',
        topicPath: '/local/notifications',
      },
    ]);
    expect(getEventMetas(Worker.prototype)).toEqual([
      { event: 'error', methodName: 'onError' },
    ]);
  });

  it('keeps event metadata copy-on-write across inheritance', () => {
    @YdbTopicConsumer(notifications)
    class Base {
      @OnTopicMessage(notifications)
      onMessage(): void {}

      @OnTopicEvent('error')
      onError(): void {}
    }

    @YdbTopicConsumer(notifications)
    class Child extends Base {
      @OnTopicEvent('stop')
      onStop(): void {}
    }

    expect(getEventMetas(Base.prototype).map((entry) => entry.event)).toEqual([
      'error',
    ]);
    expect(getEventMetas(Child.prototype).map((entry) => entry.event)).toEqual([
      'error',
      'stop',
    ]);
  });

  it('defaults the consumer name to the class name', () => {
    @YdbTopicConsumer(notifications)
    class DefaultNamedWorker {
      @OnTopicMessage(notifications)
      onMessage(): void {}
    }

    const plan = consumerPlan(resolve([DefaultNamedWorker]));
    expect(plan.consumerName).toBe('DefaultNamedWorker');
    expect(plan.connectionName).toBe('default');
    expect(plan.topic.path).toBe('/local/notifications');
  });

  it('supports the host process() as the single handler', () => {
    @YdbTopicConsumer(notifications)
    class HostWorker extends YdbTopicConsumerHost {
      process(): void {}
    }
    const plan = consumerPlan(resolve([HostWorker]));
    expect(plan.handler).toMatchObject({
      kind: 'message',
      methodName: 'process',
      fromHost: true,
    });
  });

  it('rejects raw: true with a definition', () => {
    expect(() => YdbTopicConsumer(notifications, { raw: true })).toThrow(
      'raw: true requires a topic path string',
    );
  });

  it('rejects a string path without raw: true', () => {
    expect(() => YdbTopicConsumer('/local/raw')).toThrow(
      'A string topic path requires { raw: true }',
    );
  });

  it('rejects a handler that references another topic', () => {
    @YdbTopicConsumer(notifications)
    class WrongTopic {
      @OnTopicMessage(other)
      onMessage(): void {}
    }
    expect(() => resolve([WrongTopic])).toThrow(
      'must reference the consumer\'s topic "/local/notifications", got "/local/other"',
    );
  });

  it('rejects a raw consumer with a typed handler reference', () => {
    @YdbTopicConsumer('/local/raw', { raw: true })
    class RawWithTypedHandler {
      @OnTopicMessage(notifications)
      onMessage(): void {}
    }
    expect(() => resolve([RawWithTypedHandler])).toThrow(
      'must reference the consumer\'s topic "/local/raw"',
    );
  });

  it('rejects two handlers on one consumer', () => {
    @YdbTopicConsumer(notifications)
    class TwoHandlers {
      @OnTopicMessage(notifications)
      onMessage(): void {}

      @OnTopicBatch(notifications)
      onBatch(): void {}
    }
    expect(() => resolve([TwoHandlers])).toThrow(
      'must declare exactly one handler',
    );
  });

  it('rejects a listener that declares a message handler', () => {
    @YdbTopicEventsListener()
    class BadListener {
      @OnTopicMessage(notifications)
      onMessage(): void {}
    }
    expect(() => resolve([BadListener])).toThrow(
      'listener "BadListener" must not declare message handlers',
    );
  });

  it('rejects a consumer event on a listener', () => {
    @YdbTopicEventsListener()
    class BadListener {
      @OnTopicEvent('error')
      onError(): void {}
    }
    expect(() => resolve([BadListener])).toThrow(
      'Event "error" cannot be used on listener class "BadListener"',
    );
  });

  it('rejects a listener event on a consumer', () => {
    @YdbTopicConsumer(notifications)
    class BadConsumer {
      @OnTopicMessage(notifications)
      onMessage(): void {}

      @OnTopicEvent('consumer-started')
      onStarted(): void {}
    }
    expect(() => resolve([BadConsumer])).toThrow(
      'Event "consumer-started" cannot be used on consumer class "BadConsumer"',
    );
  });

  it('rejects a method decorator outside a consumer class', () => {
    class PlainProvider {
      @OnTopicMessage(notifications)
      onMessage(): void {}
    }
    expect(() => resolve([], { providers: [PlainProvider] })).toThrow(
      '@OnTopicMessage()/@OnTopicBatch()/@OnTopicEvent() on "PlainProvider"',
    );
  });

  it('rejects a decorated provider that is not listed in any forFeature', () => {
    @YdbTopicConsumer(notifications)
    class Unlisted {
      @OnTopicMessage(notifications)
      onMessage(): void {}
    }
    expect(() => resolve([], { providers: [Unlisted], listed: [] })).toThrow(
      'is registered as a provider but not listed in any ' +
        'YdbTopicsModule.forFeature',
    );
  });
});
