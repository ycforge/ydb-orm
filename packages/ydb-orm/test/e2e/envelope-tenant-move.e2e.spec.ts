import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSchemaSyncer,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  getEncryptionManager,
  getEntityOrmScope,
  releaseEntitiesFromScope,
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

/**
 * Real-YDB tenant move job e2e (spec §26.10): from/to and pairs through the
 * manager, data readable after the move. Skipped without YDB environment.
 */

@YdbTenantEntity({ name: 'e2e-mvj-org', keysTable: 'e2e_mvj_org_keys' })
@YdbEntity('e2e_mvj_orgs')
class E2eMvjOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('e2e_mvj_orders')
class E2eMvjOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => E2eMvjOrg, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted()
  declare secret: string;
}

const ORG_A = '33333333-3333-4333-8333-333333333333';
const ORG_B = '44444444-4444-4444-8444-444444444444';
const ORDER_A = '55555555-5555-4555-8555-555555555555';
const ORDER_B = '66666666-6666-4666-8666-666666666666';
const ENTITIES = [E2eMvjOrg, E2eMvjOrder] as const;

let ctx: E2eContext | null = null;

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;

  const stack = authenticatedStubEncryptionStack('e2e-mvj');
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
  await createTableForEntity(ctx.executor, E2eMvjOrg);
  await createTableForEntity(ctx.executor, E2eMvjOrder);

  for (const id of [ORG_A, ORG_B]) {
    const org = new E2eMvjOrg();
    org.id = id;
    await E2eMvjOrg.insertMany([org]);
  }
  for (const [id, orgId, secret] of [
    [ORDER_A, ORG_A, 'order-a-secret'],
    [ORDER_B, ORG_A, 'order-b-secret'],
  ] as const) {
    const order = new E2eMvjOrder();
    order.id = id;
    order.orgId = orgId;
    order.secret = secret;
    await E2eMvjOrder.insertMany([order]);
  }
});

afterAll(async () => {
  if (!ctx) return;
  await dropTableForEntity(ctx.executor, E2eMvjOrder);
  await dropTableForEntity(ctx.executor, E2eMvjOrg);
  for (const table of [
    'e2e_mvj_org_keys',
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
  const scope = getEntityOrmScope(E2eMvjOrder);
  if (scope) releaseEntitiesFromScope(scope, [...ENTITIES]);
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('Envelope tenant move e2e', () => {
  it('moves one tenant with from/to and keeps every row readable', async () => {
    const manager = getEncryptionManager();
    const job = await manager.moveTenant({
      entity: E2eMvjOrder,
      from: { id: ORG_A },
      to: { id: ORG_B },
    });
    const result = await job.run({ signal: AbortSignal.timeout(120_000) });
    expect(result.state).toBe('completed');

    const moved = await E2eMvjOrder.findAll({ orgId: ORG_B });
    expect(moved).toHaveLength(2);
    const secrets = moved.map((row) => row.secret).sort();
    expect(secrets).toEqual(['order-a-secret', 'order-b-secret']);
    expect(await E2eMvjOrder.count({ orgId: ORG_A })).toBe(0);
  });

  it('moves persisted pairs back to the original tenant', async () => {
    const manager = getEncryptionManager();
    const job = await manager.moveTenant({
      entity: E2eMvjOrder,
      pairs: [{ from: { id: ORG_B }, to: { id: ORG_A } }],
    });
    const result = await job.run({ signal: AbortSignal.timeout(120_000) });
    expect(result.state).toBe('completed');

    const rows = await E2eMvjOrder.findAll({ orgId: ORG_A });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.secret).sort()).toEqual([
      'order-a-secret',
      'order-b-secret',
    ]);
  });
});
