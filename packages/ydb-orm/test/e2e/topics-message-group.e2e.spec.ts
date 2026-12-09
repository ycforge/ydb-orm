import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { create } from '@bufbuild/protobuf';
import {
  CreateTopicRequestSchema,
  DropTopicRequestSchema,
  TopicServiceDefinition,
} from '@ydbjs/api/topic';
import {
  createExecutor,
  defineTopic,
  YdbTopics,
  type YdbConsumedMessage,
  type YdbConsumerFailure,
  type YdbExecutor,
  type YdbTopicDefinition,
} from '../../src/index.js';
import { createE2eContext, type E2eContext } from './setup.js';

interface Payload {
  n: number;
}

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

const CONSUMER = 'processor';
/** Several active partitions prove that a group really pins one partition. */
const PARTITIONS = 4n;
const DELIVERY_TIMEOUT_MS = 20_000;
const PROBE_GROUP = 'probe';

/** Flattens an error and its cause chain into searchable text. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  // SDK errors may be wrapped (writer -> flush -> init request): walk the
  // cause chain so the server issue is still visible.
  for (let depth = 0; current !== undefined && depth < 5; depth++) {
    if (!(current instanceof Error)) {
      parts.push(typeof current === 'string' ? current : typeof current);
      break;
    }
    parts.push(current.name, current.message);
    // YDBError keeps the structured issues: the server code lives there even
    // when the message is truncated by an intermediate wrapper.
    const issues = (current as { issues?: unknown }).issues;
    if (issues !== undefined) {
      try {
        parts.push(JSON.stringify(issues));
      } catch {
        // Non-serializable issues are ignored: the message is authoritative.
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(' ');
}

/**
 * The capability marker: the server rejects a grouped writer init with
 * `BAD_REQUEST ... ERROR(500003): unsupported producer_id / message_group_id /
 * partition_id settings in init request`. Every locally available `local-ydb`
 * image checked (26.4.1.4 and trunk) answers this way, so a match means "the
 * server does not implement message groups", not a client bug. Anything else
 * is a real failure and is rethrown by the probe.
 */
const UNSUPPORTED_MESSAGE_GROUP = /500003|message_group_id|unsupported/i;

function isUnsupportedMessageGroupError(error: unknown): boolean {
  return UNSUPPORTED_MESSAGE_GROUP.test(errorText(error));
}

/**
 * No available `local-ydb` image accepts `message_group_id` in the writer init
 * request (checked 26.4.1.4 and trunk: `ERROR(500003)`), so a grouped write
 * fails with `BAD_REQUEST` even though the client always sends the group and
 * the feature is implemented client-side. The suite is therefore
 * capability-gated by this runtime probe: a server that rejects the grouped
 * init skips the suite (with a warning) instead of failing the build. The gate
 * stays until a server implements message groups.
 */
async function probeMessageGroupSupport(): Promise<boolean> {
  const ctx = await createE2eContext();
  if (!ctx) return false;
  const path = `${ctx.dbPath}/orm_topic_group_probe_${Date.now()}`;
  const client = ctx.driver.createClient(TopicServiceDefinition);
  const definition = defineTopic<Payload>({ path });
  const topics = new YdbTopics(ctx.driver);
  let failure: unknown;
  try {
    const created = await client.createTopic(
      create(CreateTopicRequestSchema, {
        path,
        partitioningSettings: { minActivePartitions: 1n },
      }),
    );
    expect(created.operation?.status).toBe(400000);
    const writer = topics.writer(definition, { messageGroupId: PROBE_GROUP });
    try {
      writer.write({ n: 0 });
      await writer.flush();
    } catch (error) {
      failure = error;
    }
    try {
      await writer.close();
    } catch (error) {
      failure ??= error;
    }
  } catch (error) {
    failure = error;
  } finally {
    try {
      await topics.close();
    } catch {
      // A failed probe writer may reject the shutdown drain; cleanup must not
      // mask the probe result.
    }
    try {
      await client.dropTopic(create(DropTopicRequestSchema, { path }));
    } catch {
      // The topic may not exist when creation failed; the driver still closes.
    }
    ctx.driver.close();
  }
  if (failure === undefined) return true;
  if (isUnsupportedMessageGroupError(failure)) {
    console.warn(
      'Skipping the messageGroupId e2e suite: no available local-ydb image ' +
        'accepts message_group_id in the writer init request (checked ' +
        '26.4.1.4 and trunk, ERROR(500003)); the suite runs once a server ' +
        'implements message groups.',
    );
    return false;
  }
  throw failure instanceof Error
    ? failure
    : new Error(
        `messageGroupId capability probe failed: ${errorText(failure)}`,
      );
}

const endpoint = process.env.YDB_ENDPOINT?.trim() || undefined;
// Top-level await is supported by the ESM Jest setup (see other specs that
// import dynamically at module scope).
const supported =
  endpoint === undefined ? false : await probeMessageGroupSupport();
const suite = endpoint && supported ? describe : describe.skip;

suite('YDB Topics: messageGroupId ordering and affinity (#305)', () => {
  let ctx: E2eContext;
  let db: YdbExecutor;
  let topics: YdbTopics;
  const prefix = `orm_topic_group_${Date.now()}`;
  const paths: string[] = [];

  beforeAll(async () => {
    ctx = (await createE2eContext())!;
    db = createExecutor(ctx.driver, {
      endpoint: 'unused',
      logQueries: { log: () => undefined },
    });
    // Fail fast before provisioning topics when the database is unreachable.
    await db`SELECT 1`;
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
   * Creates a topic with several active partitions and one consumer.
   * Fresh topics keep every test independent of consumer offsets.
   */
  async function provision(name: string): Promise<YdbTopicDefinition<Payload>> {
    const path = `${ctx.dbPath}/${prefix}_${name}`;
    const response = await ctx.driver
      .createClient(TopicServiceDefinition)
      .createTopic(
        create(CreateTopicRequestSchema, {
          path,
          partitioningSettings: { minActivePartitions: PARTITIONS },
          consumers: [{ name: CONSUMER }],
        }),
      );
    expect(response.operation?.status).toBe(400000);
    paths.push(path);
    return defineTopic<Payload>({ path });
  }

  /** Fails the wait as soon as the consumer reports a failure. */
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

  /**
   * Reads exactly `expected` messages through a fresh consumer and stops it.
   *
   * The wait is bounded: a shortfall fails with the received count instead of
   * hanging until the Jest timeout. All expected messages are collected before
   * the caller asserts, so no assertion runs against a partial stream.
   */
  async function collect(
    def: YdbTopicDefinition<Payload>,
    expected: number,
  ): Promise<readonly YdbConsumedMessage<Payload>[]> {
    const received: YdbConsumedMessage<Payload>[] = [];
    const delivered = deferred<void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out after ${DELIVERY_TIMEOUT_MS} ms waiting for ` +
              `${expected} messages, received ${received.length}.`,
          ),
        );
      }, DELIVERY_TIMEOUT_MS);
    });
    // stop() waits for the handler to return, so the consumer is stopped
    // outside the handler in the `finally` below.
    const handle = topics.consume(
      def,
      {
        consumer: CONSUMER,
        batchSize: 100,
        waitMs: 500,
        onError: failDelivered(delivered),
      },
      (batch) => {
        received.push(...batch);
        if (received.length >= expected) delivered.resolve();
      },
    );
    try {
      await Promise.race([delivered.promise, deadline]);
      return received;
    } finally {
      if (timer) clearTimeout(timer);
      await handle.stop();
    }
  }

  function partitionOf(
    messages: readonly YdbConsumedMessage<Payload>[],
  ): Set<bigint> {
    return new Set(messages.map((message) => message.partitionId));
  }

  it('orders a grouped writer across several partitions', async () => {
    const def = await provision('grouped_writer');
    const total = 20;
    // One writer bound to the group: ordering holds for (producer, group) in
    // write order while this writer is alive.
    const writer = topics.writer(def, { messageGroupId: 'order-group' });
    try {
      for (let n = 0; n < total; n++) writer.write({ n });
      await writer.flush();
    } finally {
      await writer.close();
    }

    const received = await collect(def, total);
    const expected = Array.from({ length: total }, (_, n) => n);
    // (a) The group pins one partition even though the topic has several.
    expect(partitionOf(received).size).toBe(1);
    // (b) Delivery order (partition offsets) repeats the write order.
    expect(received.map((message) => message.value.n)).toEqual(expected);
  }, 60000);

  it('keeps two concurrent groups complete and internally ordered', async () => {
    const def = await provision('two_groups');
    const perGroup = 10;
    const groupA = topics.writer(def, { messageGroupId: 'group-a' });
    const groupB = topics.writer(def, { messageGroupId: 'group-b' });
    try {
      // Interleave the writers to prove the groups do not disturb each other.
      for (let n = 0; n < perGroup; n++) {
        groupA.write({ n });
        groupB.write({ n: 100 + n });
      }
      await Promise.all([groupA.flush(), groupB.flush()]);
    } finally {
      await Promise.all([groupA.close(), groupB.close()]);
    }

    const received = await collect(def, perGroup * 2);
    const fromA = received.filter((message) => message.value.n < 100);
    const fromB = received.filter((message) => message.value.n >= 100);

    expect(fromA.map((message) => message.value.n)).toEqual(
      Array.from({ length: perGroup }, (_, n) => n),
    );
    expect(fromB.map((message) => message.value.n)).toEqual(
      Array.from({ length: perGroup }, (_, n) => 100 + n),
    );
    // Each group keeps its own single partition. The two groups may share one
    // partition, so only per-group affinity is asserted.
    expect(partitionOf(fromA).size).toBe(1);
    expect(partitionOf(fromB).size).toBe(1);
  }, 60000);

  it('gives partition affinity to one-shot publishes of one group', async () => {
    const def = await provision('one_shot');
    const total = 5;
    // One-shot publish creates its own writer per call: affinity only, order
    // is deliberately not asserted (that guarantee needs one writer).
    for (let n = 0; n < total; n++) {
      await topics.publish(def, { n }, { messageGroupId: 'one-shot' });
    }

    const received = await collect(def, total);
    expect(received).toHaveLength(total);
    expect(partitionOf(received).size).toBe(1);
  }, 60000);
});
