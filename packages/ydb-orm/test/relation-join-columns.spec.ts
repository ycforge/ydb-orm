import 'reflect-metadata';
import { describe, it, expect } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  OneToMany,
  OneToOne,
  YdbIndex,
  canonicalStoredValue,
  relationJoinColumnName,
  resolveRelationJoin,
  getEntityJoinModel,
  getPhysicalPrimaryKeys,
  getYdbEntityMetadata,
  getYdbRelationsMetadata,
  YdbRelationError,
  resolvePhysicalPrimaryKey,
} from '../src/index.js';
import { tupleKey } from '../src/relations/relation-identity.js';
import { getStrictEntityJoinModel } from '../src/relations/relation-join-columns.js';
import { validateEntityMetadataIssues } from '../src/index.js';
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

@YdbEntity('rjc_dup_generated')
class DupGeneratedOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => Account)
  acctRecord?: Account;

  @ManyToOne(() => Account)
  acct_record?: Account;
}

@YdbEntity('rjc_dup_target')
class DupTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbPrimaryColumn('Utf8')
  regionId!: string;
}

@YdbEntity('rjc_dup_within')
class DupWithinOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => DupTarget)
  target?: DupTarget;
}

@YdbEntity('rjc_bad_inverse_org')
class BadInverseOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @OneToMany(() => BadInverseChild, {
    inverse: (child) => child.parent.foo,
  })
  children?: BadInverseChild[];
}

@YdbEntity('rjc_bad_inverse_child')
class BadInverseChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => BadInverseOrg)
  parent?: BadInverseOrg;
}

@YdbEntity('rjc_bad_carrier_org')
class BadCarrierOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @OneToMany(() => BadCarrierChild, { inverse: (child) => child.parent })
  children?: BadCarrierChild[];
}

@YdbEntity('rjc_bad_carrier_child')
class BadCarrierChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => BadCarrierOrg, 'missing_carrier')
  parent?: BadCarrierOrg;
}

@YdbEntity('rjc_physical_parent')
class PhysicalParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => Account, { primary: true })
  account?: Account;

  @OneToMany(() => PhysicalChild, { inverse: (child) => child.parent })
  children?: PhysicalChild[];
}

@YdbEntity('rjc_physical_child')
class PhysicalChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => PhysicalParent)
  parent?: PhysicalParent;
}

@YdbEntity('rjc_adopted_pk')
class AdoptedPkOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  accountId!: string;

  @ManyToOne(() => Account, { primary: true })
  account?: Account;
}

@YdbEntity('rjc_adopted_non_pk')
class AdoptedNonPkOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  accountId!: string;

  @ManyToOne(() => Account, { primary: true })
  account?: Account;
}

@YdbEntity('rjc_index_parent')
@YdbIndex({ columns: ['parentId'] })
class IndexInverseParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @OneToMany(() => IndexInverseChild, { inverse: (child) => child.parent })
  children?: IndexInverseChild[];
}

@YdbEntity('rjc_index_child')
class IndexInverseChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => IndexInverseParent)
  parent?: IndexInverseParent;
}

@YdbEntity('rjc_adopted_pk_physical')
class AdoptedPkPhysical extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  aId!: string;

  @YdbColumn('Utf8')
  aRegionId!: string;

  @ManyToOne(() => Organization, { primary: true })
  a?: Organization;
}

@YdbEntity('rjc_adopted_pk_child')
class AdoptedPkChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => AdoptedPkPhysical)
  parent?: AdoptedPkPhysical;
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
    const adoptedPk = getYdbRelationsMetadata(AdoptedPkOwner).find(
      (item) => item.propertyKey === 'account',
    )!;
    expect(
      resolveRelationJoin(AdoptedPkOwner, adoptedPk).columns[0].primary,
    ).toBe(true);

    const adoptedNonPk = getYdbRelationsMetadata(AdoptedNonPkOwner).find(
      (item) => item.propertyKey === 'account',
    )!;
    expect(
      resolveRelationJoin(AdoptedNonPkOwner, adoptedNonPk).columns[0].primary,
    ).toBe(false);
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
    // ...and the partial model is never cached as a successful one.
    expect(() => getStrictEntityJoinModel(DupGeneratedOwner)).toThrow(
      /RELATION_SHADOW_COLUMN_COLLISION/,
    );
  });

  it('rejects two generated relations sharing one physical column name', () => {
    const relation = getYdbRelationsMetadata(DupGeneratedOwner).find(
      (item) => item.propertyKey === 'acct_record',
    )!;
    expect(() => resolveRelationJoin(DupGeneratedOwner, relation)).toThrow(
      /RELATION_SHADOW_COLUMN_COLLISION: many-to-one "acct_record" on DupGeneratedOwner: generated column "acctRecordId" is already generated by relation "acctRecord"/,
    );
  });

  it('rejects two target PK properties mapping to one generated name', () => {
    const relation = getYdbRelationsMetadata(DupWithinOwner).find(
      (item) => item.propertyKey === 'target',
    )!;
    expect(() => resolveRelationJoin(DupWithinOwner, relation)).toThrow(
      /generated column "targetRegionId" appears more than once/,
    );
  });

  it('reports a malformed inverse selector as RELATION_INVERSE_MISMATCH', () => {
    const issues = validateEntityMetadataIssues(BadInverseOrg, {
      encryptionProviderConfigured: true,
      blindIndexProviderConfigured: true,
    });
    expect(issues.map((issue) => issue.code)).toContain(
      'RELATION_INVERSE_MISMATCH',
    );
    expect(issues.map((issue) => issue.message).join('\n')).toContain(
      'unsupported selector form',
    );
  });

  it('rejects an inverse child whose explicit carrier column is missing', () => {
    const issues = validateEntityMetadataIssues(BadCarrierOrg, {
      encryptionProviderConfigured: true,
      blindIndexProviderConfigured: true,
    });
    expect(issues.map((issue) => issue.code)).toContain(
      'RELATION_INVERSE_MISMATCH',
    );
    expect(issues.map((issue) => issue.message).join('\n')).toMatch(
      /not declared on BadCarrierChild/,
    );
  });

  it('index validation rejects child-only columns of an inverse relation', () => {
    const issues = validateEntityMetadataIssues(IndexInverseParent, {
      encryptionProviderConfigured: true,
      blindIndexProviderConfigured: true,
    });
    expect(
      issues.some(
        (issue) =>
          issue.code === 'INDEX_UNKNOWN_COLUMN' &&
          issue.message.includes('parentId'),
      ),
    ).toBe(true);
  });

  it('adopted non-PK columns are not promoted into the physical PK (S-B1)', () => {
    expect(
      resolvePhysicalPrimaryKey(AdoptedPkPhysical).map(
        (component) => component.property,
      ),
    ).toEqual(['id']);

    const relation = getYdbRelationsMetadata(AdoptedPkChild).find(
      (item) => item.propertyKey === 'parent',
    )!;
    expect(
      resolveRelationJoin(AdoptedPkChild, relation).columns.map(
        (column) => column.databaseName,
      ),
    ).toEqual(['parentId']);
  });

  it('resolves target and inverse keys against the complete physical PK', () => {
    const parentKey = getPhysicalPrimaryKeys(
      getYdbEntityMetadata(PhysicalParent)!,
    );
    expect(parentKey).toEqual(['id', 'accountId']);

    const childRelation = getYdbRelationsMetadata(PhysicalChild).find(
      (item) => item.propertyKey === 'parent',
    )!;
    const childJoin = resolveRelationJoin(PhysicalChild, childRelation);
    expect(childJoin.columns.map((column) => column.databaseName)).toEqual([
      'parentId',
      'parentAccountId',
    ]);
    expect(
      childJoin.columns.map((column) => column.referencedProperty),
    ).toEqual(['id', 'accountId']);

    const inverse = getYdbRelationsMetadata(PhysicalParent).find(
      (item) => item.propertyKey === 'children',
    )!;
    expect(
      resolveRelationJoin(PhysicalParent, inverse).columns.map(
        (column) => column.databaseName,
      ),
    ).toEqual(['parentId', 'parentAccountId']);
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
  });
});
