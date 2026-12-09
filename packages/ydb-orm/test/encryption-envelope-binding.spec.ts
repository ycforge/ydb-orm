import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  ENCRYPTION_BINDING_VERSION,
  canonicalJson,
  decodeEnvelope,
  encodeBindingComponents,
  encodeEekWrapBinding,
  encodeEnvelope,
  encodeFieldBinding,
  encodeTekWrapBinding,
  parseCanonicalJson,
} from '../src/index.js';
import type {
  YdbEnvelopeEekWrapping,
  YdbEnvelopeV1,
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from '../src/index.js';

// Contract D.5 golden constants.
const ENTITY_PK =
  '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]';
const TENANT_PK =
  '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]';

const TEK_REFERENCE: YdbTenantKeyReference = {
  providerId: 'acme.aes-gcm:v1',
  tenantName: 'org',
  tenantPrimaryKeyValue: TENANT_PK,
  tekId: 'tek-org-01',
  tekVersion: '3',
};

const MEK_REFERENCE: YdbMasterKeyReference = {
  providerId: 'acme.mek:v1',
  mekId: 'mek-orders',
  mekVersion: '7',
};

const FULL_ENVELOPE: YdbEnvelopeV1 = {
  format: 'ydb-orm.envelope/v1',
  mode: 'full',
  tenant: { name: 'org', primaryKeyValue: TENANT_PK },
  eek: {
    id: 'eek-01',
    version: '1',
    keyFormatId: 'ycforge.raw-aes-256:v1',
    wrappedKey: 'AAECAwQFBgcICQ==',
    wrapping: {
      kind: 'tek',
      reference: TEK_REFERENCE,
      algorithmId: 'acme.aes-256-gcm',
    },
  },
  fields: {
    secret: {
      providerId: 'acme.aes-gcm:v1',
      algorithmId: 'acme.aes-256-gcm',
      key: { kind: 'eek', eekId: 'eek-01', eekVersion: '1' },
    },
  },
};

describe('canonical JSON (contract D.2)', () => {
  it('sorts object keys recursively by code point and emits no whitespace', () => {
    expect(
      canonicalJson({
        z: 1,
        a: { b: [true, null, 'x'], A: 2 },
      }),
    ).toBe('{"a":{"A":2,"b":[true,null,"x"]},"z":1}');
  });

  it('drops undefined object members and rejects non-finite numbers', () => {
    expect(canonicalJson({ a: undefined, b: 1 } as never)).toBe('{"b":1}');
    expect(() => canonicalJson(Number.POSITIVE_INFINITY as never)).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID/,
    );
  });

  it('rejects duplicate keys before materializing values', () => {
    expect(() => parseCanonicalJson('{"a":1,"b":2,"a":3}')).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID.*duplicate key/,
    );
  });

  it('rejects malformed grammar and trailing garbage', () => {
    expect(() => parseCanonicalJson('{a:1}')).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID/,
    );
    expect(() => parseCanonicalJson('{"a":1} x')).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID/,
    );
    expect(() => parseCanonicalJson('{"a":}')).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID/,
    );
  });

  it('rejects input larger than 1 MiB before parsing', () => {
    const oversized = `"${'a'.repeat(1_048_576)}"`;
    expect(() => parseCanonicalJson(oversized)).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID.*exceeds/,
    );
  });
});

describe('envelope codec (contract D.3)', () => {
  it('round-trips the full mode envelope with exact canonical bytes', () => {
    const expected =
      '{"eek":{"id":"eek-01","keyFormatId":"ycforge.raw-aes-256:v1",' +
      '"version":"1","wrappedKey":"AAECAwQFBgcICQ==","wrapping":' +
      '{"algorithmId":"acme.aes-256-gcm","kind":"tek","reference":' +
      '{"providerId":"acme.aes-gcm:v1","tekId":"tek-org-01","tekVersion":"3",' +
      '"tenantName":"org","tenantPrimaryKeyValue":' +
      '"[\\"pk:v1\\",[[\\"id\\",\\"Uuid\\",\\"0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55\\"]]]"}}},' +
      '"fields":{"secret":{"algorithmId":"acme.aes-256-gcm","key":' +
      '{"eekId":"eek-01","eekVersion":"1","kind":"eek"},' +
      '"providerId":"acme.aes-gcm:v1"}},"format":"ydb-orm.envelope/v1",' +
      '"mode":"full","tenant":{"name":"org","primaryKeyValue":' +
      '"[\\"pk:v1\\",[[\\"id\\",\\"Uuid\\",\\"0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55\\"]]]"}}';

    expect(canonicalJson(FULL_ENVELOPE as never)).toBe(expected);
    const bytes = encodeEnvelope(FULL_ENVELOPE);
    expect(Buffer.from(bytes)).toEqual(Buffer.from(expected, 'utf8'));
    expect(new TextDecoder().decode(bytes)).toBe(expected);
    expect(decodeEnvelope(bytes)).toEqual(FULL_ENVELOPE);
  });

  it('round-trips per-tenant and per-entity shapes', () => {
    const perTenant: YdbEnvelopeV1 = {
      format: 'ydb-orm.envelope/v1',
      mode: 'per-tenant',
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      fields: {
        secret: {
          providerId: 'acme.aes-gcm:v1',
          key: { kind: 'tek', reference: TEK_REFERENCE },
        },
      },
    };
    expect(decodeEnvelope(encodeEnvelope(perTenant))).toEqual(perTenant);

    const perEntity: YdbEnvelopeV1 = {
      format: 'ydb-orm.envelope/v1',
      mode: 'per-entity',
      eek: {
        id: 'eek-02',
        version: '1',
        keyFormatId: 'ycforge.raw-aes-256:v1',
        wrappedKey: 'AAECAwQFBgcICQ==',
        wrapping: {
          kind: 'mek',
          reference: MEK_REFERENCE,
        },
      },
      fields: {
        secret: {
          providerId: 'acme.aes-gcm:v1',
          key: { kind: 'eek', eekId: 'eek-02', eekVersion: '1' },
        },
      },
    };
    expect(decodeEnvelope(encodeEnvelope(perEntity))).toEqual(perEntity);
  });

  it('rejects unknown formats, modes, extra top-level keys and mode mismatches', () => {
    const text = (value: unknown): Uint8Array =>
      new TextEncoder().encode(JSON.stringify(value));
    const base = FULL_ENVELOPE as unknown as Record<string, unknown>;

    expect(() =>
      decodeEnvelope(text({ ...base, format: 'ydb-orm.envelope/v2' })),
    ).toThrow(/unknown format/);
    expect(() => decodeEnvelope(text({ ...base, mode: 'legacy' }))).toThrow(
      /unknown mode/,
    );
    expect(() => decodeEnvelope(text({ ...base, extra: 1 }))).toThrow(
      /unexpected field/,
    );
    expect(() => decodeEnvelope(text({ ...base, eek: undefined }))).toThrow(
      /missing field "eek"/,
    );

    const perTenant = {
      format: 'ydb-orm.envelope/v1',
      mode: 'per-tenant',
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      eek: (FULL_ENVELOPE as any).eek,
      fields: {},
    };
    expect(() => decodeEnvelope(text(perTenant))).toThrow(
      /unexpected field "eek"/,
    );

    const wrongKeyKind = {
      ...base,
      fields: {
        secret: {
          providerId: 'acme.aes-gcm:v1',
          key: { kind: 'tek', reference: TEK_REFERENCE },
        },
      },
    };
    expect(() => decodeEnvelope(text(wrongKeyKind))).toThrow(
      /kind must be "eek"/,
    );

    const wrongWrapping: YdbEnvelopeEekWrapping = {
      kind: 'mek',
      reference: MEK_REFERENCE,
    };
    const wrongParent = {
      ...base,
      eek: { ...(base.eek as object), wrapping: wrongWrapping },
    };
    expect(() => decodeEnvelope(text(wrongParent))).toThrow(
      /kind must be "tek"/,
    );
  });

  it('rejects non-canonical base64 and invalid versions', () => {
    const base = FULL_ENVELOPE as unknown as Record<string, unknown>;
    const withBadBase64 = {
      ...base,
      eek: { ...(base.eek as object), wrappedKey: 'AAECAwQFBgcICQ' },
    };
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(JSON.stringify(withBadBase64))),
    ).toThrow(/not canonical padded base64/);

    const withBadVersion = {
      ...base,
      eek: { ...(base.eek as object), version: '0' },
    };
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(JSON.stringify(withBadVersion))),
    ).toThrow(/positive decimal version/);
  });

  it('applies metadata field cross-checks when provided', () => {
    const bytes = encodeEnvelope(FULL_ENVELOPE);
    expect(() => decodeEnvelope(bytes, { encryptedFields: ['other'] })).toThrow(
      /unexpected field "secret"/,
    );
    expect(() =>
      decodeEnvelope(bytes, {
        encryptedFields: ['secret', 'extra'],
        requiredFields: ['extra'],
      }),
    ).toThrow(/missing required field "extra"/);
    expect(() =>
      decodeEnvelope(bytes, {
        encryptedFields: ['secret'],
        requiredFields: ['secret'],
      }),
    ).not.toThrow();
  });

  it('rejects bytes above 1 MiB before parsing', () => {
    expect(() => decodeEnvelope(new Uint8Array(1_048_577))).toThrow(
      /outside the allowed range/,
    );
  });
});

describe('canonical bindings — authenticity properties', () => {
  const baseInput = {
    format: 'ydb-orm.envelope/v1' as const,
    mode: 'full' as const,
    entityName: 'Order',
    tableName: 'orders',
    primaryKeyValue: ENTITY_PK,
    fieldName: 'secret',
    providerId: 'acme.aes-gcm:v1',
    key: { kind: 'eek' as const, eekId: 'eek-01', eekVersion: '1' },
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
  };

  it('aadOverride influences only the supplementary component', () => {
    const without = encodeFieldBinding(baseInput);
    const withOverride = encodeFieldBinding({
      ...baseInput,
      supplementaryAad: 'user:aad',
    });
    const mandatory = encodeBindingComponents([
      ENCRYPTION_BINDING_VERSION,
      baseInput.format,
      baseInput.mode,
      baseInput.entityName,
      baseInput.tableName,
      baseInput.primaryKeyValue,
      baseInput.fieldName,
      baseInput.providerId,
      baseInput.key.kind,
      baseInput.key.eekId,
      baseInput.key.eekVersion,
      baseInput.tenant.name,
      baseInput.tenant.primaryKeyValue,
    ]);
    expect(without.startsWith(mandatory)).toBe(true);
    expect(withOverride.startsWith(mandatory)).toBe(true);
    expect(without.slice(mandatory.length)).toBe(encodeBindingComponents(['']));
    expect(withOverride.slice(mandatory.length)).toBe(
      encodeBindingComponents(['user:aad']),
    );
    expect(withOverride).not.toBe(without);
  });

  it('every mandatory component changes the binding (tamper collision resistance)', () => {
    const original = encodeFieldBinding(baseInput);
    const variants = [
      { entityName: 'Order2' },
      { tableName: 'orders2' },
      {
        primaryKeyValue:
          '["pk:v1",[["id","Uuid","00000000-0000-4000-8000-000000000000"]]]',
      },
      { fieldName: 'secret2' },
      { providerId: 'acme.aes-gcm:v2' },
      { key: { kind: 'eek' as const, eekId: 'eek-02', eekVersion: '1' } },
      { key: { kind: 'eek' as const, eekId: 'eek-01', eekVersion: '2' } },
      { tenant: { name: 'org2', primaryKeyValue: TENANT_PK } },
      {
        tenant: {
          name: 'org',
          primaryKeyValue:
            '["pk:v1",[["id","Uuid","11111111-1111-4111-8111-111111111111"]]]',
        },
      },
    ];
    const seen = new Set([original]);
    for (const variant of variants) {
      const encoded = encodeFieldBinding({ ...baseInput, ...variant });
      expect(encoded).not.toBe(original);
      expect(seen.has(encoded)).toBe(false);
      seen.add(encoded);
    }
  });

  it('wrap bindings contain no mutable lifecycle state', () => {
    const tek = encodeTekWrapBinding({
      keyspaceName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: 'tek-org-01',
      tekVersion: '3',
      dataProviderId: 'acme.aes-gcm:v1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
    });
    const eek = encodeEekWrapBinding({
      tableName: 'orders',
      entityName: 'Order',
      primaryKeyValue: ENTITY_PK,
      eekId: 'eek-01',
      eekVersion: '1',
      parent: { kind: 'tek', reference: TEK_REFERENCE },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      dataProviderId: 'acme.aes-gcm:v1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
    });
    for (const encoded of [tek, eek]) {
      expect(encoded).not.toContain('enabled');
      expect(encoded).not.toContain('disabled');
      expect(encoded).not.toContain('current_version');
      expect(encoded).not.toContain('fencing');
    }
    // Determinism: the same inputs always produce the same bytes.
    expect(
      encodeTekWrapBinding({
        keyspaceName: 'org',
        tenantPrimaryKeyValue: TENANT_PK,
        tekId: 'tek-org-01',
        tekVersion: '3',
        dataProviderId: 'acme.aes-gcm:v1',
        keyFormatId: 'ycforge.raw-aes-256:v1',
      }),
    ).toBe(tek);
  });
});

describe('canonical bindings — golden bytes (contract D.5)', () => {
  it('G-2: field binding is byte-for-byte 266 bytes', () => {
    const encoded = encodeFieldBinding({
      format: 'ydb-orm.envelope/v1',
      mode: 'full',
      entityName: 'Order',
      tableName: 'orders',
      primaryKeyValue: ENTITY_PK,
      fieldName: 'secret',
      providerId: 'acme.aes-gcm:v1',
      key: { kind: 'eek', eekId: 'eek-01', eekVersion: '1' },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    });
    expect(Buffer.from(encoded, 'latin1').length).toBe(266);
    expect(Buffer.from(encoded, 'latin1').toString('hex')).toBe(
      '0000000e7964622d6f726d3a656e633a7631000000137964622d6f726d2e656e76656c6f70652f76310000000466756c6c000000054f72646572000000066f7264657273000000405b22706b3a7631222c5b5b226964222c2255756964222c2235653964303639332d356161352d346332312d613531312d623464653463663230393630225d5d5d000000067365637265740000000f61636d652e6165732d67636d3a76310000000365656b0000000665656b2d30310000000131000000036f7267000000405b22706b3a7631222c5b5b226964222c2255756964222c2230623663326230652d366431632d346630372d396232662d326634623761316333643535225d5d5d00000000',
    );
  });

  it('G-3: TEK wrap binding is byte-for-byte 187 bytes', () => {
    const encoded = encodeTekWrapBinding({
      keyspaceName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: 'tek-org-01',
      tekVersion: '3',
      dataProviderId: 'acme.aes-gcm:v1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
    });
    expect(Buffer.from(encoded, 'latin1').length).toBe(187);
    expect(Buffer.from(encoded, 'latin1').toString('hex')).toBe(
      '0000000e7964622d6f726d3a656e633a76310000000374656b000000137964622d6f726d2e656e76656c6f70652f7631000000036f7267000000405b22706b3a7631222c5b5b226964222c2255756964222c2230623663326230652d366431632d346630372d396232662d326634623761316333643535225d5d5d0000000a74656b2d6f72672d303100000001330000000f61636d652e6165732d67636d3a7631000000167963666f7267652e7261772d6165732d3235363a7631',
    );
  });

  it('G-4: EEK wrap binding is byte-for-byte 475 bytes', () => {
    const encoded = encodeEekWrapBinding({
      tableName: 'orders',
      entityName: 'Order',
      primaryKeyValue: ENTITY_PK,
      eekId: 'eek-01',
      eekVersion: '1',
      parent: { kind: 'tek', reference: TEK_REFERENCE },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      dataProviderId: 'acme.aes-gcm:v1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
    });
    expect(Buffer.from(encoded, 'latin1').length).toBe(475);
    expect(Buffer.from(encoded, 'latin1').toString('hex')).toBe(
      '0000000e7964622d6f726d3a656e633a76310000000365656b000000137964622d6f726d2e656e76656c6f70652f7631000000066f7264657273000000054f72646572000000405b22706b3a7631222c5b5b226964222c2255756964222c2235653964303639332d356161352d346332312d613531312d623464653463663230393630225d5d5d0000000665656b2d30310000000131000000c97b226b696e64223a2274656b222c2270726f76696465724964223a2261636d652e6165732d67636d3a7631222c2274656b4964223a2274656b2d6f72672d3031222c2274656b56657273696f6e223a2233222c2274656e616e744e616d65223a226f7267222c2274656e616e745072696d6172794b657956616c7565223a225b5c22706b3a76315c222c5b5b5c2269645c222c5c22557569645c222c5c2230623663326230652d366431632d346630372d396232662d3266346237613163336435355c225d5d5d227d000000036f7267000000405b22706b3a7631222c5b5b226964222c2255756964222c2230623663326230652d366431632d346630372d396232662d326634623761316333643535225d5d5d0000000f61636d652e6165732d67636d3a7631000000167963666f7267652e7261772d6165732d3235363a7631',
    );
  });
});
