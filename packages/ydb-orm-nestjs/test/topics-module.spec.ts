import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Injectable, Scope } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import { defineTopic, YdbTopics } from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  YdbTopicEventsListener,
  OnTopicEvent,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
  getTopicsToken,
  getScopedToken,
  YDB_QUERY,
  DEFAULT_CONNECTION_NAME,
} from '../src/index.js';
import { YdbTopicsConsumerManager } from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const topic = defineTopic<{ id: string }>({ path: '/local/notifications' });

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
});

@YdbTopicConsumer(topic, { consumer: 'module-worker' })
class ModuleWorker {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'duplicate-name' })
class DuplicateA {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'duplicate-name' })
class DuplicateB {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@Injectable({ scope: Scope.REQUEST })
@YdbTopicConsumer(topic, { consumer: 'request-worker' })
class RequestScopedWorker {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'unprovided' })
class NotAProvider {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicEventsListener()
class OnlyListener {
  @OnTopicEvent('consumer-started')
  onStarted(): void {}
}

const sharedTopicA = defineTopic<{ id: string }>({ path: '/local/a' });
const sharedTopicB = defineTopic<{ id: string }>({ path: '/local/b' });

@YdbTopicConsumer(sharedTopicA, {
  consumer: 'shared-name',
  connection: 'conn-a',
})
class SameNameOnA {
  @OnTopicMessage(sharedTopicA)
  onMessage(): void {}
}

@YdbTopicConsumer(sharedTopicB, {
  consumer: 'shared-name',
  connection: 'conn-b',
})
class SameNameOnB {
  @OnTopicMessage(sharedTopicB)
  onMessage(): void {}
}

describe('YdbTopicsModule.forFeature', () => {
  it('registers the default manager token and the topics facade', async () => {
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions()),
        YdbTopicsModule.forFeature([ModuleWorker]),
      ],
      providers: [ModuleWorker],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .overrideProvider(YdbTopics)
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await module.init();

    const manager = module.get(getTopicsConsumerManagerToken());
    expect(manager).toBeInstanceOf(YdbTopicsConsumerManager);
    expect(manager.connectionName).toBe(DEFAULT_CONNECTION_NAME);
    expect(getTopicsConsumerManagerToken()).toBe(YdbTopicsConsumerManager);
    expect(fake.plain.map((entry) => entry.options.consumer)).toEqual([
      'module-worker',
    ]);
  });

  it('registers a named manager with its own scoped token', async () => {
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions('analytics')),
        YdbTopicsModule.forFeature([ModuleWorker], 'analytics'),
      ],
      providers: [ModuleWorker],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'analytics'))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getTopicsToken('analytics'))
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await module.init();

    const token = getTopicsConsumerManagerToken('analytics');
    expect(token).not.toBe(YdbTopicsConsumerManager);
    expect(module.get(token)).toBeInstanceOf(YdbTopicsConsumerManager);
    expect(fake.plain[0].options.consumer).toBe('module-worker');
  });

  it('rejects a decorated provider that is not listed in forFeature', async () => {
    const name = 'listed-missing';
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions(name)),
        YdbTopicsModule.forFeature([], name),
      ],
      providers: [ModuleWorker],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, name))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getTopicsToken(name))
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await expect(module.init()).rejects.toThrow(
      'is registered as a provider but not listed in any ' +
        'YdbTopicsModule.forFeature',
    );
  });

  it('rejects a duplicate consumer name in one configuration', async () => {
    const name = 'duplicate-conn';
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions(name)),
        YdbTopicsModule.forFeature([DuplicateA, DuplicateB], name),
      ],
      providers: [DuplicateA, DuplicateB],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, name))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getTopicsToken(name))
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await expect(module.init()).rejects.toThrow(
      'Duplicate topic consumer name "duplicate-name" for connection ' +
        '"duplicate-conn": "DuplicateA" and "DuplicateB"',
    );
  });

  it('rejects a listed class that is not a provider', async () => {
    const name = 'unprovided-conn';
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions(name)),
        YdbTopicsModule.forFeature([NotAProvider], name),
      ],
      providers: [],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, name))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getTopicsToken(name))
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await expect(module.init()).rejects.toThrow(
      '"NotAProvider" is not a provider of any module',
    );
  });

  it('rejects a request-scoped consumer', async () => {
    const name = 'request-scope-conn';
    const fake = new FakeTopics();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions(name)),
        YdbTopicsModule.forFeature([RequestScopedWorker], name),
      ],
      providers: [RequestScopedWorker],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, name))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getTopicsToken(name))
      .useValue(asTopics(fake))
      .compile();
    openModules.push(module);
    await expect(module.init()).rejects.toThrow(
      'is request-scoped; topic consumers are long-lived offset readers',
    );
  });

  it('validates the connection of a listener-only feature module', async () => {
    const module = await Test.createTestingModule({
      imports: [YdbTopicsModule.forFeature([OnlyListener], 'missing-listener')],
      providers: [OnlyListener],
    }).compile();
    openModules.push(module);
    await expect(module.init()).rejects.toThrow(
      'No YDB configuration named "missing-listener" is registered',
    );
  });

  it('tracks the same consumer name on two connections and stops both', async () => {
    const fakeA = new FakeTopics();
    const fakeB = new FakeTopics();
    // One list, one manager: the registry key is connection + name, so the
    // duplicate check must not reject this pair.
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync(coreOptions('conn-a')),
        YdbCoreModule.forRootAsync(coreOptions('conn-b')),
        YdbTopicsModule.forFeature([SameNameOnA, SameNameOnB]),
      ],
      providers: [SameNameOnA, SameNameOnB],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'conn-a'))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getScopedToken(YDB_QUERY, 'conn-b'))
      .useValue(createMockExecutor().executor)
      .overrideProvider(getTopicsToken('conn-a'))
      .useValue(asTopics(fakeA))
      .overrideProvider(getTopicsToken('conn-b'))
      .useValue(asTopics(fakeB))
      .compile();
    openModules.push(module);
    await module.init();

    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    expect(fakeA.plain.map((entry) => entry.options.consumer)).toEqual([
      'shared-name',
    ]);
    expect(fakeB.plain.map((entry) => entry.options.consumer)).toEqual([
      'shared-name',
    ]);
    expect([...manager.handles().keys()].sort()).toEqual([
      'conn-a\u0000shared-name',
      'conn-b\u0000shared-name',
    ]);

    // An ambiguous name must not silently pick a connection.
    await expect(manager.start('shared-name')).rejects.toThrow(
      'exists on several connections',
    );

    await manager.stop('shared-name', { mode: 'drain' });
    expect(manager.handles().size).toBe(0);
    expect(fakeA.plain[0].handle.stopCalls).toEqual([{ mode: 'drain' }]);
    expect(fakeB.plain[0].handle.stopCalls).toEqual([{ mode: 'drain' }]);

    // An explicit connection addresses the restarted consumer.
    const restarted = await manager.start('shared-name', 'conn-a');
    expect(restarted.handles.get(sharedTopicA.path)).toBe(
      fakeA.plain[1].handle,
    );
    expect(manager.handles().has('conn-a\u0000shared-name')).toBe(true);
  });

  it('reports an unknown configuration on bootstrap', async () => {
    @YdbTopicConsumer(topic, { consumer: 'missing-config-worker' })
    class MissingConfigWorker {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    const module = await Test.createTestingModule({
      imports: [YdbTopicsModule.forFeature([MissingConfigWorker], 'missing')],
      providers: [MissingConfigWorker],
    }).compile();
    openModules.push(module);
    await expect(module.init()).rejects.toThrow(
      'No YDB configuration named "missing" is registered',
    );
  });
});
