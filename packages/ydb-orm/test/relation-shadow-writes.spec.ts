import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { OrderLine } from './fixtures/relation_shadow/order-line.entity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { Account } from './fixtures/relation_shadow/single-target.entity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const ACC_ID = '33333333-3333-4333-8333-333333333333';

function order(overrides: Partial<Order> = {}): Order {
  const entity = new Order();
  entity.id = ORDER_ID;
  entity.title = 'order';
  Object.assign(entity, overrides);
  return entity;
}

function organization(id = ORG_ID, region = 'eu'): Organization {
  const entity = new Organization();
  entity.id = id;
  entity.region_id = region;
  return entity;
}

function account(id = ACC_ID): Account {
  const entity = new Account();
  entity.id = id;
  return entity;
}

describe('shadow relation writes', () => {
  afterEach(() => {
    Order.setExecutor(undefined);
    OrderLine.setExecutor(undefined);
  });

  it('insertMany binds every implicit component from a full navigation object', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.insertMany([order({ organization: organization() })]);

    const [call] = db.calls;
    expect(call.sql).toContain('`organizationId`');
    expect(call.sql).toContain('`organizationRegionId`');
    expect(call.sql).toContain('$organizationId_0');
    expect(call.sql).toContain('$organizationRegionId_0');
    expect(call.params.organizationRegionId_0).toBeDefined();
    db.assertComplete();
  });

  it('insertMany accepts a partial target object containing only the PK tuple', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.insertMany([
      order({ organization: { id: ORG_ID, region_id: 'eu' } as Organization }),
    ]);

    expect(db.calls[0].sql).toContain('`organizationId`');
    expect(db.calls[0].sql).toContain('`organizationRegionId`');
    db.assertComplete();
  });

  it('insertMany omits shadow columns when the relation is absent', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.insertMany([order()]);

    expect(db.calls[0].sql).not.toContain('`organizationId`');
    db.assertComplete();
  });

  it('insertMany writes explicit NULL components for a null relation', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.insertMany([order({ organization: null as any })]);

    expect(db.calls[0].sql).toContain('`organizationId`');
    expect(db.calls[0].params.organizationId_0).toBeDefined();
    db.assertComplete();
  });

  it('rejects a missing primary shadow relation before any SQL', async () => {
    const db = createScriptedExecutor();
    OrderLine.setExecutor(db.executor);
    const line = new OrderLine();
    line.line_id = ORDER_ID;
    line.quantity = 1;

    await expect(OrderLine.insertMany([line])).rejects.toThrow(
      /RELATION_VALUE_REQUIRED: many-to-one "organization" on OrderLine/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('classifies partial/mixed-null primary tuples as required (R6-M1)', async () => {
    const db = createScriptedExecutor();
    OrderLine.setExecutor(db.executor);
    const partial = new OrderLine();
    partial.line_id = ORDER_ID;
    partial.quantity = 1;
    partial.organization = { id: ORG_ID } as Organization;
    await expect(OrderLine.insertMany([partial])).rejects.toThrow(
      /RELATION_VALUE_REQUIRED: many-to-one "organization" on OrderLine/,
    );

    const mixed = new OrderLine();
    mixed.line_id = ORDER_ID;
    mixed.quantity = 1;
    mixed.organization = {
      id: ORG_ID,
      region_id: null,
    } as unknown as Organization;
    await expect(OrderLine.insertMany([mixed])).rejects.toThrow(
      /RELATION_VALUE_REQUIRED: many-to-one "organization" on OrderLine/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('rejects a conflicting declared scalar and navigation value before SQL', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);
    const entity = order({
      accountId: ACC_ID,
      account: account('44444444-4444-4444-8444-444444444444'),
    });

    await expect(Order.save(entity)).rejects.toThrow(
      /RELATION_VALUE_CONFLICT: many-to-one "account" on Order/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('accepts equal declared and navigation values', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'order',
      accountId: ACC_ID,
      organizationId: ORG_ID,
      organizationRegionId: 'eu',
    });
    Order.setExecutor(db.executor);

    await Order.save(
      order({
        accountId: ACC_ID,
        account: account(),
        organization: organization(),
      }),
    );

    expect(db.calls[0].sql).toContain('UPDATE `shadow_orders`');
    db.assertComplete();
  });

  it('update sets shadow columns and keeps the declared PK in WHERE', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'order',
      organizationId: ORG_ID,
      organizationRegionId: 'eu',
    });
    Order.setExecutor(db.executor);

    await Order.save(order({ organization: organization() }));

    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId` = $organizationId');
    expect(sql).toContain('`organizationRegionId` = $organizationRegionId');
    expect(sql).toContain('WHERE `id` = $id');
    expect(sql).toContain('RETURNING *');
    db.assertComplete();
  });

  it('update leaves shadow columns untouched when the relation is not supplied', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'renamed',
    });
    Order.setExecutor(db.executor);

    await Order.save(order({ title: 'renamed' }));

    const sql = db.calls[0].sql;
    expect(sql).not.toContain('organizationId =');
    expect(sql).not.toContain('organizationRegionId =');
    db.assertComplete();
  });

  it('update clears every component on an explicit null relation', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'order',
      organizationId: null,
      organizationRegionId: null,
    });
    Order.setExecutor(db.executor);

    await Order.save(order({ organization: null as any }));

    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId` = $organizationId');
    expect(sql).toContain('`organizationRegionId` = $organizationRegionId');
    db.assertComplete();
  });

  it('update of a primary shadow PK uses it in WHERE and excludes it from SET', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_order_lines`/).returnsRows({
      line_id: ORDER_ID,
      quantity: 2,
      organizationId: ORG_ID,
      organizationRegionId: 'eu',
    });
    OrderLine.setExecutor(db.executor);
    const line = new OrderLine();
    line.line_id = ORDER_ID;
    line.quantity = 2;
    line.organization = organization();

    await OrderLine.save(line);

    const sql = db.calls[0].sql;
    expect(sql).toContain(
      'WHERE `line_id` = $line_id AND `organizationId` = $organizationId',
    );
    const setClause = sql.split('SET')[1]?.split('WHERE')[0] ?? '';
    expect(setClause).toContain('`quantity`');
    expect(setClause).not.toContain('`organizationId`');
    db.assertComplete();
  });

  it('updateBy translates a relation patch into SET columns, not an unknown field', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders` SET/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.updateBy({ id: ORDER_ID }, {
      organization: organization(),
    } as any);

    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId` = $s');
    expect(sql).toContain('`organizationRegionId` = $s');
    expect(sql).toContain('RETURNING `id`');
    db.assertComplete();
  });

  it('updateBy ignores an explicitly undefined relation property', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders` SET/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.updateBy({ id: ORDER_ID }, {
      title: 'renamed',
      organization: undefined,
    } as any);

    expect(db.calls[0].sql).toContain('`title`');
    expect(db.calls[0].sql).not.toContain('organizationId');
    db.assertComplete();
  });

  it('updateBy rejects a primary relation in the patch before any SQL', async () => {
    const db = createScriptedExecutor();
    OrderLine.setExecutor(db.executor);

    await expect(
      OrderLine.updateBy({ line_id: ORDER_ID }, {
        organization: organization(),
      } as any),
    ).rejects.toThrow(/primary key columns cannot be changed by updateBy/);
    expect(db.calls).toHaveLength(0);
  });

  it('insertMany groups rows with and without the relation into separate UPSERTs', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    const withRelation = order({ organization: organization() });
    const alsoWithRelation = order({
      id: '55555555-5555-4555-8555-555555555555',
      organization: organization(),
    });
    const withoutRelation = order({
      id: '66666666-6666-4666-8666-666666666666',
    });

    await Order.insertMany([withRelation, alsoWithRelation, withoutRelation]);

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toContain('`organizationId`');
    expect(db.calls[1].sql).not.toContain('`organizationId`');
    db.assertComplete();
  });

  it('a failed batch plan produces no SQL for any row', async () => {
    const db = createScriptedExecutor();
    OrderLine.setExecutor(db.executor);
    const valid = new OrderLine();
    valid.line_id = ORDER_ID;
    valid.quantity = 1;
    valid.organization = organization();
    const invalid = new OrderLine();
    invalid.line_id = '77777777-7777-4777-8777-777777777777';
    invalid.quantity = 2;

    await expect(OrderLine.insertMany([valid, invalid])).rejects.toThrow(
      /RELATION_VALUE_REQUIRED/,
    );
    expect(db.calls).toHaveLength(0);
  });
});
