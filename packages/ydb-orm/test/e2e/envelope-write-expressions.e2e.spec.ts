import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSchemaSyncer,
  YdbSecurityAAD,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  getEncryptionManager,
  getEntityOrmScope,
  inc,
  now,
  releaseEntitiesFromScope,
  setNull,
  type Uuid,
} from '../../src/index.js';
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
const TABLE_ORDERS = `e2e_ewe_orders_${SUFFIX}`;
const TABLE_REKEY = `e2e_ewe_rekey_${SUFFIX}`;
const KEYS_ORG = `e2e_ewe_org_${SUFFIX}_keys`;
const KEYS_BYTES = `e2e_ewe_bytes_${SUFFIX}_keys`;

@YdbTenantEntity({ name: 'e2e-ewe-org', keysTable: KEYS_ORG })
@YdbEntity(`e2e_ewe_orgs_${SUFFIX}`)
class E2eEweOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbTenantEntity({
  name: 'e2e-ewe-bytes-org',
  keysTable: KEYS_BYTES,
})
@YdbEntity(`e2e_ewe_bytes_orgs_${SUFFIX}`)
class E2eEweBytesOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Bytes')
  declare id: Uint8Array;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity(TABLE_ORDERS)
class E2eEweOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => E2eEweOrg, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity(TABLE_REKEY)
class E2eEweRekeyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Bytes')
  @YdbSecurityAAD()
  @YdbTenantKey(() => E2eEweBytesOrg, (tenant) => tenant.id)
  declare tenantBytes: Uint8Array;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const UUID_A = '22222222-2222-4222-8222-222222222222';
const UUID_B = '33333333-3333-4333-8333-333333333333';
const ENTITIES = [
  E2eEweOrg,
  E2eEweBytesOrg,
  E2eEweOrder,
  E2eEweRekeyOrder,
] as const;

let ctx: E2eContext | null = null;

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;

  const stack = authenticatedStubEncryptionStack('e2e-ewe');
  configureEntities([...ENTITIES], {
    executor: ctx.executor,
    encryptionSchemaInspector: new YdbSchemaSyncer(ctx.driver, ctx.executor),
    encryption: {
      mode: 'full',
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    },
  });
  await getEncryptionManager().init();
  for (const Entity of ENTITIES) {
    await createTableForEntity(ctx.executor, Entity);
  }
  const org = new E2eEweOrg();
  org.id = ORG_ID;
  await E2eEweOrg.insertMany([org]);
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [
    E2eEweRekeyOrder,
    E2eEweOrder,
    E2eEweBytesOrg,
    E2eEweOrg,
  ]) {
    await dropTableForEntity(ctx.executor, Entity);
  }
  for (const table of [
    KEYS_ORG,
    KEYS_BYTES,
    'ydb_encryption_jobs',
    'ydb_encryption_audit',
  ]) {
    try {
      await ctx.executor([
        `DROP TABLE IF EXISTS \`${table}\``,
      ] as unknown as TemplateStringsArray);
    } catch {
      // Ignore cleanup errors.
    }
  }
  const scope = getEntityOrmScope(E2eEweOrder);
  if (scope) releaseEntitiesFromScope(scope, [...ENTITIES]);
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('Envelope write expressions e2e (#320)', () => {
  it('insertMany with expressions UPSERTs duplicate envelope PKs and applies server values', async () => {
    const existing = new E2eEweOrder();
    existing.uuid = UUID_A;
    existing.orgId = ORG_ID;
    existing.secret = 'old-secret';
    existing.attempts = 0;
    existing.next_attempt_at = new Date('2030-01-01T00:00:00.000Z');
    await E2eEweOrder.insertMany([existing]);

    const updated = new E2eEweOrder();
    updated.uuid = UUID_A;
    updated.orgId = ORG_ID;
    updated.secret = 'new-secret';
    updated.attempts = 5;
    (updated as any).next_attempt_at = setNull();
    const fresh = new E2eEweOrder();
    fresh.uuid = UUID_B;
    fresh.orgId = ORG_ID;
    fresh.secret = 'fresh-secret';
    fresh.attempts = 1;
    (fresh as any).next_attempt_at = now();

    const before = await (ctx!.executor as any).serverTime();
    const result = await E2eEweOrder.insertMany([updated as any, fresh as any]);
    const after = await (ctx!.executor as any).serverTime();

    expect(result[0]).toBe(updated);
    expect(result[1]).toBe(fresh);
    expect(updated.next_attempt_at).toBeNull();
    expect(fresh.next_attempt_at).toBeInstanceOf(Date);
    const freshTime = (fresh.next_attempt_at as Date).getTime();
    expect(freshTime).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(freshTime).toBeLessThanOrEqual(after.getTime() + 5_000);

    const storedUpdated = await E2eEweOrder.find({
      uuid: UUID_A,
      orgId: ORG_ID,
    } as any);
    expect(storedUpdated?.secret).toBe('new-secret');
    expect(String(storedUpdated?.attempts)).toBe('5');
    expect(storedUpdated?.next_attempt_at).toBeNull();

    const storedFresh = await E2eEweOrder.find({
      uuid: UUID_B,
      orgId: ORG_ID,
    } as any);
    expect(storedFresh?.secret).toBe('fresh-secret');
    expect(storedFresh?.next_attempt_at).toBeInstanceOf(Date);
    expect((storedFresh!.next_attempt_at as Date).getTime()).toBe(freshTime);
  }, 30_000);

  it('save rekeys a PK-resident tenant binding with a plain-field write expression', async () => {
    const oldTenant = new Uint8Array([1, 2, 3, 4]);
    const order = new E2eEweRekeyOrder();
    order.tenantBytes = new Uint8Array(oldTenant);
    order.attempts = 0;
    order.next_attempt_at = null;
    order.secret = 'rekey-secret';
    await E2eEweRekeyOrder.save(order);

    order.tenantBytes[0] = 5;
    order.tenantBytes[1] = 6;
    order.tenantBytes[2] = 7;
    order.tenantBytes[3] = 8;
    (order as any).attempts = inc(1);
    (order as any).next_attempt_at = now();

    const before = await (ctx!.executor as any).serverTime();
    const saved = await E2eEweRekeyOrder.save(order);
    const after = await (ctx!.executor as any).serverTime();

    expect(String(saved.attempts)).toBe('1');
    expect(saved.next_attempt_at).toBeInstanceOf(Date);
    const savedTime = (saved.next_attempt_at as Date).getTime();
    expect(savedTime).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(savedTime).toBeLessThanOrEqual(after.getTime() + 5_000);

    const moved = await E2eEweRekeyOrder.find({
      uuid: order.uuid,
      tenantBytes: new Uint8Array(order.tenantBytes),
    } as any);
    expect(moved).not.toBeNull();
    expect(moved?.secret).toBe('rekey-secret');
    expect(String(moved?.attempts)).toBe('1');
    expect((moved!.next_attempt_at as Date).getTime()).toBe(savedTime);
    expect(
      await E2eEweRekeyOrder.find({
        uuid: order.uuid,
        tenantBytes: oldTenant,
      } as any),
    ).toBeNull();
  }, 30_000);
});
