import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { YdbEncryptionError } from '../src/index.js';
import type { YdbKeyService } from '../src/encryption/keys/key-service.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  INSERT_JOB,
  ManagerDocument,
  ORG_PK,
  createManagerHarness,
  documentRow,
  jobRow,
  tekStateRow,
  tekVersionRow,
} from './helpers/encryption-manager-harness.js';

const KEYS_SQL = /^SELECT `id`, `key_version`.* FROM `mgr_org_tenant_keys`/;
const COUNT_TOTAL = /^SELECT COUNT\(\*\) AS c FROM `mgr_documents`$/;
const COUNT_LEGACY =
  /^SELECT COUNT\(\*\) AS c FROM `mgr_documents` WHERE `_ydb_enc_scheme` IS NULL$/;
const COUNT_ENVELOPE =
  /^SELECT COUNT\(\*\) AS c FROM `mgr_documents` WHERE `_ydb_enc_scheme` IS NOT NULL$/;
const JOBS_SQL =
  /^SELECT `job_id`, `kind`, .* FROM `ydb_encryption_jobs` .*ORDER BY created_at DESC/;

const STRUCTURAL_SQL =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `orgId` FROM `mgr_documents` ORDER BY `id` LIMIT 100$/;
const DECRYPT_SQL =
  /^SELECT `id`, `secret`, `_ydb_enc_scheme`, `_ydb_envelope`, `orgId` FROM `mgr_documents` ORDER BY `id` LIMIT 100$/;

const READ_ONLY = /^(?:SELECT|DESCRIBE)\b/;

function fakeKeyService(error: YdbEncryptionError): YdbKeyService {
  return {
    unwrapEek: () => Promise.reject(error),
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

    // No DML/DDL and no key bytes in the report.
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
    expect(db.calls.some((call) => call.sql.includes('wrapped_key'))).toBe(
      false,
    );
    const json = JSON.stringify(status);
    expect(json).not.toContain('wrappedKey');
    expect(json).not.toContain('wrapped_key');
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
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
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
    expect(status.keyspaces[0].tekId).toBeUndefined();
  });

  it('applies job filters as read-only parameters', async () => {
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

    await manager.status({ state: 'pending', entity: 'mgr_documents' });

    db.assertComplete();
    const jobs = db.calls.find((call) => JOBS_SQL.test(call.sql))!;
    expect((jobs.params.state as { value?: unknown }).value).toBe('pending');
    expect((jobs.params.entity as { value?: unknown }).value).toBe(
      'mgr_documents',
    );
    expect(db.calls.some((call) => INSERT_JOB.test(call.sql))).toBe(false);
  });
});

describe('YdbEncryptionManager.verify (read-only)', () => {
  it('reports a disabled key without emitting plaintext', async () => {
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

    db.expect(STRUCTURAL_SQL).returnsRows(documentRow());
    db.expect(DECRYPT_SQL).returnsRows(documentRow());

    const report = await manager.verify();

    db.assertComplete();
    expect(report.checkedRows).toBe(1);
    expect(report.okRows).toBe(0);
    expect(report.issues).toEqual([
      {
        tableName: 'mgr_documents',
        pk: `["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]`,
        code: 'ENCRYPTION_KEY_DISABLED',
        detail: 'ENCRYPTION_KEY_DISABLED: TEK tek-1:1 is disabled',
      },
    ]);
    expect(report.coverageLimitations.length).toBeGreaterThan(0);
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
    // The ciphertext never leaves the reader: no plaintext-shaped value in the
    // report, and the decrypt projection is the only place it was read.
    expect(JSON.stringify(report)).not.toContain('secret-value');
    expect(db.calls.filter((call) => DECRYPT_SQL.test(call.sql))).toHaveLength(
      1,
    );
  });

  it('reports a provider failure as its own code', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
      keyService: fakeKeyService(
        new YdbEncryptionError(
          'ENCRYPTION_PROVIDER_NOT_REGISTERED',
          'provider "acme.data-gone:v1" is not registered',
        ),
      ),
    });
    db.expect(STRUCTURAL_SQL).returnsRows(documentRow());
    db.expect(DECRYPT_SQL).returnsRows(documentRow());

    const report = await manager.verify();

    db.assertComplete();
    expect(report.issues[0].code).toBe('ENCRYPTION_PROVIDER_NOT_REGISTERED');
    expect(report.issues[0].detail).toContain('acme.data-gone:v1');
  });

  it('applies the job target as a structural expectation', async () => {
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
        target_ref:
          '{"keyspace":"mgr-org","mode":"full","tekId":"tek-1","tekVersion":"2"}',
        table_name: 'mgr_documents',
      }),
    );
    db.expect(STRUCTURAL_SQL).returnsRows(documentRow());
    db.expect(DECRYPT_SQL).returnsRows();

    const report = await manager.verify({ jobId: 'job-1' });

    db.assertComplete();
    expect(report.issues.map((issue) => issue.code)).toContain(
      'TEK_REFERENCE_MISMATCH',
    );
    expect(report.okRows).toBe(0);
  });

  it('reports a malformed envelope and still issues no DML', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    db.expect(STRUCTURAL_SQL).returnsRows(
      documentRow({ _ydb_envelope: new Uint8Array([1, 2, 3]) }),
    );
    db.expect(DECRYPT_SQL).returnsRows(
      documentRow({ _ydb_envelope: new Uint8Array([1, 2, 3]) }),
    );

    const report = await manager.verify();

    db.assertComplete();
    expect(
      report.issues.some((issue) => issue.code === 'ENVELOPE_PARSE_FAILED'),
    ).toBe(true);
    expect(
      report.issues.some(
        (issue) => issue.code === 'ENCRYPTION_ENVELOPE_INVALID',
      ),
    ).toBe(true);
    expect(db.calls.every((call) => READ_ONLY.test(call.sql))).toBe(true);
  });
});
