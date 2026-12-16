import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSecurityAAD,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  createOrmScope,
  getEntityOrmScope,
  releaseOrmScope,
  type Uuid,
  type YdbEncryptionContext,
  type YdbEncryptionProvider,
  type YdbBlindIndexProvider,
  type YdbEncryptionStrategyContext,
  type YdbRetiredEekSink,
  type YdbRetiredEekRecord,
} from '../src/index.js';
import { getAttachedEncryptionRuntime } from '../src/internal.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  ManagerDocument,
  ORG_ID,
  ORG_PK,
  createManagerHarness,
} from './helpers/encryption-manager-harness.js';
import {
  createRotationHarness,
  decodedJob,
  fullRow,
  prepareInTransaction,
  providersOf,
  stateRow,
  tekVersionRow,
  STATE_SELECT,
  VERSION_SELECT,
} from './helpers/rotation-fixtures.js';
import {
  createDestroyPreflight,
  createKeyspaceFamilyLoader,
} from '../src/cli/encryption-preflight.js';
import { discoverEntityTenants } from '../src/cli/encryption-commands.js';
import { createEncryptionRotationStrategies } from '../src/encryption/rotate/rotation-strategies.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';
import { createMockExecutor } from './helpers/mock-executor.js';

@YdbTenantEntity({ name: 'rpm-org', keysTable: 'rpm_org_keys' })
@YdbEntity('rpm_orgs')
class RpmOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('rpm_orders')
class RpmOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => RpmOrg, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('rp_lazy_docs')
class RpLazyDoc extends YdbBaseEntity {
  @YdbSecurityAAD()
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: true })
  declare searchable: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;
}

const U1 = '11111111-1111-4111-8111-111111111111';
const ORG_A = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_B = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';
const pk = (id: string) => JSON.stringify(['pk:v1', [['id', 'Uuid', id]]]);

const scopes: ReturnType<typeof createOrmScope>[] = [];

afterEach(() => {
  for (const scope of scopes.splice(0)) releaseOrmScope(scope);
  for (const cls of [RpmOrg, RpmOrder, RpLazyDoc]) {
    const scope = getEntityOrmScope(cls);
    if (scope) releaseOrmScope(scope);
  }
});

describe('prefixed encryption paths (#315)', () => {
  it('manager.verify scans the prefixed physical entity table', async () => {
    const db = createScriptedExecutor();
    const harness = createManagerHarness({
      db,
      entities: [ManagerDocument],
      prefix: 'rp_',
    });
    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `rp_mgr_documents` ORDER BY `id` LIMIT 100$/,
    ).returnsRows();
    const report = await harness.manager.verify({
      entity: ManagerDocument.name,
    });
    db.assertComplete();
    expect(report).toMatchObject({
      complete: true,
      checkedRows: 0,
      issues: [],
    });
  });

  it('rotateEek uses prefixed entity/keys tables and writes prefixed escrow tableName', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db, prefix: 'rp_' });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    const DOC_A = '5e9d0693-5aa5-4c21-a511-b4de4cf20960';
    const ROW_SELECT =
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `rp_mgr_documents` WHERE `id` = \$k0 LIMIT 1$/;
    const ROW_UPDATE =
      /^UPDATE `rp_mgr_documents` SET `_ydb_enc_scheme` = \$scheme, `_ydb_envelope` = \$envelope/;

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareInTransaction(db, (trx) =>
      Promise.resolve(
        harness.strategies.rotateEek.prepareJob!({
          context: harness.context,
          input: { entity: ManagerDocument, pk: { id: DOC_A } },
          jobId: 'job-1',
          trx,
        }),
      ),
    );
    expect(
      db.calls.some((call) => call.sql.includes('`rp_mgr_org_tenant_keys`')),
    ).toBe(true);

    const records: YdbRetiredEekRecord[] = [];
    const sink: YdbRetiredEekSink = {
      write: (record) => {
        records.push(record);
        return Promise.resolve();
      },
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const job = decodedJob({
      jobId: 'job-1',
      kind: 'rotateEek',
      tableName: 'rp_mgr_documents',
      entityName: 'ManagerDocument',
      targetRef: {
        entity: 'ManagerDocument',
        tableName: 'rp_mgr_documents',
        pk: pk(DOC_A),
        ...(prepared!.targetRef ?? {}),
      },
      manifest: { escrow: { sink: true } },
    });
    const plan = await harness.strategies.rotateEek.createHandler({
      context: harness.context,
      job,
      input: {
        entity: ManagerDocument,
        pk: { id: DOC_A },
        escrow: { sink },
      },
    });

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
    await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      );
    db.assertComplete();
    expect(records).toHaveLength(1);
    expect(records[0].entity.tableName).toBe('rp_mgr_documents');
    expect(
      db.calls.every((call) => !call.sql.includes('`mgr_documents`')),
    ).toBe(true);
  });

  it('tenant-move strategy resolves the prefixed physical entity table', async () => {
    const db = createScriptedExecutor();
    const scope = createOrmScope('rpm-move', { prefix: 'mvp_' });
    scopes.push(scope);
    const stack = stubEncryptionStack('rpm');
    configureEntities([RpmOrg, RpmOrder], {
      executor: db.executor,
      scope,
      encryption: {
        mode: 'full',
        master: { readProviders: [stack.master], writeProvider: stack.master },
        data: { readProviders: [stack.data], writeProvider: stack.data },
      },
    });
    const runtime = getAttachedEncryptionRuntime(scope)!;
    expect(runtime.getTenantDescriptor('rpm-org')).toMatchObject({
      keysTable: 'mvp_rpm_org_keys',
      localTableName: 'mvp_rpm_orgs',
    });
    const context = {
      executor: db.executor,
      runtime,
      entities: [RpmOrg, RpmOrder],
      keyStore: {} as never,
      keyService: {} as never,
      jobStore: {} as never,
    } as unknown as YdbEncryptionStrategyContext;
    const job = decodedJob({
      kind: 'moveTenant',
      keyspace: 'rpm-org',
      tableName: 'mvp_rpm_orders',
      entityName: 'RpmOrder',
      targetRef: {
        entity: 'RpmOrder',
        tableName: 'mvp_rpm_orders',
        keyspace: 'rpm-org',
        from: { name: 'rpm-org', primaryKeyValue: pk(ORG_A) },
        to: { name: 'rpm-org', primaryKeyValue: pk(ORG_B) },
      },
    });
    const plan =
      await createEncryptionRotationStrategies().moveTenant.createHandler({
        context,
        job,
      });
    db.expect(
      /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `orgId` FROM `mvp_rpm_orders` WHERE \(`orgId` = \$t0\) ORDER BY `id` LIMIT 1000$/,
    ).returnsRows();
    const verified = await plan.handler.verify!({
      job,
      signal: new AbortController().signal,
    });
    db.assertComplete();
    expect(verified).toMatchObject({ complete: true, checkedRows: 0 });
  });

  it('CLI preflight and entity-tenant discovery scan prefixed tables', async () => {
    const db = createScriptedExecutor();
    const harness = createManagerHarness({
      db,
      entities: [ManagerDocument],
      prefix: 'rp_',
    });
    db.expect(/FROM `rp_mgr_org_tenant_keys`/).returnsRows({
      tek_id: 'tek-1',
      current_version: 1n,
      latest_version: 1n,
    });
    db.expect(/FROM `rp_mgr_org_tenant_keys`/).returnsRows({
      key_version: 1n,
      status: 'enabled',
      tek_id: 'tek-1',
    });
    const family = await createKeyspaceFamilyLoader({
      runtime: harness.runtime,
      executor: db.executor,
    })({
      keyspace: 'mgr-org',
      tenant: { name: 'mgr-org', primaryKeyValue: ORG_PK },
    });
    db.assertComplete();
    expect(family?.tekId).toBe('tek-1');

    db.expect(/FROM `rp_mgr_documents`/).returnsRows();
    db.expect(/FROM `rp_ydb_encryption_jobs`/).returnsRows();
    db.expect(/FROM `rp_ydb_encryption_jobs`/).returnsRows();
    db.expect(/FROM `rp_ydb_encryption_jobs`/).returnsRows();
    const proof = await createDestroyPreflight({
      runtime: harness.runtime,
      executor: db.executor,
      entities: [ManagerDocument],
    })({
      keyspace: 'mgr-org',
      tenant: { name: 'mgr-org', primaryKeyValue: ORG_PK },
      tekId: 'tek-1',
      tekVersion: '1',
    });
    db.assertComplete();
    expect(proof.tablesScanned).toEqual(['rp_mgr_documents']);

    const discoveryDb = createScriptedExecutor();
    const discoveryHarness = createManagerHarness({
      db: discoveryDb,
      entities: [ManagerDocument],
      prefix: 'rp_',
    });
    discoveryDb
      .expect(/^SELECT DISTINCT `orgId` FROM `rp_mgr_documents`/)
      .returnsRows({ orgId: ORG_ID });
    const discovered = [];
    for await (const identity of discoverEntityTenants({
      manager: discoveryHarness.manager,
      runtime: discoveryHarness.runtime,
      executor: discoveryDb.executor,
      entities: [ManagerDocument],
    })({ entity: 'rp_mgr_documents', keyspace: 'mgr-org' })) {
      discovered.push(identity);
    }
    discoveryDb.assertComplete();
    expect(discovered).toEqual([
      {
        name: 'mgr-org',
        primaryKeyValue: JSON.stringify(['pk:v1', [['orgId', 'Uuid', ORG_ID]]]),
      },
    ]);
  });

  it('lazy decrypt and blind-index search use the prefixed table and context', async () => {
    const hashContexts: YdbEncryptionContext[] = [];
    const decryptContexts: YdbEncryptionContext[] = [];
    const provider: YdbEncryptionProvider & YdbBlindIndexProvider = {
      encrypt: (plaintext) =>
        Promise.resolve(new TextEncoder().encode(plaintext)),
      decrypt: (ciphertext, _aad, context) => {
        decryptContexts.push(context);
        return Promise.resolve(new TextDecoder().decode(ciphertext));
      },
      hash: (plaintext, context) => {
        hashContexts.push(context);
        return Promise.resolve(`bi:${plaintext}`);
      },
    };
    const scope = createOrmScope('lazy-prefix', { prefix: 'lp_' });
    scopes.push(scope);
    const searchMock = createMockExecutor();
    configureEntities([RpLazyDoc], {
      executor: searchMock.executor,
      scope,
      encryptionProvider: provider,
      blindIndexProvider: provider,
    });
    await RpLazyDoc.find({ searchable: 'needle' });
    expect(searchMock.queries[0].sql).toContain('`lp_rp_lazy_docs`');
    expect(searchMock.queries[0].sql).toContain('`searchable_bi`');
    expect(hashContexts[0]).toMatchObject({
      tableName: 'lp_rp_lazy_docs',
      fieldName: 'searchable',
    });

    const row = {
      uuid: U1,
      searchable: new TextEncoder().encode('eager-value'),
      searchable_bi: 'bi:eager-value',
      hidden: new TextEncoder().encode('lazy-value'),
    };
    const readMock = createMockExecutor([[row]]);
    configureEntities([RpLazyDoc], {
      executor: readMock.executor,
      scope,
      encryptionProvider: provider,
      blindIndexProvider: provider,
    });
    const loaded = (await RpLazyDoc.find({ uuid: U1 }))!;
    expect(loaded.searchable).toBe('eager-value');
    expect(decryptContexts.map((c) => c.tableName)).toEqual([
      'lp_rp_lazy_docs',
    ]);
    expect(readMock.queries[0].sql).toContain('`lp_rp_lazy_docs`');
    await loaded.decryptField('hidden');
    expect(loaded.hidden).toBe('lazy-value');
    expect(decryptContexts.map((c) => c.tableName)).toEqual([
      'lp_rp_lazy_docs',
      'lp_rp_lazy_docs',
    ]);
  });
});
