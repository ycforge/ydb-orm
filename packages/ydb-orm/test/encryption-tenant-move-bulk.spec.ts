import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbExtendedTenant,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  YdbTekStore,
  YdbTenantKey,
  configureEntities,
  decodeEnvelope,
  getOrCreateRepository,
  resolveTenantBinding,
  type Utf8,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';
import { encodeTenantDomainPreimage } from '../src/encryption/blind-index/domain.js';
import type { YdbTenantMoveCheckpoint } from '../src/encryption/move/tenant-move.js';

/**
 * WS3b2 scripted bulk tenant-move row engine (spec §12.2, contract H.2):
 * bounded full-PK keyset batches, resume/checkpoint, conflict retries,
 * composite tenants, blind-index recomputation and old-key retention.
 *
 * Only the reusable row algorithm is exercised: job/manager/CLI wiring is
 * WS4b3/WS5.
 */

@YdbTenantEntity({ name: 'mv-org', keysTable: 'mv_org_tenant_keys' })
@YdbEntity('mv_orgs')
class MvOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbExtendedTenant('mv-region', { keysTable: 'mv_region_tenant_keys' })
class MvRegion {
  @YdbExtendedTenantPK('Uuid')
  declare id: Uuid;

  @YdbExtendedTenantPK('Utf8')
  declare zone: Utf8;
}

@YdbEntity('mv_orders')
class MvOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => MvOrg)
  declare organization: MvOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('mv_composite_orders')
class MvCompositeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => MvRegion, (tenant) => tenant.id)
  declare regionId: Uuid;

  @YdbColumn('Utf8')
  @YdbTenantKey(() => MvRegion, (tenant) => tenant.zone)
  declare regionZone: Utf8;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

const ORG_A = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_B = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';
const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /SELECT `key_version`, tek_id, status, wrapped_key/;

type Db = ReturnType<typeof createScriptedExecutor>;

function configure(
  db: Db,
  entities: any[],
): ReturnType<typeof authenticatedStubEncryptionStack> {
  const stack = authenticatedStubEncryptionStack('mv');
  configureEntities([MvOrg, ...entities], {
    executor: db.executor,
    encryption: {
      mode: 'full',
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

/** Creates the target tenant TEK through the real store and returns its rows. */
async function createTargetKey(
  db: Db,
  stack: ReturnType<typeof authenticatedStubEncryptionStack>,
  orgId: string,
): Promise<{ state: Record<string, any>; version: Record<string, any> }> {
  const binding = resolveTenantBinding(MvOrder);
  if (!binding) throw new Error('MvOrder has no tenant binding');
  const store = new YdbTekStore({
    executor: db.executor,
    master: stack.master,
    data: stack.data,
  });
  const prepared = await store.prepareTenantKeyFamily(binding.descriptor, {
    name: binding.descriptor.name,
    primaryKeyValue: tenantPk(orgId),
  });
  db.expect(/INSERT INTO `mv_org_tenant_keys`/)
    .inTransaction()
    .returnsRows();
  await db
    .transaction({ isolation: 'serializableReadWrite' })
    .execute((trx) => store.insertPreparedKeyFamily(prepared, trx));
  db.assertComplete();
  const insert = db.calls.at(-1)!;
  return {
    state: stateFromInsert(insert),
    version: keyParams(insert, 'r1'),
  };
}

function rawParam<T = unknown>(
  call: { params: Record<string, unknown> },
  name: string,
): T {
  const value = call.params[name] as {
    value?: unknown;
    item?: unknown;
    toJs?: () => unknown;
  };
  if (value !== null && typeof value === 'object') {
    if ('low128' in value && 'high128' in value) {
      return (value as { toString(): string }).toString() as T;
    }
    if (typeof value.toJs === 'function') return value.toJs() as T;
    if ('value' in value) return value.value as T;
    if ('item' in value) return value.item as T;
  }
  return value as T;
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

function keyParams(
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

function stateFromInsert(call: { params: Record<string, unknown> }) {
  return {
    tek_id: rawParam(call, 'r0_tek_id'),
    current_version: rawParam(call, 'r0_current_version'),
    latest_version: rawParam(call, 'r0_latest_version'),
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function tenantPk(orgId: string): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', orgId]]]);
}

function tenantHash(orgId: string, plaintext: string): string {
  const encoded = encodeTenantDomainPreimage(
    'mv-org',
    tenantPk(orgId),
    plaintext,
  );
  return `acme.bi-mv:v1|mv_orders|secret|${encoded.length}|${encoded}`;
}

interface SeededRow {
  row: Record<string, any>;
  version: Record<string, any>;
  state?: Record<string, any>;
}

/** Seeds a full-mode row; `tenantState` reuses an already-created TEK. */
async function seedOrder(
  db: Db,
  options: {
    secret: string;
    orgId?: string;
    tenantState?: { state: Record<string, any>; version: Record<string, any> };
  },
): Promise<SeededRow> {
  const orgId = options.orgId ?? ORG_A;
  db.expect(STATE_SELECT).returnsRows(
    ...(options.tenantState ? [options.tenantState.state] : []),
  );
  if (options.tenantState) {
    db.expect(VERSION_SELECT).returnsRows(options.tenantState.version);
  } else {
    db.expect(/INSERT INTO `mv_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
  }
  const insertStep = options.tenantState
    ? db.expect(/INSERT INTO `mv_orders`/).outsideTransaction()
    : db.expect(/INSERT INTO `mv_orders`/).inTransaction();
  insertStep.returnsRows();
  const order = new MvOrder();
  order.organization = { id: orgId } as MvOrg;
  order.secret = options.secret;
  await MvOrder.save(order);
  db.assertComplete();
  const keyInsert = options.tenantState
    ? undefined
    : db.calls
        .filter((call) => call.sql.includes('INSERT INTO `mv_org_tenant_keys`'))
        .at(-1);
  const dataInsert = db.calls
    .filter((call) => call.sql.includes('INSERT INTO `mv_orders`'))
    .at(-1)!;
  const version = keyInsert
    ? keyParams(keyInsert, 'r1')
    : options.tenantState!.version;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: order.uuid,
      organizationId: orgId,
    },
    version,
    ...(keyInsert ? { state: stateFromInsert(keyInsert) } : {}),
  };
}

describe('WS3b2 bulk tenant move: keyset batches', () => {
  it('moves bounded keyset batches and checkpoints after each batch', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvOrder]);
    const first = await seedOrder(db, { secret: 'a' });
    const targetState = {
      state: first.state!,
      version: first.version,
    };
    const second = await seedOrder(db, {
      secret: 'b',
      tenantState: targetState,
    });
    const third = await seedOrder(db, {
      secret: 'c',
      tenantState: targetState,
    });
    const target = await createTargetKey(db, stack, ORG_B);

    // Page 1: two rows, no cursor.
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .outsideTransaction()
      .returnsRows({ uuid: first.row.uuid }, { uuid: second.row.uuid });
    for (const row of [first, second]) {
      db.expect(/SELECT .* FROM `mv_orders`/)
        .inTransaction()
        .returnsRows({ ...row.row });
      db.expect(VERSION_SELECT).inTransaction().returnsRows(row.version);
      db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
      db.expect(/UPDATE `mv_orders`/)
        .inTransaction()
        .returnsRows({
          uuid: row.row.uuid,
          organizationId: ORG_B,
          _ydb_enc_scheme: row.row._ydb_enc_scheme,
          _ydb_envelope: row.row._ydb_envelope,
        });
    }
    // Page 2: one more row (cursor predicate).
    db.expect(/ORDER BY `uuid` LIMIT 2/)
      .outsideTransaction()
      .returnsRows({ uuid: third.row.uuid });
    db.expect(/SELECT .* FROM `mv_orders`/)
      .inTransaction()
      .returnsRows({ ...third.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(third.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/UPDATE `mv_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: third.row.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: third.row._ydb_enc_scheme,
        _ydb_envelope: third.row._ydb_envelope,
      });
    const seedTransactions = db.transactionEvents.length;
    const checkpoints: YdbTenantMoveCheckpoint[] = [];
    const repo = getOrCreateRepository(MvOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    const result = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 2,
      onCheckpoint: (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    db.assertComplete();

    expect(result.moved).toBe(3);
    expect(result.pairs).toHaveLength(1);
    expect(checkpoints.some((entry) => entry.done === false)).toBe(true);
    expect(checkpoints.at(-1)?.done).toBe(true);
    expect(
      db.transactionEvents
        .slice(seedTransactions)
        .filter((event) => event.type === 'commit'),
    ).toHaveLength(3);

    const update = db.calls
      .filter((call) => call.sql.includes('UPDATE `mv_orders`'))
      .at(-1)!;
    expect(rawParam(update, 'secret_bi')).toBe(tenantHash(ORG_B, 'c'));
    expect(
      db.calls.some(
        (call) =>
          call.sql.includes('UPDATE `mv_org_tenant_keys`') ||
          call.sql.includes('DELETE FROM `mv_org_tenant_keys`'),
      ),
    ).toBe(false);
  });

  it('resumes after the checkpointed key without repeating moved rows', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvOrder]);
    const first = await seedOrder(db, { secret: 'r1' });
    const second = await seedOrder(db, {
      secret: 'r2',
      tenantState: { state: first.state!, version: first.version },
    });
    const target = await createTargetKey(db, stack, ORG_B);

    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .outsideTransaction()
      .returnsRows({ uuid: first.row.uuid });
    db.expect(/SELECT .* FROM `mv_orders`/)
      .inTransaction()
      .returnsRows({ ...first.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(first.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/UPDATE `mv_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: first.row.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: first.row._ydb_enc_scheme,
        _ydb_envelope: first.row._ydb_envelope,
      });

    const repo = getOrCreateRepository(MvOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    let checkpoint: YdbTenantMoveCheckpoint | undefined;
    const stop = new Error('stop after first batch');
    await expect(
      engine.run({
        from: { id: ORG_A },
        to: { id: ORG_B },
        batchSize: 1,
        onCheckpoint: (entry) => {
          checkpoint = entry;
          throw stop;
        },
      }),
    ).rejects.toBe(stop);
    db.assertComplete();
    expect(checkpoint?.lastKey).toBeDefined();

    // Resume: the page query carries the keyset successor predicate.
    db.expect(/ORDER BY `uuid` LIMIT 1/)
      .outsideTransaction()
      .returnsRows({ uuid: second.row.uuid });
    db.expect(/SELECT .* FROM `mv_orders`/)
      .inTransaction()
      .returnsRows({ ...second.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(second.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/UPDATE `mv_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: second.row.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: second.row._ydb_enc_scheme,
        _ydb_envelope: second.row._ydb_envelope,
      });
    db.expect(/ORDER BY `uuid` LIMIT 1/)
      .outsideTransaction()
      .returnsRows();

    const resumed = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 1,
      fromCheckpoint: checkpoint,
    });
    db.assertComplete();
    expect(resumed.moved).toBe(1);
    const page = db.calls.find(
      (call) =>
        call.sql.includes('SELECT `uuid` FROM `mv_orders`') &&
        call.sql.includes('>'),
    );
    expect(page).toBeDefined();
  });

  it('retries a CAS conflict from a fresh read and commits once', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvOrder]);
    const seeded = await seedOrder(db, { secret: 'conflict' });
    const target = await createTargetKey(db, stack, ORG_B);

    const seedTransactions = db.transactionEvents.length;
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .outsideTransaction()
      .returnsRows({ uuid: seeded.row.uuid });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(/SELECT .* FROM `mv_orders`/)
        .inTransaction()
        .returnsRows({ ...seeded.row });
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
      const update = db.expect(/UPDATE `mv_orders`/).inTransaction();
      if (attempt === 0) {
        // CAS guard matches no row: concurrent write.
        update.returnsRows();
      } else {
        update.returnsRows({
          uuid: seeded.row.uuid,
          organizationId: ORG_B,
          _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
          _ydb_envelope: seeded.row._ydb_envelope,
        });
      }
    }
    const repo = getOrCreateRepository(MvOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    const result = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 10,
    });
    db.assertComplete();
    expect(result.moved).toBe(1);
    expect(
      db.transactionEvents.slice(seedTransactions).map((event) => event.type),
    ).toEqual(['begin', 'rollback', 'begin', 'commit']);
    expect(
      db.calls.filter((call) => call.sql.includes('UPDATE `mv_orders`')),
    ).toHaveLength(2);
  });

  it('moves a composite-tenant row and rewrites both tenant columns', async () => {
    const db = createScriptedExecutor();
    configure(db, [MvCompositeOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `mv_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_composite_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new MvCompositeOrder();
    order.regionId = ORG_A;
    order.regionZone = 'eu';
    order.secret = 'composite';
    await MvCompositeOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `mv_region_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `mv_composite_orders`'),
        )!,
      ),
      uuid: order.uuid,
      regionId: ORG_A,
      regionZone: 'eu',
      _version: keyParams(keyInsert, 'r1'),
    };
    const state = stateFromInsert(keyInsert);

    db.expect(/SELECT `uuid` FROM `mv_composite_orders`/)
      .outsideTransaction()
      .returnsRows({ uuid: row.uuid });
    db.expect(/SELECT .* FROM `mv_composite_orders`/)
      .inTransaction()
      .returnsRows({ ...row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(row._version);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `mv_region_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPDATE `mv_composite_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: row.uuid,
        regionId: ORG_A,
        regionZone: 'us',
        _ydb_enc_scheme: row._ydb_enc_scheme,
        _ydb_envelope: row._ydb_envelope,
      });
    const repo = getOrCreateRepository(MvCompositeOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    const result = await engine.run({
      from: { id: ORG_A, zone: 'eu' },
      to: { id: ORG_A, zone: 'us' },
      batchSize: 10,
    });
    db.assertComplete();
    expect(result.moved).toBe(1);

    const update = db.calls.find((call) =>
      call.sql.includes('UPDATE `mv_composite_orders`'),
    )!;
    expect(rowFromCall(update).regionZone).toBe('us');
    expect(rowFromCall(update).regionId).toBe(ORG_A);
    const envelope = decodeEnvelope(rawParam(update, '_ydb_envelope'));
    expect(envelope.tenant?.primaryKeyValue).toContain('us');
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_A);
    void state;
  });
});
