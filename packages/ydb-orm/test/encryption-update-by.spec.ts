import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbEnum,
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
  resolveTenantBinding,
  type Utf8,
  type Uuid,
  type YdbQueryCacheProvider,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { unavailableError } from './helpers/ydb-responses.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';
import { encodeTenantDomainPreimage } from '../src/encryption/blind-index/domain.js';

/**
 * WS3b2 scripted `updateBy()` contracts (spec §11.6, contract G.3/H.1):
 * tenant resolution order, complete-PK moves, bulk rejection, partial
 * provider/TEK retention, null clearing, lazy rejection and AAD/PK guards.
 */

@YdbTenantEntity({ name: 'ub-org', keysTable: 'ub_org_tenant_keys' })
@YdbEntity('ub_orgs')
class UbOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbExtendedTenant('ub-region', { keysTable: 'ub_region_tenant_keys' })
class UbRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEntity('ub_full_orders')
class UbFullOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => UbOrg)
  declare organization: UbOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Utf8')
  declare w0: Utf8;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  declare revision: number;
}

@YdbEntity('ub_tenant_orders')
class UbTenantOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => UbOrg)
  declare organization: UbOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;
}

@YdbEntity('ub_composite_orders')
class UbCompositeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => UbRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => UbRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('ub_aad_orders')
class UbAadOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => UbOrg)
  declare organization: UbOrg;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  @YdbEnum({ values: ['new', 'paid'], storage: 'Int32' })
  declare stage: 'new' | 'paid';

  @YdbEncrypted()
  declare secret: string;
}

@YdbEntity('ub_aad_moves')
class UbAadMove extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Uuid')
  @YdbSecurityAAD()
  @YdbTenantKey(() => UbOrg, (tenant) => tenant.id)
  declare organizationId: Uuid;

  @YdbEncrypted()
  declare secret: string;
}

const ORG_A = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_B = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';

type Db = ReturnType<typeof createScriptedExecutor>;
type Stack = ReturnType<typeof authenticatedStubEncryptionStack>;

function configure(
  db: Db,
  mode: 'full' | 'per-tenant' | 'per-entity',
  entities: any[],
  extra: {
    eekLifetime?: 'persistent' | 'per-write';
    cache?: YdbQueryCacheProvider;
  } = {},
): Stack {
  const stack = authenticatedStubEncryptionStack(mode);
  configureEntities([UbOrg, ...entities], {
    executor: db.executor,
    ...(extra.cache ? { cache: { provider: extra.cache } } : {}),
    encryption: {
      mode,
      ...(extra.eekLifetime ? { eekLifetime: extra.eekLifetime } : {}),
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    },
  });
  return stack;
}

function rawParam<T = unknown>(
  call: { params: Record<string, unknown> },
  name: string,
): T {
  const value = call.params[name] as
    { value?: unknown; item?: unknown; low128?: unknown } | undefined;
  if (value !== null && typeof value === 'object') {
    if ('low128' in value) {
      return (value as { toString(): string }).toString() as T;
    }
    if ('value' in value) return value.value as T;
    if ('item' in value) return value.item as T;
  }
  return value as T;
}

/** Decodes an INSERT column/value list with opaque (`i0`, …) parameters. */
function insertRow(call: {
  sql: string;
  params: Record<string, unknown>;
}): Record<string, any> {
  const match = /INSERT INTO `[^`]+` \((.*?)\) VALUES \((.*?)\)/s.exec(
    call.sql,
  );
  if (!match) return {};
  const columns = match[1]
    .split(', ')
    .map((column) => column.replace(/`/g, ''));
  const names = match[2].split(', ').map((name) => name.replace(/^\$/, ''));
  const row: Record<string, any> = {};
  columns.forEach((column, index) => {
    row[column] = rawParam(call, names[index]);
  });
  return row;
}

/**
 * Decodes an `updateBy` SET list: its parameters are opaque (`s0`, `s1`, …),
 * so the column name comes from the SQL fragment.
 */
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

function keyRow(
  call: { params: Record<string, unknown> },
  prefix: string,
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

function stateRow(
  call: { params: Record<string, unknown> },
  prefix = 'r0',
): Record<string, any> {
  return {
    tek_id: rawParam(call, `${prefix}_tek_id`),
    current_version: rawParam(call, `${prefix}_current_version`),
    latest_version: rawParam(call, `${prefix}_latest_version`),
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  };
}

const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /SELECT `key_version`, tek_id, status, wrapped_key/;

interface Seeded {
  row: Record<string, any>;
  keyInsert: { params: Record<string, unknown> };
  state: Record<string, any>;
  version: Record<string, any>;
}

async function seedFull(
  db: Db,
  options: { secret?: string; hidden?: string; orgId?: string } = {},
): Promise<Seeded> {
  const orgId = options.orgId ?? ORG_A;
  db.expect(STATE_SELECT).returnsRows();
  db.expect(/INSERT INTO `ub_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `ub_full_orders`/)
    .inTransaction()
    .returnsRows();
  const order = new UbFullOrder();
  order.organization = { id: orgId } as UbOrg;
  order.secret = options.secret ?? 'seed-secret';
  order.hidden = options.hidden ?? 'seed-hidden';
  order.revision = 1;
  order.name = 'seed-name';
  await UbFullOrder.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_org_tenant_keys`'),
  )!;
  const dataInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_full_orders`'),
  )!;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      organizationId: orgId,
    },
    keyInsert,
    state: stateRow(keyInsert),
    version: keyRow(keyInsert, 'r1'),
  };
}

async function seedTenantOrder(db: Db): Promise<Seeded> {
  db.expect(STATE_SELECT).returnsRows();
  db.expect(/INSERT INTO `ub_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `ub_tenant_orders`/)
    .inTransaction()
    .returnsRows();
  const order = new UbTenantOrder();
  order.organization = { id: ORG_A } as UbOrg;
  order.secret = 'tenant-seed';
  order.hidden = 'tenant-hidden';
  await UbTenantOrder.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_org_tenant_keys`'),
  )!;
  const dataInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_tenant_orders`'),
  )!;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      organizationId: ORG_A,
    },
    keyInsert,
    state: stateRow(keyInsert),
    version: keyRow(keyInsert, 'r1'),
  };
}

/** Rotates the tenant TEK through the store so wrap AAD stays authentic. */
async function rotateTek(
  db: Db,
  stack: Stack,
  state: Record<string, any>,
): Promise<{ state: Record<string, any>; version: Record<string, any> }> {
  const binding = resolveTenantBinding(UbFullOrder);
  if (!binding) throw new Error('UbFullOrder has no tenant binding');
  const store = new YdbTekStore({
    executor: db.executor,
    master: stack.master,
    data: stack.data,
  });
  const identity = {
    name: binding.descriptor.name,
    primaryKeyValue: JSON.stringify([
      'pk:v1',
      binding.columns.map((column) => [column.property, column.type, ORG_A]),
    ]),
  };
  db.expect(STATE_SELECT).returnsRows({ ...state });
  db.expect(/INSERT INTO `ub_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/UPDATE `ub_org_tenant_keys`/)
    .inTransaction()
    .returnsRows({ current_version: 2n });
  await store.rotateTekFamily(binding.descriptor, identity);
  db.assertComplete();
  const insert = db.calls
    .filter((call) => call.sql.includes('INSERT INTO `ub_org_tenant_keys`'))
    .at(-1)!;
  return {
    state: { ...state, current_version: 2n, latest_version: 2n },
    version: keyRow(insert, 'r0'),
  };
}

function projectionRow(seeded: Seeded): Record<string, any> {
  return {
    uuid: seeded.row.uuid,
    revision: seeded.row.revision,
    organizationId: seeded.row.organizationId,
    _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
    _ydb_envelope: seeded.row._ydb_envelope,
  };
}

function updateCall(db: Db, table: string) {
  const call = db.calls
    .filter((candidate) => candidate.sql.includes(`UPDATE \`${table}\``))
    .at(-1);
  if (!call) throw new Error(`no UPDATE on ${table}`);
  return call;
}

async function seedAadOrder(db: Db): Promise<Seeded> {
  db.expect(STATE_SELECT).returnsRows();
  db.expect(/INSERT INTO `ub_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `ub_aad_orders`/)
    .inTransaction()
    .returnsRows();
  const order = new UbAadOrder();
  order.organization = { id: ORG_A } as UbOrg;
  order.stage = 'paid';
  order.secret = 'aad-seed';
  await UbAadOrder.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_org_tenant_keys`'),
  )!;
  const dataInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_aad_orders`'),
  )!;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      organizationId: ORG_A,
    },
    keyInsert,
    state: stateRow(keyInsert),
    version: keyRow(keyInsert, 'r1'),
  };
}

async function seedAadMove(db: Db): Promise<Seeded> {
  db.expect(STATE_SELECT).returnsRows();
  db.expect(/INSERT INTO `ub_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  db.expect(/INSERT INTO `ub_aad_moves`/)
    .inTransaction()
    .returnsRows();
  const order = new UbAadMove();
  order.organizationId = ORG_A;
  order.secret = 'aad-move';
  await UbAadMove.save(order);
  db.assertComplete();
  const keyInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_org_tenant_keys`'),
  )!;
  const dataInsert = db.calls.find((call) =>
    call.sql.includes('INSERT INTO `ub_aad_moves`'),
  )!;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      organizationId: ORG_A,
    },
    keyInsert,
    state: stateRow(keyInsert),
    version: keyRow(keyInsert, 'r1'),
  };
}

/** Records cache tag invalidation without storing entries. */
class RecordingCache implements YdbQueryCacheProvider {
  readonly evictedTags: string[] = [];

  get(): Promise<unknown> {
    return Promise.resolve(undefined);
  }

  set(): Promise<void> {
    return Promise.resolve();
  }

  delByKeys(): Promise<void> {
    return Promise.resolve();
  }

  delByTags(tags: string[]): Promise<void> {
    this.evictedTags.push(...tags);
    return Promise.resolve();
  }

  clear(): Promise<void> {
    return Promise.resolve();
  }
}

/** Cache double whose tag eviction looks retryable to the transaction loop. */
class FailingCache extends RecordingCache {
  fail = false;

  override delByTags(tags: string[]): Promise<void> {
    if (this.fail) return Promise.reject(unavailableError());
    return super.delByTags(tags);
  }
}

function tenantPkFor(orgId: string): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', orgId]]]);
}

function tenantHashFor(orgId: string, plaintext: string): string {
  const encoded = encodeTenantDomainPreimage(
    'ub-org',
    tenantPkFor(orgId),
    plaintext,
  );
  return `acme.bi-full:v1|ub_full_orders|secret|${encoded.length}|${encoded}`;
}

/** Values of every parameter matching the given SQL placeholder. */
function placeholderNames(sql: string, column: string): string[] {
  const pattern = new RegExp('`' + column + '` = \\$([A-Za-z0-9_]+)', 'g');
  const names: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) !== null) names.push(match[1]);
  return names;
}

describe('WS3b2 updateBy: tenant resolution and partial patches', () => {
  it('resolves the tenant from a fixed FK in WHERE and rewrites only supplied fields', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);
    const base = db.calls.length;

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
      } as any,
      { secret: 'patched-secret' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    expect(db.transactionOptions.at(-1)).toMatchObject({
      isolation: 'serializableReadWrite',
    });

    const projection = db.calls[base];
    expect(projection.sql).toContain('`_ydb_envelope`');
    expect(projection.sql).toContain('`organizationId` =');
    expect(projection.sql).not.toContain('`secret`');

    const update = updateCall(db, 'ub_full_orders');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
    expect(
      Buffer.from(rawParam<Uint8Array>(update, 'envelope_cas')).equals(
        Buffer.from(seeded.row._ydb_envelope as Uint8Array),
      ),
    ).toBe(true);
    const row = setRow(update);
    const envelope = decodeEnvelope(row._ydb_envelope);
    const oldEnvelope = decodeEnvelope(seeded.row._ydb_envelope);
    expect(row.hidden).toBeUndefined();
    expect(envelope.fields.hidden).toEqual(oldEnvelope.fields.hidden);
    expect(envelope.fields.secret.providerId).toBe(
      oldEnvelope.fields.secret.providerId,
    );
    expect(envelope.eek?.id).toBe(oldEnvelope.eek?.id);
    expect(typeof row.secret_bi).toBe('string');
    expect(row.secret_bi).not.toBe(seeded.row.secret_bi);
  });

  it('projects the complete-PK row to resolve tenant when WHERE has no tenant FK', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbFullOrder.updateBy(
      { uuid: seeded.row.uuid, revision: seeded.row.revision } as any,
      { secret: 'no-tenant-in-where' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    const projection = db.calls.find((call) =>
      call.sql.includes('SELECT `uuid`, `revision`'),
    )!;
    expect(projection.sql).not.toContain('`organizationId` =');
  });

  it('rejects a bulk tenant change through a general WHERE with the move directive', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    await expect(
      UbFullOrder.updateBy(
        { organizationId: ORG_A } as any,
        { organizationId: ORG_B, secret: 'patched' } as any,
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_TENANT_MOVE_REQUIRED' });
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('keeps an unpatched per-tenant field on its older TEK version', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, 'per-tenant', [UbTenantOrder]);
    const seeded = await seedTenantOrder(db);
    const rotated = await rotateTek(db, stack, seeded.state);

    db.expect(/SELECT .* FROM `ub_tenant_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(STATE_SELECT).inTransaction().returnsRows(rotated.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(rotated.version);
    db.expect(/UPDATE `ub_tenant_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbTenantOrder.updateBy(
      { uuid: seeded.row.uuid, organizationId: ORG_A } as any,
      { secret: 'tenant-patched' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);

    const update = updateCall(db, 'ub_tenant_orders');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
    const row = setRow(update);
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.fields.secret.key.kind).toBe('tek');
    expect(envelope.fields.hidden.key.kind).toBe('tek');
    if (
      envelope.fields.secret.key.kind === 'tek' &&
      envelope.fields.hidden.key.kind === 'tek'
    ) {
      expect(envelope.fields.secret.key.reference.tekVersion).toBe('2');
      expect(envelope.fields.hidden.key.reference.tekVersion).toBe('1');
    }
    expect(envelope.eek).toBeUndefined();
    expect(row.hidden).toBeUndefined();
  });

  it('clears ciphertext and blind index together for an explicit null', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
      } as any,
      { secret: null } as any,
    );
    db.assertComplete();

    const update = updateCall(db, 'ub_full_orders');
    const row = setRow(update);
    expect(row.secret).toBeNull();
    expect(row.secret_bi).toBeNull();
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.fields.secret).toBeUndefined();
  });

  it('rejects lazy ciphertext in a patch before any SQL', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    await expect(
      UbFullOrder.updateBy(
        { uuid: '11111111-1111-4111-8111-111111111111' } as any,
        { hidden: new Uint8Array([1, 2, 3]) } as any,
      ),
    ).rejects.toThrow(/binary value/);
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('keeps the AAD restriction on a complete-PK patch', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    await expect(
      UbFullOrder.updateBy(
        { uuid: '11111111-1111-4111-8111-111111111111', revision: 1 } as any,
        { revision: 2 } as any,
      ),
    ).rejects.toThrow(/@YdbSecurityAAD/);
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('keeps the primary-key restriction on a complete-PK patch', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    await expect(
      UbFullOrder.updateBy(
        { uuid: '11111111-1111-4111-8111-111111111111', revision: 1 } as any,
        { uuid: '22222222-2222-4222-8222-222222222222' } as any,
      ),
    ).rejects.toThrow(/primary key/);
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('retries a partial update from a fresh read after a CAS conflict', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(/SELECT .* FROM `ub_full_orders`/)
        .inTransaction()
        .returnsRows(projectionRow(seeded));
      db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      const step = db
        .expect(/UPDATE `ub_full_orders`/)
        .inTransaction()
        .returnsRows({
          uuid: seeded.row.uuid,
          revision: seeded.row.revision,
          organizationId: ORG_A,
          _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
          _ydb_envelope: seeded.row._ydb_envelope,
        });
      if (attempt === 0) step.returnsRows();
    }

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
      } as any,
      { secret: 'cas-retry' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    expect(
      db.calls.filter((call) => call.sql.includes('UPDATE `ub_full_orders`')),
    ).toHaveLength(2);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
      'begin',
      'rollback',
      'begin',
      'commit',
    ]);
  });

  it('normalizes a stored enum AAD column before rebuilding the binding', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbAadOrder]);
    const seeded = await seedAadOrder(db);
    expect(seeded.row.stage).toBe(1);

    db.expect(/SELECT .* FROM `ub_aad_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        stage: seeded.row.stage,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ub_aad_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        stage: seeded.row.stage,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    await UbAadOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        stage: 'paid',
        organizationId: ORG_A,
      } as any,
      { secret: 'aad-patched' } as any,
    );
    db.assertComplete();

    const update = updateCall(db, 'ub_aad_orders');
    const projection = db.calls.find((call) =>
      call.sql.startsWith('SELECT `uuid`, `stage`'),
    )!;
    expect(projection.sql).toContain('`stage`');

    const stored: Record<string, any> = {
      ...setRow(update),
      uuid: seeded.row.uuid,
      organizationId: ORG_A,
      stage: seeded.row.stage,
    };
    db.expect(/SELECT .* FROM `ub_aad_orders`/).returnsRows({ ...stored });
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
    const found = await UbAadOrder.find({
      uuid: seeded.row.uuid,
      stage: 'paid',
      organizationId: ORG_A,
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('aad-patched');
  });

  it('moves a full-PK row to another tenant through the transparent reload flow', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);
    const oldEnvelope = decodeEnvelope(seeded.row._ydb_envelope);
    const oldBlindIndex = seeded.row.secret_bi;

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_B,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
      } as any,
      { organizationId: ORG_B } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);

    expect(db.transactionOptions.at(-1)).toMatchObject({
      isolation: 'serializableReadWrite',
    });
    const update = updateCall(db, 'ub_full_orders');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
    const row = setRow(update);
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_B);
    expect(envelope.tenant?.primaryKeyValue).not.toContain(ORG_A);
    expect(envelope.eek?.id).not.toBe(oldEnvelope.eek?.id);
    expect(row.secret_bi).not.toBe(oldBlindIndex);
    expect(
      Buffer.from(row.hidden as Uint8Array).equals(
        Buffer.from(seeded.row.hidden as Uint8Array),
      ),
    ).toBe(false);
  });

  it('honours extra WHERE predicates inside every reload attempt', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_B,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        name: 'seed-name',
      } as any,
      { organizationId: ORG_B } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    const reads = db.calls.filter(
      (call) => call.sql.startsWith('SELECT') && call.sql.includes('`name` ='),
    );
    expect(reads).toHaveLength(2);
    const update = updateCall(db, 'ub_full_orders');
    expect(update.sql).toContain('`name` =');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
  });

  it('enforces a non-equality tenant predicate inside the move transaction', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_B,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: { $ne: ORG_B },
      } as any,
      { organizationId: ORG_B } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    const projection = db.calls.find(
      (call) =>
        call.sql.startsWith('SELECT') &&
        call.sql.includes('`organizationId` != '),
    )!;
    expect(projection).toBeDefined();
    const update = updateCall(db, 'ub_full_orders');
    expect(update.sql).toContain('`organizationId` != ');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
  });

  it('does not move when an extra WHERE predicate matches no row', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows();

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        name: 'other-name',
      } as any,
      { organizationId: ORG_B } as any,
    );
    db.assertComplete();
    expect(count).toBe(0);
    expect(
      db.calls.some((call) => call.sql.includes('UPDATE `ub_full_orders`')),
    ).toBe(false);
  });

  it('moves a row whose tenant FK is also a primary AAD column', async () => {
    const db = createScriptedExecutor();
    const cache = new RecordingCache();
    configure(db, 'full', [UbAadMove], { cache });
    const seeded = await seedAadMove(db);

    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/SELECT `uuid`, `organizationId` FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ub_aad_moves`/)
      .inTransaction()
      .returnsRows();
    db.expect(/DELETE FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({ uuid: seeded.row.uuid, organizationId: ORG_A });
    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const count = await UbAadMove.updateBy(
      { uuid: seeded.row.uuid, organizationId: ORG_A } as any,
      { organizationId: ORG_B } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    expect(
      db.calls.some((call) => call.sql.includes('UPDATE `ub_aad_moves`')),
    ).toBe(false);

    const insert = db.calls
      .filter((call) => call.sql.includes('INSERT INTO `ub_aad_moves`'))
      .at(-1)!;
    const inserted = insertRow(insert);
    expect(inserted.organizationId).toBe(ORG_B);
    const deletion = db.calls.find((call) =>
      call.sql.includes('DELETE FROM `ub_aad_moves`'),
    )!;
    const sourcePk = placeholderNames(deletion.sql, 'organizationId').find(
      (name) => name.startsWith('w'),
    )!;
    expect(rawParam(deletion, sourcePk)).toBe(ORG_A);
    expect(deletion.sql).toContain('`_ydb_envelope` = $envelope_cas');
    expect(new Set(cache.evictedTags).size).toBeGreaterThanOrEqual(3);
    const stored: Record<string, any> = {
      ...inserted,
      uuid: seeded.row.uuid,
    };
    expect(stored.organizationId).toBe(ORG_B);
    const envelope = decodeEnvelope(stored._ydb_envelope);
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_B);
    const targetKeyInsert = db.calls
      .filter((call) => call.sql.includes('INSERT INTO `ub_org_tenant_keys`'))
      .at(-1)!;

    // The rewritten row authenticates under the target AAD/PK and target TEK.
    db.expect(/SELECT .* FROM `ub_aad_moves`/).returnsRows({ ...stored });
    db.expect(VERSION_SELECT).returnsRows(keyRow(targetKeyInsert, 'r1'));
    const found = await UbAadMove.find({
      uuid: seeded.row.uuid,
      organizationId: ORG_B,
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('aad-move');
  });

  it('moves a composite-tenant row through a full-PK updateBy', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbCompositeOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `ub_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ub_composite_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new UbCompositeOrder();
    order.regionId = ORG_A;
    order.regionZone = 'eu';
    order.secret = 'composite-secret';
    await UbCompositeOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `ub_region_tenant_keys`'),
    )!;
    const seededRow: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `ub_composite_orders`'),
        )!,
      ),
      uuid: order.uuid,
      regionId: ORG_A,
      regionZone: 'eu',
    };
    const version = keyRow(keyInsert, 'r1');

    db.expect(/SELECT .* FROM `ub_composite_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        regionId: ORG_A,
        regionZone: 'eu',
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });
    db.expect(/SELECT .* FROM `ub_composite_orders`/)
      .inTransaction()
      .returnsRows({ ...seededRow });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ub_composite_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seededRow.uuid,
        regionId: ORG_A,
        regionZone: 'us',
        _ydb_enc_scheme: seededRow._ydb_enc_scheme,
        _ydb_envelope: seededRow._ydb_envelope,
      });

    const count = await UbCompositeOrder.updateBy(
      { uuid: seededRow.uuid, regionId: ORG_A, regionZone: 'eu' } as any,
      { regionId: ORG_A, regionZone: 'us' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);

    const update = updateCall(db, 'ub_composite_orders');
    const row = setRow(update);
    expect(row.regionZone).toBe('us');
    expect(update.sql).toContain('`regionZone` =');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
    const envelope = decodeEnvelope(row._ydb_envelope);
    expect(envelope.tenant?.primaryKeyValue).toContain('us');
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_A);
  });

  it('evicts cached row identities after an atomic rewrite', async () => {
    const db = createScriptedExecutor();
    const cache = new RecordingCache();
    configure(db, 'full', [UbFullOrder], { cache });
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
      } as any,
      { secret: 'evict-me' } as any,
    );
    db.assertComplete();
    expect(cache.evictedTags.length).toBeGreaterThanOrEqual(2);
  });

  it('separates SET, PK, guard and CAS parameters when a column is named w0', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_B,
        w0: 'new',
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        w0: 'old',
      } as any,
      { organizationId: ORG_B, w0: 'new' } as any,
    );
    db.assertComplete();

    const update = updateCall(db, 'ub_full_orders');
    const w0Names = placeholderNames(update.sql, 'w0');
    expect(w0Names.length).toBeGreaterThanOrEqual(2);
    const setW0 = w0Names.find((name) => name.startsWith('s'))!;
    const guardW0 = w0Names.find((name) => name.startsWith('w'))!;
    expect(setW0).toBeDefined();
    expect(guardW0).toBeDefined();
    expect(setW0).not.toBe(guardW0);
    expect(rawParam(update, setW0)).toBe('new');
    expect(rawParam(update, guardW0)).toBe('old');
    expect(update.sql).toContain('`_ydb_envelope` = $envelope_cas');
  });

  it('rejects a move whose destination primary key already exists', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbAadMove]);
    const seeded = await seedAadMove(db);

    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/SELECT `uuid`, `organizationId` FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({ uuid: seeded.row.uuid, organizationId: ORG_B });

    await expect(
      UbAadMove.updateBy(
        { uuid: seeded.row.uuid, organizationId: ORG_A } as any,
        { organizationId: ORG_B } as any,
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ROTATION_CONFLICT' });
    db.assertComplete();
    expect(
      db.calls.some((call) => call.sql.includes('UPDATE `ub_aad_moves`')),
    ).toBe(false);
  });

  it('dooms a caller-owned transaction when a rekey delete loses the CAS', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbAadMove]);
    const seeded = await seedAadMove(db);
    const baselineEvents = db.transactionEvents.length;

    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `ub_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/SELECT `uuid`, `organizationId` FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `ub_aad_moves`/)
      .inTransaction()
      .returnsRows();
    // The source row lost its CAS (concurrent write): DELETE matches nothing.
    db.expect(/DELETE FROM `ub_aad_moves`/)
      .inTransaction()
      .returnsRows();

    let caught: unknown;
    await expect(
      db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute(async (trx) => {
          try {
            await UbAadMove.updateBy(
              { uuid: seeded.row.uuid, organizationId: ORG_A } as any,
              { organizationId: ORG_B } as any,
              { trx },
            );
          } catch (error) {
            caught = error;
          }
          return 'caught';
        }),
    ).rejects.toThrow(/envelope CAS conflict/);
    db.assertComplete();

    expect(caught).toMatchObject({
      code: 'ENCRYPTION_ROTATION_CONFLICT',
    });
    expect(
      db.calls.filter(
        (call) =>
          call.sql.includes('INSERT INTO `ub_aad_moves`') &&
          call.sql.includes('VALUES ($i'),
      ),
    ).toHaveLength(1);
    expect(
      db.transactionEvents.slice(baselineEvents).map((event) => event.type),
    ).toEqual(['begin', 'rollback']);
    expect(
      db.transactionEvents
        .slice(baselineEvents)
        .some((event) => event.type === 'commit'),
    ).toBe(false);
  });

  it('fails closed before pending TEK creation without a caller commit hook', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbAadMove]);
    const seeded = await seedAadMove(db);
    const baselineCalls = db.calls.length;

    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .outsideTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });
    db.expect(/SELECT .* FROM `ub_aad_moves`/)
      .outsideTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).outsideTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();

    await expect(
      UbAadMove.updateBy(
        { uuid: seeded.row.uuid, organizationId: ORG_A } as any,
        { organizationId: ORG_B } as any,
        { trx: db.executor },
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_MODE_INVALID' });
    db.assertComplete();
    const calls = db.calls.slice(baselineCalls);
    expect(
      calls.some((call) =>
        call.sql.includes('INSERT INTO `ub_org_tenant_keys`'),
      ),
    ).toBe(false);
    expect(
      calls.some((call) => call.sql.includes('INSERT INTO `ub_aad_moves`')),
    ).toBe(false);
  });

  it('re-resolves blind-index tenant domains inside each retry', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    const seeded = await seedFull(db);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(/SELECT `uuid`, `revision`, `organizationId`/)
        .inTransaction()
        .returnsRows({
          uuid: seeded.row.uuid,
          revision: seeded.row.revision,
          organizationId: attempt === 0 ? ORG_A : ORG_B,
        });
      db.expect(/SELECT .* FROM `ub_full_orders`/)
        .inTransaction()
        .returnsRows(projectionRow(seeded));
      db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      const step = db
        .expect(/UPDATE `ub_full_orders`/)
        .inTransaction()
        .returnsRows({
          uuid: seeded.row.uuid,
          revision: seeded.row.revision,
          organizationId: ORG_A,
          _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
          _ydb_envelope: seeded.row._ydb_envelope,
        });
      if (attempt === 0) step.returnsRows();
    }

    const count = await UbFullOrder.updateBy(
      {
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        secret: 'guard-secret',
      } as any,
      { secret: 'patched' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);

    const updates = db.calls.filter((call) =>
      call.sql.includes('UPDATE `ub_full_orders`'),
    );
    expect(updates).toHaveLength(2);
    const hashOf = (call: (typeof updates)[number]) =>
      Object.keys(call.params)
        .map((name) => rawParam<string>(call, name))
        .find(
          (value) =>
            typeof value === 'string' &&
            value.includes('bd1:') &&
            value.includes(':guard-secret'),
        );
    expect(hashOf(updates[0])).toBe(tenantHashFor(ORG_A, 'guard-secret'));
    expect(hashOf(updates[1])).toBe(tenantHashFor(ORG_B, 'guard-secret'));
  });

  it('does not replay a committed write when cache eviction fails', async () => {
    const db = createScriptedExecutor();
    const cache = new FailingCache();
    configure(db, 'full', [UbFullOrder], { cache });
    const seeded = await seedFull(db);
    cache.fail = true;

    db.expect(/SELECT .* FROM `ub_full_orders`/)
      .inTransaction()
      .returnsRows(projectionRow(seeded));
    db.expect(STATE_SELECT).inTransaction().returnsRows(seeded.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(/UPDATE `ub_full_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        revision: seeded.row.revision,
        organizationId: ORG_A,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    await expect(
      UbFullOrder.updateBy(
        {
          uuid: seeded.row.uuid,
          revision: seeded.row.revision,
          organizationId: ORG_A,
        } as any,
        { secret: 'evict-fails' } as any,
      ),
    ).rejects.toThrow(/session unavailable/);
    db.assertComplete();
    expect(
      db.calls.filter((call) => call.sql.includes('UPDATE `ub_full_orders`')),
    ).toHaveLength(1);
    expect(
      db.transactionEvents.filter((event) => event.type === 'commit'),
    ).toHaveLength(2);
  });

  it('runs a non-encrypted patch through the ordinary path without extra SQL', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [UbFullOrder]);
    db.expect(/UPDATE `ub_full_orders`/)
      .outsideTransaction()
      .returnsRows({ uuid: '11111111-1111-4111-8111-111111111111' });
    const count = await UbFullOrder.updateBy(
      { uuid: '11111111-1111-4111-8111-111111111111', revision: 1 } as any,
      { name: 'renamed' } as any,
    );
    db.assertComplete();
    expect(count).toBe(1);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toContain('`name` = $');
    expect(db.calls[0].sql).not.toContain('_ydb_envelope');
  });
});
