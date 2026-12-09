import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  decodeEnvelope,
  encodeBase64,
  encodeEnvelope,
  YdbEncryptionError,
  YdbEncryptionProviderError,
} from '../src/index.js';
import type { YdbKeyService } from '../src/encryption/keys/key-service.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  INSERT_JOB,
  DATA_PROVIDER_ID,
  ManagerDevice,
  ManagerDocument,
  ManagerLocalOrg,
  ORG_PK,
  createManagerHarness,
  documentEnvelopeBytes,
  documentRow,
  jobRow,
  tekStateRow,
  tekVersionRow,
} from './helpers/encryption-manager-harness.js';

const KEYS_SQL =
  /^SELECT `id`, `key_version`, .* FROM `mgr_org_tenant_keys` ORDER BY `id`, `key_version` LIMIT 1000$/;
const KEYS_PAGE_2 =
  /^SELECT `id`, `key_version`, .* FROM `mgr_org_tenant_keys` WHERE \(`id` > \$pk0\)/;
const COUNT_TOTAL = /^SELECT COUNT\(\*\) AS c FROM `mgr_documents`$/;
const COUNT_LEGACY =
  /^SELECT COUNT\(\*\) AS c FROM `mgr_documents` WHERE `_ydb_enc_scheme` IS NULL$/;
const COUNT_ENVELOPE =
  /^SELECT COUNT\(\*\) AS c FROM `mgr_documents` WHERE `_ydb_enc_scheme` IS NOT NULL$/;
const JOBS_SQL =
  /^SELECT `job_id`, `kind`, .* FROM `ydb_encryption_jobs` .*ORDER BY created_at DESC/;

const VERIFY_PAGE =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` ORDER BY `id` LIMIT 100$/;
const VERIFY_ROW_PAGE =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` WHERE `id` = \$f0 ORDER BY `id` LIMIT 1$/;
const LOCAL_SCHEME_PAGE =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope` FROM `mgr_local_orgs` ORDER BY `id` LIMIT 2$/;

const READ_ONLY = /^(?:SELECT|DESCRIBE)\b/;

const DOC_PK = `["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]`;

const FIELD_PREFIX = new TextEncoder().encode('stub:field:acme.data-mgr:v1:');

function taggedField(bytes: number[]): Uint8Array {
  const out = new Uint8Array(FIELD_PREFIX.length + bytes.length);
  out.set(FIELD_PREFIX, 0);
  out.set(new Uint8Array(bytes), FIELD_PREFIX.length);
  return out;
}

function fakeKeyService(
  result: (() => Promise<Uint8Array>) | Error,
): YdbKeyService {
  return {
    unwrapEek: () =>
      result instanceof Error ? Promise.reject(result) : result(),
  } as unknown as YdbKeyService;
}

describe('YdbEncryptionManager.status (read-only)', () => {
  it('reports keyspaces, entities, jobs and migration counts without any write', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });

    db.expect(KEYS_SQL).returnsRows(
      tekStateRow(),
      tekVersionRow({ key_version: 1n, status: 'enabled' }),
      tekVersionRow({
        key_version: 2n,
        status: 'disabled',
        disabled_at: new Date(0),
      }),
    );
    db.expect(JOBS_SQL).returnsRows(
      jobRow({ state: 'running', checkpoint: null }),
    );
    db.expect(COUNT_TOTAL).returnsRows({ c: 5n });
    db.expect(COUNT_LEGACY).returnsRows({ c: 4n });
    db.expect(COUNT_ENVELOPE).returnsRows({ c: 1n });

    const status = await manager.status();

    db.assertComplete();
    expect(status.mode).toBe('full');
    expect(status.keyspaces).toEqual([
      {
        name: 'mgr-org',
        keysTable: 'mgr_org_tenant_keys',
        tenantPk: ORG_PK,
        tekId: 'tek-1',
        currentVersion: '2',
        latestVersion: '2',
        versions: [
          {
            version: '1',
            status: 'enabled',
            mekProviderId: 'acme.mek-mgr:v1',
            dataProviderId: 'acme.data-mgr:v1',
            keyFormatId: 'ycforge.stub-raw-256:v1',
          },
          {
            version: '2',
            status: 'disabled',
            mekProviderId: 'acme.mek-mgr:v1',
            dataProviderId: 'acme.data-mgr:v1',
            keyFormatId: 'ycforge.stub-raw-256:v1',
          },
        ],
        issues: ['CURRENT_KEY_DISABLED'],
      },
    ]);
    expect(status.entities).toEqual([
      {
        entityName: 'ManagerDocument',
        tableName: 'mgr_documents',
        mode: 'full',
        eekLifetime: 'persistent',
        tenantBinding: 'mgr-org',
      },
    ]);
    expect(status.migrationCounts).toEqual([
      {
        table: 'mgr_documents',
        totalRows: 5,
        legacyRows: 4,
        envelopeRows: 1,
      },
    ]);
    expect(status.jobs.map((job) => job.state)).toEqual(['running']);

    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
    expect(db.calls.some((call) => call.sql.includes('wrapped_key'))).toBe(
      false,
    );
    expect(JSON.stringify(status)).not.toContain('wrapped');
  });

  it('distinguishes missing keys, missing providers and incomplete jobs', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });

    db.expect(KEYS_SQL).returnsRows(
      tekStateRow({ current_version: 1n, latest_version: 1n }),
      tekVersionRow({
        key_version: 1n,
        status: 'enabled',
        mek_provider_id: 'unknown-mek:v1',
        data_provider_id: 'unknown-data:v1',
      }),
    );
    db.expect(JOBS_SQL).returnsRows(
      jobRow({ job_id: 'job-a', state: 'pending' }),
      jobRow({
        job_id: 'job-b',
        state: 'failed',
        error_code: 'ENCRYPTION_JOB_STATE_INVALID',
      }),
    );
    db.expect(COUNT_TOTAL).returnsRows({ c: 0n });
    db.expect(COUNT_LEGACY).returnsRows({ c: 0n });
    db.expect(COUNT_ENVELOPE).returnsRows({ c: 0n });

    const status = await manager.status();

    db.assertComplete();
    expect(status.keyspaces[0].issues).toEqual([
      'DATA_PROVIDER_NOT_REGISTERED',
      'MEK_PROVIDER_NOT_REGISTERED',
    ]);
    expect(status.jobs.map((job) => [job.jobId, job.state])).toEqual([
      ['job-a', 'pending'],
      ['job-b', 'failed'],
    ]);
  });

  it('reports a keyspace without a state row as missing', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(KEYS_SQL).returnsRows();
    db.expect(JOBS_SQL).returnsRows();
    db.expect(COUNT_TOTAL).returnsRows({ c: 0n });
    db.expect(COUNT_LEGACY).returnsRows({ c: 0n });
    db.expect(COUNT_ENVELOPE).returnsRows({ c: 0n });

    const status = await manager.status({ keyspace: 'mgr-org' });

    db.assertComplete();
    expect(status.keyspaces).toEqual([
      {
        name: 'mgr-org',
        keysTable: 'mgr_org_tenant_keys',
        versions: [],
        issues: ['KEY_STATE_MISSING'],
      },
    ]);
  });

  it('reports truncation instead of pretending the key inventory is complete', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(KEYS_SQL).returnsRows(
      tekStateRow(),
      tekVersionRow({
        id: '11111111-1111-4111-8111-111111111111',
        key_version: 0n,
        tek_id: 'tek-2',
        current_version: 1n,
        latest_version: 1n,
      }),
    );
    db.expect(JOBS_SQL).returnsRows();
    db.expect(COUNT_TOTAL).returnsRows({ c: 0n });
    db.expect(COUNT_LEGACY).returnsRows({ c: 0n });
    db.expect(COUNT_ENVELOPE).returnsRows({ c: 0n });

    const status = await manager.status({ limit: 1 });

    db.assertComplete();
    expect(status.keyspaces).toHaveLength(1);
    expect(status.keyspaces[0].issues).toContain('KEY_SCAN_TRUNCATED');
  });

  it('paginates the key inventory beyond one page', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    const firstPage = [
      tekStateRow({ current_version: 1n, latest_version: 1n }),
      ...Array.from({ length: 999 }, (_, index) =>
        tekVersionRow({
          key_version: BigInt(index + 1),
          status: 'enabled',
        }),
      ),
    ];
    db.expect(KEYS_SQL).returnsRows(...firstPage);
    db.expect(KEYS_PAGE_2).returnsRows(
      tekStateRow({
        id: '11111111-1111-4111-8111-111111111111',
        key_version: 0n,
        tek_id: 'tek-2',
        current_version: 1n,
        latest_version: 1n,
      }),
      tekVersionRow({
        id: '11111111-1111-4111-8111-111111111111',
        key_version: 1n,
        tek_id: 'tek-2',
      }),
    );
    db.expect(JOBS_SQL).returnsRows();
    db.expect(COUNT_TOTAL).returnsRows({ c: 0n });
    db.expect(COUNT_LEGACY).returnsRows({ c: 0n });
    db.expect(COUNT_ENVELOPE).returnsRows({ c: 0n });

    const status = await manager.status({ limit: 10 });

    db.assertComplete();
    expect(status.keyspaces).toHaveLength(2);
    expect(
      db.calls.filter((call) => call.sql.includes('mgr_org_tenant_keys')),
    ).toHaveLength(2);
  });
});

describe('YdbEncryptionManager.verify (read-only)', () => {
  it('preserves a provider code and never copies provider text into the report', async () => {
    const db = createScriptedExecutor();
    const sentinel = 'PLAINTEXT-SENTINEL-42';
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionProviderError(
          'CRYPTO_AUTHENTICATION_FAILED',
          `decrypt failed for ${sentinel}`,
        ),
      ),
    });
    db.expect(VERIFY_PAGE).returnsRows(documentRow());

    const report = await manager.verify();

    db.assertComplete();
    expect(report.checkedRows).toBe(1);
    expect(report.okRows).toBe(0);
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0].code).toBe('CRYPTO_AUTHENTICATION_FAILED');
    expect(report.issues[0].detail).toBe(
      'provider reported an authentication failure',
    );
    expect(JSON.stringify(report)).not.toContain(sentinel);
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
  });

  it('reports a disabled key as its own code', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionError(
          'ENCRYPTION_KEY_DISABLED',
          'TEK tek-1:1 is disabled',
        ),
      ),
    });
    db.expect(VERIFY_PAGE).returnsRows(documentRow());

    const report = await manager.verify();

    db.assertComplete();
    expect(report.issues[0].code).toBe('ENCRYPTION_KEY_DISABLED');
    expect(report.issues[0].detail).toBe('encrypted key is disabled');
  });

  it('authenticates lazy fields as well as non-lazy ones', async () => {
    const db = createScriptedExecutor();
    let unwraps = 0;
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(() => {
        unwraps += 1;
        return Promise.resolve(new Uint8Array(32));
      }),
    });
    db.expect(VERIFY_PAGE).returnsRows(
      documentRow({
        secret: taggedField([1]),
        lazySecret: taggedField([2]),
      }),
    );

    const report = await manager.verify();

    db.assertComplete();
    expect(report.issues).toEqual([]);
    expect(report.okRows).toBe(1);
    // One unwrap for the non-lazy field, one for the lazy field: both were
    // authenticated (the lazy field is not silently skipped).
    expect(unwraps).toBe(2);
    const sql = db.calls[0].sql;
    expect(sql).toContain('`lazySecret`');
    expect(sql).toContain('`secret`');
  });

  it('reports legacy rows as unverified instead of failing them structurally', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(VERIFY_PAGE).returnsRows(
      documentRow({ _ydb_enc_scheme: null, _ydb_envelope: null }),
    );

    const report = await manager.verify();

    db.assertComplete();
    expect(report.checkedRows).toBe(1);
    expect(report.okRows).toBe(0);
    expect(report.unverifiedRows).toBe(1);
    expect(report.issues).toEqual([]);
    expect(report.coverageLimitations).toContain(
      '1 legacy row(s) without an envelope were not authenticated by verify().',
    );
  });

  it('applies the job target as a structural expectation and row scope', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionError('ENCRYPTION_KEY_DISABLED', 'x'),
      ),
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateTek',
        target_ref: JSON.stringify({
          keyspace: 'mgr-org',
          mode: 'full',
          tekId: 'tek-1',
          tekVersion: '2',
          tenant: { name: 'mgr-org', primaryKeyValue: ORG_PK },
        }),
      }),
    );
    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` WHERE \(\(`orgId` = \$t0_0\)\) ORDER BY `id` LIMIT 100$/,
    ).returnsRows(documentRow());

    const report = await manager.verify({ jobId: 'job-1' });

    db.assertComplete();
    expect(report.issues.map((issue) => issue.code)).toContain(
      'TEK_REFERENCE_MISMATCH',
    );
  });

  it('applies the exact destination MEK reference for rewrapMek targets', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDevice],
      keyService: fakeKeyService(
        new YdbEncryptionError('ENCRYPTION_KEY_DISABLED', 'x'),
      ),
    });
    const deviceId = '9a1b2c3d-4e5f-4a6b-8c7d-e8f9a0b1c2d3';
    const perEntityEnvelope = (mekVersion: string) =>
      encodeEnvelope({
        format: 'ydb-orm.envelope/v1',
        mode: 'per-entity',
        eek: {
          id: 'eek-1',
          version: '1',
          keyFormatId: 'ycforge.stub-raw-256:v1',
          wrappedKey: encodeBase64(new Uint8Array([1, 2, 3, 4])),
          wrapping: {
            kind: 'mek',
            reference: {
              providerId: 'acme.mek-mgr:v1',
              mekId: 'mek-1',
              mekVersion,
            },
          },
        },
        fields: {
          secret: {
            providerId: DATA_PROVIDER_ID,
            key: { kind: 'eek', eekId: 'eek-1', eekVersion: '1' },
          },
        },
      });
    const rewrapJob = (mekVersion: string) =>
      jobRow({
        kind: 'rewrapMek',
        target_ref: JSON.stringify({
          mekProviderId: 'acme.mek-mgr:v1',
          mekId: 'mek-1',
          mekVersion,
        }),
      });
    const devicePage =
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret` FROM `mgr_devices` ORDER BY `id` LIMIT 100$/;
    const jobSelect =
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/;

    db.expect(jobSelect).returnsRows(rewrapJob('3'));
    db.expect(devicePage).returnsRows({
      id: deviceId,
      secret: new Uint8Array([1, 2, 3]),
      _ydb_enc_scheme: 'per-entity',
      _ydb_envelope: perEntityEnvelope('1'),
    });
    const stale = await manager.verify({ jobId: 'job-1' });
    db.assertComplete();
    // Provider matches but the generation is the old one: the exact reference
    // is part of the public expectation, not just the provider id.
    expect(stale.issues.map((issue) => issue.code)).toContain(
      'MEK_REFERENCE_MISMATCH',
    );

    db.expect(jobSelect).returnsRows(rewrapJob('3'));
    db.expect(devicePage).returnsRows({
      id: deviceId,
      secret: new Uint8Array([1, 2, 3]),
      _ydb_enc_scheme: 'per-entity',
      _ydb_envelope: perEntityEnvelope('3'),
    });
    const current = await manager.verify({ jobId: 'job-1' });
    db.assertComplete();
    expect(current.issues.map((issue) => issue.code)).not.toContain(
      'MEK_REFERENCE_MISMATCH',
    );
  });

  it('rejects a rewrapMek target without the exact MEK reference', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDevice],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rewrapMek',
        target_ref: JSON.stringify({ mekProviderId: 'acme.mek-mgr:v1' }),
      }),
    );
    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /missing the exact destination MEK reference/,
    );
    db.assertComplete();
  });

  it('rejects a rotateTek target without tenant or generation', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateTek',
        target_ref: '{"keyspace":"mgr-org","mode":"full","tekId":"tek-1"}',
      }),
    );

    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /missing the target TEK generation/,
    );
    db.assertComplete();

    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateTek',
        target_ref: JSON.stringify({
          keyspace: 'mgr-org',
          mode: 'full',
          tekId: 'tek-1',
          tekVersion: '2',
        }),
      }),
    );
    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /missing the tenant identity/,
    );
    db.assertComplete();
  });

  it('applies the moveTenant destination as a tenant filter', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'moveTenant',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        keyspace: 'mgr-org',
        target_ref: JSON.stringify({
          tableName: 'mgr_documents',
          to: { name: 'mgr-org', primaryKeyValue: ORG_PK },
        }),
      }),
    );
    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` WHERE \(\(`orgId` = \$t0_0\)\) ORDER BY `id` LIMIT 100$/,
    ).returnsRows(documentRow({ _ydb_enc_scheme: null, _ydb_envelope: null }));

    const report = await manager.verify({ jobId: 'job-1' });

    db.assertComplete();
    expect(report.checkedRows).toBe(1);
    expect(report.unverifiedRows).toBe(1);
  });

  it('rejects a moveTenant target without destination tenants', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'moveTenant',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        target_ref: '{"tableName":"mgr_documents"}',
      }),
    );

    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /missing the destination tenant/,
    );
    db.assertComplete();
  });

  it('reports a missing rotateEek target row instead of a clean empty scan', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateEek',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        target_ref: `{"tableName":"mgr_documents","pk":${JSON.stringify(DOC_PK)}}`,
      }),
    );
    db.expect(VERIFY_ROW_PAGE).returnsRows();

    const report = await manager.verify({ jobId: 'job-1' });

    db.assertComplete();
    expect(report.complete).toBe(true);
    expect(report.checkedRows).toBe(0);
    expect(report.issues).toEqual([
      expect.objectContaining({ code: 'TARGET_ROW_MISSING' }),
    ]);
    expect(report.okRows).toBe(0);
  });

  it('redacts structural diagnostic text (stored scheme and parser errors)', async () => {
    const db = createScriptedExecutor();
    const sentinel = 'STRUCTURAL-SENTINEL-77';
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionError('ENCRYPTION_KEY_DISABLED', 'x'),
      ),
    });
    db.expect(VERIFY_PAGE).returnsRows(
      documentRow({ _ydb_enc_scheme: sentinel }),
    );
    const schemeReport = await manager.verify();
    expect(JSON.stringify(schemeReport)).not.toContain(sentinel);
    expect(schemeReport.issues.map((issue) => issue.code)).toContain(
      'SCHEME_MISMATCH',
    );

    const rawParserSentinel = new TextEncoder().encode(
      `{"format":"ydb-orm.envelope/v1","secret":"${sentinel}"`,
    );
    db.expect(VERIFY_PAGE).returnsRows(
      documentRow({ _ydb_envelope: rawParserSentinel }),
    );
    const parseReport = await manager.verify();
    db.assertComplete();
    expect(JSON.stringify(parseReport)).not.toContain(sentinel);
    expect(parseReport.issues.map((issue) => issue.code)).toContain(
      'ENVELOPE_PARSE_FAILED',
    );
  });

  it('never counts a row with an omitted finding as verified', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(() => Promise.resolve(new Uint8Array(32))),
    });
    const envelope = decodeEnvelope(documentEnvelopeBytes());
    for (let index = 0; index < 1001; index += 1) {
      envelope.fields[`extra${index}`] = {
        providerId: DATA_PROVIDER_ID,
        key: { kind: 'eek', eekId: 'eek-1', eekVersion: '1' },
      };
    }
    db.expect(VERIFY_PAGE).returnsRows(
      documentRow({ _ydb_envelope: encodeEnvelope(envelope) }),
    );

    const report = await manager.verify();

    db.assertComplete();
    expect(report.checkedRows).toBe(1);
    expect(report.okRows).toBe(0);
    expect(report.issues).toHaveLength(1000);
    expect(report.coverageLimitations).toContain(
      'Verification stopped recording issues after 1000; counters still reflect every scanned row.',
    );
  });

  it('scopes a rotateEek job to the target row', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionError('ENCRYPTION_KEY_DISABLED', 'x'),
      ),
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateEek',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        target_ref: `{"tableName":"mgr_documents","pk":${JSON.stringify(DOC_PK)}}`,
      }),
    );
    db.expect(VERIFY_ROW_PAGE).returnsRows(documentRow());

    await manager.verify({ jobId: 'job-1' });

    db.assertComplete();
    const page = db.calls.find((call) => VERIFY_ROW_PAGE.test(call.sql))!;
    expect(page.sql).toContain('`id` = $f0');
    expect(page.params.f0).toBeDefined();
  });

  it('treats an exact-PK verification as one page regardless of batchSize', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionError('ENCRYPTION_KEY_DISABLED', 'x'),
      ),
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateEek',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        target_ref: `{"tableName":"mgr_documents","pk":${JSON.stringify(DOC_PK)}}`,
      }),
    );
    db.expect(VERIFY_ROW_PAGE).returnsRows(documentRow());

    const report = await manager.verify({
      jobId: 'job-1',
      batchSize: 1,
      maxBatches: 1,
    });

    db.assertComplete();
    expect(report.complete).toBe(true);
    expect(report.checkpoint).toBeUndefined();
    expect(report.checkedRows).toBe(1);
    expect(
      report.issues.some((issue) => issue.code === 'TARGET_ROW_MISSING'),
    ).toBe(false);
  });

  it('rejects a verification filter that excludes the job target', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateEek',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        target_ref: `{"tableName":"mgr_documents","pk":${JSON.stringify(DOC_PK)}}`,
      }),
    );

    await expect(
      manager.verify({ jobId: 'job-1', entity: 'mgr_other' }),
    ).rejects.toThrow(/excluded by the verification filter/);
    db.assertComplete();
  });

  it('rejects a rotateTek target generation that is not a positive Int64', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateTek',
        target_ref: JSON.stringify({
          keyspace: 'mgr-org',
          mode: 'full',
          tekId: 'tek-1',
          tekVersion: '0',
          tenant: { name: 'mgr-org', primaryKeyValue: ORG_PK },
        }),
      }),
    );

    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /positive Int64 version/,
    );
    db.assertComplete();
  });

  it('rejects a rotateTek tenant of another keyspace', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument, ManagerLocalOrg],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'rotateTek',
        target_ref: JSON.stringify({
          keyspace: 'mgr-org',
          mode: 'full',
          tekId: 'tek-1',
          tekVersion: '2',
          tenant: { name: 'mgr-local', primaryKeyValue: ORG_PK },
        }),
      }),
    );

    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /does not match keyspace/,
    );
    db.assertComplete();
  });

  it('rejects a moveTenant destination of another keyspace', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument, ManagerLocalOrg],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(
      jobRow({
        kind: 'moveTenant',
        entity_name: 'ManagerDocument',
        table_name: 'mgr_documents',
        keyspace: 'mgr-org',
        target_ref: JSON.stringify({
          tableName: 'mgr_documents',
          to: { name: 'mgr-local', primaryKeyValue: ORG_PK },
        }),
      }),
    );

    await expect(manager.verify({ jobId: 'job-1' })).rejects.toThrow(
      /destination tenant keyspace/,
    );
    db.assertComplete();
  });

  it('fails closed on a malformed persisted job target', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(
      /^SELECT `job_id`, `kind`, `state`, .*WHERE job_id = \$job_id$/,
    ).returnsRows(jobRow({ kind: 'rotateTek', target_ref: '{not json' }));

    await expect(manager.verify({ jobId: 'job-1' })).rejects.toMatchObject({
      code: 'ENCRYPTION_JOB_STATE_INVALID',
    });
    db.assertComplete();
  });

  it('reports malformed envelopes without DML', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(VERIFY_PAGE).returnsRows(
      documentRow({ _ydb_envelope: new Uint8Array([1, 2, 3]) }),
    );

    const report = await manager.verify();

    db.assertComplete();
    expect(
      report.issues.some((issue) => issue.code === 'ENVELOPE_PARSE_FAILED'),
    ).toBe(true);
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
  });

  it('is bounded and resumable across tables', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument, ManagerLocalOrg],
    });
    // One page per call (maxBatches: 1); two legacy rows on the first page keep
    // the document table open.
    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` ORDER BY `id` LIMIT 2$/,
    ).returns([
      [
        documentRow({ _ydb_enc_scheme: null, _ydb_envelope: null }),
        documentRow({
          id: '5e9d0693-5aa5-4c21-a511-b4de4cf20961',
          _ydb_enc_scheme: null,
          _ydb_envelope: null,
        }),
      ],
    ]);
    const first = await manager.verify({ batchSize: 2, maxBatches: 1 });
    expect(first.complete).toBe(false);
    expect(first.checkpoint).toBeDefined();
    expect(first.unverifiedRows).toBe(2);

    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` WHERE \(\(`id` > \$pk0\)\) ORDER BY `id` LIMIT 2$/,
    ).returnsRows();
    const second = await manager.verify({
      batchSize: 2,
      maxBatches: 1,
      checkpoint: first.checkpoint!,
    });
    expect(second.complete).toBe(false);
    expect(second.checkpoint).toContain('mgr_local_orgs');

    db.expect(LOCAL_SCHEME_PAGE).returnsRows();
    const third = await manager.verify({
      batchSize: 2,
      maxBatches: 1,
      checkpoint: second.checkpoint!,
    });
    db.assertComplete();
    expect(third.complete).toBe(true);
    expect(third.checkedRows).toBe(0);
  });

  it('never issues DML while scanning registered tables', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(VERIFY_PAGE).returnsRows();

    await manager.verify();

    db.assertComplete();
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
  });
});
