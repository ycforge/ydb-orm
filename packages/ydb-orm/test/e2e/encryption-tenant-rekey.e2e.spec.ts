import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSecurityAAD,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  getEntityOrmScope,
  getOrCreateRepository,
  getTenantDescriptor,
  releaseEntitiesFromScope,
  type Utf8,
  type Uuid,
} from '../../src/index.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';
import { buildTekExpectedTableSchema } from '../../src/encryption/keys/tek-schema.js';
import { generateCreateTableYql } from '../../src/schema/schema-sync.js';
import { authenticatedStubEncryptionStack } from '../helpers/envelope-providers.js';

/**
 * Real-YDB rekey e2e: a move that changes a PK-resident tenant FK must insert
 * the destination row and delete the source (YDB cannot `UPDATE ... SET` a PK
 * column). Skipped when YDB connection environment is absent.
 */

@YdbTenantEntity({
  name: 'e2e-rekey-org',
  keysTable: 'e2e_rekey_org_tenant_keys',
})
@YdbEntity('e2e_rekey_orgs')
class E2eRekeyOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('e2e_rekey_orders')
class E2eRekeyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Uuid')
  @YdbSecurityAAD()
  @YdbTenantKey(() => E2eRekeyOrg, (tenant) => tenant.id)
  declare organizationId: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

let ctx: E2eContext | null = null;

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;

  const stack = authenticatedStubEncryptionStack('e2e-rekey');
  configureEntities([E2eRekeyOrg, E2eRekeyOrder], {
    executor: ctx.executor,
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

  const keysTable = generateCreateTableYql(
    buildTekExpectedTableSchema(getTenantDescriptor(E2eRekeyOrg)),
  );
  try {
    await ctx.executor([keysTable] as unknown as TemplateStringsArray);
  } catch {
    // Table already exists.
  }
  await createTableForEntity(ctx.executor, E2eRekeyOrder);
});

afterAll(async () => {
  if (!ctx) return;
  await dropTableForEntity(ctx.executor, E2eRekeyOrder);
  try {
    await ctx.executor([
      'DROP TABLE IF EXISTS `e2e_rekey_org_tenant_keys`',
    ] as unknown as TemplateStringsArray);
  } catch {
    // Ignore cleanup errors.
  }
  const scope = getEntityOrmScope(E2eRekeyOrder);
  if (scope) releaseEntitiesFromScope(scope, [E2eRekeyOrg, E2eRekeyOrder]);
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

describeE2e()('Encryption tenant rekey e2e', () => {
  it('moves a PK-resident tenant FK and keeps the row readable', async () => {
    const order = new E2eRekeyOrder();
    order.uuid = '33333333-3333-4333-8333-333333333333';
    order.organizationId = ORG_A;
    order.name = 'rekey-order';
    order.secret = 'rekey-secret';
    await E2eRekeyOrder.insertMany([order]);

    const repo = getOrCreateRepository(E2eRekeyOrder);
    const mover = repo.createTenantMoveRows({ executor: ctx!.executor });
    const result = await mover.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 10,
    });
    expect(result.moved).toBe(1);

    const moved = await E2eRekeyOrder.find({
      uuid: order.uuid,
      organizationId: ORG_B as Uuid,
    } as any);
    expect(moved).not.toBeNull();
    expect(moved?.secret).toBe('rekey-secret');
    expect(moved?.name).toBe('rekey-order');

    const source = await E2eRekeyOrder.find({
      uuid: order.uuid,
      organizationId: ORG_A as Uuid,
    } as any);
    expect(source).toBeNull();

    await E2eRekeyOrder.delete({
      uuid: order.uuid,
      organizationId: ORG_B,
    } as any);
  });
});
