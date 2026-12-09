import 'reflect-metadata';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import {
  defineTopic,
  YdbTopics,
  type YdbConsumeContext,
  type YdbConsumedMessage,
  type YdbConsumerFailure,
  type YdbExecutor,
  type YdbTransactionManager,
} from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  OnTopicBatch,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
  getTransactionManagerToken,
  getScopedToken,
  getTopicsToken,
  YDB_QUERY,
} from '../src/index.js';
import type { YdbTopicsConsumerManager } from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const topic = defineTopic<{ id: string }>({ path: '/local/notifications' });
const fnFailures: YdbConsumerFailure[] = [];
const deadLetters: Array<{
  messages: readonly YdbConsumedMessage<unknown>[];
  failure: YdbConsumerFailure;
}> = [];
const seenContexts: Array<YdbConsumeContext & { trx?: YdbExecutor }> = [];

@YdbTopicConsumer(topic, { consumer: 'log-policy' })
class LogPolicyConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, { consumer: 'stop-policy', onError: 'stop' })
class StopPolicyConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'fn-policy',
  onError: (failure) => fnFailures.push(failure),
})
class FnPolicyConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'dead-letter',
  deadLetter: (messages, failure) => {
    deadLetters.push({ messages, failure });
  },
})
class DeadLetterConsumer {
  @OnTopicMessage(topic)
  onMessage(message: YdbConsumedMessage<{ id: string }>): void {
    if (message.value.id === 'bad') throw new Error('poison');
  }
}

@YdbTopicConsumer(topic, {
  consumer: 'batch-worker',
  partialFailure: 'per-partition',
})
class BatchConsumer {
  @OnTopicBatch(topic, { batchSize: 50, waitMs: 100 })
  onBatch(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'tx-worker',
  transactional: true,
  timeout: 1234,
})
class TransactionalConsumer {
  @OnTopicMessage(topic)
  onMessage(
    _message: YdbConsumedMessage<{ id: string }>,
    ctx: YdbConsumeContext & { trx?: YdbExecutor },
  ): void {
    seenContexts.push(ctx);
  }
}

@YdbTopicConsumer(topic, {
  consumer: 'tx-batch',
  transactional: true,
})
class TransactionalBatchConsumer {
  @OnTopicBatch(topic, { batchSize: 25 })
  onBatch(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'tx-invalid',
  transactional: true,
  partialFailure: 'per-partition',
})
class TransactionalPartialConsumer {
  @OnTopicBatch(topic)
  onBatch(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'tx-wait',
  transactional: true,
  waitMs: 10,
})
class TransactionalWaitConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'tx-big',
  transactional: true,
  batchSize: 101,
})
class TransactionalBigBatchConsumer {
  @OnTopicBatch(topic)
  onBatch(): void {}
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

afterEach(async () => {
  for (const module of openModules) await module.close().catch(() => undefined);
  openModules = [];
  resetLiveConsumerLists();
  errorSpy?.mockRestore();
  fnFailures.length = 0;
  deadLetters.length = 0;
  seenContexts.length = 0;
});

async function build(
  classes: readonly (new () => object)[],
  fake = new FakeTopics(),
  name?: string,
): Promise<{ module: TestingModule; fake: FakeTopics }> {
  const queryOverride = name
    ? {
        token: getScopedToken(YDB_QUERY, name),
        value: createMockExecutor().executor,
      }
    : { token: YDB_QUERY, value: createMockExecutor().executor };
  const topicsOverride = name
    ? { token: getTopicsToken(name), value: asTopics(fake) }
    : { token: YdbTopics, value: asTopics(fake) };
  const module = await Test.createTestingModule({
    imports: [
      YdbCoreModule.forRootAsync(coreOptions(name)),
      YdbTopicsModule.forFeature(classes, name),
    ],
    providers: [...classes],
  })
    .overrideProvider(queryOverride.token)
    .useValue(queryOverride.value)
    .overrideProvider(topicsOverride.token)
    .useValue(topicsOverride.value)
    .compile();
  openModules.push(module);
  return { module, fake };
}

async function activeModule(
  classes: readonly (new () => object)[],
  fake = new FakeTopics(),
): Promise<{
  module: TestingModule;
  fake: FakeTopics;
  manager: YdbTopicsConsumerManager;
}> {
  const built = await build(classes, fake);
  await built.module.init();
  const manager = built.module.get<YdbTopicsConsumerManager>(
    getTopicsConsumerManagerToken(),
  );
  return { ...built, manager };
}

const failure = (phase: YdbConsumerFailure['phase'] = 'handler') => ({
  phase,
  error: new Error('boom'),
  connectionName: 'default',
  topicPath: topic.path,
  consumer: 'x',
  attempt: 1,
});

function consumedMessage(value: unknown): YdbConsumedMessage<unknown> {
  return {
    value,
    topicPath: topic.path,
    partitionId: 1n,
    offset: 1n,
    producer: 'p',
    seqNo: 1n,
    metadata: {},
    messageId: `${topic.path}:1:1`,
  };
}

const context: YdbConsumeContext = {
  connectionName: 'default',
  topicPath: topic.path,
  consumer: 'x',
  attempt: 1,
  signal: new AbortController().signal,
};

describe('topic consumer semantics', () => {
  it('logs by default and does not stop the consumer', async () => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { fake } = await activeModule([LogPolicyConsumer]);
    const entry = fake.plain[0];
    entry.options.onError(failure());
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('phase "handler"'),
      expect.anything(),
    );
    expect(entry.handle.stopCalls).toEqual([]);
  });

  it('stops the consumer with abort on onError: "stop"', async () => {
    const { fake } = await activeModule([StopPolicyConsumer]);
    const entry = fake.plain[0];
    entry.options.onError(failure());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entry.handle.stopCalls).toEqual([{ mode: 'abort' }]);
  });

  it('calls a custom onError callback', async () => {
    const { fake } = await activeModule([FnPolicyConsumer]);
    const reported = failure();
    fake.plain[0].options.onError(reported);
    expect(fnFailures).toEqual([reported]);
  });

  it('calls deadLetter only for a handler-phase failure with the decoded batch', async () => {
    const { fake } = await activeModule([DeadLetterConsumer]);
    const entry = fake.plain[0];
    await expect(
      entry.handler([consumedMessage({ id: 'bad' })], context),
    ).rejects.toThrow('poison');

    const reported = failure('handler');
    entry.options.onError(reported);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].messages[0].value).toEqual({ id: 'bad' });
    expect(deadLetters[0].failure).toBe(reported);

    entry.options.onError(failure('commit'));
    expect(deadLetters).toHaveLength(1);
  });

  it('passes batch options and partialFailure to the plain consumer', async () => {
    const { fake } = await activeModule([BatchConsumer]);
    const entry = fake.plain[0];
    expect(entry.options).toMatchObject({
      consumer: 'batch-worker',
      batchSize: 50,
      waitMs: 100,
      partialFailure: 'per-partition',
    });
    const batch = [consumedMessage({ id: '1' }), consumedMessage({ id: '2' })];
    await entry.handler(batch, context);
  });

  it('reads single delivery with batchSize 1 even when the option is larger', async () => {
    @YdbTopicConsumer(topic, { consumer: 'single', batchSize: 50 })
    class SingleConsumer {
      @OnTopicMessage(topic)
      onMessage(): void {}
    }
    const { fake } = await activeModule([SingleConsumer]);
    expect(fake.plain[0].options.batchSize).toBe(1);
  });

  it('starts a transactional consumer through consumeTransactional', async () => {
    const { fake, module } = await activeModule([TransactionalConsumer]);
    const entry = fake.transactional[0];
    expect(entry.options).toMatchObject({
      consumer: 'tx-worker',
      batchSize: 1,
      waitMs: 0,
      isolation: 'serializableReadWrite',
      timeout: 1234,
    });
    expect(entry.options.transactions).toBe(
      module.get<YdbTransactionManager>(getTransactionManagerToken('default')),
    );

    const trx = (() => undefined) as unknown as YdbExecutor;
    const message = consumedMessage({ id: '1' });
    await entry.handler([message], { ...context, trx });
    expect(seenContexts[0].trx).toBe(trx);
  });

  it('passes transactional batch options and defaults waitMs to 0', async () => {
    const { fake } = await activeModule([TransactionalBatchConsumer]);
    expect(fake.transactional[0].options).toMatchObject({
      consumer: 'tx-batch',
      batchSize: 25,
      waitMs: 0,
    });
  });

  it('rejects transactional partialFailure', async () => {
    const { module } = await build(
      [TransactionalPartialConsumer],
      new FakeTopics(),
      'tx-partial-conn',
    );
    await expect(module.init()).rejects.toThrow(
      'partialFailure is not supported',
    );
  });

  it('rejects a nonzero transactional waitMs', async () => {
    const { module } = await build(
      [TransactionalWaitConsumer],
      new FakeTopics(),
      'tx-wait-conn',
    );
    await expect(module.init()).rejects.toThrow('waitMs must be 0');
  });

  it('rejects a transactional batch bigger than 100', async () => {
    const { module } = await build(
      [TransactionalBigBatchConsumer],
      new FakeTopics(),
      'tx-big-conn',
    );
    await expect(module.init()).rejects.toThrow('batchSize 100 is the maximum');
  });

  it('marks the consumer failed when the transactional delivery fails', async () => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { fake, manager } = await activeModule([TransactionalConsumer]);
    fake.transactional[0].handle.fail(failure('handler'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(manager.healthSummary()).toMatchObject({
      restarting: 1,
      running: 0,
    });
  });
});
