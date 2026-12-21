import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  buildExpectedTableSchema,
  getShadowJoinColumns,
  getYdbEntityMetadata,
  getYdbRelationsMetadata,
  resolveRelationJoin,
  mapToYdb,
} from '../src/index.js';
import {
  DeclaredOnlyOrder,
  ShadowOnlyOrder,
  AdoptedOrder,
  MatchingOrder,
  ConflictingOrder,
} from './fixtures/relation_compat/compat-orders.entity.js';
import { CompatOrg } from './fixtures/relation_compat/compat-org.entity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

const ORG = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const ORDER = '11111111-1111-4111-8111-111111111111';

describe('explicit-FK compatibility matrix', () => {
  afterEach(() => {
    for (const entity of [
      DeclaredOnlyOrder,
      ShadowOnlyOrder,
      AdoptedOrder,
      MatchingOrder,
      ConflictingOrder,
      CompatOrg,
    ]) {
      entity.setExecutor(undefined);
    }
  });

  it('declared scalar only: no shadow columns, projection and INSERT unchanged', async () => {
    expect(getShadowJoinColumns(DeclaredOnlyOrder)).toEqual([]);
    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(DeclaredOnlyOrder)!,
    );
    expect(Object.keys(expected.columns)).toEqual(['id', 'orgId']);
    expect(expected.primaryKey).toEqual(['id']);
    expect(expected.shadowColumns).toBeUndefined();

    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `compat_orders_declared`/).returns([[]]);
    DeclaredOnlyOrder.setExecutor(db.executor);
    const entity = new DeclaredOnlyOrder();
    entity.id = ORDER;
    entity.orgId = ORG;
    await DeclaredOnlyOrder.insertMany([entity]);

    expect(db.calls[0].sql).toBe(
      'UPSERT INTO `compat_orders_declared` (`id`, `orgId`) VALUES ($id_0, $orgId_0)',
    );
    db.assertComplete();
  });

  it('implicit shadow only: generated columns, no enumerable properties', async () => {
    expect(
      getShadowJoinColumns(ShadowOnlyOrder).map(
        (column) => column.databaseName,
      ),
    ).toEqual(['organizationId']);
    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(ShadowOnlyOrder)!,
    );
    expect(Object.keys(expected.columns)).toEqual(['id', 'organizationId']);
    expect(expected.shadowColumns).toEqual(['organizationId']);

    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `compat_orders_shadow`/).returnsRows({
      id: ORDER,
      organizationId: ORG,
    });
    ShadowOnlyOrder.setExecutor(db.executor);
    const [entity] = await ShadowOnlyOrder.findAll({});
    expect(Object.keys(entity)).not.toContain('organizationId');
    expect(db.calls[0].sql).toContain('`organizationId`');
    db.assertComplete();
  });

  it('adopted declared column: no duplicate shadow column, equality filter works', async () => {
    expect(getShadowJoinColumns(AdoptedOrder)).toEqual([]);
    const relation = getYdbRelationsMetadata(AdoptedOrder).find(
      (item) => item.propertyKey === 'organization',
    )!;
    const join = resolveRelationJoin(AdoptedOrder, relation);
    expect(join.columns[0]).toMatchObject({
      databaseName: 'organizationId',
      sourceProperty: 'organizationId',
      shadow: false,
    });
    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(AdoptedOrder)!,
    );
    expect(
      Object.keys(expected.columns).filter((name) => name === 'organizationId'),
    ).toEqual(['organizationId']);

    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `compat_orders_adopted`/).returns([[]]);
    AdoptedOrder.setExecutor(db.executor);
    await AdoptedOrder.findAll({ organizationId: ORG });
    expect(db.calls[0].sql).toContain('`organizationId` = $w0');
    db.assertComplete();
  });

  it('declared scalar plus matching navigation writes one value without an error', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `compat_orders_matching`/).returns([[]]);
    MatchingOrder.setExecutor(db.executor);
    const entity = new MatchingOrder();
    entity.id = ORDER;
    entity.orgId = ORG;
    entity.org = Object.assign(new CompatOrg(), { id: ORG });

    await MatchingOrder.insertMany([entity]);

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain('`orgId`');
    db.assertComplete();
  });

  it('declared scalar wins over a conflicting explicit navigation value', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `compat_orders_conflicting`/).returns([[]]);
    ConflictingOrder.setExecutor(db.executor);
    const entity = new ConflictingOrder();
    entity.id = ORDER;
    entity.orgId = ORG;
    entity.org = Object.assign(new CompatOrg(), { id: OTHER });

    await ConflictingOrder.insertMany([entity]);

    expect(db.calls).toHaveLength(1);
    const bound = db.calls[0].params.orgId_0 as any;
    const expected = mapToYdb('Uuid', ORG) as any;
    expect(bound.low128).toBe(expected.low128);
    expect(bound.high128).toBe(expected.high128);
    db.assertComplete();
  });
});
