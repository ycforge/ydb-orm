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
} from '../../src/index.js';
import {
  createE2eContext,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  /** Fails the wait early instead of running into the test timeout. */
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

const decoder = new TextDecoder();

const suite = hasYdbCredentials() ? describe : describe.skip;
suite('YDB Topics: high-level publish and plain consume', () => {
  let ctx: E2eContext;
  let topics: YdbTopics;
  const prefix = `orm_topics_hl_${Date.now()}`;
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
        // One failed drop must not skip the remaining topics or the driver
        // close below.
        try {
          const response = await client.dropTopic(
            create(DropTopicRequestSchema, { path }),
          );
          expect(response.operation?.status).toBe(400000);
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

  /**
   * Fails the wait as soon as the consumer reports a failure: without an
   * observer a failed loop only ends silently.
   */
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

  /**
   * Reads whatever is left for the consumer. A read that fills less than the
   * limit ends after `waitMs`, so an empty topic yields no messages.
   */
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

  it('публикует типизированное значение, consumer получает value, offset и content-type', async () => {
    const path = await provision('roundtrip');
    const topic = defineTopic<{ id: string }>({ path });

    const published = await topics.publish(topic, { id: '1' });
    if (published.status !== 'aggregate')
      throw new Error(
        'Expected a plain publish aggregate outside a transaction.',
      );
    expect(published.acknowledged).toBe(1);

    const delivered = deferred<readonly YdbConsumedMessage<{ id: string }>[]>();
    let contextTopicPath: string | undefined;
    // stop() waits for the handler to return, so the test stops the consumer
    // after `delivered` resolves; calling stop() inside the handler deadlocks.
    const handle = topics.consume(
      topic,
      {
        consumer: 'processor',
        waitMs: 500,
        onError: failDelivered(delivered),
      },
      (batch, context) => {
        contextTopicPath = context.topicPath;
        delivered.resolve(batch);
      },
    );
    const batch = await delivered.promise;
    await handle.stop();

    expect(batch).toHaveLength(1);
    const [message] = batch;
    expect(message.value).toEqual({ id: '1' });
    // A freshly created topic starts at offset 0.
    expect(message.offset).toBe(0n);
    // The consumed message and the handler context both report the absolute
    // topic path, the same one the definition carries.
    expect(message.topicPath).toBe(path);
    expect(message.messageId.startsWith(`${path}:`)).toBe(true);
    expect(contextTopicPath).toBe(path);
    expect(decoder.decode(message.metadata['content-type'])).toBe(
      'application/json',
    );
    expect(handle.stats.messages).toBe(1);
    expect(handle.stats.skipped).toBe(0);
  }, 60000);

  it('пропускает битые байты и коммитит их вместе с валидным соседом', async () => {
    const path = await provision('poison');
    const topic = defineTopic<{ id: string }>({ path });

    const writer = topics.raw.createWriter({
      topic: path,
      producer: 'poison_seed',
    });
    writer.write(new TextEncoder().encode('{"id":'));
    await writer.flush();
    if ('close' in writer) await writer.close();
    await topics.publish(topic, { id: '2' });

    const received: YdbConsumedMessage<{ id: string }>[] = [];
    const delivered = deferred<void>();
    const handle = topics.consume(
      topic,
      {
        consumer: 'processor',
        // Poison and valid neighbour must arrive in one bounded batch: the
        // skipped offset is committed together with the valid one.
        batchSize: 2,
        waitMs: 500,
        onInvalidMessage: 'skip',
        onError: failDelivered(delivered),
      },
      (batch) => {
        received.push(...batch);
        delivered.resolve();
      },
    );
    await delivered.promise;
    await handle.stop();

    // Only the valid neighbour reaches the handler; the poison is skipped.
    expect(received.map((message) => message.value)).toEqual([{ id: '2' }]);
    expect(handle.stats.skipped).toBe(1);
    // The commit covers the original batch, so the skipped offset advances too.
    expect(await readRemaining(path)).toHaveLength(0);
  }, 60000);
});
