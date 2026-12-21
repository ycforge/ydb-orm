import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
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
  YdbTopics,
  createDriver,
  defineTopic,
  type YdbConsumedMessage,
} from '@ycforge/ydb-orm';
import {
  YdbOrmModule,
  YdbTopicConsumer,
  YdbTopicsConsumerManager,
  YdbTopicsModule,
  OnTopicMessage,
  getTopicsConsumerManagerToken,
} from '../../src/index.js';

const endpoint = process.env.YDB_ENDPOINT;
const describeE2e = endpoint ? describe : describe.skip;

const RUN_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const MULTI_CONSUMER = 'e2e-multi';
const RESTART_CONSUMER = 'e2e-restart';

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

function discoveryOptions() {
  return process.env.YDB_DISABLE_DISCOVERY
    ? { driverOptions: { 'ydb.sdk.enable_discovery': false } }
    : {};
}

const basePath = endpoint ? databasePath(endpoint) : '/local';
const ordersPath = `${basePath}/nest_topics_multi_orders_${RUN_ID}`;
const refundsPath = `${basePath}/nest_topics_multi_refunds_${RUN_ID}`;
const restartPath = `${basePath}/nest_topics_restart_${RUN_ID}`;

const ordersTopic = defineTopic<{ id: string }>({ path: ordersPath });
const refundsTopic = defineTopic<{ id: string }>({ path: refundsPath });
const restartTopic = defineTopic<{ id: string }>({ path: restartPath });

const delivered: string[] = [];
let restartAttempts = 0;

@Injectable()
@YdbTopicConsumer([ordersTopic, refundsTopic], { consumer: MULTI_CONSUMER })
class MultiTopicConsumer {
  @OnTopicMessage(ordersTopic)
  onOrder(message: YdbConsumedMessage<{ id: string }>): void {
    delivered.push(`order:${message.value.id}`);
  }

  @OnTopicMessage(refundsTopic)
  onRefund(message: YdbConsumedMessage<{ id: string }>): void {
    delivered.push(`refund:${message.value.id}`);
  }
}

@Injectable()
@YdbTopicConsumer(restartTopic, {
  consumer: RESTART_CONSUMER,
  restart: { maxAttempts: 5, backoffMs: 50, maxBackoffMs: 50 },
})
class RestartConsumer {
  @OnTopicMessage(restartTopic)
  onMessage(message: YdbConsumedMessage<{ id: string }>): void {
    restartAttempts++;
    // The first delivery fails; the message stays uncommitted and the restart
    // policy re-reads it.
    if (restartAttempts === 1) throw new Error('transient failure');
    delivered.push(`restart:${message.value.id}`);
  }
}

@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({
        endpoint: endpoint!,
        auth: authOptions(),
        ...discoveryOptions(),
      }),
    }),
    YdbTopicsModule.forFeature([MultiTopicConsumer, RestartConsumer]),
  ],
  providers: [MultiTopicConsumer, RestartConsumer],
})
class TopicsRestartE2eModule {}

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
    for (const [path, consumer] of [
      [ordersPath, MULTI_CONSUMER],
      [refundsPath, MULTI_CONSUMER],
      [restartPath, RESTART_CONSUMER],
    ] as const) {
      await client.createTopic(
        create(CreateTopicRequestSchema, {
          path,
          partitioningSettings: { minActivePartitions: 1n },
          consumers: [{ name: consumer }],
        }),
      );
    }
  });
}

async function dropTopics(): Promise<void> {
  await withDriver(async (driver) => {
    const client = driver.createClient(TopicServiceDefinition);
    for (const path of [ordersPath, refundsPath, restartPath]) {
      await client
        .dropTopic(create(DropTopicRequestSchema, { path }))
        .catch(() => undefined);
    }
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

describeE2e(
  'NestJS multi-topic consumers and restart against a real YDB',
  () => {
    let app: INestApplicationContext;

    beforeAll(async () => {
      await provisionTopics();
      app = await NestFactory.createApplicationContext(TopicsRestartE2eModule, {
        logger: false,
      });
    }, 60_000);

    afterAll(async () => {
      await app?.close().catch(() => undefined);
      await dropTopics().catch(() => undefined);
    }, 60_000);

    it('reads two topics through one logical consumer', async () => {
      const topics = app.get(YdbTopics);
      await topics.publish(ordersTopic, { id: 'o1' });
      await topics.publish(refundsTopic, { id: 'r1' });
      await waitFor(
        () => delivered.includes('order:o1') && delivered.includes('refund:r1'),
        'multi-topic consumer did not receive both messages',
      );

      const manager = app.get<YdbTopicsConsumerManager>(
        getTopicsConsumerManagerToken(),
      );
      const snapshot = manager
        .stats()
        .find((entry) => entry.consumer === MULTI_CONSUMER);
      expect(snapshot?.topicPaths).toEqual([ordersPath, refundsPath]);
      expect(snapshot?.state).toBe('running');
    });

    it('restarts a consumer after a transient handler failure', async () => {
      const topics = app.get(YdbTopics);
      await topics.publish(restartTopic, { id: 'x1' });
      await waitFor(
        () => delivered.includes('restart:x1'),
        'the restarted consumer did not re-read the message',
      );
      expect(restartAttempts).toBeGreaterThanOrEqual(2);

      const manager = app.get<YdbTopicsConsumerManager>(
        getTopicsConsumerManagerToken(),
      );
      const snapshot = manager
        .stats()
        .find((entry) => entry.consumer === RESTART_CONSUMER);
      expect(snapshot?.state).toBe('running');
      expect(snapshot?.attempts).toBeGreaterThanOrEqual(1);
    });
  },
);
