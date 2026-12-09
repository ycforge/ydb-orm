import 'reflect-metadata';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import { defineTopic, YdbTopics } from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
  YDB_QUERY,
} from '../src/index.js';
import { YdbTopicsConsumerManager } from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const topic = defineTopic<{ id: string }>({ path: '/local/notifications' });

@YdbTopicConsumer(topic, { consumer: 'first' })
class FirstConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'second' })
class SecondConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'manual', manualRegistration: true })
class ManualConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'throwing-policy',
  onError: () => {
    throw new Error('observer boom');
  },
})
class ThrowingPolicyConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

function coreOptions() {
  return {
    useFactory: () => ({
      endpoint: 'grpc://localhost:2136/local',
      auth: createAuth({ type: 'anonymous' }),
      driverFactory: () => ({ close: () => undefined }) as never,
    }),
  };
}

let openModules: TestingModule[] = [];
let errorSpy: ReturnType<typeof jest.spyOn>;

afterEach(async () => {
  for (const module of openModules) await module.close().catch(() => undefined);
  openModules = [];
  resetLiveConsumerLists();
  errorSpy?.mockRestore();
});

async function buildModule(): Promise<{
  module: TestingModule;
  fake: FakeTopics;
}> {
  const fake = new FakeTopics();
  const module = await Test.createTestingModule({
    imports: [
      YdbCoreModule.forRootAsync(coreOptions()),
      YdbTopicsModule.forFeature([
        FirstConsumer,
        SecondConsumer,
        ManualConsumer,
      ]),
    ],
    providers: [FirstConsumer, SecondConsumer, ManualConsumer],
  })
    .overrideProvider(YDB_QUERY)
    .useValue(createMockExecutor().executor)
    .overrideProvider(YdbTopics)
    .useValue(asTopics(fake))
    .compile();
  openModules.push(module);
  return { module, fake };
}

describe('topic consumer lifecycle', () => {
  it('auto-starts consumers in forFeature order on bootstrap', async () => {
    const { module, fake } = await buildModule();
    await module.init();
    expect(fake.plain.map((entry) => entry.options.consumer)).toEqual([
      'first',
      'second',
    ]);
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    expect(manager.healthSummary()).toMatchObject({
      running: 2,
      failed: 0,
      stopped: 1,
      starting: 0,
      restarting: 0,
      criticalDown: 0,
    });
    expect([...manager.handles().keys()]).toEqual([
      'default\u0000first',
      'default\u0000second',
    ]);
  });

  it('keeps starting the rest when one consumer fails to start', async () => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fake = new FakeTopics();
    fake.failStart = new Error('topic does not exist');
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([FirstConsumer, SecondConsumer]),
      ],
      providers: [FirstConsumer, SecondConsumer],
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
    expect(manager.healthSummary()).toMatchObject({
      running: 1,
      restarting: 1,
    });
    expect([...manager.handles().keys()]).toEqual([
      'default\u0000first',
      'default\u0000second',
    ]);
    // The failed topic keeps a group handle but no live read loop while its
    // restart is pending.
    expect(manager.handles().get('default\u0000first')!.handles.size).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'consumer "first" failed on "/local/notifications"',
      ),
      expect.anything(),
    );
  });

  it('does not let a throwing onError crash bootstrap', async () => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fake = new FakeTopics();
    fake.failStart = new Error('topic does not exist');
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([ThrowingPolicyConsumer]),
      ],
      providers: [ThrowingPolicyConsumer],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await expect(module.init()).resolves.toBeDefined();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    expect(manager.healthSummary()).toMatchObject({
      restarting: 1,
      running: 0,
    });
  });

  it('waits for a stopping consumer before installing a new handle', async () => {
    const { module, fake } = await buildModule();
    await module.init();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const handle = fake.plain.find(
      (entry) => entry.options.consumer === 'first',
    )!.handle;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalStop = handle.stop.bind(handle);
    handle.stop = async (options = {}) => {
      await gate;
      await originalStop(options);
    };

    const stopping = manager.stop(FirstConsumer, { mode: 'drain' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    let started = false;
    const starting = manager.start(FirstConsumer).then((newHandle) => {
      started = true;
      return newHandle;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // start() must not install a second handle while the old one is stopping.
    expect(started).toBe(false);

    release();
    await stopping;
    const restarted = await starting;
    expect(started).toBe(true);
    expect(restarted).not.toBe(handle);
    expect(
      fake.plain.filter((entry) => entry.options.consumer === 'first'),
    ).toHaveLength(2);
    expect(manager.handles().get('default\u0000first')).toBe(restarted);
  });

  it('bounds start() when the previous stop never settles', async () => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { module, fake } = await buildModule();
    await module.init();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    manager.startWhileStoppingTimeoutMs = 20;
    const handle = fake.plain.find(
      (entry) => entry.options.consumer === 'first',
    )!.handle;
    const originalStop = handle.stop.bind(handle);
    handle.stop = () => new Promise<void>(() => undefined);
    void manager.stop(FirstConsumer, { mode: 'drain' }).catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));

    await expect(manager.start(FirstConsumer)).rejects.toThrow(
      'still stopping after 20ms; retry manager.start() later',
    );

    // Let the shutdown path stop the consumer normally.
    handle.stop = originalStop;
  });

  it('returns a snapshot from stats()', async () => {
    const { module } = await buildModule();
    await module.init();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const stats = manager.stats();
    expect(stats.length).toBeGreaterThan(0);
    const snapshot = stats[0].stats;
    (snapshot as { state: string }).state = 'failed';
    expect(manager.stats()[0].stats.state).toBe('running');
  });

  it('does not start manualRegistration consumers until manager.start()', async () => {
    const { module, fake } = await buildModule();
    await module.init();
    expect(fake.plain.map((entry) => entry.options.consumer)).toEqual([
      'first',
      'second',
    ]);

    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const handle = await manager.start(ManualConsumer);
    expect(handle).toBeDefined();
    expect(fake.plain.map((entry) => entry.options.consumer)).toEqual([
      'first',
      'second',
      'manual',
    ]);
    // Idempotent while running.
    expect(await manager.start('manual')).toBe(handle);
  });

  it('drains consumers on shutdown before the core closes topics', async () => {
    const events: string[] = [];
    const fake = new FakeTopics();
    const originalClose = fake.close.bind(fake);
    fake.close = async () => {
      events.push('topics-close');
      await originalClose();
    };
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([FirstConsumer]),
      ],
      providers: [FirstConsumer],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await module.init();

    const handle = fake.plain[0].handle;
    const originalStop = handle.stop.bind(handle);
    handle.stop = async (options = {}) => {
      events.push(`consumer-stop:${options.mode}`);
      await originalStop(options);
    };

    await module.close();
    openModules = [];
    expect(events).toEqual(['consumer-stop:drain', 'topics-close']);
  });

  it('restarts a failed consumer with a fresh handle', async () => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { module, fake } = await buildModule();
    await module.init();
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const first = manager.handles().get('default\u0000first')!;
    fake.plain
      .find((entry) => entry.options.consumer === 'first')!
      .handle.fail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Default restart policy: the failure schedules a retry instead of
    // opening the circuit breaker.
    expect(manager.healthSummary()).toMatchObject({
      restarting: 1,
      running: 1,
    });

    const restarted = await manager.start('first');
    expect(restarted).toBe(first);
    expect(fake.plain.map((entry) => entry.options.consumer)).toEqual([
      'first',
      'second',
      'first',
    ]);
    expect(manager.handles().get('default\u0000first')).toBe(restarted);
    expect(restarted.handles.get(topic.path)).toBe(fake.plain[2].handle);
  });
});
