import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbExtendedTenant,
  YdbEnum,
  YdbExtendedTenantPK,
  YdbPrimaryColumn,
  YdbSecurityAAD,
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
  type YdbQueryCacheProvider,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { unavailableError } from './helpers/ydb-responses.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';
import { encodeTenantDomainPreimage } from '../src/encryption/blind-index/domain.js';
import {
  entityFacingAadValue,
  type YdbTenantMoveCheckpoint,
} from '../src/encryption/move/tenant-move.js';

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

@YdbEntity('mv_aad_orders')
class MvAadOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Uuid')
  @YdbSecurityAAD()
  @YdbTenantKey(() => MvOrg, (tenant) => tenant.id)
  declare organizationId: Uuid;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('mv_enum_aad_orders')
class MvEnumAadOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbPrimaryColumn('Int32')
  @YdbSecurityAAD()
  @YdbEnum({ values: ['new', 'paid'], storage: 'Int32' })
  declare stage: 'new' | 'paid';

  @YdbTenant(() => MvOrg)
  declare organization: MvOrg;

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
  cache?: YdbQueryCacheProvider,
): ReturnType<typeof authenticatedStubEncryptionStack> {
  const stack = authenticatedStubEncryptionStack('mv');
  configureEntities([MvOrg, ...entities], {
    executor: db.executor,
    ...(cache ? { cache: { provider: cache } } : {}),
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

/** Reads an `updateBy`/move SET parameter by its logical column. */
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

/** Parameter names bound to a column in the SQL text. */
function placeholderNames(sql: string, column: string): string[] {
  const pattern = new RegExp('`' + column + '` = \\$([A-Za-z0-9_]+)', 'g');
  const names: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) !== null) names.push(match[1]);
  return names;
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

/** Decodes an UPDATE SET list whose parameter names are opaque. */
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

class FailingCache extends RecordingCache {
  fail = false;

  override delByTags(tags: string[]): Promise<void> {
    if (this.fail) return Promise.reject(unavailableError());
    return super.delByTags(tags);
  }
}

describe('WS3b2 bulk tenant move: AAD normalization', () => {
  it('matches hydration for native JSON and @YdbJson text', () => {
    const meta = {
      schema: { native: 'Json', text: 'Utf8' },
      jsonColumns: ['native', 'text'],
    } as any;
    // Native Json is already decoded: "42" must stay a string, never become 42.
    expect(entityFacingAadValue(MvOrder, meta, 'native', '42')).toBe('42');
    // @YdbJson on Utf8 stores JSON text and hydration parses it.
    expect(entityFacingAadValue(MvOrder, meta, 'text', '42')).toBe(42);
    expect(entityFacingAadValue(MvOrder, meta, 'text', '"x"')).toBe('x');
  });
});

describe('WS3b2 bulk tenant move: page transactions', () => {
  it('moves a page and its checkpoint in one transaction', async () => {
    const db = createScriptedExecutor();
    const cache = new RecordingCache();
    const stack = configure(db, [MvOrder], cache);
    const first = await seedOrder(db, { secret: 'a' });
    const targetState = { state: first.state!, version: first.version };
    const second = await seedOrder(db, {
      secret: 'b',
      tenantState: targetState,
    });
    const third = await seedOrder(db, {
      secret: 'c',
      tenantState: targetState,
    });
    const target = await createTargetKey(db, stack, ORG_B);
    const baselineCommits = db.transactionEvents.filter(
      (event) => event.type === 'commit',
    ).length;

    // Page 1: two rows, one transaction.
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .inTransaction()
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
    // Page 2: one remaining row, one transaction.
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .inTransaction()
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

    const checkpoints: YdbTenantMoveCheckpoint[] = [];
    const checkpointDuringTx: boolean[] = [];
    const repo = getOrCreateRepository(MvOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    const result = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 2,
      onCheckpoint: (checkpoint) => {
        checkpoints.push(checkpoint);
        checkpointDuringTx.push(db.transactionEvents.at(-1)?.type === 'begin');
      },
    });
    db.assertComplete();

    expect(result.moved).toBe(3);
    expect(checkpoints.some((entry) => entry.done === false)).toBe(true);
    expect(checkpoints.at(-1)?.done).toBe(true);
    expect(checkpointDuringTx.every(Boolean)).toBe(true);
    // Seeding + target key + exactly two page transactions.
    expect(
      db.transactionEvents.filter((event) => event.type === 'commit').length -
        baselineCommits,
    ).toBe(2);

    const update = db.calls
      .filter((call) => call.sql.includes('UPDATE `mv_orders`'))
      .at(-1)!;
    expect(setParam(update, 'secret_bi')).toBe(tenantHash(ORG_B, 'c'));
    expect(
      db.calls.some(
        (call) =>
          call.sql.includes('UPDATE `mv_org_tenant_keys`') ||
          call.sql.includes('DELETE FROM `mv_org_tenant_keys`'),
      ),
    ).toBe(false);
    expect(cache.evictedTags.length).toBeGreaterThanOrEqual(3);
  });

  it('resumes from the last committed page checkpoint without repeating rows', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvOrder]);
    const first = await seedOrder(db, { secret: 'r1' });
    const second = await seedOrder(db, {
      secret: 'r2',
      tenantState: { state: first.state!, version: first.version },
    });
    const third = await seedOrder(db, {
      secret: 'r3',
      tenantState: { state: first.state!, version: first.version },
    });
    const target = await createTargetKey(db, stack, ORG_B);

    // Page 1 (two rows) commits; page 2 (one row) fails in the checkpoint and
    // rolls back, leaving row 3 untouched.
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .inTransaction()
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
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .inTransaction()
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

    const repo = getOrCreateRepository(MvOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    let committed: YdbTenantMoveCheckpoint | undefined;
    let checkpointCalls = 0;
    const stop = new Error('fail page-2 checkpoint');
    await expect(
      engine.run({
        from: { id: ORG_A },
        to: { id: ORG_B },
        batchSize: 2,
        onCheckpoint: (checkpoint) => {
          checkpointCalls += 1;
          if (checkpointCalls === 1) committed = checkpoint;
          else throw stop;
        },
      }),
    ).rejects.toBe(stop);
    db.assertComplete();
    expect(committed?.done).toBe(false);
    expect(committed?.lastKey).toBeDefined();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit', // seed 1
      'begin',
      'commit', // target key
      'begin',
      'commit', // page 1
      'begin',
      'rollback', // page 2 checkpoint failure
    ]);

    // Resume: the page query carries the keyset successor predicate.
    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .inTransaction()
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

    const resumed = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 2,
      fromCheckpoint: committed,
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

  it('rolls back a caller-owned page when a rekey delete loses the CAS', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvAadOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `mv_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new MvAadOrder();
    order.organizationId = ORG_A;
    order.secret = 'caller-rekey';
    await MvAadOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `mv_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `mv_aad_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_A,
    };
    const target = await createTargetKey(db, stack, ORG_B);
    const baselineEvents = db.transactionEvents.length;

    db.expect(/SELECT `uuid`, `organizationId` FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ uuid: row.uuid, organizationId: ORG_A });
    db.expect(/SELECT .* FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ ...row });
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(keyParams(keyInsert, 'r1'));
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/SELECT `uuid`, `organizationId` FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    db.expect(/DELETE FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();

    let caught: unknown;
    await expect(
      db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute(async (trx) => {
          const engine = getOrCreateRepository(MvAadOrder).createTenantMoveRows(
            { trx },
          );
          try {
            await engine.run({
              from: { id: ORG_A },
              to: { id: ORG_B },
              batchSize: 10,
            });
          } catch (error) {
            caught = error;
          }
          return 'caught';
        }),
    ).rejects.toThrow(/envelope CAS conflict/);
    db.assertComplete();
    expect((caught as Error).message).toContain('envelope CAS conflict');
    expect(
      db.calls.filter(
        (call) =>
          call.sql.includes('INSERT INTO `mv_aad_orders`') &&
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

  it('fails closed before any write without a caller commit hook', async () => {
    const db = createScriptedExecutor();
    configure(db, [MvAadOrder]);
    const repo = getOrCreateRepository(MvAadOrder);
    const engine = repo.createTenantMoveRows({ trx: db.executor });
    await expect(
      engine.run({
        from: { id: ORG_A },
        to: { id: ORG_B },
        batchSize: 10,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_MODE_INVALID' });
    db.assertComplete();
    expect(db.calls).toHaveLength(0);
  });

  it('retries a whole page from a fresh read on a CAS conflict', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvOrder]);
    const seeded = await seedOrder(db, { secret: 'conflict' });
    const target = await createTargetKey(db, stack, ORG_B);
    const baselineCommits = db.transactionEvents.filter(
      (event) => event.type === 'commit',
    ).length;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      db.expect(/SELECT `uuid` FROM `mv_orders`/)
        .inTransaction()
        .returnsRows({ uuid: seeded.row.uuid });
      db.expect(/SELECT .* FROM `mv_orders`/)
        .inTransaction()
        .returnsRows({ ...seeded.row });
      db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
      db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
      db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
      const update = db
        .expect(/UPDATE `mv_orders`/)
        .inTransaction()
        .returnsRows({
          uuid: seeded.row.uuid,
          organizationId: ORG_B,
          _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
          _ydb_envelope: seeded.row._ydb_envelope,
        });
      if (attempt === 0) update.returnsRows();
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
      db.transactionEvents
        .slice(db.transactionEvents.findIndex((_event, index) => index === 0))
        .map((event) => event.type)
        .slice(-4),
    ).toEqual(['begin', 'rollback', 'begin', 'commit']);
    expect(
      db.transactionEvents.filter((event) => event.type === 'commit').length -
        baselineCommits,
    ).toBe(1);
    expect(
      db.calls.filter((call) => call.sql.includes('UPDATE `mv_orders`')),
    ).toHaveLength(2);
  });

  it('authenticates the move with the target tenant when the FK is also AAD', async () => {
    const db = createScriptedExecutor();
    const cache = new RecordingCache();
    const stack = configure(db, [MvAadOrder], cache);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `mv_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new MvAadOrder();
    order.organizationId = ORG_A;
    order.secret = 'aad-move';
    await MvAadOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `mv_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `mv_aad_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_A,
    };
    const target = await createTargetKey(db, stack, ORG_B);

    db.expect(/SELECT `uuid`, `organizationId` FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ uuid: row.uuid, organizationId: ORG_A });
    db.expect(/SELECT .* FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ ...row });
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(keyParams(keyInsert, 'r1'));
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/SELECT `uuid`, `organizationId` FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    db.expect(/DELETE FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ uuid: row.uuid, organizationId: ORG_A });
    db.expect(/SELECT .* FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: row.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: row._ydb_enc_scheme,
        _ydb_envelope: row._ydb_envelope,
      });

    const repo = getOrCreateRepository(MvAadOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    const result = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 10,
    });
    db.assertComplete();
    expect(result.moved).toBe(1);

    expect(
      db.calls.some((call) => call.sql.includes('UPDATE `mv_aad_orders`')),
    ).toBe(false);
    const insert = db.calls
      .filter((call) => call.sql.includes('INSERT INTO `mv_aad_orders`'))
      .at(-1)!;
    const inserted = insertRow(insert);
    expect(inserted.organizationId).toBe(ORG_B);
    const deletion = db.calls.find((call) =>
      call.sql.includes('DELETE FROM `mv_aad_orders`'),
    )!;
    expect(deletion.sql).toContain('`_ydb_envelope` = $envelope_cas');
    expect(
      placeholderNames(deletion.sql, 'organizationId').length,
    ).toBeGreaterThan(0);
    const moved: Record<string, any> = {
      ...inserted,
      uuid: row.uuid,
    };
    // Reading the rewritten row with AAD = the target FK must authenticate;
    // using the source FK would fail the authenticated provider.
    db.expect(/SELECT .* FROM `mv_aad_orders`/).returnsRows({ ...moved });
    db.expect(VERSION_SELECT).returnsRows(target.version);
    const found = await MvAadOrder.find({
      uuid: row.uuid,
      organizationId: ORG_B,
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('aad-move');
    expect(new Set(cache.evictedTags).size).toBeGreaterThanOrEqual(3);
  });

  it('rejects a bulk move whose destination primary key already exists', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvAadOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `mv_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_aad_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new MvAadOrder();
    order.organizationId = ORG_A;
    order.secret = 'collision';
    await MvAadOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `mv_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `mv_aad_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_A,
    };
    const target = await createTargetKey(db, stack, ORG_B);

    db.expect(/SELECT `uuid`, `organizationId` FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ uuid: row.uuid, organizationId: ORG_A });
    db.expect(/SELECT .* FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({ ...row });
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(keyParams(keyInsert, 'r1'));
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/SELECT `uuid`, `organizationId` FROM `mv_aad_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: '22222222-2222-4222-8222-222222222222',
        organizationId: ORG_B,
      });

    const repo = getOrCreateRepository(MvAadOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    await expect(
      engine.run({
        from: { id: ORG_A },
        to: { id: ORG_B },
        batchSize: 10,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ROTATION_CONFLICT' });
    db.assertComplete();
    expect(
      db.calls.some((call) => call.sql.includes('UPDATE `mv_aad_orders`')),
    ).toBe(false);
  });

  it('normalizes an enum AAD column when moving', async () => {
    const db = createScriptedExecutor();
    const stack = configure(db, [MvEnumAadOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `mv_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `mv_enum_aad_orders`/)
      .inTransaction()
      .returnsRows();
    const order = new MvEnumAadOrder();
    order.stage = 'paid';
    order.organization = { id: ORG_A } as MvOrg;
    order.secret = 'enum-aad';
    await MvEnumAadOrder.save(order);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `mv_org_tenant_keys`'),
    )!;
    const row: Record<string, any> = {
      ...rowFromCall(
        db.calls.find((call) =>
          call.sql.includes('INSERT INTO `mv_enum_aad_orders`'),
        )!,
      ),
      uuid: order.uuid,
      organizationId: ORG_A,
    };
    expect(row.stage).toBe(1);
    const target = await createTargetKey(db, stack, ORG_B);

    db.expect(/SELECT `uuid`, `stage` FROM `mv_enum_aad_orders`/)
      .inTransaction()
      .returnsRows({ uuid: row.uuid, stage: 1 });
    db.expect(/SELECT .* FROM `mv_enum_aad_orders`/)
      .inTransaction()
      .returnsRows({ ...row });
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(keyParams(keyInsert, 'r1'));
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/UPDATE `mv_enum_aad_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: row.uuid,
        stage: 1,
        organizationId: ORG_B,
        _ydb_enc_scheme: row._ydb_enc_scheme,
        _ydb_envelope: row._ydb_envelope,
      });

    const repo = getOrCreateRepository(MvEnumAadOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    const result = await engine.run({
      from: { id: ORG_A },
      to: { id: ORG_B },
      batchSize: 10,
    });
    db.assertComplete();
    expect(result.moved).toBe(1);

    const update = db.calls.find((call) =>
      call.sql.includes('UPDATE `mv_enum_aad_orders`'),
    )!;
    const moved: Record<string, any> = {
      ...setRow(update),
      uuid: row.uuid,
      stage: 1,
      organizationId: ORG_B,
    };
    db.expect(/SELECT .* FROM `mv_enum_aad_orders`/).returnsRows({ ...moved });
    db.expect(VERSION_SELECT).returnsRows(target.version);
    const found = await MvEnumAadOrder.find({
      uuid: row.uuid,
      stage: 'paid',
      organizationId: ORG_B,
    } as any);
    db.assertComplete();
    expect(found?.secret).toBe('enum-aad');
  });

  it('does not replay a committed page when cache eviction fails', async () => {
    const db = createScriptedExecutor();
    const cache = new FailingCache();
    const stack = configure(db, [MvOrder], cache);
    const seeded = await seedOrder(db, { secret: 'evict-fail' });
    const target = await createTargetKey(db, stack, ORG_B);
    cache.fail = true;
    const baselineCommits = db.transactionEvents.filter(
      (event) => event.type === 'commit',
    ).length;

    db.expect(/SELECT `uuid` FROM `mv_orders`/)
      .inTransaction()
      .returnsRows({ uuid: seeded.row.uuid });
    db.expect(/SELECT .* FROM `mv_orders`/)
      .inTransaction()
      .returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).inTransaction().returnsRows(seeded.version);
    db.expect(STATE_SELECT).inTransaction().returnsRows(target.state);
    db.expect(VERSION_SELECT).inTransaction().returnsRows(target.version);
    db.expect(/UPDATE `mv_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: seeded.row.uuid,
        organizationId: ORG_B,
        _ydb_enc_scheme: seeded.row._ydb_enc_scheme,
        _ydb_envelope: seeded.row._ydb_envelope,
      });

    const repo = getOrCreateRepository(MvOrder);
    const engine = repo.createTenantMoveRows({ executor: db.executor });
    await expect(
      engine.run({
        from: { id: ORG_A },
        to: { id: ORG_B },
        batchSize: 10,
      }),
    ).rejects.toThrow(/session unavailable/);
    db.assertComplete();
    expect(
      db.calls.filter((call) => call.sql.includes('UPDATE `mv_orders`')),
    ).toHaveLength(1);
    expect(
      db.transactionEvents.filter((event) => event.type === 'commit').length -
        baselineCommits,
    ).toBe(1);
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
    };

    db.expect(/SELECT `uuid` FROM `mv_composite_orders`/)
      .inTransaction()
      .returnsRows({ uuid: row.uuid });
    db.expect(/SELECT .* FROM `mv_composite_orders`/)
      .inTransaction()
      .returnsRows({ ...row });
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(keyParams(keyInsert, 'r1'));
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
    expect(setParam(update, 'regionZone')).toBe('us');
    expect(setParam(update, 'regionId')).toBe(ORG_A);
    const envelope = decodeEnvelope(setParam(update, '_ydb_envelope'));
    expect(envelope.tenant?.primaryKeyValue).toContain('us');
    expect(envelope.tenant?.primaryKeyValue).toContain(ORG_A);
  });
});
