import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncryption,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  YdbTenantKey,
  getEntityEncryptionOptions,
  getTenantDescriptor,
} from '../src/index.js';
import type { Uuid, Utf8 } from '../src/index.js';
import {
  getExtendedTenantPkEntries,
  getTenantBindingEntries,
} from '../src/encryption/metadata/tenant-decorators.js';
import { getLocalTenantDescriptor } from '../src/encryption/metadata/tenant-metadata.js';

@YdbTenantEntity()
@YdbEntity('inh_orgs')
class InhOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbExtendedTenant('inh-region')
class InhRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('inh_parent_encrypted')
class InhParentEncrypted extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

/** Subclass without its own @YdbEncryption: inherits the parent's options. */
@YdbEntity('inh_child_inherited')
class InhChildInherited extends InhParentEncrypted {
  @YdbColumn('Utf8')
  declare label: Utf8;
}

/** Subclass with its own decorator: replaces the inherited options. */
@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('inh_child_override')
class InhChildOverride extends InhParentEncrypted {
  @YdbColumn('Utf8')
  declare label: Utf8;
}

@YdbEntity('inh_parent_orders')
class InhParentOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => InhOrg)
  declare organization: InhOrg;
}

/** Adds one scalar binding entry; the parent's list must stay untouched. */
class InhChildOrder extends InhParentOrder {
  @YdbColumn('Uuid')
  @YdbTenantKey(() => InhRegion, (tenant) => tenant.id)
  declare regionId: Uuid;
}

/** Extends an extended descriptor with one more PK component. */
class InhRegionChild extends InhRegion {
  @YdbExtendedTenantPK('Int32')
  declare shard: number;
}

/** Subclass of a tenant entity without its own @YdbTenantEntity marker. */
@YdbEntity('inh_tenant_child')
class InhTenantChild extends InhOrg {}

describe('@YdbEncryption inheritance (copy-on-write)', () => {
  it('inherits the parent options object by reference', () => {
    const parent = getEntityEncryptionOptions(InhParentEncrypted);
    const child = getEntityEncryptionOptions(InhChildInherited);
    expect(parent).toEqual({ mode: 'full' });
    expect(child).toBe(parent);
  });

  it('a subclass decorator replaces the options without mutating the parent', () => {
    const parent = getEntityEncryptionOptions(InhParentEncrypted);
    const child = getEntityEncryptionOptions(InhChildOverride);
    expect(child).toEqual({ mode: 'per-entity' });
    expect(child).not.toBe(parent);
    expect(parent).toEqual({ mode: 'full' });
  });

  it('freezes the stored options object deeply', () => {
    @YdbEncryption({
      mode: 'full',
      providers: { data: { read: ['acme.data:v1'] } },
    })
    @YdbEntity('inh_frozen_encrypted')
    class FrozenOptions extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare id: Uuid;
    }
    const options = getEntityEncryptionOptions(FrozenOptions)!;
    expect(Object.isFrozen(options)).toBe(true);
    expect(Object.isFrozen(options.providers)).toBe(true);
    expect(() => {
      (options as { mode?: string }).mode = 'legacy';
    }).toThrow(TypeError);
  });
});

describe('tenant metadata inheritance (copy-on-write)', () => {
  it('inherits binding entries and never mutates the parent list', () => {
    const parent = getTenantBindingEntries(InhParentOrder);
    const child = getTenantBindingEntries(InhChildOrder);
    expect(parent.map((entry) => entry.propertyKey)).toEqual(['organization']);
    expect(child.map((entry) => entry.propertyKey).sort()).toEqual([
      'organization',
      'regionId',
    ]);
    expect(parent).toHaveLength(1);
  });

  it('keeps the parent descriptor PK list stable when a subclass adds a component', () => {
    const parentDescriptor = getTenantDescriptor(InhRegion);
    expect(parentDescriptor.primaryKey.map((entry) => entry.property)).toEqual([
      'id',
      'zone',
    ]);
    expect(
      getExtendedTenantPkEntries(InhRegionChild).map((entry) => entry.property),
    ).toEqual(['id', 'zone', 'shard']);
    expect(parentDescriptor.primaryKey).toHaveLength(2);
  });

  it('does not inherit the @YdbTenantEntity marker itself', () => {
    expect(getLocalTenantDescriptor(InhOrg)).toBeDefined();
    expect(getLocalTenantDescriptor(InhTenantChild)).toBeUndefined();
  });
});
