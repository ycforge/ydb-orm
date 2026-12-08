import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
  METADATA_DUMP_VERSION,
  YdbBaseEntity,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  buildMetadataDump,
  getReferencedTenantDescriptors,
} from '../../src/index.js';
import type { YdbEncryptionSchemaOptions } from '../../src/index.js';

@YdbTenantEntity()
@YdbEntity('dump_orgs')
class DumpOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;
}

@YdbEncryption({
  mode: 'full',
  eekLifetime: 'persistent',
  providers: {
    master: { read: ['acme.mek:v1'], write: 'acme.mek:v1' },
    data: { read: ['acme.data:v2', 'acme.data:v1'], write: 'acme.data:v2' },
  },
})
@YdbEntity('dump_orders')
class DumpOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbTenant(() => DumpOrg)
  declare organization: DumpOrg;

  @YdbEncrypted({ blindIndex: true, lazy: true })
  declare secret: string;
}

@YdbEncryption({ mode: 'legacy' })
@YdbEntity('dump_explicit_legacy')
class DumpExplicitLegacy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('dump_legacy_only')
class DumpLegacy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

function options(): { encryption: YdbEncryptionSchemaOptions } {
  return {
    encryption: {
      mode: 'full',
      tenantDescriptors: getReferencedTenantDescriptors([
        DumpOrg,
        DumpOrder,
        DumpLegacy,
      ]),
    },
  };
}

describe('metadata dump v3 — envelope metadata', () => {
  it('bumps the format exactly once to version 3', () => {
    expect(METADATA_DUMP_VERSION).toBe(3);
    expect(buildMetadataDump([DumpOrg, DumpOrder], options()).version).toBe(3);
  });

  it('dumps tenant descriptors without instances or secrets', () => {
    const dump = buildMetadataDump([DumpOrg, DumpOrder], options());
    expect(dump.tenantDescriptors).toEqual([
      {
        name: 'dump_orgs',
        source: 'local',
        keysTable: 'dump_orgs_tenant_keys',
        primaryKey: [{ property: 'id', type: 'Uuid' }],
        localEntity: 'DumpOrg',
        localTableName: 'dump_orgs',
      },
    ]);
    const json = JSON.stringify(dump.tenantDescriptors);
    expect(json).not.toMatch(/=>|function|instance/);
    expect(json.toLowerCase()).not.toMatch(
      /secret|wrapped|ciphertext|keymaterial/,
    );
  });

  it('dumps the effective per-entity encryption config and bindings', () => {
    const dump = buildMetadataDump([DumpOrg, DumpOrder], options());
    const order = dump.entities.find((e) => e.table === 'dump_orders')!;
    expect(order.encryption).toEqual({
      mode: 'full',
      eekLifetime: 'persistent',
      providers: {
        master: ['acme.mek:v1'],
        data: ['acme.data:v2', 'acme.data:v1'],
      },
      legacy: { readFallback: false },
      tenantBinding: {
        kind: 'navigation',
        keyspace: 'dump_orgs',
        columns: ['organizationId'],
      },
      envelopeColumns: [ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN],
    });
    expect(order.encryptedFields).toEqual([
      {
        property: 'secret',
        blindIndex: true,
        blindIndexColumn: 'secret_bi',
        lazy: true,
        aadOverride: null,
        domain: 'tenant-v1',
      },
    ]);
  });

  it('marks synthetic envelope columns with their role', () => {
    const dump = buildMetadataDump([DumpOrg, DumpOrder], options());
    const order = dump.entities.find((e) => e.table === 'dump_orders')!;
    expect(
      order.columns.find((c) => c.name === ENVELOPE_SCHEME_COLUMN),
    ).toEqual({
      name: ENVELOPE_SCHEME_COLUMN,
      type: 'Utf8',
      primary: false,
      synthetic: true,
      encryptionRole: 'scheme',
    });
    expect(order.columns.find((c) => c.name === ENVELOPE_COLUMN)).toEqual({
      name: ENVELOPE_COLUMN,
      type: 'Bytes',
      primary: false,
      synthetic: true,
      encryptionRole: 'envelope',
    });
  });

  it('keeps an explicit legacy decorator enrolled (contract E.4)', () => {
    const dump = buildMetadataDump([DumpExplicitLegacy]);
    const entity = dump.entities.find(
      (e) => e.table === 'dump_explicit_legacy',
    )!;
    expect(entity.encryption?.mode).toBe('legacy');
    expect(entity.encryption?.envelopeColumns).toEqual([
      ENVELOPE_SCHEME_COLUMN,
      ENVELOPE_COLUMN,
    ]);
    expect(entity.columns.some((c) => c.name === ENVELOPE_COLUMN)).toBe(true);
  });

  it('keeps a legacy-only entity byte-identical and unenrolled', () => {
    const withoutEncryption = buildMetadataDump([DumpLegacy]);
    const legacy = withoutEncryption.entities.find(
      (e) => e.table === 'dump_legacy_only',
    )!;
    expect(legacy.encryption).toBeNull();
    expect(legacy.columns.some((c) => c.name.startsWith('_ydb_'))).toBe(false);
    expect(legacy.encryptedFields[0].domain).toBe('legacy');

    // Under a non-legacy connection the same entity enrols.
    const withEncryption = buildMetadataDump([DumpLegacy], options());
    const enrolled = withEncryption.entities.find(
      (e) => e.table === 'dump_legacy_only',
    )!;
    expect(enrolled.encryption?.mode).toBe('full');
    expect(enrolled.columns.some((c) => c.name === ENVELOPE_COLUMN)).toBe(true);
    expect(enrolled.encryptedFields[0].domain).toBe('tenant-v1');
  });

  it('is deterministic and contains no key material', () => {
    const first = JSON.stringify(
      buildMetadataDump([DumpOrg, DumpOrder], options()),
    );
    const second = JSON.stringify(
      buildMetadataDump([DumpOrg, DumpOrder], options()),
    );
    expect(first).toBe(second);
    expect(first).not.toMatch(/wrappedKey|wrapped_key|ciphertext|keyMaterial/);
    expect(first).not.toMatch(/=>|function\(/);
  });
});
