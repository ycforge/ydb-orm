import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import {
  YdbKeyService,
  YdbTekKeyCache,
  YdbTekStore,
  buildEncryptionProviderRegistry,
} from '../src/index.js';
import type { YdbTenantDescriptor, YdbTenantIdentity } from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { abortedTransactionError } from './helpers/ydb-responses.js';
import {
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';

const TENANT_ID = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const TENANT_PK = `["pk:v1",[["id","Uuid","${TENANT_ID}"]]]`;

const ORG: YdbTenantDescriptor = {
  name: 'org',
  source: 'extended',
  keysTable: 'org_tenant_keys',
  primaryKey: [{ property: 'id', type: 'Uuid' }],
};

const IDENTITY: YdbTenantIdentity = {
  name: 'org',
  primaryKeyValue: TENANT_PK,
};

const NOW = new Date('2026-12-08T00:00:00.000Z');

function stateRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tek_id: 'tek-fixed',
    current_version: 1n,
    latest_version: 1n,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function versionRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    key_version: 1n,
    tek_id: 'tek-fixed',
    status: 'enabled',
    wrapped_key: new Uint8Array([9, 9, 9]),
    mek_provider_id: 'acme.mek:v1',
    mek_id: 'mek-org',
    mek_version: '1',
    data_provider_id: 'acme.data:v1',
    key_format_id: 'ycforge.raw-aes-256:v1',
    wrap_algorithm_id: 'stub.master',
    created_at: NOW,
    disabled_at: null,
    ...overrides,
  };
}

function createStore(
  options: { purger?: { purge: (reference: unknown) => number } } = {},
) {
  const db = createScriptedExecutor();
  const store = new YdbTekStore({
    executor: db.executor,
    master: new StubMasterKeyProvider('acme.mek:v1'),
    data: new StubDataCryptoProvider('acme.data:v1'),
    resolveDescriptor: (name) => {
      if (name !== ORG.name) throw new Error(`unexpected keyspace ${name}`);
      return ORG;
    },
    auditTableName: 'ydb_encryption_audit',
    generateId: () => 'tek-fixed',
    now: () => NOW,
    ...(options.purger ? { keyCache: options.purger } : {}),
  });
  return { db, store };
}

describe('YdbTekStore.ensureTenantKeyFamily (ENC-STORE-02)', () => {
  it('inserts state row 0 and version 1 in one serializable transaction', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();

    const state = await store.ensureTenantKeyFamily(ORG, IDENTITY);

    db.assertComplete();
    expect(state).toMatchObject({
      tekId: 'tek-fixed',
      currentVersion: 1,
      latestVersion: 1,
    });
    expect(db.transactionOptions).toEqual([
      { isolation: 'serializableReadWrite' },
    ]);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);

    const insert = db.calls.find((call) =>
      call.sql.startsWith('INSERT INTO `org_tenant_keys`'),
    )!;
    expect(insert.scope).toContain('trx');
    // Two rows, state first: key_version 0 has no key material (ENC-STORE-01).
    expect(insert.sql).toContain('($r0_id, $r0_key_version');
    expect(insert.sql).toContain('($r1_id, $r1_key_version');
    expect(
      (insert.params.r0_wrapped_key as { item?: unknown }).item,
    ).toBeNull();
    expect((insert.params.r0_status as { item?: unknown }).item).toBeNull();
    expect(insert.params.r1_status).toBeDefined();
    expect(insert.params.r1_wrapped_key).toBeDefined();
    expect(insert.params.r1_data_provider_id).toBeDefined();
    expect(insert.params.r1_key_format_id).toBeDefined();
  });

  it('returns the existing state without provider or write work', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    const state = await store.ensureTenantKeyFamily(ORG, IDENTITY);
    db.assertComplete();
    expect(state.currentVersion).toBe(1);
    expect(db.calls).toHaveLength(1);
    expect(db.transactionEvents).toHaveLength(0);
  });

  it('loses a concurrent creation race and reads the persisted winner', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .throws(abortedTransactionError());
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ tek_id: 'winner-tek' }),
    );

    const state = await store.ensureTenantKeyFamily(ORG, IDENTITY);

    db.assertComplete();
    expect(state.tekId).toBe('winner-tek');
    expect(state.currentVersion).toBe(1);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });
});

describe('YdbTekStore exact reads', () => {
  it('reads the state row or returns null', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    await expect(store.getStateRow(ORG, IDENTITY)).resolves.toBeNull();
    db.assertComplete();
  });

  it('returns the exact enabled TEK version', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow(),
    );
    const row = await store.getTekExact({
      tenantName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: 'tek-fixed',
      tekVersion: '1',
    });
    db.assertComplete();
    expect(row).toMatchObject({
      tekId: 'tek-fixed',
      version: 1,
      status: 'enabled',
      dataProviderId: 'acme.data:v1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
    });
  });

  it('fails ENCRYPTION_KEY_NOT_FOUND for a missing exact version', async () => {
    const { db, store } = createStore();
    db.expect(
      /SELECT `key_version`, tek_id, status, wrapped_key/,
    ).returnsRows();
    await expect(
      store.getTekExact({
        tenantName: 'org',
        tenantPrimaryKeyValue: TENANT_PK,
        tekId: 'tek-fixed',
        tekVersion: '1',
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);
    db.assertComplete();
  });

  it('fails ENCRYPTION_KEY_DISABLED for a disabled exact version', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ status: 'disabled', disabled_at: NOW }),
    );
    await expect(
      store.getTekExact({
        tenantName: 'org',
        tenantPrimaryKeyValue: TENANT_PK,
        tekId: 'tek-fixed',
        tekVersion: '1',
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_DISABLED/);
    db.assertComplete();
  });
});

describe('YdbTekStore rotation (ENC-STORE-03)', () => {
  it('claims a new version and CAS-switches current in one transaction', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ current_version: 1n, latest_version: 1n }),
    );
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows({
        current_version: 2n,
      });

    const state = await store.rotateTekFamily(ORG, IDENTITY);

    db.assertComplete();
    expect(state).toMatchObject({ currentVersion: 2, latestVersion: 2 });
    const insert = db.calls.find((call) =>
      call.sql.startsWith('INSERT INTO `org_tenant_keys`'),
    )!;
    expect(insert.params.r0_key_version).toBeDefined();
    const update = db.calls.find((call) =>
      call.sql.startsWith('UPDATE `org_tenant_keys`'),
    )!;
    expect(update.sql).toContain('current_version = $new_version');
    expect(update.sql).toContain('latest_version = $new_version');
    expect(update.sql).toContain('current_version = $expected');
    expect(update.sql).toContain('RETURNING current_version');
    expect(update.params.expected).toBeDefined();
    expect(update.params.new_version).toBeDefined();
  });

  it('fails ENCRYPTION_ROTATION_CONFLICT when the CAS updates no row', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();

    await expect(store.rotateTekFamily(ORG, IDENTITY)).rejects.toThrow(
      /ENCRYPTION_ROTATION_CONFLICT/,
    );
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });

  it('fails ENCRYPTION_KEY_NOT_FOUND when the family does not exist', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    await expect(store.rotateTekFamily(ORG, IDENTITY)).rejects.toThrow(
      /ENCRYPTION_KEY_NOT_FOUND/,
    );
    db.assertComplete();
  });
});

describe('YdbTekStore lifecycle', () => {
  it('disables a version, writes audit and purges the local cache', async () => {
    const purge = jest.fn((_reference: unknown) => 1);
    const { db, store } = createStore({ purger: { purge } });
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows({
        tek_id: 'tek-fixed',
      });
    db.expect(/INSERT INTO `ydb_encryption_audit`/)
      .inTransaction()
      .returnsRows();

    await store.disableTek({
      descriptor: ORG,
      tenantIdentity: IDENTITY,
      tekId: 'tek-fixed',
      tekVersion: '1',
      actor: 'cli:encryption:tek:disable',
    });

    db.assertComplete();
    const update = db.calls.find((call) =>
      call.sql.startsWith('UPDATE `org_tenant_keys`'),
    )!;
    expect(update.sql).toContain('SET status = $status');
    expect(update.sql).toContain('disabled_at');
    expect(update.sql).not.toContain('current_version');
    expect(purge).toHaveBeenCalledWith({
      tenantName: 'org',
      tenantPkValue: TENANT_PK,
      tekId: 'tek-fixed',
      tekVersion: '1',
    });
  });

  it('enables an old version without touching current', async () => {
    const { db, store } = createStore();
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows({
        tek_id: 'tek-fixed',
      });
    db.expect(/INSERT INTO `ydb_encryption_audit`/)
      .inTransaction()
      .returnsRows();
    await store.enableTek({
      descriptor: ORG,
      tenantIdentity: IDENTITY,
      tekId: 'tek-fixed',
      tekVersion: '1',
    });
    db.assertComplete();
    const update = db.calls.find((call) =>
      call.sql.startsWith('UPDATE `org_tenant_keys`'),
    )!;
    expect(update.params.status).toBeDefined();
    expect(update.sql).not.toContain('current_version');
  });

  it('destroys a disabled non-current version preserving latest_version', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ current_version: 2n, latest_version: 2n }),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ status: 'disabled', disabled_at: NOW }),
    );
    db.expect(/DELETE FROM `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ydb_encryption_audit`/)
      .inTransaction()
      .returnsRows();

    const result = await store.destroyTek({
      descriptor: ORG,
      tenantIdentity: IDENTITY,
      tekId: 'tek-fixed',
      tekVersion: '1',
      force: true,
      assertNoReferences: () => Promise.resolve(0),
    });

    db.assertComplete();
    expect(result).toMatchObject({
      destroyed: true,
      referencesScanned: 0,
      latestVersionPreserved: '2',
    });
    expect(db.calls.some((call) => call.sql.includes('latest_version ='))).toBe(
      false,
    );
  });

  it('refuses to destroy the current version', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ current_version: 1n, latest_version: 1n }),
    );
    await expect(
      store.destroyTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '1',
        force: true,
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_REFERENCED/);
    db.assertComplete();
  });

  it('refuses to destroy an enabled version even with force', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ current_version: 2n, latest_version: 2n }),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ status: 'enabled' }),
    );
    await expect(
      store.destroyTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '1',
        force: true,
      }),
    ).rejects.toThrow(/must be disabled before destruction/);
    db.assertComplete();
  });
});

describe('YdbKeyService (contract F.2)', () => {
  const reference = {
    providerId: 'acme.data:v1',
    tenantName: 'org',
    tenantPrimaryKeyValue: TENANT_PK,
    tekId: 'tek-fixed',
    tekVersion: '1',
  };

  async function createService() {
    const db = createScriptedExecutor();
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const data = new StubDataCryptoProvider('acme.data:v1');
    const wrapped = await master.wrapKey({
      keyMaterial: new Uint8Array([1, 2, 3]),
      purpose: 'tek',
      child: { purpose: 'tek', tekId: 'tek-fixed', tekVersion: '1' },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      dataProviderId: 'acme.data:v1',
      keyFormatId: 'ycforge.raw-aes-256:v1',
      aad: 'aad',
    });
    const cache = new YdbTekKeyCache();
    const store = new YdbTekStore({
      executor: db.executor,
      master,
      data,
      resolveDescriptor: () => ORG,
      auditTableName: 'ydb_encryption_audit',
      generateId: () => 'tek-fixed',
      now: () => NOW,
    });
    const registry = buildEncryptionProviderRegistry({
      mode: 'full',
      master: { readProviders: [master], writeProvider: master },
      data: { readProviders: [data], writeProvider: data },
    });
    const service = new YdbKeyService({
      scopeName: 'scope-a',
      store,
      cache,
      registry,
    });
    return { db, service, cache, master, wrappedKey: wrapped.wrappedKey };
  }

  it('resolves exact TEK material once and then serves it from the cache', async () => {
    const { db, service, master, wrappedKey } = await createService();
    const unwrap = jest.spyOn(master, 'unwrapKey');
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ wrapped_key: wrappedKey }),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ wrapped_key: wrappedKey }),
    );
    const first = await service.tekMaterialExact(reference);
    const second = await service.tekMaterialExact(reference);
    db.assertComplete();
    expect(Array.from(first)).toEqual([1, 2, 3]);
    expect(second).toBe(first);
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it('creates a missing family on the write path and resolves the current TEK', async () => {
    const { db, service, wrappedKey } = await createService();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ wrapped_key: wrappedKey }),
    );
    const material = await service.currentTekMaterial(ORG, IDENTITY);
    db.assertComplete();
    expect(material).toBeInstanceOf(Uint8Array);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
  });

  it('fails ENCRYPTION_CURRENT_KEY_DISABLED when the current version is disabled', async () => {
    const { db, service } = await createService();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ status: 'disabled', disabled_at: NOW }),
    );
    await expect(service.currentTekMaterial(ORG, IDENTITY)).rejects.toThrow(
      /ENCRYPTION_CURRENT_KEY_DISABLED/,
    );
    db.assertComplete();
  });

  it('fails ENCRYPTION_PROVIDER_NOT_REGISTERED for an unknown MEK provider', async () => {
    const db = createScriptedExecutor();
    const store = new YdbTekStore({
      executor: db.executor,
      master: new StubMasterKeyProvider('acme.mek:v1'),
      data: new StubDataCryptoProvider('acme.data:v1'),
      resolveDescriptor: () => ORG,
      generateId: () => 'tek-fixed',
      now: () => NOW,
    });
    const registry = buildEncryptionProviderRegistry({
      mode: 'legacy',
    } as never);
    const service = new YdbKeyService({
      scopeName: 'scope-a',
      store,
      cache: new YdbTekKeyCache(),
      registry,
    });
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow(),
    );
    await expect(service.tekMaterialExact(reference)).rejects.toThrow(
      /ENCRYPTION_PROVIDER_NOT_REGISTERED/,
    );
    db.assertComplete();
  });
});
