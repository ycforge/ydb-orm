import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  canonicalJson,
  decodeBase64,
  decodeEnvelope,
  encodeBase64,
  encodeEnvelope,
  parseCanonicalJson,
} from '../src/index.js';
import type { YdbEnvelopeV1, YdbTenantKeyReference } from '../src/index.js';

const TENANT_PK =
  '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]';
const ENTITY_PK =
  '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]';

const TEK: YdbTenantKeyReference = {
  providerId: 'acme.aes-gcm:v1',
  tenantName: 'org',
  tenantPrimaryKeyValue: TENANT_PK,
  tekId: 'tek-org-01',
  tekVersion: '3',
};

function bytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

describe('envelope determinism and base64', () => {
  it('produces identical bytes regardless of input key insertion order', () => {
    const first: YdbEnvelopeV1 = {
      format: 'ydb-orm.envelope/v1',
      mode: 'per-tenant',
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      fields: {
        b: {
          providerId: 'acme.aes-gcm:v1',
          key: { kind: 'tek', reference: TEK },
        },
        a: {
          providerId: 'acme.aes-gcm:v1',
          key: { kind: 'tek', reference: TEK },
        },
      },
    };
    const second: YdbEnvelopeV1 = {
      fields: {
        a: {
          key: { reference: TEK, kind: 'tek' },
          providerId: 'acme.aes-gcm:v1',
        },
        b: {
          key: { kind: 'tek', reference: TEK },
          providerId: 'acme.aes-gcm:v1',
        },
      },
      tenant: { primaryKeyValue: TENANT_PK, name: 'org' },
      mode: 'per-tenant',
      format: 'ydb-orm.envelope/v1',
    };
    expect(encodeEnvelope(first)).toEqual(encodeEnvelope(second));
    expect(decodeEnvelope(encodeEnvelope(first))).toEqual(
      decodeEnvelope(encodeEnvelope(second)),
    );
  });

  it('uses standard padded base64 and round-trips arbitrary bytes', () => {
    const raw = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const encoded = encodeBase64(raw);
    expect(encoded).toBe('AAEC+vv8/f7/');
    expect(decodeBase64(encoded)).toEqual(raw);
    expect(() => decodeBase64('AAEC+vv8/f7')).toThrow(
      /not canonical padded base64/,
    );
    expect(() => decodeBase64('!!!!')).toThrow(/not canonical padded base64/);
  });

  it('parser accepts escaped object keys and rejects escaped duplicates', () => {
    expect(parseCanonicalJson('{"a\\u0062":1}')).toEqual({ ab: 1 });
    expect(() => parseCanonicalJson('{"a":1,"\\u0061":2}')).toThrow(
      /duplicate key/,
    );
  });
});

describe('mode shape validation', () => {
  it('rejects tenant on per-entity and eek on per-tenant', () => {
    expect(() =>
      decodeEnvelope(
        bytes({
          format: 'ydb-orm.envelope/v1',
          mode: 'per-entity',
          tenant: { name: 'org', primaryKeyValue: TENANT_PK },
          eek: {
            id: 'eek-01',
            version: '1',
            keyFormatId: 'ycforge.raw-aes-256:v1',
            wrappedKey: 'AAECAwQFBgcICQ==',
            wrapping: {
              kind: 'mek',
              reference: {
                providerId: 'acme.mek:v1',
                mekId: 'm',
                mekVersion: '1',
              },
            },
          },
          fields: {},
        }),
      ),
    ).toThrow(/unexpected field "tenant"/);

    expect(() =>
      decodeEnvelope(
        bytes({
          format: 'ydb-orm.envelope/v1',
          mode: 'per-tenant',
          tenant: { name: 'org', primaryKeyValue: TENANT_PK },
          eek: {
            id: 'eek-01',
            version: '1',
            keyFormatId: 'kf',
            wrappedKey: 'AAECAwQFBgcICQ==',
            wrapping: { kind: 'tek', reference: TEK },
          },
          fields: {},
        }),
      ),
    ).toThrow(/unexpected field "eek"/);
  });

  it('rejects an EEK key version that is not a positive decimal string', () => {
    expect(() =>
      decodeEnvelope(
        bytes({
          format: 'ydb-orm.envelope/v1',
          mode: 'per-entity',
          eek: {
            id: 'eek-01',
            version: '1',
            keyFormatId: 'ycforge.raw-aes-256:v1',
            wrappedKey: 'AAECAwQFBgcICQ==',
            wrapping: {
              kind: 'mek',
              reference: {
                providerId: 'acme.mek:v1',
                mekId: 'm',
                mekVersion: 'v1',
              },
            },
          },
          fields: {
            secret: {
              providerId: 'acme.aes-gcm:v1',
              key: { kind: 'eek', eekId: 'eek-01', eekVersion: 'x' },
            },
          },
        }),
      ),
    ).toThrow(/eekVersion is not a positive decimal version/);
  });

  it('cross-checks entity encrypted fields', () => {
    const envelope: YdbEnvelopeV1 = {
      format: 'ydb-orm.envelope/v1',
      mode: 'per-tenant',
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      fields: {
        secret: {
          providerId: 'acme.aes-gcm:v1',
          key: { kind: 'tek', reference: TEK },
        },
      },
    };
    expect(
      decodeEnvelope(encodeEnvelope(envelope), {
        encryptedFields: ['secret'],
        requiredFields: ['secret'],
      }),
    ).toEqual(envelope);
    expect(() =>
      decodeEnvelope(encodeEnvelope(envelope), {
        requiredFields: ['missing'],
      }),
    ).toThrow(/missing required field "missing"/);
  });

  it('does not depend on JSON.parse duplicate handling for nested objects', () => {
    const text =
      '{"format":"ydb-orm.envelope/v1","mode":"per-tenant",' +
      `"tenant":{"name":"org","name":"other","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"fields":{}}';
    expect(() => decodeEnvelope(new TextEncoder().encode(text))).toThrow(
      /duplicate key "name"/,
    );
    // Sanity: the entity PK constant is not involved in the duplicate.
    expect(text).toContain('pk:v1');
    expect(canonicalJson(JSON.parse('{"b":1,"a":2}'))).toBe('{"a":2,"b":1}');
    expect(ENTITY_PK.length).toBeGreaterThan(0);
  });
});

describe('parser hardening and validation order (D.2/D.3)', () => {
  it('treats "__proto__" as an own key and rejects it as an unexpected envelope field', () => {
    const text =
      '{"format":"ydb-orm.envelope/v1","mode":"per-tenant",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"fields":{},"__proto__":{"polluted":true}}';
    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(() => decodeEnvelope(new TextEncoder().encode(text))).toThrow(
      /unexpected field "__proto__"/,
    );
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('stores a "__proto__" encrypted field as an own field entry', () => {
    const text =
      '{"format":"ydb-orm.envelope/v1","mode":"per-tenant",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"fields":{"__proto__":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"tek","reference":' +
      JSON.stringify(TEK) +
      '}}}}';
    const decoded = decodeEnvelope(new TextEncoder().encode(text));
    expect(Object.hasOwn(decoded.fields, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(decoded.fields)).toBe(Object.prototype);
    expect(Object.prototype).not.toHaveProperty('providerId');
  });

  it('rejects deeply nested input under 1 MiB instead of overflowing the stack', () => {
    const nested = `{"a":${'['.repeat(200)}0${']'.repeat(200)}}`;
    expect(() => parseCanonicalJson(nested)).toThrow(
      /ENCRYPTION_ENVELOPE_INVALID.*nesting depth/,
    );
  });

  it('reports the contract-order error for a multi-defect envelope', () => {
    const fieldKindFirst =
      '{"format":"ydb-orm.envelope/v1","mode":"full",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"eek":{"id":"eek-01","version":"0","keyFormatId":"kf",' +
      '"wrappedKey":"AAECAwQFBgcICQ==","wrapping":{"kind":"mek","reference":' +
      '{"providerId":"acme.mek:v1","mekId":"m","mekVersion":"1"}}},' +
      '"fields":{"secret":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"tek","reference":' +
      JSON.stringify(TEK) +
      '}}}}';
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(fieldKindFirst)),
    ).toThrow(/key.kind must be "eek"/);

    const metadataBeforeWrapping =
      '{"format":"ydb-orm.envelope/v1","mode":"full",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"eek":{"id":"eek-01","version":"0","keyFormatId":"kf",' +
      '"wrappedKey":"AAECAwQFBgcICQ==","wrapping":{"kind":"mek","reference":' +
      '{"providerId":"acme.mek:v1","mekId":"m","mekVersion":"1"}}},' +
      '"fields":{"secret":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"eek","eekId":"eek-01","eekVersion":"1"}},' +
      '"extra":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"eek","eekId":"eek-01","eekVersion":"1"}}}}';
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(metadataBeforeWrapping), {
        encryptedFields: ['secret'],
      }),
    ).toThrow(/unexpected field "extra"/);

    const wrappingBeforeVersion =
      '{"format":"ydb-orm.envelope/v1","mode":"full",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"eek":{"id":"eek-01","version":"0","keyFormatId":"kf",' +
      '"wrappedKey":"AAECAwQFBgcICQ==","wrapping":{"kind":"mek","reference":' +
      '{"providerId":"acme.mek:v1","mekId":"m","mekVersion":"1"}}},' +
      '"fields":{"secret":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"eek","eekId":"eek-01","eekVersion":"1"}}}}';
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(wrappingBeforeVersion), {
        encryptedFields: ['secret'],
      }),
    ).toThrow(/eek.wrapping.kind must be "tek"/);

    const base64BeforeVersion =
      '{"format":"ydb-orm.envelope/v1","mode":"full",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"eek":{"id":"eek-01","version":"0","keyFormatId":"kf",' +
      '"wrappedKey":"AQI","wrapping":{"kind":"tek","reference":' +
      JSON.stringify(TEK) +
      '}},"fields":{"secret":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"eek","eekId":"eek-01","eekVersion":"1"}}}}';
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(base64BeforeVersion), {
        encryptedFields: ['secret'],
      }),
    ).toThrow(/not canonical padded base64/);
  });

  it('validates base64 canonicality before version checks', () => {
    const malformedBase64 =
      '{"format":"ydb-orm.envelope/v1","mode":"full",' +
      `"tenant":{"name":"org","primaryKeyValue":${JSON.stringify(TENANT_PK)}},` +
      '"eek":{"id":"eek-01","version":"0","keyFormatId":"kf",' +
      '"wrappedKey":"AQI","wrapping":{"kind":"tek","reference":' +
      JSON.stringify(TEK) +
      '}},"fields":{"secret":{"providerId":"acme.aes-gcm:v1","key":' +
      '{"kind":"eek","eekId":"eek-01","eekVersion":"0"}}}}';
    expect(() =>
      decodeEnvelope(new TextEncoder().encode(malformedBase64)),
    ).toThrow(/not canonical padded base64/);
  });
});
