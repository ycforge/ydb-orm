import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  EagerLoad,
  getOrCreateRepository,
} from '../src/index.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import {
  InverseOrganization,
  InverseOrder,
} from './fixtures/relation_shadow/org-inverse.entity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

@YdbEntity('shadow_eager_orders')
@EagerLoad(['organization'])
class EagerOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => Organization)
  organization?: Organization;
}

const ORG_A = '22222222-2222-4222-8222-222222222222';
const ORG_B = '33333333-3333-4333-8333-333333333333';

describe('composite relation loading', () => {
  afterEach(() => {
    for (const entity of [
      EagerOrder,
      Order,
      InverseOrganization,
      InverseOrder,
    ]) {
      entity.setExecutor(undefined);
    }
  });

  it('composite eager load uses one batched target query and shares equal targets', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_eager_orders`/).returnsRows(
      {
        id: '1',
        title: 'a',
        organizationId: ORG_A,
        organizationRegionId: 'eu',
      },
      {
        id: '2',
        title: 'b',
        organizationId: ORG_A,
        organizationRegionId: 'eu',
      },
      {
        id: '3',
        title: 'c',
        organizationId: ORG_B,
        organizationRegionId: 'us',
      },
    );
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows(
      { id: ORG_A, region_id: 'eu', name: 'A' },
      { id: ORG_B, region_id: 'us', name: 'B' },
    );
    EagerOrder.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const orders = await EagerOrder.findAll({});

    expect(db.calls).toHaveLength(2);
    expect(orders[0].organization?.name).toBe('A');
    expect(orders[1].organization).toBe(orders[0].organization);
    expect(orders[2].organization?.name).toBe('B');
    expect(db.calls[1].sql).toContain('WHERE (');
    // One predicate per distinct identity, full tuple.
    expect(db.calls[1].sql.match(/= \$p/g)?.length).toBe(4);
    db.assertComplete();
  });

  it('loadRelations deduplicates tuples and skips null relations without IN ()', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows(
      {
        id: '1',
        title: 'a',
        organizationId: ORG_A,
        organizationRegionId: 'eu',
      },
      {
        id: '2',
        title: 'b',
        organizationId: ORG_A,
        organizationRegionId: 'eu',
      },
      { id: '3', title: 'c', organizationId: null, organizationRegionId: null },
    );
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
      name: 'A',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const orders = await Order.findAll({});
    await getOrCreateRepository(Order).relations.loadRelations(orders, [
      'organization',
    ]);

    expect(orders[0].organization?.name).toBe('A');
    expect(orders[1].organization).toBe(orders[0].organization);
    expect(orders[2].organization).toBeNull();
    expect(db.calls[1].sql).not.toContain('IN ()');
    expect(db.calls[1].sql.match(/= \$p/g)?.length).toBe(2);
    db.assertComplete();
  });

  it('inverse one-to-many groups children by the complete parent tuple', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_inverse_organizations`/).returnsRows(
      { id: ORG_A, region_id: 'eu' },
      { id: ORG_B, region_id: 'us' },
    );
    db.expect(/SELECT .* FROM `shadow_inverse_orders`/).returnsRows(
      {
        id: 'aaaaaaaa-1111-4111-8111-111111111111',
        organizationId: ORG_A,
        organizationRegionId: 'eu',
      },
      {
        id: 'aaaaaaaa-2222-4222-8222-222222222222',
        organizationId: ORG_A,
        organizationRegionId: 'eu',
      },
      {
        id: 'aaaaaaaa-3333-4333-8333-333333333333',
        organizationId: ORG_B,
        organizationRegionId: 'us',
      },
      {
        id: 'aaaaaaaa-4444-4444-8444-444444444444',
        organizationId: null,
        organizationRegionId: null,
      },
    );
    InverseOrganization.setExecutor(db.executor);
    InverseOrder.setExecutor(db.executor);

    const parents = await InverseOrganization.findAll({});
    await getOrCreateRepository(InverseOrganization).relations.loadRelations(
      parents,
      ['orders'],
    );

    expect(parents[0].orders?.map((child) => child.id)).toEqual([
      'aaaaaaaa-1111-4111-8111-111111111111',
      'aaaaaaaa-2222-4222-8222-222222222222',
    ]);
    expect(parents[1].orders?.map((child) => child.id)).toEqual([
      'aaaaaaaa-3333-4333-8333-333333333333',
    ]);
    // Arrays are per-instance, never shared.
    expect(parents[0].orders).not.toBe(parents[1].orders);
    db.assertComplete();
  });

  it('inverse grouping rejects a partially null child FK', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_inverse_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_inverse_orders`/).returnsRows({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      organizationId: ORG_A,
      organizationRegionId: null,
    });
    InverseOrganization.setExecutor(db.executor);
    InverseOrder.setExecutor(db.executor);

    const parents = await InverseOrganization.findAll({});
    await expect(
      getOrCreateRepository(InverseOrganization).relations.loadRelations(
        parents,
        ['orders'],
      ),
    ).rejects.toThrow(/RELATION_STORED_VALUE_INCOMPLETE/);
    db.assertComplete();
  });
});
