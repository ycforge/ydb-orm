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
  getOrCreateRepository,
  InMemoryQueryCache,
  YdbKeyService,
  YdbTekKeyCache,
  YdbTekStore,
  buildEncryptionProviderRegistry,
  type Utf8,
  type Uuid,
} from '../src/index.js';
import {
  createTransactionContext,
  runWithTransactionContext,
} from '../src/transaction/transaction-context.js';
import { YdbEncryptionProviderError } from '../src/encryption/providers/provider-errors.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  AuthenticatedStubDataCryptoProvider,
  authenticatedStubEncryptionStack,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';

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

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Int32')
  declare counter: number;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  declare revision: number;
}

@YdbTenantEntity({ name: 'ee-anchor', keysTable: 'ee_anchor_tenant_keys' })
@YdbEntity('ee_plain_anchors')
class EePlainAnchor extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;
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

/** Master double without MEK identity that rotates its primary version per wrap. */
class ShiftingMasterProvider {
  readonly providerId = 'acme.mek-shift:v1';
  calls = 0;

  wrapKey(request: {
    keyMaterial: Uint8Array;
    purpose: 'tek' | 'eek';
  }): Promise<{
    wrappedKey: Uint8Array;
    mek: { providerId: string; mekId: string; mekVersion: string };
  }> {
    this.calls += 1;
    return Promise.resolve({
      wrappedKey: new Uint8Array(request.keyMaterial),
      mek: {
        providerId: this.providerId,
        mekId: 'shift-mek',
        mekVersion: String(this.calls),
      },
    });
  }

  unwrapKey(): Promise<Uint8Array> {
    return Promise.reject(new Error('unused'));
  }
}

/**
 * Master double without MEK identity that returns (and mutates) the SAME
 * reference object on every wrap: comparing the second result against the
 * first call's object would compare an object to itself.
 */
class ReusingReferenceMasterProvider {
  readonly providerId = 'acme.mek-reuse:v1';
  calls = 0;
  private readonly reference = {
    providerId: this.providerId,
    mekId: 'reuse-mek',
    mekVersion: '1',
  };

  wrapKey(request: {
    keyMaterial: Uint8Array;
    purpose: 'tek' | 'eek';
  }): Promise<{
    wrappedKey: Uint8Array;
    mek: { providerId: string; mekId: string; mekVersion: string };
  }> {
    this.calls += 1;
    if (this.calls > 1) this.reference.mekVersion = String(this.calls);
    return Promise.resolve({
      wrappedKey: new Uint8Array(request.keyMaterial),
      mek: this.reference,
    });
  }

  unwrapKey(): Promise<Uint8Array> {
    return Promise.reject(new Error('unused'));
  }
}

class LegacyBlindIndexProvider {
  readonly preimages: string[] = [];

  hash(plaintext: string): Promise<string> {
    this.preimages.push(plaintext);
    return Promise.resolve(`legacy-bi:${plaintext}`);
  }
}

class CorruptingCache extends InMemoryQueryCache {
  override set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags?: string[],
  ): Promise<void> {
    const rows = value as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(rows) && rows[0]?.secret instanceof Uint8Array) {
      rows[0].secret = 'plaintext-leak';
    }
    return super.set(key, value, ttlMs, tags);
  }
}

class MutatingCache extends InMemoryQueryCache {
  constructor(
    private readonly mutate: (rows: Array<Record<string, unknown>>) => void,
  ) {
    super();
  }

  override set(
    key: string,
    value: unknown,
    ttlMs: number,
    tags?: string[],
  ): Promise<void> {
    if (Array.isArray(value)) {
      this.mutate(value as Array<Record<string, unknown>>);
    }
    return super.set(key, value, ttlMs, tags);
  }
}

/** Master double that always reports a foreign provider id. */
class ForeignMasterProvider extends StubMasterKeyProvider {
  calls = 0;

  constructor() {
    super('acme.mek-selected:v1', 'selected-mek', '1');
  }

  override wrapKey(request: { keyMaterial: Uint8Array }): Promise<{
    wrappedKey: Uint8Array;
    mek: { providerId: string; mekId: string; mekVersion: string };
  }> {
    this.calls += 1;
    return Promise.resolve({
      wrappedKey: new Uint8Array(request.keyMaterial),
      mek: {
        providerId: 'acme.mek-foreign:v1',
        mekId: 'foreign-mek',
        mekVersion: '1',
      },
    });
  }
}

class MissingMasterProvider extends StubMasterKeyProvider {
  override unwrapKey(): Promise<Uint8Array> {
    return Promise.reject(
      new YdbEncryptionProviderError(
        'CRYPTO_KEY_NOT_FOUND',
        'stub master key missing',
      ),
    );
  }
}

class DisabledMasterProvider extends StubMasterKeyProvider {
  override unwrapKey(): Promise<Uint8Array> {
    return Promise.reject(
      new YdbEncryptionProviderError(
        'CRYPTO_KEY_DISABLED',
        'stub master key disabled',
      ),
    );
  }
}

class ThrowingMasterProvider extends StubMasterKeyProvider {
  override wrapKey(): Promise<never> {
    return Promise.reject(new Error('master wrap failed'));
  }
}

class CapturingDataProvider extends AuthenticatedStubDataCryptoProvider {
  readonly generated: Uint8Array[] = [];

  override generateKey(request: {
    purpose: 'tek' | 'eek';
    signal?: AbortSignal;
  }): Promise<{ keyMaterial: Uint8Array; keyFormatId: string }> {
    return super.generateKey(request).then((result) => {
      this.generated.push(result.keyMaterial);
      return result;
    });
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

/**
 * Seeds one full-mode cached row whose entry is mutated by `mutate` on cache
 * set, then reads it once (cache miss) so the next read is served from the
 * corrupted cache entry.
 */
async function seedCorruptedCachedRow(
  db: ReturnType<typeof createScriptedExecutor>,
  mutate: (rows: Array<Record<string, unknown>>) => void,
  secret: string,
): Promise<Record<string, any>> {
  const cache = new MutatingCache(mutate);
  configure(db, 'full', [EeCachedOrder], { cacheProvider: cache });
  db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
  db.expect(/INSERT INTO `ee_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `ee_cached_orders`/)
    .inTransaction()
    .returnsRows();
  const order = new EeCachedOrder();
  order.organization = { id: ORG_ID } as EeOrg;
  order.secret = secret;
  await EeCachedOrder.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
  )!;
  const row: Record<string, any> = {
    ...rowFromInsert(
      db.calls.find((call) =>
        call.sql.includes('INSERT INTO `ee_cached_orders`'),
      )!,
    ),
    uuid: order.uuid,
    organizationId: ORG_ID,
  };
  db.expect(/SELECT .* FROM `ee_cached_orders`/).returnsRows(row);
  db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
    versionRowFromKeyInsert(keyInsert),
  );
  await EeCachedOrder.find({ uuid: order.uuid } as any);
  db.assertComplete();
  return row;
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
    db.expect(/INSERT INTO `ee_full_orders`/)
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
      call.sql.includes('INSERT INTO `ee_full_orders`'),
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
    db.expect(/INSERT INTO `ee_tenant_orders`/)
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
      call.sql.includes('INSERT INTO `ee_tenant_orders`'),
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
    db.expect(/INSERT INTO `ee_entity_orders`/)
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
          call.sql.includes('INSERT INTO `ee_entity_orders`'),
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
    db.expect(/INSERT INTO `ee_composite_orders`/)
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
          call.sql.includes('INSERT INTO `ee_composite_orders`'),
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
    db.expect(/INSERT INTO `ee_full_orders`/).returnsRows();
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
    db.expect(/INSERT INTO `ee_full_orders`/)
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
          call.sql.includes('INSERT INTO `ee_full_orders`'),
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
    db.expect(/INSERT INTO `ee_full_orders`/)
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
      call.sql.includes('INSERT INTO `ee_full_orders`'),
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
    db.expect(/INSERT INTO `ee_full_orders`/)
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
          call.sql.includes('INSERT INTO `ee_full_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID_2,
    };

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(row);
    let error: unknown;
    try {
      await EeFullOrder.find({ uuid: row.uuid } as any);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/ENCRYPTION_TENANT_BINDING_MISMATCH/);
    expect(message).not.toContain(ORG_ID);
    expect(message).not.toContain(ORG_ID_2);
    db.assertComplete();
  });

  async function seedFullRow(
    db: ReturnType<typeof createScriptedExecutor>,
    secret = 'seed-secret',
    hidden = 'seed-hidden',
    orgId = ORG_ID,
    name = 'seed-name',
  ) {
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeFullOrder();
    order.organization = { id: orgId } as EeOrg;
    order.secret = secret;
    order.hidden = hidden;
    order.revision = 1;
    order.name = name;
    await EeFullOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ee_full_orders`'),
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
    db.expect(/INSERT INTO `ee_full_orders`/)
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
      .expect(/INSERT INTO `ee_tenant_orders`/)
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
          call.sql.includes('INSERT INTO `ee_tenant_orders`'),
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
      .expect(/INSERT INTO `ee_entity_orders`/)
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
          call.sql.includes('INSERT INTO `ee_entity_orders`'),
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
      db.expect(/INSERT INTO `ee_entity_orders`/)
        .outsideTransaction()
        .returnsRows();
      const row = new EeEntityOrder();
      row.secret = 'same-entity-plaintext';
      await EeEntityOrder.save(row);
    }
    db.assertComplete();
    const upserts = db.calls.filter((call) =>
      call.sql.includes('INSERT INTO `ee_entity_orders`'),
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
    db.expect(/INSERT INTO `ee_cached_orders`/)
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
          call.sql.includes('INSERT INTO `ee_cached_orders`'),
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
  it('rejects a duplicate envelope PK with INSERT instead of upserting partial ciphertext', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row, keyInsert } = await seedFullRow(db);

    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRowFromKeyInsert(keyInsert),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    db.expect(/INSERT INTO `ee_full_orders`/)
      .outsideTransaction()
      .throws(new Error('duplicate primary key'));

    const duplicate = new EeFullOrder();
    duplicate.uuid = row.uuid;
    duplicate.revision = row.revision;
    duplicate.organization = { id: ORG_ID } as EeOrg;
    duplicate.secret = 'replacement-secret';
    // hidden is intentionally omitted: an UPSERT would keep the old ciphertext.
    await expect(
      (
        getOrCreateRepository(EeFullOrder).persistence as unknown as {
          insert(entity: EeFullOrder): Promise<EeFullOrder>;
        }
      ).insert(duplicate),
    ).rejects.toThrow(/duplicate primary key/);
    db.assertComplete();
    expect(
      db.calls.some((call) =>
        call.sql.includes('UPSERT INTO `ee_full_orders`'),
      ),
    ).toBe(false);
  });

  it('opens an atomic transaction when an active context is not ambient and no {trx} was passed', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();

    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'detached-context';
    order.revision = 1;
    const context = createTransactionContext({
      transactionId: Symbol('foreign-trx'),
      trx: db.executor,
      db: db.executor,
      ambient: false,
    });
    await runWithTransactionContext(context, () => EeFullOrder.save(order));
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
  });

  it('wraps full-mode EEKs with the TEK provider after the data write provider changes', async () => {
    const db = createScriptedExecutor();
    const first = authenticatedStubEncryptionStack('full');
    const secondData = new AuthenticatedStubDataCryptoProvider(
      'acme.data-full:v2',
    );

    const applyConfig = (writeData: AuthenticatedStubDataCryptoProvider) => {
      configureEntities([EeOrg, EeFullOrder], {
        executor: db.executor,
        encryption: {
          mode: 'full',
          master: {
            readProviders: [first.master],
            writeProvider: first.master,
          },
          data: {
            readProviders: [first.data, secondData],
            writeProvider: writeData,
          },
          blindIndex: {
            readProviders: [first.blindIndex],
            writeProvider: first.blindIndex,
          },
        },
      });
    };

    applyConfig(first.data);
    const { keyInsert } = await seedFullRow(db);

    applyConfig(secondData);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRowFromKeyInsert(keyInsert),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    db.expect(/INSERT INTO `ee_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    const second = new EeFullOrder();
    second.organization = { id: ORG_ID } as EeOrg;
    second.secret = 'provider-switch';
    second.hidden = 'provider-switch-hidden';
    second.revision = 1;
    await EeFullOrder.save(second);
    db.assertComplete();

    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls
          .filter((call) => call.sql.includes('INSERT INTO `ee_full_orders`'))
          .at(-1)!,
      ),
      uuid: second.uuid,
      organizationId: ORG_ID,
    };
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.fields.secret.providerId).toBe(secondData.providerId);
    if (envelope.eek?.wrapping.kind === 'tek') {
      expect(envelope.eek.wrapping.reference.providerId).toBe(
        first.data.providerId,
      );
    }

    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const found = await EeFullOrder.find({ uuid: row.uuid } as any);
    db.assertComplete();
    expect(found?.secret).toBe('provider-switch');
  });

  it('fails closed when the primary MEK version changes between per-entity wraps', async () => {
    const db = createScriptedExecutor();
    const data = authenticatedStubEncryptionStack('shift');
    const master = new ShiftingMasterProvider();
    configureEntities([EeEntityOrder], {
      executor: db.executor,
      encryption: {
        mode: 'per-entity',
        master: { readProviders: [master], writeProvider: master },
        data: {
          readProviders: [data.data],
          writeProvider: data.data,
        },
        blindIndex: {
          readProviders: [data.blindIndex],
          writeProvider: data.blindIndex,
        },
      },
    });
    const order = new EeEntityOrder();
    order.secret = 'shifted-mek';
    await expect(EeEntityOrder.save(order)).rejects.toThrow(
      /ENCRYPTION_PROVIDER_INCOMPATIBLE/,
    );
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
    expect(master.calls).toBe(2);
  });

  it('compares a reused MEK reference against a string snapshot between wraps', async () => {
    const db = createScriptedExecutor();
    const stack = authenticatedStubEncryptionStack('reuse');
    const data = new CapturingDataProvider('acme.data-reuse:v1');
    const master = new ReusingReferenceMasterProvider();
    configureEntities([EeEntityOrder], {
      executor: db.executor,
      encryption: {
        mode: 'per-entity',
        master: { readProviders: [master], writeProvider: master },
        data: {
          readProviders: [data],
          writeProvider: data,
        },
        blindIndex: {
          readProviders: [stack.blindIndex],
          writeProvider: stack.blindIndex,
        },
      },
    });
    const order = new EeEntityOrder();
    order.secret = 'reused-mek';
    await expect(EeEntityOrder.save(order)).rejects.toThrow(
      /ENCRYPTION_PROVIDER_INCOMPATIBLE/,
    );
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
    expect(master.calls).toBe(2);
    expect(data.generated).toHaveLength(1);
    expect(data.generated[0].every((byte) => byte === 0)).toBe(true);
  });

  it('decrypts projected encrypted fields and name-only projections', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row, keyInsert } = await seedFullRow(
      db,
      'projected',
      'lazy-hidden',
    );

    const partial: Record<string, any> = {
      uuid: row.uuid,
      revision: row.revision,
      organizationId: row.organizationId,
      secret: row.secret,
      _ydb_enc_scheme: row._ydb_enc_scheme,
      _ydb_envelope: row._ydb_envelope,
    };
    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(partial);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const selected = await EeFullOrder.find({ uuid: row.uuid } as any, {
      select: ['secret'],
    });
    db.assertComplete();
    expect(selected?.secret).toBe('projected');
    expect((selected as any)?.hidden).toBeUndefined();
    const secretSql = db.calls.find((call) =>
      call.sql.includes('FROM `ee_full_orders`'),
    )!.sql;
    for (const column of ['uuid', 'revision', 'organizationId']) {
      expect(secretSql).toContain(`\`${column}\``);
    }

    const nameOnly: Record<string, any> = {
      uuid: row.uuid,
      revision: row.revision,
      organizationId: row.organizationId,
      name: 'projected-name',
      _ydb_enc_scheme: row._ydb_enc_scheme,
      _ydb_envelope: row._ydb_envelope,
    };
    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(nameOnly);
    const callsBeforeName = db.calls.length;
    const byName = await EeFullOrder.find({ uuid: row.uuid } as any, {
      select: ['name'],
    });
    db.assertComplete();
    expect(byName?.name).toBe('projected-name');
    expect(
      db.calls
        .slice(callsBeforeName)
        .some((call) => call.sql.includes('status, wrapped_key')),
    ).toBe(false);
    const nameSql = db.calls.at(-1)!.sql;
    for (const column of ['uuid', 'revision', 'organizationId']) {
      expect(nameSql).toContain(`\`${column}\``);
    }
  });

  it('fails lazy decryption when the live primary key is removed', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row, keyInsert } = await seedFullRow(db);
    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows({ ...row });
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const found = await EeFullOrder.find({ uuid: row.uuid } as any);
    delete (found as any).uuid;
    await expect(found!.decryptField('hidden')).rejects.toThrow(
      /complete live primary key/,
    );
    db.assertComplete();
  });

  it('validates envelope cache rows without a legacy provider', async () => {
    const db = createScriptedExecutor();
    const cache = new CorruptingCache();
    configure(db, 'full', [EeCachedOrder], { cacheProvider: cache });
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_cached_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeCachedOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'cache-secret';
    await EeCachedOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ee_cached_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };

    db.expect(/SELECT .* FROM `ee_cached_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    await EeCachedOrder.find({ uuid: order.uuid } as any);
    db.assertComplete();

    await expect(
      EeCachedOrder.find({ uuid: order.uuid } as any),
    ).rejects.toThrow(/ENCRYPTION_CACHE_INVALID/);
    db.assertComplete();
  });

  it('binds data parameters before mutating a caller-owned transaction', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/)
      .inTransaction()
      .returnsRows();
    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'bad-bind';
    order.revision = 1;
    (order as any).counter = {};
    await expect(
      db.transaction().execute(async (trx) => {
        await EeFullOrder.save(order, { trx });
      }),
    ).rejects.toThrow();
    db.assertComplete();
    expect(
      db.calls.some((call) =>
        call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
      ),
    ).toBe(false);
    expect(db.transactionEvents.at(-1)?.type).toBe('rollback');
  });

  it('accepts the resolved legacy blind-index fallback and hashes the domain preimage', async () => {
    const db = createScriptedExecutor();
    const stack = authenticatedStubEncryptionStack('legacy-bi');
    const blindIndex = new LegacyBlindIndexProvider();
    configureEntities([EeOrg, EeFullOrder], {
      executor: db.executor,
      encryption: {
        mode: 'full',
        master: {
          readProviders: [stack.master],
          writeProvider: stack.master,
        },
        data: {
          readProviders: [stack.data],
          writeProvider: stack.data,
        },
        legacy: { blindIndexProvider: blindIndex },
      },
    });
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_full_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'fallback-secret';
    order.hidden = 'fallback-hidden';
    order.revision = 1;
    await EeFullOrder.save(order);
    db.assertComplete();
    expect(blindIndex.preimages.length).toBeGreaterThanOrEqual(2);
    for (const preimage of blindIndex.preimages) {
      expect(preimage).toMatch(/^bd1:6:ee-org:/);
      expect(preimage).toContain('fallback-');
    }
  });

  it('resolves per-entity EEK unwrap through the effective master read set and maps key errors', async () => {
    const db = createScriptedExecutor();
    const masterA = new StubMasterKeyProvider('acme.mek-read-a:v1');
    const masterB = new StubMasterKeyProvider('acme.mek-read-b:v1');
    const data = new AuthenticatedStubDataCryptoProvider('acme.data-read:v1');
    const registry = buildEncryptionProviderRegistry({
      mode: 'per-entity',
      master: { readProviders: [masterA, masterB], writeProvider: masterB },
      data: { readProviders: [data], writeProvider: data },
    } as never);
    const service = new YdbKeyService({
      scopeName: 'narrow',
      store: new YdbTekStore({
        executor: db.executor,
        master: masterB,
        data,
      }),
      cache: new YdbTekKeyCache(),
      registry,
    });
    const eekA = {
      id: 'e1',
      version: '1',
      keyFormatId: data.keyFormatId,
      wrappedKey: 'AA==',
      wrapping: {
        kind: 'mek' as const,
        reference: {
          providerId: masterA.providerId,
          mekId: 'm',
          mekVersion: '1',
        },
      },
    };
    await expect(
      service.unwrapEek(
        eekA,
        {
          entityName: 'X',
          tableName: 'x',
          primaryKeyValue: 'pk',
          dataProviderId: data.providerId,
        },
        { masterProviders: [masterB] },
      ),
    ).rejects.toThrow(/ENCRYPTION_PROVIDER_NOT_REGISTERED/);

    const missing = new MissingMasterProvider('acme.mek-missing:v1');
    const missingRegistry = buildEncryptionProviderRegistry({
      mode: 'per-entity',
      master: { readProviders: [missing], writeProvider: missing },
      data: { readProviders: [data], writeProvider: data },
    } as never);
    const missingService = new YdbKeyService({
      scopeName: 'missing',
      store: new YdbTekStore({
        executor: db.executor,
        master: missing,
        data,
      }),
      cache: new YdbTekKeyCache(),
      registry: missingRegistry,
    });
    const eekMissing = {
      ...eekA,
      wrapping: {
        kind: 'mek' as const,
        reference: {
          providerId: missing.providerId,
          mekId: 'm',
          mekVersion: '1',
        },
      },
    };
    await expect(
      missingService.unwrapEek(
        eekMissing,
        {
          entityName: 'X',
          tableName: 'x',
          primaryKeyValue: 'pk',
          dataProviderId: data.providerId,
        },
        { masterProviders: [missing] },
      ),
    ).rejects.toThrow(/ENCRYPTION_KEY_NOT_FOUND/);

    const disabled = new DisabledMasterProvider('acme.mek-disabled:v1');
    const disabledRegistry = buildEncryptionProviderRegistry({
      mode: 'per-entity',
      master: { readProviders: [disabled], writeProvider: disabled },
      data: { readProviders: [data], writeProvider: data },
    } as never);
    const disabledService = new YdbKeyService({
      scopeName: 'disabled',
      store: new YdbTekStore({
        executor: db.executor,
        master: disabled,
        data,
      }),
      cache: new YdbTekKeyCache(),
      registry: disabledRegistry,
    });
    await expect(
      disabledService.unwrapEek(
        {
          ...eekA,
          wrapping: {
            kind: 'mek' as const,
            reference: {
              providerId: disabled.providerId,
              mekId: 'm',
              mekVersion: '1',
            },
          },
        },
        {
          entityName: 'X',
          tableName: 'x',
          primaryKeyValue: 'pk',
          dataProviderId: data.providerId,
        },
        { masterProviders: [disabled] },
      ),
    ).rejects.toThrow(/ENCRYPTION_KEY_DISABLED/);
    db.assertComplete();
  });

  it('keeps ordinary CRUD working for an envelope connection entity without encrypted fields', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EePlainAnchor]);
    db.expect(/UPSERT INTO `ee_plain_anchors`/)
      .outsideTransaction()
      .returnsRows();
    const anchor = new EePlainAnchor();
    anchor.name = 'plain-anchor';
    await EePlainAnchor.save(anchor);
    db.assertComplete();
    const insert = db.calls.find((call) =>
      call.sql.includes('UPSERT INTO `ee_plain_anchors`'),
    )!;
    expect(insert.sql).not.toContain('_ydb_enc_scheme');

    const row: Record<string, any> = {
      uuid: anchor.uuid,
      name: 'plain-anchor',
      _ydb_enc_scheme: null,
      _ydb_envelope: null,
    };
    db.expect(/SELECT .* FROM `ee_plain_anchors`/).returnsRows(row);
    const found = await EePlainAnchor.find({ uuid: anchor.uuid } as any);
    db.assertComplete();
    expect(found?.name).toBe('plain-anchor');
  });
  it('zeroizes generated EEK material when wrapping fails during preparation', async () => {
    const db = createScriptedExecutor();
    const data = new CapturingDataProvider('acme.data-zero:v1');
    const master = new ThrowingMasterProvider('acme.mek-zero:v1');
    configureEntities([EeEntityOrder], {
      executor: db.executor,
      encryption: {
        mode: 'per-entity',
        master: { readProviders: [master], writeProvider: master },
        data: { readProviders: [data], writeProvider: data },
        blindIndex: {
          readProviders: [],
          writeProvider: data as never,
        },
      },
    } as never);
    const order = new EeEntityOrder();
    order.secret = 'wrapping-failure';
    await expect(EeEntityOrder.save(order)).rejects.toThrow(
      /master wrap failed/,
    );
    db.assertComplete();
    expect(data.generated).toHaveLength(1);
    expect(data.generated[0].every((byte) => byte === 0)).toBe(true);
    expect(db.calls).toHaveLength(0);
  });

  it('zeroizes the request-local TEK copy after insert preparation', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, 'full', [EeFullOrder]);
    const captured: Uint8Array[] = [];
    const original = stack.data.encrypt.bind(stack.data);
    jest.spyOn(stack.data, 'encrypt').mockImplementation(async (request) => {
      captured.push(request.keyMaterial);
      return original(request);
    });
    const { keyInsert } = await seedFullRow(db);

    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows(
      stateRowFromKeyInsert(keyInsert),
    );
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'zero-tek';
    order.revision = 1;
    (order as any).counter = {};
    await expect(
      EeFullOrder.save(order, { trx: db.executor }),
    ).rejects.toThrow();
    db.assertComplete();
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[0].every((byte) => byte === 0)).toBe(true);
  });
  it('dooms a caller-owned transaction when cancellation happens after key rows', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const controller = new AbortController();
    db.expect(/SELECT tek_id, current_version, latest_version/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_full_orders`/)
      .inTransaction()
      .hangsUntilAbort();

    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'cancel-after-key';
    order.revision = 1;

    let saveError: unknown;
    await expect(
      db.transaction().execute(async (trx) => {
        const timer = setTimeout(() => controller.abort(), 0);
        try {
          await EeFullOrder.save(order, {
            trx,
            signal: controller.signal,
          });
        } catch (error) {
          saveError = error;
        } finally {
          clearTimeout(timer);
        }
      }),
    ).rejects.toThrow(/abort/i);
    db.assertComplete();
    expect(saveError).toBeInstanceOf(Error);
    expect(
      db.calls.some((call) =>
        call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
      ),
    ).toBe(true);
    expect(db.transactionEvents.at(-1)?.type).toBe('rollback');
  });

  it('dooms a caller-owned transaction when the post-key failure is undefined', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();

    const order = new EeFullOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'undefined-failure';
    order.revision = 1;

    let caught = false;
    await expect(
      db.transaction().execute(async (trx) => {
        const original = (trx as any).getMockImplementation();
        (trx as any).mockImplementation((strings: TemplateStringsArray) => {
          const query = original(strings);
          if (strings[0].includes('INSERT INTO `ee_full_orders`')) {
            query.then = (
              _resolve: unknown,
              reject: (reason?: unknown) => void,
            ) => reject(undefined);
          }
          return query;
        });
        try {
          await EeFullOrder.save(order, { trx });
        } catch (error) {
          expect(error).toBeUndefined();
          caught = true;
        }
      }),
    ).rejects.toThrow(/failed after key rows/);
    db.assertComplete();
    expect(caught).toBe(true);
    expect(db.transactionEvents.at(-1)?.type).toBe('rollback');
  });

  it('rejects a master that returns a stable but foreign provider id', async () => {
    const db = createScriptedExecutor();
    const data = authenticatedStubEncryptionStack('foreign');
    const master = new ForeignMasterProvider();
    configureEntities([EeEntityOrder], {
      executor: db.executor,
      encryption: {
        mode: 'per-entity',
        master: { readProviders: [master], writeProvider: master },
        data: {
          readProviders: [data.data],
          writeProvider: data.data,
        },
        blindIndex: {
          readProviders: [data.blindIndex],
          writeProvider: data.blindIndex,
        },
      },
    });
    const order = new EeEntityOrder();
    order.secret = 'foreign-mek';
    await expect(EeEntityOrder.save(order)).rejects.toThrow(
      /ENCRYPTION_PROVIDER_INCOMPATIBLE/,
    );
    db.assertComplete();
    expect(master.calls).toBe(1);
    expect(db.calls).toHaveLength(0);
  });

  it('validates the tenant for a lazy-only projection with mismatched raw tenant', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [EeFullOrder]);
    const { row } = await seedFullRow(db);
    const lazyOnly: Record<string, any> = {
      uuid: row.uuid,
      revision: row.revision,
      organizationId: ORG_ID_2,
      hidden: row.hidden,
      _ydb_enc_scheme: row._ydb_enc_scheme,
      _ydb_envelope: row._ydb_envelope,
    };
    db.expect(/SELECT .* FROM `ee_full_orders`/).returnsRows(lazyOnly);
    await expect(
      EeFullOrder.find({ uuid: row.uuid, revision: row.revision } as any, {
        select: ['hidden'],
      }),
    ).rejects.toThrow(/ENCRYPTION_TENANT_BINDING_MISMATCH/);
    db.assertComplete();
  });

  it('rejects cached envelope rows with absent scheme/envelope columns', async () => {
    const db = createScriptedExecutor();
    const cache = new MutatingCache((rows) => {
      delete rows[0]._ydb_enc_scheme;
      delete rows[0]._ydb_envelope;
    });
    configure(db, 'full', [EeCachedOrder], { cacheProvider: cache });
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_cached_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeCachedOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'cache-absent-columns';
    await EeCachedOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ee_cached_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };
    db.expect(/SELECT .* FROM `ee_cached_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    await EeCachedOrder.find({ uuid: order.uuid } as any);
    db.assertComplete();

    await expect(
      EeCachedOrder.find({ uuid: order.uuid } as any),
    ).rejects.toThrow(/ENCRYPTION_CACHE_INVALID/);
    db.assertComplete();
  });

  it('rejects a cached NULL scheme with non-null envelope bytes', async () => {
    const db = createScriptedExecutor();
    const cache = new MutatingCache((rows) => {
      rows[0]._ydb_enc_scheme = null;
    });
    configure(db, 'full', [EeCachedOrder], { cacheProvider: cache });
    db.expect(/SELECT tek_id, current_version, latest_version/).returnsRows();
    db.expect(/INSERT INTO `ee_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ee_cached_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new EeCachedOrder();
    order.organization = { id: ORG_ID } as EeOrg;
    order.secret = 'cache-inconsistent';
    await EeCachedOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ee_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromInsert(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ee_cached_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };
    db.expect(/SELECT .* FROM `ee_cached_orders`/).returnsRows(row);
    db.expect(/SELECT `key_version`, tek_id, status, wrapped_key/).returnsRows(
      versionRowFromKeyInsert(keyInsert),
    );
    await EeCachedOrder.find({ uuid: order.uuid } as any);
    db.assertComplete();

    await expect(
      EeCachedOrder.find({ uuid: order.uuid } as any),
    ).rejects.toThrow(/ENCRYPTION_CACHE_INVALID/);
    db.assertComplete();
  });

  it('rejects a cached scheme that does not match the envelope mode', async () => {
    const db = createScriptedExecutor();
    const row = await seedCorruptedCachedRow(
      db,
      (rows) => {
        rows[0]._ydb_enc_scheme = 'per-tenant';
      },
      'cache-scheme-mismatch',
    );

    await expect(EeCachedOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_CACHE_INVALID/,
    );
    db.assertComplete();
  });

  it('rejects an unsupported cached envelope scheme', async () => {
    const db = createScriptedExecutor();
    const row = await seedCorruptedCachedRow(
      db,
      (rows) => {
        rows[0]._ydb_enc_scheme = 'sealed';
      },
      'cache-scheme-unsupported',
    );

    await expect(EeCachedOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_CACHE_INVALID/,
    );
    db.assertComplete();
  });

  it('rejects a cached envelope that cannot be decoded', async () => {
    const db = createScriptedExecutor();
    const row = await seedCorruptedCachedRow(
      db,
      (rows) => {
        rows[0]._ydb_envelope = new TextEncoder().encode(
          '{"format":"ydb-orm.envelope/v9","mode":"full","fields":{}}',
        );
      },
      'cache-envelope-undecodable',
    );

    await expect(EeCachedOrder.find({ uuid: row.uuid } as any)).rejects.toThrow(
      /ENCRYPTION_CACHE_INVALID/,
    );
    db.assertComplete();
  });
});
