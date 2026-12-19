import 'reflect-metadata';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbCreateDateColumn,
  YdbEntity,
  YdbPrimaryColumn,
  YdbUpdateDateColumn,
  add,
  configureEntities,
  inc,
  interval,
  now,
  setNull,
  wrapExecutorWithLogging,
} from '../../src/index.js';
import type { Utf8, Uuid, YdbServerTimeExecutor } from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const SUFFIX = Date.now();
const TABLE_JOBS = `e2e_we_jobs_${SUFFIX}`;
const TABLE_STAMPED = `e2e_we_stamped_${SUFFIX}`;

@YdbEntity(TABLE_JOBS)
class WriteJob extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;

  @YdbColumn('Utf8')
  declare note?: Utf8;
}

@YdbEntity(TABLE_STAMPED)
class StampedJob extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbCreateDateColumn()
  @YdbColumn('Timestamp')
  declare created_at: Date;

  @YdbUpdateDateColumn()
  @YdbColumn('Timestamp')
  declare updated_at: Date;
}

let ctx: E2eContext | null = null;
let logs: Array<{ sql: string; paramNames: string[] }> = [];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of [WriteJob, StampedJob]) {
    await createTableForEntity(ctx.executor, Entity);
  }
  const logged = wrapExecutorWithLogging(ctx.executor, {
    log(entry) {
      logs.push({ sql: entry.sql, paramNames: entry.paramNames });
    },
  });
  configureEntities([WriteJob, StampedJob], { executor: logged });
});

beforeEach(() => {
  logs = [];
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [StampedJob, WriteJob]) {
    Entity.setExecutor(undefined);
    await dropTableForEntity(ctx.executor, Entity);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

function job(
  overrides: Partial<Record<keyof WriteJob, unknown>> = {},
): WriteJob {
  const entity = new WriteJob();
  entity.name = 'job';
  entity.attempts = 0;
  (entity as any).next_attempt_at = null;
  Object.assign(entity, overrides);
  return entity;
}

describeE2e()('write expressions e2e (#320)', () => {
  it('saves now() on insert and returns the server-evaluated Date', async () => {
    const before = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    const entity = job({ next_attempt_at: now() });
    const saved = await WriteJob.save(entity as any);
    const after = await (ctx!.executor as YdbServerTimeExecutor).serverTime();

    expect(saved).toBe(entity);
    expect(saved.uuid).toBeTruthy();
    expect(saved.next_attempt_at).toBeInstanceOf(Date);
    const timestamp = (saved.next_attempt_at as Date).getTime();
    expect(timestamp).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(timestamp).toBeLessThanOrEqual(after.getTime() + 5_000);
    expect(logs[0].sql).toContain('CurrentUtcTimestamp()');
    expect(logs[0].sql).toContain('RETURNING *');

    const found = await WriteJob.find({ uuid: saved.uuid });
    expect(found).not.toBeNull();
    expect(found!.next_attempt_at).toBeInstanceOf(Date);
    expect((found!.next_attempt_at as Date).getTime()).toBe(timestamp);
  }, 30_000);

  it('applies inc() twice to yield 2 on returned and persisted rows', async () => {
    const inserted = job();
    await WriteJob.insertMany([inserted]);

    const first = await WriteJob.save(
      job({ uuid: inserted.uuid, attempts: inc(1) }) as any,
    );
    expect(String(first.attempts)).toBe('1');
    expect(
      logs.some((entry) => entry.sql.includes('COALESCE(`attempts`')),
    ).toBe(true);

    logs = [];
    const second = await WriteJob.save(
      job({ uuid: inserted.uuid, attempts: inc(1) }) as any,
    );
    expect(String(second.attempts)).toBe('2');

    const found = await WriteJob.find({ uuid: inserted.uuid });
    expect(String(found!.attempts)).toBe('2');
  }, 30_000);

  it('sets NULL with setNull() on existing and inserted rows', async () => {
    const inserted = job({
      next_attempt_at: new Date('2030-01-01T00:00:00.000Z'),
    });
    await WriteJob.insertMany([inserted]);

    const updated = await WriteJob.save(
      job({ uuid: inserted.uuid, next_attempt_at: setNull() }) as any,
    );
    expect(updated.next_attempt_at).toBeNull();
    expect(logs.at(-1)!.sql).toContain('UPDATE');
    expect(logs.at(-1)!.sql).toContain('`next_attempt_at` = NULL');
    expect(
      (await WriteJob.find({ uuid: inserted.uuid }))!.next_attempt_at,
    ).toBeNull();

    const fresh = job({ next_attempt_at: setNull() });
    const batch = await WriteJob.insertMany([fresh]);
    expect(batch[0]).toBe(fresh);
    expect(fresh.next_attempt_at).toBeNull();
    expect(
      (await WriteJob.find({ uuid: fresh.uuid }))!.next_attempt_at,
    ).toBeNull();
  }, 30_000);

  it('binds interval(PT5M) as a typed parameter for add(now(), interval())', async () => {
    const inserted = job();
    await WriteJob.insertMany([inserted]);

    const before = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    logs = [];
    const saved = await WriteJob.save(
      job({
        uuid: inserted.uuid,
        next_attempt_at: add(now(), interval('PT5M')),
      }) as any,
    );
    const after = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    const value = saved.next_attempt_at as Date;

    expect(value).toBeInstanceOf(Date);
    expect(value.getTime()).toBeGreaterThanOrEqual(
      before.getTime() + 5 * 60_000 - 5_000,
    );
    expect(value.getTime()).toBeLessThanOrEqual(
      after.getTime() + 5 * 60_000 + 5_000,
    );
    const sql = logs.map((entry) => entry.sql).join('\n');
    expect(sql).toContain('(CurrentUtcTimestamp() + $e');
    expect(sql).not.toContain('PT5M');

    const found = await WriteJob.find({ uuid: inserted.uuid });
    expect((found!.next_attempt_at as Date).getTime()).toBe(value.getTime());

    // The same typed Interval bind works in a WHERE expression against YDB.
    const needsAttention = await WriteJob.findAll({
      next_attempt_at: { $lt: add(now(), interval('PT5M')) },
    });
    expect(needsAttention.map((row) => row.uuid)).toContain(inserted.uuid);
  }, 30_000);

  it('keeps ordinary save timestamp behavior and skips client Date for explicit update-date expression', async () => {
    const created = new StampedJob();
    created.name = 'ordinary';
    const inserted = await StampedJob.save(created);
    expect(inserted.created_at).toBeInstanceOf(Date);
    expect(inserted.updated_at).toBeInstanceOf(Date);
    const insertSql = logs.map((entry) => entry.sql).join('\n');
    expect(insertSql).not.toContain('CurrentUtcTimestamp()');
    const firstUpdated = inserted.updated_at.getTime();

    logs = [];
    inserted.name = 'changed';
    await new Promise((resolve) => setTimeout(resolve, 10));
    const updated = await StampedJob.save(inserted);
    expect(updated.name).toBe('changed');
    expect(updated.updated_at.getTime()).toBeGreaterThanOrEqual(firstUpdated);
    const updateSql = logs[0].sql;
    expect(updateSql).toContain('`updated_at` = $updated_at');
    expect(logs[0].paramNames).toContain('updated_at');
    expect(updateSql).not.toContain('CurrentUtcTimestamp()');

    logs = [];
    const before = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    const explicit = new StampedJob();
    explicit.uuid = inserted.uuid;
    explicit.name = 'explicit';
    (explicit as any).updated_at = now();
    const saved = await StampedJob.save(explicit as any);
    const after = await (ctx!.executor as YdbServerTimeExecutor).serverTime();

    expect(logs[0].sql).toContain('`updated_at` = CurrentUtcTimestamp()');
    expect(logs[0].paramNames).not.toContain('updated_at');
    expect(saved.updated_at).toBeInstanceOf(Date);
    const ts = (saved.updated_at as Date).getTime();
    expect(ts).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(ts).toBeLessThanOrEqual(after.getTime() + 5_000);

    const stored = await StampedJob.find({ uuid: inserted.uuid });
    expect(stored!.name).toBe('explicit');
    expect(stored!.updated_at.getTime()).toBe(ts);
    expect(stored!.created_at.getTime()).toBe(inserted.created_at.getTime());
  }, 30_000);
});
