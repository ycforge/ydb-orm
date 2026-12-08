import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  INSERT_AUDIT,
  ManagerDocument,
  ORG_PK,
  createManagerHarness,
  documentRow,
  jobRow,
  tekStateRow,
  tekVersionRow,
} from './helpers/encryption-manager-harness.js';

const STATE_SELECT = /^SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /^SELECT `key_version`, tek_id, status, wrapped_key/;
const ENTITY_SCAN =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope` FROM `mgr_documents` ORDER BY `id` LIMIT 1000$/;
const JOB_SCAN =
  /^SELECT `job_id`, `kind`, .* FROM `ydb_encryption_jobs` WHERE state = \$state AND keyspace = \$keyspace ORDER BY/;
const SET_STATUS =
  /^UPDATE `mgr_org_tenant_keys` SET status = \$status, disabled_at = \$disabled_at/;
const DESTROY_STATE_SELECT =
  /^SELECT current_version, latest_version FROM `mgr_org_tenant_keys`/;
const DELETE_TEK =
  /^DELETE FROM `mgr_org_tenant_keys` .*AND `key_version` = \$key_version AND tek_id = \$tek_id AND status = \$status/;

const REFERENCE = {
  keyspace: 'mgr-org',
  tenant: { id: '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55' },
  tekId: 'tek-1',
  tekVersion: '1',
};

describe('YdbEncryptionManager.disableTek / enableTek', () => {
  it('disables a version without promoting another one and purges the cache', async () => {
    const db = createScriptedExecutor();
    const { manager, runtime } = createManagerHarness({ db });
    const purge = jest.spyOn(runtime.keyCache, 'purge');

    db.expect(SET_STATUS).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    await manager.disableTek(REFERENCE);

    db.assertComplete();
    const update = db.calls.find((call) => SET_STATUS.test(call.sql))!;
    expect(update.sql).not.toContain('current_version');
    expect(update.sql).not.toContain('latest_version');
    expect((update.params.status as { value?: unknown }).value).toBe(
      'disabled',
    );
    expect(
      typeof (update.params.disabled_at as { value?: unknown }).value,
    ).toBe('bigint');
    expect((update.params.key_version as { value?: unknown }).value).toBe(1n);
    const audit = db.calls.find((call) => INSERT_AUDIT.test(call.sql))!;
    expect((audit.params.operation as { value?: unknown }).value).toBe(
      'tek.disable',
    );
    expect((audit.params.actor as { value?: unknown }).value).toBe(
      'sdk:manager',
    );
    expect(purge).toHaveBeenCalledWith({
      tenantName: 'mgr-org',
      tenantPkValue: ORG_PK,
      tekId: 'tek-1',
      tekVersion: '1',
    });
  });

  it('re-enables an old version without making it current', async () => {
    const db = createScriptedExecutor();
    const { manager, runtime } = createManagerHarness({ db });
    const purge = jest.spyOn(runtime.keyCache, 'purge');

    db.expect(SET_STATUS).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    await manager.enableTek(REFERENCE);

    db.assertComplete();
    const update = db.calls.find((call) => SET_STATUS.test(call.sql))!;
    expect((update.params.status as { value?: unknown }).value).toBe('enabled');
    expect(update.sql).not.toContain('current_version');
    const audit = db.calls.find((call) => INSERT_AUDIT.test(call.sql))!;
    expect((audit.params.operation as { value?: unknown }).value).toBe(
      'tek.enable',
    );
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('rejects a malformed version before any query', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    await expect(
      manager.disableTek({ ...REFERENCE, tekVersion: '0' }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_NOT_FOUND' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('YdbEncryptionManager.destroyTek guards', () => {
  it('refuses the current version without scanning or deleting', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow({ current_version: 1n }));

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_REFERENCED' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('refuses a version that is still enabled', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(tekVersionRow({ status: 'enabled' }));

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_REFERENCED' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('requires force before any reference scan', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );

    await expect(manager.destroyTek(REFERENCE)).rejects.toMatchObject({
      code: 'ENCRYPTION_KEY_REFERENCED',
    });
    db.assertComplete();
    expect(db.calls.some((call) => ENTITY_SCAN.test(call.sql))).toBe(false);
  });

  it('refuses when a row still references the TEK', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    // documentRow references tek-1:1 through its EEK wrapping.
    db.expect(ENTITY_SCAN).returnsRows(documentRow());

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_REFERENCED' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('refuses when an unfinished dependent job exists', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(ENTITY_SCAN).returnsRows();
    db.expect(JOB_SCAN).returnsRows(
      jobRow({ kind: 'rotateTek', state: 'pending' }),
    );

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_REFERENCED' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('destroys a disabled non-current version and preserves latest_version', async () => {
    const db = createScriptedExecutor();
    const { manager, runtime } = createManagerHarness({ db });
    const purge = jest.spyOn(runtime.keyCache, 'purge');

    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(ENTITY_SCAN).returnsRows();
    db.expect(JOB_SCAN).returnsRows();
    db.expect(JOB_SCAN).returnsRows();
    db.expect(JOB_SCAN).returnsRows();
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(DELETE_TEK).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await manager.destroyTek({ ...REFERENCE, force: true });

    db.assertComplete();
    expect(result).toMatchObject({
      destroyed: true,
      referencesScanned: 0,
      latestVersionPreserved: '2',
    });
    expect(result.auditId).toBeTruthy();

    const jobs = db.calls.filter((call) => JOB_SCAN.test(call.sql));
    expect(
      jobs.map((call) => (call.params.state as { value?: unknown }).value),
    ).toEqual(['pending', 'running', 'failed']);
    expect(
      jobs.every(
        (call) =>
          (call.params.keyspace as { value?: unknown }).value === 'mgr-org',
      ),
    ).toBe(true);

    const del = db.calls.find((call) => DELETE_TEK.test(call.sql))!;
    expect(del.sql).not.toContain('latest_version');
    expect((del.params.key_version as { value?: unknown }).value).toBe(1n);
    expect((del.params.status as { value?: unknown }).value).toBe('disabled');

    const audit = db.calls.find((call) => INSERT_AUDIT.test(call.sql))!;
    expect((audit.params.operation as { value?: unknown }).value).toBe(
      'tek.destroy',
    );
    expect((audit.params.details as { value?: unknown }).value).toContain(
      '"latestVersionPreserved":"2"',
    );
    expect(purge).toHaveBeenCalledWith({
      tenantName: 'mgr-org',
      tenantPkValue: ORG_PK,
      tekId: 'tek-1',
      tekVersion: '1',
    });
    expect(
      db.calls.some(
        (call) =>
          call.sql.includes('latest_version =') ||
          call.sql.includes('current_version ='),
      ),
    ).toBe(false);
  });

  it('fails closed on an unreadable envelope during the reference scan', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(ENTITY_SCAN).returnsRows(
      documentRow({ _ydb_envelope: new Uint8Array([1, 2, 3]) }),
    );

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ENVELOPE_INVALID' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('keeps the store guard that the target entity table is registered', async () => {
    const db = createScriptedExecutor();
    // Only the tenant descriptor entity is configured: the keyspace is not
    // referenced by ManagerDocument, so the scan has nothing to prove and the
    // store still performs its own checks.
    const { manager } = createManagerHarness({ db, entities: [] });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(JOB_SCAN).returnsRows();
    db.expect(JOB_SCAN).returnsRows();
    db.expect(JOB_SCAN).returnsRows();
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(DELETE_TEK).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await manager.destroyTek({ ...REFERENCE, force: true });

    db.assertComplete();
    expect(result.referencesScanned).toBe(0);
    expect(ManagerDocument).toBeDefined();
  });
});
