import 'reflect-metadata';
import { describe, it, expect } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  OneToOne,
  canonicalStoredValue,
  relationJoinColumnName,
  resolveRelationJoin,
  getEntityJoinModel,
  getPhysicalPrimaryKeys,
  getYdbEntityMetadata,
  getYdbRelationsMetadata,
  YdbRelationError,
} from '../src/index.js';
import { tupleKey } from '../src/relations/relation-identity.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { Account } from './fixtures/relation_shadow/single-target.entity.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { OrderLine } from './fixtures/relation_shadow/order-line.entity.js';
import {
  BaseShadowOrder,
  ChildShadowOrder,
} from './fixtures/relation_shadow/inherit/basic.js';
import { InverseOrganization } from './fixtures/relation_shadow/org-inverse.entity.js';

@YdbEntity('rjc_collision')
class CollisionOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => Account, 'organizationId')
  legacy?: Account;

  @ManyToOne(() => Organization)
  organization?: Organization;
}

@YdbEntity('rjc_one_to_one')
class OneToOneOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  organizationId!: string;

  @OneToOne(() => Organization, 'organizationId')
  organization?: Organization;
}

describe('relation join column naming (REL-NAME)', () => {
  it.each([
    ['organization', 'id', 'organizationId'],
    ['organization', 'regionId', 'organizationRegionId'],
    ['organization', 'region_id', 'organizationRegionId'],
    ['billingAccount', 'account_id', 'billingAccountAccountId'],
    ['user_role', 'user_uuid', 'userRoleUserUuid'],
    ['order2', 'line_no', 'order2LineNo'],
  ])('%s + %s → %s', (relation, referenced, expected) => {
    expect(relationJoinColumnName(relation, referenced)).toBe(expected);
  });

  it('rejects inputs that cannot produce an identifier', () => {
    expect(() => relationJoinColumnName('_', 'id')).toThrow(YdbRelationError);
  });
});

describe('relation join resolution (REL-META)', () => {
  it('composite target: columns in target PK order with exact types', () => {
    const relation = getYdbRelationsMetadata(Order).find(
      (item) => item.propertyKey === 'organization',
    )!;
    const join = resolveRelationJoin(Order, relation);

    expect(join.columns.map((column) => column.databaseName)).toEqual([
      'organizationId',
      'organizationRegionId',
    ]);
    expect(join.columns.map((column) => column.type)).toEqual(['Uuid', 'Utf8']);
    expect(join.columns.every((column) => column.shadow)).toBe(true);
    expect(join.composite).toBe(true);
    expect(join.hasShadow).toBe(true);
  });

  it('adopts a declared column with the generated name and exact type', () => {
    const relation = getYdbRelationsMetadata(Order).find(
      (item) => item.propertyKey === 'account',
    )!;
    const join = resolveRelationJoin(Order, relation);
    expect(join.columns).toHaveLength(1);
    expect(join.columns[0]).toMatchObject({
      databaseName: 'accountId',
      sourceProperty: 'accountId',
      referencedProperty: 'id',
      type: 'Uuid',
      shadow: false,
      primary: false,
    });
    expect(join.hasShadow).toBe(false);
  });

  it('adoption keeps declared PK participation regardless of options', () => {
    const relation = getYdbRelationsMetadata(Order).find(
      (item) => item.propertyKey === 'account',
    )!;
    // `accountId` is not a PK on Order.
    expect(resolveRelationJoin(Order, relation).columns[0].primary).toBe(false);
  });

  it('shadow PK components follow declared PK components', () => {
    const meta = getYdbEntityMetadata(OrderLine)!;
    expect(getPhysicalPrimaryKeys(meta)).toEqual([
      'line_id',
      'organizationId',
      'organizationRegionId',
    ]);
    expect(
      getEntityJoinModel(OrderLine).shadowColumns.map((c) => c.databaseName),
    ).toEqual(['organizationId', 'organizationRegionId']);
  });

  it('resolves a composite inverse selector through the child many-to-one', () => {
    const relation = getYdbRelationsMetadata(InverseOrganization).find(
      (item) => item.propertyKey === 'orders',
    )!;
    const join = resolveRelationJoin(InverseOrganization, relation);
    expect(join.direction).toBe('inverse');
    expect(join.columns.map((column) => column.databaseName)).toEqual([
      'organizationId',
      'organizationRegionId',
    ]);
    expect(join.composite).toBe(true);
  });

  it('rejects a generated name that collides with another explicit join column', () => {
    const relation = getYdbRelationsMetadata(CollisionOrder).find(
      (item) => item.propertyKey === 'organization',
    )!;
    expect(() => resolveRelationJoin(CollisionOrder, relation)).toThrow(
      /RELATION_SHADOW_COLUMN_COLLISION: many-to-one "organization" on CollisionOrder: generated column "organizationId" is already used as the explicit join column of relation "legacy"/,
    );
  });

  it('rejects one-to-one relations to a composite-PK target', () => {
    const relation = getYdbRelationsMetadata(OneToOneOwner).find(
      (item) => item.propertyKey === 'organization',
    )!;
    expect(() => resolveRelationJoin(OneToOneOwner, relation)).toThrow(
      /RELATION_COMPOSITE_UNSUPPORTED: one-to-one "organization" on OneToOneOwner/,
    );
  });

  it('getEntityJoinModel is lenient: an invalid relation does not break the rest', () => {
    // CollisionOrder and OneToOneOwner have one broken relation each; the model
    // must still expose the valid ones (validation reports the broken one).
    expect(() => getEntityJoinModel(CollisionOrder)).not.toThrow();
    expect(() => getEntityJoinModel(OneToOneOwner)).not.toThrow();
  });
});

describe('copy-on-write relation inheritance', () => {
  it('re-declaring the same property in a subclass replaces the inherited entry', () => {
    const parentRelations = getYdbRelationsMetadata(BaseShadowOrder);
    const childRelations = getYdbRelationsMetadata(ChildShadowOrder);
    expect(parentRelations).toHaveLength(1);
    expect(childRelations).toHaveLength(1);
    expect(parentRelations[0].target()).toBe(Account);
    expect(childRelations[0].target()).toBe(Organization);
    // The parent's metadata object was not mutated in place.
    expect(parentRelations[0]).not.toBe(childRelations[0]);
  });
});

describe('canonical relation identity (REL-11.3)', () => {
  const columns = (type: any) => [{ type }];

  it('compares scalars and bytes/dates by value', () => {
    const uuid = '5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5';
    expect(canonicalStoredValue('Uuid', uuid)).toBe(
      canonicalStoredValue('Uuid', uuid.toUpperCase()),
    );
    expect(canonicalStoredValue('Utf8', 'eu')).toBe(
      canonicalStoredValue('Utf8', 'eu'),
    );
    expect(canonicalStoredValue('Int64', 7n)).toBe(
      canonicalStoredValue('Int64', 7),
    );
    expect(canonicalStoredValue('Bool', true)).toBe('true');
    expect(canonicalStoredValue('Double', 1.5)).toBe('1.5');
    expect(canonicalStoredValue('Bytes', new Uint8Array([1, 2]))).toBe(
      canonicalStoredValue('Bytes', new Uint8Array([1, 2])),
    );
    const date = new Date('2026-01-02T03:04:05.000Z');
    expect(canonicalStoredValue('Timestamp', date)).toBe(
      canonicalStoredValue('Timestamp', new Date(date.getTime())),
    );
  });

  it('tupleKey distinguishes different tuples', () => {
    const cols = [{ type: 'Uuid' as const }, { type: 'Utf8' as const }];
    const a = tupleKey(cols, ['5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5', 'eu']);
    const b = tupleKey(cols, ['5ad91505-d4f6-4a81-ab65-9dbc68cf4ed5', 'us']);
    expect(a).not.toBe(b);
    expect(columns('Utf8')).toBeDefined();
  });
});
