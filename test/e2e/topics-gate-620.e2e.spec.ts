import { beforeAll, afterAll, describe, it, expect } from '@jest/globals';
import { create } from '@bufbuild/protobuf';
import { identifier } from '@ydbjs/query';
import {
  TopicServiceDefinition,
  CreateTopicRequestSchema,
  DropTopicRequestSchema,
} from '@ydbjs/api/topic';
import { topic } from '@ydbjs/topic';
import {
  createExecutor,
  YdbTopics,
  YdbTransactionManager,
  type YdbExecutor,
  type TopicMessage,
} from '../../src/index.js';
import {
  createE2eContext,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const suite = hasYdbCredentials() ? describe : describe.skip;
suite('YDB Topics 6.2.0 gate: multi-partition commit and tx staging', () => {
  let ctx: E2eContext;
  let db: YdbExecutor;
  let topics: YdbTopics;
  let manager: YdbTransactionManager;
  const prefix = `orm_gate620_${Date.now()}`;
  const paths: string[] = [];

  beforeAll(async () => {
    ctx = (await createE2eContext())!;
    db = createExecutor(ctx.driver, { endpoint: 'unused' });
    topics = new YdbTopics(ctx.driver);
    manager = new YdbTransactionManager(db);
  }, 60000);

  afterAll(async () => {
    if (!ctx) return;
    await topics?.close();
    const client = ctx.driver.createClient(TopicServiceDefinition);
    for (const path of paths) {
      try {
        await client.dropTopic(create(DropTopicRequestSchema, { path }));
      } catch {
        // best effort
      }
    }
    ctx.driver.close();
  }, 60000);

  async function provision(name: string, partitions: bigint): Promise<string> {
    const path = `${ctx.dbPath}/${prefix}_${name}`;
    await ctx.driver.createClient(TopicServiceDefinition).createTopic(
      create(CreateTopicRequestSchema, {
        path,
        partitioningSettings: { minActivePartitions: partitions },
        consumers: [{ name: 'processor' }],
      }),
    );
    paths.push(path);
    return path;
  }

  async function seed(
    path: string,
    producer: string,
    count: number,
  ): Promise<void> {
    const client = topic(ctx.driver);
    const writer = client.createWriter({ topic: path, producer });
    try {
      for (let i = 0; i < count; i++) {
        writer.write(new TextEncoder().encode(`${producer}-${i}`));
      }
      await writer.flush();
    } finally {
      await writer.close();
    }
  }

  // Local YDB routes one producer's messages to a single partition, so
  // multi-partition coverage needs several producers.
  async function seedSpread(
    path: string,
    writers = 3,
    perWriter = 20,
  ): Promise<void> {
    for (let w = 0; w < writers; w++) {
      await seed(path, `gate-seed-${w}`, perWriter);
    }
  }

  function partitionsOf(batch: TopicMessage[]): Set<bigint> {
    const out = new Set<bigint>();
    for (const m of batch) {
      const ps = m.partitionSession.deref();
      if (ps) out.add(ps.partitionId);
    }
    return out;
  }

  it('plain commit spanning partitions resolves and advances every partition', async () => {
    const path = await provision('multipart_plain', 3n);
    await seedSpread(path);

    // One reader: accumulate batches until messages from 2+ partitions are
    // held, then commit them with ONE commit() call.
    const client = topic(ctx.driver);
    const reader = client.createReader({ topic: path, consumer: 'processor' });
    const held: TopicMessage[] = [];
    const seen = new Set<bigint>();
    try {
      const deadline = Date.now() + 25000;
      for await (const batch of reader.read({
        limit: 50,
        waitMs: 3000,
        signal: AbortSignal.timeout(30000),
      })) {
        for (const m of batch) {
          const ps = m.partitionSession.deref();
          if (ps) seen.add(ps.partitionId);
          held.push(m);
        }
        if (seen.size >= 2 || Date.now() > deadline) break;
      }
      expect(seen.size).toBeGreaterThanOrEqual(2);
      // The regression: on 6.1.4 this resolved after the first partition ack.
      await reader.commit(held);
      // Commit the remainder so the final check is meaningful.
      let emptyStreak = 0;
      for await (const batch of reader.read({
        limit: 50,
        waitMs: 2000,
        signal: AbortSignal.timeout(30000),
      })) {
        if (!batch.length && ++emptyStreak >= 2) break;
        if (batch.length) {
          emptyStreak = 0;
          await reader.commit(batch);
        }
      }
    } finally {
      await reader.close();
    }

    // Every partition advanced: a fresh reader sees nothing.
    const check = client.createReader({ topic: path, consumer: 'processor' });
    try {
      const rest: TopicMessage[] = [];
      for await (const batch of check.read({
        limit: 50,
        waitMs: 3000,
        signal: AbortSignal.timeout(15000),
      })) {
        rest.push(...batch);
        if (rest.length) break;
      }
      expect(rest).toHaveLength(0);
    } finally {
      await check.close();
    }
  }, 120000);

  it('tx stages offsets for every partition atomically with a table write', async () => {
    const input = await provision('multipart_tx_in', 3n);
    await seedSpread(input);

    const table = `${prefix}_gate_rows`;
    await db`CREATE TABLE ${identifier(table)} (id Utf8 NOT NULL, PRIMARY KEY (id))`;
    try {
      const seen = new Set<string>();
      await manager.runInTransaction(async (trx, signal) => {
        const reader = topics.raw.createReader(
          { topic: input, consumer: 'processor' },
          { trx },
        );
        const owned: TopicMessage[] = [];
        for await (const batch of reader.read({
          // limit bounds ONE generator: it must exceed the seeded total.
          limit: 1000,
          waitMs: 3000,
          signal,
        })) {
          owned.push(...batch);
          // seedSpread writes exactly 60 messages; read until all arrive.
          if (owned.length >= 60) break;
        }
        expect(owned.length).toBe(60);
        expect(owned.length).toBeGreaterThanOrEqual(1);
        for (const m of owned) {
          const ps = m.partitionSession.deref();
          if (ps) seen.add(`${ps.partitionId}`);
        }
        await trx`UPSERT INTO ${identifier(table)} (id) VALUES (${'gate-1'})`;
      });
      expect(seen.size).toBeGreaterThanOrEqual(1);
      // Offsets staged in the tx: a fresh reader sees nothing new.
      const client = topic(ctx.driver);
      const check = client.createReader({
        topic: input,
        consumer: 'processor',
      });
      try {
        const rest: TopicMessage[] = [];
        for await (const batch of check.read({
          limit: 50,
          waitMs: 3000,
          signal: AbortSignal.timeout(15000),
        })) {
          rest.push(...batch);
          if (rest.length) break;
        }
        expect(rest).toHaveLength(0);
      } finally {
        await check.close();
      }
    } finally {
      await db`DROP TABLE ${identifier(table)}`;
    }
  }, 120000);

  it('rollback redelivers the same batch (no silent offset advance)', async () => {
    const path = await provision('rollback_redeliver', 1n);
    await seed(path, 'gate-rb', 1);

    let deliveries = 0;
    await expect(
      manager.runInTransaction(async (trx, signal) => {
        const reader = topics.raw.createReader(
          { topic: path, consumer: 'processor' },
          { trx },
        );
        for await (const batch of reader.read({
          limit: 10,
          waitMs: 5000,
          signal,
        })) {
          deliveries += batch.length;
          if (batch.length) break;
        }
        throw new Error('intentional rollback');
      }),
    ).rejects.toThrow();
    expect(deliveries).toBe(1);

    // Nothing committed: the message is still there.
    const client = topic(ctx.driver);
    const check = client.createReader({ topic: path, consumer: 'processor' });
    try {
      const rest: TopicMessage[] = [];
      for await (const batch of check.read({
        limit: 10,
        waitMs: 3000,
        signal: AbortSignal.timeout(15000),
      })) {
        rest.push(...batch);
        if (rest.length) break;
      }
      expect(rest).toHaveLength(1);
    } finally {
      await check.close();
    }
  }, 120000);
});
