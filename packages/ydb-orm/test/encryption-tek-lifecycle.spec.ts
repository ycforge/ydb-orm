import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  INSERT_AUDIT,
  JOB_STATE_SCAN,
  ManagerDocument,
  ORG_PK,
  STATE_SELECT,
  createManagerHarness,
  documentRow,
  jobRow,
  tekStateRow,
  tekVersionRow,
} from './helpers/encryption-manager-harness.js';

const VERSION_SELECT = /^SELECT `key_version`, tek_id, status, wrapped_key/;
const ENTITY_SCAN =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope` FROM `mgr_documents` ORDER BY `id` LIMIT 1000$/;
const SET_STATUS =
  /^UPDATE `mgr_org_tenant_keys` SET status = \$status, disabled_at = \$disabled_at/;
const STATUS_CLASSIFY =
  /^SELECT status FROM `mgr_org_tenant_keys` WHERE `id` = \$p0/;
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

function scriptDestroyChecks(
  db: ReturnType<typeof createScriptedExecutor>,
  options: { entityRows?: Record<string, unknown>[] } = {},
): void {
  // The reference/job proof runs inside the deleting serializable transaction.
  db.expect(DESTROY_STATE_SELECT)
    .inTransaction()
    .returnsRows({ current_version: 2n, latest_version: 2n });
  db.expect(ENTITY_SCAN)
    .inTransaction()
    .returnsRows(...(options.entityRows ?? []));
  db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
  db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
  db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
}

describe('YdbEncryptionManager.disableTek / enableTek', () => {
  it('disables a version without promoting another one and purges the cache', async () => {
    const db = createScriptedExecutor();
    const { manager, runtime } = createManagerHarness({ db });
    const purge = jest.spyOn(runtime.keyCache, 'purge');

    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(tekVersionRow({ status: 'enabled' }));
    db.expect(SET_STATUS).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    await manager.disableTek(REFERENCE);

    db.assertComplete();
    const update = db.calls.find((call) => SET_STATUS.test(call.sql))!;
    expect(update.sql).not.toContain('current_version');
    expect(update.sql).not.toContain('latest_version');
    expect(update.sql).toContain('status = $expected_status');
    expect((update.params.status as { value?: unknown }).value).toBe(
      'disabled',
    );
    expect((update.params.expected_status as { value?: unknown }).value).toBe(
      'enabled',
    );
    expect(
      typeof (update.params.disabled_at as { value?: unknown }).value,
    ).toBe('bigint');
    const audit = db.calls.find((call) => INSERT_AUDIT.test(call.sql))!;
    expect((audit.params.operation as { value?: unknown }).value).toBe(
      'tek.disable',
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

    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(
        tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
      );
    db.expect(SET_STATUS).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    await manager.enableTek(REFERENCE);

    db.assertComplete();
    const update = db.calls.find((call) => SET_STATUS.test(call.sql))!;
    expect((update.params.status as { value?: unknown }).value).toBe('enabled');
    expect(update.sql).not.toContain('current_version');
    expect((update.params.expected_status as { value?: unknown }).value).toBe(
      'disabled',
    );
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('is an idempotent no-op when the version is already in the target state', async () => {
    const db = createScriptedExecutor();
    const { manager, runtime } = createManagerHarness({ db });
    const purge = jest.spyOn(runtime.keyCache, 'purge');

    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(
        tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
      );

    await manager.disableTek(REFERENCE);

    db.assertComplete();
    expect(purge).not.toHaveBeenCalled();
    expect(db.calls).toHaveLength(1);
  });

  it('fails with a conflict when the expected-status CAS does not match', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });

    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(tekVersionRow({ status: 'enabled' }));
    db.expect(SET_STATUS).inTransaction().returnsRows();
    db.expect(STATUS_CLASSIFY)
      .inTransaction()
      .returnsRows({ status: 'enabled' });

    await expect(manager.disableTek(REFERENCE)).rejects.toMatchObject({
      code: 'ENCRYPTION_ROTATION_CONFLICT',
    });
    db.assertComplete();
    expect(db.calls.some((call) => INSERT_AUDIT.test(call.sql))).toBe(false);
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

  it('rejects a reference that appears inside the deleting transaction (race window)', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    // The proof is collected as a read of the deleting tx: a reference
    // committed after the preflight scan is still observed and aborts.
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(ENTITY_SCAN).inTransaction().returnsRows(documentRow());

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_REFERENCED' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });

  it('blocks on an unscoped rewrapMek job that may cover the keyspace', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(ENTITY_SCAN).inTransaction().returnsRows();
    db.expect(JOB_STATE_SCAN)
      .inTransaction()
      .returnsRows(
        jobRow({
          kind: 'rewrapMek',
          keyspace: null,
          strategy: null,
          target_ref: '{}',
        }),
      );

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_REFERENCED' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('ignores a rewrapMek job that excludes the keyspace', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(ENTITY_SCAN).inTransaction().returnsRows();
    db.expect(JOB_STATE_SCAN)
      .inTransaction()
      .returnsRows(
        jobRow({
          job_id: 'other-job',
          kind: 'rewrapMek',
          keyspace: null,
          strategy: null,
          target_ref: '{"keyspaces":["other"]}',
        }),
      );
    db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
    db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
    db.expect(DELETE_TEK).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await manager.destroyTek({ ...REFERENCE, force: true });

    db.assertComplete();
    expect(result.referencesScanned).toBe(0);
  });

  it('destroys a disabled non-current version and preserves latest_version', async () => {
    const db = createScriptedExecutor();
    const { manager, runtime } = createManagerHarness({ db });
    const purge = jest.spyOn(runtime.keyCache, 'purge');

    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    scriptDestroyChecks(db);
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

    const jobs = db.calls.filter((call) => JOB_STATE_SCAN.test(call.sql));
    expect(
      jobs.map((call) => (call.params.state as { value?: unknown }).value),
    ).toEqual(['pending', 'running', 'failed']);
    expect(jobs.every((call) => call.scope.includes('trx'))).toBe(true);
    const scan = db.calls.find((call) => ENTITY_SCAN.test(call.sql))!;
    expect(scan.scope).toContain('trx');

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

  it('fails closed on an unreadable envelope during the in-transaction scan', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(ENTITY_SCAN)
      .inTransaction()
      .returnsRows(documentRow({ _ydb_envelope: new Uint8Array([1, 2, 3]) }));

    await expect(
      manager.destroyTek({ ...REFERENCE, force: true }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ENVELOPE_INVALID' });
    db.assertComplete();
    expect(db.calls.some((call) => DELETE_TEK.test(call.sql))).toBe(false);
  });

  it('runs the proof inside the transaction even without registered tables', async () => {
    const db = createScriptedExecutor();
    const { manager } = createManagerHarness({ db, entities: [] });
    db.expect(STATE_SELECT).returnsRows(tekStateRow());
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ status: 'disabled', disabled_at: new Date(0) }),
    );
    db.expect(DESTROY_STATE_SELECT)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
    db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
    db.expect(JOB_STATE_SCAN).inTransaction().returnsRows();
    db.expect(DELETE_TEK).inTransaction().returnsRows({ tek_id: 'tek-1' });
    db.expect(INSERT_AUDIT).inTransaction().returnsRows();

    const result = await manager.destroyTek({ ...REFERENCE, force: true });

    db.assertComplete();
    expect(result.referencesScanned).toBe(0);
    expect(ManagerDocument).toBeDefined();
  });
});
