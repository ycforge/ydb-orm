import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  RETIRED_EEK_EXPORT_ID_PREFIX,
  YdbEncryptionProviderError,
  YdbKeyService,
  YdbTekKeyCache,
  YdbTekStore,
  buildRetiredEekRecord,
  encodeBase64,
  parseExportedEekRecords,
  recoverWithExportedEek,
  retiredEekRecordLine,
  rewrapRetiredEekForArchival,
  type YdbEncryptionProviderRegistry,
  type YdbExportedEekRecoveryInput,
  type YdbRetiredEekRecord,
  type YdbTenantDescriptor,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  EEK_MARKER,
  ENTITY_PK,
  EXPORTED_AT,
  LAZY_PLAINTEXT,
  RandomizedRecipientMasterProvider,
  SECRET_PLAINTEXT,
  fullModeFixture,
  fieldBinding,
  markerKey,
  perEntityFixture,
  providerRegistry,
  staticKeyAccess,
  tekRowFixture,
} from './helpers/escrow-fixtures.js';
import {
  AuthenticatedStubDataCryptoProvider,
  AuthenticatedStubMasterKeyProvider,
} from './helpers/envelope-providers.js';

const orgDescriptor: YdbTenantDescriptor = {
  name: 'org',
  source: 'extended',
  keysTable: 'org_tenant_keys',
  primaryKey: [{ property: 'id', type: 'Uuid' }],
};

/** Read-only key access backed by a scripted executor and the real key service. */
async function keyAccessFromTable(
  data: AuthenticatedStubDataCryptoProvider,
  master: AuthenticatedStubMasterKeyProvider,
): Promise<{
  db: ReturnType<typeof createScriptedExecutor>;
  keyService: {
    unwrapEek: YdbKeyService['unwrapEek'];
  };
  registry: YdbEncryptionProviderRegistry;
  tekMaterial: Uint8Array;
}> {
  const db = createScriptedExecutor();
  const tek = await tekRowFixture(data, master);
  db.expect('SELECT').returnsRows(tek.row);
  const registry = providerRegistry(data, master);
  const cache = new YdbTekKeyCache();
  const store = new YdbTekStore({
    executor: db.executor,
    master,
    data,
    resolveDescriptor: (name) => {
      if (name !== orgDescriptor.name)
        throw new Error(`unknown keyspace ${name}`);
      return orgDescriptor;
    },
    keyCache: cache,
  });
  const keyService = new YdbKeyService({
    scopeName: 'escrow-recovery',
    store,
    cache,
    registry,
  });
  return {
    db,
    keyService: { unwrapEek: keyService.unwrapEek.bind(keyService) },
    registry,
    tekMaterial: tek.material,
  };
}

function recoveryInput(
  fixture: {
    record: YdbRetiredEekRecord;
    row: YdbExportedEekRecoveryInput['row'];
  },
  fields: readonly string[],
): YdbExportedEekRecoveryInput {
  return {
    records: [fixture.record],
    row: fixture.row,
    fields,
  };
}

describe('recoverWithExportedEek — original TEK parent', () => {
  it('decrypts selected fields through a read-only key-table lookup', async () => {
    const fixture = await fullModeFixture();
    const { db, keyService, registry } = await keyAccessFromTable(
      fixture.data,
      fixture.master,
    );

    const result = await recoverWithExportedEek(
      recoveryInput(fixture, ['secret']),
      { registry, keyService },
    );

    expect(result).toEqual({
      values: { secret: SECRET_PLAINTEXT },
      eek: { id: 'eek-01', version: '1' },
    });

    // Read-only: exactly the TEK SELECT ran, no transaction, no DML anywhere.
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql.trim().startsWith('SELECT')).toBe(true);
    expect(
      db.calls.some((call) =>
        /\b(INSERT|UPDATE|DELETE|UPSERT)\b/i.test(call.sql),
      ),
    ).toBe(false);
    expect(db.transactionEvents).toHaveLength(0);
    db.assertComplete();
  });

  it('returns plaintext for exactly the requested fields', async () => {
    const fixture = await fullModeFixture();
    const keyMaterial = markerKey();
    const keyService = staticKeyAccess(keyMaterial);
    const decrypted: string[] = [];
    class CountingData extends AuthenticatedStubDataCryptoProvider {
      override decrypt(
        request: Parameters<AuthenticatedStubDataCryptoProvider['decrypt']>[0],
      ): Promise<string> {
        decrypted.push(request.context.fieldName);
        return super.decrypt(request);
      }
    }
    const data = new CountingData(
      fixture.data.providerId,
      fixture.data.keyFormatId,
    );

    const result = await recoverWithExportedEek(
      recoveryInput(fixture, ['hidden']),
      { registry: providerRegistry(data), keyService },
    );

    expect(result.values).toEqual({ hidden: LAZY_PLAINTEXT });
    expect(Object.keys(result.values)).toEqual(['hidden']);
    expect(decrypted).toEqual(['hidden']);
    // The transient EEK material is zeroized after recovery.
    expect(keyMaterial.every((byte) => byte === 0)).toBe(true);
  });
});

describe('recoverWithExportedEek — archival recipient', () => {
  it('recovers from an archival record without key-table access', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
      'archive-mek',
      '7',
    );
    const archival = await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });

    const unusedKeyService = staticKeyAccess(markerKey(), () => {
      throw new Error('archival recovery must not touch the key table');
    });
    const db = createScriptedExecutor();

    const result = await recoverWithExportedEek(
      {
        records: [retiredEekRecordLine(archival)],
        row: fixture.row,
        fields: ['secret', 'hidden'],
      },
      {
        registry: providerRegistry(fixture.data, archivalMaster),
        keyService: unusedKeyService,
      },
    );

    expect(result.values).toEqual({
      secret: SECRET_PLAINTEXT,
      hidden: LAZY_PLAINTEXT,
    });
    expect(unusedKeyService.calls).toHaveLength(0);
    expect(db.calls).toHaveLength(0);
    db.assertComplete();
  });

  it('recovers a per-entity record through the MEK without key-table access', async () => {
    const fixture = await perEntityFixture();
    const result = await recoverWithExportedEek(
      { records: [fixture.record], row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, fixture.master) },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('recovers an archival per-entity record with no tenant', async () => {
    const fixture = await perEntityFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const archival = await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, [
        fixture.master,
        archivalMaster,
      ]),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });
    const result = await recoverWithExportedEek(
      { records: [archival], row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, archivalMaster) },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
    expect(result.eek).toEqual({ id: 'eek-01', version: '1' });
  });

  it('accepts a fresh-attempt retry whose recipient rewrapped with different bytes', async () => {
    const fixture = await fullModeFixture();
    const recipient = new RandomizedRecipientMasterProvider();
    const unwrapDeps = {
      registry: providerRegistry(fixture.data, [fixture.master, recipient]),
      keyService: staticKeyAccess(markerKey()),
      master: recipient,
    };
    const first = await rewrapRetiredEekForArchival(fixture.record, unwrapDeps);
    const second = await rewrapRetiredEekForArchival(fixture.record, {
      ...unwrapDeps,
      keyService: staticKeyAccess(markerKey()),
    });
    expect(second.wrappedKey).not.toBe(first.wrappedKey);
    expect(second.exportId).toBe(first.exportId);

    const retried = {
      ...second,
      exportedAt: new Date('2026-12-09T00:00:00.000Z').toISOString(),
    };
    const result = await recoverWithExportedEek(
      { records: [first, retried], row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, recipient) },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('rejects an archival record exported from a different original parent', async () => {
    const fixture = await fullModeFixture();
    const wrapping = fixture.record.wrapping;
    if (wrapping.kind !== 'tek') throw new Error('fixture must be TEK-wrapped');
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const archival = await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });
    const otherParent = buildRetiredEekRecord({
      tenant: fixture.tenant,
      entity: fixture.record.entity,
      eek: fixture.record.eek,
      wrappedKey: fixture.record.wrappedKey,
      wrapping: {
        kind: 'tek',
        reference: { ...wrapping.reference, tekVersion: '9' },
      },
      fields: fixture.record.fields,
      exportedAt: EXPORTED_AT,
    });
    const mismatched: YdbRetiredEekRecord = {
      ...archival,
      exportId: otherParent.exportId,
    };
    const keyAccess = staticKeyAccess(markerKey(), () => {
      throw new Error('recovery must reject before unwrapping');
    });

    const error = await recoverWithExportedEek(
      { records: [mismatched], row: fixture.row, fields: ['secret'] },
      {
        registry: providerRegistry(fixture.data, archivalMaster),
        keyService: keyAccess,
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain(mismatched.exportId);
    expect(keyAccess.calls).toHaveLength(0);
  });
});

describe('recoverWithExportedEek — fail-closed guards', () => {
  it('rejects a disabled parent TEK without bypassing it', async () => {
    const fixture = await fullModeFixture();
    const db = createScriptedExecutor();
    const tek = await tekRowFixture(fixture.data, fixture.master);
    db.expect('SELECT').returnsRows({ ...tek.row, status: 'disabled' });
    const cache = new YdbTekKeyCache();
    const store = new YdbTekStore({
      executor: db.executor,
      master: fixture.master,
      data: fixture.data,
      resolveDescriptor: () => orgDescriptor,
      keyCache: cache,
    });
    const keyService = new YdbKeyService({
      scopeName: 'escrow-recovery',
      store,
      cache,
      registry: providerRegistry(fixture.data, fixture.master),
    });

    await expect(
      recoverWithExportedEek(recoveryInput(fixture, ['secret']), {
        registry: providerRegistry(fixture.data),
        keyService,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_DISABLED' });
    expect(
      db.calls.some((call) =>
        /\b(INSERT|UPDATE|DELETE|UPSERT)\b/i.test(call.sql),
      ),
    ).toBe(false);
    db.assertComplete();
  });

  it('rejects a missing parent TEK', async () => {
    const fixture = await fullModeFixture();
    const db = createScriptedExecutor();
    db.expect('SELECT').returnsRows();
    const cache = new YdbTekKeyCache();
    const store = new YdbTekStore({
      executor: db.executor,
      master: fixture.master,
      data: fixture.data,
      resolveDescriptor: () => orgDescriptor,
      keyCache: cache,
    });
    const keyService = new YdbKeyService({
      scopeName: 'escrow-recovery',
      store,
      cache,
      registry: providerRegistry(fixture.data, fixture.master),
    });

    await expect(
      recoverWithExportedEek(recoveryInput(fixture, ['secret']), {
        registry: providerRegistry(fixture.data),
        keyService,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_NOT_FOUND' });
    db.assertComplete();
  });

  it('rejects an unregistered historical provider', async () => {
    const fixture = await fullModeFixture();
    await expect(
      recoverWithExportedEek(recoveryInput(fixture, ['secret']), {
        registry: providerRegistry(),
        keyService: staticKeyAccess(markerKey()),
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_PROVIDER_NOT_REGISTERED' });
  });

  it('rejects a record with a different parent reference (binding mismatch)', async () => {
    const fixture = await fullModeFixture();
    const wrapping = fixture.record.wrapping;
    if (wrapping.kind !== 'tek') throw new Error('fixture must be TEK-wrapped');
    const otherParent: YdbRetiredEekRecord = {
      ...buildRetiredEekRecord({
        tenant: fixture.tenant,
        entity: fixture.record.entity,
        eek: fixture.record.eek,
        wrappedKey: fixture.record.wrappedKey,
        wrapping: {
          kind: 'tek',
          reference: { ...wrapping.reference, tekVersion: '9' },
        },
        fields: fixture.record.fields,
        exportedAt: EXPORTED_AT,
      }),
    };

    await expect(
      recoverWithExportedEek(
        { records: [otherParent], row: fixture.row, fields: ['secret'] },
        {
          registry: providerRegistry(fixture.data),
          keyService: staticKeyAccess(markerKey()),
        },
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
  });

  it('rejects a field that the record does not cover', async () => {
    const fixture = await fullModeFixture();
    const trimmed: YdbRetiredEekRecord = {
      ...fixture.record,
      fields: { secret: fixture.record.fields.secret },
    };
    await expect(
      recoverWithExportedEek(
        { records: [trimmed], row: fixture.row, fields: ['hidden'] },
        {
          registry: providerRegistry(fixture.data),
          keyService: staticKeyAccess(markerKey()),
        },
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
  });

  it('rejects an unknown field, a duplicate selection and an empty selection', async () => {
    const fixture = await fullModeFixture();
    const deps = {
      registry: providerRegistry(fixture.data),
      keyService: staticKeyAccess(markerKey()),
    };
    await expect(
      recoverWithExportedEek(recoveryInput(fixture, ['missing']), deps),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
    await expect(
      recoverWithExportedEek(
        recoveryInput(fixture, ['secret', 'secret']),
        deps,
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
    await expect(
      recoverWithExportedEek(recoveryInput(fixture, []), deps),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
  });

  it('rejects a row without envelope data or with a scheme mismatch', async () => {
    const fixture = await fullModeFixture();
    const deps = {
      registry: providerRegistry(fixture.data),
      keyService: staticKeyAccess(markerKey()),
    };
    await expect(
      recoverWithExportedEek(
        {
          records: [fixture.record],
          row: { ...fixture.row, scheme: null },
          fields: ['secret'],
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
    await expect(
      recoverWithExportedEek(
        {
          records: [fixture.record],
          row: { ...fixture.row, scheme: 'per-tenant' },
          fields: ['secret'],
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
    await expect(
      recoverWithExportedEek(
        {
          records: [fixture.record],
          row: { ...fixture.row, envelopeBytes: null },
          fields: ['secret'],
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
  });

  it('rejects a row tenant that differs from the envelope tenant', async () => {
    const fixture = await fullModeFixture();
    await expect(
      recoverWithExportedEek(
        {
          records: [fixture.record],
          row: { ...fixture.row, tenantPkValue: '["pk:v1",[]]' },
          fields: ['secret'],
        },
        {
          registry: providerRegistry(fixture.data),
          keyService: staticKeyAccess(markerKey()),
        },
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_RECOVERY_INCOMPATIBLE' });
  });

  it('accepts retry duplicates that differ only in the export timestamp', async () => {
    const fixture = await fullModeFixture();
    const retried: YdbRetiredEekRecord = {
      ...fixture.record,
      exportedAt: new Date('2026-12-09T00:00:00.000Z').toISOString(),
    };
    const result = await recoverWithExportedEek(
      {
        records: [fixture.record, retried],
        row: fixture.row,
        fields: ['secret'],
      },
      {
        registry: providerRegistry(fixture.data),
        keyService: staticKeyAccess(markerKey()),
      },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('rejects duplicate exportIds whose identity-bearing content differs', async () => {
    const fixture = await fullModeFixture();
    const conflicting: YdbRetiredEekRecord = {
      ...fixture.record,
      fields: { secret: fixture.record.fields.secret },
    };
    const error = await recoverWithExportedEek(
      {
        records: [fixture.record, conflicting],
        row: fixture.row,
        fields: ['secret'],
      },
      {
        registry: providerRegistry(fixture.data),
        keyService: staticKeyAccess(markerKey()),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain(fixture.record.exportId);
    expect(error?.message).not.toContain(
      fixture.record.exportId.slice(RETIRED_EEK_EXPORT_ID_PREFIX.length, 32),
    );
  });

  it('deduplicates identical JSONL retry records', async () => {
    const fixture = await fullModeFixture();
    const line = retiredEekRecordLine(fixture.record);
    const keyMaterial = markerKey();
    const result = await recoverWithExportedEek(
      {
        records: [line, line, line],
        row: fixture.row,
        fields: ['secret'],
      },
      {
        registry: providerRegistry(fixture.data),
        keyService: staticKeyAccess(keyMaterial),
      },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
    expect(keyMaterial.some((byte) => byte === 0)).toBe(true);
  });

  it('uses the byte-exact historical field binding', async () => {
    const fixture = await fullModeFixture();
    let observed: string | undefined;
    class CapturingData extends AuthenticatedStubDataCryptoProvider {
      override decrypt(
        request: Parameters<AuthenticatedStubDataCryptoProvider['decrypt']>[0],
      ): Promise<string> {
        observed = request.aad;
        return super.decrypt(request);
      }
    }
    const data = new CapturingData(
      fixture.data.providerId,
      fixture.data.keyFormatId,
    );
    await recoverWithExportedEek(recoveryInput(fixture, ['secret']), {
      registry: providerRegistry(data),
      keyService: staticKeyAccess(markerKey()),
    });
    expect(observed).toBe(
      fieldBinding(
        'secret',
        fixture.data.providerId,
        { kind: 'eek', eekId: 'eek-01', eekVersion: '1' },
        fixture.tenant,
      ),
    );
  });

  it('maps a reconstructed-binding mismatch to ENCRYPTION_RECOVERY_INCOMPATIBLE', async () => {
    const fixture = await fullModeFixture();
    const error = await recoverWithExportedEek(
      {
        records: [fixture.record],
        row: {
          ...fixture.row,
          supplementaryAad: { secret: 'wrong-supplementary-aad' },
        },
        fields: ['secret'],
      },
      {
        registry: providerRegistry(fixture.data),
        keyService: staticKeyAccess(markerKey()),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain('CRYPTO_AUTHENTICATION_FAILED');
    expect(error?.message).not.toContain('authenticated binding');
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
  });

  it('maps an unexpected provider failure to a sanitized recovery error', async () => {
    const fixture = await fullModeFixture();
    class ExplodingData extends AuthenticatedStubDataCryptoProvider {
      override decrypt(): Promise<string> {
        return Promise.reject(
          new Error(`provider exploded: ${SECRET_PLAINTEXT}`),
        );
      }
    }
    const data = new ExplodingData(
      fixture.data.providerId,
      fixture.data.keyFormatId,
    );
    const error = await recoverWithExportedEek(
      recoveryInput(fixture, ['secret']),
      {
        registry: providerRegistry(data),
        keyService: staticKeyAccess(markerKey()),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain('provider exploded');
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
  });

  it('does not echo row identity or export ids in failures', async () => {
    const fixture = await fullModeFixture();
    const otherRowKey =
      '["pk:v1",[["id","Uuid","00000000-0000-4000-8000-000000000000"]]]';
    const error = await recoverWithExportedEek(
      {
        records: [fixture.record],
        row: { ...fixture.row, primaryKeyValue: otherRowKey },
        fields: ['secret'],
      },
      {
        registry: providerRegistry(fixture.data),
        keyService: staticKeyAccess(markerKey()),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain(otherRowKey);
    expect(error?.message).not.toContain(ENTITY_PK);
    expect(error?.message).not.toContain(fixture.record.exportId);
  });

  it('never returns key material or non-requested values', async () => {
    const fixture = await fullModeFixture();
    const result = await recoverWithExportedEek(
      recoveryInput(fixture, ['secret']),
      {
        registry: providerRegistry(fixture.data),
        keyService: staticKeyAccess(markerKey()),
      },
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(EEK_MARKER);
    expect(serialized).not.toContain(encodeBase64(fixture.eekMaterial));
    expect(serialized).not.toContain(
      encodeBase64(markerKey('TEK-PLAINTEXT-MARKER')),
    );
    expect(Object.keys(result)).toEqual(['values', 'eek']);
  });
});

describe('recoverWithExportedEek — wrap variant selection', () => {
  async function archivalVariants(): Promise<{
    fixture: Awaited<ReturnType<typeof fullModeFixture>>;
    first: RandomizedRecipientMasterProvider;
    second: RandomizedRecipientMasterProvider;
    records: YdbRetiredEekRecord[];
  }> {
    const fixture = await fullModeFixture();
    const first = new RandomizedRecipientMasterProvider(
      'acme.mek-archive-a:v1',
      'archive-mek-a',
    );
    const second = new RandomizedRecipientMasterProvider(
      'acme.mek-archive-b:v1',
      'archive-mek-b',
    );
    const records: YdbRetiredEekRecord[] = [];
    for (const recipient of [first, second]) {
      records.push(
        await rewrapRetiredEekForArchival(fixture.record, {
          registry: providerRegistry(fixture.data, [fixture.master, recipient]),
          keyService: staticKeyAccess(markerKey()),
          master: recipient,
        }),
      );
    }
    expect(records[0].exportId).toBe(records[1].exportId);
    expect(records[0].wrappedKey).not.toBe(records[1].wrappedKey);
    return { fixture, first, second, records };
  }

  it('keeps distinct randomized wraps under one recipient as variants', async () => {
    const { records } = await archivalVariants();
    const parsed = parseExportedEekRecords(records);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].exportId).toBe(parsed[1].exportId);
    expect(parsed[0].wrappedKey).not.toBe(parsed[1].wrappedKey);
  });

  it('keeps variants that differ only in the wrapping algorithm', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const base = await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });
    if (base.wrapping.kind !== 'recipient') {
      throw new Error('archival record must be recipient-wrapped');
    }
    const variant: YdbRetiredEekRecord = {
      ...base,
      wrapping: { ...base.wrapping, algorithmId: 'acme.alt-wrap:v2' },
    };

    const parsed = parseExportedEekRecords([base, variant]);
    expect(parsed).toHaveLength(2);
    const result = await recoverWithExportedEek(
      { records: parsed, row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, archivalMaster) },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('uses a later wrap variant when the first provider is unavailable', async () => {
    const { fixture, second, records } = await archivalVariants();
    const unavailable = new RandomizedRecipientMasterProvider(
      'acme.mek-archive-a:v1',
      'archive-mek-a',
    );
    unavailable.failure = new YdbEncryptionProviderError(
      'CRYPTO_PROVIDER_UNAVAILABLE',
      `provider down ${EEK_MARKER}`,
    );
    // records[0] was wrapped by the provider id of the unavailable double, so
    // its wrap cannot be unwrapped; records[1] still can.
    const result = await recoverWithExportedEek(
      { records, row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, [unavailable, second]) },
    );
    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('preserves the provider outage code when every variant is unavailable', async () => {
    const { fixture, first, second, records } = await archivalVariants();
    first.failure = new YdbEncryptionProviderError(
      'CRYPTO_PROVIDER_UNAVAILABLE',
      `provider down ${EEK_MARKER}`,
    );
    second.failure = new YdbEncryptionProviderError(
      'CRYPTO_PROVIDER_UNAVAILABLE',
      `provider down ${EEK_MARKER}`,
    );
    const error = await recoverWithExportedEek(
      { records, row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, [first, second]) },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error).toBeInstanceOf(YdbEncryptionProviderError);
    expect(error?.code).toBe('CRYPTO_PROVIDER_UNAVAILABLE');
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(error?.message).not.toContain('provider down');
  });

  it('uses a later wrap variant when the first recipient provider is unavailable', async () => {
    const { fixture, second, records } = await archivalVariants();

    const result = await recoverWithExportedEek(
      { records, row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, second) },
    );

    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('falls through a disabled first wrap to a usable duplicate', async () => {
    const { fixture, first, second, records } = await archivalVariants();
    first.failure = new YdbEncryptionProviderError(
      'CRYPTO_KEY_DISABLED',
      `disabled recipient ${EEK_MARKER}`,
    );

    const result = await recoverWithExportedEek(
      { records, row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, [first, second]) },
    );

    expect(result.values).toEqual({ secret: SECRET_PLAINTEXT });
  });

  it('surfaces the disabled key when every variant is unavailable', async () => {
    const { fixture, first, second, records } = await archivalVariants();
    first.failure = new YdbEncryptionProviderError(
      'CRYPTO_KEY_DISABLED',
      `disabled recipient ${EEK_MARKER}`,
    );
    second.failure = new YdbEncryptionProviderError(
      'CRYPTO_KEY_DISABLED',
      `disabled recipient ${EEK_MARKER}`,
    );

    await expect(
      recoverWithExportedEek(
        { records, row: fixture.row, fields: ['secret'] },
        { registry: providerRegistry(fixture.data, [first, second]) },
      ),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_KEY_DISABLED' });
  });

  it('preserves the missing-key distinction when every variant is unavailable', async () => {
    const { fixture, second, records } = await archivalVariants();
    second.failure = new YdbEncryptionProviderError(
      'CRYPTO_KEY_NOT_FOUND',
      `missing recipient ${EEK_MARKER}`,
    );

    const error = await recoverWithExportedEek(
      { records, row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, second) },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_KEY_NOT_FOUND');
    expect(error?.message).not.toContain(EEK_MARKER);
  });

  it('rejects a recipient duplicate that conflicts outside its wrap', async () => {
    const { fixture, second, records } = await archivalVariants();
    const conflicting: YdbRetiredEekRecord = {
      ...records[0],
      fields: { secret: records[0].fields.secret },
    };

    const error = await recoverWithExportedEek(
      {
        records: [records[1], conflicting],
        row: fixture.row,
        fields: ['secret'],
      },
      { registry: providerRegistry(fixture.data, second) },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
  });

  it('maps an authentication failure while unwrapping the exported EEK', async () => {
    const { fixture, second, records } = await archivalVariants();
    second.failure = new YdbEncryptionProviderError(
      'CRYPTO_AUTHENTICATION_FAILED',
      `recipient auth failed ${EEK_MARKER}`,
    );

    const error = await recoverWithExportedEek(
      { records: [records[1]], row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, second) },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(error?.message).not.toContain('CRYPTO_AUTHENTICATION_FAILED');
    expect(fixture.row.tableName).toBe('orders');
  });

  it('sanitizes an unexpected unwrap failure', async () => {
    const { fixture, second, records } = await archivalVariants();
    second.failure = new Error(`provider exploded ${EEK_MARKER}`);

    const error = await recoverWithExportedEek(
      { records: [records[1]], row: fixture.row, fields: ['secret'] },
      { registry: providerRegistry(fixture.data, second) },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_RECOVERY_INCOMPATIBLE');
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(error?.message).not.toContain('provider exploded');
  });

  it('preserves a provider outage code while sanitizing the message', async () => {
    const fixture = await fullModeFixture();
    class UnavailableData extends AuthenticatedStubDataCryptoProvider {
      override decrypt(): Promise<string> {
        return Promise.reject(
          new YdbEncryptionProviderError(
            'CRYPTO_PROVIDER_UNAVAILABLE',
            `provider down ${EEK_MARKER}`,
          ),
        );
      }
    }
    const data = new UnavailableData(
      fixture.data.providerId,
      fixture.data.keyFormatId,
    );

    const error = await recoverWithExportedEek(
      recoveryInput(fixture, ['secret']),
      {
        registry: providerRegistry(data),
        keyService: staticKeyAccess(markerKey()),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error).toBeInstanceOf(YdbEncryptionProviderError);
    expect(error?.code).toBe('CRYPTO_PROVIDER_UNAVAILABLE');
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(error?.message).not.toContain('provider down');
  });

  it('preserves a recognized invalid-reference provider code on decrypt', async () => {
    const fixture = await fullModeFixture();
    class InvalidReferenceData extends AuthenticatedStubDataCryptoProvider {
      override decrypt(): Promise<string> {
        return Promise.reject(
          new YdbEncryptionProviderError(
            'CRYPTO_INVALID_KEY_REFERENCE',
            `bad reference ${EEK_MARKER}`,
          ),
        );
      }
    }
    const data = new InvalidReferenceData(
      fixture.data.providerId,
      fixture.data.keyFormatId,
    );

    const error = await recoverWithExportedEek(
      recoveryInput(fixture, ['secret']),
      {
        registry: providerRegistry(data),
        keyService: staticKeyAccess(markerKey()),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error).toBeInstanceOf(YdbEncryptionProviderError);
    expect(error?.code).toBe('CRYPTO_INVALID_KEY_REFERENCE');
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(error?.message).not.toContain('bad reference');
  });
});
