import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import {
  defineTopic,
  type YdbConsumedMessage,
  type YdbConsumerFailure,
  type YdbConsumerHandle,
  type YdbConsumerStats,
  YdbTopics,
} from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  YdbTopicConsumerHost,
  YdbTopicEventsListener,
  OnTopicEvent,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
  getScopedToken,
  getTopicsToken,
  YDB_QUERY,
} from '../src/index.js';
import type {
  YdbTopicConsumerEvent,
  YdbTopicsConsumerManager,
} from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const topic = defineTopic<{ id: string }>({ path: '/local/notifications' });

const consumerEvents: string[] = [];
const listenerEvents: string[] = [];
const analyticsListenerEvents: string[] = [];

@YdbTopicConsumer(topic, { consumer: 'events-worker' })
class EventsConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}

  @OnTopicEvent('started')
  onStarted(handle: YdbConsumerHandle): void {
    consumerEvents.push(`started:${handle.stats.state}`);
  }

  @OnTopicEvent('idle')
  onIdle(): void {
    consumerEvents.push('idle');
  }

  @OnTopicEvent('error')
  onError(failure: YdbConsumerFailure): void {
    consumerEvents.push(`error:${failure.phase}`);
  }

  @OnTopicEvent('stop')
  onStop(stats: Readonly<YdbConsumerStats>): void {
    consumerEvents.push(`stop:${stats.state}`);
  }
}

const hostHooks: string[] = [];

@YdbTopicConsumer(topic, { consumer: 'host-events-worker' })
class HostEventsConsumer extends YdbTopicConsumerHost<{ id: string }> {
  process(message: YdbConsumedMessage<{ id: string }>): void {
    hostHooks.push(`process:${message.value.id}`);
  }

  onStarted(handle: YdbConsumerHandle): void {
    hostHooks.push(`started:${handle.stats.state}`);
  }

  onIdle(): void {
    hostHooks.push('idle');
  }

  onError(failure: YdbConsumerFailure): void {
    hostHooks.push(`error:${failure.phase}`);
  }

  onStop(stats: Readonly<YdbConsumerStats>): void {
    hostHooks.push(`stop:${stats.state}`);
  }
}

@YdbTopicEventsListener()
class EventsListener {
  @OnTopicEvent('consumer-started')
  onStarted(event: YdbTopicConsumerEvent): void {
    listenerEvents.push(`started:${event.connectionName}:${event.consumer}`);
  }

  @OnTopicEvent('consumer-stopped')
  onStopped(event: YdbTopicConsumerEvent): void {
    listenerEvents.push(
      `stopped:${event.connectionName}:${event.consumer}:${event.stats?.state}`,
    );
  }

  @OnTopicEvent('consumer-failed')
  onFailed(event: YdbTopicConsumerEvent): void {
    listenerEvents.push(
      `failed:${event.connectionName}:${event.consumer}:${event.failure?.phase}`,
    );
  }
}

@YdbTopicConsumer(topic, {
  consumer: 'analytics-worker',
  connection: 'analytics',
})
class AnalyticsConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicEventsListener()
class AnalyticsListener {
  @OnTopicEvent('consumer-started')
  onStarted(event: YdbTopicConsumerEvent): void {
    analyticsListenerEvents.push(`started:${event.connectionName}`);
  }
}

function coreOptions(name?: string) {
  return {
    ...(name !== undefined ? { name } : {}),
    useFactory: () => ({
      endpoint: 'grpc://localhost:2136/local',
      auth: createAuth({ type: 'anonymous' }),
      driverFactory: () => ({ close: () => undefined }) as never,
    }),
  };
}

let openModules: TestingModule[] = [];

afterEach(async () => {
  for (const module of openModules) await module.close().catch(() => undefined);
  openModules = [];
  resetLiveConsumerLists();
  consumerEvents.length = 0;
  listenerEvents.length = 0;
  analyticsListenerEvents.length = 0;
});

const failure = (): YdbConsumerFailure => ({
  phase: 'handler',
  error: new Error('boom'),
  connectionName: 'default',
  topicPath: topic.path,
  consumer: 'events-worker',
  attempt: 1,
  commitCertainty: 'not-applied',
});

describe('topic consumer events', () => {
  it('delivers consumer and connection-level events', async () => {
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([EventsConsumer, EventsListener]),
      ],
      providers: [EventsConsumer, EventsListener],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await module.init();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const entry = fake.plain[0];

    expect(consumerEvents).toEqual(['started:running']);
    expect(listenerEvents).toEqual(['started:default:events-worker']);

    entry.options.onIdle();
    expect(consumerEvents).toContain('idle');

    const reported = failure();
    entry.options.onError(reported);
    expect(consumerEvents).toContain('error:handler');

    await manager.stop('events-worker', { mode: 'drain' });
    expect(consumerEvents).toContain('stop:stopped');
    expect(listenerEvents).toContain('stopped:default:events-worker:stopped');
  });

  it('reports a terminal failure as consumer-failed', async () => {
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([EventsConsumer, EventsListener]),
      ],
      providers: [EventsConsumer, EventsListener],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await module.init();

    fake.plain[0].handle.fail(failure());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(listenerEvents).toContain('failed:default:events-worker:handler');
    // `stop` fires once when done settles, including a terminal failure.
    expect(consumerEvents).toContain('stop:failed');
  });

  it('calls YdbTopicConsumerHost hooks', async () => {
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([HostEventsConsumer]),
      ],
      providers: [HostEventsConsumer],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await module.init();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const entry = fake.plain[0];

    expect(hostHooks).toContain('started:running');
    await entry.handler(
      [
        {
          value: { id: 'host-1' },
          topicPath: topic.path,
          partitionId: 1n,
          offset: 1n,
          producer: 'p',
          seqNo: 1n,
          metadata: {},
          messageId: `${topic.path}:1:1`,
        },
      ],
      {
        connectionName: 'default',
        topicPath: topic.path,
        consumer: 'host-events-worker',
        attempt: 1,
        signal: new AbortController().signal,
      },
    );
    expect(hostHooks).toContain('process:host-1');

    entry.options.onIdle();
    expect(hostHooks).toContain('idle');
    entry.options.onError(failure());
    expect(hostHooks).toContain('error:handler');

    await manager.stop('host-events-worker', { mode: 'drain' });
    expect(hostHooks).toContain('stop:stopped');
  });

  it('isolates listeners between configurations', async () => {
    const defaultFake = new FakeTopics();
    const analyticsFake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbCoreModule.forRootAsync(coreOptions('analytics')),
        YdbTopicsModule.forFeature([EventsConsumer, EventsListener]),
        YdbTopicsModule.forFeature(
          [AnalyticsConsumer, AnalyticsListener],
          'analytics',
        ),
      ],
      providers: [
        EventsConsumer,
        EventsListener,
        AnalyticsConsumer,
        AnalyticsListener,
      ],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(getScopedToken(YDB_QUERY, 'analytics'))
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(defaultFake))
      .overrideProvider(getTopicsToken('analytics'))
      .useValue(asTopics(analyticsFake))
      .compile();
    openModules.push(module);
    await module.init();

    expect(listenerEvents).toEqual(['started:default:events-worker']);
    expect(analyticsListenerEvents).toEqual(['started:analytics']);
    expect(analyticsFake.plain[0].options.consumer).toBe('analytics-worker');
  });
});
