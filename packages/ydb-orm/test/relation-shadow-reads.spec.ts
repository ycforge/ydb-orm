import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { InMemoryQueryCache } from '../src/index.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ORDER_ID,
    title: 'order',
    organizationId: ORG_ID,
    organizationRegionId: 'eu',
    ...overrides,
  };
}

describe('shadow relation reads', () => {
  afterEach(() => {
    Order.setExecutor(undefined);
    Order.setCacheProvider(undefined);
    Organization.setExecutor(undefined);
  });

  it('default projection contains shadow columns; instance keys and toJSON do not', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows(row());
    Order.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];

    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId`');
    expect(sql).toContain('`organizationRegionId`');
    expect(Object.keys(order)).not.toContain('organizationId');
    expect(Object.keys(order)).not.toContain('organizationRegionId');
    expect(JSON.stringify(order)).not.toContain('organizationId');
    db.assertComplete();
  });

  it('explicit select adds shadow columns without changing visible fields', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      organizationId: ORG_ID,
      organizationRegionId: 'eu',
    });
    Order.setExecutor(db.executor);

    const order = (await Order.find({ id: ORDER_ID }, { select: ['id'] }))!;

    const sql = db.calls[0].sql;
    expect(sql).toContain('`id`');
    expect(sql).toContain('`organizationId`');
    expect(sql).toContain('`organizationRegionId`');
    const keys = Object.keys(order);
    expect(keys).toContain('id');
    expect(keys).not.toContain('organizationId');
    expect(keys).not.toContain('organizationRegionId');
    db.assertComplete();
  });

  it('loadRelations reuses the captured shadow tuple for the batched target query', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows(row());
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_ID,
      region_id: 'eu',
      name: 'Acme',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);

    expect(order.organization?.name).toBe('Acme');
    // No hidden SELECT of the source row: exactly the list + one target query.
    expect(db.calls).toHaveLength(2);
    expect(db.calls[1].sql).toContain('WHERE (');
    db.assertComplete();
  });

  it('cache hit reconstructs the shadow store without a second read', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows(row());
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_ID,
      region_id: 'eu',
      name: 'Acme',
    });
    const cache = new InMemoryQueryCache();
    Order.setCacheProvider(cache);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await Order.findAll({}, { cache: { ttlMs: 1_000 } });
    const cached = (await Order.findAll({}, { cache: { ttlMs: 1_000 } }))[0];
    await cached.loadRelations(['organization']);

    expect(cached.organization?.name).toBe('Acme');
    // One source SELECT + one target SELECT: the second list read came from cache.
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });

  it('a partially null stored tuple fails instead of producing a fake relation', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows(
      row({ organizationRegionId: null }),
    );
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await expect(order.loadRelations(['organization'])).rejects.toThrow(
      /RELATION_STORED_VALUE_INCOMPLETE: many-to-one "organization" on Order/,
    );
    db.assertComplete();
  });
});
