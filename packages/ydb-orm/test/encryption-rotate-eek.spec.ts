import 'reflect-metadata';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, jest } from '@jest/globals';
import {
  YdbJsonlRetiredEekSink,
  buildRetiredEekRecord,
  decodeEnvelope,
  parseRetiredEekRecordLine,
  retiredEekRecordLine,
  type YdbRetiredEekRecord,
  type YdbRetiredEekSink,
} from '../src/index.js';
import {
  createEnvelopeReaderFor,
  describeEnvelopeEntityTables,
} from '../src/encryption/runtime/entity-envelope-access.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  RETIRED_EEK_OWNER_LOCK_FORMAT,
  RETIRED_EEK_OWNER_RECOVERY_SUFFIX,
  RETIRED_EEK_OWNER_SUFFIX,
  openOwnedRetiredEekSink,
} from '../src/encryption/escrow/jsonl-sink.js';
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
const ROW_VERIFY_SELECT =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `orgId` FROM `mgr_documents` WHERE `id` = \$k0 LIMIT 1$/;

function rotateEekJob(input: {
  prepared?: { targetRef?: Record<string, unknown> };
  manifest?: Record<string, unknown>;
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
    ...(input.manifest !== undefined ? { manifest: input.manifest } : {}),
  });
}

async function prepareRotateEek(
  harness: ReturnType<typeof createRotationHarness>,
  db: ReturnType<typeof createScriptedExecutor>,
): Promise<{
  targetRef?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
}> {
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

    // Completion verification is metadata-only (contract I.7).
    db.expect(ROW_VERIFY_SELECT).returnsRows(updated);
    const verified = await plan.handler.verify!({
      job,
      signal,
    });
    db.assertComplete();
    expect(verified).toMatchObject({
      complete: true,
      checkedRows: 1,
      okRows: 1,
    });
    const verifyCall = db.calls.find((call) =>
      ROW_VERIFY_SELECT.test(call.sql),
    )!;
    expect(verifyCall.sql).not.toContain('`secret`');
    expect(verifyCall.sql).not.toContain('`lazySecret`');
  });

  it('flushes and closes a caller sink in the run finalize path', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    let flushes = 0;
    let closed = false;
    const sink: YdbRetiredEekSink = {
      write: () => Promise.resolve(),
      flush: () => {
        flushes += 1;
        return Promise.resolve();
      },
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    };

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareRotateEek(harness, db);
    const job = rotateEekJob({
      prepared,
      manifest: { escrow: { sink: true } },
    });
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
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
    await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      );
    await plan.finalize!();
    db.assertComplete();
    expect(flushes).toBeGreaterThanOrEqual(2);
    expect(closed).toBe(true);
  });

  it('appends to the persisted output path when the job resumes without input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-'));
    const path = join(dir, 'retired.jsonl');
    try {
      const db = createScriptedExecutor();
      const harness = createRotationHarness({ db });
      const { data, master } = providersOf(harness);
      const fixture = await fullRow({ data });
      const manifest = { escrow: { outputPath: path } };

      // First run creates the export file.
      db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const firstPrepared = await prepareRotateEek(harness, db);
      const firstJob = rotateEekJob({ prepared: firstPrepared, manifest });
      const firstPlan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job: firstJob,
        input: {
          entity: ManagerDocument,
          pk: { id: DOC_A },
          escrow: { outputPath: path },
        },
      });
      db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          firstPlan.handler.runBatch({
            trx,
            job: firstJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await firstPlan.finalize!();
      db.assertComplete();

      // Resume by manifest only. Ownership is the durable sidecar, not job
      // state: the job still has zero committed progress here.
      await expect(
        stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`),
      ).resolves.toBeDefined();
      // A fresh fixture: the first run decrypted the row object in place.
      const resumedFixture = await fullRow({ data });
      const secondHarness = harness;
      db.expect(ROW_SELECT).inTransaction().returnsRows(resumedFixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const secondPrepared = await prepareRotateEek(secondHarness, db);
      const resumedJob = rotateEekJob({
        prepared: secondPrepared,
        manifest,
      });
      const resumedPlan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job: resumedJob,
      });
      db.expect(ROW_SELECT).inTransaction().returnsRows(resumedFixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          resumedPlan.handler.runBatch({
            trx,
            job: resumedJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await resumedPlan.finalize!();
      db.assertComplete();

      const lines = (await readFile(path, 'utf8'))
        .split('\n')
        .filter((line) => line.length > 0);
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(parseRetiredEekRecordLine(line).format).toBe(
          'ycforge.ydb-orm.retired-eek/v1',
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('attaches a custom sink from manager options when resuming by id', async () => {
    const db = createScriptedExecutor();
    const records: YdbRetiredEekRecord[] = [];
    let closed = false;
    const sink: YdbRetiredEekSink = {
      write: (record) => {
        records.push(record);
        return Promise.resolve();
      },
      flush: () => Promise.resolve(),
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    };
    const harness = createRotationHarness({
      db,
      managerOptions: { escrow: { sink } },
    });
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
    const job = rotateEekJob({
      prepared,
      manifest: { escrow: { sink: true } },
    });
    // No `input`: the process attaches the custom sink through manager options.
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
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
    await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      );
    await plan.finalize!();
    db.assertComplete();
    expect(records).toHaveLength(1);
    expect(closed).toBe(true);
  });

  it('persists manager default escrow at registration and resumes without it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-defaults-'));
    const path = join(dir, 'defaults.jsonl');
    try {
      const db = createScriptedExecutor();
      const registering = createRotationHarness({
        db,
        managerOptions: { escrow: { outputPath: path } },
      });
      const { data, master } = providersOf(registering);
      const fixture = await fullRow({ data });

      db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const prepared = await prepareRotateEek(registering, db);
      db.assertComplete();
      // The effective (default) escrow intent is persisted at registration.
      expect(prepared.manifest).toMatchObject({
        escrow: { outputPath: path, sink: false },
      });

      // A different process without defaults resumes from the persisted intent.
      const resuming = createRotationHarness({ db });
      const resumedJob = rotateEekJob({
        prepared,
        manifest: prepared.manifest,
      });
      const plan = await resuming.strategies.rotateEek.createHandler({
        context: resuming.context,
        job: resumedJob,
      });
      db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          plan.handler.runBatch({
            trx,
            job: resumedJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await plan.finalize!();
      db.assertComplete();
      const lines = (await readFile(path, 'utf8'))
        .split('\n')
        .filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not export because of resume defaults when the job has no escrow intent', async () => {
    const db = createScriptedExecutor();
    const registering = createRotationHarness({ db });
    const { data, master } = providersOf(registering);
    const fixture = await fullRow({ data });

    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    const prepared = await prepareRotateEek(registering, db);
    db.assertComplete();
    expect(prepared.manifest).toMatchObject({ escrow: null });

    let writes = 0;
    const sink: YdbRetiredEekSink = {
      write: () => {
        writes += 1;
        return Promise.resolve();
      },
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const resuming = createRotationHarness({
      db,
      managerOptions: { escrow: { sink } },
    });
    const job = rotateEekJob({
      prepared,
      manifest: prepared.manifest,
    });
    const plan = await resuming.strategies.rotateEek.createHandler({
      context: resuming.context,
      job,
    });
    db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
    await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      );
    await plan.finalize!();
    db.assertComplete();
    expect(writes).toBe(0);
  });

  it('resume defaults cannot move a persisted export path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-path-'));
    const persisted = join(dir, 'persisted.jsonl');
    const other = join(dir, 'other.jsonl');
    try {
      const db = createScriptedExecutor();
      const { data, master } = providersOf(createRotationHarness({ db }));
      const fixture = await fullRow({ data });
      const registering = createRotationHarness({ db });
      db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const prepared = await prepareRotateEek(registering, db);
      db.assertComplete();

      const resuming = createRotationHarness({
        db,
        managerOptions: { escrow: { outputPath: other } },
      });
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: persisted } },
      });
      const plan = await resuming.strategies.rotateEek.createHandler({
        context: resuming.context,
        job,
      });
      db.expect(ROW_SELECT).inTransaction().returnsRows(fixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          plan.handler.runBatch({
            trx,
            job,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await plan.finalize!();
      db.assertComplete();
      await expect(stat(persisted)).resolves.toBeDefined();
      await expect(stat(other)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses to append to an unrelated existing file on the first run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-foreign-'));
    const path = join(dir, 'foreign.jsonl');
    try {
      await writeFile(path, '{"foreign":true}\n', { mode: 0o600 });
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
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: path } },
      });
      const plan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job,
      });
      // The row is read (never written) before the job-owned file is opened.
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
      // The unrelated file is untouched and no ownership marker is left over.
      expect(await readFile(path, 'utf8')).toBe('{"foreign":true}\n');
      await expect(
        stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`),
      ).rejects.toThrow();

      // A failed-job retry must still fail closed: state is not ownership.
      (job as unknown as { state: string }).state = 'failed';
      const retryFixture = await fullRow({ data });
      db.expect(ROW_SELECT).inTransaction().returnsRows(retryFixture.row);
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
      expect(await readFile(path, 'utf8')).toBe('{"foreign":true}\n');
      await expect(
        stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when a committed job lost its owned export file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-lost-'));
    const path = join(dir, 'lost.jsonl');
    try {
      const db = createScriptedExecutor();
      const harness = createRotationHarness({ db });
      const { data, master } = providersOf(harness);
      const firstFixture = await fullRow({ data });
      db.expect(ROW_SELECT).inTransaction().returnsRows(firstFixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const firstPrepared = await prepareRotateEek(harness, db);
      const firstJob = rotateEekJob({
        prepared: firstPrepared,
        manifest: { escrow: { outputPath: path } },
      });
      const firstPlan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job: firstJob,
      });
      db.expect(ROW_SELECT).inTransaction().returnsRows(firstFixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          firstPlan.handler.runBatch({
            trx,
            job: firstJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await firstPlan.finalize!();
      db.assertComplete();
      await expect(stat(path)).resolves.toBeDefined();
      await rm(path);

      // The job committed a batch: the owned export cannot be recreated.
      const resumedFixture = await fullRow({ data });
      db.expect(ROW_SELECT).inTransaction().returnsRows(resumedFixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const resumedPrepared = await prepareRotateEek(harness, db);
      const resumedJob = rotateEekJob({
        prepared: resumedPrepared,
        manifest: { escrow: { outputPath: path } },
      });
      (resumedJob as { rowsProcessed: number }).rowsProcessed = 1;
      const resumedPlan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job: resumedJob,
      });
      const updatesBeforeResume = db.calls.filter((call) =>
        ROW_UPDATE.test(call.sql),
      ).length;
      db.expect(ROW_SELECT).inTransaction().returnsRows(resumedFixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      await expect(
        db.transaction({ isolation: 'serializableReadWrite' }).execute((trx) =>
          resumedPlan.handler.runBatch({
            trx,
            job: resumedJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      db.assertComplete();
      expect(db.calls.filter((call) => ROW_UPDATE.test(call.sql))).toHaveLength(
        updatesBeforeResume,
      );
      await expect(stat(path)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when a committed job has no ownership marker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-unowned-'));
    const path = join(dir, 'unowned.jsonl');
    try {
      const db = createScriptedExecutor();
      const harness = createRotationHarness({ db });
      const { data, master } = providersOf(harness);
      const firstFixture = await fullRow({ data });
      db.expect(ROW_SELECT).inTransaction().returnsRows(firstFixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const firstPrepared = await prepareRotateEek(harness, db);
      const firstJob = rotateEekJob({
        prepared: firstPrepared,
        manifest: { escrow: { outputPath: path } },
      });
      const firstPlan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job: firstJob,
      });
      db.expect(ROW_SELECT).inTransaction().returnsRows(firstFixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          firstPlan.handler.runBatch({
            trx,
            job: firstJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await firstPlan.finalize!();
      db.assertComplete();
      await rm(path);
      await rm(`${path}${RETIRED_EEK_OWNER_SUFFIX}`);

      const resumedFixture = await fullRow({ data });
      db.expect(ROW_SELECT).inTransaction().returnsRows(resumedFixture.row);
      db.expect(STATE_SELECT)
        .inTransaction()
        .returnsRows(stateRow({ current_version: 1n, latest_version: 1n }));
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      const resumedPrepared = await prepareRotateEek(harness, db);
      const resumedJob = rotateEekJob({
        prepared: resumedPrepared,
        manifest: { escrow: { outputPath: path } },
      });
      (resumedJob as { rowsProcessed: number }).rowsProcessed = 1;
      const resumedPlan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job: resumedJob,
      });
      const updatesBeforeResume = db.calls.filter((call) =>
        ROW_UPDATE.test(call.sql),
      ).length;
      db.expect(ROW_SELECT).inTransaction().returnsRows(resumedFixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      await expect(
        db.transaction({ isolation: 'serializableReadWrite' }).execute((trx) =>
          resumedPlan.handler.runBatch({
            trx,
            job: resumedJob,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      db.assertComplete();
      expect(db.calls.filter((call) => ROW_UPDATE.test(call.sql))).toHaveLength(
        updatesBeforeResume,
      );
      await expect(stat(path)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers a zero-length export left by an interrupted initialization', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-interrupted-'));
    const path = join(dir, 'interrupted.jsonl');
    try {
      // Crash after exclusive creation, before ownership publication.
      await writeFile(path, '', { mode: 0o600 });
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
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: path } },
      });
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
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          plan.handler.runBatch({
            trx,
            job,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await plan.finalize!();
      db.assertComplete();
      expect(
        (await readFile(path, 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(1);
      await expect(
        stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`),
      ).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers an interrupted ownership marker publication for an empty export', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-marker-'));
    const path = join(dir, 'marker.jsonl');
    try {
      await writeFile(path, '', { mode: 0o600 });
      // Zero-length marker: the publication crashed before its content.
      await writeFile(`${path}${RETIRED_EEK_OWNER_SUFFIX}`, '', {
        mode: 0o600,
      });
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
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: path } },
      });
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
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          plan.handler.runBatch({
            trx,
            job,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await plan.finalize!();
      db.assertComplete();
      const owner = JSON.parse(
        await readFile(`${path}${RETIRED_EEK_OWNER_SUFFIX}`, 'utf8'),
      ) as { jobId?: string };
      expect(owner.jobId).toBe('job-1');
      expect(
        (await readFile(path, 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an interrupted marker when the export already holds records', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-marker-data-'));
    const path = join(dir, 'marker-data.jsonl');
    try {
      await writeFile(path, '{"foreign":true}\n', { mode: 0o600 });
      await writeFile(`${path}${RETIRED_EEK_OWNER_SUFFIX}`, '', {
        mode: 0o600,
      });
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
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: path } },
      });
      const plan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job,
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
      expect(await readFile(path, 'utf8')).toBe('{"foreign":true}\n');
      // Fail-first ordering: an incomplete marker is not cleared while the
      // export may already hold records.
      expect((await stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`)).size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('allows a failed-job retry to create its export after a transient error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-retry-'));
    const path = join(dir, 'retry.jsonl');
    try {
      // A directory at the export path makes the first attempt fail.
      await mkdir(path);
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
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: path } },
      });
      const plan = await harness.strategies.rotateEek.createHandler({
        context: harness.context,
        job,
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

      // The runner marks the job failed; after the environment is fixed the
      // retry must still be allowed to create its export (no committed rows).
      (job as unknown as { state: string }).state = 'failed';
      await rm(path, { recursive: true, force: true });
      const retryFixture = await fullRow({ data });
      db.expect(ROW_SELECT).inTransaction().returnsRows(retryFixture.row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          plan.handler.runBatch({
            trx,
            job,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await plan.finalize!();
      db.assertComplete();
      expect(
        (await readFile(path, 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('creates the export when a checkpoint exists without export-bearing rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-checkpoint-'));
    const path = join(dir, 'checkpoint.jsonl');
    try {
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
      const job = rotateEekJob({
        prepared,
        manifest: { escrow: { outputPath: path } },
      });
      // A checkpoint can come from a batch that skipped every row.
      job.checkpoint = documentPk();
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
      db.expect(VERSION_SELECT)
        .inTransaction()
        .returnsRows(tekVersionRow({ master, version: '1' }).row);
      db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });
      await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          plan.handler.runBatch({
            trx,
            job,
            batchSize: 100,
            signal: new AbortController().signal,
          }),
        );
      await plan.finalize!();
      db.assertComplete();
      expect(
        (await readFile(path, 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(1);
      await expect(
        stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`),
      ).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
    const job = rotateEekJob({
      prepared,
      manifest: { escrow: { sink: true } },
    });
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
      // A custom sink may reject with an arbitrary error; the job normalizes
      // it to the escrow code before the batch can commit.
      write: () => Promise.reject(new Error('disk full')),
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
    const job = rotateEekJob({
      prepared,
      manifest: { escrow: { sink: true } },
    });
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

describe('job-owned retired-EEK export sink', () => {
  function sampleRecord(eekId = 'eek-1'): YdbRetiredEekRecord {
    return buildRetiredEekRecord({
      tenant: { name: 'mgr-org', primaryKeyValue: ORG_PK },
      entity: {
        entityName: 'ManagerDocument',
        tableName: 'mgr_documents',
        primaryKeyValue: documentPk(),
      },
      eek: {
        id: eekId,
        version: '1',
        keyFormatId: 'ycforge.stub-raw-256:v1',
      },
      wrappedKey: new Uint8Array([1, 2, 3, 4]),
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
      fields: {
        secret: {
          providerId: 'acme.data-mgr:v1',
          key: { kind: 'eek', eekId, eekVersion: '1' },
        },
      },
    });
  }

  it('appends atomically across concurrent resume handles (O_APPEND)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-append-'));
    const path = join(dir, 'append.jsonl');
    try {
      const record = sampleRecord();
      await writeFile(path, retiredEekRecordLine(record), { mode: 0o600 });
      const first = await YdbJsonlRetiredEekSink.openAppend({ path });
      const second = await YdbJsonlRetiredEekSink.openAppend({ path });
      await first.write(record);
      await second.write(record);
      await first.flush();
      await second.flush();
      await first.close();
      await second.close();

      const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(parseRetiredEekRecordLine(line).exportId).toBe(record.exportId);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the initial writer append-safe when a resume handle writes first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-initial-'));
    const path = join(dir, 'initial.jsonl');
    try {
      const initialRecord = sampleRecord('eek-initial');
      const resumedRecord = sampleRecord('eek-resumed');
      const initial = await YdbJsonlRetiredEekSink.open({ path });
      const resume = await YdbJsonlRetiredEekSink.openAppend({ path });
      await resume.write(resumedRecord);
      await resume.flush();
      // The initial writer must append as well, not write at its stale offset.
      await initial.write(initialRecord);
      await initial.flush();
      await initial.close();
      await resume.close();

      const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
      expect(lines).toHaveLength(2);
      expect(
        lines.map((line) => parseRetiredEekRecordLine(line).eek.id).sort(),
      ).toEqual(['eek-initial', 'eek-resumed']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('serializes empty-marker recovery and never unlinks an unverified marker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-recovery-'));
    const path = join(dir, 'recovery.jsonl');
    const owner = `${path}${RETIRED_EEK_OWNER_SUFFIX}`;
    try {
      await writeFile(path, '', { mode: 0o600 });
      await writeFile(owner, '', { mode: 0o600 });
      // A concurrent recovery attempt holds the lock: no unlink may happen.
      await writeFile(`${owner}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`, '', {
        mode: 0o600,
      });
      await expect(
        openOwnedRetiredEekSink({
          path,
          jobId: 'job-1',
          allowCreate: true,
        }),
      ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      expect(await readFile(owner, 'utf8')).toBe('');

      await rm(`${owner}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`);
      const sink = await openOwnedRetiredEekSink({
        path,
        jobId: 'job-1',
        allowCreate: true,
      });
      await sink.write(sampleRecord('eek-recovered'));
      await sink.flush();
      await sink.close();

      const published = JSON.parse(await readFile(owner, 'utf8')) as {
        jobId?: string;
      };
      expect(published.jobId).toBe('job-1');
      expect(
        (await readFile(path, 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(1);
      // Atomic publication leaves no temporary/lock files behind.
      const entries = await readdir(dir);
      expect(entries.sort()).toEqual([
        'recovery.jsonl',
        'recovery.jsonl.owner',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps an export claimed by another job when creation paused before ownership', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-claim-race-'));
    const path = join(dir, 'claimed.jsonl');
    try {
      let claimedLines: string[] = [];
      // Job A creates the zero-length export, then pauses before publishing
      // ownership. Job B claims the file in that window and writes a record.
      await expect(
        openOwnedRetiredEekSink({
          path,
          jobId: 'job-A',
          allowCreate: true,
          hooks: {
            afterCreate: async () => {
              const b = await openOwnedRetiredEekSink({
                path,
                jobId: 'job-B',
                allowCreate: true,
              });
              await b.write(sampleRecord('eek-B'));
              await b.flush();
              await b.close();
              claimedLines = (await readFile(path, 'utf8'))
                .split('\n')
                .filter(Boolean);
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });

      // A must fail closed without unlinking B's export or marker.
      expect(claimedLines).toHaveLength(1);
      const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(parseRetiredEekRecordLine(lines[0]).eek.id).toBe('eek-B');
      const owner = JSON.parse(
        await readFile(`${path}${RETIRED_EEK_OWNER_SUFFIX}`, 'utf8'),
      ) as { jobId?: string };
      expect(owner.jobId).toBe('job-B');
      expect((await readdir(dir)).sort()).toEqual([
        'claimed.jsonl',
        'claimed.jsonl.owner',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reclaims a stale acquisition lock left by the same job', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-stale-lock-'));
    const path = join(dir, 'stale.jsonl');
    const lockPath = `${path}${RETIRED_EEK_OWNER_SUFFIX}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`;
    try {
      // SIGKILL left the lock behind; the lease proves no live worker.
      await writeFile(
        lockPath,
        `${JSON.stringify({
          format: RETIRED_EEK_OWNER_LOCK_FORMAT,
          jobId: 'job-A',
          pid: 999_999,
        })}\n`,
        { mode: 0o600 },
      );
      const sink = await openOwnedRetiredEekSink({
        path,
        jobId: 'job-A',
        allowCreate: true,
      });
      await sink.write(sampleRecord('eek-reclaimed'));
      await sink.flush();
      await sink.close();

      expect(
        (await readFile(path, 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(1);
      const owner = JSON.parse(
        await readFile(`${path}${RETIRED_EEK_OWNER_SUFFIX}`, 'utf8'),
      ) as { jobId?: string };
      expect(owner.jobId).toBe('job-A');
      await expect(stat(lockPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when this process still holds its own acquisition lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-live-lock-'));
    const path = join(dir, 'live.jsonl');
    const lockPath = `${path}${RETIRED_EEK_OWNER_SUFFIX}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`;
    try {
      await writeFile(
        lockPath,
        `${JSON.stringify({
          format: RETIRED_EEK_OWNER_LOCK_FORMAT,
          jobId: 'job-A',
          pid: process.pid,
        })}\n`,
        { mode: 0o600 },
      );
      let error: unknown;
      try {
        await openOwnedRetiredEekSink({
          path,
          jobId: 'job-A',
          allowCreate: true,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      const message = (error as Error).message;
      expect(message).toContain(lockPath);
      expect(message).toContain('current process');
      expect(message).toContain('delete the lock file manually');
      // The live lock is not reclaimed.
      await expect(stat(lockPath)).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports an unreadable lock distinctly from a malformed one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-unreadable-lock-'));
    const path = join(dir, 'unreadable.jsonl');
    const lockPath = `${path}${RETIRED_EEK_OWNER_SUFFIX}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`;
    try {
      // A directory at the lock path: creation sees EEXIST, reading fails.
      await mkdir(lockPath);
      let error: unknown;
      try {
        await openOwnedRetiredEekSink({
          path,
          jobId: 'job-A',
          allowCreate: true,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      const message = (error as Error).message;
      expect(message).toContain(lockPath);
      expect(message).toContain('could not be read');
      expect(message).toContain('delete the lock file manually');
      expect(message).not.toContain('malformed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed with an actionable message when another job holds the lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-held-lock-'));
    const path = join(dir, 'held.jsonl');
    const lockPath = `${path}${RETIRED_EEK_OWNER_SUFFIX}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`;
    try {
      await writeFile(
        lockPath,
        `${JSON.stringify({
          format: RETIRED_EEK_OWNER_LOCK_FORMAT,
          jobId: 'job-other',
        })}\n`,
        { mode: 0o600 },
      );
      let error: unknown;
      try {
        await openOwnedRetiredEekSink({
          path,
          jobId: 'job-A',
          allowCreate: true,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      const message = (error as Error).message;
      expect(message).toContain(lockPath);
      expect(message).toContain('delete the lock file manually');
      expect(message).toContain('job "job-other"');
      await expect(stat(lockPath)).resolves.toBeDefined();
      await expect(stat(path)).rejects.toThrow();
      await expect(
        stat(`${path}${RETIRED_EEK_OWNER_SUFFIX}`),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed and names the lock file when the lock is malformed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-bad-lock-'));
    const path = join(dir, 'bad-lock.jsonl');
    const lockPath = `${path}${RETIRED_EEK_OWNER_SUFFIX}${RETIRED_EEK_OWNER_RECOVERY_SUFFIX}`;
    try {
      await writeFile(lockPath, 'not-a-lock\n', { mode: 0o600 });
      let error: unknown;
      try {
        await openOwnedRetiredEekSink({
          path,
          jobId: 'job-A',
          allowCreate: true,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      expect((error as Error).message).toContain(lockPath);
      expect((error as Error).message).toContain(
        'delete the lock file manually',
      );
      await expect(stat(lockPath)).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never adopts an export owned by another job', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-other-'));
    const path = join(dir, 'other.jsonl');
    try {
      const ownerSink = await openOwnedRetiredEekSink({
        path,
        jobId: 'job-owner',
        allowCreate: true,
      });
      await ownerSink.write(sampleRecord('eek-owner'));
      await ownerSink.flush();
      await ownerSink.close();
      const before = await readFile(path, 'utf8');

      await expect(
        openOwnedRetiredEekSink({
          path,
          jobId: 'job-other',
          allowCreate: true,
        }),
      ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      expect(await readFile(path, 'utf8')).toBe(before);
      const published = JSON.parse(
        await readFile(`${path}${RETIRED_EEK_OWNER_SUFFIX}`, 'utf8'),
      ) as { jobId?: string };
      expect(published.jobId).toBe('job-owner');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('never creates a missing export on resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rot-escrow-missing-'));
    try {
      const path = join(dir, 'missing.jsonl');
      await expect(
        YdbJsonlRetiredEekSink.openAppend({ path }),
      ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
      await expect(stat(path)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
