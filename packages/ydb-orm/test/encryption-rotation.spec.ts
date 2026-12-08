import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  createEncryptionManager,
  createOrmScope,
  decodeEnvelope,
  getEncryptionManager,
  getEntityOrmScope,
  releaseEntitiesFromScope,
} from '../src/index.js';
import {
  createEnvelopeReaderFor,
  describeEnvelopeEntityTables,
} from '../src/encryption/runtime/entity-envelope-access.js';
import type { YdbEncryptionJobRow } from '../src/encryption/jobs/job-store.js';
import { createEncryptionRotationStrategies } from '../src/encryption/rotate/rotation-strategies.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { stubEncryptionStack } from './helpers/envelope-providers.js';
import {
  ManagerDocument,
  ManagerLocalOrg,
  ORG_ID,
} from './helpers/encryption-manager-harness.js';
import {
  DOC_A,
  KEYS_INSERT,
  ManagerTenantDocument,
  STATE_SELECT,
  STATE_UPDATE,
  VERSION_SELECT,
  createRotationHarness,
  decodedJob,
  documentPk as rotationDocumentPk,
  fullRow,
  insertRow,
  perTenantRow,
  prepareInTransaction,
  providersOf,
  rawParam,
  stateRow,
  tekVersionRow,
  type RotationHarness,
} from './helpers/rotation-fixtures.js';

/**
 * WS4b2 TEK rotation strategies (spec §16.4, contract I.6):
 * both full strategies, per-tenant re-encryption, rewrap-eek rejection,
 * field-ciphertext invariants, new EEK generations, old-key retention and the
 * completion-verification scan.
 */

const PAGE_SELECT =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_documents` WHERE \(`orgId` = \$t0\) ORDER BY `id` LIMIT \d+$/;
const TENANT_PAGE_SELECT =
  /^SELECT `id`, `_ydb_enc_scheme`, `_ydb_envelope`, `secret`, `lazySecret`, `orgId` FROM `mgr_tenant_documents` WHERE \(`orgId` = \$t0\) ORDER BY `id` LIMIT \d+$/;
const ROW_UPDATE =
  /^UPDATE `mgr_documents` SET `_ydb_enc_scheme` = \$scheme, `_ydb_envelope` = \$envelope/;
const TENANT_ROW_UPDATE =
  /^UPDATE `mgr_tenant_documents` SET `_ydb_enc_scheme` = \$scheme, `_ydb_envelope` = \$envelope/;

function runningJob(input: {
  strategy: 'rewrap-eek' | 'reencrypt-data';
  mode: 'full' | 'per-tenant';
  tekVersion: string;
}): YdbEncryptionJobRow {
  return decodedJob({
    kind: 'rotateTek',
    strategy: input.strategy,
    mode: input.mode,
    tekVersion: input.tekVersion,
  });
}

/** Runs the rotateTek preparation hook inside its registration transaction. */
async function prepareRotateTek(
  harness: RotationHarness,
  db: ReturnType<typeof createScriptedExecutor>,
  input: {
    keyspace: string;
    tenant: { id: string };
    strategy: 'rewrap-eek' | 'reencrypt-data';
  },
) {
  const prepared = await prepareInTransaction(db, (trx) =>
    Promise.resolve(
      harness.strategies.rotateTek.prepareJob!({
        context: harness.context,
        input,
        jobId: 'job-1',
        trx,
      }),
    ),
  );
  expect(prepared).toBeDefined();
  return prepared!;
}

describe('rotateTek full rewrap-eek', () => {
  it('creates the new TEK version, switches current and rewraps only the EEK', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    const oldEnvelope = fixture.envelope;

    db.expect(STATE_SELECT).returnsRows(stateRow());
    db.expect(KEYS_INSERT).returnsRows();
    db.expect(STATE_UPDATE).returnsRows({ current_version: 2n });

    const prepared = await prepareRotateTek(harness, db, {
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'rewrap-eek',
    });
    db.assertComplete();
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'commit',
    ]);
    expect(prepared.targetRef).toMatchObject({
      tekId: 'tek-1',
      tekVersion: '2',
      minTekVersion: '2',
    });
    expect(prepared.manifest).toMatchObject({ tekId: 'tek-1' });

    const insert = db.calls.find((call) => KEYS_INSERT.test(call.sql))!;
    const versionRow = insertRow(insert);
    expect(versionRow.status).toBe('enabled');
    expect(String(versionRow.key_version)).toBe('2');

    const job = runningJob({
      strategy: 'rewrap-eek',
      mode: 'full',
      tekVersion: '2',
    });
    const plan = await harness.strategies.rotateTek.createHandler({
      context: harness.context,
      job,
    });

    db.expect(PAGE_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 2n, latest_version: 2n }));
    db.expect(VERSION_SELECT).inTransaction().returnsRows(versionRow);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });

    const outcome = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({
          trx,
          job,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      );
    db.assertComplete();
    expect(outcome).toEqual({
      done: true,
      checkpoint: rotationDocumentPk(),
      rowsProcessed: 1,
    });

    const updateCall = db.calls.find((call) => ROW_UPDATE.test(call.sql))!;
    const newEnvelope = decodeEnvelope(
      rawParam<Uint8Array>(updateCall, 'envelope'),
    );
    // Same EEK identity/material, new parent TEK generation.
    expect(newEnvelope.eek?.id).toBe(oldEnvelope.eek?.id);
    expect(newEnvelope.eek?.version).toBe(oldEnvelope.eek?.version);
    // The stub wrap is material-deterministic; the real invariant is the new
    // parent generation, asserted below.
    expect(
      newEnvelope.eek?.wrapping.kind === 'tek'
        ? newEnvelope.eek.wrapping.reference.tekVersion
        : undefined,
    ).toBe('2');
    // Field entries and field ciphertext are untouched.
    expect(newEnvelope.fields).toEqual(oldEnvelope.fields);
    expect(
      Object.keys(updateCall.params).some((name) => name.startsWith('cipher_')),
    ).toBe(false);
    // Old key versions are never disabled/destroyed by rotation.
    expect(
      db.calls.filter((call) => /disabled_at = \$disabled_at/.test(call.sql)),
    ).toHaveLength(0);

    const updatedRow = {
      ...fixture.row,
      _ydb_envelope: rawParam<Uint8Array>(updateCall, 'envelope'),
    };
    db.expect(PAGE_SELECT).returnsRows(updatedRow);
    const verified = await plan.handler.verify!({
      job,
      signal: new AbortController().signal,
    });
    db.assertComplete();
    expect(verified).toMatchObject({
      complete: true,
      checkedRows: 1,
      okRows: 1,
      issues: [],
    });
  });

  it('fails verification when a row still references the old TEK generation', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data } = providersOf(harness);
    const fixture = await fullRow({ data });
    const job = runningJob({
      strategy: 'rewrap-eek',
      mode: 'full',
      tekVersion: '2',
    });
    const plan = await harness.strategies.rotateTek.createHandler({
      context: harness.context,
      job,
    });

    db.expect(PAGE_SELECT).returnsRows(fixture.row);
    const verified = await plan.handler.verify!({
      job,
      signal: new AbortController().signal,
    });
    db.assertComplete();
    expect(verified.complete).toBe(true);
    expect(verified.okRows).toBe(0);
    expect(verified.issues.map((issue) => issue.code)).toContain(
      'TEK_REFERENCE_MISMATCH',
    );
  });
});

describe('rotateTek full reencrypt-data', () => {
  it('creates a new EEK generation and re-encrypts every field', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db });
    const { data, master } = providersOf(harness);
    const fixture = await fullRow({ data });
    const oldEnvelope = fixture.envelope;

    db.expect(STATE_SELECT).returnsRows(stateRow());
    db.expect(KEYS_INSERT).returnsRows();
    db.expect(STATE_UPDATE).returnsRows({ current_version: 2n });
    const prepared = await prepareRotateTek(harness, db, {
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });
    db.assertComplete();
    expect(prepared.targetRef).toMatchObject({ tekVersion: '2' });
    const versionRow = insertRow(
      db.calls.find((call) => KEYS_INSERT.test(call.sql))!,
    );

    const job = runningJob({
      strategy: 'reencrypt-data',
      mode: 'full',
      tekVersion: '2',
    });
    const plan = await harness.strategies.rotateTek.createHandler({
      context: harness.context,
      job,
    });

    const signal = new AbortController().signal;
    db.expect(PAGE_SELECT).inTransaction().returnsRows(fixture.row);
    // Reader unwraps the old EEK under TEK v1.
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    // Writer resolves the current TEK v2.
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 2n, latest_version: 2n }));
    db.expect(VERSION_SELECT).inTransaction().returnsRows(versionRow);
    db.expect(ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });

    const outcome = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({ trx, job, batchSize: 100, signal }),
      );
    db.assertComplete();
    expect(outcome).toMatchObject({ done: true, rowsProcessed: 1 });

    const updateCall = db.calls.find((call) => ROW_UPDATE.test(call.sql))!;
    const newEnvelope = decodeEnvelope(
      rawParam<Uint8Array>(updateCall, 'envelope'),
    );
    expect(newEnvelope.eek?.id).not.toBe(oldEnvelope.eek?.id);
    expect(newEnvelope.eek?.version).toBe('1');
    expect(newEnvelope.eek?.wrappedKey).not.toBe(oldEnvelope.eek?.wrappedKey);
    expect(
      newEnvelope.eek?.wrapping.kind === 'tek'
        ? newEnvelope.eek.wrapping.reference.tekVersion
        : undefined,
    ).toBe('2');
    expect(
      newEnvelope.fields.secret.key.kind === 'eek'
        ? newEnvelope.fields.secret.key.eekId
        : undefined,
    ).toBe(newEnvelope.eek?.id);
    // Every field ciphertext column is rewritten.
    const cipherParams = Object.keys(updateCall.params).filter((name) =>
      name.startsWith('cipher_'),
    );
    expect(cipherParams).toHaveLength(2);

    // The row remains readable: the same plaintext decrypts under the new EEK.
    const updatedRow = {
      ...fixture.row,
      _ydb_enc_scheme: 'full',
      _ydb_envelope: rawParam<Uint8Array>(updateCall, 'envelope'),
      secret: rawParam<Uint8Array>(updateCall, 'cipher_0'),
      lazySecret: rawParam<Uint8Array>(updateCall, 'cipher_1'),
    };
    db.expect(VERSION_SELECT).returnsRows(
      tekVersionRow({ master, version: '2' }).row,
    );
    const table = describeEnvelopeEntityTables(harness.runtime, [
      ManagerDocument,
    ])[0];
    const reader = createEnvelopeReaderFor(table, harness.keyService);
    await reader.decryptRow(updatedRow, { includeLazy: true, signal });
    db.assertComplete();
    expect(updatedRow.secret).toBe(fixture.plaintext.secret);
    expect(updatedRow.lazySecret).toBe(fixture.plaintext.lazySecret);
  });
});

describe('rotateTek per-tenant reencrypt-data', () => {
  it('re-encrypts every field with the new TEK and keeps no EEK', async () => {
    const db = createScriptedExecutor();
    const entities = [ManagerTenantDocument, ManagerLocalOrg] as const;
    const harness = createRotationHarness({ db, entities });
    const { data, master } = providersOf(harness);
    const fixture = await perTenantRow({ data });

    db.expect(STATE_SELECT).returnsRows(stateRow());
    db.expect(KEYS_INSERT).returnsRows();
    db.expect(STATE_UPDATE).returnsRows({ current_version: 2n });
    const prepared = await prepareRotateTek(harness, db, {
      keyspace: 'mgr-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });
    db.assertComplete();
    expect(prepared.targetRef).toMatchObject({ tekVersion: '2' });
    const versionRow = insertRow(
      db.calls.find((call) => KEYS_INSERT.test(call.sql))!,
    );

    const job = runningJob({
      strategy: 'reencrypt-data',
      mode: 'per-tenant',
      tekVersion: '2',
    });
    const plan = await harness.strategies.rotateTek.createHandler({
      context: harness.context,
      job,
    });
    const signal = new AbortController().signal;

    db.expect(TENANT_PAGE_SELECT).inTransaction().returnsRows(fixture.row);
    db.expect(VERSION_SELECT)
      .inTransaction()
      .returnsRows(tekVersionRow({ master, version: '1' }).row);
    db.expect(STATE_SELECT)
      .inTransaction()
      .returnsRows(stateRow({ current_version: 2n, latest_version: 2n }));
    db.expect(VERSION_SELECT).inTransaction().returnsRows(versionRow);
    db.expect(TENANT_ROW_UPDATE).inTransaction().returnsRows({ id: DOC_A });

    const outcome = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        plan.handler.runBatch({ trx, job, batchSize: 100, signal }),
      );
    db.assertComplete();
    expect(outcome).toMatchObject({ done: true, rowsProcessed: 1 });

    const updateCall = db.calls.find((call) =>
      TENANT_ROW_UPDATE.test(call.sql),
    )!;
    const newEnvelope = decodeEnvelope(
      rawParam<Uint8Array>(updateCall, 'envelope'),
    );
    expect(newEnvelope.mode).toBe('per-tenant');
    expect(newEnvelope.eek).toBeUndefined();
    const fieldEntry = newEnvelope.fields.secret;
    expect(fieldEntry.key.kind).toBe('tek');
    if (fieldEntry.key.kind === 'tek') {
      expect(fieldEntry.key.reference.tekVersion).toBe('2');
    }
    const cipherParams = Object.keys(updateCall.params)
      .filter((name) => name.startsWith('cipher_'))
      .map((name) => rawParam<Uint8Array>(updateCall, name));
    expect(cipherParams).toHaveLength(2);
  });

  it('rejects rewrap-eek before any key state is written', async () => {
    const db = createScriptedExecutor();
    const entities = [ManagerTenantDocument, ManagerLocalOrg] as const;
    const harness = createRotationHarness({ db, entities });

    await expect(
      prepareInTransaction(db, (trx) =>
        Promise.resolve(
          harness.strategies.rotateTek.prepareJob!({
            context: harness.context,
            input: {
              keyspace: 'mgr-org',
              tenant: { id: ORG_ID },
              strategy: 'rewrap-eek',
            },
            jobId: 'job-1',
            trx,
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_MODE_INVALID' });
    expect(db.calls).toHaveLength(0);
  });
});

describe('rotation strategy wiring', () => {
  it('exposes every job kind and defaults into a created manager', async () => {
    const strategies = createEncryptionRotationStrategies();
    expect(typeof strategies.rotateTek.createHandler).toBe('function');
    expect(typeof strategies.rewrapMek.createHandler).toBe('function');
    expect(typeof strategies.rotateEek.createHandler).toBe('function');
    expect(typeof strategies.moveTenant.createHandler).toBe('function');

    const db = createScriptedExecutor();
    const stack = stubEncryptionStack('wiring');
    const scope = createOrmScope('rotation-wiring');
    const { manager } = createEncryptionManager({
      executor: db.executor,
      scope,
      entities: [ManagerLocalOrg],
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
    expect(getEncryptionManager(scope)).toBe(manager);
    // The keyspace has no enrolled entity: the mode resolution fails AFTER the
    // built-in strategy was resolved, so this is not the "no strategies" error.
    await expect(
      manager.rotateTek({
        keyspace: 'unknown-keyspace',
        tenant: { id: ORG_ID },
        strategy: 'reencrypt-data',
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_MODE_INVALID' });
    expect(db.calls).toHaveLength(0);
    const entityScope = getEntityOrmScope(ManagerLocalOrg);
    if (entityScope) releaseEntitiesFromScope(entityScope, [ManagerLocalOrg]);
  });
});
