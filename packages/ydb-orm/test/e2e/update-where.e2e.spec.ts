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
  YdbEntity,
  YdbPrimaryColumn,
  configureEntities,
  inc,
  now,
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
const TABLE_ACCOUNTS = `e2e_uw_accounts_${SUFFIX}`;
const TABLE_SECRETS = `e2e_uw_secrets_${SUFFIX}`;

@YdbEntity(TABLE_ACCOUNTS)
class UpdateAccount extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare status: Utf8;

  @YdbColumn('Int32')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare updated_at: Date;
}

@YdbEntity(TABLE_SECRETS)
class UpdateLegacySecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string | null;
}

const UUID_CAS = '11111111-1111-4111-8111-111111111111';
const UUID_RETURNING = '22222222-2222-4222-8222-222222222222';
const UUID_CONTRADICT = '33333333-3333-4333-8333-333333333333';
const UUID_SECRET_PRESENT = '44444444-4444-4444-8444-444444444444';
const UUID_SECRET_NULL = '55555555-5555-4555-8555-555555555555';

let ctx: E2eContext | null = null;
let logs: Array<{ sql: string; paramNames: string[] }> = [];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of [UpdateAccount, UpdateLegacySecret]) {
    await createTableForEntity(ctx.executor, Entity);
  }
  const logged = wrapExecutorWithLogging(ctx.executor, {
    log(entry) {
      logs.push({ sql: entry.sql, paramNames: entry.paramNames });
    },
  });
  configureEntities([UpdateAccount], { executor: logged });
  configureEntities([UpdateLegacySecret], {
    executor: logged,
    encryptionProvider: ctx.encryptionProvider,
    blindIndexProvider: ctx.blindIndexProvider,
  });

  const serverNow = await (ctx.executor as YdbServerTimeExecutor).serverTime();
  const account = (uuid: Uuid, status: Utf8, attempts: number): UpdateAccount =>
    Object.assign(new UpdateAccount(), {
      uuid,
      status,
      attempts,
      updated_at: serverNow,
    });
  await UpdateAccount.insertMany([
    account(UUID_CAS, 'pending', 0),
    account(UUID_RETURNING, 'open', 3),
    account(UUID_CONTRADICT, 'pending', 1),
  ]);

  const secret = (
    uuid: Uuid,
    name: Utf8,
    value: string | null,
  ): UpdateLegacySecret =>
    Object.assign(new UpdateLegacySecret(), {
      uuid,
      name,
      secret: value,
    });
  await UpdateLegacySecret.insertMany([
    secret(UUID_SECRET_PRESENT, 'present', 'secret-one'),
    secret(UUID_SECRET_NULL, 'empty', null),
  ]);
});

beforeEach(() => {
  logs = [];
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [UpdateLegacySecret, UpdateAccount]) {
    Entity.setExecutor(undefined);
    Entity.setEncryptionProvider(undefined);
    Entity.setBlindIndexProvider(undefined);
    await dropTableForEntity(ctx.executor, Entity);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('updateWhere e2e (#322)', () => {
  it('yields exactly one affected row under concurrent CAS updates', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        UpdateAccount.updateWhere({ uuid: UUID_CAS, status: 'pending' })
          .set({ status: 'claimed', attempts: inc(1) })
          .execute(),
      ),
    );
    const affected = results.map((result) => result.affected);
    expect(affected.filter((count) => count === 1)).toHaveLength(1);
    expect(affected.filter((count) => count === 0)).toHaveLength(5);
    expect(results.reduce((sum, result) => sum + result.affected, 0)).toBe(1);

    const row = await UpdateAccount.find({ uuid: UUID_CAS });
    expect(row?.status).toBe('claimed');
    expect(String(row?.attempts)).toBe('1');
  }, 30_000);

  it('supports RETURNING for approved fields and counts affected rows', async () => {
    const before = await (ctx!.executor as YdbServerTimeExecutor).serverTime();
    const result = await UpdateAccount.updateWhere({ uuid: UUID_RETURNING })
      .set({ status: 'done', attempts: inc(2), updated_at: now() })
      .returning(['status', 'attempts', 'updated_at'])
      .execute();
    const after = await (ctx!.executor as YdbServerTimeExecutor).serverTime();

    expect(result.affected).toBe(1);
    expect(result.rows).toHaveLength(1);
    expect(Object.keys(result.rows[0])).toEqual([
      'status',
      'attempts',
      'updated_at',
    ]);
    expect(result.rows[0].status).toBe('done');
    expect(String(result.rows[0].attempts)).toBe('5');
    expect(result.rows[0].updated_at).toBeInstanceOf(Date);
    const ts = (result.rows[0].updated_at as Date).getTime();
    expect(ts).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(ts).toBeLessThanOrEqual(after.getTime() + 5_000);

    const withPk = await UpdateAccount.updateWhere({ uuid: UUID_RETURNING })
      .set({ status: 'final' })
      .returning(['uuid', 'status'])
      .execute();
    expect(withPk.affected).toBe(1);
    expect(withPk.rows).toEqual([{ uuid: UUID_RETURNING, status: 'final' }]);

    const stored = await UpdateAccount.find({ uuid: UUID_RETURNING });
    expect(stored?.status).toBe('final');
    expect(String(stored?.attempts)).toBe('5');
  }, 30_000);

  it('renders legacy encrypted presence as IS [NOT] NULL without plaintext binds', async () => {
    logs = [];
    const present = await UpdateLegacySecret.updateWhere({
      secret: { $isPresent: true },
    })
      .set({ name: 'present-updated' })
      .execute();
    expect(present.affected).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0].sql).toContain('`secret` IS NOT NULL');
    expect(logs[0].sql).not.toContain('secret-one');
    expect(logs[0].paramNames).toEqual(['s0']);

    logs = [];
    const nulls = await UpdateLegacySecret.updateWhere({
      secret: { $isNull: true },
    })
      .set({ name: 'empty-updated' })
      .execute();
    expect(nulls.affected).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0].sql).toContain('`secret` IS NULL');
    expect(logs[0].paramNames).toEqual(['s0']);

    const presentRow = await UpdateLegacySecret.find({
      uuid: UUID_SECRET_PRESENT,
    });
    const nullRow = await UpdateLegacySecret.find({ uuid: UUID_SECRET_NULL });
    expect(presentRow?.name).toBe('present-updated');
    expect(presentRow?.secret).toBe('secret-one');
    expect(nullRow?.name).toBe('empty-updated');
    expect(nullRow?.secret).toBeNull();
  }, 30_000);

  it('returns affected 0 for contradictory chained filters and leaves the row unchanged', async () => {
    logs = [];
    const result = await UpdateAccount.updateWhere({ status: 'pending' })
      .where({ status: 'impossible' })
      .set({ status: 'mutated', attempts: inc(100) })
      .execute();
    expect(result).toEqual({ affected: 0, rows: [] });
    expect(logs[0].sql).toContain('`status` = $w0 AND `status` = $w1');

    const row = await UpdateAccount.find({ uuid: UUID_CONTRADICT });
    expect(row?.status).toBe('pending');
    expect(String(row?.attempts)).toBe('1');
  }, 30_000);

  it('rejects encrypted returning and encrypted SET before SQL', async () => {
    logs = [];
    await expect(
      UpdateLegacySecret.updateWhere({ uuid: UUID_SECRET_PRESENT })
        .set({ name: 'x' })
        .returning(['name', 'secret'])
        .execute(),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_INVALID_RETURNING_FIELD',
    });
    await expect(
      UpdateLegacySecret.updateWhere({ uuid: UUID_SECRET_PRESENT })
        .set({ name: 'x' })
        .returning(['secret'])
        .execute(),
    ).rejects.toMatchObject({
      code: 'UPDATE_WHERE_INVALID_RETURNING_FIELD',
    });
    await expect(
      UpdateLegacySecret.updateWhere({ uuid: UUID_SECRET_PRESENT })
        .set({ secret: 'new-ciphertext' })
        .execute(),
    ).rejects.toMatchObject({ code: 'UPDATE_WHERE_ENCRYPTED_FIELD' });
    expect(logs).toHaveLength(0);

    const row = await UpdateLegacySecret.find({ uuid: UUID_SECRET_PRESENT });
    expect(row?.name).toBe('present-updated');
    expect(row?.secret).toBe('secret-one');
  }, 30_000);
});
