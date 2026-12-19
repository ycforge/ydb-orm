import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  YdbTenantKey,
  buildEncryptionProviderRegistry,
  resolveEffectiveEncryptionConfig,
  resolveTenantBinding,
} from '../src/index.js';
import type {
  YdbEncryptionOptions,
  YdbEntityEncryptionOptions,
  YdbEncryptionProvider,
  Uuid,
  Utf8,
} from '../src/index.js';
import {
  StubBlindIndexProvider,
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';

// ─────────────────────────────────────────────────────────────────────────────
// Shared provider instances: the runtime reuses them by reference.
// ─────────────────────────────────────────────────────────────────────────────
const masterOld = new StubMasterKeyProvider('acme.mek:old');
const masterWrite = new StubMasterKeyProvider('acme.mek:new');
const dataOld = new StubDataCryptoProvider('acme.data:v1');
const dataWrite = new StubDataCryptoProvider('acme.data:v2');
const blindWrite = new StubBlindIndexProvider('acme.bi:v1');

function fullConnection(
  overrides: Partial<YdbEncryptionOptions> = {},
): YdbEncryptionOptions {
  return {
    mode: 'full',
    master: {
      readProviders: [masterWrite, masterOld],
      writeProvider: masterWrite,
    },
    data: {
      readProviders: [dataWrite, dataOld],
      writeProvider: dataWrite,
    },
    blindIndex: { readProviders: [blindWrite], writeProvider: blindWrite },
    ...overrides,
  };
}

const legacyEncryptionProvider: YdbEncryptionProvider = {
  encrypt: () => Promise.resolve(new Uint8Array([1])),
  decrypt: () => Promise.resolve('legacy'),
};

// ─────────────────────────────────────────────────────────────────────────────
// Entities
// ─────────────────────────────────────────────────────────────────────────────
@YdbTenantEntity()
@YdbEntity('cfg_orgs')
class ConfigOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('cfg_orders')
class ConfigOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => ConfigOrg)
  declare organization: ConfigOrg;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('cfg_unbound')
class ConfigUnbound extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('cfg_legacy')
class ConfigLegacy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('cfg_two_tenants')
class ConfigTwoTenants extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => ConfigOrg)
  declare organization: ConfigOrg;

  @YdbTenant(() => ConfigOrg)
  declare owner: ConfigOrg;
}

@YdbExtendedTenant('cfg-region')
class ConfigRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEntity('cfg_documents')
class ConfigDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => ConfigRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => ConfigRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('cfg_per_entity')
class ConfigPerEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEncryption({ mode: 'legacy' })
@YdbEntity('cfg_legacy_mode')
class ConfigLegacyMode extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

/** Generates an entity with the same navigation tenant binding. */
function makeOrder(
  table: string,
  options?: YdbEntityEncryptionOptions,
): typeof YdbBaseEntity {
  @YdbEntity(table)
  @YdbEncryption(options)
  class GeneratedOrder extends YdbBaseEntity {
    @YdbPrimaryColumn('Uuid')
    declare id: Uuid;

    @YdbTenant(() => ConfigOrg)
    declare organization: ConfigOrg;

    @YdbEncrypted({ blindIndex: false })
    declare secret: string;
  }
  return GeneratedOrder;
}

const ConfigNarrowRead = makeOrder('cfg_narrow_read', {
  providers: { data: { read: ['acme.data:v2'] } },
});
const ConfigNarrowWrite = makeOrder('cfg_narrow_write', {
  providers: { data: { read: ['acme.data:v1'], write: 'acme.data:v1' } },
});
const ConfigWriteOutsideRead = makeOrder('cfg_write_outside_read', {
  providers: { data: { read: ['acme.data:v1'] } },
});
const ConfigUnknownRead = makeOrder('cfg_unknown_read', {
  providers: { data: { read: ['acme.data:missing'] } },
});
const ConfigEmptyRead = makeOrder('cfg_empty_read', {
  providers: { data: { read: [] } },
});
const ConfigWriteOnly = makeOrder('cfg_write_only', {
  providers: { data: { write: 'acme.data:v1' } },
});
const ConfigLifetime = makeOrder('cfg_lifetime', {
  eekLifetime: 'per-write',
});
const ConfigFallback = makeOrder('cfg_fallback', {
  legacy: { readFallback: true },
});
const ConfigBadMode = makeOrder('cfg_bad_mode', {
  mode: 'bogus' as never,
});

function resolve(
  entity: typeof YdbBaseEntity,
  connection: YdbEncryptionOptions,
): ReturnType<typeof resolveEffectiveEncryptionConfig> {
  return resolveEffectiveEncryptionConfig(
    entity,
    connection,
    buildEncryptionProviderRegistry(connection),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Mode matrix (contract C.3, rows 1–12)
// ─────────────────────────────────────────────────────────────────────────────
describe('resolveEffectiveEncryptionConfig — mode matrix', () => {
  it('row 1: legacy ignores master/data and keeps the legacy path', () => {
    const config = resolve(ConfigLegacy, fullConnection({ mode: 'legacy' }));
    expect(config.mode).toBe('legacy');
    expect(config.master).toBeUndefined();
    expect(config.data).toBeUndefined();
    expect(config.tenantBinding).toBeUndefined();
  });

  it('row 2: full resolves providers and the navigation tenant binding', () => {
    const config = resolve(ConfigOrder, fullConnection());
    expect(config.mode).toBe('full');
    expect(config.master?.write).toBe(masterWrite);
    expect(config.data?.write).toBe(dataWrite);
    expect(config.data?.read).toEqual([dataWrite, dataOld]);
    expect(config.blindIndex?.write).toBe(blindWrite);
    expect(config.tenantBinding?.kind).toBe('navigation');
    expect(config.tenantBinding?.descriptor.name).toBe('cfg_orgs');
    expect(config.tenantBinding?.columns).toEqual([
      {
        column: 'organizationId',
        property: 'id',
        type: 'Uuid',
        shadow: true,
      },
    ]);
  });

  it('row 3: per-tenant resolves with a composite scalar tenant binding', () => {
    const config = resolve(
      ConfigDocument,
      fullConnection({ mode: 'per-tenant' }),
    );
    expect(config.mode).toBe('per-tenant');
    expect(config.tenantBinding?.kind).toBe('scalar');
    expect(
      config.tenantBinding?.columns.map((column) => column.column),
    ).toEqual(['regionId', 'regionZone']);
    expect(config.tenantBinding?.descriptor.name).toBe('cfg-region');
  });

  it('row 4: per-entity needs no tenant binding', () => {
    const config = resolve(
      ConfigPerEntity,
      fullConnection({ mode: 'per-entity' }),
    );
    expect(config.mode).toBe('per-entity');
    expect(config.tenantBinding).toBeUndefined();
    expect(config.data?.write).toBe(dataWrite);
  });

  it('row 5: full without a tenant binding fails ENCRYPTION_TENANT_REQUIRED', () => {
    expect(() => resolve(ConfigUnbound, fullConnection())).toThrow(
      /ENCRYPTION_TENANT_REQUIRED/,
    );
  });

  it('row 6: two tenant bindings fail ENCRYPTION_TENANT_AMBIGUOUS', () => {
    expect(() => resolve(ConfigTwoTenants, fullConnection())).toThrow(
      /ENCRYPTION_TENANT_AMBIGUOUS/,
    );
    // Ambiguity is a declaration defect in every mode.
    expect(() =>
      resolve(ConfigTwoTenants, fullConnection({ mode: 'legacy' })),
    ).toThrow(/ENCRYPTION_TENANT_AMBIGUOUS/);
  });

  it('row 7: an envelope mode without master providers fails ENCRYPTION_MODE_INVALID', () => {
    for (const mode of ['full', 'per-tenant', 'per-entity'] as const) {
      expect(() =>
        resolve(
          ConfigPerEntity,
          fullConnection({
            mode,
            master: { readProviders: [], writeProvider: undefined as never },
          }),
        ),
      ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*master provider/);
    }
  });

  it('row 8: an envelope mode without data providers fails ENCRYPTION_MODE_INVALID', () => {
    expect(() =>
      resolve(
        ConfigPerEntity,
        fullConnection({
          data: { readProviders: [], writeProvider: undefined as never },
        }),
      ),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*data provider/);
  });

  it('row 9: per-tenant accepts eekLifetime but keeps it unused', () => {
    const config = resolve(
      ConfigDocument,
      fullConnection({ mode: 'per-tenant', eekLifetime: 'per-write' }),
    );
    expect(config.mode).toBe('per-tenant');
    expect(config.eekLifetime).toBe('per-write');
    expect(config.tenantBinding?.kind).toBe('scalar');
  });

  it('row 10: legacy with master/data present is valid and unused', () => {
    const config = resolve(ConfigLegacy, fullConnection({ mode: 'legacy' }));
    expect(config.mode).toBe('legacy');
    expect(config.master).toBeUndefined();
  });

  it('row 11: readFallback without a legacy provider fails ENCRYPTION_LEGACY_PROVIDER_MISSING', () => {
    expect(() =>
      resolve(ConfigOrder, fullConnection({ legacy: { readFallback: true } })),
    ).toThrow(/ENCRYPTION_LEGACY_PROVIDER_MISSING/);
  });

  it('row 12: readFallback defaults to false with a legacy provider present', () => {
    const config = resolve(
      ConfigOrder,
      fullConnection({
        legacy: { encryptionProvider: legacyEncryptionProvider },
      }),
    );
    expect(config.legacy.readFallback).toBe(false);
    expect(config.legacy.encryptionProvider).toBe(legacyEncryptionProvider);
  });

  it('rejects an unknown effective mode', () => {
    expect(() => resolve(ConfigBadMode, fullConnection())).toThrow(
      /ENCRYPTION_MODE_INVALID[\s\S]*@YdbEncryption\(\{ mode \}\) on GeneratedOrder must be one of: legacy, full, per-tenant, per-entity/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Per-entity precedence and provider subsets (contract B.7)
// ─────────────────────────────────────────────────────────────────────────────
describe('resolveEffectiveEncryptionConfig — per-entity overrides', () => {
  it('entity mode overrides the connection mode', () => {
    const config = resolve(ConfigPerEntity, fullConnection({ mode: 'full' }));
    expect(config.mode).toBe('per-entity');
  });

  it('an entity-level legacy mode overrides a new connection mode', () => {
    const config = resolve(ConfigLegacyMode, fullConnection());
    expect(config.mode).toBe('legacy');
    expect(config.master).toBeUndefined();
  });

  it('entity eekLifetime overrides the connection value', () => {
    const config = resolve(
      ConfigLifetime,
      fullConnection({ eekLifetime: 'persistent' }),
    );
    expect(config.eekLifetime).toBe('per-write');
  });

  it('narrows the read set and keeps the inherited write provider', () => {
    const config = resolve(ConfigNarrowRead, fullConnection());
    expect(config.data?.read).toEqual([dataWrite]);
    expect(config.data?.write).toBe(dataWrite);
  });

  it('supports an entity-level write provider inside the read set', () => {
    const config = resolve(ConfigNarrowWrite, fullConnection());
    expect(config.data?.read).toEqual([dataOld]);
    expect(config.data?.write).toBe(dataOld);
  });

  it('rejects a write provider outside the narrowed read set', () => {
    expect(() => resolve(ConfigWriteOutsideRead, fullConnection())).toThrow(
      /ENCRYPTION_MODE_INVALID[\s\S]*not part of the effective read set/,
    );
  });

  it('rejects an unknown provider ID with ENCRYPTION_PROVIDER_NOT_REGISTERED', () => {
    expect(() => resolve(ConfigUnknownRead, fullConnection())).toThrow(
      /ENCRYPTION_PROVIDER_NOT_REGISTERED/,
    );
  });

  it('rejects an empty read list (omit the role to inherit)', () => {
    expect(() => resolve(ConfigEmptyRead, fullConnection())).toThrow(
      /ENCRYPTION_MODE_INVALID[\s\S]*empty read provider list/,
    );
  });

  it('a write-only override inherits the full read set', () => {
    const config = resolve(ConfigWriteOnly, fullConnection());
    expect(config.data?.read).toEqual([dataWrite, dataOld]);
    expect(config.data?.write).toBe(dataOld);
  });

  it('entity readFallback overrides the connection default', () => {
    const config = resolve(
      ConfigFallback,
      fullConnection({
        legacy: { encryptionProvider: legacyEncryptionProvider },
      }),
    );
    expect(config.legacy.readFallback).toBe(true);
  });

  it('entity readFallback without a legacy provider fails bootstrap', () => {
    expect(() => resolve(ConfigFallback, fullConnection())).toThrow(
      /ENCRYPTION_LEGACY_PROVIDER_MISSING/,
    );
  });
});

describe('resolveTenantBinding', () => {
  it('returns the navigation binding with relation-owned shadow columns', () => {
    const binding = resolveTenantBinding(ConfigOrder);
    expect(binding).toBeDefined();
    expect(binding?.columns[0].column).toBe('organizationId');
    expect(binding?.columns[0].shadow).toBe(true);
  });

  it('returns the implicit self binding of a local tenant entity', () => {
    const binding = resolveTenantBinding(ConfigOrg);
    expect(binding?.kind).toBe('self');
    expect(binding?.descriptor.name).toBe('cfg_orgs');
    expect(binding?.columns.map((column) => column.column)).toEqual(['id']);
  });

  it('returns undefined for an entity without a binding', () => {
    expect(resolveTenantBinding(ConfigUnbound)).toBeUndefined();
  });
});
