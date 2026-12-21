import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTekStore,
  YdbTenant,
  YdbTenantEntity,
  configureEntities,
  decodeEnvelope,
  resolveTenantBinding,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  StubBlindIndexProvider,
  authenticatedStubEncryptionStack,
} from './helpers/envelope-providers.js';
import {
  encodeEntityDomainPreimage,
  encodeTenantDomainPreimage,
} from '../src/encryption/blind-index/domain.js';
import type { YdbEnvelopeBlindIndexProvider } from '../src/index.js';

/**
 * WS3b2 scripted blind-index contracts (spec §13, contract H.3/H.4):
 * tenant/entity domains, stable values across restarts and key rotation,
 * tenant moves, pre-resolution, cross-tenant rejection, legacy dual-search and
 * multi-provider candidate deduplication.
 */

@YdbTenantEntity({ name: 'bi-org', keysTable: 'bi_org_tenant_keys' })
@YdbEntity('bi_orgs')
class BiOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('bi_full_orders')
class BiFullOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => BiOrg)
  declare organization: BiOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('bi_tenant_orders')
class BiTenantOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => BiOrg)
  declare organization: BiOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('bi_entity_orders')
class BiEntityOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

const ORG_A = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_B = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';
const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /SELECT `key_version`, tek_id, status, wrapped_key/;

type Db = ReturnType<typeof createScriptedExecutor>;
type Stack = ReturnType<typeof authenticatedStubEncryptionStack>;

/** Legacy provider: prefix ciphertext so the old path is observable. */
class LegacyProvider {
  encrypt(plaintext: string): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode(`legacy:${plaintext}`));
  }

  decrypt(ciphertext: Uint8Array): Promise<string> {
    const text = new TextDecoder().decode(ciphertext);
    if (!text.startsWith('legacy:')) throw new Error('bad legacy ciphertext');
    return Promise.resolve(text.slice('legacy:'.length));
  }
}

/** Two provider IDs returning the same hash: exercises candidate dedupe. */
class SharedHashBlindIndexProvider implements YdbEnvelopeBlindIndexProvider {
  constructor(readonly providerId: string) {}

  hash(
    preimage: string,
    context: {
      tableName: string;
      fieldName: string;
    },
  ): Promise<string> {
    return Promise.resolve(
      `${context.tableName}|${context.fieldName}|${preimage.length}|${preimage}`,
    );
  }
}

function configure(
  db: Db,
  mode: 'full' | 'per-tenant' | 'per-entity',
  entities: any[],
  extra: {
    blindIndexRead?: YdbEnvelopeBlindIndexProvider[];
    blindIndexWrite?: YdbEnvelopeBlindIndexProvider;
    legacy?: {
      encryptionProvider: LegacyProvider;
      blindIndexProvider: StubBlindIndexProvider;
      readFallback: boolean;
    };
  } = {},
): Stack {
  const stack = authenticatedStubEncryptionStack(mode);
  configureEntities([BiOrg, ...entities], {
    executor: db.executor,
    encryption: {
      mode,
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: extra.blindIndexRead ?? [stack.blindIndex],
        writeProvider: extra.blindIndexWrite ?? stack.blindIndex,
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
  const value = call.params[name] as { value?: unknown; item?: unknown };
  if (value !== null && typeof value === 'object') {
    if ('value' in value) return value.value as T;
    if ('item' in value) return value.item as T;
  }
  return value as T;
}

/** Reads a SET parameter by its logical column. */
function setParam<T = unknown>(
  call: { sql: string; params: Record<string, unknown> },
  column: string,
): T {
  const match = new RegExp('`' + column + '` = \\$([A-Za-z0-9_]+)').exec(
    call.sql,
  );
  if (!match) throw new Error(`no SET parameter for ${column}`);
  return rawParam<T>(call, match[1]);
}

function paramValues(call: { params: Record<string, unknown> }): unknown[] {
  return Object.entries(call.params).map(([name]) => rawParam(call, name));
}

function rowFromCall(call: {
  params: Record<string, unknown>;
}): Record<string, any> {
  const row: Record<string, any> = {};
  for (const name of Object.keys(call.params)) {
    if (name === 'envelope_cas') continue;
    row[name] = rawParam(call, name);
  }
  return row;
}

function keyParams(call: { params: Record<string, unknown> }, prefix: string) {
  return {
    key_version: rawParam(call, `${prefix}_key_version`),
    tek_id: rawParam(call, `${prefix}_tek_id`),
    status: rawParam(call, `${prefix}_status`),
    wrapped_key: rawParam(call, `${prefix}_wrapped_key`),
    mek_provider_id: rawParam(call, `${prefix}_mek_provider_id`),
    mek_id: rawParam(call, `${prefix}_mek_id`),
    mek_version: rawParam(call, `${prefix}_mek_version`),
    data_provider_id: rawParam(call, `${prefix}_data_provider_id`),
    key_format_id: rawParam(call, `${prefix}_key_format_id`),
    wrap_algorithm_id: rawParam(call, `${prefix}_wrap_algorithm_id`),
    created_at: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function tenantPk(orgId: string): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', orgId]]]);
}

function tenantHash(
  providerId: string,
  orgId: string,
  plaintext: string,
): string {
  const encoded = encodeTenantDomainPreimage(
    'bi-org',
    tenantPk(orgId),
    plaintext,
  );
  // The stub's output is deterministic and does not use PK/AAD.
  return `${providerId}|bi_full_orders|secret|${encoded.length}|${encoded}`;
}

function tenantOrderHash(
  providerId: string,
  orgId: string,
  plaintext: string,
  table = 'bi_tenant_orders',
): string {
  const encoded = encodeTenantDomainPreimage(
    'bi-org',
    tenantPk(orgId),
    plaintext,
  );
  return `${providerId}|${table}|secret|${encoded.length}|${encoded}`;
}

async function seedFull(
  db: Db,
  secret: string,
  orgId = ORG_A,
): Promise<Record<string, any>> {
  db.expect(STATE_SELECT).returnsRows();
  db.expect(/INSERT INTO `bi_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `bi_full_orders`/)
    .inTransaction()
    .returnsRows();
  const order = new BiFullOrder();
  order.organization = { id: orgId } as BiOrg;
  order.secret = secret;
  await BiFullOrder.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `bi_org_tenant_keys`'),
  )!;
  const dataInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `bi_full_orders`'),
  )!;
  return {
    ...rowFromCall(dataInsert),
    uuid: order.uuid,
    organizationId: orgId,
    keyVersion: keyParams(keyInsert, 'r1'),
    keyState: {
      tek_id: rawParam(keyInsert, 'r0_tek_id'),
      current_version: rawParam(keyInsert, 'r0_current_version'),
      latest_version: rawParam(keyInsert, 'r0_latest_version'),
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    },
  };
}

function expectSearch(
  db: Db,
  table: string,
  row: Record<string, any>,
  options: { version?: Record<string, any>; versionSelects?: number } = {},
): void {
  db.expect(new RegExp(`SELECT .* FROM \`${table}\``)).returnsRows({ ...row });
  for (let index = 0; index < (options.versionSelects ?? 1); index += 1) {
    db.expect(VERSION_SELECT).returnsRows(options.version ?? {});
  }
}

describe('WS3b2 blind index: tenant domains', () => {
  it('hashes the same plaintext differently per tenant', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    const rowA = await seedFull(db, 'same-secret', ORG_A);

    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `bi_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `bi_full_orders`/)
      .inTransaction()
      .returnsRows();
    const orderB = new BiFullOrder();
    orderB.organization = { id: ORG_B } as BiOrg;
    orderB.secret = 'same-secret';
    await BiFullOrder.save(orderB);
    db.assertComplete();
    const keyInsertB = db.calls
      .filter((call) => call.sql.includes('INSERT INTO `bi_org_tenant_keys`'))
      .at(-1)!;
    const rowB: Record<string, any> = {
      ...rowFromCall(
        db.calls
          .filter((call) => call.sql.includes('INSERT INTO `bi_full_orders`'))
          .at(-1)!,
      ),
      uuid: orderB.uuid,
      organizationId: ORG_B,
      keyVersion: keyParams(keyInsertB, 'r1'),
    };

    const providerId = 'acme.bi-full:v1';
    expect(rowA.secret_bi).not.toBe(rowB.secret_bi);
    expect(rowA.secret_bi).toBe(tenantHash(providerId, ORG_A, 'same-secret'));
    expect(rowB.secret_bi).toBe(tenantHash(providerId, ORG_B, 'same-secret'));
  });

  it('keeps hashes stable across restarts (fresh configuration)', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    const seeded = await seedFull(db, 'stable-secret', ORG_A);

    // A fresh configuration with the same provider IDs and tenant identity.
    configure(db, 'full', [BiFullOrder]);
    expectSearch(db, 'bi_full_orders', seeded, {
      version: seeded.keyVersion,
    });
    const found = await BiFullOrder.find({
      organizationId: ORG_A,
      secret: 'stable-secret',
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('stable-secret');
    const search = db.calls.at(-2)!;
    expect(paramValues(search)).toContain(seeded.secret_bi);
  });

  it('does not change the tenant-domain hash when the TEK rotates', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, 'per-tenant', [BiTenantOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `bi_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `bi_tenant_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new BiTenantOrder();
    order.organization = { id: ORG_A } as BiOrg;
    order.secret = 'rotating-secret';
    await BiTenantOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `bi_org_tenant_keys`'),
    )!;
    const seededRow: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `bi_tenant_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_A,
    };
    const state = {
      tek_id: rawParam(keyInsert, 'r0_tek_id'),
      current_version: rawParam(keyInsert, 'r0_current_version'),
      latest_version: rawParam(keyInsert, 'r0_latest_version'),
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    };
    const version = keyParams(keyInsert, 'r1');

    const binding = resolveTenantBinding(BiTenantOrder);
    if (!binding) throw new Error('no tenant binding');
    const store = new YdbTekStore({
      executor: db.executor,
      master: stack.master,
      data: stack.data,
    });
    db.expect(STATE_SELECT).returnsRows({ ...state });
    db.expect(/INSERT INTO `bi_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `bi_org_tenant_keys`/)
      .inTransaction()
      .returnsRows({ current_version: 2n });
    await store.rotateTekFamily(binding.descriptor, {
      name: binding.descriptor.name,
      primaryKeyValue: tenantPk(ORG_A),
    });
    db.assertComplete();
    const rotated = keyParams(
      db.calls
        .filter((call) => call.sql.includes('INSERT INTO `bi_org_tenant_keys`'))
        .at(-1)!,
      'r0',
    );

    // Load, then save the same plaintext after rotation.
    db.expect(/SELECT .* FROM `bi_tenant_orders`/).returnsRows({
      ...seededRow,
    });
    db.expect(VERSION_SELECT).returnsRows(version);
    const loaded = await BiTenantOrder.find({
      uuid: seededRow.uuid,
      organizationId: ORG_A,
    } as any);
    db.assertComplete();
    expect(loaded).not.toBeNull();

    db.expect(STATE_SELECT).returnsRows({
      ...state,
      current_version: 2n,
      latest_version: 2n,
    });
    db.expect(VERSION_SELECT).returnsRows(rotated);
    db.expect(/UPDATE `bi_tenant_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        organizationId: ORG_A,
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });
    loaded!.secret = 'rotating-secret';
    await BiTenantOrder.save(loaded!);
    db.assertComplete();

    const update = db.calls.at(-1)!;
    expect(setParam(update, 'secret_bi')).toBe(seededRow.secret_bi);
  });

  it('recomputes every tenant-domain hash on a tenant move', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    const seeded = await seedFull(db, 'moved-secret', ORG_A);

    db.expect(/SELECT .* FROM `bi_full_orders`/).returnsRows({ ...seeded });
    db.expect(VERSION_SELECT).returnsRows(seeded.keyVersion);
    const loaded = await BiFullOrder.find({
      uuid: seeded.uuid,
      organizationId: ORG_A,
    } as any);
    db.assertComplete();

    db.expect(/SELECT .* FROM `bi_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.keyVersion);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `bi_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `bi_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: seeded._ydb_enc_scheme,
        _ydb_envelope: seeded._ydb_envelope,
      });
    loaded!.organization = { id: ORG_B } as BiOrg;
    await BiFullOrder.save(loaded!);
    db.assertComplete();

    const update = db.calls.at(-1)!;
    const newHash = setParam<string>(update, 'secret_bi');
    expect(newHash).not.toBe(seeded.secret_bi);
    expect(newHash).toBe(tenantHash('acme.bi-full:v1', ORG_B, 'moved-secret'));
    const envelope = decodeEnvelope(setParam(update, '_ydb_envelope'));
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_B);
  });

  it('resolves tenant through a projection SELECT when only the PK is fixed', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    const seeded = await seedFull(db, 'pre-resolved', ORG_A);

    db.expect(/SELECT `uuid`, `organizationId` FROM `bi_full_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seeded.uuid,
        organizationId: ORG_A,
      });
    expectSearch(db, 'bi_full_orders', seeded, {
      version: seeded.keyVersion,
    });
    const found = await BiFullOrder.find({
      uuid: seeded.uuid,
      secret: 'pre-resolved',
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('pre-resolved');
    const projection = db.calls.find((call) =>
      call.sql.startsWith('SELECT `uuid`, `organizationId`'),
    )!;
    expect(projection.sql).not.toContain('_ydb_envelope');
    const search = db.calls.at(-2)!;
    expect(paramValues(search)).toContain(seeded.secret_bi);
  });

  it('applies an outer fixed tenant to every $or branch', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    db.expect(/SELECT .* FROM `bi_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    await BiFullOrder.find({
      organizationId: ORG_A,
      $or: [{ secret: 'left' }, { secret: 'right' }],
    } as any);
    db.assertComplete();
    expect(db.calls).toHaveLength(1);
    const search = db.calls[0];
    expect(search.sql).not.toContain('SELECT `uuid`, `organizationId`');
    const hashes = paramValues(search)
      .filter((value) => typeof value === 'string' && value.includes('bd1:'))
      .sort();
    expect(hashes).toEqual(
      [
        tenantHash('acme.bi-full:v1', ORG_A, 'left'),
        tenantHash('acme.bi-full:v1', ORG_A, 'right'),
      ].sort(),
    );
  });

  it('pins the H.3 domain preimage formats byte-for-byte', () => {
    const pk = tenantPk(ORG_A);
    expect(pk).toHaveLength(64);
    expect(encodeTenantDomainPreimage('org', pk, 'top-secret')).toBe(
      'bd1:3:org:64:["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]:10:top-secret',
    );
    expect(encodeEntityDomainPreimage('tbl', 'top-secret')).toBe(
      'bd1e:3:tbl:10:top-secret',
    );
    // Lengths are JavaScript UTF-16 code units, not bytes.
    expect(encodeEntityDomainPreimage('tbl', 'пароль')).toBe(
      'bd1e:3:tbl:6:пароль',
    );
    expect(encodeEntityDomainPreimage('tbl', '🔐')).toBe('bd1e:3:tbl:2:🔐');
    expect(encodeTenantDomainPreimage('орг', pk, 'секрет')).toBe(
      `bd1:3:орг:64:${pk}:6:секрет`,
    );
  });

  it('rejects a mixed $or where one blind-index branch has no tenant', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    await expect(
      BiFullOrder.find({
        $or: [
          { organizationId: ORG_A, secret: 'fixed' },
          { secret: 'unfixed' },
        ],
      } as any),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_UNRESOLVED' });
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('resolves a mixed $or through a globally fixed complete PK', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    db.expect(/SELECT `uuid`, `organizationId` FROM `bi_full_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: '11111111-1111-4111-8111-111111111111',
        organizationId: ORG_A,
      });
    db.expect(/SELECT .* FROM `bi_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    await BiFullOrder.find({
      uuid: '11111111-1111-4111-8111-111111111111',
      $or: [{ organizationId: ORG_A, secret: 'fixed' }, { secret: 'unfixed' }],
    } as any);
    db.assertComplete();
    const search = db.calls.at(-1)!;
    const hashes = paramValues(search).filter(
      (value) => typeof value === 'string' && value.includes('bd1:'),
    );
    expect(hashes).toHaveLength(2);
    for (const hash of hashes) {
      expect(hash).toContain(`bd1:6:bi-org:64:`);
      expect(hash).toContain(ORG_A);
    }
  });

  it('rejects a cross-tenant $or before any SQL', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    await expect(
      BiFullOrder.find({
        $or: [
          { organizationId: ORG_A, secret: 'x' },
          { organizationId: ORG_B, secret: 'x' },
        ],
      } as any),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_UNRESOLVED' });
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('rejects a multi-tenant $in before any SQL', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder]);
    await expect(
      BiFullOrder.find({
        organizationId: { $in: [ORG_A, ORG_B] },
        secret: 'x',
      } as any),
    ).rejects.toThrow(/cross-tenant/);
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('adds the legacy preimage only when legacy.readFallback is enabled', async () => {
    const legacy = {
      encryptionProvider: new LegacyProvider(),
      blindIndexProvider: new StubBlindIndexProvider('legacy.bi:v1'),
      readFallback: true,
    };
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder], { legacy });
    const seeded = await seedFull(db, 'dual-search', ORG_A);

    expectSearch(db, 'bi_full_orders', seeded, {
      version: seeded.keyVersion,
    });
    const found = await BiFullOrder.find({
      organizationId: ORG_A,
      secret: 'dual-search',
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('dual-search');

    const search = db.calls.at(-2)!;
    expect(search.sql).toContain('`secret_bi` IN (');
    const candidates = paramValues(search);
    expect(candidates).toContain(seeded.secret_bi);
    expect(candidates).toContain(
      `legacy.bi:v1|bi_full_orders|secret|11|dual-search`,
    );
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it('searches only the new domain when readFallback is disabled', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder], {
      legacy: {
        encryptionProvider: new LegacyProvider(),
        blindIndexProvider: new StubBlindIndexProvider('legacy.bi:v1'),
        readFallback: false,
      },
    });
    const seeded = await seedFull(db, 'single-domain', ORG_A);

    expectSearch(db, 'bi_full_orders', seeded, {
      version: seeded.keyVersion,
    });
    await BiFullOrder.find({
      organizationId: ORG_A,
      secret: 'single-domain',
    } as any);
    db.assertComplete();
    const search = db.calls.at(-2)!;
    expect(search.sql).not.toContain('`secret_bi` IN (');
    expect(paramValues(search)).toContain(seeded.secret_bi);
  });

  it('deduplicates candidates from multiple read providers', async () => {
    const first = new SharedHashBlindIndexProvider('dedupe.one:v1');
    const second = new SharedHashBlindIndexProvider('dedupe.two:v1');
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder], {
      blindIndexRead: [first, second],
      blindIndexWrite: first,
    });
    const seeded = await seedFull(db, 'deduped-secret', ORG_A);

    expectSearch(db, 'bi_full_orders', seeded, {
      version: seeded.keyVersion,
    });
    await BiFullOrder.find({
      organizationId: ORG_A,
      secret: 'deduped-secret',
    } as any);
    db.assertComplete();
    const search = db.calls.at(-2)!;
    const hashParams = paramValues(search).filter(
      (value) => typeof value === 'string' && value.includes('bd1:'),
    );
    expect(hashParams).toHaveLength(1);
    expect(hashParams[0]).toBe(seeded.secret_bi);
  });

  it('writes the blind index with the write provider only', async () => {
    const read = new StubBlindIndexProvider('read-only.bi:v1');
    const write = new StubBlindIndexProvider('write-only.bi:v1');
    const db = createScriptedExecutor();
    configure(db, 'full', [BiFullOrder], {
      blindIndexRead: [read, write],
      blindIndexWrite: write,
    });
    const seeded = await seedFull(db, 'write-provider', ORG_A);
    expect(seeded.secret_bi.startsWith('write-only.bi:v1|')).toBe(true);
  });

  it('uses the entity domain for per-entity mode without a tenant', async () => {
    const db = createScriptedExecutor();
    configure(db, 'per-entity', [BiEntityOrder]);
    db.expect(/INSERT INTO `bi_entity_orders`/)
      .outsideTransaction()
      .returnsRows();
    const order = new BiEntityOrder();
    order.secret = 'entity-domain';
    await BiEntityOrder.save(order);
    db.assertComplete();
    const insert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `bi_entity_orders`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromCall(insert),
      uuid: order.uuid,
    };
    const preimage = `bd1e:16:bi_entity_orders:13:entity-domain`;
    expect(row.secret_bi).toBe(
      `acme.bi-per-entity:v1|bi_entity_orders|secret|${preimage.length}|${preimage}`,
    );

    db.expect(/SELECT .* FROM `bi_entity_orders`/).returnsRows({ ...row });
    // per-entity decrypt unwraps the MEK-wrapped EEK without a key-table read.
    const found = await BiEntityOrder.find({
      uuid: order.uuid,
      secret: 'entity-domain',
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('entity-domain');
  });
});

void tenantOrderHash;
