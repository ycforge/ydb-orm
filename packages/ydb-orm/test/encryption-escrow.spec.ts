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
  YdbEncryptionError,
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
  RandomizedRecipientMasterProvider,
  SECRET_PLAINTEXT,
  TENANT_PK,
  fullModeFixture,
  markerKey,
  perEntityFixture,
  providerRegistry,
  staticKeyAccess,
} from './helpers/escrow-fixtures.js';
import { AuthenticatedStubMasterKeyProvider } from './helpers/envelope-providers.js';
import { writeAllBytes } from '../src/encryption/escrow/jsonl-sink.js';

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

/**
 * File port that models a shared file offset: each write snapshots the current
 * offset, waits, then copies its bytes there and advances by its own length.
 * Concurrent writes therefore overwrite each other unless the sink serializes
 * complete record writes.
 */
function offsetPort(delayMs = 5): {
  port: YdbRetiredEekFilePort;
  content(): string;
  syncedLength(): number;
} {
  const file = Buffer.alloc(4 * 1024 * 1024);
  let offset = 0;
  let synced = 0;
  return {
    port: {
      openExclusive() {
        return Promise.resolve({
          async write(chunk) {
            const at = offset;
            const bytes = Buffer.from(chunk, 'utf8');
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            bytes.copy(file, at);
            offset += bytes.length;
          },
          sync() {
            synced = offset;
            return Promise.resolve();
          },
          chmod() {
            return Promise.resolve();
          },
          close() {
            return Promise.resolve();
          },
        });
      },
    },
    content: () => file.subarray(0, offset).toString('utf8'),
    syncedLength: () => synced,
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

  it('requires the original timestamp when a retry supplies a precomputed exportId', async () => {
    const fixture = await fullModeFixture();
    expect(() =>
      buildRetiredEekRecord({
        exportId: fixture.record.exportId,
        tenant: fixture.tenant,
        entity: fixture.record.entity,
        eek: fixture.record.eek,
        wrappedKey: fixture.record.wrappedKey,
        wrapping: fixture.record.wrapping,
        fields: fixture.record.fields,
      }),
    ).toThrow('ENCRYPTION_ESCROW_WRITE_FAILED');

    const rebuilt = buildRetiredEekRecord({
      exportId: fixture.record.exportId,
      exportedAt: fixture.record.exportedAt,
      tenant: fixture.tenant,
      entity: fixture.record.entity,
      eek: fixture.record.eek,
      wrappedKey: fixture.record.wrappedKey,
      wrapping: fixture.record.wrapping,
      fields: fixture.record.fields,
    });
    expect(retiredEekRecordLine(rebuilt)).toBe(
      retiredEekRecordLine(fixture.record),
    );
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

describe('closed record schema', () => {
  it('rejects unknown top-level properties before serialization', async () => {
    const fixture = await fullModeFixture();
    const { port } = fakePort();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/unknown.jsonl',
      port,
    });
    const tampered = {
      ...fixture.record,
      plaintextSecret: SECRET_PLAINTEXT,
      rawKey: Buffer.from(fixture.eekMaterial),
    } as unknown as YdbRetiredEekRecord;

    const error = await sink.write(tampered).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(() => retiredEekRecordLine(tampered)).toThrow(
      'ENCRYPTION_ESCROW_WRITE_FAILED',
    );
    await sink.close();
  });

  it('rejects unknown properties at every nested schema level', async () => {
    const fixture = await fullModeFixture();
    if (fixture.record.wrapping.kind !== 'tek') {
      throw new Error('fixture must be TEK-wrapped');
    }
    const nested: Array<Record<string, unknown>> = [
      { ...fixture.record, entity: { ...fixture.record.entity, extra: 'x' } },
      { ...fixture.record, eek: { ...fixture.record.eek, extra: 'x' } },
      { ...fixture.record, tenant: { ...fixture.record.tenant, extra: 'x' } },
      {
        ...fixture.record,
        wrapping: {
          ...fixture.record.wrapping,
          reference: { ...fixture.record.wrapping.reference, extra: 'x' },
        },
      },
      {
        ...fixture.record,
        fields: { secret: { ...fixture.record.fields.secret, extra: 'x' } },
      },
      {
        ...fixture.record,
        fields: {
          secret: {
            ...fixture.record.fields.secret,
            key: { ...fixture.record.fields.secret.key, extra: 'x' },
          },
        },
      },
    ];
    for (const record of nested) {
      expect(() =>
        retiredEekRecordLine(record as unknown as YdbRetiredEekRecord),
      ).toThrow('ENCRYPTION_ESCROW_WRITE_FAILED');
    }
  });

  it('does not echo malformed values or downstream messages in errors', async () => {
    const fixture = await fullModeFixture();
    const marker = `SECRET-${SECRET_PLAINTEXT}`;
    const tampered = {
      ...fixture.record,
      wrapping: { ...fixture.record.wrapping, kind: marker },
    } as unknown as YdbRetiredEekRecord;
    const error = (() => {
      try {
        retiredEekRecordLine(tampered);
        return undefined;
      } catch (reason) {
        return reason as Error & { code?: string };
      }
    })();
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(marker);
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
  });
});

describe('short writes', () => {
  it('writes the entire UTF-8 buffer when the handle writes short chunks', async () => {
    const fixture = await fullModeFixture();
    const chunks: Uint8Array[] = [];
    const handle = {
      write(buffer: Uint8Array, offset: number, length: number) {
        const size = Math.min(3, length);
        chunks.push(buffer.slice(offset, offset + size));
        return Promise.resolve({ bytesWritten: size });
      },
    };
    const line = retiredEekRecordLine(fixture.record);

    await writeAllBytes(handle, line);

    const written = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    expect(written.toString('utf8')).toBe(line);
    expect(written.length).toBe(Buffer.byteLength(line, 'utf8'));
    expect(chunks.length).toBeGreaterThan(1);
  });

  it('fails when the handle makes no progress instead of reporting success', async () => {
    const handle = {
      write() {
        return Promise.resolve({ bytesWritten: 0 });
      },
    };
    await expect(writeAllBytes(handle, 'record-line\n')).rejects.toThrow(
      'made no progress',
    );
  });
});

describe('archival sink boundary', () => {
  it('normalizes delegate write failures and hides the downstream message', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate: YdbRetiredEekSink = {
      write() {
        return Promise.reject(new Error(`disk exploded: ${EEK_MARKER}`));
      },
      flush() {
        return Promise.resolve();
      },
      close() {
        return Promise.resolve();
      },
    };
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });

    const error = await sink.write(fixture.record).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(EEK_MARKER);
    expect(error?.message).not.toContain('disk exploded');
  });

  it('normalizes delegate flush failures', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate: YdbRetiredEekSink = {
      write() {
        return Promise.resolve();
      },
      flush() {
        return Promise.reject(new Error('fsync exploded'));
      },
      close() {
        return Promise.resolve();
      },
    };
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });

    const error = await sink.flush().then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain('fsync exploded');
  });

  it('reuses the rewrapped record for an exportId so retries serialize identically', async () => {
    const fixture = await fullModeFixture();
    const recipient = new RandomizedRecipientMasterProvider();
    const delegate = new MemorySink();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, [fixture.master, recipient]),
      keyService: staticKeyAccess(markerKey()),
      master: recipient,
    });

    await sink.write(fixture.record);
    await sink.write(fixture.record);

    expect(recipient.wrapCalls).toBe(1);
    expect(delegate.records).toHaveLength(2);
    expect(delegate.records[0].wrappedKey).toBe(delegate.records[1].wrappedKey);
    expect(retiredEekRecordLine(delegate.records[0])).toBe(
      retiredEekRecordLine(delegate.records[1]),
    );
  });
});

function recordForIndex(
  fixture: Awaited<ReturnType<typeof fullModeFixture>>,
  index: number,
): YdbRetiredEekRecord {
  return buildRetiredEekRecord({
    tenant: fixture.tenant,
    entity: {
      ...fixture.record.entity,
      primaryKeyValue: `["pk:v1",[["id","Uuid","00000000-0000-4000-8000-${String(
        index,
      ).padStart(12, '0')}"]]]`,
    },
    eek: fixture.record.eek,
    wrappedKey: fixture.record.wrappedKey,
    wrapping: fixture.record.wrapping,
    fields: fixture.record.fields,
    exportedAt: EXPORTED_AT,
  });
}

describe('concurrent writes', () => {
  it('serializes complete records so concurrent writes cannot interleave', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort();
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/concurrent.jsonl',
      port: harness.port,
    });
    const records = Array.from({ length: 8 }, (_, index) =>
      recordForIndex(fixture, index),
    );

    await Promise.all(records.map((record) => sink.write(record)));
    await sink.flush();

    const expected = records.map(retiredEekRecordLine).join('');
    expect(harness.content()).toBe(expected);
    expect(harness.syncedLength()).toBe(Buffer.byteLength(expected, 'utf8'));
    expect(sink.recordsWritten).toBe(records.length);
    await sink.close();
  });

  it('orders flush after all pending writes', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(20);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/flush-order.jsonl',
      port: harness.port,
    });

    const write = sink.write(fixture.record);
    const flush = sink.flush();
    await Promise.all([write, flush]);

    const line = retiredEekRecordLine(fixture.record);
    expect(harness.content()).toBe(line);
    expect(harness.syncedLength()).toBe(Buffer.byteLength(line, 'utf8'));
    await sink.close();
  });

  it('fails the flush barrier when a queued write failed', async () => {
    const fixture = await fullModeFixture();
    const { port } = fakePort({
      write: () =>
        Promise.reject(
          Object.assign(new Error('boom'), {
            name: 'SECRET-NAME',
            code: 'SECRET-CODE',
          }),
        ),
    });
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/failed-flush.jsonl',
      port,
    });

    await expect(sink.write(fixture.record)).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
    const error = await sink.flush().then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain('SECRET-NAME');
    expect(error?.message).not.toContain('SECRET-CODE');
    await sink.close();
  });
});

describe('stable retry lines', () => {
  it('re-emits the first serialized line for a rebuilt record with a fresh timestamp', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/stable-retry.jsonl',
      port: harness.port,
    });
    const rebuilt = buildRetiredEekRecord({
      tenant: fixture.tenant,
      entity: fixture.record.entity,
      eek: fixture.record.eek,
      wrappedKey: fixture.record.wrappedKey,
      wrapping: fixture.record.wrapping,
      fields: fixture.record.fields,
      exportedAt: new Date('2027-01-01T00:00:00.000Z'),
    });
    expect(rebuilt.exportId).toBe(fixture.record.exportId);
    expect(rebuilt.exportedAt).not.toBe(fixture.record.exportedAt);

    await sink.write(fixture.record);
    await sink.write(rebuilt);
    await sink.flush();

    const line = retiredEekRecordLine(fixture.record);
    expect(harness.content()).toBe(line + line);
    await sink.close();
  });

  it('rejects a duplicate exportId with conflicting content', async () => {
    const fixture = await fullModeFixture();
    const { port } = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/conflicting-retry.jsonl',
      port,
    });
    await sink.write(fixture.record);
    const conflicting: YdbRetiredEekRecord = {
      ...fixture.record,
      fields: { secret: fixture.record.fields.secret },
    };
    const error = await sink.write(conflicting).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(fixture.record.exportId);
    expect(sink.recordsWritten).toBe(1);
    await sink.close();
  });

  it('rejects a non-finite or fractional retry cache size', async () => {
    const fixture = await fullModeFixture();
    void fixture;
    for (const retryCacheEntries of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      1.5,
    ]) {
      const { port } = fakePort();
      const error = await YdbJsonlRetiredEekSink.open({
        path: '/virtual/invalid-cache.jsonl',
        port,
        retryCacheEntries,
      }).then(
        () => undefined,
        (reason: unknown) => reason as Error & { code?: string },
      );
      expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
      expect(error?.message).toContain('retryCacheEntries');
    }
  });
});

describe('archival sink retry cache', () => {
  it('validates the record before reusing a cached output', async () => {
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
    const invalid = {
      ...fixture.record,
      accidentalPlaintext: SECRET_PLAINTEXT,
    } as unknown as YdbRetiredEekRecord;

    const error = await sink.write(invalid).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
    expect(delegate.records).toHaveLength(1);
  });

  it('rejects conflicting content for a cached exportId', async () => {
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
    const conflicting: YdbRetiredEekRecord = {
      ...fixture.record,
      fields: { secret: fixture.record.fields.secret },
    };
    await expect(sink.write(conflicting)).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
    expect(delegate.records).toHaveLength(1);
  });

  it('shares one rewrap between concurrent misses for one exportId', async () => {
    const fixture = await fullModeFixture();
    const recipient = new RandomizedRecipientMasterProvider();
    const delegate = new MemorySink();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, [fixture.master, recipient]),
      keyService: staticKeyAccess(markerKey()),
      master: recipient,
    });

    await Promise.all([sink.write(fixture.record), sink.write(fixture.record)]);

    expect(recipient.wrapCalls).toBe(1);
    expect(delegate.records).toHaveLength(2);
    expect(retiredEekRecordLine(delegate.records[0])).toBe(
      retiredEekRecordLine(delegate.records[1]),
    );
  });

  it('rejects a non-finite or fractional retry cache size', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    for (const retryCacheEntries of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      1.5,
    ]) {
      expect(
        () =>
          new YdbArchivalEscrowSink(new MemorySink(), {
            registry: providerRegistry(fixture.data, archivalMaster),
            keyService: staticKeyAccess(markerKey()),
            master: archivalMaster,
            retryCacheEntries,
          }),
      ).toThrow('retryCacheEntries');
    }
  });

  it('rebuilds typed delegate errors without their message or context', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const marker = `DELEGATE-${SECRET_PLAINTEXT}`;
    const delegate: YdbRetiredEekSink = {
      write() {
        return Promise.reject(
          new YdbEncryptionError(
            'ENCRYPTION_KEY_DISABLED',
            `delegate detail ${marker}`,
            { leaked: marker },
          ),
        );
      },
      flush() {
        return Promise.resolve();
      },
      close() {
        return Promise.resolve();
      },
    };
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
    });

    const error = await sink.write(fixture.record).then(
      () => undefined,
      (reason: unknown) =>
        reason as YdbEncryptionError & { context?: Record<string, unknown> },
    );
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(marker);
    expect(error?.message).not.toContain('delegate detail');
    expect(error?.context).toBeUndefined();
  });
});

describe('algorithm metadata shape', () => {
  it('accepts a string wrapping algorithmId and rejects an object', async () => {
    const fixture = await fullModeFixture();
    const wrapping = fixture.record.wrapping;
    const withString = {
      ...fixture.record,
      wrapping: { ...wrapping, algorithmId: 'acme.aes-256-gcm' },
    } as YdbRetiredEekRecord;
    expect(retiredEekRecordLine(withString)).toContain('acme.aes-256-gcm');

    const withObject = {
      ...fixture.record,
      wrapping: {
        ...wrapping,
        algorithmId: { plaintext: SECRET_PLAINTEXT },
      },
    } as unknown as YdbRetiredEekRecord;
    const error = (() => {
      try {
        retiredEekRecordLine(withObject);
        return undefined;
      } catch (reason) {
        return reason as Error & { code?: string };
      }
    })();
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
  });

  it('rejects the field-level algorithmId that A.16 does not define', async () => {
    const fixture = await fullModeFixture();
    const tampered = {
      ...fixture.record,
      fields: {
        secret: {
          ...fixture.record.fields.secret,
          algorithmId: SECRET_PLAINTEXT,
        },
      },
    } as unknown as YdbRetiredEekRecord;
    const error = (() => {
      try {
        retiredEekRecordLine(tampered);
        return undefined;
      } catch (reason) {
        return reason as Error & { code?: string };
      }
    })();
    expect(error?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(error?.message).not.toContain(SECRET_PLAINTEXT);
  });
});

/** Delegate whose write() blocks until released, exposing the pending window. */
function gatedMemorySink(): {
  sink: YdbRetiredEekSink & { records: YdbRetiredEekRecord[] };
  waitForPendingWrite(): Promise<void>;
  release(): void;
} {
  const records: YdbRetiredEekRecord[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  return {
    sink: {
      records,
      write: async (record) => {
        entered();
        await gate;
        records.push(record);
      },
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
    },
    waitForPendingWrite: () => enteredPromise,
    release: () => release(),
  };
}

describe('archival sink barriers', () => {
  function gatedKeyService(): {
    keyService: { unwrapEek(): Promise<Uint8Array> };
    release(): void;
  } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      keyService: {
        async unwrapEek() {
          await gate;
          return markerKey();
        },
      },
      release,
    };
  }

  it('defers flush until a pending rewrap reaches the delegate', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate = new MemorySink();
    const gate = gatedKeyService();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: gate.keyService,
      master: archivalMaster,
    });

    const write = sink.write(fixture.record);
    let flushedEarly = false;
    const flush = sink.flush().then(() => {
      flushedEarly = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(flushedEarly).toBe(false);
    expect(delegate.records).toHaveLength(0);
    expect(delegate.flushed).toBe(0);

    gate.release();
    await Promise.all([write, flush]);
    expect(delegate.records).toHaveLength(1);
    expect(delegate.flushed).toBe(1);
  });

  it('defers close until a pending rewrap reaches the delegate', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate = new MemorySink();
    const gate = gatedKeyService();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: gate.keyService,
      master: archivalMaster,
    });

    const write = sink.write(fixture.record);
    let closedEarly = false;
    const close = sink.close().then(() => {
      closedEarly = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closedEarly).toBe(false);
    expect(delegate.records).toHaveLength(0);
    expect(delegate.closed).toBe(0);

    gate.release();
    await Promise.all([write, close]);
    expect(delegate.records).toHaveLength(1);
    expect(delegate.closed).toBe(1);
  });

  it('fails flush when a preceding archival write failed', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate = new MemorySink();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: {
        unwrapEek: () =>
          Promise.reject(new Error(`rewrap failed ${SECRET_PLAINTEXT}`)),
      },
      master: archivalMaster,
    });

    const write = sink.write(fixture.record).then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    const flushError = await sink.flush().then(
      () => undefined,
      (reason: unknown) => reason as Error & { code?: string },
    );
    const writeError = await write;

    expect(writeError?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(writeError?.message).not.toContain(SECRET_PLAINTEXT);
    expect(flushError?.code).toBe('ENCRYPTION_ESCROW_WRITE_FAILED');
    expect(flushError?.message).not.toContain(SECRET_PLAINTEXT);
    expect(delegate.flushed).toBe(0);
  });

  it('uses the invocation exportId when the record is mutated during a pending write', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate = gatedMemorySink();
    const sink = new YdbArchivalEscrowSink(delegate.sink, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
      retryCacheEntries: 0,
    });
    const record: YdbRetiredEekRecord = { ...fixture.record };

    const write = sink.write(record);
    await delegate.waitForPendingWrite();
    record.exportId = 'v1:mutated-while-pending';
    delegate.release();
    await write;

    expect(delegate.sink.records).toHaveLength(1);
    expect(sink.retryCacheSize).toBe(0);
    expect(sink.trackedIdentityCount).toBe(0);
  });

  it('keeps the invocation identity tracked when caching is enabled', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const delegate = gatedMemorySink();
    const sink = new YdbArchivalEscrowSink(delegate.sink, {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: staticKeyAccess(markerKey()),
      master: archivalMaster,
      retryCacheEntries: 8,
    });
    const record: YdbRetiredEekRecord = { ...fixture.record };

    const write = sink.write(record);
    await delegate.waitForPendingWrite();
    record.exportId = 'v1:mutated-while-pending';
    delegate.release();
    await write;

    // The retained identity belongs to the original exportId, so a conflicting
    // duplicate under that id is still rejected.
    expect(sink.retryCacheSize).toBe(1);
    expect(sink.trackedIdentityCount).toBe(1);
    const conflicting: YdbRetiredEekRecord = {
      ...fixture.record,
      fields: { secret: fixture.record.fields.secret },
    };
    await expect(sink.write(conflicting)).rejects.toMatchObject({
      code: 'ENCRYPTION_ESCROW_WRITE_FAILED',
    });
  });
});

describe('bounded retry bookkeeping', () => {
  function sinkFor(
    fixture: Awaited<ReturnType<typeof fullModeFixture>>,
    retryCacheEntries: number,
  ): {
    sink: YdbArchivalEscrowSink;
    delegate: MemorySink;
    recipient: RandomizedRecipientMasterProvider;
  } {
    const recipient = new RandomizedRecipientMasterProvider();
    const delegate = new MemorySink();
    const sink = new YdbArchivalEscrowSink(delegate, {
      registry: providerRegistry(fixture.data, [fixture.master, recipient]),
      keyService: staticKeyAccess(markerKey()),
      master: recipient,
      retryCacheEntries,
    });
    return { sink, delegate, recipient };
  }

  it('does not retain identities when retry reuse is disabled', async () => {
    const fixture = await fullModeFixture();
    const { sink } = sinkFor(fixture, 0);
    const records = Array.from({ length: 25 }, (_, index) =>
      recordForIndex(fixture, index),
    );

    for (const record of records) await sink.write(record);

    expect(sink.retryCacheSize).toBe(0);
    expect(sink.trackedIdentityCount).toBe(0);
  });

  it('releases identities when a write fails', async () => {
    const fixture = await fullModeFixture();
    const archivalMaster = new AuthenticatedStubMasterKeyProvider(
      'acme.mek-archive:v1',
    );
    const sink = new YdbArchivalEscrowSink(new MemorySink(), {
      registry: providerRegistry(fixture.data, archivalMaster),
      keyService: {
        unwrapEek: () => Promise.reject(new Error('rewrap failed')),
      },
      master: archivalMaster,
      retryCacheEntries: 0,
    });

    await sink.write(fixture.record).catch(() => undefined);

    expect(sink.trackedIdentityCount).toBe(0);
    expect(sink.retryCacheSize).toBe(0);
  });

  it('bounds tracked identities by the retry cache and releases evicted ones', async () => {
    const fixture = await fullModeFixture();
    const { sink } = sinkFor(fixture, 2);
    const records = Array.from({ length: 5 }, (_, index) =>
      recordForIndex(fixture, index),
    );

    for (const record of records) await sink.write(record);

    expect(sink.retryCacheSize).toBe(2);
    expect(sink.trackedIdentityCount).toBe(2);
  });

  it('keeps identity, exact-wrap and retry keys distinct', async () => {
    const { retiredEekExactKey, retiredEekIdentityKey, retiredEekRetryKey } =
      await import('../src/encryption/escrow/jsonl-sink.js');
    const fixture = await fullModeFixture();
    const variant: YdbRetiredEekRecord = {
      ...fixture.record,
      wrappedKey: encodeBase64(
        new Uint8Array(fixture.wrappedKey.length).fill(7),
      ),
      exportedAt: new Date('2027-02-02T00:00:00.000Z').toISOString(),
    };

    // Identity and timestamp are excluded from all three keys.
    expect(retiredEekIdentityKey(variant)).toBe(
      retiredEekIdentityKey(fixture.record),
    );
    // Exact wrap and retry keys change with the wrap.
    expect(retiredEekExactKey(variant)).not.toBe(
      retiredEekExactKey(fixture.record),
    );
    expect(retiredEekRetryKey(variant)).not.toBe(
      retiredEekRetryKey(fixture.record),
    );
    // A retry of the same attempt keeps both reuse keys stable.
    const retried = {
      ...fixture.record,
      exportedAt: new Date('2027-03-03T00:00:00.000Z').toISOString(),
    };
    expect(retiredEekRetryKey(retried)).toBe(
      retiredEekRetryKey(fixture.record),
    );
  });

  it('writes a new line for the same identity with a different wrap', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/distinct-wrap.jsonl',
      port: harness.port,
    });
    const variant: YdbRetiredEekRecord = {
      ...fixture.record,
      wrappedKey: encodeBase64(
        new Uint8Array(fixture.wrappedKey.length).fill(7),
      ),
    };
    await sink.write(fixture.record);
    await sink.write(variant);
    await sink.flush();

    const lines = harness.content().trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toBe(lines[1]);
    await sink.close();
  });

  it('rewraps the same identity again when its wrap differs', async () => {
    const fixture = await fullModeFixture();
    const { sink, delegate, recipient } = sinkFor(fixture, 8);
    const variant: YdbRetiredEekRecord = {
      ...fixture.record,
      wrappedKey: encodeBase64(
        new Uint8Array(fixture.wrappedKey.length).fill(7),
      ),
    };

    await sink.write(fixture.record);
    await sink.write(variant);

    expect(recipient.wrapCalls).toBe(2);
    expect(delegate.records).toHaveLength(2);
    expect(delegate.records[0].wrappedKey).not.toBe(
      delegate.records[1].wrappedKey,
    );
  });
});

describe('file sink retry lines', () => {
  it('caches every wrap variant so a repeated variant is byte-identical', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/wrap-variants.jsonl',
      port: harness.port,
    });
    const recordB: YdbRetiredEekRecord = {
      ...fixture.record,
      wrappedKey: encodeBase64(
        new Uint8Array(fixture.wrappedKey.length).fill(9),
      ),
    };
    const retryB: YdbRetiredEekRecord = {
      ...recordB,
      exportedAt: new Date('2027-04-04T00:00:00.000Z').toISOString(),
    };

    await sink.write(fixture.record);
    await sink.write(recordB);
    await sink.write(retryB);
    await sink.flush();

    const lines = harness.content().trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).not.toBe(lines[1]);
    // The second wrap keeps its own line: a later retry re-emits it exactly.
    expect(lines[2]).toBe(lines[1]);
    expect(sink.retryCacheSize).toBe(2);
    expect(sink.trackedIdentityCount).toBe(1);
    await sink.close();
  });

  it('keeps variant lines bounded by the retry cache size', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/wrap-variants-bounded.jsonl',
      port: harness.port,
      retryCacheEntries: 1,
    });
    const recordB: YdbRetiredEekRecord = {
      ...fixture.record,
      wrappedKey: encodeBase64(
        new Uint8Array(fixture.wrappedKey.length).fill(9),
      ),
    };

    await sink.write(fixture.record);
    await sink.write(recordB);
    await sink.flush();

    // Only the newest variant is retained; the identity stays indexed once.
    expect(sink.retryCacheSize).toBe(1);
    expect(sink.trackedIdentityCount).toBe(1);
    const lines = harness.content().trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    await sink.close();
  });
});

describe('file sink retry bookkeeping bounds', () => {
  it('retains no identities when line reuse is disabled', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/no-line-cache.jsonl',
      port: harness.port,
      retryCacheEntries: 0,
    });

    for (let index = 0; index < 10; index += 1) {
      await sink.write(recordForIndex(fixture, index));
    }
    await sink.flush();

    expect(sink.retryCacheSize).toBe(0);
    expect(sink.trackedIdentityCount).toBe(0);
    await sink.close();
  });

  it('bounds the identity index by the line cache and releases evicted exports', async () => {
    const fixture = await fullModeFixture();
    const harness = offsetPort(0);
    const sink = await YdbJsonlRetiredEekSink.open({
      path: '/virtual/bounded-identities.jsonl',
      port: harness.port,
      retryCacheEntries: 2,
    });

    for (let index = 0; index < 6; index += 1) {
      await sink.write(recordForIndex(fixture, index));
    }
    await sink.flush();

    expect(sink.retryCacheSize).toBe(2);
    expect(sink.trackedIdentityCount).toBe(2);
    await sink.close();
  });
});
