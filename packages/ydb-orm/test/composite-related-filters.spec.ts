import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { MembershipEntity } from './fixtures/membership/membership.entity.js';
import { UserEntity } from './fixtures/user/user.entity.js';
import { OrderLine } from './fixtures/relation_shadow/order-line.entity.js';
import {
  InverseOrganization,
  InverseOrder,
} from './fixtures/relation_shadow/org-inverse.entity.js';
import { YdbTransactionManager } from '../src/index.js';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  getOrCreateRepository,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

const ORG_A = '22222222-2222-4222-8222-222222222222';
const ORG_B = '33333333-3333-4333-8333-333333333333';
const USER = '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5';

@YdbEntity('wide_filter_entities')
class WideFilterEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => Organization)
  organization?: Organization;
}
for (let index = 0; index < 499; index += 1) {
  YdbColumn('Utf8')(WideFilterEntity.prototype, `c${index}`);
}

describe('composite related filters', () => {
  afterEach(() => {
    Order.setExecutor(undefined);
    Organization.setExecutor(undefined);
    MembershipEntity.setExecutor(undefined);
    UserEntity.setExecutor(undefined);
    OrderLine.setExecutor(undefined);
    InverseOrganization.setExecutor(undefined);
    InverseOrder.setExecutor(undefined);
    WideFilterEntity.setExecutor(undefined);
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
      /SELECT DISTINCT `id`, `region_id` FROM `shadow_organizations`/,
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
    db.expect(
      /SELECT DISTINCT `id`, `region_id` FROM `shadow_organizations`/,
    ).returns([[]]);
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
      /SELECT DISTINCT `id`, `region_id` FROM `shadow_organizations`/,
    ).returnsRows(...rows);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await expect(
      Order.findAll({ organization: { name: 'all' } }),
    ).rejects.toThrow(
      /RELATION_COMPOSITE_UNSUPPORTED: .*more than one bounded predicate/,
    );
  });

  it('null on a non-primary composite relation becomes IS NULL predicates', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.findAll({ organization: null as any });

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain(
      '`organizationId` IS NULL AND `organizationRegionId` IS NULL',
    );
    db.assertComplete();
  });

  it('null on a primary relation is rejected as required', async () => {
    const db = createScriptedExecutor();
    OrderLine.setExecutor(db.executor);

    await expect(
      OrderLine.findAll({ organization: null as any }),
    ).rejects.toThrow(/RELATION_VALUE_REQUIRED: related filter "organization"/);
    expect(db.calls).toHaveLength(0);
  });

  it('treats operator predicates on PK names as target predicates (R5-M3)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await Order.findAll({
      organization: { id: { $in: [ORG_A, ORG_B] } } as any,
    });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toContain('`id` IN ($r0, $r1)');
    expect(db.calls[1].sql).toContain('`organizationId` = $w');
    db.assertComplete();
  });

  it('rejects a non-scalar direct identity component before SQL', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);

    await expect(
      Order.findAll({
        organization: { id: ORG_A, region_id: { foo: 1 } } as any,
      }),
    ).rejects.toThrow(
      /RELATION_VALUE_INCOMPLETE: related filter "organization".*"region_id" must be scalar values/,
    );
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('rejects a nested $eq on a non-scalar identity value', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);

    await expect(
      Order.findAll({
        organization: { id: ORG_A, region_id: { $eq: { foo: 1 } } } as any,
      }),
    ).rejects.toThrow(
      /RELATION_VALUE_INCOMPLETE: related filter "organization".*"region_id" must be scalar values/,
    );
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('deduplicates composite tuples by canonical UUID identity', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    Organization.setExecutor(db.executor);

    await getOrCreateRepository(Organization).persistence.fetchByJoinTuples(
      [
        { name: 'id', type: 'Uuid' },
        { name: 'region_id', type: 'Utf8' },
      ],
      [
        [ORG_A, 'eu'],
        [ORG_A.toUpperCase(), 'eu'],
      ],
    );

    expect(db.calls).toHaveLength(1);
    expect(Object.keys(db.calls[0].params)).toEqual(['p0_0', 'p0_1']);
    expect(db.calls[0].sql).not.toContain(' OR ');
    db.assertComplete();
  });

  it('rejects an incomplete direct identity before evaluating the target', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);

    await expect(
      Order.findAll({ organization: { id: ORG_A } as any }),
    ).rejects.toThrow(
      /RELATION_VALUE_INCOMPLETE: related filter "organization"/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('rejects an undefined direct identity component before the probe (S-B5)', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);

    await expect(
      Order.findAll({
        organization: { id: ORG_A, region_id: undefined } as any,
      }),
    ).rejects.toThrow(
      /RELATION_VALUE_INCOMPLETE: related filter "organization"/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('rejects a mixed null/non-null composite identity', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);

    await expect(
      Order.findAll({
        organization: { id: ORG_A, region_id: null } as any,
      }),
    ).rejects.toThrow(/RELATION_VALUE_INCOMPLETE/);
    expect(db.calls).toHaveLength(0);
  });

  it('evaluated identity lookup and source query share the explicit transaction', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/)
      .inTransaction()
      .returnsRows({ id: ORG_A, region_id: 'eu' });
    db.expect(/SELECT .* FROM `shadow_orders`/)
      .inTransaction()
      .returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await db.transaction().execute(async (trx) => {
      await Order.findAll({ organization: { name: 'Acme' } }, { trx });
    });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].scope).toBe(db.calls[1].scope);
    expect(db.calls[0].scope).not.toBe('base');
    db.assertComplete();
  });

  it('an empty inner predicate stays ineffective for bulk operations (B8)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await expect(Order.deleteBy({ organization: {} })).rejects.toThrow(
      /has no effective WHERE condition/,
    );
    // The identity probe may run, but no DELETE statement is emitted.
    expect(db.calls.some((call) => call.sql.startsWith('DELETE'))).toBe(false);
    db.assertComplete();
  });

  it('inverse filters evaluate child predicates instead of matching parent PK names (B7)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_inverse_orders`/).returnsRows({
      organizationId: ORG_A,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_inverse_organizations`/).returns([[]]);
    InverseOrganization.setExecutor(db.executor);
    InverseOrder.setExecutor(db.executor);

    await InverseOrganization.findAll({
      orders: { id: 'aaaaaaaa-1111-4111-8111-111111111111' },
    });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toContain('FROM `shadow_inverse_orders`');
    expect(db.calls[0].sql).toContain('`id` = $r0');
    expect(db.calls[1].sql).toContain('FROM `shadow_inverse_organizations`');
    db.assertComplete();
  });

  it('nested evaluated predicates inherit the explicit transaction (S-B3)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_inverse_organizations`/)
      .inTransaction()
      .returnsRows({ id: ORG_A, region_id: 'eu' });
    db.expect(/SELECT DISTINCT .* FROM `shadow_inverse_orders`/)
      .inTransaction()
      .returnsRows({ organizationId: ORG_A, organizationRegionId: 'eu' });
    db.expect(/SELECT .* FROM `shadow_inverse_organizations`/)
      .inTransaction()
      .returns([[]]);
    InverseOrganization.setExecutor(db.executor);
    InverseOrder.setExecutor(db.executor);

    await db.transaction().execute(async (trx) => {
      await InverseOrganization.findAll(
        { orders: { organization: { name: 'Acme' } } },
        { trx },
      );
    });

    expect(db.calls).toHaveLength(3);
    expect(new Set(db.calls.map((call) => call.scope)).size).toBe(1);
    expect(db.calls[0].scope).not.toBe('base');
    db.assertComplete();
  });

  it('nested evaluated predicates work in an ambient transaction (S-B3)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_inverse_organizations`/)
      .inTransaction()
      .returnsRows({ id: ORG_A, region_id: 'eu' });
    db.expect(/SELECT DISTINCT .* FROM `shadow_inverse_orders`/)
      .inTransaction()
      .returnsRows({ organizationId: ORG_A, organizationRegionId: 'eu' });
    db.expect(/SELECT .* FROM `shadow_inverse_organizations`/)
      .inTransaction()
      .returns([[]]);
    InverseOrganization.setExecutor(db.executor);
    InverseOrder.setExecutor(db.executor);

    await new YdbTransactionManager(db.executor, {
      ambient: true,
    }).runInTransaction(
      async () => {
        await InverseOrganization.findAll({
          orders: { organization: { name: 'Acme' } },
        });
      },
      { ambient: true },
    );

    expect(db.calls).toHaveLength(3);
    expect(new Set(db.calls.map((call) => call.scope)).size).toBe(1);
    db.assertComplete();
  });

  it('rejects a rendered predicate larger than the SQL budget (S-M1)', async () => {
    const db = createScriptedExecutor();
    const rows = Array.from({ length: 200 }, (_, index) => ({
      id: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
      region_id: 'eu',
    }));
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returnsRows(
      ...rows,
    );
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await expect(
      Order.findAll({ organization: { name: 'wide' } }),
    ).rejects.toThrow(
      /predicate characters, more than the bounded SQL budget \(6000\)/,
    );
    expect(
      db.calls.some((call) => call.sql.includes('FROM `shadow_orders`')),
    ).toBe(false);
    db.assertComplete();
  });

  it('keeps legacy explicit single-PK undefined predicates (R4-B1)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `memberships`/).returns([[]]);
    db.expect(/SELECT .* FROM `memberships`/).returns([[]]);
    MembershipEntity.setExecutor(db.executor);
    UserEntity.setExecutor(db.executor);

    await MembershipEntity.findAll({ user: { uuid: undefined } as any });
    await MembershipEntity.findAll({
      user: { uuid: { $eq: undefined } } as any,
    });

    for (const call of db.calls) {
      expect(call.sql).toContain('`user_uuid` IN (SELECT `uuid` FROM `users`)');
    }
    db.assertComplete();
  });

  it('keeps legacy operator predicates on explicit single-PK relations (R3-B2)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `memberships`/).returns([[]]);
    MembershipEntity.setExecutor(db.executor);
    UserEntity.setExecutor(db.executor);

    await MembershipEntity.findAll({
      user: { uuid: { $gt: '00000000-0000-4000-8000-000000000000' } } as any,
    });

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain(
      '`user_uuid` IN (SELECT `uuid` FROM `users` WHERE `uuid` > $w0',
    );
    db.assertComplete();
  });

  it('enforces the parameter budget on the completed source statement (R3-B5)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const ids = Array.from(
      { length: 499 },
      (_, index) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    await expect(
      Order.findAll({
        organization: { name: 'Acme' },
        id: { $in: ids },
      }),
    ).rejects.toThrow(/501 parameters.*500/);
    expect(
      db.calls.some((call) => call.sql.includes('FROM `shadow_orders`')),
    ).toBe(false);
    db.assertComplete();
  });

  it('validates the probe statement parameter budget independently (R6-M2)', async () => {
    const db = createScriptedExecutor();
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const names = Array.from({ length: 500 }, (_, index) => `name-${index}`);
    await expect(
      Order.findAll({
        organization: {
          name: { $in: names },
          id: { $ne: ORG_A },
          region_id: { $ne: 'zz' },
        } as any,
      }),
    ).rejects.toThrow(
      /target probe predicate uses 502 parameters.*bounded probe budget \(500\)/,
    );
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('probe capacity is independent of its own predicate parameters (R5-M2)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const names = Array.from({ length: 499 }, (_, index) => `name-${index}`);
    await Order.findAll({ organization: { name: { $in: names } } });

    expect(db.calls).toHaveLength(2);
    expect(Object.keys(db.calls[0].params)).toHaveLength(499);
    expect(db.calls[1].sql).toContain('1 = 0');
    expect(Object.keys(db.calls[1].params)).toHaveLength(0);
    db.assertComplete();
  });

  it('probe budget is independent of predicate order and zero matches stay valid (R4-M1)', async () => {
    const db = createScriptedExecutor();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returns([[]]);
      db.expect(/SELECT .* FROM `shadow_orders`/).returns([[]]);
    }
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const ids = Array.from(
      { length: 499 },
      (_, index) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    await Order.findAll({
      organization: { name: 'none' },
      id: { $in: ids },
    });
    await Order.findAll({
      id: { $in: ids },
      organization: { name: 'none' },
    });

    const sourceCalls = [db.calls[1], db.calls[3]];
    for (const call of sourceCalls) {
      expect(Object.keys(call.params)).toHaveLength(499);
      expect(call.sql).toContain('1 = 0');
    }
    db.assertComplete();
  });

  it('applies the parameter cap to the completed SET statement (R4-M1)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_A,
      region_id: 'eu',
    });
    WideFilterEntity.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const patch: Record<string, unknown> = {};
    for (let index = 0; index < 499; index += 1) {
      patch[`c${index}`] = 'v';
    }

    await expect(
      WideFilterEntity.updateBy({ organization: { name: 'Acme' } }, patch),
    ).rejects.toThrow(/501 parameters.*500/);
    expect(db.calls.some((call) => call.sql.startsWith('UPDATE'))).toBe(false);
    db.assertComplete();
  });

  it('query builder threads its options into composite filter evaluation', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT DISTINCT .* FROM `shadow_organizations`/)
      .inTransaction()
      .returnsRows({ id: ORG_A, region_id: 'eu' });
    db.expect(/SELECT .* FROM `shadow_orders`/)
      .inTransaction()
      .returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    await db.transaction().execute(async (trx) => {
      await Order.query()
        .where({ organization: { name: 'Acme' } })
        .options({ trx })
        .getMany();
    });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].scope).toBe(db.calls[1].scope);
    db.assertComplete();
  });
});
