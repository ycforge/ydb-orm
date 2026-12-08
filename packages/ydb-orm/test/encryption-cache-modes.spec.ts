import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  InMemoryQueryCache,
  YdbBaseEntity,
  YdbCache,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  configureEntities,
  type Uuid,
} from '../src/index.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  AuthenticatedStubDataCryptoProvider,
  AuthenticatedStubMasterKeyProvider,
  StubBlindIndexProvider,
} from './helpers/envelope-providers.js';
import type {
  YdbDataDecryptRequest,
  YdbDataEncryptRequest,
  YdbDataEncryptResult,
} from '../src/index.js';

/**
 * WS3b2 cache mode matrix (spec §14.2, contract O/G.3, §26.11).
 *
 * Every new mode and the legacy path are checked for: miss caches ciphertext,
 * hit decrypts a clone with `Uint8Array`, a hit issues zero SQL, lazy and
 * non-lazy fields behave identically, and corrupt entries fail
 * `ENCRYPTION_CACHE_INVALID`.
 */

@YdbTenantEntity({ name: 'cm-org', keysTable: 'cm_org_tenant_keys' })
@YdbEntity('cm_orgs')
class CmOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('cm_full')
@YdbCache(60_000)
class CmFull extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => CmOrg)
  declare organization: CmOrg;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  declare hidden: string;
}

@YdbEntity('cm_tenant')
@YdbCache(60_000)
class CmTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbTenant(() => CmOrg)
  declare organization: CmOrg;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  declare hidden: string;
}

@YdbEntity('cm_entity')
@YdbCache(60_000)
class CmEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  declare hidden: string;
}

@YdbEntity('cm_legacy')
@YdbCache(60_000)
class CmLegacy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;

  @YdbEncrypted({ lazy: true, blindIndex: false })
  declare hidden: string;
}

const ORG_ID = '0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55';
const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
const VERSION_SELECT = /SELECT `key_version`, tek_id, status, wrapped_key/;

type Db = ReturnType<typeof createScriptedExecutor>;

/** Records the exact ciphertext type handed to the provider. */
class RecordingDataCryptoProvider extends AuthenticatedStubDataCryptoProvider {
  readonly decryptArguments: unknown[] = [];
  readonly encryptArguments: unknown[] = [];

  override encrypt(
    request: YdbDataEncryptRequest,
  ): Promise<YdbDataEncryptResult> {
    this.encryptArguments.push(request.plaintext);
    return super.encrypt(request);
  }

  override decrypt(request: YdbDataDecryptRequest): Promise<string> {
    this.decryptArguments.push(request.ciphertext);
    return super.decrypt(request);
  }
}

class RecordingLegacyProvider {
  readonly decryptArguments: unknown[] = [];

  encrypt(plaintext: string): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode(`legacy:${plaintext}`));
  }

  decrypt(ciphertext: Uint8Array): Promise<string> {
    this.decryptArguments.push(ciphertext);
    if (!(ciphertext instanceof Uint8Array)) {
      throw new Error(`legacy decrypt got ${typeof ciphertext}`);
    }
    const text = new TextDecoder().decode(ciphertext);
    if (!text.startsWith('legacy:')) throw new Error('bad legacy ciphertext');
    return Promise.resolve(text.slice('legacy:'.length));
  }
}

interface EnvelopeContext {
  data: RecordingDataCryptoProvider;
}

function configureEnvelope(
  db: Db,
  mode: 'full' | 'per-tenant' | 'per-entity',
  entity: any,
  cache: InMemoryQueryCache,
): EnvelopeContext {
  const data = new RecordingDataCryptoProvider(`acme.data-cm-${mode}:v1`);
  const master = new AuthenticatedStubMasterKeyProvider(
    `acme.mek-cm-${mode}:v1`,
  );
  const blindIndex = new StubBlindIndexProvider(`acme.bi-cm-${mode}:v1`);
  configureEntities([CmOrg, entity], {
    executor: db.executor,
    cache: { provider: cache },
    encryption: {
      mode,
      master: { readProviders: [master], writeProvider: master },
      data: { readProviders: [data], writeProvider: data },
      blindIndex: { readProviders: [blindIndex], writeProvider: blindIndex },
      ...(mode === 'per-entity' ? { legacy: { readFallback: false } } : {}),
    },
  });
  return { data };
}

function configureLegacy(
  db: Db,
  entity: any,
  cache: InMemoryQueryCache,
): RecordingLegacyProvider {
  const provider = new RecordingLegacyProvider();
  configureEntities([entity], {
    executor: db.executor,
    encryptionProvider: provider,
    cache: { provider: cache },
  });
  return provider;
}

function rawParam<T = unknown>(
  call: { params: Record<string, unknown> },
  name: string,
): T {
  const value = call.params[name] as {
    value?: unknown;
    item?: unknown;
    low128?: unknown;
  };
  if (value !== null && typeof value === 'object') {
    if ('low128' in value) {
      return (value as { toString(): string }).toString() as T;
    }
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

function versionFromInsert(call: { params: Record<string, unknown> }) {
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

interface SeededRow {
  row: Record<string, any>;
  version?: Record<string, any>;
}

async function seed(
  db: Db,
  entity: any,
  mode: 'full' | 'per-tenant' | 'per-entity' | 'legacy',
  table: string,
  secret = 'cache-secret',
  hidden = 'cache-hidden',
): Promise<SeededRow> {
  const tenantBound = mode === 'full' || mode === 'per-tenant';
  if (tenantBound) {
    db.expect(STATE_SELECT).returnsRows();
    db.expect(/INSERT INTO `cm_org_tenant_keys`/)
      .inTransaction()
      .returnsRows();
  }
  const writePattern =
    mode === 'legacy'
      ? new RegExp(`UPSERT INTO \`${table}\``)
      : new RegExp(`INSERT INTO \`${table}\``);
  const insert = tenantBound
    ? db.expect(writePattern).inTransaction()
    : db.expect(writePattern).outsideTransaction();
  insert.returnsRows();

  const instance = new entity();
  if (mode !== 'legacy' && mode !== 'per-entity') {
    instance.organization = { id: ORG_ID } as CmOrg;
  }
  instance.secret = secret;
  instance.hidden = hidden;
  await entity.save(instance);
  db.assertComplete();

  const keyInsert = tenantBound
    ? db.calls.find((call) =>
        call.sql.includes('INSERT INTO `cm_org_tenant_keys`'),
      )!
    : undefined;
  const dataInsert = db.calls
    .filter(
      (call) =>
        call.sql.includes(`INSERT INTO \`${table}\``) ||
        call.sql.includes(`UPSERT INTO \`${table}\``),
    )
    .at(-1)!;
  return {
    row: {
      ...rowFromCall(dataInsert),
      uuid: instance.uuid,
      ...(tenantBound ? { organizationId: ORG_ID } : {}),
    },
    ...(keyInsert ? { version: versionFromInsert(keyInsert) } : {}),
  };
}

function cacheEntries(
  cache: InMemoryQueryCache,
): Map<string, { value: unknown }> {
  return (cache as unknown as { entries: Map<string, { value: unknown }> })
    .entries;
}

function entryForRow(
  cache: InMemoryQueryCache,
  uuid: string,
): { value: unknown } | undefined {
  for (const entry of cacheEntries(cache).values()) {
    if (
      (entry.value as Record<string, unknown>[]).some(
        (row) => row.uuid === uuid,
      )
    ) {
      return entry;
    }
  }
  return undefined;
}

function rowsOf(entry: { value: unknown }): Record<string, unknown>[] {
  return entry.value as Record<string, unknown>[];
}

async function runModeMatrix(args: {
  db: Db;
  cache: InMemoryQueryCache;
  entity: any;
  mode: 'full' | 'per-tenant' | 'per-entity' | 'legacy';
  table: string;
  data?: RecordingDataCryptoProvider;
  legacy?: RecordingLegacyProvider;
}): Promise<void> {
  const { db, cache, entity, mode, table } = args;
  const seeded = await seed(
    db,
    entity,
    mode,
    table,
    'value-secret',
    'value-hidden',
  );

  // Miss: one query (+ exact key resolution for envelope modes).
  db.expect(new RegExp(`SELECT .* FROM \`${table}\``)).returnsRows({
    ...seeded.row,
  });
  if (seeded.version) {
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
  }
  const miss = await entity.find({ uuid: seeded.row.uuid });
  db.assertComplete();
  expect(miss?.secret).toBe('value-secret');
  expect(miss?.hidden).toBeInstanceOf(Uint8Array);

  const entry = entryForRow(cache, seeded.row.uuid);
  expect(entry).toBeDefined();
  const cachedRow = rowsOf(entry!)[0];
  expect(cachedRow.secret).toBeInstanceOf(Uint8Array);
  expect(cachedRow.hidden).toBeInstanceOf(Uint8Array);
  expect(Object.values(cachedRow)).not.toContain('value-secret');
  expect(Object.values(cachedRow)).not.toContain('value-hidden');

  // Hit: no data-row SELECT is re-issued, decrypt receives Uint8Array. Key
  // material resolution (an exact TEK read) is not a data query and may still
  // hit the key table; legacy/per-entity perform no SQL at all.
  const rowSelectsBefore = db.calls.filter((call) =>
    call.sql.includes(`FROM \`${table}\``),
  ).length;
  args.data?.decryptArguments.splice(0);
  args.legacy?.decryptArguments.splice(0);
  if (seeded.version) {
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
  }
  const hit = await entity.find({ uuid: seeded.row.uuid });
  db.assertComplete();
  expect(
    db.calls.filter((call) => call.sql.includes(`FROM \`${table}\``)).length,
  ).toBe(rowSelectsBefore);
  expect(hit?.secret).toBe('value-secret');
  expect(hit?.hidden).toBeInstanceOf(Uint8Array);
  const decrypts = [
    ...(args.data?.decryptArguments ?? []),
    ...(args.legacy?.decryptArguments ?? []),
  ];
  expect(decrypts.length).toBeGreaterThan(0);
  for (const ciphertext of decrypts) {
    expect(ciphertext).toBeInstanceOf(Uint8Array);
  }
  expect(cache.stats().hits).toBe(1);

  // Lazy field on a hit decrypts the cached ciphertext (still no SQL miss).
  if (seeded.version) {
    db.expect(VERSION_SELECT).returnsRows(seeded.version);
  }
  await hit!.decryptField('hidden');
  db.assertComplete();
  expect((hit as unknown as Record<string, unknown>).hidden).toBe(
    'value-hidden',
  );

  // Corrupt entry: plaintext secret must fail at the cache boundary.
  entryForRow(cache, seeded.row.uuid)!.value = [
    {
      ...seeded.row,
      secret: 'plaintext-leak',
    },
  ];
  await expect(entity.find({ uuid: seeded.row.uuid })).rejects.toMatchObject({
    code: 'ENCRYPTION_CACHE_INVALID',
  });
  db.assertComplete();
}

describe('WS3b2 cache mode matrix', () => {
  it('full mode: non-lazy and lazy miss→hit keep raw ciphertext', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    const context = configureEnvelope(db, 'full', CmFull, cache);
    await runModeMatrix({
      db,
      cache,
      entity: CmFull,
      mode: 'full',
      table: 'cm_full',
      data: context.data,
    });
  });

  it('per-tenant mode: non-lazy and lazy miss→hit keep raw ciphertext', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    const context = configureEnvelope(db, 'per-tenant', CmTenant, cache);
    await runModeMatrix({
      db,
      cache,
      entity: CmTenant,
      mode: 'per-tenant',
      table: 'cm_tenant',
      data: context.data,
    });
  });

  it('per-entity mode: non-lazy and lazy miss→hit keep raw ciphertext', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    const context = configureEnvelope(db, 'per-entity', CmEntity, cache);
    await runModeMatrix({
      db,
      cache,
      entity: CmEntity,
      mode: 'per-entity',
      table: 'cm_entity',
      data: context.data,
    });
  });

  it('legacy mode: non-lazy and lazy miss→hit keep raw ciphertext', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    const provider = configureLegacy(db, CmLegacy, cache);
    await runModeMatrix({
      db,
      cache,
      entity: CmLegacy,
      mode: 'legacy',
      table: 'cm_legacy',
      legacy: provider,
    });
  });

  it('fails ENCRYPTION_CACHE_INVALID when a hit has a null binding value', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEnvelope(db, 'full', CmFull, cache);
    const seeded = await seed(db, CmFull, 'full', 'cm_full');

    db.expect(/SELECT .* FROM `cm_full`/).returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).returnsRows(seeded.version!);
    await CmFull.find({ uuid: seeded.row.uuid });
    db.assertComplete();

    entryForRow(cache, seeded.row.uuid)!.value = [
      { ...seeded.row, organizationId: null },
    ];
    await expect(CmFull.find({ uuid: seeded.row.uuid })).rejects.toMatchObject({
      code: 'ENCRYPTION_CACHE_INVALID',
    });
    db.assertComplete();
  });

  it('fails ENCRYPTION_CACHE_INVALID when the cached primary key is null', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEnvelope(db, 'full', CmFull, cache);
    const seeded = await seed(db, CmFull, 'full', 'cm_full');

    db.expect(/SELECT .* FROM `cm_full`/).returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).returnsRows(seeded.version!);
    await CmFull.find({ uuid: seeded.row.uuid });
    db.assertComplete();

    entryForRow(cache, seeded.row.uuid)!.value = [
      { ...seeded.row, uuid: null },
    ];
    await expect(CmFull.find({ uuid: seeded.row.uuid })).rejects.toMatchObject({
      code: 'ENCRYPTION_CACHE_INVALID',
    });
    db.assertComplete();
  });

  it('fails ENCRYPTION_CACHE_INVALID when a hit lacks binding columns', async () => {
    const db = createScriptedExecutor();
    const cache = new InMemoryQueryCache();
    configureEnvelope(db, 'full', CmFull, cache);
    const seeded = await seed(db, CmFull, 'full', 'cm_full');

    db.expect(/SELECT .* FROM `cm_full`/).returnsRows({ ...seeded.row });
    db.expect(VERSION_SELECT).returnsRows(seeded.version!);
    await CmFull.find({ uuid: seeded.row.uuid });
    db.assertComplete();

    entryForRow(cache, seeded.row.uuid)!.value = [
      { uuid: seeded.row.uuid, secret: seeded.row.secret },
    ];
    await expect(CmFull.find({ uuid: seeded.row.uuid })).rejects.toMatchObject({
      code: 'ENCRYPTION_CACHE_INVALID',
    });
    db.assertComplete();
  });
});
