import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import {
  YdbEncryptionError,
  decodeEnvelope,
  type YdbRetiredEekRecord,
  type YdbRetiredEekSink,
} from '../src/index.js';
import {
  createEnvelopeReaderFor,
  describeEnvelopeEntityTables,
} from '../src/encryption/runtime/entity-envelope-access.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  ManagerDocument,
  ORG_PK,
} from './helpers/encryption-manager-harness.js';
import {
  DOC_A,
  STATE_SELECT,
  VERSION_SELECT,
  createRotationHarness,
  decodedJob,
  documentPk,
  fullRow,
  prepareInTransaction,
  providersOf,
  rawParam,
  stateRow,
  tekVersionRow,
} from './helpers/rotation-fixtures.js';

/**
 * WS4b2 explicit EEK rotation (spec §16.6, contract I.6): one row, new EEK
 * generation, every field re-encrypted, blind indexes untouched, CAS
 * replacement and the optional retired-EEK escrow (flush before commit).
 */

const ROW_SELECT =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` WHERE `id` = \$k0 LIMIT 1$/;
const ROW_UPDATE =
  /^UPDATE `mgr_documents` SET `_ydb_enc_scheme` = \$scheme, `_ydb_envelope` = \$envelope/;

function rotateEekJob(input: {
  prepared?: { targetRef?: Record<string, unknown> };
}) {
  const targetRef: Record<string, unknown> = {
    entity: 'ManagerDocument',
    tableName: 'mgr_documents',
    pk: documentPk(),
    ...(input.prepared?.targetRef ?? {}),
  };
  return decodedJob({
    kind: 'rotateEek',
    tableName: 'mgr_documents',
    entityName: 'ManagerDocument',
    targetRef,
  });
}

async function prepareRotateEek(
  harness: ReturnType<typeof createRotationHarness>,
  db: ReturnType<typeof createScriptedExecutor>,
): Promise<{ targetRef?: Record<string, unknown> }> {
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
  expect(prepared).toBeDefined();
  return prepared!;
}

describe('rotateEek', () => {
  it('creates one new EEK generation and re-encrypts every field', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    const blindIndex = jest.spyOn(harness.stack.blindIndex, 'hash');

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareRotateEek(harness, db);
    db.assertComplete();
    expect(prepared.targetRef).toMatchObject({
      eekId: expect.any(String),
      eekVersion: '1',
      dataProviderId: 'acme.data-mgr:v1',
    });
    const newEekId = prepared.targetRef!.eekId as string;
    expect(newEekId).not.toBe(fixture.eekId);

    const job = rotateEekJob({ prepared });
    const plan = await harness.strategies.rotateEek.createHandler({
      context: harness.context,
      job,
    });
    const signal = new AbortController().signal;

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    // Reader unwraps the stored (old) EEK under TEK v1.
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    // The prepared EEK is unwrapped from its persisted wrapped bytes.
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    // The writer resolves the current TEK for the field binding.
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });

    const outcome = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({ trx, job, batchSize: 100, signal }),
      );
    db.assertComplete();
    expect(outcome).toEqual({
      done: true,
      checkpoint: documentPk(),
      rowsProcessed: 1,
    });
    // Rotation never recomputes a blind index.
    expect(blindIndex).not.toHaveBeenCalled();

    const updateCall = db.calls.find((call) => ROW_UPDATE.test(call.sql))!;
    const envelope = decodeEnvelope(
      rawParam<Uint8Array>(updateCall, 'envelope'),
    );
    expect(envelope.eek?.id).toBe(newEekId);
    expect(envelope.eek?.version).toBe('1');
    expect(envelope.eek?.wrappedKey).not.toBe(fixture.envelope.eek?.wrappedKey);
    const cipherParams = Object.keys(updateCall.params).filter((name) =>
      name.startsWith('cipher_'),
    );
    expect(cipherParams).toHaveLength(2);
    expect(
      Object.keys(updateCall.params).some((name) => name.includes('_bi')),
    ).toBe(false);

    // Every field decrypts to the original plaintext under the new EEK.
    const updated = {
      ...fixture.row,
      _ydb_envelope: rawParam<Uint8Array>(updateCall, 'envelope'),
      secret: rawParam<Uint8Array>(updateCall, 'cipher_0'),
      lazySecret: rawParam<Uint8Array>(updateCall, 'cipher_1'),
    };
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ master, version: '1' }).row,
    );
    const table = describeEnvelopeEntityTables(harness.runtime, [
      ManagerDocument,
    ])[0];
    await createEnvelopeReaderFor(table, harness.keyService).decryptRow(
      updated,
      {
        includeLazy: true,
        signal,
      },
    );
    db.assertComplete();
    expect(updated.secret).toBe(fixture.plaintext.secret);
    expect(updated.lazySecret).toBe(fixture.plaintext.lazySecret);
  });

  it('is idempotent when the row already carries the prepared EEK', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data } = providersOf(harness);
    const newEekId = 'eek-rotated';
    const fixture = await fullRow({ data, eekId: newEekId });
    const job = rotateEekJob({
      prepared: {
        targetRef: {
          eekId: newEekId,
          eekVersion: '1',
          eekEntry: {
            id: newEekId,
            version: '1',
            keyFormatId: 'ycforge.stub-raw-256:v1',
            wrappedKey: 'AAAA',
            wrapping: {
              kind: 'tek',
              reference: {
                providerId: 'acme.data-mgr:v1',
                tenantName: 'mgr-org',
                tenantPrimaryKeyValue: ORG_PK,
                tekId: 'tek-1',
                tekVersion: '1',
              },
            },
          },
          dataProviderId: 'acme.data-mgr:v1',
        },
      },
    });
    const plan = await harness.strategies.rotateEek.createHandler({
      context: harness.context,
      job,
    });

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    const outcome = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 1,
          signal: new AbortController().signal,
        }),
      );
    db.assertComplete();
    expect(outcome).toEqual({ done: true, checkpoint: documentPk() });
    expect(db.calls.some((call) => ROW_UPDATE.test(call.sql))).toBe(false);
  });

  it('exports the retired EEK and flushes it before the replacement commits', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    const records: YdbRetiredEekRecord[] = [];
    let flushed = false;
    const sink: YdbRetiredEekSink = {
      write: (record) => {
        records.push(record);
        return Promise.resolve();
      },
      flush: () => {
        flushed = true;
        // Fail the test if the row replacement already happened.
        expect(db.calls.some((call) => ROW_UPDATE.test(call.sql))).toBe(false);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareRotateEek(harness, db);
    const job = rotateEekJob({ prepared });
    const plan = await harness.strategies.rotateEek.createHandler({
      context: harness.context,
      job,
      input: {
        entity: ManagerDocument,
        pk: { id: DOC_A },
        escrow: { sink },
      },
    });
    const signal = new AbortController().signal;

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });

    await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({ trx, job, batchSize: 100, signal }),
      );
    db.assertComplete();
    expect(flushed).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      eek: { id: fixture.eekId, version: fixture.eekVersion },
      entity: {
        tableName: 'mgr_documents',
        primaryKeyValue: documentPk(),
      },
    });
    expect(JSON.stringify(records[0])).not.toContain(
      Buffer.from(fixture.plaintext.secret).toString('base64'),
    );
  });

  it('aborts the batch when the escrow sink fails before commit', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    const sink: YdbRetiredEekSink = {
      write: () =>
        Promise.reject(
          new YdbEncryptionError('ENCRYPTION_ESCROW_WRITE_FAILED', 'disk full'),
        ),
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareRotateEek(harness, db);
    const job = rotateEekJob({ prepared });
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
    await expect(
      db.transaction({ isolation: 'serializableReadWrite' }).execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
    db.assertComplete();
    expect(db.calls.some((call) => ROW_UPDATE.test(call.sql))).toBe(false);
  });

  it('rejects a concurrent row change with a rotation conflict', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareRotateEek(harness, db);
    const job = rotateEekJob({ prepared });
    const plan = await harness.strategies.rotateEek.createHandler({
      context: harness.context,
      job,
    });

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    // CAS returns no row: a concurrent writer replaced the envelope.
    db.expect(ROW_UPDATE).inTransaction().returnsRows();

    await expect(
      db.transaction({ isolation: 'serializableReadWrite' }).execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ROTATION_CONFLICT' });
    db.assertComplete();
  });
});
