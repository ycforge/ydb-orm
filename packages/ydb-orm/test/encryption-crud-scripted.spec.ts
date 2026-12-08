import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbCache,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbSecurityAAD,
  YdbTenant,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  decodeEnvelope,
  encodeEnvelope,
  InMemoryQueryCache,
  type Utf8,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';

@YdbTenantEntity({ name: 'ee-org', keysTable: 'ee_org_tenant_keys' })
@YdbEntity('ee_orgs')
class EeOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbExtendedTenant('ee-region', { keysTable: 'ee_region_tenant_keys' })
class EeRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEntity('ee_full_orders')
class EeFullOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => EeOrg)
  declare organization: EeOrg;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  declare revision: number;
}

@YdbEntity('ee_tenant_orders')
class EeTenantOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => EeOrg)
  declare organization: EeOrg;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;
}

@YdbEntity('ee_entity_orders')
class EeEntityOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;
}

@YdbCache(60_000)
@YdbEntity('ee_cached_orders')
class EeCachedOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => EeOrg)
  declare organization: EeOrg;

  @YdbEncrypted()
  declare secret: string;
}

@YdbEntity('ee_legacy_orders')
class EeLegacyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

/** Minimal legacy provider: prefix ciphertext, decrypt by stripping it. */
class LegacyProvider {
  readonly encryptCalls: Array<{ plaintext: string; aad: string }> = [];
  readonly decryptCalls: Array<{ ciphertext: Uint8Array; aad: string }> = [];

  encrypt(plaintext: string, aad: string): Promise<Uint8Array> {
    this.encryptCalls.push({ plaintext, aad });
    return Promise.resolve(new TextEncoder().encode(`legacy:${plaintext}`));
  }

  decrypt(ciphertext: Uint8Array, aad: string): Promise<string> {
    this.decryptCalls.push({ ciphertext, aad });
    const text = new TextDecoder().decode(ciphertext);
    if (!text.startsWith('legacy:')) {
      throw new Error('legacy provider: bad ciphertext');
    }
    return Promise.resolve(text.slice('legacy:'.length));
  }
}

@YdbEntity('ee_composite_orders')
class EeCompositeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => EeRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => EeRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbEncrypted()
  declare secret: string;
}

function configure(
  db: ReturnType<typeof createScriptedExecutor>,
  mode: 'full' | 'per-tenant' | 'per-entity',
  entities: any[],
  extra: {
    legacy?: any;
    cacheProvider?: import('../src/index.js').InMemoryQueryCache;
  } = {},
) {
  const stack = authenticatedStubEncryptionStack(mode);
  configureEntities([EeOrg, ...entities], {
    executor: db.executor,
    ...(extra.cacheProvider ? { cacheProvider: extra.cacheProvider } : {}),
    encryption: {
      mode,
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
      ...(extra.legacy ? { legacy: extra.legacy } : {}),
    },
  });
  return stack;
}

function rawParam<T = unknown>(
  call: { params: Record<string, unknown> },
  name: string,
): T {
  const value = call.params[name] as { value?: unknown } | undefined;
  return (value?.value ?? value) as T;
}

function rowFromInsert(call: {
  params: Record<string, unknown>;
}): Record<string, any> {
  const row: Record<string, any> = {};
  for (const name of Object.keys(call.params)) {
    row[name] = rawParam(call, name);
  }
  return row;
}

function versionRowFromKeyInsert(call: {
  params: Record<string, unknown>;
}): Record<string, any> {
  return {
    key_version: rawParam(call, 'r1_key_version'),
    tek_id: rawParam(call, 'r1_tek_id'),
    status: rawParam(call, 'r1_status'),
    wrapped_key: rawParam(call, 'r1_wrapped_key'),
    mek_provider_id: rawParam(call, 'r1_mek_provider_id'),
    mek_id: rawParam(call, 'r1_mek_id'),
    mek_version: rawParam(call, 'r1_mek_version'),
    data_provider_id: rawParam(call, 'r1_data_provider_id'),
    key_format_id: rawParam(call, 'r1_key_format_id'),
    wrap_algorithm_id: rawParam(call, 'r1_wrap_algorithm_id'),
    created_at: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function stateRowFromKeyInsert(call: {
  params: Record<string, unknown>;
}): Record<string, any> {
  return {
    tek_id: rawParam(call, 'r0_tek_id'),
    current_version: rawParam(call, 'r0_current_version'),
    latest_version: rawParam(call, 'r0_latest_version'),
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  };
}

const ORG_ID = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_ID_2 = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';

describe('WS3a scripted insert/read', () => {
  it('inserts and reads a full-mode row atomically with tenant key creation', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();

    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'top-secret';
    order.hidden = 'lazy-secret';
    order.revision = 1;
    await EeFullOrder.save(order);
    db.assertComplete();

    expect(db.transactionOptions.at(-1)).toMatchObject({
      isolation: 'serializableReadWrite',
    });
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const dataInsert = db.calls.find((call) =>
      call.sql.includes('UPSERT INTO `ee_full_orders`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(dataInsert),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };
    expect(row._ydb_enc_scheme).toBe('full');
    expect(row._ydb_envelope).toBeInstanceOf(Uint8Array);
    expect(row.secret).toBeInstanceOf(Uint8Array);
    expect(row.hidden).toBeInstanceOf(Uint8Array);
    expect(typeof row.secret_bi).toBe('string');
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.mode).toBe('full');
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_ID);
    expect(envelope.eek?.wrapping.kind).toBe('tek');
    expect(Object.keys(envelope.fields).sort()).toEqual(['hidden', 'secret']);

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const found = await EeFullOrder.find({ uuid: row.uuid } as any);
    db.assertComplete();
    expect(found?.secret).toBe('top-secret');
    expect((found as any).hidden).toBe(row.hidden);
    expect(Object.keys(found as object)).not.toContain('_ydb_enc_scheme');
    expect(Object.keys(found as object)).not.toContain('_ydb_envelope');
    const eekWrapping = decodeEnvelope(row._ydb_envelope).eek?.wrapping;
    expect(eekWrapping?.kind).toBe('tek');
    if (eekWrapping?.kind === 'tek') {
      expect(stateRowFromKeyInsert(keyInsert).tek_id).toBe(
        eekWrapping.reference.tekId,
      );
    }
  });

  it('inserts and reads a per-tenant row under the current TEK', async () => {
    const db = createScriptedExecutor();
    configure(db, 'per-tenant', [EeTenantOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_tenant_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeTenantOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'tenant-secret';
    await EeTenantOrder.save(order);
    db.assertComplete();

    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const dataInsert = db.calls.find((call) =>
      call.sql.includes('UPSERT INTO `ee_tenant_orders`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(dataInsert),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.mode).toBe('per-tenant');
    expect(envelope.eek).toBeUndefined();
    expect(envelope.fields.secret.key.kind).toBe('tek');

    db.expect(/SELECT .* FROM `ee_tenant_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const found = await EeTenantOrder.find({ uuid: row.uuid } as any);
    db.assertComplete();
    expect(found?.secret).toBe('tenant-secret');
  });

  it('inserts and reads a per-entity row without a tenant key', async () => {
    const db = createScriptedExecutor();
    configure(db, 'per-entity', [EeEntityOrder]);
    db.expect(/UPSERT INTO `ee_entity_orders`/)
      .outsideTransaction()
      .returnsRows();
    const order = new EeEntityOrder();
    order.secret = 'entity-secret';
    await EeEntityOrder.save(order);
    db.assertComplete();
    expect(db.calls.some((call) => call.sql.includes('tenant_keys'))).toBe(
      false,
    );

    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_entity_orders`'),
        )!,
      ),
      uuid: order.uuid,
    };
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.mode).toBe('per-entity');
    expect(envelope.tenant).toBeUndefined();
    expect(envelope.eek?.wrapping.kind).toBe('mek');

    db.expect(/SELECT .* FROM `ee_entity_orders`/).returnsRows(row);
    const found = await EeEntityOrder.find({ uuid: row.uuid } as any);
    db.assertComplete();
    expect(found?.secret).toBe('entity-secret');
  });

  it('uses one atomic transaction for a composite extended tenant', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeCompositeOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_composite_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeCompositeOrder();
    order.regionId = ORG_ID;
    order.regionZone = 'eu';
    order.secret = 'composite-secret';
    await EeCompositeOrder.save(order);
    db.assertComplete();

    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_region_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_composite_orders`'),
        )!,
      ),
      uuid: order.uuid,
      regionId: ORG_ID,
      regionZone: 'eu',
    };
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_ID);
    expect(envelope.tenant?.primaryKeyValue).toContain('eu');

    db.expect(/SELECT .* FROM `ee_composite_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const found = await EeCompositeOrder.find({ uuid: row.uuid } as any);
    db.assertComplete();
    expect(found?.secret).toBe('composite-secret');
  });

  it('fails ENCRYPTION_TENANT_REQUIRED before any SQL when the tenant is missing', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const order = new EeFullOrder();
    order.secret = 'no-tenant';
    order.revision = 1;
    await expect(EeFullOrder.save(order)).rejects.toThrow(
      /ENCRYPTION_TENANT_REQUIRED/,
    );
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('does not open a nested transaction when the caller supplies {trx}', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/).returnsRows();
    db.expect(/UPSERT INTO `ee_full_orders`/).returnsRows();
    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'tx-secret';
    order.revision = 1;
    await db.transaction().execute(async (trx) => {
      await EeFullOrder.save(order, { trx });
    });
    db.assertComplete();
    // Exactly the caller's transaction; no nested serializable transaction.
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
  });

  it('keeps blind indexes tenant-scoped for full mode', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();
    const first = new EeFullOrder();
    first.organization = { id: ORG_ID } as EeOrg;
    first.secret = 'same-plaintext';
    first.hidden = 'hidden';
    first.revision = 1;
    await EeFullOrder.save(first);
    db.assertComplete();

    const firstRow: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_full_orders`'),
        )!,
      ),
      uuid: first.uuid,
      organizationId: ORG_ID,
    };

    // A second row in another tenant creates its own state + first TEK in one
    // transaction with the data row.
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();
    const second = new EeFullOrder();
    second.organization = { id: ORG_ID_2 } as EeOrg;
    second.secret = 'same-plaintext';
    second.hidden = 'hidden';
    second.revision = 1;
    await EeFullOrder.save(second);
    db.assertComplete();

    const upserts = db.calls.filter((call) =>
      call.sql.includes('UPSERT INTO `ee_full_orders`'),
    );
    const secondRow: Record<string, any> = {
      ...rowFromInsert(upserts[1]),
      uuid: second.uuid,
      organizationId: ORG_ID_2,
    };
    expect(secondRow.secret_bi).not.toBe(firstRow.secret_bi);
    expect(
      decodeEnvelope(secondRow._ydb_envelope).tenant?.primaryKeyValue,
    ).toContain(ORG_ID_2);
  });

  it('fails ENCRYPTION_TENANT_BINDING_MISMATCH when the raw tenant differs from the envelope', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'bound';
    order.hidden = 'hidden';
    order.revision = 1;
    await EeFullOrder.save(order);
    db.assertComplete();
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_full_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID_2,
    };

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(row);
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_TENANT_BINDING_MISMATCH/,
    );
    db.assertComplete();
  });

  async function seedFullRow(
    db: ReturnType<typeof createScriptedExecutor>,
    secret = 'seed-secret',
    hidden = 'seed-hidden',
    orgId = ORG_ID,
  ) {
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeFullOrder();
    order.organization = { id: orgId } as EeOrg;
    order.secret = secret;
    order.hidden = hidden;
    order.revision = 1;
    await EeFullOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_full_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: orgId,
    };
    return { row, keyInsert };
  }

  it('uses a single statement when the tenant TEK already exists', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { keyInsert } = await seedFullRow(db);

    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRowFromKeyInsert(keyInsert),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    db.expect(/UPSERT INTO `ee_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    const next = new EeFullOrder();
    next.organization = { id: ORG_ID } as EeOrg;
    next.secret = 'second';
    next.hidden = 'second-hidden';
    next.revision = 1;
    await EeFullOrder.save(next);
    db.assertComplete();
    expect(
      db.transactionEvents.filter((event) => event.type === 'begin'),
    ).toHaveLength(1);
  });

  it('fails with exact TEK codes for missing and disabled versions', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row, keyInsert } = await seedFullRow(db);

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({ ...row });
    db.expect(
      /SELECT `key_version`, tek_id, status, wrapped_key/,
    ).returnsRows();
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_KEY_NOT_FOUND/,
    );
    db.assertComplete();

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({ ...row });
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows({
      ...versionRowFromKeyInsert(keyInsert),
      status: 'disabled',
    });
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_KEY_DISABLED/,
    );
    db.assertComplete();
  });

  it('fails ENCRYPTION_PROVIDER_NOT_REGISTERED without trial routing', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row, keyInsert } = await seedFullRow(db);
    const envelope = decodeEnvelope(row._ydb_envelope);
    envelope.fields.secret = {
      ...envelope.fields.secret,
      providerId: 'acme.unregistered:v1',
    };
    const tampered = {
      ...row,
      _ydb_envelope: encodeEnvelope(envelope),
    };

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(tampered);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_PROVIDER_NOT_REGISTERED/,
    );
    db.assertComplete();
  });

  it('fails authentication on AAD/ciphertext tamper without trial routing', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, 'full', [EeFullOrder]);
    const decrypt = jest.spyOn(stack.data, 'decrypt');
    const { row, keyInsert } = await seedFullRow(db);

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({
      ...row,
      revision: 2,
    });
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /CRYPTO_AUTHENTICATION_FAILED/,
    );
    db.assertComplete();
    expect(decrypt).not.toHaveBeenCalled();

    const ciphertext = new Uint8Array(row.secret as Uint8Array);
    const prefix = new TextEncoder().encode(
      `stub:afield:${stack.data.providerId}:`,
    ).length;
    ciphertext[prefix] ^= 0xff;
    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({
      ...row,
      secret: ciphertext,
    });
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /CRYPTO_AUTHENTICATION_FAILED/,
    );
    db.assertComplete();
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(decrypt.mock.calls[0][0].ciphertext).toBeInstanceOf(Uint8Array);
  });

  it('decrypts a lazy full-mode field and rejects a changed binding before SQL', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row, keyInsert } = await seedFullRow(
      db,
      'lazy-plain',
      'lazy-hidden',
    );

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({ ...row });
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const found = await EeFullOrder.find({ uuid: row.uuid } as any);
    await found!.decryptField('hidden');
    db.assertComplete();
    expect((found as any).hidden).toBe('lazy-hidden');

    const again = await (async () => {
      db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({ ...row });
      db.expect(
        /SELECT `key_version`, tek_id, status, wrapped_key/,
      ).returnsRows(versionRowFromKeyInsert(keyInsert));
      return EeFullOrder.find({ uuid: row.uuid } as any);
    })();
    (again as any).organization = { id: ORG_ID_2 };
    await expect(again!.decryptField('hidden')).rejects.toThrow(
      /after changing its primary key or AAD/,
    );
    db.assertComplete();
  });

  it('decrypts lazy per-tenant and per-entity fields through the dispatched reader', async () => {
    const tenantDb = createScriptedExecutor();
    configure(tenantDb, 'per-tenant', [EeTenantOrder]);
    tenantDb
      .expect(/SELECT tek_id, current_version, latest_version/)
      .returnsRows();
    tenantDb
      .expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    tenantDb
      .expect(/UPSERT INTO `ee_tenant_orders`/)
      .inTransaction()
      .returnsRows();
    const tenantOrder = new EeTenantOrder();
    tenantOrder.organization = { id: ORG_ID } as EeOrg;
    tenantOrder.secret = 'tenant-plain';
    tenantOrder.hidden = 'tenant-hidden';
    await EeTenantOrder.save(tenantOrder);
    tenantDb.assertComplete();
    const tenantKeyInsert = tenantDb.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const tenantRow: Record<string, any> = {
      ...rowFromInsert(
        tenantDb.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_tenant_orders`'),
        )!,
      ),
      uuid: tenantOrder.uuid,
      organizationId: ORG_ID,
    };
    tenantDb.expect(/SELECT .* FROM `ee_tenant_orders`/).returnsRows(tenantRow);
    tenantDb
      .expect(/SELECT `key_version`, tek_id, status, wrapped_key/)
      .returnsRows(versionRowFromKeyInsert(tenantKeyInsert));
    tenantDb
      .expect(/SELECT `key_version`, tek_id, status, wrapped_key/)
      .returnsRows(versionRowFromKeyInsert(tenantKeyInsert));
    const tenantFound = await EeTenantOrder.find({
      uuid: tenantRow.uuid,
    } as any);
    await tenantFound!.decryptField('hidden');
    tenantDb.assertComplete();
    expect((tenantFound as any).hidden).toBe('tenant-hidden');

    const entityDb = createScriptedExecutor();
    configure(entityDb, 'per-entity', [EeEntityOrder]);
    entityDb
      .expect(/UPSERT INTO `ee_entity_orders`/)
      .outsideTransaction()
      .returnsRows();
    const entityOrder = new EeEntityOrder();
    entityOrder.secret = 'entity-plain';
    entityOrder.hidden = 'entity-hidden';
    await EeEntityOrder.save(entityOrder);
    entityDb.assertComplete();
    const entityRow: Record<string, any> = {
      ...rowFromInsert(
        entityDb.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_entity_orders`'),
        )!,
      ),
      uuid: entityOrder.uuid,
    };
    entityDb.expect(/SELECT .* FROM `ee_entity_orders`/).returnsRows(entityRow);
    const entityFound = await EeEntityOrder.find({
      uuid: entityRow.uuid,
    } as any);
    await entityFound!.decryptField('hidden');
    entityDb.assertComplete();
    expect((entityFound as any).hidden).toBe('entity-hidden');
  });

  it('keeps per-entity blind indexes stable across rows', async () => {
    const db = createScriptedExecutor();
    configure(db, 'per-entity', [EeEntityOrder]);
    for (const _ of ['first', 'second']) {
      db.expect(/UPSERT INTO `ee_entity_orders`/)
        .outsideTransaction()
        .returnsRows();
      const row = new EeEntityOrder();
      row.secret = 'same-entity-plaintext';
      await EeEntityOrder.save(row);
    }
    db.assertComplete();
    const upserts = db.calls.filter((call) =>
      call.sql.includes('UPSERT INTO `ee_entity_orders`'),
    );
    const first = rawParam(upserts[0], 'secret_bi');
    const second = rawParam(upserts[1], 'secret_bi');
    expect(first).toBe(second);
    expect(typeof first).toBe('string');
  });

  it('keeps legacy-only entity SQL byte-identical (no synthetic columns)', async () => {
    const db = createScriptedExecutor();
    const legacy = new LegacyProvider();
    configureEntities([EeLegacyOrder], {
      executor: db.executor,
      encryptionProvider: legacy,
    });
    db.expect(/UPSERT INTO `ee_legacy_orders`/)
      .outsideTransaction()
      .returnsRows();
    const order = new EeLegacyOrder();
    order.secret = 'legacy-secret';
    await EeLegacyOrder.save(order);
    db.assertComplete();
    const insert = db.calls.find((call) =>
      call.sql.includes('UPSERT INTO `ee_legacy_orders`'),
    )!;
    expect(insert.sql).not.toContain('_ydb_enc_scheme');
    expect(insert.sql).not.toContain('_ydb_envelope');
    expect(insert.sql).not.toContain('secret_bi');
    expect(legacy.encryptCalls).toHaveLength(1);
  });

  it('obeys readFallback for a NULL-scheme row inside an enrolled entity', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder], {
      legacy: { readFallback: false },
    });
    const { row } = await seedFullRow(db);
    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({
      ...row,
      _ydb_enc_scheme: null,
      _ydb_envelope: null,
    });
    await expect(EeFullOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_LEGACY_DISABLED/,
    );
    db.assertComplete();
  });

  it('cache miss stores ciphertext and a hit decrypts Uint8Array without another data SELECT', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    const stack = configure(db, 'full', [EeCachedOrder], {
      cacheProvider: cache,
    });
    const decrypt = jest.spyOn(stack.data, 'decrypt');
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `ee_cached_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeCachedOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'cached-plain';
    await EeCachedOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('UPSERT INTO `ee_cached_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };

    db.expect(/SELECT .* FROM `ee_cached_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const first = await EeCachedOrder.find({ uuid: row.uuid } as any);
    expect(first?.secret).toBe('cached-plain');

    // Only the key row is read on the cache hit; the data table is not queried.
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const second = await EeCachedOrder.find({ uuid: row.uuid } as any);
    db.assertComplete();
    expect(second?.secret).toBe('cached-plain');
    expect(cache.stats().hits).toBeGreaterThanOrEqual(1);
    expect(decrypt).toHaveBeenCalledTimes(2);
    for (const call of decrypt.mock.calls) {
      expect(call[0].ciphertext).toBeInstanceOf(Uint8Array);
    }
  });
});
