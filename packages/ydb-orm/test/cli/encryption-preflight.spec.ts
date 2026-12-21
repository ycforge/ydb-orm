import 'reflect-metadata';
import {
  createDestroyPreflight,
  createKeyspaceFamilyLoader,
} from '../../src/cli/encryption-preflight.js';
import { createScriptedExecutor } from '../helpers/ydb-mock.js';
import {
  ORG_PK,
  createManagerHarness,
  documentRow,
  ManagerDocument,
} from '../helpers/encryption-manager-harness.js';

const TENANT = { name: 'mgr-org', primaryKeyValue: ORG_PK };

describe('createKeyspaceFamilyLoader (targeted read)', () => {
  it('reads one tenant family by canonical tenant PK', async () => {
    const db = createScriptedExecutor();
    const { runtime } = createManagerHarness({ db });
    db.expect(/FROM `mgr_org_tenant_keys`/).returnsRows({
      tek_id: 'tek-1',
      current_version: 3n,
      latest_version: 3n,
    });
    db.expect(/FROM `mgr_org_tenant_keys`/).returnsRows(
      { key_version: 1n, status: 'disabled', tek_id: 'tek-1' },
      { key_version: 3n, status: 'enabled', tek_id: 'tek-1' },
    );

    const family = await createKeyspaceFamilyLoader({
      runtime,
      executor: db.executor,
    })({ keyspace: 'mgr-org', tenant: TENANT });

    db.assertComplete();
    expect(family).toEqual({
      tekId: 'tek-1',
      currentVersion: '3',
      latestVersion: '3',
      versions: [
        { version: '1', status: 'disabled', tekId: 'tek-1' },
        { version: '3', status: 'enabled', tekId: 'tek-1' },
      ],
    });
    // The exact tenant PK is bound as a parameter, never selected by pagination.
    expect(db.calls[0].params).toHaveProperty('p0');
    expect(db.calls[0].sql).toContain('`key_version` = $state_version');
  });

  it('filters the version scan by the requested tek_id', async () => {
    const db = createScriptedExecutor();
    const { runtime } = createManagerHarness({ db });
    db.expect(/FROM `mgr_org_tenant_keys`/).returnsRows({
      tek_id: 'tek-1',
      current_version: 3n,
      latest_version: 3n,
    });
    db.expect(/FROM `mgr_org_tenant_keys`/).returnsRows();

    const family = await createKeyspaceFamilyLoader({
      runtime,
      executor: db.executor,
    })({ keyspace: 'mgr-org', tenant: TENANT, tekId: 'tek-9' });

    db.assertComplete();
    expect(family?.tekId).toBe('tek-9');
    expect(family?.versions).toEqual([]);
    expect(db.calls[1].params.tek_id).toMatchObject({ value: 'tek-9' });
  });

  it('returns undefined when the tenant has no state row', async () => {
    const db = createScriptedExecutor();
    const { runtime } = createManagerHarness({ db });
    db.expect(/FROM `mgr_org_tenant_keys`/).returnsRows();

    const family = await createKeyspaceFamilyLoader({
      runtime,
      executor: db.executor,
    })({ keyspace: 'mgr-org', tenant: TENANT });

    db.assertComplete();
    expect(family).toBeUndefined();
  });
});

describe('createDestroyPreflight', () => {
  function env(db: ReturnType<typeof createScriptedExecutor>) {
    const { runtime } = createManagerHarness({
      db,
      entities: [ManagerDocument],
    });
    return {
      runtime,
      executor: db.executor,
      entities: [ManagerDocument],
    };
  }

  it('scans dependent envelopes and unfinished jobs (read-only)', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `mgr_documents`/).returns([]);
    db.expect(/FROM `ydb_encryption_jobs`/).returns([]);
    db.expect(/FROM `ydb_encryption_jobs`/).returns([]);
    db.expect(/FROM `ydb_encryption_jobs`/).returns([]);

    const proof = await createDestroyPreflight(env(db))({
      keyspace: 'mgr-org',
      tenant: TENANT,
      tekId: 'tek-1',
      tekVersion: '1',
    });

    db.assertComplete();
    expect(proof).toEqual({
      referencesScanned: 0,
      tablesScanned: ['mgr_documents'],
      unfinishedJobs: 0,
    });
    for (const call of db.calls) {
      expect(call.sql).not.toMatch(/\b(DELETE|INSERT|UPDATE|UPSERT|CREATE)\b/i);
    }
  });

  it('rejects a live envelope reference', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `mgr_documents`/).returnsRows(documentRow());

    await expect(
      createDestroyPreflight(env(db))({
        keyspace: 'mgr-org',
        tenant: TENANT,
        tekId: 'tek-1',
        tekVersion: '1',
      }),
    ).rejects.toThrow(/is referenced by row/);
    db.assertComplete();
  });

  it('rejects an unfinished job that may touch the keyspace', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `mgr_documents`/).returns([]);
    db.expect(/FROM `ydb_encryption_jobs`/).returnsRows({
      job_id: 'job-1',
      kind: 'rotateTek',
      state: 'pending',
      keyspace: 'mgr-org',
      entity_name: null,
      table_name: null,
      target_ref: null,
    });

    await expect(
      createDestroyPreflight(env(db))({
        keyspace: 'mgr-org',
        tenant: TENANT,
        tekId: 'tek-1',
        tekVersion: '1',
      }),
    ).rejects.toThrow(/unfinished pending job/);
    db.assertComplete();
  });

  it('fails closed on an unreadable envelope', async () => {
    const db = createScriptedExecutor();
    db.expect(/FROM `mgr_documents`/).returnsRows(
      documentRow({
        _ydb_enc_scheme: 'full',
        _ydb_envelope: new Uint8Array([1, 2, 3]),
      }),
    );

    await expect(
      createDestroyPreflight(env(db))({
        keyspace: 'mgr-org',
        tenant: TENANT,
        tekId: 'tek-1',
        tekVersion: '1',
      }),
    ).rejects.toThrow(/unreadable envelope/);
    db.assertComplete();
  });
});
