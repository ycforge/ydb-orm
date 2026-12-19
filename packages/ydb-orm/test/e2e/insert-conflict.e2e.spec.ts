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
  YdbEntity,
  YdbIndex,
  YdbPrimaryColumn,
  YdbTransactionManager,
  configureEntities,
  now,
  wrapExecutorWithLogging,
  type QueryOptions,
  type YdbExecutor,
  type YdbServerTimeExecutor,
} from '../../src/index.js';
import type { Utf8, Uuid } from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const SUFFIX = Date.now();
const TABLE_ITEMS = `e2e_cf_items_${SUFFIX}`;
const TABLE_COMPOSITE = `e2e_cf_composite_${SUFFIX}`;
const TABLE_JOBS = `e2e_cf_jobs_${SUFFIX}`;
const ITEMS_EMAIL_UQ = `e2e_cf_items_email_uq_${SUFFIX}`;
const COMPOSITE_TENANT_CODE_UQ = `e2e_cf_tenant_code_uq_${SUFFIX}`;
const JOBS_SLOT_UQ = `e2e_cf_jobs_slot_uq_${SUFFIX}`;

@YdbEntity(TABLE_ITEMS)
@YdbIndex({ columns: ['email'], name: ITEMS_EMAIL_UQ, unique: true })
class ConflictItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare label: Utf8;

  @YdbColumn('Utf8')
  declare email: Utf8;

  @YdbColumn('Int64')
  declare attempts?: number;
}

@YdbEntity(TABLE_COMPOSITE)
@YdbIndex({
  columns: ['tenant_id', 'code'],
  name: COMPOSITE_TENANT_CODE_UQ,
  unique: true,
})
class ConflictComposite extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare tenant_id: Utf8;

  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare code: Utf8;

  @YdbColumn('Utf8')
  declare value: Utf8;
}

@YdbEntity(TABLE_JOBS)
@YdbIndex({ columns: ['slot'], name: JOBS_SLOT_UQ, unique: true })
class ConflictJob extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Timestamp')
  declare slot: Date;

  @YdbColumn('Timestamp')
  declare heartbeat: Date;
}

const uuidFor = (n: number): Uuid =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function item(
  uuid: Uuid,
  email: Utf8,
  label: Utf8 = 'label',
  attempts?: number,
): ConflictItem {
  const entity = new ConflictItem();
  entity.uuid = uuid;
  entity.label = label;
  entity.email = email;
  if (attempts !== undefined) entity.attempts = attempts;
  return entity;
}

function composite(
  tenant: Utf8,
  id: Uuid,
  code: Utf8,
  value: Utf8,
): ConflictComposite {
  return Object.assign(new ConflictComposite(), {
    tenant_id: tenant,
    id,
    code,
    value,
  });
}

function job(uuid: Uuid, name: Utf8, slot: Date, heartbeat: Date): ConflictJob {
  return Object.assign(new ConflictJob(), { uuid, name, slot, heartbeat });
}

/** Reads the structured ORM query code through an optional SDK wrapper. */
function queryErrorCode(error: unknown): unknown {
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  return candidate?.code ?? candidate?.cause?.code;
}

let ctx: E2eContext | null = null;
let executor: YdbExecutor | null = null;
let logs: Array<{ sql: string; paramNames: string[] }> = [];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of [ConflictItem, ConflictComposite, ConflictJob]) {
    await createTableForEntity(ctx.executor, Entity);
  }
  const logged = wrapExecutorWithLogging(ctx.executor, {
    log(entry) {
      logs.push({ sql: entry.sql, paramNames: entry.paramNames });
    },
  });
  executor = logged;
  configureEntities([ConflictItem, ConflictComposite, ConflictJob], {
    executor: logged,
  });
});

beforeEach(() => {
  logs = [];
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [ConflictJob, ConflictComposite, ConflictItem]) {
    Entity.setExecutor(undefined);
    await dropTableForEntity(ctx.executor, Entity);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('insertManyWithConflict e2e (#323)', () => {
  it('supports fail mode for fresh rows and rejects duplicate unique/PK conflicts', async () => {
    const fresh = await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(1), 'fail-1@x', 'one'),
        item(uuidFor(2), 'fail-2@x', 'two'),
      ],
      { onConflict: 'fail' },
    );
    expect(fresh).toEqual({
      created: 2,
      updated: 0,
      skipped: 0,
      keys: [[uuidFor(1)], [uuidFor(2)]],
    });
    expect((await ConflictItem.find({ uuid: uuidFor(1) }))?.label).toBe('one');

    // Duplicate secondary unique key against an existing row fails the INSERT.
    await expect(
      ConflictItem.insertManyWithConflict(
        [item(uuidFor(3), 'fail-1@x', 'duplicate-email')],
        { onConflict: 'fail' },
      ),
    ).rejects.toThrow(/Conflict with existing key/);
    expect(await ConflictItem.find({ uuid: uuidFor(3) })).toBeNull();

    // Duplicate PK also fails the INSERT and leaves the existing row intact.
    await expect(
      ConflictItem.insertManyWithConflict(
        [item(uuidFor(1), 'fail-new@x', 'duplicate-pk')],
        { onConflict: 'fail' },
      ),
    ).rejects.toThrow(/Conflict with existing key/);
    expect((await ConflictItem.find({ uuid: uuidFor(1) }))?.label).toBe('one');
  }, 60_000);

  it('ignore mode skips existing PKs and rows whose unique key is already taken', async () => {
    await ConflictItem.insertManyWithConflict(
      [item(uuidFor(10), 'ignore-base@x', 'base', 1)],
      { onConflict: 'fail' },
    );

    const skipExisting = await ConflictItem.insertManyWithConflict(
      [item(uuidFor(10), 'ignore-base@x', 'ignored', 2)],
      { onConflict: 'ignore' },
    );
    expect(skipExisting).toEqual({
      created: 0,
      updated: 0,
      skipped: 1,
      keys: [],
    });
    const baseRow = await ConflictItem.find({ uuid: uuidFor(10) });
    expect(baseRow?.label).toBe('base');
    expect(String(baseRow?.attempts)).toBe('1');

    const skipUnique = await ConflictItem.insertManyWithConflict(
      [item(uuidFor(11), 'ignore-base@x', 'unique-conflict')],
      { onConflict: 'ignore' },
    );
    expect(skipUnique).toEqual({
      created: 0,
      updated: 0,
      skipped: 1,
      keys: [],
    });
    expect(await ConflictItem.find({ uuid: uuidFor(11) })).toBeNull();
  }, 60_000);

  it('ignore mode inserts fresh rows and skips within-batch unique duplicates', async () => {
    await ConflictItem.insertManyWithConflict(
      [item(uuidFor(12), 'ignore-seed@x', 'base')],
      { onConflict: 'fail' },
    );

    const mixed = await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(12), 'ignore-seed@x', 'ignored'),
        item(uuidFor(13), 'ignore-seed@x', 'unique-conflict'),
        item(uuidFor(14), 'ignore-fresh@x', 'fresh'),
      ],
      { onConflict: 'ignore' },
    );
    expect(mixed).toEqual({
      created: 1,
      updated: 0,
      skipped: 2,
      keys: [[uuidFor(14)]],
    });
    expect(await ConflictItem.find({ uuid: uuidFor(13) })).toBeNull();
    expect((await ConflictItem.find({ uuid: uuidFor(14) }))?.label).toBe(
      'fresh',
    );

    const withinBatch = await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(15), 'ignore-dup@x', 'first'),
        item(uuidFor(16), 'ignore-dup@x', 'second'),
      ],
      { onConflict: 'ignore' },
    );
    expect(withinBatch).toEqual({
      created: 1,
      updated: 0,
      skipped: 1,
      keys: [[uuidFor(15)]],
    });
    expect((await ConflictItem.find({ uuid: uuidFor(15) }))?.label).toBe(
      'first',
    );
    expect(await ConflictItem.find({ uuid: uuidFor(16) })).toBeNull();
  }, 60_000);

  it('replace mode updates existing rows, creates new keys and releases old unique tuples', async () => {
    await ConflictItem.insertManyWithConflict(
      [item(uuidFor(20), 'replace-base@x', 'base', 1)],
      { onConflict: 'fail' },
    );

    const updated = await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(20), 'replace-base@x', 'replaced', 9),
        item(uuidFor(21), 'replace-new@x', 'created'),
      ],
      { onConflict: 'replace' },
    );
    expect(updated).toEqual({
      created: 1,
      updated: 1,
      skipped: 0,
      keys: [[uuidFor(21)]],
    });
    const replaced = await ConflictItem.find({ uuid: uuidFor(20) });
    expect(replaced?.label).toBe('replaced');
    expect(String(replaced?.attempts)).toBe('9');
    expect((await ConflictItem.find({ uuid: uuidFor(21) }))?.label).toBe(
      'created',
    );

    await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(26), 'replace-release-a@x', 'a'),
        item(uuidFor(27), 'replace-release-b@x', 'b'),
      ],
      { onConflict: 'fail' },
    );
    const released = await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(26), 'replace-release-c@x', 'moved'),
        item(uuidFor(28), 'replace-release-a@x', 'took-a'),
      ],
      { onConflict: 'replace' },
    );
    expect(released).toEqual({
      created: 1,
      updated: 1,
      skipped: 0,
      keys: [[uuidFor(28)]],
    });
    expect((await ConflictItem.find({ uuid: uuidFor(26) }))?.email).toBe(
      'replace-release-c@x',
    );
    expect((await ConflictItem.find({ uuid: uuidFor(28) }))?.email).toBe(
      'replace-release-a@x',
    );
  }, 60_000);

  it('replace mode rejects other-row and within-batch unique conflicts and rolls back the ORM-owned transaction', async () => {
    await ConflictItem.insertManyWithConflict(
      [item(uuidFor(30), 'replace-conflict@x', 'base')],
      { onConflict: 'fail' },
    );

    let otherRowError: unknown;
    await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(31), 'replace-before-conflict@x', 'earlier'),
        item(uuidFor(32), 'replace-conflict@x', 'conflict'),
      ],
      { onConflict: 'replace' },
    ).catch((error) => {
      otherRowError = error;
    });
    expect(queryErrorCode(otherRowError)).toBe('UNIQUE_CONFLICT');
    expect(await ConflictItem.find({ uuid: uuidFor(31) })).toBeNull();
    expect(await ConflictItem.find({ uuid: uuidFor(32) })).toBeNull();
    expect((await ConflictItem.find({ uuid: uuidFor(30) }))?.label).toBe(
      'base',
    );

    let withinBatchError: unknown;
    await ConflictItem.insertManyWithConflict(
      [
        item(uuidFor(33), 'replace-batch-dup@x', 'first'),
        item(uuidFor(34), 'replace-batch-dup@x', 'second'),
      ],
      { onConflict: 'replace' },
    ).catch((error) => {
      withinBatchError = error;
    });
    expect(queryErrorCode(withinBatchError)).toBe('UNIQUE_CONFLICT');
    expect(await ConflictItem.find({ uuid: uuidFor(33) })).toBeNull();
    expect(await ConflictItem.find({ uuid: uuidFor(34) })).toBeNull();
  }, 60_000);

  it('surfaces UNIQUE_CONFLICT as the top-level query error for ORM-owned replace conflicts', async () => {
    await ConflictItem.insertManyWithConflict(
      [item(uuidFor(35), 'replace-top-level@x', 'base')],
      { onConflict: 'fail' },
    );
    await expect(
      ConflictItem.insertManyWithConflict(
        [item(uuidFor(36), 'replace-top-level@x', 'conflict')],
        { onConflict: 'replace' },
      ),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'UNIQUE_CONFLICT',
    });
  }, 60_000);

  it('works with a composite unique index: ignore, replace, fail and physical PK key order', async () => {
    const seeded = await ConflictComposite.insertManyWithConflict(
      [composite('t1', uuidFor(40), 'c1', 'base')],
      { onConflict: 'fail' },
    );
    expect(seeded).toEqual({
      created: 1,
      updated: 0,
      skipped: 0,
      keys: [['t1', uuidFor(40)]],
    });

    const skipped = await ConflictComposite.insertManyWithConflict(
      [composite('t1', uuidFor(41), 'c1', 'composite-conflict')],
      { onConflict: 'ignore' },
    );
    expect(skipped).toEqual({
      created: 0,
      updated: 0,
      skipped: 1,
      keys: [],
    });
    expect(await ConflictComposite.find({ id: uuidFor(41) })).toBeNull();

    const ignoredFresh = await ConflictComposite.insertManyWithConflict(
      [
        composite('t1', uuidFor(42), 'c1', 'conflict'),
        composite('t2', uuidFor(43), 'c1', 'new-tenant'),
      ],
      { onConflict: 'ignore' },
    );
    expect(ignoredFresh).toEqual({
      created: 1,
      updated: 0,
      skipped: 1,
      keys: [['t2', uuidFor(43)]],
    });
    expect((await ConflictComposite.find({ id: uuidFor(43) }))?.value).toBe(
      'new-tenant',
    );

    const replaced = await ConflictComposite.insertManyWithConflict(
      [
        composite('t1', uuidFor(40), 'c2', 'updated'),
        composite('t2', uuidFor(43), 'c1', 'updated-new'),
      ],
      { onConflict: 'replace' },
    );
    expect(replaced).toEqual({
      created: 0,
      updated: 2,
      skipped: 0,
      keys: [],
    });
    expect((await ConflictComposite.find({ id: uuidFor(40) }))?.value).toBe(
      'updated',
    );

    let conflictError: unknown;
    await ConflictComposite.insertManyWithConflict(
      [
        composite('t3', uuidFor(44), 'fresh', 'ok'),
        composite('t1', uuidFor(45), 'c2', 'unique-conflict'),
      ],
      { onConflict: 'replace' },
    ).catch((error) => {
      conflictError = error;
    });
    expect(queryErrorCode(conflictError)).toBe('UNIQUE_CONFLICT');
    expect(await ConflictComposite.find({ id: uuidFor(44) })).toBeNull();
    expect(await ConflictComposite.find({ id: uuidFor(45) })).toBeNull();

    await expect(
      ConflictComposite.insertManyWithConflict(
        [composite('t1', uuidFor(46), 'c2', 'fail-unique')],
        { onConflict: 'fail' },
      ),
    ).rejects.toThrow(/Conflict with existing key/);
  }, 60_000);

  it('rolls back a multi-statement fail batch in an ORM-owned transaction', async () => {
    const first = item(uuidFor(50), 'multi-a@x', 'a');
    const second = item(uuidFor(51), 'multi-b@x', 'b', 7);
    const duplicate = item(uuidFor(50), 'multi-c@x', 'duplicate-pk');
    await expect(
      ConflictItem.insertManyWithConflict([first, second, duplicate], {
        onConflict: 'fail',
      }),
    ).rejects.toThrow();

    expect(
      logs.filter((entry) => entry.sql.includes('INSERT INTO')).length,
    ).toBeGreaterThanOrEqual(2);
    expect(await ConflictItem.find({ uuid: uuidFor(50) })).toBeNull();
    expect(await ConflictItem.find({ uuid: uuidFor(51) })).toBeNull();
  }, 60_000);

  it('leaves caller-owned transaction rollback to the caller: catching commits earlier writes, propagating rolls back', async () => {
    await ConflictItem.insertManyWithConflict(
      [item(uuidFor(55), 'owned-taken@x', 'taken')],
      { onConflict: 'fail' },
    );
    const manager = new YdbTransactionManager(executor!);

    let caught: unknown;
    await manager.runInTransaction(async (trx) => {
      try {
        await ConflictItem.insertManyWithConflict(
          [
            item(uuidFor(56), 'owned-ok@x', 'earlier'),
            item(uuidFor(57), 'owned-taken@x', 'conflict'),
          ],
          { trx, onConflict: 'replace' },
        );
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toMatchObject({
      name: 'YdbQueryError',
      code: 'UNIQUE_CONFLICT',
    });
    expect((await ConflictItem.find({ uuid: uuidFor(56) }))?.label).toBe(
      'earlier',
    );
    expect(await ConflictItem.find({ uuid: uuidFor(57) })).toBeNull();
    expect((await ConflictItem.find({ uuid: uuidFor(55) }))?.label).toBe(
      'taken',
    );

    let propagatedError: unknown;
    await manager
      .runInTransaction(async (trx) => {
        await ConflictItem.insertManyWithConflict(
          [
            item(uuidFor(58), 'owned-propagate@x', 'earlier'),
            item(uuidFor(59), 'owned-taken@x', 'conflict'),
          ],
          { trx, onConflict: 'replace' },
        );
      })
      .catch((error) => {
        propagatedError = error;
      });
    expect(queryErrorCode(propagatedError)).toBe('UNIQUE_CONFLICT');
    expect(await ConflictItem.find({ uuid: uuidFor(58) })).toBeNull();
    expect(await ConflictItem.find({ uuid: uuidFor(59) })).toBeNull();
    expect((await ConflictItem.find({ uuid: uuidFor(55) }))?.label).toBe(
      'taken',
    );
  }, 60_000);

  it('keeps default insertMany unchanged (UPSERT, original instances, widened QueryOptions ignored onConflict)', async () => {
    const typedOptions = { idempotent: false, onConflict: 'fail' as const };
    const widened: QueryOptions = typedOptions;
    const first = item(uuidFor(60), 'default-a@x', 'one');
    const second = item(uuidFor(61), 'default-b@x', 'two');
    const result = await ConflictItem.insertMany([first, second], widened);
    expect(result).toEqual([first, second]);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
    expect((await ConflictItem.find({ uuid: uuidFor(60) }))?.label).toBe('one');

    const overwrite = item(uuidFor(60), 'default-a@x', 'overwritten');
    const overwritten = await ConflictItem.insertMany([overwrite], widened);
    expect(overwritten[0]).toBe(overwrite);
    expect((await ConflictItem.find({ uuid: uuidFor(60) }))?.label).toBe(
      'overwritten',
    );
  }, 60_000);

  it('rejects expressions on unique-index keys before SQL for every explicit mode and allows non-key expressions', async () => {
    const slot = new Date('2030-01-01T00:00:00.000Z');
    for (const mode of ['fail', 'ignore', 'replace'] as const) {
      logs = [];
      await expect(
        ConflictJob.insertManyWithConflict(
          [
            job(uuidFor(70), 'ok', slot, slot),
            job(uuidFor(71), 'late', now() as unknown as Date, slot),
          ],
          { onConflict: mode },
        ),
      ).rejects.toMatchObject({
        name: 'YdbQueryError',
        code: 'EXPRESSION_CONTEXT',
      });
      expect(logs).toHaveLength(0);
    }

    await ConflictJob.insertManyWithConflict(
      [job(uuidFor(72), 'existing', slot, slot)],
      { onConflict: 'fail' },
    );
    const before = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    const entity = job(uuidFor(72), 'updated', slot, slot);
    (entity as any).heartbeat = now();
    const replaced = await ConflictJob.insertManyWithConflict([entity], {
      onConflict: 'replace',
    });
    const after = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    expect(replaced).toEqual({
      created: 0,
      updated: 1,
      skipped: 0,
      keys: [],
    });
    expect(entity.heartbeat).toBeInstanceOf(Date);
    const ts = entity.heartbeat.getTime();
    expect(ts).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(ts).toBeLessThanOrEqual(after.getTime() + 5_000);
    const stored = await ConflictJob.find({ uuid: uuidFor(72) });
    expect(stored!.heartbeat.getTime()).toBe(ts);
  }, 60_000);
});
