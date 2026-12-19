import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  configureEntities,
  decodeEnvelope,
  now,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { abortedTransactionError } from './helpers/ydb-responses.js';
import { authenticatedStubEncryptionStack } from './helpers/envelope-providers.js';

@YdbTenantEntity({ name: 'im-org', keysTable: 'im_org_tenant_keys' })
@YdbEntity('im_orgs')
class ImOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('im_full_orders')
class ImFullOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => ImOrg)
  declare organization: ImOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare hidden: string;
}

@YdbEntity('im_entity_orders')
class ImEntityOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEntity('im_expr_orders')
class ImExprOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => ImOrg)
  declare organization: ImOrg;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbColumn('Int64')
  declare attempts: number;

  @YdbColumn('Timestamp')
  declare next_attempt_at: Date | null;
}

@YdbEntity('im_legacy_orders')
class ImLegacyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

/** Minimal legacy provider: prefix ciphertext, decrypt by stripping it. */
class LegacyProvider {
  encrypt(plaintext: string): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode(`legacy:${plaintext}`));
  }

  decrypt(ciphertext: Uint8Array): Promise<string> {
    return Promise.resolve(
      new TextDecoder().decode(ciphertext).slice('legacy:'.length),
    );
  }
}

const ORG_A = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const ORG_B = '7d5c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d66';

type Db = ReturnType<typeof createScriptedExecutor>;

const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /SELECT `key_version`, tek_id, status, wrapped_key/;

function configure(
  db: Db,
  mode: 'full' | 'per-tenant' | 'per-entity',
  entities: any[],
  extra: { eekLifetime?: 'persistent' | 'per-write' } = {},
) {
  const stack = authenticatedStubEncryptionStack(mode);
  configureEntities([ImOrg, ...entities], {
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

function makeRow(
  secret: string,
  orgId: string = ORG_A,
  hidden?: string,
): ImFullOrder {
  const row = new ImFullOrder();
  row.organization = { id: orgId } as ImOrg;
  row.secret = secret;
  if (hidden !== undefined) row.hidden = hidden;
  return row;
}

const EXPR_UUID_A = '11111111-1111-4111-8111-111111111111';
const EXPR_UUID_B = '22222222-2222-4222-8222-222222222222';

function makeExprRow(
  uuid: string,
  nextAttemptAt: unknown,
  orgId: string = ORG_A,
): ImExprOrder {
  const row = new ImExprOrder();
  row.uuid = uuid;
  row.organization = { id: orgId } as ImOrg;
  row.secret = 'expr-secret';
  row.attempts = 0;
  (row as any).next_attempt_at = nextAttemptAt;
  return row;
}

function valueTuples(sql: string): number {
  const match = sql.match(/VALUES (.*)$/s);
  if (!match) return 0;
  return (match[1].match(/\), \(/g)?.length ?? 0) + 1;
}

function upserts(db: Db): Db['calls'] {
  return db.calls.filter((call) => call.sql.includes('UPSERT INTO'));
}

function sameBytes(left: unknown, right: unknown): boolean {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
    return left === right;
  }
  return Buffer.from(left).equals(Buffer.from(right));
}

describe('WS3b1 insertMany envelope batches', () => {
  it('shares one TEK lookup and commits key + data rows in one transaction', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();

    const rows = [makeRow('a'), makeRow('b'), makeRow('c')];
    await ImFullOrder.insertMany(rows);
    db.assertComplete();

    expect(db.calls.filter((call) => STATE_SELECT.test(call.sql))).toHaveLength(
      1,
    );
    expect(
      db.calls.filter((call) =>
        call.sql.includes('INSERT INTO `im_org_tenant_keys`'),
      ),
    ).toHaveLength(1);
    const [upsert] = upserts(db);
    expect(valueTuples(upsert.sql)).toBe(3);
    expect(upsert.sql).toContain('`_ydb_enc_scheme`');
    expect(upsert.sql).toContain('`_ydb_envelope`');
    expect(db.transactionOptions.at(-1)).toMatchObject({
      isolation: 'serializableReadWrite',
    });

    const eekIds = rows.map(
      (_row, index) =>
        decodeEnvelope(rawParam<Uint8Array>(upsert, `_ydb_envelope_${index}`))
          .eek?.id,
    );
    expect(new Set(eekIds).size).toBe(3);
    for (let index = 0; index < rows.length; index += 1) {
      const envelope = decodeEnvelope(
        rawParam<Uint8Array>(upsert, `_ydb_envelope_${index}`),
      );
      expect(envelope.mode).toBe('full');
      expect(rawParam(upsert, `secret_${index}`)).toBeInstanceOf(Uint8Array);
    }
  });

  it('creates missing key families for several tenants in the same transaction', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();

    await ImFullOrder.insertMany([makeRow('a', ORG_A), makeRow('b', ORG_B)]);
    db.assertComplete();

    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(
      db.calls.filter((call) =>
        call.sql.includes('INSERT INTO `im_org_tenant_keys`'),
      ),
    ).toHaveLength(2);
  });

  it('keeps batches needing no key state non-transactional', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();
    const seeded = makeRow('seed');
    await ImFullOrder.save(seeded);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `im_org_tenant_keys`'),
    )!;

    db.expect(STATE_SELECT)
      .outsideTransaction()
      .returnsRows(stateRowFromKeyInsert(keyInsert));
    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(versionRowFromKeyInsert(keyInsert));
    db.expect(/UPSERT INTO `im_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    await ImFullOrder.insertMany([makeRow('x'), makeRow('y')]);
    db.assertComplete();

    // Only the seeding insert opened a transaction.
    expect(
      db.transactionEvents.filter((event) => event.type === 'begin'),
    ).toHaveLength(1);
  });

  it('groups rows deterministically by column signature', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();
    await ImFullOrder.save(makeRow('seed', ORG_A, 'seed-hidden'));
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `im_org_tenant_keys`'),
    )!;

    db.expect(STATE_SELECT)
      .outsideTransaction()
      .returnsRows(stateRowFromKeyInsert(keyInsert));
    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(versionRowFromKeyInsert(keyInsert));
    db.expect(/UPSERT INTO `im_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .outsideTransaction()
      .returnsRows();
    await ImFullOrder.insertMany([
      makeRow('one', ORG_A, 'h1'),
      makeRow('two', ORG_A, 'h2'),
      makeRow('three', ORG_A),
    ]);
    db.assertComplete();

    const [withHidden, withoutHidden] = upserts(db);
    expect(valueTuples(withHidden.sql)).toBe(2);
    expect(withHidden.sql).toContain('$hidden_0');
    expect(withHidden.sql).toContain('$hidden_1');
    expect(valueTuples(withoutHidden.sql)).toBe(1);
    expect(withoutHidden.sql).not.toContain('$hidden_0');
    expect(withHidden.sql).toContain('$secret_bi_0');
  });

  it('does not open a nested transaction for a caller-owned {trx}', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();

    await db.transaction().execute(async (trx) => {
      await ImFullOrder.insertMany([makeRow('caller-tx')], { trx });
    });
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(db.transactionOptions).toHaveLength(1);
  });

  it('dooms a caller-owned {trx} when a batch failure reason is undefined', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).inTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();

    let caught = false;
    await expect(
      db.transaction().execute(async (trx) => {
        const original = (trx as any).getMockImplementation();
        (trx as any).mockImplementation((strings: TemplateStringsArray) => {
          const query = original(strings);
          if (strings[0].includes('UPSERT INTO `im_full_orders`')) {
            query.then = (
              _resolve: unknown,
              reject: (reason?: unknown) => void,
            ) => reject(undefined);
          }
          return query;
        });
        try {
          await ImFullOrder.insertMany([makeRow('undefined-failure')], { trx });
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

  it('retries a transient batch abort with the same immutable payloads', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .inTransaction()
      .throws(abortedTransactionError());
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();

    await ImFullOrder.insertMany([makeRow('retry-me', ORG_A, 'retry-hidden')]);
    db.assertComplete();

    const attempts = upserts(db);
    expect(attempts).toHaveLength(2);
    for (const name of [
      'secret_0',
      'hidden_0',
      'secret_bi_0',
      '_ydb_envelope_0',
      '_ydb_enc_scheme_0',
    ]) {
      const left = rawParam(attempts[0], name);
      const right = rawParam(attempts[1], name);
      expect(sameBytes(left, right)).toBe(true);
    }
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
      'begin',
      'commit',
    ]);
  });

  it('creates a distinct per-write EEK generation for every row', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImFullOrder], { eekLifetime: 'per-write' });
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_full_orders`/)
      .inTransaction()
      .returnsRows();

    await ImFullOrder.insertMany([
      makeRow('pw-1', ORG_A),
      makeRow('pw-2', ORG_A),
    ]);
    db.assertComplete();

    const [upsert] = upserts(db);
    const first = decodeEnvelope(
      rawParam<Uint8Array>(upsert, '_ydb_envelope_0'),
    );
    const second = decodeEnvelope(
      rawParam<Uint8Array>(upsert, '_ydb_envelope_1'),
    );
    expect(first.eek?.id).not.toBe(second.eek?.id);
    expect(
      sameBytes(rawParam(upsert, 'secret_0'), rawParam(upsert, 'secret_1')),
    ).toBe(false);
  });

  it('keeps legacy-only insertMany SQL byte-identical', async () => {
    const db = createScriptedExecutor();
    const legacy = new LegacyProvider();
    configureEntities([ImLegacyOrder], {
      executor: db.executor,
      encryptionProvider: legacy,
    });
    db.expect(/UPSERT INTO `im_legacy_orders`/)
      .outsideTransaction()
      .returnsRows();
    const first = new ImLegacyOrder();
    first.secret = 'legacy-1';
    const second = new ImLegacyOrder();
    second.secret = 'legacy-2';
    await ImLegacyOrder.insertMany([first, second]);
    db.assertComplete();

    const [upsert] = upserts(db);
    expect(upsert.sql).not.toContain('_ydb_enc_scheme');
    expect(upsert.sql).not.toContain('_ydb_envelope');
    expect(upsert.sql).not.toContain('secret_bi');
    expect(valueTuples(upsert.sql)).toBe(2);
    expect(db.transactionEvents).toHaveLength(0);
  });

  it('keeps per-entity rows on the entity blind-index domain', async () => {
    const db = createScriptedExecutor();
    configure(db, 'per-entity', [ImEntityOrder]);
    db.expect(/UPSERT INTO `im_entity_orders`/)
      .outsideTransaction()
      .returnsRows();
    const first = new ImEntityOrder();
    first.secret = 'same-plaintext';
    const second = new ImEntityOrder();
    second.secret = 'same-plaintext';
    await ImEntityOrder.insertMany([first, second]);
    db.assertComplete();

    const [upsert] = upserts(db);
    expect(upsert.sql).not.toContain('tenant_keys');
    expect(rawParam(upsert, 'secret_bi_0')).toBe(
      rawParam(upsert, 'secret_bi_1'),
    );
    const envelope = decodeEnvelope(
      rawParam<Uint8Array>(upsert, '_ydb_envelope_0'),
    );
    expect(envelope.mode).toBe('per-entity');
    expect(envelope.eek?.wrapping.kind).toBe('mek');
  });
});

describe('WS3b1 insertMany envelope write expressions (#320)', () => {
  it('uses per-row UPSERT batch statements and applies server readback in input order', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImExprOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    const firstServer = new Date('2026-01-01T00:00:00.000Z');
    const secondServer = new Date('2026-01-02T00:00:00.000Z');
    db.expect(/UPSERT INTO `im_expr_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: EXPR_UUID_A,
        attempts: 5n,
        next_attempt_at: firstServer,
      });
    db.expect(/UPSERT INTO `im_expr_orders`/)
      .inTransaction()
      .returnsRows({
        uuid: EXPR_UUID_A,
        attempts: 9n,
        next_attempt_at: secondServer,
      });

    const first = makeExprRow(EXPR_UUID_A, now());
    const second = makeExprRow(EXPR_UUID_A, now());
    const result = await ImExprOrder.insertMany([
      first as any,
      second as any,
    ] as any);
    db.assertComplete();

    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
    expect(first.attempts).toBe(0);
    expect(second.attempts).toBe(0);
    expect(first.next_attempt_at).toBe(firstServer);
    expect(second.next_attempt_at).toBe(secondServer);

    const orderCalls = db.calls.filter((call) =>
      call.sql.includes('`im_expr_orders`'),
    );
    expect(orderCalls).toHaveLength(2);
    for (const call of orderCalls) {
      expect(call.sql).toContain('UPSERT INTO `im_expr_orders`');
      expect(call.sql).not.toContain('INSERT INTO `im_expr_orders`');
      expect(call.sql).toContain('RETURNING *');
      expect(call.sql).toContain('CurrentUtcTimestamp()');
      expect(call.sql).not.toContain('$next_attempt_at');
    }
    // Both statements ran inside the single ORM-owned batch transaction.
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
  });

  it('applies server readback for an autocommit expression row before a later row fails', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImExprOrder]);
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/INSERT INTO `im_expr_orders`/)
      .inTransaction()
      .returnsRows();
    const seed = new ImExprOrder();
    seed.organization = { id: ORG_A } as ImOrg;
    seed.secret = 'seed-secret';
    seed.attempts = 0;
    (seed as any).next_attempt_at = null;
    await ImExprOrder.save(seed);
    db.assertComplete();
    const keyInsert = db.calls.find((call) =>
      call.sql.includes('INSERT INTO `im_org_tenant_keys`'),
    )!;

    db.expect(STATE_SELECT)
      .outsideTransaction()
      .returnsRows(stateRowFromKeyInsert(keyInsert));
    db.expect(VERSION_SELECT)
      .outsideTransaction()
      .returnsRows(versionRowFromKeyInsert(keyInsert));
    const serverDate = new Date('2026-02-02T00:00:00.000Z');
    db.expect(/UPSERT INTO `im_expr_orders`/)
      .outsideTransaction()
      .returnsRows({
        uuid: EXPR_UUID_A,
        attempts: 1n,
        next_attempt_at: serverDate,
      });
    db.expect(/UPSERT INTO `im_expr_orders`/)
      .outsideTransaction()
      .throws(new Error('second row failed'));

    const first = makeExprRow(EXPR_UUID_A, now());
    const second = makeExprRow(EXPR_UUID_B, now());
    await expect(
      ImExprOrder.insertMany([first as any, second as any] as any),
    ).rejects.toThrow('second row failed');
    db.assertComplete();
    expect(first.next_attempt_at).toBe(serverDate);
  });

  it('rolls back the ORM-owned batch transaction when a row fails mid-batch', async () => {
    const db = createScriptedExecutor();
    configure(db, 'full', [ImExprOrder]);
    db.expect(STATE_SELECT).outsideTransaction().returnsRows();
    db.expect(/INSERT INTO `im_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
    db.expect(/UPSERT INTO `im_expr_orders`/)
      .inTransaction()
      .returnsRows({ uuid: EXPR_UUID_A, attempts: 1n });
    db.expect(/UPSERT INTO `im_expr_orders`/)
      .inTransaction()
      .throws(new Error('mid-batch failure'));

    const first = makeExprRow(EXPR_UUID_A, now());
    const second = makeExprRow(EXPR_UUID_B, now());
    await expect(
      ImExprOrder.insertMany([first as any, second as any] as any),
    ).rejects.toThrow('mid-batch failure');
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(
      db.calls.filter((call) => call.sql.includes('`im_expr_orders`')),
    ).toHaveLength(2);
  });
});
