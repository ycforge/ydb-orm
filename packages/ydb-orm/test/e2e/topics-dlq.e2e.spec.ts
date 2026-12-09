import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { create } from '@bufbuild/protobuf';
import {
  CreateTopicRequestSchema,
  DropTopicRequestSchema,
  TopicServiceDefinition,
} from '@ydbjs/api/topic';
import {
  defineTopic,
  YdbTopics,
  type TopicMessage,
  type YdbConsumedMessage,
  type YdbConsumerFailure,
  type YdbInvalidMessage,
} from '../../src/index.js';
import {
  createE2eContext,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const suite = hasYdbCredentials() ? describe : describe.skip;
suite('YDB Topics: decode-aware DLQ (#304)', () => {
  let ctx: E2eContext;
  let topics: YdbTopics;
  const prefix = `orm_topics_dlq_${Date.now()}`;
  const paths: string[] = [];

  beforeAll(async () => {
    ctx = (await createE2eContext())!;
    topics = new YdbTopics(ctx.driver);
  }, 60000);

  afterAll(async () => {
    if (!ctx) return;
    const failures: unknown[] = [];
    try {
      try {
        await topics?.close();
      } catch (error) {
        failures.push(error);
      }
      const client = ctx.driver.createClient(TopicServiceDefinition);
      for (const path of paths) {
        try {
          await client.dropTopic(create(DropTopicRequestSchema, { path }));
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      ctx.driver.close();
    }
    if (failures.length)
      throw new AggregateError(failures, 'Failed to drop e2e topic resources.');
  }, 60000);

  function failDelivered(
    delivered: Deferred<unknown>,
  ): (failure: YdbConsumerFailure) => void {
    return (failure) => {
      delivered.reject(
        new Error(`Topic consumer failed during ${failure.phase}.`, {
          cause: failure.error,
        }),
      );
    };
  }

  async function provision(name: string): Promise<string> {
    const path = `${ctx.dbPath}/${prefix}_${name}`;
    const response = await ctx.driver
      .createClient(TopicServiceDefinition)
      .createTopic(
        create(CreateTopicRequestSchema, {
          path,
          partitioningSettings: { minActivePartitions: 1n },
          consumers: [{ name: 'processor' }],
        }),
      );
    expect(response.operation?.status).toBe(400000);
    paths.push(path);
    return path;
  }

  async function writePoison(path: string): Promise<Uint8Array> {
    const payload = new Uint8Array([0xff, 0xfe, 0x00]);
    const writer = topics.raw.createWriter({
      topic: path,
      producer: 'dlq-source',
    });
    writer.write(payload);
    await writer.flush();
    if ('close' in writer) await writer.close();
    return payload;
  }

  async function readRemaining(path: string): Promise<TopicMessage[]> {
    const reader = topics.raw.createReader({
      topic: path,
      consumer: 'processor',
    });
    const messages: TopicMessage[] = [];
    try {
      for await (const batch of reader.read({
        limit: 2,
        waitMs: 2000,
        signal: AbortSignal.timeout(10000),
      }))
        messages.push(...batch);
      return messages;
    } finally {
      if ('close' in reader) await reader.close();
    }
  }

  it('dead-letters a poisoned message and advances the offset', async () => {
    const path = await provision('advance');
    const topic = defineTopic<{ id: string }>({ path });
    const payload = await writePoison(path);
    const published = await topics.publish(topic, { id: 'valid' });
    if (published.status !== 'aggregate')
      throw new Error('Expected a plain publish aggregate.');

    const delivered = deferred<readonly YdbConsumedMessage<{ id: string }>[]>();
    const invalidSeen: YdbInvalidMessage[] = [];
    // stop() is called after the valid message arrives: calling it inside the
    // handler would deadlock the commit.
    const handle = topics.consume(
      topic,
      {
        consumer: 'processor',
        waitMs: 500,
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: (invalid) => {
          invalidSeen.push(invalid);
        },
        onError: failDelivered(delivered),
      },
      (batch) => {
        delivered.resolve(batch);
      },
    );
    const batch = await delivered.promise;
    await handle.stop();

    expect(invalidSeen).toHaveLength(1);
    const [invalid] = invalidSeen;
    expect(invalid.phase).toBe('decode');
    expect(invalid.topicPath).toBe(path);
    expect(invalid.offset).toBe(0n);
    // The raw bytes are handed over exactly as read.
    expect([...invalid.payload]).toEqual([...payload]);
    expect(batch.map((message) => message.value)).toEqual([{ id: 'valid' }]);
    expect(handle.stats.deadLettered).toBe(1);
    expect(handle.stats.messages).toBe(1);

    // Both the poison and the valid message were committed with the batch: a
    // fresh reader of the same consumer sees nothing.
    expect(await readRemaining(path)).toHaveLength(0);
  }, 60000);

  it('re-delivers the batch when the DLQ write fails', async () => {
    const path = await provision('fail');
    const topic = defineTopic<{ id: string }>({ path });
    await writePoison(path);

    const handle = topics.consume(
      topic,
      {
        consumer: 'processor',
        waitMs: 300,
        onInvalidMessage: 'dead-letter',
        deadLetterInvalid: () => {
          throw new Error('dlq write failed');
        },
      },
      () => undefined,
    );

    await expect(handle.done).rejects.toMatchObject({ phase: 'decode' });
    expect(handle.stats.deadLettered).toBe(0);
    expect(handle.stats.lastFailure).toMatchObject({
      phase: 'decode',
      commitCertainty: 'not-applied',
      offsets: [{ topicPath: path, partitionId: 0n, first: 0n, last: 0n }],
    });
    // The offset did not advance: the batch is redelivered on the next start.
    expect((await readRemaining(path)).length).toBeGreaterThan(0);
  }, 60000);
});
