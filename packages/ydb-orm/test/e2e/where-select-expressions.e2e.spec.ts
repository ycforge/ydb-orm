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
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSchemaSyncer,
  YdbSecurityAAD,
  cast,
  coalesce,
  configureEntities,
  getEncryptionManager,
  gte,
  lte,
  now,
  releaseEntitiesFromScope,
  getEntityOrmScope,
  wrapExecutorWithLogging,
} from '../../src/index.js';
import type { Utf8, Uuid, YdbServerTimeExecutor } from '../../src/index.js';
import { authenticatedStubEncryptionStack } from '../helpers/envelope-providers.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

const SUFFIX = Date.now();
const TABLE_ITEMS = `e2e_wse_items_${SUFFIX}`;
const TABLE_ENVELOPES = `e2e_wse_envelopes_${SUFFIX}`;
const JOBS_TABLE = `e2e_wse_jobs_tbl_${SUFFIX}`;
const AUDIT_TABLE = `e2e_wse_audit_tbl_${SUFFIX}`;

@YdbEntity(TABLE_ITEMS)
class WseItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Utf8')
  declare status: Utf8;

  @YdbColumn('Int64')
  declare attempts: number | null;

  @YdbColumn('Int32')
  declare fencing_token: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity(TABLE_ENVELOPES)
class WseEnvelope extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Utf8')
  @YdbSecurityAAD()
  declare tenant: Utf8;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbEncrypted()
  declare secret: string;
}

const UUID_PAST = '11111111-1111-4111-8111-111111111111';
const UUID_FUTURE = '22222222-2222-4222-8222-222222222222';
const UUID_OTHER = '33333333-3333-4333-8333-333333333333';
const ENVELOPE_ID = '44444444-4444-4444-8444-444444444444';

let ctx: E2eContext | null = null;
let logs: Array<{ sql: string; paramNames: string[] }> = [];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  await createTableForEntity(ctx.executor, WseItem);

  const stack = authenticatedStubEncryptionStack('e2e-wse');
  const syncer = new YdbSchemaSyncer(ctx.driver, ctx.executor);
  const logged = wrapExecutorWithLogging(ctx.executor, {
    log(entry) {
      logs.push({ sql: entry.sql, paramNames: entry.paramNames });
    },
  });
  configureEntities([WseItem], { executor: logged });
  configureEntities([WseEnvelope], {
    executor: logged,
    encryptionSchemaInspector: syncer,
    encryption: {
      mode: 'per-entity',
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
      jobs: { tableName: JOBS_TABLE },
      audit: { tableName: AUDIT_TABLE },
    },
  });
  await getEncryptionManager().init();
  await createTableForEntity(ctx.executor, WseEnvelope);

  const serverNow = await (ctx.executor as YdbServerTimeExecutor).serverTime();
  const past = new Date(serverNow.getTime() - 60 * 60_000);
  const future = new Date(serverNow.getTime() + 60 * 60_000);
  const row = (
    uuid: Uuid,
    name: Utf8,
    status: Utf8,
    attempts: number | null,
    fencing_token: number,
    next_attempt_at: Date,
  ): WseItem =>
    Object.assign(new WseItem(), {
      uuid,
      name,
      status,
      attempts,
      fencing_token,
      next_attempt_at,
    });
  await WseItem.insertMany([
    row(UUID_PAST, 'past', 'ok', null, 5, past),
    row(UUID_FUTURE, 'future', 'ok', 4, 12, future),
    row(UUID_OTHER, 'other-past', 'other', 2, 12, past),
  ]);

  const envelope = new WseEnvelope();
  envelope.uuid = ENVELOPE_ID;
  envelope.tenant = 'tenant-a';
  envelope.name = 'visible-name';
  envelope.secret = 'top-secret-value';
  await WseEnvelope.insertMany([envelope]);
});

beforeEach(() => {
  logs = [];
});

afterAll(async () => {
  if (!ctx) return;
  await dropTableForEntity(ctx.executor, WseEnvelope);
  await dropTableForEntity(ctx.executor, WseItem);
  for (const table of [JOBS_TABLE, AUDIT_TABLE]) {
    try {
      await ctx.executor([
        `DROP TABLE IF EXISTS \`${table}\``,
      ] as unknown as TemplateStringsArray);
    } catch {
      // ignore cleanup errors
    }
  }
  const scope = getEntityOrmScope(WseEnvelope);
  if (scope) releaseEntitiesFromScope(scope, [WseItem, WseEnvelope]);
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('WHERE/SELECT expressions e2e (#327)', () => {
  it('evaluates lte/gte with now() against real Timestamp values', async () => {
    const pastRows = await WseItem.query()
      .where(lte('next_attempt_at', now()))
      .getMany();
    expect(pastRows.map((row) => row.uuid).sort()).toEqual(
      [UUID_PAST, UUID_OTHER].sort(),
    );

    const futureRows = await WseItem.query()
      .where({ status: 'ok' })
      .andWhere(gte('next_attempt_at', now()))
      .getMany();
    expect(futureRows.map((row) => row.uuid)).toEqual([UUID_FUTURE]);
  }, 30_000);

  it('projects cast/coalesce expressions and decodes Int64 and NULL raw cells', async () => {
    const rows = await WseItem.query()
      .where({ status: 'ok' })
      .select({
        id: 'uuid',
        name: 'name',
        attempts: 'attempts',
        attemptsOrZero: coalesce('attempts', 0),
        token64: cast('fencing_token', 'Int64'),
      })
      .orderBy('name', 'ASC')
      .getRawMany();

    expect(rows).toEqual([
      {
        id: UUID_FUTURE,
        name: 'future',
        attempts: 4,
        attemptsOrZero: 4,
        token64: 12,
      },
      {
        id: UUID_PAST,
        name: 'past',
        attempts: null,
        attemptsOrZero: 0,
        token64: 5,
      },
    ]);
    expect(Object.keys(rows[0])).toEqual([
      'id',
      'name',
      'attempts',
      'attemptsOrZero',
      'token64',
    ]);
    const sql = logs.map((entry) => entry.sql).join('\n');
    expect(sql).toContain('COALESCE(`attempts`, $r');
    expect(sql).toContain('CAST(`fencing_token` AS Int64)');

    const first = await WseItem.query()
      .where({ uuid: UUID_PAST })
      .select({ id: 'uuid', attempts: 'attempts' })
      .getRawOne();
    expect(first).toEqual({ id: UUID_PAST, attempts: null });

    const empty = await WseItem.query()
      .where({ status: 'missing' })
      .select({ id: 'uuid' })
      .getRawOne();
    expect(empty).toBeNull();
  }, 30_000);

  it('requires explicit projection and rejects getMany for aliased raw projections', async () => {
    await expect(WseItem.query().getRawMany()).rejects.toMatchObject({
      code: 'RAW_PROJECTION_REQUIRED',
    });
    await expect(
      WseItem.query()
        .select({ id: 'uuid', token: cast('fencing_token', 'Int64') })
        .getMany(),
    ).rejects.toMatchObject({ code: 'EXPRESSION_CONTEXT' });
    expect(logs).toHaveLength(0);
  }, 30_000);

  it('excludes envelope, scheme, AAD and binding columns from envelope raw projections', async () => {
    await expect(WseEnvelope.query().getRawMany()).rejects.toMatchObject({
      code: 'RAW_PROJECTION_REQUIRED',
    });
    for (const projection of [
      ['secret'],
      ['uuid'],
      ['tenant'],
      ['_ydb_envelope'],
      ['_ydb_enc_scheme'],
      ['secret_bi'],
    ]) {
      await expect(
        WseEnvelope.query().select(projection).getRawMany(),
      ).rejects.toMatchObject({
        code: 'RAW_PROJECTION_UNSUPPORTED_FIELD',
      });
    }
    await expect(
      WseEnvelope.query()
        .select({ s: cast('secret', 'Utf8') })
        .getRawMany(),
    ).rejects.toMatchObject({ code: 'RAW_PROJECTION_UNSUPPORTED_FIELD' });
    expect(logs).toHaveLength(0);

    const rows = await WseEnvelope.query()
      .where({ name: 'visible-name' })
      .select({ display: 'name' })
      .getRawMany();
    expect(rows).toEqual([{ display: 'visible-name' }]);
    expect(Object.keys(rows[0])).toEqual(['display']);
    expect(JSON.stringify(rows)).not.toContain('top-secret-value');
    const sql = logs[0].sql;
    expect(sql).toContain('SELECT `name` AS `display`');
    for (const forbidden of [
      'secret',
      '_ydb_envelope',
      '_ydb_enc_scheme',
      'uuid',
      'tenant',
    ]) {
      expect(sql).not.toContain(forbidden);
    }

    // Normal hydrated reads still decrypt the envelope entity.
    const loaded = await WseEnvelope.find({
      uuid: ENVELOPE_ID,
      tenant: 'tenant-a',
    });
    expect(loaded?.secret).toBe('top-secret-value');
  }, 60_000);
});
