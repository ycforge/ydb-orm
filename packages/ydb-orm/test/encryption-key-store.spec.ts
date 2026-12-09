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
import {
  abortedTransactionError,
  commitError,
  unavailableError,
} from './helpers/ydb-responses.js';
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
      currentVersion: '1',
      latestVersion: '1',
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
    expect(state.currentVersion).toBe('1');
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
    expect(state.currentVersion).toBe('1');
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
      version: '1',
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
    expect(state).toMatchObject({ currentVersion: '2', latestVersion: '2' });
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
    expect(update.sql).toContain('tek_id = $tek_id');
    expect(update.sql).not.toContain('current_version');
    expect(update.params.tek_id).toBeDefined();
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
    expect(update.sql).toContain('tek_id = $tek_id');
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
    db.expect(/SELECT current_version, latest_version/)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(/DELETE FROM `org_tenant_keys`/)
      .inTransaction()
      .returnsRows({ tek_id: 'tek-fixed' });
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
    const deletion = db.calls.find((call) =>
      call.sql.startsWith('DELETE FROM `org_tenant_keys`'),
    )!;
    expect(deletion.sql).toContain('tek_id = $tek_id');
    expect(deletion.sql).toContain('status = $status');
    expect(deletion.params.tek_id).toBeDefined();
    expect(deletion.params.status).toBeDefined();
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
    expect(Array.from(second)).toEqual([1, 2, 3]);
    expect(second).not.toBe(first);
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

describe('YdbTekStore typed tenant keys and lifecycle guards', () => {
  const COMPOSITE: YdbTenantDescriptor = {
    name: 'region',
    source: 'extended',
    keysTable: 'region_tenant_keys',
    primaryKey: [
      { property: 'id', type: 'Uuid' },
      { property: 'shard', type: 'Int32' },
      { property: 'token', type: 'Bytes' },
    ],
  };
  const COMPOSITE_PK =
    `["pk:v1",[["id","Uuid","${TENANT_ID}"],["shard","Int32","7"],` +
    '["token","Bytes","AQID"]]]';
  const COMPOSITE_IDENTITY: YdbTenantIdentity = {
    name: 'region',
    primaryKeyValue: COMPOSITE_PK,
  };

  function compositeStore() {
    const db = createScriptedExecutor();
    const store = new YdbTekStore({
      executor: db.executor,
      master: new StubMasterKeyProvider('acme.mek:v1'),
      data: new StubDataCryptoProvider('acme.data:v1'),
      resolveDescriptor: () => COMPOSITE,
      generateId: () => 'tek-fixed',
      now: () => NOW,
    });
    return { db, store };
  }

  it('binds decoded typed tenant PK values (Uuid + Int32 + Bytes)', async () => {
    const { db, store } = compositeStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    await store.getStateRow(COMPOSITE, COMPOSITE_IDENTITY);
    db.assertComplete();
    const params = db.calls[0].params as Record<
      string,
      { value?: unknown; constructor: { name: string } }
    >;
    expect(params.p0.constructor.name).toBe('Uuid');
    expect(params.p1.constructor.name).toBe('Int32');
    expect(params.p1.value).toBe(7);
    expect(params.p2.constructor.name).toBe('Bytes');
    expect(params.p2.value).toBeInstanceOf(Uint8Array);
    expect(Array.from(params.p2.value as Uint8Array)).toEqual([1, 2, 3]);
  });

  it.each([
    [
      'extra tuple item',
      `["pk:v1",[["id","Uuid","${TENANT_ID}"],["extra","Utf8","x"]]]`,
    ],
    [
      'extra outer array item',
      `["pk:v1",[["id","Uuid","${TENANT_ID}"]],"extra"]`,
    ],
    [
      'whitespace-pretty tuple',
      JSON.stringify(['pk:v1', [['id', 'Uuid', TENANT_ID]]], null, 2),
    ],
  ])(
    'rejects a noncanonical complete tuple (%s) before SQL',
    async (_label, primaryKeyValue) => {
      const { db, store } = createStore();
      await expect(
        store.getStateRow(ORG, { name: 'org', primaryKeyValue }),
      ).rejects.toThrow(/ENCRYPTION_TENANT_REQUIRED/);
      db.assertComplete();
    },
  );

  it('rejects a canonical tuple whose component type does not match', async () => {
    const { db, store } = compositeStore();
    const wrong = COMPOSITE_PK.replace('"Int32"', '"Int64"');
    await expect(
      store.getStateRow(COMPOSITE, { name: 'region', primaryKeyValue: wrong }),
    ).rejects.toThrow(/ENCRYPTION_TENANT_REQUIRED/);
    db.assertComplete();
  });

  it('rejects version 0 before any SQL (state row is never mutated)', async () => {
    const { db, store } = compositeStore();
    await expect(
      store.disableTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '0',
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);
    await expect(
      store.destroyTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '0',
        force: true,
        assertNoReferences: () => Promise.resolve(0),
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);
    await expect(
      store.getTekExact({
        tenantName: 'org',
        tenantPrimaryKeyValue: TENANT_PK,
        tekId: 'tek-fixed',
        tekVersion: '0',
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);
    db.assertComplete();
  });

  it('treats an already-in-state CAS miss as an idempotent no-op', async () => {
    const { db, store } = createStore({ purger: { purge: () => 0 } });
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/^SELECT status FROM `org_tenant_keys`/)
      .inTransaction()
      .returnsRows({ status: 'disabled' });

    await expect(
      store.disableTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '1',
        expectedStatus: 'enabled',
      }),
    ).resolves.toBeUndefined();

    db.assertComplete();
    expect(db.calls).toHaveLength(2);
  });

  it('fails a CAS miss on an unseen state with ENCRYPTION_ROTATION_CONFLICT', async () => {
    const { db, store } = createStore();
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/^SELECT status FROM `org_tenant_keys`/)
      .inTransaction()
      .returnsRows({ status: 'enabled' });

    await expect(
      store.disableTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '1',
        expectedStatus: 'enabled',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ROTATION_CONFLICT' });
    db.assertComplete();
  });

  it('does not disable a version through a stale/wrong tekId', async () => {
    const { db, store } = createStore();
    db.expect(/UPDATE `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/^SELECT status FROM `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    await expect(
      store.disableTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'other-tek',
        tekVersion: '1',
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);
    db.assertComplete();
    const update = db.calls[0];
    expect(update.sql).toContain('tek_id = $tek_id');
    expect((update.params.tek_id as { value?: unknown }).value).toBe(
      'other-tek',
    );
  });

  it('refuses destruction without a mandatory reference scan', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ current_version: 2n, latest_version: 2n }),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ status: 'disabled', disabled_at: NOW }),
    );
    await expect(
      store.destroyTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '1',
        force: true,
      }),
    ).rejects.toThrow(/requires a reference/);
    db.assertComplete();
  });

  it('rechecks status inside the deleting transaction', async () => {
    const { db, store } = createStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ current_version: 2n, latest_version: 2n }),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRow({ status: 'disabled', disabled_at: NOW }),
    );
    db.expect(/SELECT current_version, latest_version/)
      .inTransaction()
      .returnsRows({ current_version: 2n, latest_version: 2n });
    db.expect(/DELETE FROM `org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    await expect(
      store.destroyTek({
        descriptor: ORG,
        tenantIdentity: IDENTITY,
        tekId: 'tek-fixed',
        tekVersion: '1',
        force: true,
        assertNoReferences: () => Promise.resolve(0),
      }),
    ).rejects.toThrow(/ENCRYPTION_KEY_REFERENCED/);
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });
});

describe('YdbTekStore candidate zeroization and claim conflicts', () => {
  function zeroizingStore(master: StubMasterKeyProvider) {
    const db = createScriptedExecutor();
    const zeroize = jest.fn((_material: Uint8Array) => undefined);
    const store = new YdbTekStore({
      executor: db.executor,
      master,
      data: new StubDataCryptoProvider('acme.data:v1'),
      resolveDescriptor: () => ORG,
      generateId: () => 'tek-fixed',
      now: () => NOW,
      zeroize,
    });
    return { db, store, zeroize };
  }

  it('zeroizes candidate material when wrapping fails', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    jest.spyOn(master, 'wrapKey').mockRejectedValue(new Error('kms down'));
    const { db, store, zeroize } = zeroizingStore(master);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    await expect(store.ensureTenantKeyFamily(ORG, IDENTITY)).rejects.toThrow(
      'kms down',
    );
    db.assertComplete();
    expect(zeroize).toHaveBeenCalledTimes(1);
    expect(zeroize.mock.calls[0][0]).toBeInstanceOf(Uint8Array);
  });

  it('zeroizes candidate material when the insert transaction fails', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const { db, store, zeroize } = zeroizingStore(master);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .throws(new Error('insert failed'));
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    await expect(store.ensureTenantKeyFamily(ORG, IDENTITY)).rejects.toThrow(
      'insert failed',
    );
    db.assertComplete();
    expect(zeroize).toHaveBeenCalledTimes(1);
  });

  it('zeroizes candidate material on a creation race (winner lost)', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const { db, store, zeroize } = zeroizingStore(master);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .throws(abortedTransactionError());
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({ tek_id: 'winner' }),
    );
    const state = await store.ensureTenantKeyFamily(ORG, IDENTITY);
    db.assertComplete();
    expect(state.tekId).toBe('winner');
    expect(zeroize).toHaveBeenCalledTimes(1);
  });

  it('rejects version overflow before invoking providers or mutation SQL', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const data = new StubDataCryptoProvider('acme.data:v1');
    const generate = jest.spyOn(data, 'generateKey');
    const wrap = jest.spyOn(master, 'wrapKey');
    const db = createScriptedExecutor();
    const store = new YdbTekStore({
      executor: db.executor,
      master,
      data,
      resolveDescriptor: () => ORG,
      generateId: () => 'tek-fixed',
      now: () => NOW,
    });
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow({
        current_version: 9223372036854775807n,
        latest_version: 9223372036854775807n,
      }),
    );
    await expect(store.rotateTekFamily(ORG, IDENTITY)).rejects.toThrow(
      /ENCRYPTION_ROTATION_CONFLICT/,
    );
    db.assertComplete();
    expect(generate).not.toHaveBeenCalled();
    expect(wrap).not.toHaveBeenCalled();
    expect(db.calls).toHaveLength(1);
    expect(db.transactionEvents).toHaveLength(0);
  });

  it('zeroizes candidate material when the rotation claim is lost', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const { db, store, zeroize } = zeroizingStore(master);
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
    expect(zeroize).toHaveBeenCalledTimes(1);
  });

  it('maps a wrapped claim conflict during rotation to ENCRYPTION_ROTATION_CONFLICT', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const { db, store } = zeroizingStore(master);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .throws(commitError(abortedTransactionError()));
    await expect(store.rotateTekFamily(ORG, IDENTITY)).rejects.toThrow(
      /ENCRYPTION_ROTATION_CONFLICT/,
    );
    db.assertComplete();
  });

  it('propagates a wrapped availability failure instead of a rotation conflict', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const { db, store } = zeroizingStore(master);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .throws(commitError(unavailableError()));
    await expect(store.rotateTekFamily(ORG, IDENTITY)).rejects.not.toThrow(
      /ENCRYPTION_ROTATION_CONFLICT/,
    );
    db.assertComplete();
  });

  it('maps an insert/commit collision during rotation to ENCRYPTION_ROTATION_CONFLICT', async () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const { db, store } = zeroizingStore(master);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRow(),
    );
    db.expect(/INSERT INTO `org_tenant_keys`/)
      .inTransaction()
      .throws(abortedTransactionError());
    await expect(store.rotateTekFamily(ORG, IDENTITY)).rejects.toThrow(
      /ENCRYPTION_ROTATION_CONFLICT/,
    );
    db.assertComplete();
  });
});

describe('tenant identity canonical form and exact Int64 versions', () => {
  const TYPED: YdbTenantDescriptor = {
    name: 'typed',
    source: 'extended',
    keysTable: 'typed_tenant_keys',
    primaryKey: [
      { property: 'id', type: 'Uuid' },
      { property: 'shard', type: 'Int32' },
      { property: 'big', type: 'Int64' },
      { property: 'flag', type: 'Bool' },
      { property: 'token', type: 'Bytes' },
    ],
  };

  function typedPk(
    values: {
      shard?: string;
      big?: string;
      flag?: string;
      token?: string;
    } = {},
  ): string {
    return (
      `["pk:v1",[["id","Uuid","${TENANT_ID}"],` +
      `["shard","Int32","${values.shard ?? '7'}"],` +
      `["big","Int64","${values.big ?? '9007199254740993'}"],` +
      `["flag","Bool","${values.flag ?? 'true'}"],` +
      `["token","Bytes","${values.token ?? 'AQID'}"]]]`
    );
  }

  function typedStore() {
    const db = createScriptedExecutor();
    const store = new YdbTekStore({
      executor: db.executor,
      master: new StubMasterKeyProvider('acme.mek:v1'),
      data: new StubDataCryptoProvider('acme.data:v1'),
      resolveDescriptor: () => TYPED,
      generateId: () => 'tek-fixed',
      now: () => NOW,
    });
    return { db, store };
  }

  it('binds Bool and Int64 exactly alongside Uuid/Int32/Bytes', async () => {
    const { db, store } = typedStore();
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    await store.getStateRow(TYPED, {
      name: 'typed',
      primaryKeyValue: typedPk(),
    });
    db.assertComplete();
    const params = db.calls[0].params as Record<
      string,
      { value?: unknown; constructor: { name: string } }
    >;
    expect(params.p0.constructor.name).toBe('Uuid');
    expect(params.p1.value).toBe(7);
    expect(params.p2.constructor.name).toBe('Int64');
    expect(params.p2.value).toBe(9007199254740993n);
    expect(params.p3.constructor.name).toBe('Bool');
    expect(params.p3.value).toBe(true);
    expect(params.p4.constructor.name).toBe('Bytes');
    expect(Array.from(params.p4.value as Uint8Array)).toEqual([1, 2, 3]);
  });

  it.each([
    ['empty Int32', { shard: '' }],
    ['empty Int64', { big: '' }],
    ['noncanonical Bytes', { token: 'AQI' }],
    ['noncanonical Bool', { flag: 'TRUE' }],
  ])('rejects %s before SQL', async (_label, values) => {
    const { db, store } = typedStore();
    await expect(
      store.getStateRow(TYPED, {
        name: 'typed',
        primaryKeyValue: typedPk(values),
      }),
    ).rejects.toThrow(/ENCRYPTION_TENANT_REQUIRED/);
    db.assertComplete();
  });

  it('rejects a wrong type tag before SQL', async () => {
    const { db, store } = typedStore();
    const wrong = typedPk().replace('["big","Int64"', '["big","Int32"');
    await expect(
      store.getStateRow(TYPED, { name: 'typed', primaryKeyValue: wrong }),
    ).rejects.toThrow(/ENCRYPTION_TENANT_REQUIRED/);
    db.assertComplete();
  });

  it.each(['0', '01', '1e0', '-1', '1.5', '9223372036854775808'])(
    'rejects lifecycle version %s before SQL',
    async (version) => {
      const { db, store } = createStore();
      await expect(
        store.disableTek({
          descriptor: ORG,
          tenantIdentity: IDENTITY,
          tekId: 'tek-fixed',
          tekVersion: version,
        }),
      ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);
      db.assertComplete();
    },
  );

  it('uses an exact Int64 value above 2^53 for mutation, cache purge and audit', async () => {
    const large = '9007199254740993';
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
      tekVersion: large,
    });

    db.assertComplete();
    const update = db.calls.find((call) =>
      call.sql.startsWith('UPDATE `org_tenant_keys`'),
    )!;
    expect((update.params.key_version as { value?: unknown }).value).toBe(
      9007199254740993n,
    );
    const audit = db.calls.find((call) =>
      call.sql.startsWith('INSERT INTO `ydb_encryption_audit`'),
    )!;
    expect((audit.params.tek_version as { value?: unknown }).value).toBe(
      9007199254740993n,
    );
    expect(purge).toHaveBeenCalledWith(
      expect.objectContaining({ tekVersion: large }),
    );
  });
});
