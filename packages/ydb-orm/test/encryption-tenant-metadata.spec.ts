import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbRelationError,
  YdbTenant,
  YdbTenantEntity,
  YdbTenantKey,
  getReferencedTenantDescriptors,
  getTenantDescriptor,
  ManyToOne,
  resolvePhysicalPrimaryKey,
  resolveTenantBinding,
  validateEntityMetadataIssues,
} from '../src/index.js';
import type { Uuid, Utf8, YdbEncryptionOptions } from '../src/index.js';
import { readTenantBindingComponents } from '../src/encryption/metadata/tenant-binding.js';
import { validateEncryptionNamespaces } from '../src/encryption/config/bootstrap.js';
import { setShadowValues } from '../src/persistence/relation-shadow-store.js';

// ─────────────────────────────────────────────────────────────────────────────
// Descriptors and entities
// ─────────────────────────────────────────────────────────────────────────────
@YdbTenantEntity()
@YdbEntity('tm_organizations')
class TmOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbTenantEntity({ name: 'billing-org', keysTable: 'billing_org_tenant_keys' })
@YdbEntity('tm_billing_orgs')
class TmBillingOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbTenantEntity()
@YdbEntity('tm_composite_orgs')
class TmCompositeOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare orgId: Uuid;

  @YdbPrimaryColumn('Utf8')
  declare region: Utf8;
}

@YdbExtendedTenant('tm-region')
class TmRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;

  @YdbExtendedTenantPK('Int32')
  declare shard: number;
}

@YdbExtendedTenant('tm-unused')
class TmUnusedTenant {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;
}

@YdbEntity('tm_orders')
class TmOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => TmOrganization)
  declare organization: TmOrganization;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('tm_composite_orders')
class TmCompositeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => TmCompositeOrganization)
  declare organization: TmCompositeOrganization;
}

@YdbEntity('tm_primary_orders')
class TmPrimaryOrder extends YdbBaseEntity {
  @YdbTenant(() => TmOrganization, { primary: true })
  declare organization: TmOrganization;

  @YdbColumn('Utf8')
  declare label: Utf8;
}

@YdbEntity('tm_adopted_orders')
class TmAdoptedOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  declare organizationId: Uuid;

  @YdbTenant(() => TmOrganization)
  declare organization: TmOrganization;
}

@YdbEntity('tm_two_nav')
class TmTwoNavigations extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => TmOrganization)
  declare organization: TmOrganization;

  @YdbTenant(() => TmOrganization)
  declare owner: TmOrganization;
}

@YdbEntity('tm_documents')
class TmDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  // Declared in reverse descriptor-PK order on purpose.
  @YdbColumn('Int32')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.shard)
  declare regionShard: number;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('tm_wrong_type_docs')
class TmWrongTypeDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.id)
  declare regionId: Utf8;
}

@YdbEntity('tm_incomplete_docs')
class TmIncompleteDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.id)
  declare regionId: Uuid;
}

@YdbEntity('tm_nav_and_scalar')
class TmNavigationAndScalar extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => TmOrganization)
  declare organization: TmOrganization;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.id)
  declare regionId: Uuid;
}

@YdbEntity('tm_two_scalar_groups')
class TmTwoScalarGroups extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => TmOrganization, (tenant) => tenant.id)
  declare organizationId: Uuid;
}

@YdbTenantEntity()
@YdbEntity('tm_self_tenants')
class TmSelfTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbTenantEntity()
@YdbEntity('tm_explicit_self')
class TmExplicitSelf extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  @YdbTenantKey(() => TmExplicitSelf, (tenant) => tenant.id)
  declare id: Uuid;
}

@YdbTenantEntity()
@YdbEntity('tm_foreign_self')
class TmForeignSelf extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  @YdbTenantKey(() => TmRegion, (tenant) => tenant.id)
  declare id: Uuid;
}

@YdbEntity('tm_no_binding')
class TmNoBinding extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare label: Utf8;
}

const legacyOptions = { mode: 'legacy' } as YdbEncryptionOptions;

// ─────────────────────────────────────────────────────────────────────────────
// Descriptors
// ─────────────────────────────────────────────────────────────────────────────
describe('tenant descriptors', () => {
  it('derives a local descriptor from the entity table and primary key', () => {
    const descriptor = getTenantDescriptor(TmOrganization);
    expect(descriptor).toMatchObject({
      name: 'tm_organizations',
      source: 'local',
      keysTable: 'tm_organizations_tenant_keys',
      localEntity: TmOrganization,
      localTableName: 'tm_organizations',
    });
    expect(descriptor.primaryKey).toEqual([{ property: 'id', type: 'Uuid' }]);
  });

  it('honours explicit name and keysTable overrides', () => {
    const descriptor = getTenantDescriptor(TmBillingOrganization);
    expect(descriptor.name).toBe('billing-org');
    expect(descriptor.keysTable).toBe('billing_org_tenant_keys');
  });

  it('preserves composite local primary key order', () => {
    const descriptor = getTenantDescriptor(TmCompositeOrganization);
    expect(descriptor.primaryKey).toEqual([
      { property: 'orgId', type: 'Uuid' },
      { property: 'region', type: 'Utf8' },
    ]);
  });

  it('keeps extended descriptor PK declaration order (three-field lock)', () => {
    const descriptor = getTenantDescriptor(TmRegion);
    expect(descriptor.source).toBe('extended');
    expect(descriptor.name).toBe('tm-region');
    expect(descriptor.keysTable).toBe('tm-region_tenant_keys');
    expect(descriptor.primaryKey).toEqual([
      { property: 'id', type: 'Uuid' },
      { property: 'zone', type: 'Utf8' },
      { property: 'shard', type: 'Int32' },
    ]);
  });

  it('rejects a class that is not a tenant descriptor', () => {
    class Plain {}
    expect(() => getTenantDescriptor(Plain)).toThrow(
      /ENCRYPTION_MODE_INVALID[\s\S]*not a tenant descriptor/,
    );
  });

  it('rejects @YdbExtendedTenant on an entity class', () => {
    expect(() => {
      @YdbExtendedTenant('broken')
      @YdbEntity('tm_broken_extended')
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      class BrokenExtended extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        declare id: Uuid;
      }
    }).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*must not extend/);
  });

  it('rejects @YdbTenantEntity on a class without @YdbEntity', () => {
    expect(() => {
      @YdbTenantEntity()
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      class BrokenTenant extends YdbBaseEntity {}
    }).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*must extend YdbBaseEntity/);
  });

  it('rejects a duplicate extended descriptor PK property', () => {
    expect(() => {
      @YdbExtendedTenant('tm-duplicate')
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      class DuplicatePk {
        @YdbExtendedTenantPK('Uuid')
        @YdbExtendedTenantPK('Utf8')
        declare id: string;
      }
    }).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*declared more than once/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Discovery
// ─────────────────────────────────────────────────────────────────────────────
describe('getReferencedTenantDescriptors', () => {
  it('returns local, referenced extended descriptors, and no unused imports', () => {
    const descriptors = getReferencedTenantDescriptors([
      TmOrganization,
      TmOrder,
      TmDocument,
    ]);
    expect(descriptors.map((descriptor) => descriptor.name)).toEqual([
      'tm-region',
      'tm_organizations',
    ]);
    expect(
      descriptors.some((descriptor) => descriptor.name === 'tm-unused'),
    ).toBe(false);
  });

  it('includes a descriptor class passed directly', () => {
    const descriptors = getReferencedTenantDescriptors([TmUnusedTenant]);
    expect(descriptors.map((descriptor) => descriptor.name)).toEqual([
      'tm-unused',
    ]);
  });

  it('sorts descriptors deterministically by name', () => {
    const first = getReferencedTenantDescriptors([TmOrder, TmDocument]);
    const second = getReferencedTenantDescriptors([TmDocument, TmOrder]);
    expect(first.map((descriptor) => descriptor.name)).toEqual(
      second.map((descriptor) => descriptor.name),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Bindings
// ─────────────────────────────────────────────────────────────────────────────
describe('tenant bindings', () => {
  it('navigation binding: generated FK name, target PK type and order', () => {
    const binding = resolveTenantBinding(TmOrder);
    expect(binding?.kind).toBe('navigation');
    expect(binding?.relationProperty).toBe('organization');
    expect(binding?.columns).toEqual([
      {
        column: 'organizationId',
        property: 'id',
        type: 'Uuid',
        shadow: true,
      },
    ]);
  });

  it('navigation binding: composite target keeps target PK order', () => {
    const binding = resolveTenantBinding(TmCompositeOrder);
    expect(binding?.columns).toEqual([
      {
        column: 'organizationOrgId',
        property: 'orgId',
        type: 'Uuid',
        shadow: true,
      },
      {
        column: 'organizationRegion',
        property: 'region',
        type: 'Utf8',
        shadow: true,
      },
    ]);
  });

  it('navigation binding: { primary: true } joins the shadow FK to the owning PK', () => {
    const binding = resolveTenantBinding(TmPrimaryOrder);
    expect(binding?.columns[0]).toMatchObject({
      column: 'organizationId',
      shadow: true,
    });
    expect(
      resolvePhysicalPrimaryKey(TmPrimaryOrder).map(
        (component) => component.property,
      ),
    ).toEqual(['organizationId']);
  });

  it('navigation binding adopts a declared column of the same type', () => {
    const binding = resolveTenantBinding(TmAdoptedOrder);
    expect(binding?.columns).toEqual([
      {
        column: 'organizationId',
        property: 'id',
        type: 'Uuid',
        shadow: false,
      },
    ]);
  });

  it('scalar binding: maps properties by descriptor PK order, not decorator order', () => {
    const binding = resolveTenantBinding(TmDocument);
    expect(binding?.kind).toBe('scalar');
    expect(binding?.scalarProperties).toEqual([
      'regionId',
      'regionZone',
      'regionShard',
    ]);
    expect(binding?.columns.map((column) => column.column)).toEqual([
      'regionId',
      'regionZone',
      'regionShard',
    ]);
  });

  it('scalar binding: rejects a column type that differs from the descriptor PK', () => {
    expect(() => resolveTenantBinding(TmWrongTypeDocument)).toThrow(
      /ENCRYPTION_MODE_INVALID[\s\S]*must match the referenced primary key type/,
    );
  });

  it('scalar binding: rejects incomplete coverage with ENCRYPTION_TENANT_REQUIRED', () => {
    expect(() => resolveTenantBinding(TmIncompleteDocument)).toThrow(
      /ENCRYPTION_TENANT_REQUIRED[\s\S]*incomplete scalar tenant binding/,
    );
  });

  it('rejects two navigation bindings as ambiguous', () => {
    expect(() => resolveTenantBinding(TmTwoNavigations)).toThrow(
      /ENCRYPTION_TENANT_AMBIGUOUS/,
    );
  });

  it('rejects navigation + scalar bindings as ambiguous', () => {
    expect(() => resolveTenantBinding(TmNavigationAndScalar)).toThrow(
      /ENCRYPTION_TENANT_AMBIGUOUS/,
    );
  });

  it('rejects two scalar descriptor groups as ambiguous', () => {
    expect(() => resolveTenantBinding(TmTwoScalarGroups)).toThrow(
      /ENCRYPTION_TENANT_AMBIGUOUS/,
    );
  });

  it('rejects a second relation declaration colliding with @YdbTenant (both orders)', () => {
    expect(() => {
      @YdbEntity('tm_conflict_after')
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      class ConflictAfter extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        declare id: Uuid;

        @ManyToOne(() => TmOrganization)
        @YdbTenant(() => TmOrganization)
        declare organization: TmOrganization;
      }
    }).toThrow(YdbRelationError);

    expect(() => {
      @YdbEntity('tm_conflict_before')
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      class ConflictBefore extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        declare id: Uuid;

        @YdbTenant(() => TmOrganization)
        @ManyToOne(() => TmOrganization)
        declare organization: TmOrganization;
      }
    }).toThrow(/RELATION_TENANT_BINDING_CONFLICT/);
  });

  it('binds a local tenant entity to itself implicitly', () => {
    const binding = resolveTenantBinding(TmSelfTenant);
    expect(binding?.kind).toBe('self');
    expect(binding?.descriptor.name).toBe('tm_self_tenants');
    expect(binding?.columns.map((column) => column.column)).toEqual(['id']);
  });

  it('accepts an explicit self binding on a local tenant entity', () => {
    const binding = resolveTenantBinding(TmExplicitSelf);
    expect(binding?.kind).toBe('self');
    expect(binding?.descriptor.name).toBe('tm_explicit_self');
  });

  it('rejects a local tenant entity binding to a foreign keyspace', () => {
    expect(() => resolveTenantBinding(TmForeignSelf)).toThrow(
      /ENCRYPTION_TENANT_AMBIGUOUS[\s\S]*foreign keyspace/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Binding value reads
// ─────────────────────────────────────────────────────────────────────────────
describe('readTenantBindingComponents', () => {
  it('reads a complete navigation tuple from a navigation object', () => {
    const orgId = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
    const values = readTenantBindingComponents(TmOrder, {
      organization: { id: orgId },
    });
    expect(values?.values).toEqual([orgId]);
    expect(values?.stored).toEqual([orgId]);
  });

  it('reads raw shadow FK values kept in instance-bound storage', () => {
    const source: Record<string, unknown> = {};
    const orgId = '5e9d0693-5aa5-4c21-a511-b4de4cf20960';
    setShadowValues(source, new Map([['organizationId', orgId]]));
    const values = readTenantBindingComponents(TmOrder, source);
    expect(values?.stored).toEqual([orgId]);
  });

  it('fails an incomplete navigation tuple before SQL', () => {
    expect(() =>
      readTenantBindingComponents(TmCompositeOrder, {
        organization: { orgId: '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55' },
      }),
    ).toThrow(/ENCRYPTION_TENANT_REQUIRED[\s\S]*incomplete tenant navigation/);
  });

  it('fails a null scalar tenant component', () => {
    expect(() =>
      readTenantBindingComponents(TmDocument, {
        regionId: '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55',
        regionZone: null,
        regionShard: 1,
      }),
    ).toThrow(/ENCRYPTION_TENANT_REQUIRED/);
  });

  it('reads scalar components in descriptor PK order', () => {
    const regionId = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
    const values = readTenantBindingComponents(TmDocument, {
      regionShard: 7,
      regionZone: 'eu',
      regionId,
    });
    expect(values?.values).toEqual([regionId, 'eu', 7]);
  });

  it('reads the self binding from the physical PK', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const values = readTenantBindingComponents(TmSelfTenant, { id });
    expect(values?.values).toEqual([id]);
  });

  it('returns undefined for an entity without a binding', () => {
    expect(readTenantBindingComponents(TmNoBinding, {})).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Namespace collisions and validation integration
// ─────────────────────────────────────────────────────────────────────────────
@YdbTenantEntity({ name: 'collision-a', keysTable: 'shared_tenant_keys' })
@YdbEntity('tm_collision_a')
class TmCollisionA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbTenantEntity({ name: 'collision-b', keysTable: 'shared_tenant_keys' })
@YdbEntity('tm_collision_b')
class TmCollisionB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

describe('validateEncryptionNamespaces', () => {
  it('rejects one keys table declared by two tenant descriptors', () => {
    expect(() =>
      validateEncryptionNamespaces([TmCollisionA, TmCollisionB], legacyOptions),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*shared_tenant_keys/);
  });

  it('rejects a keys table colliding with an entity table', () => {
    @YdbTenantEntity({ keysTable: 'tm_orders' })
    @YdbEntity('tm_keys_collision')
    class KeysCollision extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare id: Uuid;
    }
    expect(() =>
      validateEncryptionNamespaces([KeysCollision, TmOrder], legacyOptions),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*collides with the entity table/);
  });

  it('rejects job/audit tables colliding with entity tables or each other', () => {
    expect(() =>
      validateEncryptionNamespaces([TmOrganization], {
        mode: 'legacy',
        jobs: { tableName: 'tm_organizations' },
      } as YdbEncryptionOptions),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*encryption jobs table/);

    expect(() =>
      validateEncryptionNamespaces([TmOrganization], {
        mode: 'legacy',
        jobs: { tableName: 'same_table' },
        audit: { tableName: 'same_table' },
      } as YdbEncryptionOptions),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*must differ/);
  });

  it('validates job option bounds and heartbeat < lease', () => {
    expect(() =>
      validateEncryptionNamespaces([], {
        mode: 'legacy',
        jobs: { batchSize: 0 },
      } as YdbEncryptionOptions),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*batchSize/);

    expect(() =>
      validateEncryptionNamespaces([], {
        mode: 'legacy',
        jobs: { leaseMs: 1000, heartbeatMs: 1000 },
      } as YdbEncryptionOptions),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*heartbeatMs/);
  });
});

describe('tenant validation issues', () => {
  it('reports an ambiguous binding through validateEntityMetadataIssues', () => {
    const issues = validateEntityMetadataIssues(TmTwoNavigations, {
      encryptionProviderConfigured: true,
      blindIndexProviderConfigured: true,
    });
    expect(issues.map((issue) => issue.code)).toContain(
      'ENCRYPTION_TENANT_AMBIGUOUS',
    );
  });

  it('reports the incomplete scalar binding as ENCRYPTION_TENANT_REQUIRED', () => {
    const issues = validateEntityMetadataIssues(TmIncompleteDocument, {
      encryptionProviderConfigured: true,
      blindIndexProviderConfigured: true,
    });
    expect(issues.map((issue) => issue.code)).toContain(
      'ENCRYPTION_TENANT_REQUIRED',
    );
  });
});
