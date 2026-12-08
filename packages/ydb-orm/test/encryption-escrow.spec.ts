import 'reflect-metadata';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  RETIRED_EEK_EXPORT_ID_PREFIX,
  RETIRED_EEK_FILE_MODE,
  RETIRED_EEK_FORMAT,
  YdbArchivalEscrowSink,
  YdbJsonlRetiredEekSink,
  buildRetiredEekRecord,
  canonicalJson,
  encodeBase64,
  parseRetiredEekExportId,
  parseRetiredEekRecordLine,
  retiredEekExportId,
  retiredEekRecordLine,
  rewrapRetiredEekForArchival,
  type YdbRetiredEekFilePort,
  type YdbRetiredEekRecord,
  type YdbRetiredEekSink,
} from '../src/index.js';
import {
  EEK_MARKER,
  ENTITY_PK,
  EXPORTED_AT,
  SECRET_PLAINTEXT,
  TENANT_PK,
  fullModeFixture,
  markerKey,
  perEntityFixture,
  providerRegistry,
  staticKeyAccess,
} from './helpers/escrow-fixtures.js';
import { AuthenticatedStubMasterKeyProvider } from './helpers/envelope-providers.js';

const GOLDEN_EXPORT_ID =
  'v1:WyJvcmciLCJvcmRlcnMiLCJbXCJwazp2MVwiLFtbXCJpZFwiLFwiVXVpZFwiLFwiNWU5ZDA2OTMtNWFhNS00YzIxLWE1MTEtYjRkZTRjZjIwOTYwXCJdXV0iLCJlZWstMDEiLCIxIiwie1wia2luZFwiOlwidGVrXCIsXCJwcm92aWRlcklkXCI6XCJhY21lLmFlcy1nY206djFcIixcInRla0lkXCI6XCJ0ZWstb3JnLTAxXCIsXCJ0ZWtWZXJzaW9uXCI6XCIzXCIsXCJ0ZW5hbnROYW1lXCI6XCJvcmdcIixcInRlbmFudFByaW1hcnlLZXlWYWx1ZVwiOlwiW1xcXCJwazp2MVxcXCIsW1tcXFwiaWRcXFwiLFxcXCJVdWlkXFxcIixcXFwiMGI2YzJiMGUtNmQxYy00ZjA3LTliMmYtMmY0YjdhMWMzZDU1XFxcIl1dXVwifSJd';

const GOLDEN_PARENT_REF = canonicalJson({
  kind: 'tek',
  providerId: 'acme.aes-gcm:v1',
  tekId: 'tek-org-01',
  tekVersion: '3',
  tenantName: 'org',
  tenantPrimaryKeyValue:
    '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]',
});

interface FakePortHooks {
  write?(chunk: string): Promise<void>;
  sync?(): Promise<void>;
  close?(): Promise<void>;
}

function fakePort(hooks: FakePortHooks = {}): {
  port: YdbRetiredEekFilePort;
  events: string[];
} {
  const events: string[] = [];
  return {
    events,
    port: {
      openExclusive(path, mode) {
        events.push(`open:${path}:${mode.toString(8)}`);
        return Promise.resolve({
          async write(chunk) {
            events.push(`write:${chunk.length}`);
            await hooks.write?.(chunk);
          },
          async sync() {
            events.push('sync');
            await hooks.sync?.();
          },
          chmod(mode) {
            events.push(`chmod:${mode.toString(8)}`);
            return Promise.resolve();
          },
          async close() {
            events.push('close');
            await hooks.close?.();
          },
        });
      },
    },
  };
}

/** In-memory delegate used to observe what a sink decorator emits. */
class MemorySink implements YdbRetiredEekSink {
  readonly records: YdbRetiredEekRecord[] = [];
  flushed = 0;
  closed = 0;

  write(record: YdbRetiredEekRecord): Promise<void> {
    this.records.push(record);
    return Promise.resolve();
  }

  flush(): Promise<void> {
    this.flushed += 1;
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed += 1;
    return Promise.resolve();
  }
}

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ydb-escrow-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('retired EEK export identity', () => {
  it('computes the deterministic golden exportId (contract J.2)', () => {
    const exportId = retiredEekExportId({
      keyspaceName: 'org',
      tableName: 'orders',
      entityPkValue: ENTITY_PK,
      eekId: 'eek-01',
      eekVersion: '1',
      parentRefJson: GOLDEN_PARENT_REF,
    });

    expect(exportId).toBe(GOLDEN_EXPORT_ID);
    expect(exportId.startsWith(RETIRED_EEK_EXPORT_ID_PREFIX)).toBe(true);
    expect(parseRetiredEekExportId(exportId)).toEqual([
      'org',
      'orders',
      ENTITY_PK,
      'eek-01',
      '1',
      GOLDEN_PARENT_REF,
    ]);
  });

  it('rejects a record whose export timestamp is not ISO 8601 UTC', async () => {
    const fixture = await fullModeFixture();
    const { port } = fakePort();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/timestamp.jsonl',
      port,
    });
    await expect(
      sink.write({ ...fixture.record, exportedAt: '2026-12-08' }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
    await sink.close();
  });

  it('rejects records whose exportId is not the deterministic identity', async () => {
    const fixture = await fullModeFixture();
    const tampered: YdbRetiredEekRecord = {
      ...fixture.record,
      exportId: `${RETIRED_EEK_EXPORT_ID_PREFIX}AAAA`,
    };
    const sink = new MemorySink();
    const { port } = fakePort();
    const fileSink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/records.jsonl',
      port,
    });

    await expect(fileSink.write(tampered)).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
    await expect(
      rewrapRetiredEekForArchival(tampered, {
        registry: providerRegistry(fixture.data, fixture.master),
        keyService: staticKeyAccess(markerKey()),
        master: fixture.master,
      }),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
    expect(sink.records).toHaveLength(0);
    await fileSink.close();
  });
});

describe('JSONL retired-EEK file sink', () => {
  it('creates an owner-only file, writes one canonical line per record and refuses overwrite', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, 'escrow.jsonl');
    const fixture = await fullModeFixture();

    const sink = await YdbJsonlRetiredEekSink.open({ path });
    await sink.write(fixture.record);
    await sink.flush();
    await sink.close();

    const contents = await readFile(path, 'utf8');
    expect(contents.endsWith('\n')).toBe(true);
    expect(contents.split('\n')).toHaveLength(2);
    const line = contents.slice(0, -1);
    expect(line).toBe(retiredEekRecordLine(fixture.record).slice(0, -1));
    expect(parseRetiredEekRecordLine(line)).toEqual(fixture.record);

    if (process.platform !== 'win32') {
      const info = await stat(path);
      expect(info.mode & 0o777).toBe(RETIRED_EEK_FILE_MODE);
    }

    await expect(YdbJsonlRetiredEekSink.open({ path })).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
  });

  it('opens the file exclusively with the 0600 creation mode', async () => {
    const { port, events } = fakePort();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/escrow.jsonl',
      port,
    });
    expect(events).toEqual([
      `open:/virtual/escrow.jsonl:${RETIRED_EEK_FILE_MODE.toString(8)}`,
    ]);
    await sink.close();
    expect(events).toEqual([
      `open:/virtual/escrow.jsonl:${RETIRED_EEK_FILE_MODE.toString(8)}`,
      'close',
    ]);
  });

  it('keeps at-least-once duplicates as separate lines sharing one exportId', async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, 'duplicates.jsonl');
    const fixture = await fullModeFixture();

    const sink = await YdbJsonlRetiredEekSink.open({ path });
    await sink.write(fixture.record);
    await sink.write(fixture.record);
    await sink.flush();
    await sink.close();

    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(lines[1]);
    expect(parseRetiredEekRecordLine(lines[0]).exportId).toBe(
      fixture.record.exportId,
    );
    expect(sink.recordsWritten).toBe(2);
  });

  it('writes before flushing and fsyncs only on flush by default', async () => {
    const { port, events } = fakePort();
    const fixture = await fullModeFixture();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/ordering.jsonl',
      port,
    });

    await sink.write(fixture.record);
    expect(events.some((event) => event === 'sync')).toBe(false);
    await sink.flush();
    expect(events.slice(0, 1)[0]).toContain('open:/virtual/ordering.jsonl');
    const writeIndex = events.findIndex((event) => event.startsWith('write:'));
    const syncIndex = events.indexOf('sync');
    expect(writeIndex).toBeGreaterThan(0);
    expect(syncIndex).toBeGreaterThan(writeIndex);
    await sink.close();
  });

  it('fsyncs after every write when syncOnWrite is enabled', async () => {
    const { port, events } = fakePort();
    const fixture = await fullModeFixture();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/sync-on-write.jsonl',
      port,
      syncOnWrite: true,
    });
    await sink.write(fixture.record);
    expect(events.filter((event) => event === 'sync')).toHaveLength(1);
    await sink.close();
  });

  it('fails closed on a write error and the caller must not commit', async () => {
    const fixture = await fullModeFixture();
    const { port } = fakePort({
      write: () => Promise.reject(new Error('disk full')),
    });
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/failing.jsonl',
      port,
    });
    const commit = jest.fn<() => Promise<void>>();
    let committed = false;

    await expect(
      (async () => {
        await sink.write(fixture.record);
        await sink.flush();
        await commit();
        committed = true;
      })(),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
    expect(committed).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    await sink.close();
  });

  it('fails closed when the flush barrier fails before commit', async () => {
    const fixture = await fullModeFixture();
    const { port } = fakePort({
      sync: () => Promise.reject(new Error('fsync failed')),
    });
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/flush.jsonl',
      port,
    });
    let committed = false;

    await expect(
      (async () => {
        await sink.write(fixture.record);
        await sink.flush();
        committed = true;
      })(),
    ).rejects.toMatchObject({ code: 'ENCRYPTION_ESCROW_WRITE_FAILED' });
    expect(committed).toBe(false);
    await sink.close();
  });

  it('rejects writes after close and closes idempotently', async () => {
    const { port } = fakePort();
    const fixture = await fullModeFixture();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/closed.jsonl',
      port,
    });
    await sink.close();
    await sink.close();
    expect(sink.closed).toBe(true);
    await expect(sink.write(fixture.record)).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
    await expect(sink.flush()).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
  });

  it('never emits plaintext field values or plaintext key bytes', async () => {
    const fixture = await fullModeFixture();
    const line = retiredEekRecordLine(fixture.record);

    expect(line).not.toContain(SECRET_PLAINTEXT);
    expect(line).not.toContain(EEK_MARKER);
    expect(line).not.toContain(encodeBase64(fixture.eekMaterial));
    expect(Buffer.from(fixture.record.wrappedKey, 'base64')).not.toEqual(
      fixture.eekMaterial,
    );
    expect(fixture.record.format).toBe(RETIRED_EEK_FORMAT);

    const { port } = fakePort();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/secret-free.jsonl',
      port,
    });
    const broken = {
      ...fixture.record,
      exportId: `${RETIRED_EEK_EXPORT_ID_PREFIX}broken`,
      wrappedKey: encodeBase64(fixture.eekMaterial),
    };
    const error = await sink.write(broken).then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );
    expect(error).toBeDefined();
    expect(error!.message).not.toContain(EEK_MARKER);
    expect(error!.message).not.toContain(encodeBase64(fixture.eekMaterial));
    expect(error!.message).not.toContain(SECRET_PLAINTEXT);
    await sink.close();
  });
});

describe('archival rewrap', () => {
  it('emits only archival-wrapped bytes and the recipient reference', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
      'archive-mek',
      '7',
    );
    const material = markerKey();
    const keyService = staticKeyAccess(material);

    const archival = await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService,
      master: archivalMaster,
    });

    expect(archival.format).toBe(RETIRED_EEK_FORMAT);
    expect(archival.wrapping.kind).toBe('recipient');
    expect(archival.wrapping).toMatchObject({
      kind: 'recipient',
      reference: {
        providerId: 'acme.mek-archive:v1',
        mekId: 'archive-mek',
        mekVersion: '7',
      },
      algorithmId: 'stub.master',
    });
    expect(archival.wrappedKey).not.toBe(fixture.record.wrappedKey);
    expect(archival.exportId).toBe(fixture.record.exportId);
    expect(archival.exportedAt).toBe(EXPORTED_AT.toISOString());
    expect(archival.fields).toEqual(fixture.record.fields);
    expect(archival.tenant).toEqual({
      name: 'org',
      primaryKeyValue: TENANT_PK,
    });
    expect(JSON.stringify(archival)).not.toContain(fixture.record.wrappedKey);

    // The original parent (old TEK) was used through read-only key access.
    expect(keyService.calls).toHaveLength(1);
    expect(keyService.calls[0].rowContext).toMatchObject({
      entityName: 'Order',
      tableName: 'orders',
      primaryKeyValue: ENTITY_PK,
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    });
  });

  it('zeroizes the transient plaintext EEK material', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const material = markerKey();
    expect(material.some((byte) => byte !== 0)).toBe(true);

    await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(material),
      master: archivalMaster,
    });

    expect(material.every((byte) => byte === 0)).toBe(true);
  });

  it('is idempotent for an already archival-wrapped record', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const keyService = staticKeyAccess(markerKey());
    const archival = await rewrapRetiredEekForArchival(fixture.record, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService,
      master: archivalMaster,
    });

    const again = await rewrapRetiredEekForArchival(archival, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService,
      master: archivalMaster,
    });
    expect(again).toBe(archival);
    expect(keyService.calls).toHaveLength(1);
  });

  it('rewraps MEK-wrapped (per-entity) records without a tenant', async () => {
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
    expect(archival.wrapping.kind).toBe('recipient');
    expect(archival.tenant).toBeUndefined();
    expect(archival.exportId).toBe(fixture.record.exportId);
  });

  it('lets the sink decorator write only archival records', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate = new MemorySink();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });

    await sink.write(fixture.record);
    await sink.flush();
    await sink.close();

    expect(delegate.records).toHaveLength(1);
    expect(delegate.records[0].wrapping.kind).toBe('recipient');
    expect(delegate.records[0].exportId).toBe(fixture.record.exportId);
    expect(delegate.flushed).toBe(1);
    expect(delegate.closed).toBe(1);
  });

  it('builds a valid record with a normalized export timestamp', async () => {
    const fixture = await fullModeFixture();
    const rebuilt = buildRetiredEekRecord({
      tenant: fixture.tenant,
      entity: {
        entityName: 'Order',
        tableName: 'orders',
        primaryKeyValue: ENTITY_PK,
      },
      eek: {
        id: 'eek-01',
        version: '1',
        keyFormatId: fixture.data.keyFormatId,
      },
      wrappedKey: fixture.wrappedKey,
      wrapping: fixture.record.wrapping,
      fields: fixture.record.fields,
      exportedAt: '2026-12-08T03:00:00+03:00',
    });
    expect(rebuilt.exportedAt).toBe('2026-12-08T00:00:00.000Z');
    expect(rebuilt.exportId).toBe(fixture.record.exportId);
  });
});
