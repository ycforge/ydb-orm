import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { toJs } from '@ydbjs/value';
import {
  ENVELOPE_FORMAT,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
} from '../src/index.js';
import type { YdbEnvelopeV1 } from '../src/index.js';
import { encodeEnvelope } from '../src/encryption/envelope/codec.js';
import {
  YdbEnvelopeVerifier,
  checkEnvelopeRow,
  describeEnvelopeVerificationTables,
} from '../src/encryption/jobs/verification.js';
import type { YdbEnvelopeVerificationTable } from '../src/encryption/jobs/verification.js';
import {
  buildKeysetWhereSql,
  encodeKeysetCheckpoint,
  parseKeysetCheckpoint,
  resolveKeysetPageSize,
} from '../src/encryption/jobs/keyset.js';
import type { YdbKeysetColumn } from '../src/encryption/jobs/keyset.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';

const TENANT_PK = `["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]`;
const ROW_ID = '5e9d0693-5aa5-4c21-a511-b4de4cf20960';
const ROW_PK = `["pk:v1",[["id","Uuid","${ROW_ID}"]]]`;

const TEK_REFERENCE = {
  providerId: 'acme.data:v1',
  tenantName: 'org',
  tenantPrimaryKeyValue: TENANT_PK,
  tekId: 'tek-1',
  tekVersion: '2',
};

function fullEnvelope(options?: {
  tekVersion?: string;
  eekId?: string;
  eekVersion?: string;
  fieldEekId?: string;
  fieldEekVersion?: string;
}): YdbEnvelopeV1 {
  const eekId = options?.eekId ?? 'eek-1';
  const eekVersion = options?.eekVersion ?? '1';
  return {
    format: ENVELOPE_FORMAT,
    mode: 'full',
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    eek: {
      id: eekId,
      version: eekVersion,
      keyFormatId: 'ycforge.raw-aes-256:v1',
      wrappedKey: 'AAECAwQFBgcICQ==',
      wrapping: {
        kind: 'tek',
        reference: {
          ...TEK_REFERENCE,
          tekVersion: options?.tekVersion ?? '2',
        },
      },
    },
    fields: {
      secret: {
        providerId: 'acme.data:v1',
        key: {
          kind: 'eek',
          eekId: options?.fieldEekId ?? eekId,
          eekVersion: options?.fieldEekVersion ?? eekVersion,
        },
      },
    },
  };
}

function perEntityEnvelope(
  mek: { providerId?: string; mekId?: string; mekVersion?: string } = {},
): YdbEnvelopeV1 {
  return {
    format: ENVELOPE_FORMAT,
    mode: 'per-entity',
    eek: {
      id: 'eek-1',
      version: '1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
      wrappedKey: 'AAECAwQFBgcICQ==',
      wrapping: {
        kind: 'mek',
        reference: {
          providerId: mek.providerId ?? 'acme.mek:v1',
          mekId: mek.mekId ?? 'mek-1',
          mekVersion: mek.mekVersion ?? '1',
        },
      },
    },
    fields: {
      secret: {
        providerId: 'acme.data:v1',
        key: { kind: 'eek', eekId: 'eek-1', eekVersion: '1' },
      },
    },
  };
}

const ORDERS: YdbEnvelopeVerificationTable = {
  tableName: 'orders',
  entityName: 'Order',
  primaryKey: [{ column: 'id', type: 'Uuid' }],
  encryptedFields: ['secret'],
  expectation: { mode: 'full', tekId: 'tek-1', tekVersion: '2' },
};

const INVOICES: YdbEnvelopeVerificationTable = {
  tableName: 'invoices',
  primaryKey: [{ column: 'id', type: 'Uuid' }],
  expectation: { mode: 'full' },
};

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ROW_ID,
    _ydb_enc_scheme: 'full',
    _ydb_envelope: encodeEnvelope(fullEnvelope()),
    ...overrides,
  };
}

describe('checkEnvelopeRow (in-process envelope verification)', () => {
  it('accepts a valid full envelope matching the job target', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope()),
      expectation: { mode: 'full', tekId: 'tek-1', tekVersion: '2' },
      encryptedFields: ['secret'],
    });
    expect(checked.issues).toEqual([]);
    expect(checked.envelope?.mode).toBe('full');
  });

  it('reports a stale TEK version against a rotation target', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope({ tekVersion: '1' })),
      expectation: { tekId: 'tek-1', tekVersion: '2' },
    });
    expect(checked.issues).toEqual([
      {
        tableName: 'orders',
        pk: ROW_PK,
        code: 'TEK_REFERENCE_MISMATCH',
        detail: 'TEK version "1" does not match target "2"',
      },
    ]);
  });

  it('reports a minimum-version shortfall', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope({ tekVersion: '1' })),
      expectation: { minTekVersion: '2' },
    });
    expect(checked.issues.map((entry) => entry.code)).toEqual([
      'TEK_REFERENCE_MISMATCH',
    ]);
  });

  it('reports an EEK id that does not match the target', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope({ eekId: 'eek-old' })),
      expectation: { eekId: 'eek-new' },
    });
    expect(checked.issues.map((entry) => entry.code)).toEqual([
      'EEK_REFERENCE_MISMATCH',
    ]);
  });

  it('reports a field that references another EEK', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope({ fieldEekId: 'eek-other' })),
      expectation: {},
    });
    expect(checked.issues.map((entry) => entry.code)).toEqual([
      'FIELD_KEY_MISMATCH',
    ]);
  });

  it('reports an EEK generation that does not match the target', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope()),
      expectation: { eekId: 'eek-1', eekVersion: '2' },
    });
    expect(checked.issues).toEqual([
      {
        tableName: 'orders',
        pk: ROW_PK,
        code: 'EEK_REFERENCE_MISMATCH',
        detail: 'EEK version "1" does not match target "2"',
      },
    ]);
  });

  it('reports a field that references another EEK generation', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope({ fieldEekVersion: '2' })),
      expectation: {},
    });
    expect(checked.issues).toEqual([
      {
        tableName: 'orders',
        pk: ROW_PK,
        code: 'FIELD_KEY_MISMATCH',
        detail: 'field "secret" does not reference the row EEK generation',
      },
    ]);
  });

  it('compares the complete MEK reference for rewrapMek targets', () => {
    const checked = checkEnvelopeRow({
      tableName: 'devices',
      pk: ROW_PK,
      scheme: 'per-entity',
      envelopeBytes: encodeEnvelope(
        perEntityEnvelope({ mekId: 'mek-old', mekVersion: '1' }),
      ),
      expectation: {
        mek: {
          providerId: 'acme.mek:v1',
          mekId: 'mek-new',
          mekVersion: '3',
        },
      },
    });
    expect(checked.issues.map((entry) => entry.detail)).toEqual([
      'MEK mekId "mek-old" does not match target "mek-new"',
      'MEK mekVersion "1" does not match target "3"',
    ]);
    expect(
      checked.issues.every((entry) => entry.code === 'MEK_REFERENCE_MISMATCH'),
    ).toBe(true);
  });

  it('reports a MEK provider mismatch for per-entity envelopes', () => {
    const checked = checkEnvelopeRow({
      tableName: 'devices',
      pk: ROW_PK,
      scheme: 'per-entity',
      envelopeBytes: encodeEnvelope(
        perEntityEnvelope({ providerId: 'acme.mek-old:v1' }),
      ),
      expectation: { masterProviderId: 'acme.mek:v1' },
    });
    expect(checked.issues).toEqual([
      {
        tableName: 'devices',
        pk: ROW_PK,
        code: 'MEK_REFERENCE_MISMATCH',
        detail:
          'MEK provider "acme.mek-old:v1" does not match target "acme.mek:v1"',
      },
    ]);
  });

  it('reports a scheme column that disagrees with the envelope', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'per-tenant',
      envelopeBytes: encodeEnvelope(fullEnvelope()),
      expectation: {},
    });
    expect(checked.issues.map((entry) => entry.code)).toContain(
      'SCHEME_MISMATCH',
    );
  });

  it('reports unparseable envelope bytes without leaking their content', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: new TextEncoder().encode('{"format":'),
      expectation: {},
    });
    expect(checked.issues).toHaveLength(1);
    expect(checked.issues[0].code).toBe('ENVELOPE_PARSE_FAILED');
    expect(checked.issues[0].detail).toContain('ENCRYPTION_ENVELOPE_INVALID');
    expect(checked.issues[0].detail).not.toContain('{"format":');
  });

  it('reports a declared field that is not part of the entity metadata', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: encodeEnvelope(fullEnvelope()),
      expectation: {},
      encryptedFields: ['other'],
    });
    expect(checked.issues.map((entry) => entry.code)).toEqual([
      'FIELD_NOT_DECLARED',
    ]);
  });

  it('treats a legacy row as valid unless the job requires migration', () => {
    const legacy = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: null,
      envelopeBytes: null,
      expectation: { requireEnvelope: false },
    });
    expect(legacy.issues).toEqual([]);

    const required = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: null,
      envelopeBytes: null,
      expectation: {},
    });
    expect(required.issues.map((entry) => entry.code)).toEqual([
      'ENVELOPE_MISSING',
    ]);
  });

  it('reports a scheme value without envelope bytes', () => {
    const checked = checkEnvelopeRow({
      tableName: 'orders',
      pk: ROW_PK,
      scheme: 'full',
      envelopeBytes: null,
      expectation: { requireEnvelope: false },
    });
    expect(checked.issues.map((entry) => entry.code)).toEqual([
      'ENVELOPE_MISSING',
    ]);
  });
});

describe('YdbEnvelopeVerifier bounded keyset scan', () => {
  it('reads one page with ORDER BY full PK and LIMIT, without OFFSET or JSON functions', async () => {
    const db = createScriptedExecutor();
    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope` FROM `orders`/,
    ).returnsRows(orderRow());

    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });
    const report = await verifier.verify({
      tables: [ORDERS],
      batchSize: 2,
      maxBatches: 1,
    });

    db.assertComplete();
    const sql = db.calls[0].sql;
    expect(sql).toBe(
      'SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope` FROM `orders` ORDER BY `id` LIMIT 2',
    );
    expect(sql).not.toContain('OFFSET');
    expect(sql.toUpperCase()).not.toContain('JSON');
    expect(db.calls[0].scope).toBe('base');

    expect(report).toMatchObject({
      checkedRows: 1,
      okRows: 1,
      issues: [],
      complete: true,
    });
    expect(report.coverageLimitations).toEqual([
      'Rows written or modified by raw SQL are outside this proof; verification covers only rows written through ORM metadata.',
      'Tables not registered in the encryption configuration are outside this proof.',
    ]);
    expect(db.transactionOptions).toEqual([]);
  });

  it('clamps the page size and rejects a non-positive batch size', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT/).returnsRows();
    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });
    await verifier.verify({ tables: [ORDERS], batchSize: 5000 });
    db.assertComplete();
    expect(db.calls[0].sql).toContain('LIMIT 1000');

    const invalid = createScriptedExecutor();
    const verifier2 = new YdbEnvelopeVerifier({ executor: invalid.executor });
    await expect(
      verifier2.verify({ tables: [ORDERS], batchSize: 0 }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(invalid.calls).toHaveLength(0);
  });

  it('resumes strictly after the checkpoint with the lexicographic successor predicate', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT/).returnsRows(orderRow());
    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });
    const first = await verifier.verify({
      tables: [ORDERS],
      batchSize: 1,
      maxBatches: 1,
    });
    expect(first.complete).toBe(false);
    expect(typeof first.checkpoint).toBe('string');
    expect(JSON.parse(first.checkpoint!)).toEqual({
      nextTable: 'orders',
      pk: ROW_PK,
    });

    db.expect(/^SELECT/).returnsRows();
    const second = await verifier.verify({
      tables: [ORDERS],
      batchSize: 1,
      maxBatches: 1,
      checkpoint: first.checkpoint,
    });

    db.assertComplete();
    const resumeSql = db.calls[1].sql;
    expect(resumeSql).toContain('WHERE (`id` > $pk0) ORDER BY `id` LIMIT 1');
    expect(
      (db.calls[1].params.pk0 as { constructor: { name: string } }).constructor
        .name,
    ).toBe('Uuid');
    expect(toJs(db.calls[1].params.pk0 as never)).toBe(ROW_ID);
    expect(second.complete).toBe(true);
    expect(second.checkedRows).toBe(0);
  });

  it('advances to the next table and resumes there', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `orders`/).returnsRows();
    db.expect(/FROM `invoices`/).returnsRows(orderRow());
    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });

    const first = await verifier.verify({
      tables: [ORDERS, INVOICES],
      maxBatches: 1,
    });
    expect(first.complete).toBe(false);
    expect(JSON.parse(first.checkpoint!)).toEqual({ nextTable: 'invoices' });

    const second = await verifier.verify({
      tables: [ORDERS, INVOICES],
      checkpoint: first.checkpoint,
    });

    db.assertComplete();
    // Only `invoices` is scanned again: finished tables are not re-read.
    expect(db.calls.map((call) => call.sql)).toEqual([
      expect.stringContaining('FROM `orders`'),
      expect.stringContaining('FROM `invoices`'),
    ]);
    expect(second.complete).toBe(true);
    expect(second.checkedRows).toBe(1);
  });

  it('reports reference issues and the coverage limitations of a scan', async () => {
    const db = createScriptedExecutor();
    db.expect(/^SELECT/).returnsRows(
      orderRow({
        _ydb_envelope: encodeEnvelope(fullEnvelope({ tekVersion: '1' })),
      }),
    );
    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });
    const report = await verifier.verify({
      tables: [
        {
          ...ORDERS,
          expectation: {
            mode: 'full',
            tekId: 'tek-1',
            tekVersion: '2',
            requireEnvelope: true,
          },
        },
      ],
      unregisteredTables: ['legacy_orders'],
    });

    db.assertComplete();
    expect(report.checkedRows).toBe(1);
    expect(report.okRows).toBe(0);
    expect(report.issues).toEqual([
      {
        tableName: 'orders',
        pk: ROW_PK,
        code: 'TEK_REFERENCE_MISMATCH',
        detail: 'TEK version "1" does not match target "2"',
      },
    ]);
    expect(report.coverageLimitations).toContain(
      'Unregistered table "legacy_orders" is outside this proof.',
    );
  });

  it('flags issue truncation even when the last row overflows the cap', async () => {
    const rowFor = (index: number) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      _ydb_enc_scheme: 'per-tenant',
      _ydb_envelope: encodeEnvelope(fullEnvelope({ tekVersion: '1' })),
    });
    // 333 rows × 3 issues = 999, then a final row with 3 issues: only one
    // fits, so the truncation flag must be set even though the cap is hit on
    // the last row of the scan.
    const rows = Array.from({ length: 334 }, (_, index) => rowFor(index));
    const db = createScriptedExecutor();
    db.expect(/^SELECT/).returnsRows(...rows);

    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });
    const report = await verifier.verify({
      tables: [
        {
          ...ORDERS,
          expectation: {
            mode: 'full',
            tekId: 'tek-other',
            requireEnvelope: true,
          },
          encryptedFields: ['other'],
        },
      ],
      batchSize: 500,
    });

    db.assertComplete();
    expect(report.checkedRows).toBe(334);
    expect(report.issues).toHaveLength(1000);
    expect(report.coverageLimitations).toContain(
      'Verification stopped recording issues after 1000; counters still reflect every scanned row.',
    );
  });

  it('rejects a checkpoint of another table shape or an unknown table', async () => {
    const db = createScriptedExecutor();
    const verifier = new YdbEnvelopeVerifier({ executor: db.executor });
    await expect(
      verifier.verify({
        tables: [ORDERS],
        checkpoint: '{"nextTable":"missing"}',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    await expect(
      verifier.verify({
        tables: [ORDERS],
        checkpoint:
          '{"nextTable":"orders","pk":"[\\"pk:v1\\",[[\\"other\\",\\"Uuid\\",\\"x\\"]]]"}',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_JOB_STATE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('keyset pagination primitives', () => {
  const COMPOSITE: readonly YdbKeysetColumn[] = [
    { column: 'tenant_id', type: 'Uuid' },
    { column: 'seq', type: 'Int32' },
  ];

  it('builds the lexicographic successor predicate for a composite PK', () => {
    expect(buildKeysetWhereSql(COMPOSITE)).toBe(
      '(`tenant_id` > $pk0) OR (`tenant_id` = $pk0 AND `seq` > $pk1)',
    );
  });

  it('round-trips a canonical pk:v1 checkpoint', () => {
    const checkpoint = encodeKeysetCheckpoint(COMPOSITE, [ROW_ID, 7]);
    expect(checkpoint).toBe(
      `["pk:v1",[["tenant_id","Uuid","${ROW_ID}"],["seq","Int32","7"]]]`,
    );
    expect(parseKeysetCheckpoint(checkpoint, COMPOSITE)).toEqual([ROW_ID, 7]);
  });

  it('rejects a checkpoint that differs from its canonical re-encoding', () => {
    // Same values, non-canonical spelling (whitespace): a resume pointer must
    // be byte-identical to the canonical tuple, not merely equivalent JSON.
    const pretty = `[ "pk:v1", [ [ "tenant_id", "Uuid", "${ROW_ID}" ], [ "seq", "Int32", "7" ] ] ]`;
    expect(() => parseKeysetCheckpoint(pretty, COMPOSITE)).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
    const reordered = `["pk:v1",[["seq","Int32","7"],["tenant_id","Uuid","${ROW_ID}"]]]`;
    expect(() => parseKeysetCheckpoint(reordered, COMPOSITE)).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
  });

  it('rejects non-canonical or mismatched checkpoints', () => {
    expect(() =>
      parseKeysetCheckpoint(
        `["pk:v1",[["tenant_id","Uuid","${ROW_ID}"],["seq","Int32","07"]]]`,
        COMPOSITE,
      ),
    ).toThrow('ENCRYPTION_JOB_STATE_INVALID');
    expect(() =>
      parseKeysetCheckpoint(
        `["pk:v1",[["other","Uuid","${ROW_ID}"],["seq","Int32","7"]]]`,
        COMPOSITE,
      ),
    ).toThrow('ENCRYPTION_JOB_STATE_INVALID');
    expect(() => parseKeysetCheckpoint('not json', COMPOSITE)).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
  });

  it('bounds the page size', () => {
    expect(resolveKeysetPageSize()).toBe(100);
    expect(resolveKeysetPageSize(5000)).toBe(1000);
    expect(() => resolveKeysetPageSize(0)).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
    expect(() => resolveKeysetPageSize(1.5)).toThrow(
      'ENCRYPTION_JOB_STATE_INVALID',
    );
  });
});

@YdbEntity('verify_orders')
@YdbEncryption({ mode: 'full' })
class VerifyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbEncrypted()
  secret?: string;

  @YdbColumn('Utf8')
  title?: string;
}

@YdbEntity('verify_legacy')
class VerifyLegacy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

describe('describeEnvelopeVerificationTables', () => {
  it('builds tables from metadata and reports non-enrolled entities as limitations', () => {
    const { tables, coverageLimitations } = describeEnvelopeVerificationTables([
      VerifyOrder,
      VerifyLegacy,
    ]);

    expect(tables).toEqual([
      {
        tableName: 'verify_orders',
        entityName: 'VerifyOrder',
        primaryKey: [{ column: 'id', type: 'Uuid' }],
        encryptedFields: ['secret'],
      },
    ]);
    expect(coverageLimitations).toEqual([
      'Entity "VerifyLegacy" is not enrolled for envelope encryption and is outside this proof.',
    ]);
  });
});
