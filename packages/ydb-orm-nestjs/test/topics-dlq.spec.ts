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
  TopicConsumerError,
  YdbTopics,
  type YdbConsumerFailure,
  type YdbInvalidMessage,
} from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbTopicsModule,
  YdbTopicConsumer,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
  getScopedToken,
  getTopicsToken,
  YDB_QUERY,
} from '../src/index.js';
import type { YdbTopicsConsumerManager } from '../src/topics/index.js';
import { resetLiveConsumerLists } from '../src/topics/topic-consumer.registry.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { FakeTopics, asTopics } from './helpers/fake-topics.js';

const topic = defineTopic<{ id: string }>({ path: '/local/events' });

const invalidSeen: Array<{
  invalid: YdbInvalidMessage;
  failure: YdbConsumerFailure;
}> = [];
const deadLetters: YdbConsumerFailure[] = [];
const reportedFailures: YdbConsumerFailure[] = [];

@YdbTopicConsumer(topic, {
  consumer: 'dlq-worker',
  onInvalidMessage: 'dead-letter',
  deadLetterInvalid(invalid, failure) {
    invalidSeen.push({ invalid, failure });
  },
})
class DlqConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'dlq-fail',
  onInvalidMessage: 'dead-letter',
  deadLetterInvalid() {
    throw new Error('dlq unavailable');
  },
})
class FailingDlqConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'dlq-both',
  onInvalidMessage: 'dead-letter',
  deadLetterInvalid() {
    // The handler-phase hook must never run for an invalid message.
  },
  deadLetter(_messages, failure) {
    deadLetters.push(failure);
  },
})
class BothHooksConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'dlq-observed',
  onInvalidMessage: 'dead-letter',
  deadLetterInvalid() {
    return Promise.reject(new Error('dlq write failed'));
  },
  onError(failure) {
    reportedFailures.push(failure);
  },
})
class ObservedDlqConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'tx-dlq',
  transactional: true,
  onInvalidMessage: 'dead-letter',
  deadLetterInvalid(invalid) {
    invalidSeen.push({
      invalid,
      failure: {
        phase: invalid.phase,
        error: invalid.error,
        connectionName: 'default',
        topicPath: invalid.topicPath,
        consumer: 'tx-dlq',
        attempt: 1,
      },
    });
  },
})
class TransactionalDlqConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'dlq-without-hook',
  onInvalidMessage: 'dead-letter',
})
class MissingHookConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

@YdbTopicConsumer(topic, {
  consumer: 'hook-without-policy',
  deadLetterInvalid() {
    // no policy
  },
})
class MissingPolicyConsumer {
  @OnTopicMessage(topic)
  onMessage(): void {}
}

const invalidMessage: YdbInvalidMessage = {
  topicPath: topic.path,
  partitionId: 3n,
  offset: 7n,
  producer: 'producer-a',
  seqNo: 7n,
  createdAt: new Date('2026-12-09T00:00:00.000Z'),
  metadata: { trace: new Uint8Array([1]) },
  payload: new Uint8Array([0xff, 0xfe]),
  error: new Error('malformed json'),
  phase: 'decode',
};

function decodeFailure(): YdbConsumerFailure {
  return {
    phase: 'decode',
    error: invalidMessage.error,
    connectionName: 'default',
    topicPath: topic.path,
    consumer: 'dlq-both',
    attempt: 1,
    offsets: [
      {
        topicPath: topic.path,
        partitionId: 3n,
        first: 7n,
        last: 7n,
      },
    ],
    commitCertainty: 'not-applied',
  };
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

beforeEach(() => {
  errorSpy = jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const module of openModules) await module.close().catch(() => undefined);
  openModules = [];
  resetLiveConsumerLists();
  errorSpy?.mockRestore();
  invalidSeen.length = 0;
  deadLetters.length = 0;
  reportedFailures.length = 0;
});

async function build(
  classes: readonly (new () => object)[],
  name?: string,
): Promise<{ module: TestingModule; fake: FakeTopics }> {
  const queryToken = name ? getScopedToken(YDB_QUERY, name) : YDB_QUERY;
  const topicsToken = name ? getTopicsToken(name) : YdbTopics;
  const fake = new FakeTopics();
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

async function activeModule(classes: readonly (new () => object)[]): Promise<{
  module: TestingModule;
  fake: FakeTopics;
  manager: YdbTopicsConsumerManager;
}> {
  const built = await build(classes);
  await built.module.init();
  const manager = built.module.get<YdbTopicsConsumerManager>(
    getTopicsConsumerManagerToken(),
  );
  return { ...built, manager };
}

describe('topic consumer decode-aware DLQ', () => {
  it('passes onInvalidMessage dead-letter and the hook to the core consumer', async () => {
    const { fake } = await activeModule([DlqConsumer]);
    const entry = fake.plain[0];
    expect(entry.options.onInvalidMessage).toBe('dead-letter');
    expect(typeof entry.options.deadLetterInvalid).toBe('function');
  });

  it('deadLetterInvalid receives the invalid message and a failure with offsets', async () => {
    const { fake } = await activeModule([DlqConsumer]);
    await fake.plain[0].options.deadLetterInvalid(invalidMessage);
    expect(invalidSeen).toHaveLength(1);
    const [seen] = invalidSeen;
    expect(seen.invalid).toBe(invalidMessage);
    expect(seen.invalid.payload).toBe(invalidMessage.payload);
    expect(seen.failure).toMatchObject({
      phase: 'decode',
      consumer: 'dlq-worker',
      topicPath: topic.path,
      commitCertainty: 'not-applied',
      offsets: [
        {
          topicPath: topic.path,
          partitionId: 3n,
          first: 7n,
          last: 7n,
        },
      ],
    });
    expect(seen.failure.error).toBe(invalidMessage.error);
  });

  it('transactional options carry the invalid policy through consumeTransactional', async () => {
    const { fake } = await activeModule([TransactionalDlqConsumer]);
    const entry = fake.transactional[0];
    expect(entry.options.onInvalidMessage).toBe('dead-letter');
    expect(typeof entry.options.deadLetterInvalid).toBe('function');
    await entry.options.deadLetterInvalid!(invalidMessage);
    expect(invalidSeen).toHaveLength(1);
    expect(invalidSeen[0].invalid).toBe(invalidMessage);
  });

  it('handler-phase deadLetter is not called for invalid messages', async () => {
    const { fake } = await activeModule([BothHooksConsumer]);
    const entry = fake.plain[0];
    await entry.options.deadLetterInvalid(invalidMessage);
    entry.options.onError(decodeFailure());
    expect(deadLetters).toEqual([]);
  });

  it('rejects dead-letter without deadLetterInvalid at bootstrap', async () => {
    const { module } = await build([MissingHookConsumer], 'dlq-missing-hook');
    await expect(module.init()).rejects.toThrow(
      `Topic consumer "dlq-without-hook": onInvalidMessage 'dead-letter' requires a deadLetterInvalid hook.`,
    );
  });

  it('rejects deadLetterInvalid without the policy at bootstrap', async () => {
    const { module } = await build(
      [MissingPolicyConsumer],
      'dlq-missing-policy',
    );
    await expect(module.init()).rejects.toThrow(
      `Topic consumer "hook-without-policy": deadLetterInvalid requires onInvalidMessage 'dead-letter'.`,
    );
  });

  it('a dead-letter failure keeps the Nest error in the core cause chain and schedules a restart', async () => {
    const { fake, manager } = await activeModule([FailingDlqConsumer]);
    const entry = fake.plain[0];
    const nestError = await entry.options
      .deadLetterInvalid(invalidMessage)
      .catch((error: unknown) => error);
    expect(nestError).toBeInstanceOf(Error);
    expect((nestError as Error).message).toBe(
      `Topic consumer "dlq-fail" deadLetterInvalid failed for ${topic.path}:3:7.`,
    );
    expect(((nestError as Error).cause as Error).message).toBe(
      'dlq unavailable',
    );

    // The core wraps the manager error into a TopicConsumerError and reports
    // the failed delivery (no commit) and the terminal state.
    const failure = decodeFailure();
    const wrapped: YdbConsumerFailure = {
      ...failure,
      error: new TopicConsumerError(
        'decode',
        `Topic dead-letter hook failed for ${topic.path}:3:7.`,
        nestError,
        [
          {
            topicPath: topic.path,
            partitionId: 3n,
            first: 7n,
            last: 7n,
          },
        ],
      ),
    };
    entry.options.onError(wrapped);
    entry.handle.fail(wrapped);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(manager.healthSummary()).toMatchObject({
      restarting: 1,
      running: 0,
    });
    expect(manager.stats()[0].stats).toMatchObject({
      state: 'restarting',
      deadLettered: 0,
      lastFailure: {
        phase: 'decode',
        commitCertainty: 'not-applied',
      },
    });
    const lastFailure = manager.stats()[0].stats.lastFailure!;
    expect(lastFailure.error).toBeInstanceOf(TopicConsumerError);
    expect((lastFailure.error as Error).message).toBe(
      `Topic dead-letter hook failed for ${topic.path}:3:7.`,
    );
    expect(((lastFailure.error as Error).cause as Error).message).toBe(
      `Topic consumer "dlq-fail" deadLetterInvalid failed for ${topic.path}:3:7.`,
    );
    expect(((lastFailure.error as Error).cause as Error).cause).toBeInstanceOf(
      Error,
    );
    expect(
      (((lastFailure.error as Error).cause as Error).cause as Error).message,
    ).toBe('dlq unavailable');
  });

  it('onError receives phase, offsets and commitCertainty for an invalid failure', async () => {
    const { fake } = await activeModule([ObservedDlqConsumer]);
    const entry = fake.plain[0];
    const failure = decodeFailure();
    entry.options.onError(failure);
    expect(reportedFailures).toEqual([failure]);
    expect(reportedFailures[0]).toMatchObject({
      phase: 'decode',
      commitCertainty: 'not-applied',
      offsets: [{ partitionId: 3n, first: 7n, last: 7n }],
    });
  });

  it('stats expose deadLettered after a committed batch', async () => {
    const { fake, manager } = await activeModule([DlqConsumer]);
    fake.plain[0].handle.stats.deadLettered = 2;
    expect(manager.stats()[0].stats.deadLettered).toBe(2);
  });
});
