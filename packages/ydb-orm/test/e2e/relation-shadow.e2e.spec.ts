import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  createE2eContext,
  closeE2eContext,
  hasYdbCredentials,
  createTableForEntity,
  dropTableForEntity,
  type E2eContext,
} from './setup.js';
import type { YdbExecutor } from '../../src/index.js';
import {
  buildExpectedTableSchema,
  getYdbEntityMetadata,
  planMigration,
  withRetryPolicy,
  YdbSchemaSyncer,
} from '../../src/index.js';
import { unavailableError } from '../helpers/ydb-responses.js';
import {
  E2eShadowAccount,
  E2eShadowOrganization,
  E2eShadowOrder,
  E2eShadowEagerOrder,
  E2eShadowInverseOrganization,
  E2eShadowInverseOrder,
  E2eShadowMigrateOrder,
} from './relation-shadow-entities.js';

let ctx: E2eContext | null = null;

const ENTITIES = [
  E2eShadowAccount,
  E2eShadowOrganization,
  E2eShadowOrder,
  E2eShadowEagerOrder,
  E2eShadowInverseOrganization,
  E2eShadowInverseOrder,
  E2eShadowMigrateOrder,
];

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;
  for (const Entity of ENTITIES) {
    await createTableForEntity(ctx.executor, Entity);
  }
  for (const Entity of ENTITIES) {
    Entity.setExecutor(ctx.executor);
  }
});

afterAll(async () => {
  if (!ctx) return;
  for (const Entity of [...ENTITIES].reverse()) {
    await dropTableForEntity(ctx.executor, Entity);
    Entity.setExecutor(undefined as any);
  }
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

function account(label = 'main'): E2eShadowAccount {
  const entity = new E2eShadowAccount();
  entity.id = randomUUID();
  entity.label = label;
  return entity;
}

function organization(name = 'Acme', region = 'eu'): E2eShadowOrganization {
  const entity = new E2eShadowOrganization();
  entity.id = randomUUID();
  entity.region_id = region;
  entity.name = name;
  return entity;
}

function order(
  organizationRef: E2eShadowOrganization,
  accountRef?: E2eShadowAccount,
): E2eShadowOrder {
  const entity = new E2eShadowOrder();
  entity.id = randomUUID();
  entity.title = 'order';
  entity.organization = organizationRef;
  entity.account = accountRef;
  return entity;
}

describeE2e()('relation-owned shadow foreign keys e2e', () => {
  it('round-trips a single-PK implicit relation via a partial target object', async () => {
    const acc = account('single');
    await E2eShadowAccount.insertMany([acc]);
    const org = organization();
    await E2eShadowOrganization.insertMany([org]);
    const entity = order(org, { id: acc.id } as E2eShadowAccount);
    await E2eShadowOrder.insertMany([entity]);

    const found = (await E2eShadowOrder.find({ id: entity.id }))!;
    await found.loadRelations(['account']);
    expect(found.account?.id).toBe(acc.id);
    expect(found.account?.label).toBe('single');
  });

  it('round-trips a composite-PK implicit relation and clears it with null', async () => {
    const org = organization('Composite', 'eu-central');
    await E2eShadowOrganization.insertMany([org]);
    const entity = order(org);
    await E2eShadowOrder.insertMany([entity]);

    const found = (await E2eShadowOrder.find({ id: entity.id }))!;
    await found.loadRelations(['organization']);
    expect(found.organization?.name).toBe('Composite');
    expect(found.organization?.region_id).toBe('eu-central');

    found.organization = null as any;
    await E2eShadowOrder.save(found);
    const reloaded = (await E2eShadowOrder.find({ id: entity.id }))!;
    await reloaded.loadRelations(['organization']);
    expect(reloaded.organization).toBeNull();
  });

  it('eager loading batches shared composite targets', async () => {
    const shared = organization('Shared', 'eu');
    const other = organization('Other', 'us');
    await E2eShadowOrganization.insertMany([shared, other]);
    const first = new E2eShadowEagerOrder();
    first.id = randomUUID();
    first.title = 'first';
    first.organization = shared;
    const second = new E2eShadowEagerOrder();
    second.id = randomUUID();
    second.title = 'second';
    second.organization = {
      id: shared.id,
      region_id: shared.region_id,
    } as E2eShadowOrganization;
    const third = new E2eShadowEagerOrder();
    third.id = randomUUID();
    third.title = 'third';
    third.organization = other;
    await E2eShadowEagerOrder.insertMany([first, second, third]);

    const loaded = await E2eShadowEagerOrder.findAll({
      id: { $in: [first.id, second.id, third.id] },
    } as any);
    const byId = new Map(loaded.map((entity) => [entity.id, entity]));
    expect(byId.get(first.id)?.organization?.name).toBe('Shared');
    expect(byId.get(second.id)?.organization?.name).toBe('Shared');
    expect(byId.get(third.id)?.organization?.name).toBe('Other');
  });

  it('filters by the full composite identity and by a non-PK target field', async () => {
    const org = organization('Filterable', 'eu');
    await E2eShadowOrganization.insertMany([org]);
    const entity = order(org);
    await E2eShadowOrder.insertMany([entity]);

    const direct = await E2eShadowOrder.findAll({
      organization: { id: org.id, region_id: org.region_id },
    });
    expect(direct.map((item) => item.id)).toContain(entity.id);

    const evaluated = await E2eShadowOrder.findAll({
      organization: { name: 'Filterable' },
    });
    expect(evaluated.map((item) => item.id)).toContain(entity.id);
  });

  it('groups inverse children by the complete parent tuple', async () => {
    const parent = new E2eShadowInverseOrganization();
    parent.id = randomUUID();
    parent.region_id = 'eu';
    await E2eShadowInverseOrganization.insertMany([parent]);

    const child1 = new E2eShadowInverseOrder();
    child1.id = randomUUID();
    child1.organization = parent;
    const child2 = new E2eShadowInverseOrder();
    child2.id = randomUUID();
    child2.organization = {
      id: parent.id,
      region_id: parent.region_id,
    } as E2eShadowInverseOrganization;
    await E2eShadowInverseOrder.insertMany([child1, child2]);

    const found = (await E2eShadowInverseOrganization.find({ id: parent.id }))!;
    await found.loadRelations(['orders']);
    expect(found.orders?.map((child) => child.id).sort()).toEqual(
      [child1.id, child2.id].sort(),
    );
  });

  it('generates and applies additive DDL for a missing shadow column, then reports no changes', async () => {
    if (!ctx) return;
    const syncer = new YdbSchemaSyncer(ctx.driver, ctx.executor);
    await ctx.executor([
      'ALTER TABLE `e2e_shadow_migrate_orders` DROP COLUMN `organizationRegionId`',
    ] as unknown as TemplateStringsArray);

    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(E2eShadowMigrateOrder)!,
    );
    const existing = (await syncer.describeTable('e2e_shadow_migrate_orders'))!;
    const plan = planMigration([expected], [existing]);
    expect(plan.warnings).toEqual([]);
    expect(plan.up.join('\n')).toContain(
      'ADD COLUMN `organizationRegionId` Utf8',
    );
    for (const statement of plan.up) {
      await ctx.executor([statement] as unknown as TemplateStringsArray);
    }
    expect(await syncer.verify([E2eShadowMigrateOrder])).toEqual([]);

    // Changing PK participation is a divergence: warning only, no PK DDL.
    const divergent = {
      ...expected,
      primaryKey: [...expected.primaryKey, ...(expected.shadowColumns ?? [])],
    };
    const pkPlan = planMigration(
      [divergent],
      [(await syncer.describeTable('e2e_shadow_migrate_orders'))!],
    );
    expect(pkPlan.warnings.join(' ')).toMatch(/primary key/);
    expect(pkPlan.up.join('\n')).not.toContain('PRIMARY KEY');
  });

  it('retries prepared relation values on a transient failure and keeps typed FK bindings', async () => {
    if (!ctx) return;
    const org = organization('Retry', 'eu');
    await E2eShadowOrganization.insertMany([org]);
    const entity = order(org);

    const captured: Array<{
      sql: string;
      params: Record<string, unknown>;
    }> = [];
    let attempts = 0;
    const flaky = ((strings: TemplateStringsArray) => {
      attempts += 1;
      const record = { sql: strings[0], params: {} as Record<string, unknown> };
      captured.push(record);
      const base = ctx!.executor(strings);
      const shouldFail = attempts === 1;
      const proxy: any = new Proxy(base as any, {
        get(target, property) {
          if (property === 'parameter') {
            return (name: string, value: unknown) => {
              record.params[name] = value;
              target.parameter(name, value);
              return proxy;
            };
          }
          if (property === 'then') {
            if (shouldFail) {
              return (resolve: any, reject: any) =>
                Promise.reject(unavailableError()).then(resolve, reject);
            }
            return target.then.bind(target);
          }
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return proxy;
    }) as YdbExecutor;

    const retrying = withRetryPolicy(flaky, {
      maxAttempts: 2,
      sleep: () => Promise.resolve(),
    });
    E2eShadowOrder.setExecutor(retrying);
    try {
      await E2eShadowOrder.insertMany([entity], { idempotent: true });
    } finally {
      E2eShadowOrder.setExecutor(ctx.executor);
    }

    expect(attempts).toBe(2);
    expect(captured).toHaveLength(2);
    expect(captured[0].sql).toBe(captured[1].sql);
    for (const attempt of captured) {
      expect((attempt.params.organizationId_0 as any).low128).toBe(
        (captured[0].params.organizationId_0 as any).low128,
      );
      expect((attempt.params.organizationId_0 as any).high128).toBe(
        (captured[0].params.organizationId_0 as any).high128,
      );
      expect((attempt.params.organizationRegionId_0 as any).value).toBe('eu');
    }

    const found = (await E2eShadowOrder.find({ id: entity.id }))!;
    await found.loadRelations(['organization']);
    expect(found.organization?.name).toBe('Retry');
  }, 60_000);

  it('rolls back the row together with prepared relation values', async () => {
    if (!ctx) return;
    const org = organization('Rollback', 'eu');
    await E2eShadowOrganization.insertMany([org]);
    const entity = order(org);

    await expect(
      (
        ctx.executor as unknown as {
          transaction<T>(fn: (trx: YdbExecutor) => Promise<T>): Promise<T>;
        }
      ).transaction(async (trx) => {
        await E2eShadowOrder.insertMany([entity], { trx });
        throw new Error('force rollback');
      }),
    ).rejects.toThrow(/Transaction failed|force rollback/);

    const found = await E2eShadowOrder.find({ id: entity.id });
    expect(found).toBeNull();
  });
});
