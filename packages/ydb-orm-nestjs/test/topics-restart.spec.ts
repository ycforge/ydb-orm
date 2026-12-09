import 'reflect-metadata';
import {
  describe,
  it,
  expect,
  afterEach,
  beforeEach,
  jest,
} from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import {
  defineTopic,
  YdbTopics,
  type YdbConsumerFailure,
} from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  OnTopicBatch,
  OnTopicMessage,
  DEFAULT_RESTART_POLICY,
  backoffDelay,
  getTopicsConsumerManagerToken,
  getScopedToken,
  getTopicsToken,
  YDB_QUERY,
} from '../src/index.js';
import type {
  ResolvedRestartPolicy,
  YdbTopicsConsumerManager,
} from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const topic = defineTopic<{ id: string }>({ path: '/local/events' });
const secondTopic = defineTopic<{ id: string }>({
  path: '/local/events-audit',
});

@YdbTopicConsumer([topic, secondTopic], { consumer: 'multi-restart' })
class MultiTopicRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}

  @OnTopicMessage(secondTopic)
  onAudit(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'plain-restart' })
class PlainRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'batch-restart' })
class BatchRestartConsumer {
  @OnTopicBatch(topic)
  onBatch(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'tx-restart', transactional: true })
class TransactionalRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'limited-restart',
  restart: {
    maxAttempts: 2,
    backoffMs: 100,
    maxBackoffMs: 400,
    resetAfterMs: 10_000,
  },
})
class LimitedRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'stable-restart',
  restart: { backoffMs: 10, maxBackoffMs: 10, resetAfterMs: 1000 },
})
class StableRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'no-restart', restart: false })
class NoRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'zero-restart',
  restart: { maxAttempts: 0 },
})
class ZeroRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'critical-restart',
  critical: true,
  restart: { maxAttempts: 1, backoffMs: 100, maxBackoffMs: 100 },
})
class CriticalRestartConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'critical-down',
  critical: true,
  restart: false,
})
class CriticalDisabledConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'non-critical-down',
  restart: false,
})
class NonCriticalDisabledConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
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
let errorSpy: ReturnType<typeof jest.spyOn>;
let warnSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  jest.useFakeTimers();
  errorSpy = jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
  warnSpy = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const module of openModules) await module.close().catch(() => undefined);
  openModules = [];
  resetLiveConsumerLists();
  errorSpy?.mockRestore();
  warnSpy?.mockRestore();
  jest.useRealTimers();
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
  manager.restartJitter = () => 0;
  return { ...built, manager };
}

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function failure(consumer: string, topicPath = topic.path): YdbConsumerFailure {
  return {
    phase: 'handler',
    error: new Error(`${consumer} failed`),
    connectionName: 'default',
    topicPath,
    consumer,
    attempt: 1,
    commitCertainty: 'not-applied',
  };
}

function snapshot(manager: YdbTopicsConsumerManager) {
  return manager.stats()[0];
}

describe('topic consumer restart policy', () => {
  it('schedules a per-topic timer from the shared attempt counter', async () => {
    const { fake, manager } = await activeModule([MultiTopicRestartConsumer]);
    const byTopic = new Map(
      fake.plain.map((entry) => [entry.topic.path, entry]),
    );
    expect([...byTopic.keys()]).toEqual([topic.path, secondTopic.path]);

    // Topic A fails first: shared attempt 1 → 500 / 2 = 250 ms.
    byTopic.get(topic.path)!.handle.fail(failure('multi-restart', topic.path));
    await flush();
    expect(snapshot(manager)).toMatchObject({
      state: 'restarting',
      attempts: 1,
    });

    await jest.advanceTimersByTimeAsync(100);
    // Topic B fails: shared attempt 2 → 1000 / 2 = 500 ms. A's earlier timer
    // is intentionally not re-armed (documented shared-attempt semantics).
    byTopic
      .get(secondTopic.path)!
      .handle.fail(failure('multi-restart', secondTopic.path));
    await flush();
    expect(snapshot(manager).attempts).toBe(2);

    // A restarts 150 ms later (250 ms after its failure), B 500 ms after its.
    await jest.advanceTimersByTimeAsync(150);
    expect(fake.plain.map((entry) => entry.topic.path)).toEqual([
      topic.path,
      secondTopic.path,
      topic.path,
    ]);
    expect(snapshot(manager).state).toBe('restarting');

    await jest.advanceTimersByTimeAsync(350);
    expect(fake.plain.map((entry) => entry.topic.path)).toEqual([
      topic.path,
      secondTopic.path,
      topic.path,
      secondTopic.path,
    ]);
    expect(snapshot(manager).state).toBe('running');
  });

  it('a manualRegistration consumer gets the policy after an explicit start', async () => {
    @YdbTopicConsumer(topic, {
      consumer: 'manual-restart',
      manualRegistration: true,
    })
    class ManualRestartConsumer {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    const { fake, manager } = await activeModule([ManualRestartConsumer]);
    expect(fake.plain).toHaveLength(0);

    await manager.start('manual-restart');
    expect(fake.plain).toHaveLength(1);
    fake.plain[0].handle.fail(failure('manual-restart'));
    await flush();
    expect(snapshot(manager).state).toBe('restarting');
    await jest.advanceTimersByTimeAsync(250);
    expect(fake.plain).toHaveLength(2);
    expect(snapshot(manager).state).toBe('running');
  });

  it('restarts a failed plain consumer with exponential backoff', async () => {
    const { fake, manager } = await activeModule([PlainRestartConsumer]);
    fake.plain[0].handle.fail(failure('plain-restart'));
    await flush();

    expect(snapshot(manager)).toMatchObject({
      state: 'restarting',
      attempts: 1,
    });
    expect(snapshot(manager).nextRetryAt).toBeInstanceOf(Date);
    expect(snapshot(manager).stats).toMatchObject({
      state: 'restarting',
      attempts: 1,
    });
    expect(fake.plain).toHaveLength(1);

    // attempt 1: base 500 → jitter 0 → 250 ms.
    await jest.advanceTimersByTimeAsync(250);
    expect(fake.plain).toHaveLength(2);
    expect(snapshot(manager)).toMatchObject({
      state: 'running',
      attempts: 1,
    });
    expect(snapshot(manager).nextRetryAt).toBeUndefined();
  });

  it('restarts a failed batch consumer', async () => {
    const { fake, manager } = await activeModule([BatchRestartConsumer]);
    fake.plain[0].handle.fail(failure('batch-restart'));
    await flush();
    expect(snapshot(manager).state).toBe('restarting');
    await jest.advanceTimersByTimeAsync(250);
    expect(fake.plain).toHaveLength(2);
    expect(snapshot(manager).state).toBe('running');
  });

  it('restarts a failed transactional consumer', async () => {
    const { fake, manager } = await activeModule([
      TransactionalRestartConsumer,
    ]);
    fake.transactional[0].handle.fail(failure('tx-restart'));
    await flush();
    expect(snapshot(manager).state).toBe('restarting');
    await jest.advanceTimersByTimeAsync(500);
    expect(fake.transactional).toHaveLength(2);
    expect(snapshot(manager).state).toBe('running');
  });

  it('uses the default policy values', async () => {
    expect(DEFAULT_RESTART_POLICY).toEqual({
      maxAttempts: 5,
      backoffMs: 500,
      maxBackoffMs: 30_000,
      resetAfterMs: 60_000,
    });
    const { fake, manager } = await activeModule([PlainRestartConsumer]);
    fake.plain[0].handle.fail(failure('plain-restart'));
    await flush();
    const next = snapshot(manager).nextRetryAt!.getTime() - Date.now();
    expect(next).toBeGreaterThanOrEqual(250);
    expect(next).toBeLessThanOrEqual(500);
  });

  it('jitter stays within 50-100% of the exponential base', () => {
    const policy: ResolvedRestartPolicy = {
      enabled: true,
      maxAttempts: 5,
      backoffMs: 500,
      maxBackoffMs: 30_000,
      resetAfterMs: 60_000,
    };
    for (let attempts = 1; attempts <= 10; attempts++) {
      const base = Math.min(30_000, 500 * 2 ** (attempts - 1));
      expect(backoffDelay(attempts, policy, () => 0)).toBe(
        Math.round(base / 2),
      );
      expect(backoffDelay(attempts, policy, () => 1)).toBe(Math.round(base));
      expect(backoffDelay(attempts, policy, () => 0.5)).toBe(
        Math.round(base / 2 + 0.5 * (base / 2)),
      );
    }
  });

  it('restart: false fails immediately and manager.start() re-arms it', async () => {
    const { fake, manager } = await activeModule([NoRestartConsumer]);
    fake.plain[0].handle.fail(failure('no-restart'));
    await flush();
    // Restarts are disabled: no restart attempts are counted.
    expect(snapshot(manager)).toMatchObject({
      state: 'failed',
      attempts: 0,
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'consumer "no-restart" failed; restart is disabled',
      ),
      expect.anything(),
    );
    expect(manager.healthSummary()).toMatchObject({ failed: 1 });
    expect(manager.handles().size).toBe(0);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(fake.plain).toHaveLength(1);

    await manager.start('no-restart');
    expect(fake.plain).toHaveLength(2);
    expect(snapshot(manager)).toMatchObject({
      state: 'running',
      attempts: 0,
    });
  });

  it('maxAttempts 0 fails immediately with no restart attempts', async () => {
    const { fake, manager } = await activeModule([ZeroRestartConsumer]);
    fake.plain[0].handle.fail(failure('zero-restart'));
    await flush();
    expect(snapshot(manager)).toMatchObject({
      state: 'failed',
      attempts: 0,
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fake.plain).toHaveLength(1);
  });

  it('enters failed after maxAttempts and stays there', async () => {
    const { fake, manager } = await activeModule([LimitedRestartConsumer]);
    fake.plain[0].handle.fail(failure('limited-restart'));
    await flush();
    expect(snapshot(manager).attempts).toBe(1);

    await jest.advanceTimersByTimeAsync(50); // 100 / 2
    expect(fake.plain).toHaveLength(2);
    fake.plain[1].handle.fail(failure('limited-restart'));
    await flush();
    expect(snapshot(manager)).toMatchObject({
      state: 'restarting',
      attempts: 2,
    });

    await jest.advanceTimersByTimeAsync(100); // base 200 / 2
    expect(fake.plain).toHaveLength(3);
    fake.plain[2].handle.fail(failure('limited-restart'));
    await flush();

    expect(snapshot(manager).state).toBe('failed');
    expect(manager.healthSummary()).toMatchObject({
      failed: 1,
      restarting: 0,
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fake.plain).toHaveLength(3);

    // Circuit breaker: only a manual start() re-arms, resetting attempts.
    await manager.start('limited-restart');
    expect(fake.plain).toHaveLength(4);
    expect(snapshot(manager)).toMatchObject({
      state: 'running',
      attempts: 0,
    });
  });

  it('cancels the pending restart on stop(name)', async () => {
    const { fake, manager } = await activeModule([PlainRestartConsumer]);
    fake.plain[0].handle.fail(failure('plain-restart'));
    await flush();
    expect(snapshot(manager).state).toBe('restarting');

    await manager.stop('plain-restart');
    expect(snapshot(manager).state).toBe('stopped');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fake.plain).toHaveLength(1);
  });

  it('cancels timers on application shutdown and never restarts', async () => {
    const { fake, manager, module } = await activeModule([
      PlainRestartConsumer,
    ]);
    fake.plain[0].handle.fail(failure('plain-restart'));
    await flush();
    expect(snapshot(manager).state).toBe('restarting');

    await module.close();
    openModules = [];
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fake.plain).toHaveLength(1);
    expect(snapshot(manager).state).toBe('stopped');
    expect(manager.healthSummary().criticalDown).toBe(0);
  });

  it('a failed restart increments attempts and schedules the next one', async () => {
    const { fake, manager } = await activeModule([PlainRestartConsumer]);
    fake.plain[0].handle.fail(failure('plain-restart'));
    await flush();
    fake.failStart = new Error('still down');

    await jest.advanceTimersByTimeAsync(250);
    expect(fake.plain).toHaveLength(1);
    expect(snapshot(manager)).toMatchObject({
      state: 'restarting',
      attempts: 2,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('attempt 2/5'),
    );

    await jest.advanceTimersByTimeAsync(500); // base 1000 / 2
    expect(fake.plain).toHaveLength(2);
    expect(snapshot(manager).state).toBe('running');
  });

  it('resets the attempt counter after a stable period (resetAfterMs)', async () => {
    const { fake, manager } = await activeModule([StableRestartConsumer]);
    fake.plain[0].handle.fail(failure('stable-restart'));
    await flush();
    expect(snapshot(manager).attempts).toBe(1);

    await jest.advanceTimersByTimeAsync(5); // base 10 / 2
    expect(fake.plain).toHaveLength(2);
    expect(snapshot(manager).attempts).toBe(1);

    await jest.advanceTimersByTimeAsync(1000); // resetAfterMs
    expect(snapshot(manager).attempts).toBe(0);

    fake.plain[1].handle.fail(failure('stable-restart'));
    await flush();
    expect(snapshot(manager).attempts).toBe(1);
    expect(snapshot(manager).state).toBe('restarting');
  });

  it('cumulative counters survive a restart', async () => {
    const { fake, manager } = await activeModule([PlainRestartConsumer]);
    fake.plain[0].handle.stats.messages = 5;
    fake.plain[0].handle.stats.batches = 2;
    fake.plain[0].handle.stats.deadLettered = 1;
    fake.plain[0].handle.fail(failure('plain-restart'));
    await flush();
    expect(snapshot(manager).stats).toMatchObject({
      messages: 5,
      batches: 2,
      deadLettered: 1,
      failures: 1,
    });

    await jest.advanceTimersByTimeAsync(250);
    fake.plain[1].handle.stats.messages = 2;
    expect(snapshot(manager).stats).toMatchObject({
      messages: 7,
      batches: 2,
      deadLettered: 1,
      failures: 1,
    });
  });

  it('a stale completion does not overwrite the restarted topic', async () => {
    const { fake, manager } = await activeModule([PlainRestartConsumer]);
    const first = fake.plain[0].handle;
    first.fail(failure('plain-restart'));
    await flush();
    await jest.advanceTimersByTimeAsync(250);
    const restarted = fake.plain[1].handle;
    expect(snapshot(manager).state).toBe('running');

    // A late settle of the replaced handle must be ignored.
    await first.stop({ mode: 'abort' });
    await flush();
    expect(snapshot(manager).state).toBe('running');
    expect(
      manager
        .handles()
        .get('default\u0000plain-restart')!
        .handles.get(topic.path),
    ).toBe(restarted);
  });

  it('bootstrap start failure enters the restart policy', async () => {
    const fake = new FakeTopics();
    fake.failStart = new Error('topic not ready');
    const { module } = await build([PlainRestartConsumer], fake);
    const manager = module.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    manager.restartJitter = () => 0;
    await module.init();

    expect(snapshot(manager)).toMatchObject({
      state: 'restarting',
      attempts: 1,
    });
    await jest.advanceTimersByTimeAsync(250);
    expect(fake.plain).toHaveLength(1);
    expect(snapshot(manager).state).toBe('running');
  });

  it('reports restarting and criticalDown in healthSummary', async () => {
    const { fake, manager } = await activeModule([CriticalRestartConsumer]);
    fake.plain[0].handle.fail(failure('critical-restart'));
    await flush();

    // A transient restart is not a readiness failure.
    expect(manager.healthSummary()).toMatchObject({
      restarting: 1,
      failed: 0,
      criticalDown: 0,
    });
    expect(manager.healthSummary().details[0]).toMatchObject({
      consumer: 'critical-restart',
      critical: true,
      state: 'restarting',
      attempts: 1,
    });
    expect(manager.healthSummary().details[0].nextRetryAt).toBeInstanceOf(Date);

    await jest.advanceTimersByTimeAsync(50);
    fake.plain[1].handle.fail(failure('critical-restart'));
    await flush();
    expect(manager.healthSummary()).toMatchObject({
      failed: 1,
      criticalDown: 1,
    });
  });

  it('criticalDown counts only critical consumers', async () => {
    const { fake, manager } = await activeModule([
      CriticalDisabledConsumer,
      NonCriticalDisabledConsumer,
    ]);
    for (const entry of fake.plain)
      entry.handle.fail(failure(entry.options.consumer));
    await flush();
    expect(manager.healthSummary()).toMatchObject({
      failed: 2,
      criticalDown: 1,
    });
  });

  it('validates the restart option and the critical flag', async () => {
    @YdbTopicConsumer(topic, {
      consumer: 'bad-max-attempts',
      restart: { maxAttempts: -1 },
    })
    class BadMaxAttempts {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    @YdbTopicConsumer(topic, {
      consumer: 'bad-backoff',
      restart: { backoffMs: 0 },
    })
    class BadBackoff {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    @YdbTopicConsumer(topic, {
      consumer: 'bad-max-backoff',
      restart: { backoffMs: 100, maxBackoffMs: 50 },
    })
    class BadMaxBackoff {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    @YdbTopicConsumer(topic, {
      consumer: 'bad-reset',
      restart: { resetAfterMs: 0 },
    })
    class BadReset {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    @YdbTopicConsumer(topic, {
      consumer: 'bad-critical',
      critical: 'yes' as never,
    })
    class BadCritical {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }

    const cases: Array<[new () => object, string, string]> = [
      [
        BadMaxAttempts,
        'mt-bad-1',
        'restart.maxAttempts must be an integer >= 0',
      ],
      [BadBackoff, 'mt-bad-2', 'restart.backoffMs must be an integer >= 1'],
      [
        BadMaxBackoff,
        'mt-bad-3',
        'restart.maxBackoffMs must be an integer between backoffMs and 2147483647',
      ],
      [BadReset, 'mt-bad-4', 'restart.resetAfterMs must be an integer >= 1'],
      [BadCritical, 'mt-bad-5', 'critical must be a boolean'],
    ];
    for (const [cls, name, message] of cases) {
      const { module } = await build([cls], new FakeTopics(), name);
      await expect(module.init()).rejects.toThrow(message);
    }
  });
});
