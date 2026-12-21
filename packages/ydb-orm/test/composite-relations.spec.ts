import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  OneToMany,
  EagerLoad,
  AfterFind,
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

@YdbEntity('shadow_legacy_targets')
class LegacyCompositeTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;
}

@YdbEntity('shadow_legacy_owners')
class LegacyCompositeOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  targetId!: string;

  @ManyToOne(() => LegacyCompositeTarget, 'targetId')
  target?: LegacyCompositeTarget;
}

@YdbEntity('shadow_nested_roots')
@EagerLoad(['organization.orders'])
class NestedEagerRoot extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => InverseOrganization)
  organization?: InverseOrganization;
}

@YdbEntity('shadow_b2_parents')
class B2Parent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @OneToMany(() => B2Child, { inverse: (child) => child.parent })
  children?: B2Child[];
}

@YdbEntity('shadow_b2_children')
class B2Child extends YdbBaseEntity {
  static afterFindCount = 0;

  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => B2Parent, { primary: true })
  parent?: B2Parent;

  @AfterFind
  onAfterFind(): void {
    B2Child.afterFindCount += 1;
  }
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
      LegacyCompositeOwner,
      LegacyCompositeTarget,
      NestedEagerRoot,
      B2Parent,
      B2Child,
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

  it('assigns null for an eager batch where every shadow tuple is null', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_eager_orders`/).returnsRows(
      { id: '1', title: 'a', organizationId: null, organizationRegionId: null },
      { id: '2', title: 'b', organizationId: null, organizationRegionId: null },
    );
    EagerOrder.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const orders = await EagerOrder.findAll({});

    expect(db.calls).toHaveLength(1);
    expect(orders[0].organization).toBeNull();
    expect(orders[1].organization).toBeNull();
    db.assertComplete();
  });

  it('legacy explicit many-to-one to a composite target still loads by the first component', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_legacy_targets`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    LegacyCompositeOwner.setExecutor(db.executor);
    LegacyCompositeTarget.setExecutor(db.executor);

    const owner = Object.assign(new LegacyCompositeOwner(), {
      id: '11111111-1111-4111-8111-111111111111',
      targetId: ORG_A,
    });
    await getOrCreateRepository(LegacyCompositeOwner).relations.loadRelations(
      [owner],
      ['target'],
    );

    expect(owner.target).toBeInstanceOf(LegacyCompositeTarget);
    expect(owner.target?.id).toBe(ORG_A);
    db.assertComplete();
  });

  it('chunks a large composite eager load within the parameter budget', async () => {
    const rows = Array.from({ length: 250 }, (_, index) => ({
      id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
      title: `order-${index}`,
      organizationId: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
      organizationRegionId: `region-${index}`,
    }));
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_eager_orders`/).returnsRows(...rows);
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    EagerOrder.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await EagerOrder.findAll({});

    expect(db.calls).toHaveLength(4);
    const targetCalls = db.calls.slice(1);
    // 2 columns × 93 identities = 186 params per full chunk; the tail is 64.
    expect(targetCalls.map((call) => Object.keys(call.params).length)).toEqual([
      186, 186, 128,
    ]);
    for (const call of targetCalls) {
      expect(Object.keys(call.params).length).toBeLessThanOrEqual(500);
    }
    db.assertComplete();
  });

  it('empty identity set performs no target query', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_eager_orders`/).returns([[]]);
    EagerOrder.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await EagerOrder.findAll({});

    // One source query; the eager target batch is skipped entirely.
    expect(db.calls).toHaveLength(1);
    db.assertComplete();
  });

  it('traverses a nested eager path through a composite many-to-one then one-to-many', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_nested_roots`/).returnsRows({
      id: '11111111-1111-4111-8111-111111111111',
      organizationId: ORG_A,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_inverse_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_inverse_orders`/).returnsRows({
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      organizationId: ORG_A,
      organizationRegionId: 'eu',
    });
    NestedEagerRoot.setExecutor(db.executor);
    InverseOrganization.setExecutor(db.executor);
    InverseOrder.setExecutor(db.executor);

    const [root] = await NestedEagerRoot.findAll({});

    expect(db.calls).toHaveLength(3);
    expect(root.organization?.id).toBe(ORG_A);
    expect(root.organization?.orders?.map((child) => child.id)).toEqual([
      'aaaaaaaa-1111-4111-8111-111111111111',
    ]);
    db.assertComplete();
  });

  it('deduplicates fetched rows by the complete physical PK (S-B2)', async () => {
    const sharedId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_b2_children`/).returnsRows(
      { id: sharedId, parentId: ORG_A },
      { id: sharedId, parentId: ORG_B },
    );
    B2Child.setExecutor(db.executor);

    const rows = await getOrCreateRepository(
      B2Child,
    ).persistence.fetchByColumnIn('id', [sharedId]);

    expect(rows).toHaveLength(2);
    db.assertComplete();
  });

  it('deduplicates raw rows before hydration using canonical UUID identity (R3-M1)', async () => {
    const lower = 'aaaaaaaa-1111-4111-8111-111111111111';
    const upper = lower.toUpperCase();
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_b2_children`/).returnsRows(
      { id: lower, parentId: ORG_A },
      { id: upper, parentId: ORG_A },
    );
    B2Child.setExecutor(db.executor);
    B2Child.afterFindCount = 0;

    const rows = await getOrCreateRepository(
      B2Child,
    ).persistence.fetchByColumnIn('id', [lower]);

    expect(rows).toHaveLength(1);
    expect(B2Child.afterFindCount).toBe(1);
    db.assertComplete();
  });

  it('pages and orders by every physical PK component (S-B2)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_b2_children`/).returns([[]]);
    B2Child.setExecutor(db.executor);

    await B2Child.findAllPaged({}, { pageSize: 10, limit: 10 });

    expect(db.calls[0].sql).toContain('ORDER BY `id`, `parentId`');
    db.assertComplete();
  });
});
