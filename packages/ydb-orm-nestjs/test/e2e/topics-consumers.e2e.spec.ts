import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import {
  Injectable,
  Module,
  type INestApplicationContext,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  CreateTopicRequestSchema,
  DropTopicRequestSchema,
  TopicServiceDefinition,
} from '@ydbjs/api/topic';
import type { Driver } from '@ydbjs/core';
import { createAuth } from '@ycforge/auth';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTopics,
  YdbTransactionManager,
  createDriver,
  defineTopic,
  type YdbConsumedMessage,
  type YdbConsumeContext,
  type YdbExecutor,
  type YdbRepository,
} from '@ycforge/ydb-orm';
import {
  InjectRepository,
  YdbOrmModule,
  YdbTopicConsumer,
  YdbTopicsConsumerManager,
  YdbTopicsModule,
  OnTopicBatch,
  OnTopicMessage,
  getRepositoryToken,
  getTopicsConsumerManagerToken,
} from '../../src/index.js';

const endpoint = process.env.YDB_ENDPOINT;
const describeE2e = endpoint ? describe : describe.skip;

const RUN_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const CONSUMER = 'e2e-consumer';
const TX_CONSUMER = `${CONSUMER}-tx`;
const BATCH_CONSUMER = `${CONSUMER}-batch`;

function databasePath(url: string): string {
  const parsed = new URL(url);
  return (
    parsed.searchParams.get('database') ??
    (parsed.pathname !== '/' ? parsed.pathname : '/local')
  );
}

function authOptions() {
  return createAuth({
    type: (process.env.YDB_AUTH_TYPE ?? 'anonymous') as 'anonymous',
  });
}

/**
 * CI runs YDB in Docker: discovery returns the container id as a peer address,
 * which the runner cannot resolve. Every driver in this suite must disable it,
 * exactly like `nest-bootstrap.e2e.spec.ts` does.
 */
function discoveryOptions() {
  return process.env.YDB_DISABLE_DISCOVERY
    ? { driverOptions: { 'ydb.sdk.enable_discovery': false } }
    : {};
}

const basePath = endpoint ? databasePath(endpoint) : '/local';
const notificationPath = `${basePath}/nest_topics_consumers_${RUN_ID}`;
const batchPath = `${basePath}/nest_topics_consumers_batch_${RUN_ID}`;
const notificationTopic = defineTopic<{ id: string; text: string }>({
  path: notificationPath,
});
const batchTopic = defineTopic<{ id: string; text: string }>({
  path: batchPath,
});

// eslint-disable-next-line @ycforge/ydb-orm/valid-entity-table-name -- per-run e2e table name
@YdbEntity(`nest_topic_consumer_rows_${RUN_ID}`)
class NotificationEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  text!: string;

  @YdbColumn('Utf8')
  messageId!: string;
}

const delivered: Array<{ id: string; text: string }> = [];
const batches: number[] = [];
let transactionalFailures = 0;

@Injectable()
@YdbTopicConsumer(notificationTopic, {
  consumer: CONSUMER,
  waitMs: 200,
})
class NotificationsConsumer {
  @OnTopicMessage(notificationTopic)
  onMessage(message: YdbConsumedMessage<{ id: string; text: string }>): void {
    delivered.push(message.value);
  }
}

@Injectable()
@YdbTopicConsumer(batchTopic, {
  consumer: BATCH_CONSUMER,
  partialFailure: 'per-partition',
})
class BatchConsumer {
  @OnTopicBatch(batchTopic, { batchSize: 10, waitMs: 500 })
  onBatch(
    messages: readonly YdbConsumedMessage<{ id: string; text: string }>[],
  ): void {
    batches.push(messages.length);
  }
}

@Injectable()
@YdbTopicConsumer(notificationTopic, {
  consumer: TX_CONSUMER,
  transactional: true,
})
class TransactionalConsumer {
  constructor(
    @InjectRepository(NotificationEntity)
    private readonly notifications: YdbRepository<NotificationEntity>,
  ) {}

  @OnTopicMessage(notificationTopic)
  async onMessage(
    message: YdbConsumedMessage<{ id: string; text: string }>,
    ctx: YdbConsumeContext & { trx: YdbExecutor },
  ): Promise<void> {
    if (message.value.text === 'fail') {
      transactionalFailures++;
      throw new Error('transactional handler failure');
    }
    const entity = new NotificationEntity();
    entity.text = message.value.text;
    entity.messageId = message.value.id;
    // The row and the consumer offset commit atomically with the transaction.
    await this.notifications.save(entity, { trx: ctx.trx });
  }
}

@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({
        endpoint: endpoint!,
        auth: authOptions(),
        sync: true,
        ...discoveryOptions(),
      }),
    }),
    YdbOrmModule.forFeature([NotificationEntity]),
    YdbTopicsModule.forFeature([
      NotificationsConsumer,
      BatchConsumer,
      TransactionalConsumer,
    ]),
  ],
  providers: [NotificationsConsumer, BatchConsumer, TransactionalConsumer],
})
class TopicsConsumersE2eModule {}

async function withDriver<T>(fn: (driver: Driver) => Promise<T>): Promise<T> {
  const driver = await createDriver({
    endpoint: endpoint!,
    auth: authOptions(),
    ...discoveryOptions(),
  });
  try {
    return await fn(driver);
  } finally {
    driver.close();
  }
}

async function provisionTopics(): Promise<void> {
  await withDriver(async (driver) => {
    const client = driver.createClient(TopicServiceDefinition);
    await client.createTopic(
      create(CreateTopicRequestSchema, {
        path: notificationPath,
        partitioningSettings: { minActivePartitions: 1n },
        consumers: [{ name: CONSUMER }, { name: TX_CONSUMER }],
      }),
    );
    await client.createTopic(
      create(CreateTopicRequestSchema, {
        path: batchPath,
        partitioningSettings: { minActivePartitions: 1n },
        consumers: [{ name: BATCH_CONSUMER }],
      }),
    );
  });
}

async function dropTopics(): Promise<void> {
  await withDriver(async (driver) => {
    const client = driver.createClient(TopicServiceDefinition);
    for (const path of [notificationPath, batchPath]) {
      await client
        .dropTopic(create(DropTopicRequestSchema, { path }))
        .catch(() => undefined);
    }
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

describeE2e('NestJS declarative topic consumers against a real YDB', () => {
  let app: INestApplicationContext;

  beforeAll(async () => {
    await provisionTopics();
    app = await NestFactory.createApplicationContext(TopicsConsumersE2eModule, {
      logger: false,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await dropTopics().catch(() => undefined);
  }, 60_000);

  it('delivers a typed message to a declarative consumer', async () => {
    const topics = app.get(YdbTopics);
    await topics.publish(notificationTopic, { id: 'one', text: 'hello' });
    await waitFor(
      () => delivered.some((entry) => entry.id === 'one'),
      'message was not delivered',
    );
    expect(delivered.find((entry) => entry.id === 'one')?.text).toBe('hello');
  });

  it('processes a batch with partialFailure enabled', async () => {
    const topics = app.get(YdbTopics);
    await topics.publishMany(batchTopic, [
      { value: { id: 'b1', text: 'first' } },
      { value: { id: 'b2', text: 'second' } },
    ]);
    await waitFor(
      () => batches.some((size) => size >= 2),
      'batch was not delivered',
    );
  });

  it('commits the table row and the offset atomically', async () => {
    const topics = app.get(YdbTopics);
    const messageId = randomUUID();
    await topics.publish(notificationTopic, {
      id: messageId,
      text: 'committed',
    });
    const repository = app.get<YdbRepository<NotificationEntity>>(
      getRepositoryToken(NotificationEntity),
    );
    await waitFor(async () => {
      const rows = await repository.findAll();
      return rows.some(
        (row: NotificationEntity) => row.messageId === messageId,
      );
    }, 'transactional row was not committed');
  });

  it('rolls back the row and re-reads after a consumer restart', async () => {
    const topics = app.get(YdbTopics);
    const manager = app.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    const messageId = randomUUID();
    await topics.publish(notificationTopic, { id: messageId, text: 'fail' });
    await waitFor(
      () => transactionalFailures > 0,
      'transactional failure was not observed',
    );
    const repository = app.get<YdbRepository<NotificationEntity>>(
      getRepositoryToken(NotificationEntity),
    );
    expect(
      (await repository.findAll()).some(
        (row: NotificationEntity) => row.messageId === messageId,
      ),
    ).toBe(false);

    // The failed message was not committed: a restart reads it again.
    await manager.start(TransactionalConsumer);
    await waitFor(
      () => transactionalFailures > 1,
      'the uncommitted message was not redelivered',
    );
    const stopped = app.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    await stopped.stop(TransactionalConsumer, { mode: 'abort' });
  });

  it('publishes transactionally: commit publishes, rollback discards', async () => {
    const topics = app.get(YdbTopics);
    const transactions = app.get(YdbTransactionManager);

    await transactions.runInTransaction(async (trx: YdbExecutor) => {
      await topics.publish(
        notificationTopic,
        { id: 'publish-commit', text: 'commit' },
        { trx },
      );
    });
    await waitFor(
      () => delivered.some((entry) => entry.id === 'publish-commit'),
      'staged publish was not committed',
    );

    const rollbackError = await transactions
      .runInTransaction(async (trx: YdbExecutor) => {
        await topics.publish(
          notificationTopic,
          { id: 'publish-rollback', text: 'rollback' },
          { trx },
        );
        throw new Error('rollback');
      })
      .catch((error: unknown) => error);
    // The SDK wraps the callback error as `Transaction failed.` and keeps the
    // original error in the cause chain (the repository convention).
    const messages: string[] = [];
    let current: unknown = rollbackError;
    for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
      messages.push(current.message);
      current = current.cause;
    }
    expect(messages).toContain('rollback');
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    expect(delivered.some((entry) => entry.id === 'publish-rollback')).toBe(
      false,
    );
  });

  it('stops a consumer manually with drain', async () => {
    const manager = app.get<YdbTopicsConsumerManager>(
      getTopicsConsumerManagerToken(),
    );
    await manager.stop(NotificationsConsumer, { mode: 'drain' });
    expect(manager.healthSummary().stopped).toBeGreaterThanOrEqual(1);
  });
});
