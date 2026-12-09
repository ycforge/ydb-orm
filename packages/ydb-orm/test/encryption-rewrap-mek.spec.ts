import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { decodeEnvelope } from '../src/index.js';
import type {
  YdbMasterKeyProvider,
  YdbMasterUnwrapKeyRequest,
  YdbMasterWrapKeyRequest,
  YdbMasterWrapKeyResult,
} from '../src/index.js';
import { StubMasterKeyProvider } from './helpers/envelope-providers.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  ManagerDevice,
  ManagerDocument,
  ManagerLocalOrg,
} from './helpers/encryption-manager-harness.js';
import {
  ROTATION_MEK_PROVIDER_ID,
  createRotationHarness,
  perEntityRow,
  providersOf,
  rawParam,
  rewrapMekJob,
  tekVersionRow,
} from './helpers/rotation-fixtures.js';

/**
 * WS4b2 MEK rewrap strategy (spec §16.5, contract I.6): wrapped TEK rows,
 * directly MEK-wrapped EEKs, old/new provider registration, actual version
 * recording, batch abort on old-MEK failure and resumability.
 */

const TEK_PAGE =
  /^SELECT `id`, `key_version`, tek_id, status, wrapped_key, mek_provider_id, mek_id, mek_version, data_provider_id, key_format_id, wrap_algorithm_id FROM `mgr_org_tenant_keys` WHERE `key_version` > 0/;
const ENTITY_PAGE =
  /^SELECT `id`, `_ydb_envelope`, `_ydb_enc_scheme` FROM `mgr_devices`/;
const TEK_VERIFY_PAGE =
  /^SELECT `id`, `key_version`, tek_id, status, mek_provider_id, mek_id, mek_version FROM `mgr_org_tenant_keys` WHERE `key_version` > 0/;
const TEK_UPDATE =
  /^UPDATE `mgr_org_tenant_keys` SET wrapped_key = \$wrapped_key, mek_provider_id = \$mek_provider_id, mek_id = \$mek_id, mek_version = \$mek_version/;
const ENTITY_UPDATE =
  /^UPDATE `mgr_devices` SET `_ydb_enc_scheme` = \$scheme, `_ydb_envelope` = \$envelope/;

const NEW_MASTER = new StubMasterKeyProvider('acme.mek-new:v1', 'mek-new', '2');

const ENTITIES = [ManagerDocument, ManagerDevice, ManagerLocalOrg] as const;

function job(keyspaces: string[] = ['mgr-org']) {
  return rewrapMekJob({
    keyspaces,
    entities: [{ name: 'ManagerDevice', tableName: 'mgr_devices' }],
    mekProviderId: NEW_MASTER.providerId,
    mekId: NEW_MASTER.mekId,
    mekVersion: NEW_MASTER.mekVersion,
  });
}

async function handlerFor(
  harness: ReturnType<typeof createRotationHarness>,
  target = job(),
) {
  const plan = await harness.strategies.rewrapMek.createHandler({
    context: harness.context,
    job: target,
  });
  return plan.handler;
}

describe('rewrapMek', () => {
  it('rewraps TEK rows and per-entity EEKs, recording the actual new MEK version', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({
      db,
      entities: ENTITIES,
      additionalMasters: [NEW_MASTER],
    });
    const { data, master: oldMaster } = providersOf(harness);
    const tek = tekVersionRow({
      master: oldMaster,
      version: '1',
      mekProviderId: ROTATION_MEK_PROVIDER_ID,
      mekId: oldMaster.mekId,
      mekVersion: oldMaster.mekVersion,
    }).row;
    const device = await perEntityRow({
      master: oldMaster,
      data,
      providerId: ROTATION_MEK_PROVIDER_ID,
      mekId: oldMaster.mekId,
      mekVersion: oldMaster.mekVersion,
    });
    const target = job();
    const preparation = await harness.strategies.rewrapMek.prepareJob!({
      context: harness.context,
      input: { targetMasterProviderId: NEW_MASTER.providerId },
      jobId: 'job-1',
      trx: db.executor,
    });
    expect(preparation).toMatchObject({
      targetRef: {
        mekProviderId: NEW_MASTER.providerId,
        mekId: NEW_MASTER.mekId,
        mekVersion: NEW_MASTER.mekVersion,
      },
      manifest: {
        mekProviderId: NEW_MASTER.providerId,
        mekId: NEW_MASTER.mekId,
        mekVersion: NEW_MASTER.mekVersion,
      },
    });
    const handler = await handlerFor(harness, target);
    const signal = new AbortController().signal;

    // Batch 1: the TEK row.
    db.expect(TEK_PAGE).inTransaction().returnsRows(tek);
    db.expect(TEK_UPDATE).inTransaction().returnsRows({ key_version: 1n });
    const first = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        handler.runBatch({ trx, job: target, batchSize: 100, signal }),
      );
    db.assertComplete();
    expect(first.done).toBe(false);
    expect(first.rowsProcessed).toBe(1);

    const tekUpdate = db.calls.find((call) => TEK_UPDATE.test(call.sql))!;
    expect(rawParam(tekUpdate, 'mek_provider_id')).toBe(NEW_MASTER.providerId);
    expect(rawParam(tekUpdate, 'mek_id')).toBe(NEW_MASTER.mekId);
    // The actual version returned by the new provider is recorded.
    expect(rawParam(tekUpdate, 'mek_version')).toBe('2');

    // Batch 2: finish the TEK resource, then rewrap the per-entity EEK.
    db.expect(TEK_PAGE).inTransaction().returnsRows();
    db.expect(ENTITY_PAGE).inTransaction().returnsRows(device.row);
    db.expect(ENTITY_UPDATE).inTransaction().returnsRows({ id: device.row.id });
    const second = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        handler.runBatch({
          trx,
          job: target,
          batchSize: 100,
          signal,
          ...(first.checkpoint !== undefined
            ? { checkpoint: first.checkpoint }
            : {}),
        }),
      );
    db.assertComplete();
    expect(second).toMatchObject({ done: true, rowsProcessed: 1 });

    const entityUpdate = db.calls.find((call) => ENTITY_UPDATE.test(call.sql))!;
    const envelope = decodeEnvelope(
      rawParam<Uint8Array>(entityUpdate, 'envelope'),
    );
    expect(envelope.eek?.wrapping.kind).toBe('mek');
    if (envelope.eek?.wrapping.kind === 'mek') {
      expect(envelope.eek.wrapping.reference.providerId).toBe(
        NEW_MASTER.providerId,
      );
      expect(envelope.eek.wrapping.reference.mekId).toBe(NEW_MASTER.mekId);
      expect(envelope.eek.wrapping.reference.mekVersion).toBe('2');
    }
    // Field ciphertext and field keys are never touched by a MEK rewrap.
    expect(envelope.fields).toEqual(device.envelope.fields);
    expect(
      Object.keys(entityUpdate.params).some((name) =>
        name.startsWith('cipher_'),
      ),
    ).toBe(false);
  });

  it('aborts the batch on an unregistered old MEK and resumes after it is fixed', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({
      db,
      entities: ENTITIES,
      additionalMasters: [NEW_MASTER],
    });
    const { master: oldMaster } = providersOf(harness);
    const orphaned = tekVersionRow({
      master: oldMaster,
      version: '1',
      mekProviderId: 'acme.mek-gone:v1',
      mekId: 'mek-gone',
      mekVersion: '1',
    }).row;
    const target = job();
    const handler = await handlerFor(harness, target);
    const signal = new AbortController().signal;

    db.expect(TEK_PAGE).inTransaction().returnsRows(orphaned);
    await expect(
      db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          handler.runBatch({ trx, job: target, batchSize: 100, signal }),
        ),
    ).rejects.toMatchObject({
      code: 'ENCRYPTION_PROVIDER_NOT_REGISTERED',
    });
    db.assertComplete();
    expect(db.calls.some((call) => TEK_UPDATE.test(call.sql))).toBe(false);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);

    // The retry starts from the same checkpoint once the old provider is back.
    const healthy = tekVersionRow({
      master: oldMaster,
      version: '1',
      mekProviderId: ROTATION_MEK_PROVIDER_ID,
      mekId: oldMaster.mekId,
      mekVersion: oldMaster.mekVersion,
    }).row;
    db.expect(TEK_PAGE).inTransaction().returnsRows(healthy);
    db.expect(TEK_UPDATE).inTransaction().returnsRows({ key_version: 1n });
    const retried = await db
      .transaction({ isolation: 'serializableReadWrite' })
      .execute((trx) =>
        handler.runBatch({ trx, job: target, batchSize: 100, signal }),
      );
    db.assertComplete();
    expect(retried).toMatchObject({ done: false, rowsProcessed: 1 });
  });

  it('verifies the MEK provider of TEK rows and per-entity envelopes', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({
      db,
      entities: ENTITIES,
      additionalMasters: [NEW_MASTER],
    });
    const { data, master: oldMaster } = providersOf(harness);
    const rewrappedTek = tekVersionRow({
      master: NEW_MASTER,
      version: '1',
      mekProviderId: NEW_MASTER.providerId,
      mekId: NEW_MASTER.mekId,
      mekVersion: NEW_MASTER.mekVersion,
    }).row;
    const rewrappedDevice = await perEntityRow({
      master: NEW_MASTER,
      data,
      providerId: NEW_MASTER.providerId,
    });
    const target = job();
    const handler = await handlerFor(harness, target);
    const signal = new AbortController().signal;

    db.expect(TEK_VERIFY_PAGE).returnsRows(rewrappedTek);
    db.expect(ENTITY_PAGE).returnsRows(rewrappedDevice.row);
    const clean = await handler.verify!({ job: target, signal });
    db.assertComplete();
    expect(clean).toMatchObject({
      complete: true,
      checkedRows: 2,
      okRows: 2,
      issues: [],
    });
    // I.7: the key scan never fetches wrapped key bytes.
    const tekVerify = db.calls.find((call) => TEK_VERIFY_PAGE.test(call.sql))!;
    expect(tekVerify.sql).not.toContain('wrapped_key');
    const entityVerify = db.calls.find((call) => ENTITY_PAGE.test(call.sql))!;
    expect(entityVerify.sql).not.toContain('`secret`');

    const staleTek = tekVersionRow({
      master: oldMaster,
      version: '1',
      mekProviderId: ROTATION_MEK_PROVIDER_ID,
    }).row;
    const staleDevice = await perEntityRow({
      master: oldMaster,
      data,
      providerId: ROTATION_MEK_PROVIDER_ID,
    });
    db.expect(TEK_VERIFY_PAGE).returnsRows(staleTek);
    db.expect(ENTITY_PAGE).returnsRows(staleDevice.row);
    const dirty = await handler.verify!({ job: target, signal });
    db.assertComplete();
    expect(dirty.complete).toBe(true);
    expect(dirty.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['MEK_REFERENCE_MISMATCH']),
    );
  });

  it('rewraps an older version of the same provider (exact reference is compared)', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({ db, entities: ENTITIES });
    const master = harness.stack.master;
    const mutable = master as unknown as { mekVersion: string };
    const original = mutable.mekVersion;
    mutable.mekVersion = '3';
    try {
      const preparation = await harness.strategies.rewrapMek.prepareJob!({
        context: harness.context,
        input: { targetMasterProviderId: master.providerId },
        jobId: 'job-1',
        trx: db.executor,
      });
      expect(preparation!.targetRef).toMatchObject({
        mekProviderId: master.providerId,
        mekId: master.mekId,
        mekVersion: '3',
      });
      const target = rewrapMekJob({
        keyspaces: ['mgr-org'],
        entities: [{ name: 'ManagerDevice', tableName: 'mgr_devices' }],
        mekProviderId: master.providerId,
        mekId: master.mekId,
        mekVersion: '3',
      });
      const handler = await handlerFor(harness, target);
      const signal = new AbortController().signal;

      db.expect(TEK_PAGE)
        .inTransaction()
        .returnsRows(
          tekVersionRow({
            master,
            version: '1',
            mekProviderId: master.providerId,
            mekId: master.mekId,
            mekVersion: '1',
          }).row,
        );
      db.expect(TEK_UPDATE).inTransaction().returnsRows({ key_version: 1n });
      const outcome = await db
        .transaction({ isolation: 'serializableReadWrite' })
        .execute((trx) =>
          handler.runBatch({ trx, job: target, batchSize: 100, signal }),
        );
      db.assertComplete();
      expect(outcome).toMatchObject({ done: false, rowsProcessed: 1 });
      const update = db.calls.find((call) => TEK_UPDATE.test(call.sql))!;
      expect(rawParam(update, 'mek_provider_id')).toBe(master.providerId);
      expect(rawParam(update, 'mek_version')).toBe('3');

      // A row still on version 1 is dirty for the exact-reference target.
      db.expect(TEK_VERIFY_PAGE).returnsRows(
        tekVersionRow({
          master,
          version: '1',
          mekProviderId: master.providerId,
          mekId: master.mekId,
          mekVersion: '1',
        }).row,
      );
      db.expect(ENTITY_PAGE).returnsRows();
      const dirty = await handler.verify!({ job: target, signal });
      db.assertComplete();
      expect(dirty.issues.map((issue) => issue.code)).toContain(
        'MEK_REFERENCE_MISMATCH',
      );
    } finally {
      mutable.mekVersion = original;
    }
  });

  it('aborts before writing when the provider returns a different reference than pinned', async () => {
    const db = createScriptedExecutor();
    class DriftingMasterProvider implements YdbMasterKeyProvider {
      readonly providerId = 'acme.mek-drift:v1';
      readonly mekId = 'mek-A';
      readonly mekVersion = '1';
      wrapKey(
        _request: YdbMasterWrapKeyRequest,
      ): Promise<YdbMasterWrapKeyResult> {
        return Promise.resolve({
          wrappedKey: new Uint8Array([9, 9, 9]),
          mek: {
            providerId: this.providerId,
            mekId: 'mek-B',
            mekVersion: '9',
          },
          algorithmId: 'drift',
        });
      }
      unwrapKey(_request: YdbMasterUnwrapKeyRequest): Promise<Uint8Array> {
        return Promise.resolve(new Uint8Array(32));
      }
    }
    const drifting = new DriftingMasterProvider();
    const harness = createRotationHarness({
      db,
      entities: ENTITIES,
      additionalMasters: [drifting],
    });
    const { data, master: oldMaster } = providersOf(harness);
    const device = await perEntityRow({
      master: oldMaster,
      data,
      providerId: ROTATION_MEK_PROVIDER_ID,
      mekId: oldMaster.mekId,
      mekVersion: oldMaster.mekVersion,
    });
    const target = rewrapMekJob({
      keyspaces: [],
      entities: [{ name: 'ManagerDevice', tableName: 'mgr_devices' }],
      mekProviderId: drifting.providerId,
      mekId: drifting.mekId,
      mekVersion: drifting.mekVersion,
    });
    const handler = await handlerFor(harness, target);

    db.expect(ENTITY_PAGE).inTransaction().returnsRows(device.row);
    await expect(
      db.transaction({ isolation: 'serializableReadWrite' }).execute((trx) =>
        handler.runBatch({
          trx,
          job: target,
          batchSize: 100,
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ROTATION_CONFLICT' });
    db.assertComplete();
    expect(db.calls.some((call) => ENTITY_UPDATE.test(call.sql))).toBe(false);
    expect(db.transactionEvents.map((event) => event.type)).toEqual([
      'begin',
      'rollback',
    ]);
  });

  it('rejects an unregistered target provider before the job runs', async () => {
    const db = createScriptedExecutor();
    const harness = createRotationHarness({
      db,
      entities: ENTITIES,
      additionalMasters: [NEW_MASTER],
    });
    await expect(
      Promise.resolve().then(() =>
        harness.strategies.rewrapMek.prepareJob!({
          context: harness.context,
          input: { targetMasterProviderId: 'acme.mek-missing:v1' },
          jobId: 'job-1',
          trx: db.executor,
        }),
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_PROVIDER_NOT_REGISTERED' });
    expect(db.calls).toHaveLength(0);
  });
});
