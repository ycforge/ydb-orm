import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { MembershipEntity } from './fixtures/membership/membership.entity.js';
import { UserEntity } from './fixtures/user/user.entity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

const ORG_A = '22222222-2222-4222-8222-222222222222';
const USER = '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5';

describe('composite related filters', () => {
  afterEach(() => {
    Order.setExecutor(undefined);
    Organization.setExecutor(undefined);
    MembershipEntity.setExecutor(undefined);
    UserEntity.setExecutor(undefined);
  });

  it('full composite identity becomes direct equality predicates: one source query', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.findAll({ organization: { id: ORG_A, region_id: 'eu' } });

    expect(db.calls).toHaveLength(1);
    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId` = $w');
    expect(sql).toContain('`organizationRegionId` = $w');
    expect(sql).not.toContain('IN (SELECT');
    db.assertComplete();
  });

  it('non-PK target predicate fetches identities, then applies a bounded grouped predicate', async () => {
    const db = createScriptedExecutor();
    db.expect(
      /SELECT `id`, `region_id` FROM `shadow_organizations`/,
    ).returnsRows({ id: ORG_A, region_id: 'eu' });
    db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await Order.findAll({ organization: { name: 'Acme' } });

    expect(db.calls).toHaveLength(2);
    const sql = db.calls[1].sql;
    expect(sql).toContain('`organizationId` = $w');
    expect(sql).toContain('AND `organizationRegionId` = $w');
    db.assertComplete();
  });

  it('no matching target identities yields a constant false predicate', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT `id`, `region_id` FROM `shadow_organizations`/).returns([
      [],
    ]);
    db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await Order.findAll({ organization: { name: 'nobody' } });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[1].sql).toContain('WHERE 1 = 0');
    db.assertComplete();
  });

  it('single-PK related filters keep the legacy IN (SELECT ...) shape', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `memberships`/).returns([[]]);
    MembershipEntity.setExecutor(db.executor);
    UserEntity.setExecutor(db.executor);

    await MembershipEntity.findAll({ user: { uuid: USER } });

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain(
      '`user_uuid` IN (SELECT `uuid` FROM `users` WHERE `uuid` = $w',
    );
    db.assertComplete();
  });

  it('rejects an oversized identity set instead of generating an unbounded predicate', async () => {
    const db = createScriptedExecutor();
    const rows = Array.from({ length: 251 }, (_, index) => ({
      id: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
      region_id: 'eu',
    }));
    db.expect(
      /SELECT `id`, `region_id` FROM `shadow_organizations`/,
    ).returnsRows(...rows);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await expect(
      Order.findAll({ organization: { name: 'all' } }),
    ).rejects.toThrow(
      /RELATION_COMPOSITE_UNSUPPORTED: .*more than one bounded predicate/,
    );
  });
});
