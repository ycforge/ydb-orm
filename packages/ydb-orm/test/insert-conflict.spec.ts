import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import type { YdbExecutor } from '../src/index.js';
import {
  InMemoryQueryCache,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbIndex,
  YdbPrimaryColumn,
  YdbQueryError,
  YdbTransactionManager,
  configureEntities,
  getOrCreateRepository,
  now,
  type QueryOptions,
  type Utf8,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';

function uuidFor(index: number): Uuid {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

@YdbEntity('cf_items')
@YdbIndex({ columns: ['email'], name: 'cf_items_email_uq', unique: true })
class CfItem extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare label: Utf8;

  @YdbColumn('Utf8')
  declare email: Utf8;

  @YdbColumn('Int64')
  declare attempts?: number;
}

@YdbEntity('cf_composite')
class CfComposite extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  declare tenant_id: Utf8;

  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare value: Utf8;
}

@YdbEntity('cf_jobs')
@YdbIndex({ columns: ['slot'], name: 'cf_jobs_slot_uq', unique: true })
class CfJob extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbColumn('Utf8')
  declare name: Utf8;

  @YdbColumn('Timestamp')
  declare slot: Date;

  @YdbColumn('Timestamp')
  declare heartbeat: Date;

  @YdbColumn('Int64')
  declare attempts: number;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('cf_envelopes')
class CfEnvelope extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted()
  declare secret: string;
}

function item(
  uuid: Uuid,
  email: Utf8,
  label: Utf8 = 'label',
  attempts?: number,
): CfItem {
  const entity = new CfItem();
  entity.uuid = uuid;
  entity.label = label;
  entity.email = email;
  if (attempts !== undefined) entity.attempts = attempts;
  return entity;
}

function row(
  uuid: Uuid,
  label: Utf8,
  email: Utf8,
  attempts?: number,
): Record<string, unknown> {
  return attempts === undefined
    ? { uuid, label, email }
    : { uuid, label, email, attempts };
}

function composite(tenant_id: Utf8, id: Uuid, value: Utf8): CfComposite {
  const entity = new CfComposite();
  entity.tenant_id = tenant_id;
  entity.id = id;
  entity.value = value;
  return entity;
}

function job(
  uuid: Uuid,
  name: Utf8,
  slot: Date,
  attempts = 0,
  heartbeat = new Date('2026-01-01T00:00:00.000Z'),
): CfJob {
  const entity = new CfJob();
  entity.uuid = uuid;
  entity.name = name;
  entity.slot = slot;
  entity.heartbeat = heartbeat;
  entity.attempts = attempts;
  return entity;
}

function wrapTransactionErrors(executor: YdbExecutor): YdbExecutor {
  const wrapped = ((...args: unknown[]) =>
    (executor as any)(...args)) as unknown as YdbExecutor;
  (wrapped as any).transaction = (options?: unknown) => ({
    execute: async <T>(fn: (trx: YdbExecutor) => Promise<T>): Promise<T> => {
      try {
        return await (executor as any)
          .transaction(options)
          .execute((trx: YdbExecutor) => fn(trx));
      } catch (error) {
        throw new Error('Transaction failed.', { cause: error });
      }
    },
  });
  return wrapped;
}

const PK_SELECT_ITEMS =
  /^SELECT `uuid`, `email` FROM `cf_items` WHERE `uuid` IN /;
const UNIQUE_SELECT_ITEMS =
  /^SELECT `uuid`, `email` FROM `cf_items` WHERE `email` IN /;

afterEach(() => {
  for (const entity of [CfItem, CfComposite, CfJob, CfEnvelope]) {
    entity.setExecutor(undefined);
    entity.setCacheProvider(undefined);
    entity.setValidationProvider(undefined);
    entity.setEncryptionProvider(undefined);
    entity.setBlindIndexProvider(undefined);
  }
});

describe('insertManyWithConflict (#323): validation and envelopes', () => {
  it('rejects missing or invalid conflict mode before SQL', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);

    await expect(
      CfItem.insertManyWithConflict([item(U1, 'a@x')], undefined as any),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'INSERT_MANY_INVALID_CONFLICT_MODE',
    });
    await expect(
      getOrCreateRepository(CfItem).insertManyWithConflict([item(U1, 'a@x')], {
        onConflict: 'upsert' as any,
      }),
    ).rejects.toMatchObject({
      code: 'INSERT_MANY_INVALID_CONFLICT_MODE',
    });
    expect(db.calls).toHaveLength(0);
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });

  it('rejects envelope-enrolled entities with UNSUPPORTED_ON_ENVELOPE before SQL', async () => {
    const db = createScriptedExecutor();
    const stack = stubEncryptionStack('cf');
    configureEntities([CfEnvelope], {
      executor: db.executor,
      encryption: {
        mode: 'per-entity',
        master: { readProviders: [stack.master], writeProvider: stack.master },
        data: { readProviders: [stack.data], writeProvider: stack.data },
        blindIndex: {
          readProviders: [stack.blindIndex],
          writeProvider: stack.blindIndex,
        },
      },
    });
    const entity = new CfEnvelope();
    entity.uuid = U1;
    entity.secret = 's';

    await expect(
      CfEnvelope.insertManyWithConflict([entity], { onConflict: 'replace' }),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'UNSUPPORTED_ON_ENVELOPE',
    });
    expect(db.calls).toHaveLength(0);
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });
});

describe('insertManyWithConflict (#323): fail/ignore/replace semantics', () => {
  it('keeps default insertMany ordinary SQL/behavior with widened options carrying onConflict', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    const typedOptions = { trx: db.executor, onConflict: 'fail' as const };
    const widened: QueryOptions = typedOptions;
    expect('onConflict' in widened).toBe(true);
    db.expect(
      /^UPSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES \(\$uuid_0, \$label_0, \$email_0\), \(\$uuid_1, \$label_1, \$email_1\)$/,
    )
      .outsideTransaction()
      .returns([]);
    const first = item(U1, 'a@x', 'one');
    const second = item(U2, 'b@x', 'two');

    const result = await CfItem.insertMany([first, second], widened);

    expect(result).toEqual([first, second]);
    expect(result[0]).toBe(first);
    expect(result[1]).toBe(second);
    expect(db.calls).toHaveLength(1);
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });

  it('fail mode maps to INSERT and runs a single statement without a transaction', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(
      /^INSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES \(\$uuid_0, \$label_0, \$email_0\), \(\$uuid_1, \$label_1, \$email_1\)$/,
    )
      .outsideTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'a@x', 'one'), item(U2, 'b@x', 'two')],
      { onConflict: 'fail' },
    );

    expect(result).toEqual({
      created: 2,
      updated: 0,
      skipped: 0,
      keys: [[U1], [U2]],
    });
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });

  it('fail mode runs multiple shapes in one ORM transaction in input order', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(/^INSERT INTO `cf_items` /)
      .inTransaction()
      .returns([]);
    db.expect(/^INSERT INTO `cf_items` /)
      .inTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'a@x', 'one'), item(U2, 'b@x', 'two', 3)],
      { onConflict: 'fail' },
    );

    expect(result.created).toBe(2);
    expect(result.keys).toEqual([[U1], [U2]]);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(db.transactionOptions).toEqual([
      { isolation: 'serializableReadWrite' },
    ]);
    expect(db.calls[0].scope).toBe(db.transactionEvents[0].label);
    expect(db.calls[0].sql).toContain('(`uuid`, `label`, `email`)');
    expect(db.calls[1].sql).toContain('(`uuid`, `label`, `email`, `attempts`)');
    db.assertComplete();
  });

  it('rejects multi-statement fail and ignore/replace plans without transaction capability before SQL', async () => {
    const db = createScriptedExecutor();
    const noTx = ((..._args: unknown[]) => {
      throw new Error('unexpected SQL');
    }) as any;
    CfItem.setExecutor(noTx);

    await expect(
      CfItem.insertManyWithConflict(
        [item(U1, 'a@x', 'one'), item(U2, 'b@x', 'two', 3)],
        { onConflict: 'fail' },
      ),
    ).rejects.toMatchObject({ code: 'INSERT_MANY_TRANSACTION_REQUIRED' });
    await expect(
      CfItem.insertManyWithConflict([item(U1, 'a@x')], {
        onConflict: 'ignore',
      }),
    ).rejects.toMatchObject({ code: 'INSERT_MANY_TRANSACTION_REQUIRED' });
    await expect(
      CfItem.insertManyWithConflict([item(U1, 'a@x')], {
        onConflict: 'replace',
      }),
    ).rejects.toMatchObject({ code: 'INSERT_MANY_TRANSACTION_REQUIRED' });

    expect(db.calls).toHaveLength(0);
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });

  it('ignore mode pre-reads PK/unique state, inserts new rows and skips existing PKs', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(
      /^SELECT `uuid`, `email` FROM `cf_items` WHERE `uuid` IN \(\$pk0, \$pk1\)$/,
    )
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    db.expect(
      /^SELECT `uuid`, `email` FROM `cf_items` WHERE `email` IN \(\$uq0, \$uq1\)$/,
    )
      .inTransaction()
      .returns([]);
    db.expect(
      /^INSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES \(\$uuid_0, \$label_0, \$email_0\)$/,
    )
      .inTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'a@x', 'old'), item(U2, 'b@x', 'new')],
      { onConflict: 'ignore' },
    );

    expect(result).toEqual({
      created: 1,
      updated: 0,
      skipped: 1,
      keys: [[U2]],
    });
    expect(db.calls).toHaveLength(3);
    expect(db.calls[2].sql).toMatch(
      /^INSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES /,
    );
    expect(db.calls[2].sql).not.toMatch(/INSERT\s+OR\s+IGNORE/);
    expect(db.calls.map((call) => call.scope)).toEqual([
      db.transactionEvents[0].label,
      db.transactionEvents[0].label,
      db.transactionEvents[0].label,
    ]);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    db.assertComplete();
  });

  it('ignore emits zero writes when every row is skipped and never emits unsupported insert-or-ignore syntax', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'a@x', 'old'), item(U2, 'a@x', 'duplicate')],
      { onConflict: 'ignore' },
    );

    expect(result).toEqual({
      created: 0,
      updated: 0,
      skipped: 2,
      keys: [],
    });
    expect(db.calls).toHaveLength(2);
    expect(db.calls.every((call) => !call.sql.includes('INSERT'))).toBe(true);
    expect(db.calls.some((call) => /INSERT\s+OR\s+IGNORE/.test(call.sql))).toBe(
      false,
    );
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    db.assertComplete();
  });

  it('replace mode pre-reads and upserts, counting updated existing rows and created keys', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(
      /^UPSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES \(\$uuid_0, \$label_0, \$email_0\), \(\$uuid_1, \$label_1, \$email_1\)$/,
    )
      .inTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'a@x', 'changed'), item(U2, 'b@x', 'new')],
      { onConflict: 'replace' },
    );

    expect(result).toEqual({
      created: 1,
      updated: 1,
      skipped: 0,
      keys: [[U2]],
    });
    db.assertComplete();
  });

  it('ignore skips unique conflicts against existing and externally read rows without SQL for skipped rows', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'taken@x' });
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'taken@x', 'existing'), item(U2, 'taken@x', 'conflict')],
      { onConflict: 'ignore' },
    );
    expect(result).toEqual({
      created: 0,
      updated: 0,
      skipped: 2,
      keys: [],
    });
    expect(db.calls).toHaveLength(2);
    db.assertComplete();

    const externalDb = createScriptedExecutor();
    CfItem.setExecutor(externalDb.executor);
    externalDb
      .expect(
        /^SELECT `uuid`, `email` FROM `cf_items` WHERE `uuid` IN \(\$pk0\)$/,
      )
      .inTransaction()
      .returns([]);
    externalDb
      .expect(
        /^SELECT `uuid`, `email` FROM `cf_items` WHERE `email` IN \(\$uq0\)$/,
      )
      .inTransaction()
      .returnsRows({ uuid: U3, label: 'existing', email: 'taken@x' });
    const skipped = await CfItem.insertManyWithConflict(
      [item(U1, 'taken@x', 'new-row')],
      { onConflict: 'ignore' },
    );
    expect(skipped).toEqual({
      created: 0,
      updated: 0,
      skipped: 1,
      keys: [],
    });
    expect(externalDb.calls).toHaveLength(2);
    externalDb.assertComplete();
  });

  it('ignore skips within-batch unique duplicates while keeping the first row', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(
      /^INSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES \(\$uuid_0, \$label_0, \$email_0\)$/,
    )
      .inTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'same@x', 'first'), item(U2, 'same@x', 'second')],
      { onConflict: 'ignore' },
    );

    expect(result).toEqual({
      created: 1,
      updated: 0,
      skipped: 1,
      keys: [[U1]],
    });
    expect(db.calls).toHaveLength(3);
    expect(db.calls[2].sql).not.toMatch(/INSERT\s+OR\s+IGNORE/);
    expect(db.calls[2].params.label_0).toMatchObject({ value: 'first' });
    db.assertComplete();
  });

  it('unwraps the original YdbQueryError from ORM-owned explicit-mode transactions', async () => {
    const replaceDb = createScriptedExecutor();
    CfItem.setExecutor(wrapTransactionErrors(replaceDb.executor));
    replaceDb.expect(PK_SELECT_ITEMS).inTransaction().returns([]);
    replaceDb
      .expect(UNIQUE_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U3, email: 'taken@x' });
    await expect(
      CfItem.insertManyWithConflict([item(U1, 'taken@x', 'conflict')], {
        onConflict: 'replace',
      }),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'UNIQUE_CONFLICT',
    });
    expect(replaceDb.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(replaceDb.calls).toHaveLength(2);
    replaceDb.assertComplete();

    const failDb = createScriptedExecutor();
    CfItem.setExecutor(wrapTransactionErrors(failDb.executor));
    failDb
      .expect(/^INSERT INTO `cf_items` /)
      .inTransaction()
      .returns([]);
    const bodyError = new YdbQueryError('UNIQUE_CONFLICT', 'fail-batch');
    failDb
      .expect(/^INSERT INTO `cf_items` /)
      .inTransaction()
      .throws(bodyError);
    await expect(
      CfItem.insertManyWithConflict(
        [item(U1, 'a@x', 'one'), item(U2, 'b@x', 'two', 3)],
        { onConflict: 'fail' },
      ),
    ).rejects.toBe(bodyError);
    expect(failDb.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    failDb.assertComplete();
  });

  it('keeps non-YdbQueryError transaction failures wrapped for ORM-owned explicit modes', async () => {
    const failDb = createScriptedExecutor();
    CfItem.setExecutor(wrapTransactionErrors(failDb.executor));
    failDb
      .expect(/^INSERT INTO `cf_items` /)
      .inTransaction()
      .returns([]);
    failDb
      .expect(/^INSERT INTO `cf_items` /)
      .inTransaction()
      .throws(new Error('duplicate'));
    await expect(
      CfItem.insertManyWithConflict(
        [item(U1, 'a@x', 'one'), item(U2, 'b@x', 'two', 3)],
        { onConflict: 'fail' },
      ),
    ).rejects.toMatchObject({
      message: 'Transaction failed.',
      cause: expect.objectContaining({ message: 'duplicate' }),
    });
    expect(failDb.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    failDb.assertComplete();
  });

  it('replace throws UNIQUE_CONFLICT for other-row unique conflicts and rolls back ORM transaction', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);

    await expect(
      CfItem.insertManyWithConflict(
        [item(U1, 'a@x', 'one'), item(U2, 'a@x', 'conflict')],
        { onConflict: 'replace' },
      ),
    ).rejects.toMatchObject({
      name: 'YdbQueryError',
      code: 'UNIQUE_CONFLICT',
    });
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(db.calls).toHaveLength(3);
    db.assertComplete();

    const externalDb = createScriptedExecutor();
    CfItem.setExecutor(externalDb.executor);
    externalDb
      .expect(
        /^SELECT `uuid`, `email` FROM `cf_items` WHERE `uuid` IN \(\$pk0\)$/,
      )
      .inTransaction()
      .returns([]);
    externalDb
      .expect(
        /^SELECT `uuid`, `email` FROM `cf_items` WHERE `email` IN \(\$uq0\)$/,
      )
      .inTransaction()
      .returnsRows({ uuid: U3, label: 'existing', email: 'taken@x' });
    await expect(
      CfItem.insertManyWithConflict([item(U1, 'taken@x', 'new-row')], {
        onConflict: 'replace',
      }),
    ).rejects.toMatchObject({ code: 'UNIQUE_CONFLICT' });
    expect(externalDb.calls).toHaveLength(2);
    externalDb.assertComplete();
  });

  it('replace tracks released and newly occupied unique tuples across earlier replacements', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' }, { uuid: U2, email: 'b@x' });
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(
      /^UPSERT INTO `cf_items` \(`uuid`, `label`, `email`\) VALUES \(\$uuid_0, \$label_0, \$email_0\), \(\$uuid_1, \$label_1, \$email_1\)$/,
    )
      .inTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U2, 'c@x', 'u2'), item(U1, 'b@x', 'u1')],
      { onConflict: 'replace' },
    );

    expect(result).toEqual({
      created: 0,
      updated: 2,
      skipped: 0,
      keys: [],
    });
    expect(db.calls).toHaveLength(3);
    expect(db.calls[2].params.email_0).toMatchObject({ value: 'c@x' });
    expect(db.calls[2].params.email_1).toMatchObject({ value: 'b@x' });
    db.assertComplete();

    const conflictDb = createScriptedExecutor();
    CfItem.setExecutor(conflictDb.executor);
    conflictDb
      .expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' }, { uuid: U2, email: 'b@x' });
    conflictDb.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    await expect(
      CfItem.insertManyWithConflict(
        [item(U1, 'b@x', 'u1'), item(U2, 'c@x', 'u2')],
        { onConflict: 'replace' },
      ),
    ).rejects.toMatchObject({ code: 'UNIQUE_CONFLICT' });
    expect(conflictDb.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(conflictDb.calls).toHaveLength(2);
    conflictDb.assertComplete();

    const occupiedDb = createScriptedExecutor();
    CfItem.setExecutor(occupiedDb.executor);
    occupiedDb.expect(PK_SELECT_ITEMS).inTransaction().returns([]);
    occupiedDb.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    occupiedDb
      .expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    await expect(
      CfItem.insertManyWithConflict(
        [item(U1, 'new@x', 'one'), item(U2, 'new@x', 'two')],
        { onConflict: 'replace' },
      ),
    ).rejects.toMatchObject({ code: 'UNIQUE_CONFLICT' });
    expect(occupiedDb.calls).toHaveLength(3);
    occupiedDb.assertComplete();
  });

  it('replace retains omitted unique values when building candidate tuples', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    db.expect(
      /^SELECT `uuid`, `email` FROM `cf_items` WHERE `email` IN \(\$uq0, \$uq1\)$/,
    )
      .inTransaction()
      .returns([]);
    db.expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    db.expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);

    const patch = new CfItem();
    patch.uuid = U1;
    patch.label = 'only-label';
    const result = await CfItem.insertManyWithConflict(
      [patch, item(U2, 'b@x', 'new-row')],
      { onConflict: 'replace' },
    );

    expect(result).toEqual({
      created: 1,
      updated: 1,
      skipped: 0,
      keys: [[U2]],
    });
    expect(db.calls).toHaveLength(4);
    expect(db.calls[2].sql).toContain('(`uuid`, `label`)');
    expect(db.calls[3].sql).toContain('(`uuid`, `label`, `email`)');
    db.assertComplete();

    const conflictDb = createScriptedExecutor();
    CfItem.setExecutor(conflictDb.executor);
    conflictDb
      .expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    conflictDb
      .expect(
        /^SELECT `uuid`, `email` FROM `cf_items` WHERE `email` IN \(\$uq0\)$/,
      )
      .inTransaction()
      .returns([]);
    conflictDb
      .expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    await expect(
      CfItem.insertManyWithConflict([patch, item(U2, 'a@x', 'conflict')], {
        onConflict: 'replace',
      }),
    ).rejects.toMatchObject({ code: 'UNIQUE_CONFLICT' });
    expect(conflictDb.calls).toHaveLength(3);
    conflictDb.assertComplete();
  });

  it('supports composite PK pre-read (OR-of-AND) and keys in physical PK order', async () => {
    const db = createScriptedExecutor();
    CfComposite.setExecutor(db.executor);
    db.expect(
      /^SELECT `tenant_id`, `id` FROM `cf_composite` WHERE \(`tenant_id` = \$pk0_0 AND `id` = \$pk0_1\) OR \(`tenant_id` = \$pk1_0 AND `id` = \$pk1_1\)$/,
    )
      .inTransaction()
      .returnsRows({ tenant_id: 't1', id: U1, value: 'old' });
    db.expect(
      /^UPSERT INTO `cf_composite` \(`tenant_id`, `id`, `value`\) VALUES \(\$tenant_id_0, \$id_0, \$value_0\), \(\$tenant_id_1, \$id_1, \$value_1\)$/,
    )
      .inTransaction()
      .returns([]);

    const result = await CfComposite.insertManyWithConflict(
      [composite('t1', U1, 'updated'), composite('t2', U2, 'new')],
      { onConflict: 'replace' },
    );

    expect(result).toEqual({
      created: 1,
      updated: 1,
      skipped: 0,
      keys: [['t2', U2]],
    });
    db.assertComplete();
  });

  it('rejects expressions on unique-index keys for every explicit mode before SQL/transactions', async () => {
    for (const mode of ['fail', 'ignore', 'replace'] as const) {
      const db = createScriptedExecutor();
      CfJob.setExecutor(db.executor);
      const slot = new Date('2026-01-01T00:00:00.000Z');
      await expect(
        CfJob.insertManyWithConflict(
          [job(U1, 'ok', slot), job(U2, 'late', now() as any)],
          { onConflict: mode },
        ),
      ).rejects.toMatchObject({
        name: 'YdbQueryError',
        code: 'EXPRESSION_CONTEXT',
      });
      expect(db.calls).toHaveLength(0);
      expect(db.transactionEvents).toHaveLength(0);
      db.assertComplete();
    }
  });

  it('allows an expression on a non-key column in explicit replace and applies returned value', async () => {
    const db = createScriptedExecutor();
    CfJob.setExecutor(db.executor);
    const slot = new Date('2026-01-01T00:00:00.000Z');
    const serverHeartbeat = new Date('2026-02-02T00:00:00.000Z');
    db.expect(
      /^SELECT `uuid`, `slot` FROM `cf_jobs` WHERE `uuid` IN \(\$pk0\)$/,
    )
      .inTransaction()
      .returnsRows({ uuid: U1, slot });
    db.expect(
      /^SELECT `uuid`, `slot` FROM `cf_jobs` WHERE `slot` IN \(\$uq0\)$/,
    )
      .inTransaction()
      .returns([]);
    db.expect(
      /^UPSERT INTO `cf_jobs` \(`uuid`, `name`, `slot`, `heartbeat`, `attempts`\) VALUES \(\$uuid, \$name, \$slot, CurrentUtcTimestamp\(\), \$attempts\) RETURNING \*$/,
    )
      .inTransaction()
      .returnsRows({
        uuid: U1,
        name: 'job',
        slot,
        heartbeat: serverHeartbeat,
        attempts: 0,
      });
    const entity = job(U1, 'job', slot, 0);
    (entity as any).heartbeat = now();

    const result = await CfJob.insertManyWithConflict([entity], {
      onConflict: 'replace',
    });

    expect(result.updated).toBe(1);
    expect(entity.heartbeat).toEqual(serverHeartbeat);
    expect(entity.attempts).toBe(0);
    db.assertComplete();
  });

  it('interleaves shapes A/B/A in original input order', async () => {
    const ignoreDb = createScriptedExecutor();
    CfItem.setExecutor(ignoreDb.executor);
    ignoreDb.expect(PK_SELECT_ITEMS).inTransaction().returns([]);
    ignoreDb.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    ignoreDb
      .expect(/^INSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    ignoreDb
      .expect(/^INSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    const ignoreResult = await CfItem.insertManyWithConflict(
      [
        item(U1, 'a@x', 'first'),
        item(U2, 'b@x', 'second', 9),
        item(U1, 'c@x', 'third'),
      ],
      { onConflict: 'ignore' },
    );
    expect(ignoreResult).toEqual({
      created: 2,
      updated: 0,
      skipped: 1,
      keys: [[U1], [U2]],
    });
    expect(ignoreDb.calls).toHaveLength(4);
    expect(ignoreDb.calls[2].sql).not.toContain('`attempts`');
    expect(ignoreDb.calls[3].sql).toContain('`attempts`');
    ignoreDb.assertComplete();

    const replaceDb = createScriptedExecutor();
    CfItem.setExecutor(replaceDb.executor);
    replaceDb.expect(PK_SELECT_ITEMS).inTransaction().returns([]);
    replaceDb.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    replaceDb
      .expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    replaceDb
      .expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    replaceDb
      .expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    const replaceResult = await CfItem.insertManyWithConflict(
      [
        item(U1, 'a@x', 'first'),
        item(U2, 'b@x', 'second', 9),
        item(U1, 'c@x', 'third'),
      ],
      { onConflict: 'replace' },
    );
    expect(replaceResult).toEqual({
      created: 2,
      updated: 1,
      skipped: 0,
      keys: [[U1], [U2]],
    });
    expect(replaceDb.calls).toHaveLength(5);
    expect(replaceDb.calls[4].params.label_0).toMatchObject({
      value: 'third',
    });
    replaceDb.assertComplete();

    const failDb = createScriptedExecutor();
    CfItem.setExecutor(failDb.executor);
    failDb
      .expect(/^INSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    failDb
      .expect(/^INSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    failDb
      .expect(/^INSERT INTO `cf_items`/)
      .inTransaction()
      .throws(new Error('duplicate'));
    await expect(
      CfItem.insertManyWithConflict(
        [
          item(U1, 'a@x', 'first'),
          item(U2, 'b@x', 'second', 9),
          item(U1, 'c@x', 'third'),
        ],
        { onConflict: 'fail' },
      ),
    ).rejects.toThrow('duplicate');
    expect(failDb.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
    expect(failDb.calls).toHaveLength(3);
    failDb.assertComplete();
  });
});

describe('insertManyWithConflict (#323): caller ownership and cache eviction', () => {
  it('caller catches a late UNIQUE_CONFLICT in replace and commits earlier writes', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    db.expect(PK_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(UNIQUE_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U3, label: 'existing', email: 'taken@x' });
    db.expect(/^UPSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);
    const manager = new YdbTransactionManager(db.executor);

    await manager.runInTransaction(async (trx) => {
      await expect(
        CfItem.insertManyWithConflict(
          [item(U1, 'free@x', 'earlier'), item(U2, 'taken@x', 'late')],
          { trx, onConflict: 'replace' },
        ),
      ).rejects.toMatchObject({ code: 'UNIQUE_CONFLICT' });
    });

    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(db.calls).toHaveLength(3);
    db.assertComplete();
  });

  it('evicts cache once on commit (explicit trx and ambient join) and not on rollback', async () => {
    for (const ambient of [false, true]) {
      const db = createScriptedExecutor();
      const cache = new InMemoryQueryCache();
      configureEntities([CfItem], {
        executor: db.executor,
        cache: { provider: cache },
      });
      const manager = new YdbTransactionManager(db.executor, { ambient });

      db.expect(
        /^SELECT .* FROM `cf_items` WHERE `uuid` = \$w0 LIMIT 1$/,
      ).returnsRows(row(U1, 'old', 'a@x'));
      await CfItem.find({ uuid: U1 }, { cache: { ttlMs: 60_000 } });
      expect(cache.stats().evicts).toBe(0);

      db.expect(PK_SELECT_ITEMS)
        .inTransaction()
        .returnsRows({ uuid: U1, email: 'a@x' });
      db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
      db.expect(/^UPSERT INTO `cf_items`/)
        .inTransaction()
        .returns([]);
      await manager.runInTransaction(async (trx) => {
        const result = await CfItem.insertManyWithConflict(
          [item(U1, 'a@x', 'changed')],
          ambient ? { onConflict: 'replace' } : { trx, onConflict: 'replace' },
        );
        expect(result.updated).toBe(1);
        expect(cache.stats().evicts).toBe(0);
      });
      expect(cache.stats().evicts).toBe(1);
      const evictsAfterCommit = cache.stats().evicts;

      db.expect(
        /^SELECT .* FROM `cf_items` WHERE `uuid` = \$w0 LIMIT 1$/,
      ).returnsRows(row(U1, 'changed', 'a@x'));
      const fresh = await CfItem.find(
        { uuid: U1 },
        { cache: { ttlMs: 60_000 } },
      );
      expect(fresh?.label).toBe('changed');
      expect(cache.stats().evicts).toBe(evictsAfterCommit);

      db.expect(PK_SELECT_ITEMS)
        .inTransaction()
        .returnsRows({ uuid: U1, email: 'a@x' }, { uuid: U2, email: 'b@x' });
      db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
      db.expect(/^UPSERT INTO `cf_items`/)
        .inTransaction()
        .returns([]);
      await expect(
        manager.runInTransaction(async (trx) => {
          await CfItem.insertManyWithConflict(
            [item(U1, 'a@x', 'changed'), item(U2, 'a@x', 'conflict')],
            ambient
              ? { onConflict: 'replace' }
              : { trx, onConflict: 'replace' },
          );
        }),
      ).rejects.toMatchObject({ code: 'UNIQUE_CONFLICT' });
      expect(cache.stats().evicts).toBe(evictsAfterCommit);
      const stillCached = await CfItem.find(
        { uuid: U1 },
        { cache: { ttlMs: 60_000 } },
      );
      expect(stillCached?.label).toBe('changed');
      db.assertComplete();
    }
  });

  it('rejects an untrackable cached transaction before writes', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([CfItem], {
      executor: db.executor,
      cache: { provider: cache },
    });
    await expect(
      CfItem.insertManyWithConflict([item(U1, 'a@x')], {
        trx: db.executor,
        onConflict: 'replace',
      }),
    ).rejects.toMatchObject({
      code: 'INSERT_MANY_CACHE_COMMIT_UNSUPPORTED',
    });
    expect(db.calls).toHaveLength(0);
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });

  it('pre-reads PK and unique-key state in chunks of at most 500', async () => {
    const db = createScriptedExecutor();
    CfItem.setExecutor(db.executor);
    const rows = Array.from({ length: 501 }, (_, index) =>
      item(uuidFor(index), `u${index}@x`, `label-${index}`),
    );
    const preRead =
      /^SELECT `uuid`, `email` FROM `cf_items` WHERE `(?:uuid|email)` IN /;
    for (let i = 0; i < 4; i += 1) {
      db.expect(preRead).inTransaction().returns([]);
    }
    for (let i = 0; i < 6; i += 1) {
      db.expect(/^UPSERT INTO `cf_items`/)
        .inTransaction()
        .returns([]);
    }

    const result = await CfItem.insertManyWithConflict(rows, {
      onConflict: 'replace',
    });

    expect(result.created).toBe(501);
    expect(result.keys).toHaveLength(501);
    expect(result.keys[0]).toEqual([uuidFor(0)]);
    expect(result.keys[500]).toEqual([uuidFor(500)]);
    expect(db.calls).toHaveLength(10);
    expect(Object.keys(db.calls[0].params)).toHaveLength(500);
    expect(Object.keys(db.calls[1].params)).toHaveLength(1);
    expect(Object.keys(db.calls[2].params)).toHaveLength(500);
    expect(Object.keys(db.calls[3].params)).toHaveLength(1);
    db.assertComplete();
  });

  it('evicts once on commit of a partial ORM-owned ignore batch', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([CfItem], {
      executor: db.executor,
      cache: { provider: cache },
    });
    db.expect(
      /^SELECT .* FROM `cf_items` WHERE `uuid` = \$w0 LIMIT 1$/,
    ).returnsRows(row(U1, 'old', 'a@x'));
    await CfItem.find({ uuid: U1 }, { cache: { ttlMs: 60_000 } });
    db.expect(PK_SELECT_ITEMS)
      .inTransaction()
      .returnsRows({ uuid: U1, email: 'a@x' });
    db.expect(UNIQUE_SELECT_ITEMS).inTransaction().returns([]);
    db.expect(/^INSERT INTO `cf_items`/)
      .inTransaction()
      .returns([]);

    const result = await CfItem.insertManyWithConflict(
      [item(U1, 'a@x', 'existing'), item(U2, 'b@x', 'new')],
      { onConflict: 'ignore' },
    );

    expect(result).toEqual({
      created: 1,
      updated: 0,
      skipped: 1,
      keys: [[U2]],
    });
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(cache.stats().evicts).toBe(1);
    db.assertComplete();
  });

  it('keeps ordinary insertMany cache eviction timing unchanged', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEntities([CfItem], {
      executor: db.executor,
      cache: { provider: cache },
    });
    db.expect(
      /^SELECT .* FROM `cf_items` WHERE `uuid` = \$w0 LIMIT 1$/,
    ).returnsRows(row(U1, 'old', 'a@x'));
    await CfItem.find({ uuid: U1 }, { cache: { ttlMs: 60_000 } });
    expect(cache.stats().evicts).toBe(0);
    db.expect(/^UPSERT INTO `cf_items`/).returns([]);
    await CfItem.insertMany([item(U1, 'a@x', 'new')]);
    expect(cache.stats().evicts).toBeGreaterThan(0);
    db.assertComplete();
  });
});
