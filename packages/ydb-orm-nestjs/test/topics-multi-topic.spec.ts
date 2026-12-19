import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import {
  defineTopic,
  YdbTopics,
  type YdbConsumeContext,
  type YdbConsumedMessage,
} from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  YdbTopicConsumerHost,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
  getScopedToken,
  getTopicsToken,
  YDB_QUERY,
  type YdbConsumerGroupHandle,
} from '../src/index.js';
import type { YdbTopicsConsumerManager } from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const orders = defineTopic<{ id: string }>({ path: '/local/orders' });
const refunds = defineTopic<{ id: string }>({ path: '/local/refunds' });
const foreign = defineTopic<{ id: string }>({ path: '/local/foreign' });

const delivered: string[] = [];

@YdbTopicConsumer([orders, refunds], { consumer: 'billing-worker' })
class BillingConsumer {
  @OnTopicMessage(orders)
  onOrder(message: YdbConsumedMessage<{ id: string }>): void {
    delivered.push(`order:${message.value.id}`);
  }

  @OnTopicMessage(refunds)
  onRefund(message: YdbConsumedMessage<{ id: string }>): void {
    delivered.push(`refund:${message.value.id}`);
  }
}

@YdbTopicConsumer([orders, refunds], { consumer: 'billing-host' })
class BillingHost extends YdbTopicConsumerHost<{ id: string }> {
  process(message: YdbConsumedMessage<{ id: string }>): void {
    delivered.push(`host:${message.topicPath}:${message.value.id}`);
  }
}

@YdbTopicConsumer([orders], { consumer: 'single-worker' })
class SingleWorker {
  @OnTopicMessage(orders)
  onOrder(): void {}
}

@YdbTopicConsumer(['/local/raw-a', '/local/raw-b'], {
  raw: true,
  consumer: 'raw-worker',
})
class RawWorker {
  @OnTopicMessage('/local/raw-a')
  onA(): void {
    delivered.push('raw:a');
  }

  @OnTopicMessage('/local/raw-b')
  onB(): void {
    delivered.push('raw:b');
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
  delivered.length = 0;
});

async function build(
  classes: readonly (new () => object)[],
  fake = new FakeTopics(),
  name?: string,
): Promise<{ module: TestingModule; fake: FakeTopics }> {
  const queryToken = name ? getScopedToken(YDB_QUERY, name) : YDB_QUERY;
  const topicsToken = name ? getTopicsToken(name) : YdbTopics;
  const module = await Test.createTestingModule({
    imports: [
      YdbCoreModule.forRootAsync(coreOptions(name)),
      YdbTopicsModule.forFeature(classes, name),
    ],
    providers: [...classes],
  })
    .overrideProvider(queryToken)
    .useValue(createMockExecutor().executor)
    .overrideProvider(topicsToken)
    .useValue(asTopics(fake))
    .compile();
  openModules.push(module);
  return { module, fake };
}

async function activeModule(
  classes: readonly (new () => object)[],
  name?: string,
): Promise<{
  module: TestingModule;
  fake: FakeTopics;
  manager: YdbTopicsConsumerManager;
}> {
  const built = await build(classes, new FakeTopics(), name);
  await built.module.init();
  const manager = built.module.get<YdbTopicsConsumerManager>(
    getTopicsConsumerManagerToken(name),
  );
  return { ...built, manager };
}

function message(topicPath: string, id: string): YdbConsumedMessage<unknown> {
  return {
    value: { id },
    topicPath,
    partitionId: 1n,
    offset: 1n,
    producer: 'p',
    seqNo: 1n,
    metadata: {},
    messageId: `${topicPath}:1:1`,
  };
}

function context(topicPath: string, consumer: string): YdbConsumeContext {
  return {
    connectionName: 'default',
    topicPath,
    consumer,
    attempt: 1,
    signal: new AbortController().signal,
  };
}

describe('multi-topic consumer', () => {
  it('reads several topics with one logical consumer and per-topic handlers', async () => {
    const { fake } = await activeModule([BillingConsumer]);
    expect(fake.plain.map((entry) => entry.topic.path)).toEqual([
      orders.path,
      refunds.path,
    ]);
    expect(fake.plain.map((entry) => entry.options.consumer)).toEqual([
      'billing-worker',
      'billing-worker',
    ]);
  });

  it('dispatches a message to the handler of its own topic', async () => {
    const { fake } = await activeModule([BillingConsumer]);
    const byTopic = new Map(
      fake.plain.map((entry) => [entry.topic.path, entry]),
    );
    await byTopic
      .get(orders.path)!
      .handler(
        [message(orders.path, 'o1')],
        context(orders.path, 'billing-worker'),
      );
    await byTopic
      .get(refunds.path)!
      .handler(
        [message(refunds.path, 'r1')],
        context(refunds.path, 'billing-worker'),
      );
    expect(delivered).toEqual(['order:o1', 'refund:r1']);
  });

  it('supports YdbTopicConsumerHost over several topics', async () => {
    const { fake } = await activeModule([BillingHost]);
    expect(fake.plain).toHaveLength(2);
    for (const entry of fake.plain) {
      await entry.handler(
        [message(entry.topic.path, 'h1')],
        context(entry.topic.path, 'billing-host'),
      );
    }
    expect(delivered).toEqual([
      `host:${orders.path}:h1`,
      `host:${refunds.path}:h1`,
    ]);
  });

  it('dispatches raw paths per topic', async () => {
    const { fake } = await activeModule([RawWorker]);
    expect(fake.plain.map((entry) => entry.topic.path)).toEqual([
      '/local/raw-a',
      '/local/raw-b',
    ]);
    for (const entry of fake.plain) {
      await entry.handler(
        [message(entry.topic.path, 'x')],
        context(entry.topic.path, 'raw-worker'),
      );
    }
    expect(delivered).toEqual(['raw:a', 'raw:b']);
  });

  it('returns one group handle per logical consumer with per-topic handles', async () => {
    const { fake, manager } = await activeModule([BillingConsumer]);
    const handles = manager.handles();
    expect([...handles.keys()]).toEqual(['default\u0000billing-worker']);
    const group = handles.get('default\u0000billing-worker')!;
    expect(group.topicPaths).toEqual([orders.path, refunds.path]);
    expect([...group.handles.keys()]).toEqual([orders.path, refunds.path]);
    expect(group.handles.get(orders.path)).toBe(fake.plain[0].handle);
    expect(group.handles.get(refunds.path)).toBe(fake.plain[1].handle);
    await expect(group.started).resolves.toBeUndefined();
  });

  it('start and stop act on the whole logical consumer', async () => {
    const { fake, manager } = await activeModule([BillingConsumer]);
    await manager.stop('billing-worker', { mode: 'drain' });
    expect(fake.plain.map((entry) => entry.handle.stopCalls)).toEqual([
      [{ mode: 'drain' }],
      [{ mode: 'drain' }],
    ]);
    expect(manager.handles().size).toBe(0);

    await manager.start('billing-worker');
    expect(fake.plain.map((entry) => entry.topic.path)).toEqual([
      orders.path,
      refunds.path,
      orders.path,
      refunds.path,
    ]);
    const group = manager.handles().get('default\u0000billing-worker')!;
    expect(group.handles.size).toBe(2);
  });

  it('aggregates counters and lists per-topic stats', async () => {
    const { fake, manager } = await activeModule([BillingConsumer]);
    fake.plain[0].handle.stats.messages = 3;
    fake.plain[0].handle.stats.batches = 2;
    fake.plain[0].handle.stats.deadLettered = 1;
    fake.plain[1].handle.stats.messages = 4;
    fake.plain[1].handle.stats.batches = 1;

    const [snapshot] = manager.stats();
    expect(snapshot.consumer).toBe('billing-worker');
    expect(snapshot.topicPath).toBe(orders.path);
    expect(snapshot.topicPaths).toEqual([orders.path, refunds.path]);
    expect(snapshot.state).toBe('running');
    expect(snapshot.stats).toMatchObject({
      messages: 7,
      batches: 3,
      deadLettered: 1,
      attempts: 0,
    });
    expect(snapshot.topics.map((topic) => topic.topicPath)).toEqual([
      orders.path,
      refunds.path,
    ]);
    expect(snapshot.topics.map((topic) => topic.stats.messages)).toEqual([
      3, 4,
    ]);
  });

  it('counts a logical consumer once in healthSummary', async () => {
    const { manager } = await activeModule([BillingConsumer]);
    expect(manager.healthSummary()).toMatchObject({
      running: 1,
      failed: 0,
      starting: 0,
      restarting: 0,
      stopped: 0,
    });
    expect(manager.healthSummary().details).toHaveLength(1);
  });

  it('keeps the single-topic shape for a one-topic consumer', async () => {
    const { manager } = await activeModule([SingleWorker]);
    const [snapshot] = manager.stats();
    expect(snapshot.topicPaths).toEqual([orders.path]);
    expect(snapshot.topics).toHaveLength(1);
    const group: YdbConsumerGroupHandle = manager
      .handles()
      .get('default\u0000single-worker')!;
    expect(group.topicPaths).toEqual([orders.path]);
    expect(group.handles.size).toBe(1);
  });
});

describe('multi-topic validation', () => {
  it('rejects an empty topic list', () => {
    expect(() => {
      @YdbTopicConsumer([], { consumer: 'empty' })
      class EmptyConsumer {}
      return EmptyConsumer;
    }).toThrow('the topic list must not be empty');
  });

  it('rejects a mixed definition/string list', () => {
    expect(() => {
      @YdbTopicConsumer([orders, '/local/raw'], { consumer: 'mixed' })
      class MixedConsumer {}
      return MixedConsumer;
    }).toThrow(
      'a topic list must contain either YdbTopicDefinition instances or raw string paths, not both',
    );
  });

  it('rejects duplicate topic paths', () => {
    expect(() => {
      @YdbTopicConsumer([orders, orders], { consumer: 'dup' })
      class DuplicateConsumer {}
      return DuplicateConsumer;
    }).toThrow('duplicate topic path "/local/orders" in the topic list');
  });

  it('requires one handler per topic in multi-topic mode', async () => {
    @YdbTopicConsumer([orders, refunds], { consumer: 'missing-handler' })
    class MissingHandler {
      @OnTopicMessage(orders)
      onOrder(): void {}
    }
    const { module } = await build([MissingHandler], new FakeTopics(), 'mt-1');
    await expect(module.init()).rejects.toThrow(
      'topic "/local/refunds" has no handler. Declare @OnTopicMessage/@OnTopicBatch for it',
    );
  });

  it('requires a handler to reference one of the consumer topics', async () => {
    @YdbTopicConsumer([orders, refunds], { consumer: 'no-topic-handler' })
    class NoTopicHandler {
      @OnTopicMessage()
      onAny(): void {}
    }
    const { module } = await build([NoTopicHandler], new FakeTopics(), 'mt-2');
    await expect(module.init()).rejects.toThrow(
      'must reference one of the consumer topics in multi-topic mode',
    );
  });

  it('rejects a handler bound to a foreign topic', async () => {
    @YdbTopicConsumer([orders, refunds], { consumer: 'foreign-handler' })
    class ForeignHandler {
      @OnTopicMessage(orders)
      onOrder(): void {}

      @OnTopicMessage(foreign)
      onForeign(): void {}
    }
    const { module } = await build([ForeignHandler], new FakeTopics(), 'mt-3');
    await expect(module.init()).rejects.toThrow(
      'references topic "/local/foreign", which is not consumed by this consumer',
    );
  });

  it('rejects two handlers for the same topic', async () => {
    @YdbTopicConsumer([orders, refunds], { consumer: 'dup-handler' })
    class DuplicateHandler {
      @OnTopicMessage(orders)
      onOrder(): void {}

      @OnTopicMessage(orders)
      onOrderAgain(): void {}

      @OnTopicMessage(refunds)
      onRefund(): void {}
    }
    const { module } = await build(
      [DuplicateHandler],
      new FakeTopics(),
      'mt-4',
    );
    await expect(module.init()).rejects.toThrow(
      'topic "/local/orders" has more than one handler',
    );
  });
});
