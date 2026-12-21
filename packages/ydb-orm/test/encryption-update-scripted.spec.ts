import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbSecurityAAD,
  YdbTekStore,
  YdbTenant,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  decodeEnvelope,
  inc,
  resolveTenantBinding,
  type Utf8,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  AuthenticatedStubDataCryptoProvider,
  authenticatedStubEncryptionStack,
} from './helpers/envelope-providers.js';

@YdbTenantEntity({ name: 'ue-org', keysTable: 'ue_org_tenant_keys' })
@YdbEntity('ue_orgs')
class UeOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbExtendedTenant('ue-region', { keysTable: 'ue_region_tenant_keys' })
class UeRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEntity('ue_full_orders')
class UeFullOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => UeOrg)
  declare organization: UeOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  declare revision: number;
}

@YdbEntity('ue_tenant_orders')
class UeTenantOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => UeOrg)
  declare organization: UeOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;
}

@YdbEntity('ue_entity_orders')
class UeEntityOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('ue_composite_orders')
class UeCompositeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => UeRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => UeRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbEncrypted()
  declare secret: string;
}

@YdbExtendedTenant('ue-bytes-tenant', { keysTable: 'ue_bytes_tenant_keys' })
class UeBytesTenant {
  @YdbExtendedTenantPK('Bytes')
  declare id: Uint8Array;
}

@YdbEntity('ue_rekey_orders')
class UeRekeyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Bytes')
  @YdbSecurityAAD()
  @YdbTenantKey(() => UeBytesTenant, (tenant) => tenant.id)
  declare tenantBytes: Uint8Array;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

/** Minimal legacy provider: prefix ciphertext, decrypt by stripping it. */
class LegacyProvider {
  encrypt(plaintext: string): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode(`legacy:${plaintext}`));
  }

  decrypt(ciphertext: Uint8Array): Promise<string> {
    const text = new TextDecoder().decode(ciphertext);
    if (!text.startsWith('legacy:')) {
      throw new Error('legacy provider: bad ciphertext');
    }
    return Promise.resolve(text.slice('legacy:'.length));
  }
}

const ORG_ID = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_ID_2 = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';

type Db = ReturnType<typeof createScriptedExecutor>;

function configure(
  db: Db,
  mode: 'full' | 'per-tenant' | 'per-entity',
  entities: any[],
  extra: { eekLifetime?: 'persistent' | 'per-write'; legacy?: any } = {},
) {
  const stack = authenticatedStubEncryptionStack(mode);
  configureEntities([UeOrg, ...entities], {
    executor: db.executor,
    encryption: {
      mode,
      ...(extra.eekLifetime ? { eekLifetime: extra.eekLifetime } : {}),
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

/** Decodes an envelope UPDATE whose SET parameters are opaque (`s0`, `s1`, …). */
function setRow(call: {
  sql: string;
  params: Record<string, unknown>;
}): Record<string, any> {
  const row: Record<string, any> = {};
  const match = /\bSET (.*?) WHERE /s.exec(call.sql);
  if (!match) return row;
  for (const fragment of match[1].split(', ')) {
    const parsed = /^`([^`]+)` = \$([A-Za-z0-9_]+)$/.exec(fragment);
    if (parsed) row[parsed[1]] = rawParam(call, parsed[2]);
  }
  return row;
}

function keyVersionRow(
  call: { params: Record<string, unknown> },
  prefix = 'r1',
): Record<string, any> {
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

function versionRowFromKeyInsert(call: {
  params: Record<string, unknown>;
}): Record<string, any> {
  return keyVersionRow(call, 'r1');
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

const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /SELECT `key_version`, tek_id, status, wrapped_key/;

interface SeededRow {
  row: Record<string, any>;
  keyInsert: { params: Record<string, unknown> };
  state: Record<string, any>;
  version: Record<string, any>;
}

async function seedFull(
  db: Db,
  options: {
    secret?: string;
    hidden?: string;
    orgId?: string;
    name?: string;
  } = {},
): Promise<SeededRow> {
  const orgId = options.orgId ?? ORG_ID;
  db.expect(STATE_SELECT).returnsRows();
  db.expect(/INSERT INTO `ue_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `ue_full_orders`/)
    .inTransaction()
    .returnsRows();
  const order = new UeFullOrder();
  order.organization = { id: orgId } as UeOrg;
  order.secret = options.secret ?? 'seed-secret';
  order.hidden = options.hidden ?? 'seed-hidden';
  order.revision = 1;
  order.name = options.name ?? 'seed-name';
  await UeFullOrder.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ue_org_tenant_keys`'),
  )!;
  const dataInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ue_full_orders`'),
  )!;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      organizationId: orgId,
    },
    keyInsert,
    state: stateRowFromKeyInsert(keyInsert),
    version: versionRowFromKeyInsert(keyInsert),
  };
}

/**
 * Creates a real TEK version 2 through the store so its wrap AAD matches the
 * persisted version (a hand-built row would not authenticate).
 */
async function rotateTek(
  db: Db,
  stack: ReturnType<typeof authenticatedStubEncryptionStack>,
  state: Record<string, any>,
  orgId = ORG_ID,
): Promise<{ state: Record<string, any>; version: Record<string, any> }> {
  const binding = resolveTenantBinding(UeFullOrder);
  if (!binding) throw new Error('UeFullOrder has no tenant binding');
  const store = new YdbTekStore({
    executor: db.executor,
    master: stack.master,
    data: stack.data,
  });
  const identity = {
    name: binding.descriptor.name,
    primaryKeyValue: JSON.stringify([
      'pk:v1',
      binding.columns.map((column) => [column.property, column.type, orgId]),
    ]),
  };
  db.expect(STATE_SELECT).returnsRows({ ...state });
  db.expect(/INSERT INTO `ue_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/UPDATE `ue_org_tenant_keys`/)
    .inTransaction()
    .returnsRows({ current_version: 2n });
  await store.rotateTekFamily(binding.descriptor, identity);
  db.assertComplete();
  const insert = db.calls
    .filter((call) => call.sql.includes('INSERT INTO `ue_org_tenant_keys`'))
    .at(-1)!;
  return {
    state: { ...state, current_version: 2n, latest_version: 2n },
    version: keyVersionRow(insert, 'r0'),
  };
}

/** Loads a row through the public read pipeline (captures stored state). */ async function loadRow(
  db: Db,
  table: string,
  row: Record<string, any>,
  where: Record<string, unknown>,
  keyVersion?: Record<string, any>,
): Promise<any> {
  db.expect(new RegExp(`SELECT .* FROM \`${table}\``)).returnsRows({
    ...row,
  });
  if (keyVersion) {
    db.expect(VERSION_SELECT).returnsRows({ ...keyVersion });
  }
  const found =
    table === 'ue_full_orders'
      ? await UeFullOrder.find(where as any)
      : table === 'ue_tenant_orders'
        ? await UeTenantOrder.find(where as any)
        : table === 'ue_entity_orders'
          ? await UeEntityOrder.find(where as any)
          : table === 'ue_rekey_orders'
            ? await UeRekeyOrder.find(where as any)
            : await UeCompositeOrder.find(where as any);
  db.assertComplete();
  return found;
}

function updateCall(db: Db, table: string) {
  const call = db.calls
    .filter((candidate) => candidate.sql.includes(`UPDATE \`${table}\``))
    .at(-1);
  if (!call) throw new Error(`no UPDATE on ${table}`);
  return call;
}

describe('WS3b1 scripted save/update', () => {
  it('ordinary full save reuses the EEK, re-encrypts supplied plaintext and passes lazy ciphertext through', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder]);
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
      },
      seeded.version,
    );

    loaded.secret = 'changed-secret';
    loaded.name = 'renamed';
    db.expect(STATE_SELECT).returnsRows(seeded.state);
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
    db.expect(/UPDATE `ue_full_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_ID,
        name: 'renamed',
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    const saved = await UeFullOrder.save(loaded);
    db.assertComplete();

    const update = updateCall(db, 'ue_full_orders');
    const row = setRow(update);
    expect(update.sql).not.toContain('envelope_cas');
    expect(row._ydb_enc_scheme).toBe('full');
    const envelope = decodeEnvelope(row._ydb_envelope);
    const oldEnvelope = decodeEnvelope(seeded.row._ydb_envelope);
    expect(envelope.eek?.id).toBe(oldEnvelope.eek?.id);
    expect(envelope.eek?.version).toBe(oldEnvelope.eek?.version);
    expect(envelope.fields.secret.key).toEqual(oldEnvelope.fields.secret.key);
    expect(envelope.fields.hidden).toEqual(oldEnvelope.fields.hidden);
    expect(row.secret).toBeInstanceOf(Uint8Array);
    expect(
      Buffer.from(row.secret as Uint8Array).equals(
        Buffer.from(seeded.row.secret as Uint8Array),
      ),
    ).toBe(false);
    // Pending lazy ciphertext is written back unchanged.
    expect(
      Buffer.from(row.hidden as Uint8Array).equals(
        Buffer.from(seeded.row.hidden as Uint8Array),
      ),
    ).toBe(true);
    expect(row.name).toBe('renamed');
    expect(typeof row.secret_bi).toBe('string');
    expect(saved).toBeInstanceOf(UeFullOrder);
  });

  it('rewraps a persistent EEK to the current TEK without changing its identity', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, 'full', [UeFullOrder]);
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      { uuid: seeded.row.uuid, revision: seeded.row.revision },
      seeded.version,
    );

    const rotated = await rotateTek(db, stack, seeded.state);
    loaded.secret = 'tek-rewrap';
    db.expect(STATE_SELECT).returnsRows(rotated.state);
    db.expect(VERSION_SELECT).returnsRows(rotated.version);
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
    db.expect(VERSION_SELECT).returnsRows(rotated.version);
    db.expect(/UPDATE `ue_full_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_ID,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    await UeFullOrder.save(loaded);
    db.assertComplete();

    const row = setRow(updateCall(db, 'ue_full_orders'));
    const envelope = decodeEnvelope(row._ydb_envelope);
    const oldEnvelope = decodeEnvelope(seeded.row._ydb_envelope);
    expect(envelope.eek?.id).toBe(oldEnvelope.eek?.id);
    expect(envelope.eek?.version).toBe(oldEnvelope.eek?.version);
    expect(envelope.eek?.wrapping.kind).toBe('tek');
    if (envelope.eek?.wrapping.kind === 'tek') {
      expect(envelope.eek.wrapping.reference.tekVersion).toBe('2');
    }
    expect(envelope.eek?.wrappedKey).not.toBe(oldEnvelope.eek?.wrappedKey);
  });

  it('per-tenant save keeps unpatched fields on their older TEK version', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, 'per-tenant', [UeTenantOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `ue_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ue_tenant_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new UeTenantOrder();
    order.organization = { id: ORG_ID } as UeOrg;
    order.secret = 'tenant-seed';
    order.hidden = 'tenant-hidden';
    await UeTenantOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ue_org_tenant_keys`'),
    )!;
    const seededRow: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ue_tenant_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_ID,
    };
    const state = stateRowFromKeyInsert(keyInsert);
    const version = versionRowFromKeyInsert(keyInsert);

    const loaded = await loadRow(
      db,
      'ue_tenant_orders',
      seededRow,
      { uuid: seededRow.uuid },
      version,
    );
    const rotated = await rotateTek(db, stack, state);
    loaded.secret = 'tenant-patched';
    db.expect(STATE_SELECT).returnsRows(rotated.state);
    db.expect(VERSION_SELECT).returnsRows(rotated.version);
    db.expect(/UPDATE `ue_tenant_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        organizationId: ORG_ID,
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });
    await UeTenantOrder.save(loaded);
    db.assertComplete();

    const row = setRow(updateCall(db, 'ue_tenant_orders'));
    const envelope = decodeEnvelope(row._ydb_envelope);
    const oldEnvelope = decodeEnvelope(seededRow._ydb_envelope);
    const secretKey = envelope.fields.secret.key;
    const hiddenKey = envelope.fields.hidden.key;
    expect(secretKey.kind).toBe('tek');
    expect(hiddenKey.kind).toBe('tek');
    if (secretKey.kind === 'tek' && hiddenKey.kind === 'tek') {
      expect(secretKey.reference.tekVersion).toBe('2');
      expect(hiddenKey.reference.tekVersion).toBe('1');
    }
    expect(envelope.eek).toBeUndefined();
    expect(
      Buffer.from(row.hidden as Uint8Array).equals(
        Buffer.from(seededRow.hidden as Uint8Array),
      ),
    ).toBe(true);
    expect(
      Buffer.from(row.secret as Uint8Array).equals(
        Buffer.from(seededRow.secret as Uint8Array),
      ),
    ).toBe(false);
    void oldEnvelope;
  });

  it('per-write save reloads the row, creates a new EEK generation and CAS-guards the UPDATE', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder], { eekLifetime: 'per-write' });
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      { uuid: seeded.row.uuid, revision: seeded.row.revision },
      seeded.version,
    );

    db.expect(/SELECT .* FROM `ue_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ue_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_ID,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    await UeFullOrder.save(loaded);
    db.assertComplete();

    expect(db.transactionOptions.at(-1)).toMatchObject({
      isolation: 'serializableReadWrite',
    });
    const update = updateCall(db, 'ue_full_orders');
    const row = setRow(update);
    const oldEnvelope = decodeEnvelope(seeded.row._ydb_envelope);
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.eek?.id).not.toBe(oldEnvelope.eek?.id);
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
    expect(
      Buffer.from(rawParam<Uint8Array>(update, 'envelope_cas')).equals(
        Buffer.from(seeded.row._ydb_envelope as Uint8Array),
      ),
    ).toBe(true);
    expect(
      Buffer.from(row.hidden as Uint8Array).equals(
        Buffer.from(seeded.row.hidden as Uint8Array),
      ),
    ).toBe(false);
    expect(
      Buffer.from(row.secret as Uint8Array).equals(
        Buffer.from(seeded.row.secret as Uint8Array),
      ),
    ).toBe(false);
  });

  it('migrates the provider of rewritten fields only', async () => {
    const db = createScriptedExecutor();
    const first = authenticatedStubEncryptionStack('full');
    const secondData = new AuthenticatedStubDataCryptoProvider(
      'acme.data-migrate:v2',
    );
    const apply = (writeData: AuthenticatedStubDataCryptoProvider) => {
      configureEntities([UeOrg, UeFullOrder], {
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
    apply(first.data);
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      { uuid: seeded.row.uuid, revision: seeded.row.revision },
      seeded.version,
    );

    apply(secondData);
    loaded.secret = 'migrated-secret';
    db.expect(STATE_SELECT).returnsRows(seeded.state);
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
    db.expect(/UPDATE `ue_full_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_ID,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    await UeFullOrder.save(loaded);
    db.assertComplete();

    const envelope = decodeEnvelope(
      setRow(updateCall(db, 'ue_full_orders'))._ydb_envelope,
    );
    expect(envelope.fields.secret.providerId).toBe(secondData.providerId);
    expect(envelope.fields.hidden.providerId).toBe(first.data.providerId);
  });

  it('rejects a save that would pass lazy ciphertext through after an AAD change', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder]);
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      { uuid: seeded.row.uuid, revision: seeded.row.revision },
      seeded.version,
    );

    loaded.revision = 2;
    await expect(UeFullOrder.save(loaded)).rejects.toThrow(
      /after changing its primary key or AAD/,
    );
    db.assertComplete();
    expect(
      db.calls.some((call) => call.sql.includes('UPDATE `ue_full_orders`')),
    ).toBe(false);
  });

  it('per-entity save reuses the MEK-wrapped EEK without a TEK', async () => {
    const db = createScriptedExecutor();
    configure(db, 'per-entity', [UeEntityOrder]);
    db.expect(/INSERT INTO `ue_entity_orders`/)
      .outsideTransaction()
      .returnsRows();
    const order = new UeEntityOrder();
    order.secret = 'entity-seed';
    await UeEntityOrder.save(order);
    db.assertComplete();
    const seededRow: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ue_entity_orders`'),
        )!,
      ),
      uuid: order.uuid,
    };
    const loaded = await loadRow(db, 'ue_entity_orders', seededRow, {
      uuid: seededRow.uuid,
    });
    const oldEnvelope = decodeEnvelope(seededRow._ydb_envelope);

    loaded.secret = 'entity-changed';
    db.expect(/UPDATE `ue_entity_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });
    await UeEntityOrder.save(loaded);
    db.assertComplete();

    const row = setRow(updateCall(db, 'ue_entity_orders'));
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.mode).toBe('per-entity');
    expect(envelope.eek?.id).toBe(oldEnvelope.eek?.id);
    expect(envelope.eek?.wrapping.kind).toBe('mek');
    expect(
      Buffer.from(row.secret as Uint8Array).equals(
        Buffer.from(seededRow.secret as Uint8Array),
      ),
    ).toBe(false);
    expect(db.calls.some((call) => call.sql.includes('tenant_keys'))).toBe(
      false,
    );
  });

  it('creates a fresh per-entity EEK when the stored envelope has no fields', async () => {
    const db = createScriptedExecutor();
    const first = authenticatedStubEncryptionStack('ue-entity');
    const secondData = new AuthenticatedStubDataCryptoProvider(
      'acme.data-ue-entity2:v1',
    );
    const apply = (writeData: AuthenticatedStubDataCryptoProvider) => {
      configureEntities([UeEntityOrder], {
        executor: db.executor,
        encryption: {
          mode: 'per-entity',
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

    apply(first.data);
    db.expect(/INSERT INTO `ue_entity_orders`/)
      .outsideTransaction()
      .returnsRows();
    const order = new UeEntityOrder();
    order.secret = null as unknown as string;
    await UeEntityOrder.save(order);
    db.assertComplete();
    const seededRow: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ue_entity_orders`'),
        )!,
      ),
      uuid: order.uuid,
      secret: null,
    };
    const oldEnvelope = decodeEnvelope(seededRow._ydb_envelope);
    expect(oldEnvelope.fields).toEqual({});

    const unwrap = jest.spyOn(first.master, 'unwrapKey');
    apply(secondData);
    const loaded = await loadRow(db, 'ue_entity_orders', seededRow, {
      uuid: seededRow.uuid,
    });
    loaded.secret = 'first-entity-secret';
    db.expect(/SELECT .* FROM `ue_entity_orders`/)
      .inTransaction()
      .returnsRows({ ...seededRow });
    db.expect(/UPDATE `ue_entity_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });
    await UeEntityOrder.save(loaded);
    db.assertComplete();

    expect(unwrap).not.toHaveBeenCalled();
    const row = setRow(updateCall(db, 'ue_entity_orders'));
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.eek?.id).not.toBe(oldEnvelope.eek?.id);
    expect(envelope.fields.secret.providerId).toBe(secondData.providerId);
    expect(row.secret).toBeInstanceOf(Uint8Array);
  });

  it('converts a Legacy row to the current mode on a normal save', async () => {
    const db = createScriptedExecutor();
    const legacy = new LegacyProvider();
    configure(db, 'full', [UeFullOrder], {
      legacy: { encryptionProvider: legacy, readFallback: true },
    });
    const legacySecret = await legacy.encrypt('legacy-secret');
    const legacyHidden = await legacy.encrypt('legacy-hidden');
    const legacyRow = (): Record<string, any> => ({
      uuid: '11111111-1111-4111-8111-111111111111',
      organizationId: ORG_ID,
      revision: 1,
      name: 'legacy-row',
      secret: legacySecret,
      hidden: legacyHidden,
      _ydb_enc_scheme: null,
      _ydb_envelope: null,
    });
    const loaded = await loadRow(db, 'ue_full_orders', legacyRow(), {
      uuid: legacyRow().uuid,
      revision: legacyRow().revision,
    });
    expect(loaded.secret).toBe('legacy-secret');

    db.expect(/SELECT .* FROM `ue_full_orders`/)
      .inTransaction()
      .returnsRows(legacyRow());
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ue_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ue_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: '11111111-1111-4111-8111-111111111111',
        revision: 1,
        organizationId: ORG_ID,
        _ydb_enc_scheme: null,
        _ydb_envelope: null,
      });
    await UeFullOrder.save(loaded);
    db.assertComplete();

    const update = updateCall(db, 'ue_full_orders');
    expect(update.sql).toContain('`_ydb_envelope` IS NULL');
    const row = setRow(update);
    expect(row._ydb_enc_scheme).toBe('full');
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.mode).toBe('full');
    expect(envelope.eek?.wrapping.kind).toBe('tek');
    expect(row.secret).toBeInstanceOf(Uint8Array);
    expect(row.hidden).toBeInstanceOf(Uint8Array);
    expect(typeof row.secret_bi).toBe('string');
    expect(
      Buffer.from(row.hidden as Uint8Array).equals(Buffer.from(legacyHidden)),
    ).toBe(false);
  });

  it('moves a full-mode row to another tenant and recomputes blind indexes atomically', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder]);
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      { uuid: seeded.row.uuid, revision: seeded.row.revision },
      seeded.version,
    );
    const oldEnvelope = decodeEnvelope(seeded.row._ydb_envelope);
    const oldBlindIndex = seeded.row.secret_bi;

    loaded.organization = { id: ORG_ID_2 } as UeOrg;
    db.expect(/SELECT .* FROM `ue_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ue_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ue_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_ID_2,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    await UeFullOrder.save(loaded);
    db.assertComplete();

    const update = updateCall(db, 'ue_full_orders');
    const row = setRow(update);
    expect(update.sql).toMatch(/`organizationId` = \$s\d+/);
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_ID_2);
    expect(envelope.tenant?.primaryKeyValue).not.toContain(ORG_ID);
    expect(envelope.eek?.id).not.toBe(oldEnvelope.eek?.id);
    if (envelope.eek?.wrapping.kind === 'tek') {
      expect(envelope.eek.wrapping.reference.tenantPrimaryKeyValue).toContain(
        ORG_ID_2,
      );
    }
    expect(row.secret_bi).not.toBe(oldBlindIndex);
    expect(
      Buffer.from(row.hidden as Uint8Array).equals(
        Buffer.from(seeded.row.hidden as Uint8Array),
      ),
    ).toBe(false);
    // The old key family is never disabled or destroyed by a row move.
    expect(
      db.calls.some(
        (call) =>
          call.sql.includes('UPDATE `ue_org_tenant_keys`') ||
          call.sql.includes('DELETE FROM `ue_org_tenant_keys`'),
      ),
    ).toBe(false);
  });

  it('moves a composite-tenant row and rewrites both tenant key columns', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeCompositeOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `ue_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ue_composite_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new UeCompositeOrder();
    order.regionId = ORG_ID;
    order.regionZone = 'eu';
    order.secret = 'composite-secret';
    await UeCompositeOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ue_region_tenant_keys`'),
    )!;
    const seededRow: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ue_composite_orders`'),
        )!,
      ),
      uuid: order.uuid,
      regionId: ORG_ID,
      regionZone: 'eu',
    };
    const version = versionRowFromKeyInsert(keyInsert);
    const loaded = await loadRow(
      db,
      'ue_composite_orders',
      seededRow,
      {
        uuid: seededRow.uuid,
        regionId: seededRow.regionId,
        regionZone: seededRow.regionZone,
      },
      version,
    );

    loaded.regionZone = 'us';
    db.expect(/SELECT .* FROM `ue_composite_orders`/)
      .inTransaction()
      .returnsRows({ ...seededRow });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ue_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ue_composite_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        regionId: ORG_ID,
        regionZone: 'us',
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });
    await UeCompositeOrder.save(loaded);
    db.assertComplete();

    const row = setRow(updateCall(db, 'ue_composite_orders'));
    expect(row.regionZone).toBe('us');
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.tenant?.primaryKeyValue).toContain('us');
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_ID);
  });

  it('retries a CAS conflict from a fresh read', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder], { eekLifetime: 'per-write' });
    const seeded = await seedFull(db);
    const loaded = await loadRow(
      db,
      'ue_full_orders',
      seeded.row,
      { uuid: seeded.row.uuid, revision: seeded.row.revision },
      seeded.version,
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(/SELECT .* FROM `ue_full_orders`/)
        .inTransaction()
        .returnsRows({ ...seeded.row });
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      const step = db
        .expect(/UPDATE `ue_full_orders`/)
        .inTransaction()
        .returnsRows({
          uuid: seeded.row.uuid,
          revision: seeded.row.revision,
          organizationId: ORG_ID,
          _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
          _ydb_envelope: seeded.row._ydb_envelope,
        });
      if (attempt === 0) {
        // First attempt loses the CAS: the UPDATE matches zero rows.
        step.returnsRows();
      }
    }
    await UeFullOrder.save(loaded);
    db.assertComplete();

    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
      'begin',
      'rollback',
      'begin',
      'commit',
    ]);
    expect(
      db.calls.filter((call) => call.sql.includes('UPDATE `ue_full_orders`')),
    ).toHaveLength(2);
  });

  it('fails closed for envelope blind-index search without a tenant or full PK', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder]);
    await expect(
      UeFullOrder.find({ secret: 'search-me' } as any),
    ).rejects.toThrow(/ENCRYPTION_TENANT_UNRESOLVED/);
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('fails closed for envelope updateBy without the complete primary key', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeFullOrder]);
    await expect(
      UeFullOrder.updateBy({ uuid: 'x' } as any, { secret: 'patched' } as any),
    ).rejects.toThrow(/complete primary key/);
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('renders write expressions on a PK-resident tenant rekey and returns server values', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UeRekeyOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `ue_bytes_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ue_rekey_orders`/)
      .inTransaction()
      .returnsRows();
    const oldTenant = new Uint8Array([1, 2, 3, 4]);
    const newTenant = new Uint8Array([5, 6, 7, 8]);
    const order = new UeRekeyOrder();
    order.tenantBytes = new Uint8Array(oldTenant);
    order.name = 'rekey-expr';
    order.attempts = 0;
    order.next_attempt_at = null;
    order.secret = 'rekey-secret';
    await UeRekeyOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ue_bytes_tenant_keys`'),
    )!;
    const dataInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ue_rekey_orders`'),
    )!;
    const seededRow: Record<string, any> = {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      tenantBytes: new Uint8Array(oldTenant),
      attempts: 0,
    };
    const version = versionRowFromKeyInsert(keyInsert);
    const baselineEvents = db.transactionEvents.length;

    // In-place mutation of the mutable tenant PK component keeps the captured
    // stored-key reference (legacy in-place update semantics) while changing
    // the effective tenant tuple, so save() enters the envelope reload/rekey.
    order.tenantBytes[0] = 5;
    order.tenantBytes[1] = 6;
    order.tenantBytes[2] = 7;
    order.tenantBytes[3] = 8;
    (order as any).attempts = inc(1);
    db.expect(/SELECT .* FROM `ue_rekey_orders`/)
      .inTransaction()
      .returnsRows({ ...seededRow });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ue_bytes_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/SELECT `uuid`, `tenantBytes` FROM `ue_rekey_orders`/)
      .inTransaction()
      .returnsRows();
    const insertStep = db
      .expect(/INSERT INTO `ue_rekey_orders`/)
      .inTransaction()
      .returnsRows();
    db.expect(/DELETE FROM `ue_rekey_orders`/)
      .inTransaction()
      .returnsRows({ uuid: seededRow.uuid, tenantBytes: oldTenant });
    // The scripted destination read cannot see the live INSERT row, so reuse
    // the seeded envelope (which decrypts) while returning the server-evaluated
    // attempts value; the INSERT itself is asserted to bind the new tenant.
    const movedRow = {
      ...seededRow,
      tenantBytes: new Uint8Array(oldTenant),
      attempts: 7n,
    };
    db.expect(/SELECT .* FROM `ue_rekey_orders`/)
      .inTransaction()
      .returnsRows({ ...movedRow });
    db.expect(VERSION_SELECT).returnsRows(version);

    const saved = await UeRekeyOrder.save(order);
    db.assertComplete();

    const insertCall = db.calls.find(
      (call) =>
        call.sql.includes('INSERT INTO `ue_rekey_orders`') &&
        call.sql.includes('CAST(0 AS Int64)'),
    );
    expect(insertCall).toBeDefined();
    const valuesPart = insertCall!.sql.split(' VALUES (')[1] ?? '';
    // The INSERT VALUES list cannot reference table columns in YDB, so inc()
    // references the source row value through a bound parameter.
    expect(valuesPart).not.toContain('`attempts`');
    expect(valuesPart).toMatch(
      /COALESCE\(\$e\d+, CAST\(0 AS Int64\)\) \+ \$e\d+/,
    );
    const columnsMatch =
      /^INSERT INTO `ue_rekey_orders` \(([^)]+)\) VALUES/.exec(insertCall!.sql);
    const columns = columnsMatch![1]
      .split(', ')
      .map((column) => column.replace(/`/g, ''));
    const attemptsIndex = columns.indexOf('attempts');
    const tenantIndex = columns.indexOf('tenantBytes');
    expect(attemptsIndex).toBeGreaterThanOrEqual(0);
    expect(tenantIndex).toBeGreaterThanOrEqual(0);
    // The expression column is rendered inline (no positional bind), while
    // its expression parameters (current value + increment) are bound.
    expect(insertCall!.params[`i${attemptsIndex}`]).toBeUndefined();
    expect(
      Object.keys(insertCall!.params).some((name) => name.startsWith('e')),
    ).toBe(true);
    const tenantParam = insertCall!.params[`i${tenantIndex}`] as
      { value?: unknown } | Uint8Array;
    const insertedTenant =
      tenantParam instanceof Uint8Array
        ? tenantParam
        : (tenantParam?.value as Uint8Array);
    expect(Array.from(insertedTenant)).toEqual(Array.from(newTenant));
    expect(insertStep).toBeDefined();
    expect(order.attempts).toBe(7n);
    expect(saved.attempts).toBe(7n);
    expect(
      db.transactionEvents.slice(baselineEvents).map((event) => event.type),
    ).toEqual(['begin', 'commit']);
  });
});
