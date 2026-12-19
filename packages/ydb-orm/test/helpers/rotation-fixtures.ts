import 'reflect-metadata';
import {
  ENVELOPE_FORMAT,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantKey,
  encodeBase64,
  encodeEnvelope,
  type Uuid,
  type YdbEncryptionStrategyContext,
  type YdbEnvelopeEek,
  type YdbEnvelopeFieldEntry,
  type YdbEnvelopeV1,
  type YdbTenantKeyReference,
} from '../../src/index.js';
import { createEncryptionRotationStrategies } from '../../src/encryption/rotate/rotation-strategies.js';
import type { YdbEncryptionRotationStrategies } from '../../src/index.js';
import type {
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './envelope-providers.js';
import {
  ManagerDocument,
  ManagerLocalOrg,
  ManagerOrgTenant,
  ORG_ID,
  ORG_PK,
  createManagerHarness,
  type ManagerHarness,
} from './encryption-manager-harness.js';
import type { ScriptedMockExecutor } from './ydb-mock.js';

/**
 * Rotation strategy fixtures: a per-tenant keyspace companion of
 * `ManagerDocument`, deterministic full/per-tenant row builders and helpers to
 * run built-in strategies against the manager harness wiring.
 */

@YdbEncryption({ mode: 'per-tenant' })
@YdbEntity('mgr_tenant_documents')
export class ManagerTenantDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => ManagerOrgTenant, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare lazySecret: string;
}

export const ROTATION_PROVIDER_ID = 'acme.data-mgr:v1';
export const ROTATION_MEK_PROVIDER_ID = 'acme.mek-mgr:v1';
export const KEY_FORMAT_ID = 'ycforge.stub-raw-256:v1';
export const DOC_A = '5e9d0693-5aa5-4c21-a511-b4de4cf20960';
export const DOC_B = '6f1e9a44-1bb6-4f2e-8c7a-0c2d3e4f5a6b';

export const STATE_SELECT = /SELECT tek_id, current_version, latest_version/;
export const VERSION_SELECT =
  /SELECT `key_version`, tek_id, status, wrapped_key/;
export const VERSION_META_SELECT =
  /SELECT `key_version`, tek_id, status, data_provider_id, key_format_id/;
export const KEYS_INSERT = /INSERT INTO `mgr_org_tenant_keys`/;
export const STATE_UPDATE =
  /UPDATE `mgr_org_tenant_keys` SET current_version = \$new_version/;

export interface RotationHarness extends ManagerHarness {
  strategies: YdbEncryptionRotationStrategies;
  context: YdbEncryptionStrategyContext;
}

export function createRotationHarness(options: {
  db: ScriptedMockExecutor;
  entities?: readonly (typeof YdbBaseEntity)[];
  prefix?: string;
  additionalMasters?: readonly import('../../src/index.js').YdbMasterKeyProvider[];
  managerOptions?: import('../../src/index.js').YdbEncryptionManagerOptions;
}): RotationHarness {
  const harness = createManagerHarness({
    db: options.db,
    entities: options.entities ?? [ManagerDocument, ManagerLocalOrg],
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    ...(options.additionalMasters !== undefined
      ? { additionalMasters: options.additionalMasters }
      : {}),
    ...(options.managerOptions !== undefined
      ? { managerOptions: options.managerOptions }
      : {}),
  });
  return {
    ...harness,
    strategies: createEncryptionRotationStrategies(),
    context: {
      executor: options.db.executor,
      runtime: harness.runtime,
      entities: options.entities ?? [ManagerDocument, ManagerLocalOrg],
      keyStore: harness.keyStore,
      keyService: harness.keyService,
      jobStore: harness.jobStore,
      ...(options.managerOptions?.escrow !== undefined
        ? { defaultEscrow: options.managerOptions.escrow }
        : {}),
    },
  };
}

/** Provider doubles of the harness (`stubEncryptionStack('mgr')`). */
export interface RotationProviders {
  data: StubDataCryptoProvider;
  master: StubMasterKeyProvider;
}

export function providersOf(harness: RotationHarness): RotationProviders {
  return { data: harness.stack.data, master: harness.stack.master };
}

/** Recommendation check: the harness key service is the shared instance. */
export function keyRef(
  tekId: string,
  tekVersion: string,
  tenantName = 'mgr-org',
  tenantPk = ORG_PK,
): YdbTenantKeyReference {
  return {
    providerId: ROTATION_PROVIDER_ID,
    tenantName,
    tenantPrimaryKeyValue: tenantPk,
    tekId,
    tekVersion,
  };
}

export function tenantPk(id = ORG_ID): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', id]]]);
}

export function documentPk(id = DOC_A): string {
  return JSON.stringify(['pk:v1', [['id', 'Uuid', id]]]);
}

export function stateRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: ORG_ID,
    key_version: 0n,
    tek_id: 'tek-1',
    current_version: 1n,
    latest_version: 1n,
    created_at: new Date('2026-12-08T00:00:00.000Z'),
    updated_at: new Date('2026-12-08T00:00:00.000Z'),
    ...overrides,
  };
}

/** Deterministic TEK version row whose wrapped bytes unwrap with the stub. */
export function tekVersionRow(input: {
  master: StubMasterKeyProvider;
  version: string;
  tekId?: string;
  material?: Uint8Array;
  tekVersionId?: string;
  status?: 'enabled' | 'disabled';
  mekProviderId?: string;
  mekId?: string;
  mekVersion?: string;
}): { row: Record<string, unknown>; material: Uint8Array } {
  const material = input.material ?? markerMaterial(`tek-${input.version}`);
  const wrapped = masterWrap(input.master, material);
  return {
    material,
    row: {
      id: ORG_ID,
      key_version: BigInt(input.version),
      tek_id: input.tekId ?? 'tek-1',
      status: input.status ?? 'enabled',
      wrapped_key: wrapped,
      mek_provider_id: input.mekProviderId ?? ROTATION_MEK_PROVIDER_ID,
      mek_id: input.mekId ?? 'mek-1',
      mek_version: input.mekVersion ?? '1',
      data_provider_id: ROTATION_PROVIDER_ID,
      key_format_id: KEY_FORMAT_ID,
      wrap_algorithm_id: 'stub.master',
      created_at: new Date('2026-12-08T00:00:00.000Z'),
      disabled_at: null,
    },
  };
}

function markerMaterial(seed: string): Uint8Array {
  const bytes = new Uint8Array(32);
  const text = Buffer.from(seed, 'utf8');
  bytes.set(text.slice(0, 32), 0);
  return bytes;
}

/** Simulates the master provider tag used by `StubMasterKeyProvider`. */
function masterWrap(
  master: StubMasterKeyProvider,
  material: Uint8Array,
): Uint8Array {
  return wrapWithTag(`stub:master:${master.providerId}:`, material);
}

function wrapWithTag(tag: string, material: Uint8Array): Uint8Array {
  const prefix = Buffer.from(tag, 'utf8');
  const out = new Uint8Array(prefix.length + material.length);
  out.set(prefix, 0);
  out.set(material, prefix.length);
  return out;
}

/** Stub data-provider ciphertext tagged exactly as the provider decrypts. */
export async function stubCiphertext(
  data: StubDataCryptoProvider,
  plaintext: string,
): Promise<Uint8Array> {
  const result = await data.encrypt({
    plaintext,
    keyMaterial: new Uint8Array(32),
    key: { kind: 'eek', eek: fakeEekRef() },
    aad: 'fixture',
    context: {
      entityName: 'ManagerDocument',
      tableName: 'mgr_documents',
      fieldName: 'secret',
    },
  });
  return result.ciphertext;
}

function fakeEekRef() {
  return {
    providerId: ROTATION_PROVIDER_ID,
    entityName: 'ManagerDocument',
    tableName: 'mgr_documents',
    primaryKeyValue: documentPk(),
    eekId: 'eek-1',
    eekVersion: '1',
  };
}

export interface FullRowFixture {
  row: Record<string, unknown>;
  envelope: YdbEnvelopeV1;
  eekId: string;
  eekVersion: string;
  ciphertext: Record<string, Uint8Array>;
  plaintext: Record<string, string>;
}

/** Full-mode row of `ManagerDocument` with a TEK-wrapped EEK. */
export async function fullRow(input: {
  data: StubDataCryptoProvider;
  tekVersion?: string;
  tekId?: string;
  eekId?: string;
  eekVersion?: string;
  docId?: string;
  secret?: string;
  lazySecret?: string;
  orgId?: string;
}): Promise<FullRowFixture> {
  const docId = input.docId ?? DOC_A;
  const orgId = input.orgId ?? ORG_ID;
  const pk = documentPk(docId);
  const tenant = { name: 'mgr-org', primaryKeyValue: tenantPk(orgId) };
  const eekId = input.eekId ?? 'eek-1';
  const eekVersion = input.eekVersion ?? '1';
  const tekRef = keyRef(
    input.tekId ?? 'tek-1',
    input.tekVersion ?? '1',
    tenant.name,
    tenant.primaryKeyValue,
  );
  const plaintext = {
    secret: input.secret ?? 'card 4111 1111 1111 1111',
    lazySecret: input.lazySecret ?? 'lazy-secret-value',
  };
  const eekMaterial = markerMaterial(`eek-${eekId}-${eekVersion}`);
  const wrapped = await input.data.wrapKey({
    keyMaterial: eekMaterial,
    purpose: 'eek',
    eek: { eekId, eekVersion },
    parentTek: tekRef,
    parentTekMaterial: new Uint8Array(32),
    tenant,
    entity: {
      entityName: 'ManagerDocument',
      tableName: 'mgr_documents',
      primaryKeyValue: pk,
    },
    keyFormatId: KEY_FORMAT_ID,
    aad: 'fixture',
  });
  const eek: YdbEnvelopeEek = {
    id: eekId,
    version: eekVersion,
    keyFormatId: KEY_FORMAT_ID,
    wrappedKey: encodeBase64(wrapped.wrappedKey),
    wrapping: { kind: 'tek', reference: tekRef },
  };
  const fields: Record<string, YdbEnvelopeFieldEntry> = {};
  const ciphertext: Record<string, Uint8Array> = {};
  for (const [field, value] of Object.entries(plaintext)) {
    const result = await input.data.encrypt({
      plaintext: value,
      keyMaterial: eekMaterial,
      key: { kind: 'eek', eek: { ...fakeEekRef(), eekId, eekVersion } },
      aad: 'fixture',
      context: {
        entityName: 'ManagerDocument',
        tableName: 'mgr_documents',
        fieldName: field,
      },
    });
    ciphertext[field] = result.ciphertext;
    fields[field] = {
      providerId: ROTATION_PROVIDER_ID,
      key: { kind: 'eek', eekId, eekVersion },
    };
  }
  const envelope: YdbEnvelopeV1 = {
    format: ENVELOPE_FORMAT,
    mode: 'full',
    tenant,
    eek,
    fields,
  };
  return {
    row: {
      id: docId,
      orgId,
      secret: ciphertext.secret,
      lazySecret: ciphertext.lazySecret,
      _ydb_enc_scheme: 'full',
      _ydb_envelope: encodeEnvelope(envelope),
    },
    envelope,
    eekId,
    eekVersion,
    ciphertext,
    plaintext,
  };
}

/** Per-tenant row of `ManagerTenantDocument` encrypted directly by the TEK. */
export async function perTenantRow(input: {
  data: StubDataCryptoProvider;
  tekVersion?: string;
  tekId?: string;
  docId?: string;
  secret?: string;
  lazySecret?: string;
  orgId?: string;
}): Promise<{
  row: Record<string, unknown>;
  envelope: YdbEnvelopeV1;
  ciphertext: Record<string, Uint8Array>;
  plaintext: Record<string, string>;
}> {
  const docId = input.docId ?? DOC_A;
  const orgId = input.orgId ?? ORG_ID;
  const tenant = { name: 'mgr-org', primaryKeyValue: tenantPk(orgId) };
  const tekRef = keyRef(
    input.tekId ?? 'tek-1',
    input.tekVersion ?? '1',
    tenant.name,
    tenant.primaryKeyValue,
  );
  const plaintext = {
    secret: input.secret ?? 'per-tenant-secret',
    lazySecret: input.lazySecret ?? 'per-tenant-lazy',
  };
  const fields: Record<string, YdbEnvelopeFieldEntry> = {};
  const ciphertext: Record<string, Uint8Array> = {};
  for (const [field, value] of Object.entries(plaintext)) {
    const result = await input.data.encrypt({
      plaintext: value,
      keyMaterial: new Uint8Array(32),
      key: { kind: 'tek', tek: tekRef },
      aad: 'fixture',
      context: {
        entityName: 'ManagerTenantDocument',
        tableName: 'mgr_tenant_documents',
        fieldName: field,
      },
    });
    ciphertext[field] = result.ciphertext;
    fields[field] = {
      providerId: ROTATION_PROVIDER_ID,
      key: { kind: 'tek', reference: tekRef },
    };
  }
  const envelope: YdbEnvelopeV1 = {
    format: ENVELOPE_FORMAT,
    mode: 'per-tenant',
    tenant,
    fields,
  };
  return {
    row: {
      id: docId,
      orgId,
      secret: ciphertext.secret,
      lazySecret: ciphertext.lazySecret,
      _ydb_enc_scheme: 'per-tenant',
      _ydb_envelope: encodeEnvelope(envelope),
    },
    envelope,
    ciphertext,
    plaintext,
  };
}

/**
 * Performs one `prepareJob` inside its registration transaction (the manager
 * contract): the captured INSERT/UPDATE parameter values seed later reads.
 */
export async function prepareInTransaction<T>(
  db: ScriptedMockExecutor,
  fn: (trx: import('../../src/core/interfaces.js').YdbExecutor) => Promise<T>,
): Promise<T> {
  return db.transaction({ isolation: 'serializableReadWrite' }).execute(fn);
}

/** Decodes one recorded call parameter into its JS value. */
export function rawParam<T = unknown>(
  call: { params: Record<string, unknown> },
  name: string,
): T {
  const value = call.params[name] as {
    value?: unknown;
    item?: unknown;
    toJs?: () => unknown;
  };
  if (value !== null && typeof value === 'object') {
    if ('low128' in value && 'high128' in value) {
      return (value as { toString(): string }).toString() as T;
    }
    if (typeof value.toJs === 'function') return value.toJs() as T;
    if ('value' in value) return value.value as T;
    if ('item' in value) return value.item as T;
  }
  return value as T;
}

/** Decodes the row of an `INSERT ... (columns) VALUES (...)`. */
export function insertRow(call: {
  sql: string;
  params: Record<string, unknown>;
}): Record<string, any> {
  const match = /INSERT INTO `[^`]+` \((.*?)\) VALUES \((.*?)\)/s.exec(
    call.sql,
  );
  if (!match) return {};
  const columns = match[1]
    .split(', ')
    .map((column) => column.replace(/`/g, ''));
  const names = match[2].split(', ').map((name) => name.replace(/^\$/, ''));
  const row: Record<string, any> = {};
  columns.forEach((column, index) => {
    row[column] = rawParam(call, names[index]);
  });
  return row;
}

/** Builds the target_ref the manager persists for a rotateTek job. */
export function rotateTekTargetRef(input: {
  strategy: 'rewrap-eek' | 'reencrypt-data';
  mode: 'full' | 'per-tenant';
  tekId: string;
  tekVersion: string;
  tenantPk?: string;
  keyspace?: string;
}): string {
  return JSON.stringify({
    keyspace: input.keyspace ?? 'mgr-org',
    mode: input.mode,
    strategy: input.strategy,
    tekId: input.tekId,
    tekVersion: input.tekVersion,
    minTekVersion: input.tekVersion,
    tenant: {
      name: input.keyspace ?? 'mgr-org',
      primaryKeyValue: input.tenantPk ?? ORG_PK,
    },
  });
}

/** Decoded job row (the shape handlers receive), not the raw DB row. */
export function decodedJob(input: {
  strategy?: 'rewrap-eek' | 'reencrypt-data';
  mode?: 'full' | 'per-tenant' | 'per-entity';
  tekVersion?: string;
  jobId?: string;
  kind?: 'rotateTek' | 'rewrapMek' | 'rotateEek' | 'moveTenant';
  keyspace?: string;
  targetRef?: Record<string, unknown>;
  extraTarget?: Record<string, unknown>;
  fencingToken?: string;
  checkpoint?: string;
  manifest?: Record<string, unknown>;
  tableName?: string;
  entityName?: string;
}): import('../../src/encryption/jobs/job-store.js').YdbEncryptionJobRow {
  const target =
    input.targetRef ??
    (input.kind === undefined || input.kind === 'rotateTek'
      ? {
          keyspace: input.keyspace ?? 'mgr-org',
          mode: input.mode ?? 'full',
          strategy: input.strategy ?? 'reencrypt-data',
          tekId: 'tek-1',
          tekVersion: input.tekVersion ?? '2',
          minTekVersion: input.tekVersion ?? '2',
          tenant: {
            name: input.keyspace ?? 'mgr-org',
            primaryKeyValue: ORG_PK,
          },
        }
      : {});
  return {
    jobId: input.jobId ?? 'job-1',
    kind: input.kind ?? 'rotateTek',
    state: 'running',
    keyspace: input.keyspace ?? 'mgr-org',
    tenantPk: ORG_PK,
    ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
    ...(input.tableName !== undefined ? { tableName: input.tableName } : {}),
    ...(input.entityName !== undefined ? { entityName: input.entityName } : {}),
    targetRef: JSON.stringify({ ...target, ...(input.extraTarget ?? {}) }),
    ...(input.manifest !== undefined
      ? { manifest: JSON.stringify(input.manifest) }
      : {}),
    ...(input.checkpoint !== undefined ? { checkpoint: input.checkpoint } : {}),
    fencingToken: input.fencingToken ?? '1',
    createdAt: new Date('2026-12-08T00:00:00.000Z'),
    updatedAt: new Date('2026-12-08T00:00:00.000Z'),
    batchesProcessed: 0,
    rowsProcessed: 0,
  };
}

/** Per-entity row of `ManagerDevice` with a MEK-wrapped EEK. */
export async function perEntityRow(input: {
  master: StubMasterKeyProvider;
  data: StubDataCryptoProvider;
  deviceId?: string;
  eekId?: string;
  eekVersion?: string;
  mekId?: string;
  mekVersion?: string;
  providerId?: string;
  secret?: string;
}): Promise<{
  row: Record<string, unknown>;
  envelope: YdbEnvelopeV1;
  ciphertext: Uint8Array;
}> {
  const deviceId = input.deviceId ?? '9a1b2c3d-4e5f-4a6b-8c7d-e8f9a0b1c2d3';
  const pk = JSON.stringify(['pk:v1', [['id', 'Uuid', deviceId]]]);
  const eekId = input.eekId ?? 'eek-dev-1';
  const eekVersion = input.eekVersion ?? '1';
  const mekReference = {
    providerId: input.providerId ?? input.master.providerId,
    mekId: input.mekId ?? input.master.mekId,
    mekVersion: input.mekVersion ?? input.master.mekVersion,
  };
  const material = markerMaterial(`eek-${eekId}`);
  const wrapped = await input.master.wrapKey({
    keyMaterial: material,
    purpose: 'eek',
    child: { purpose: 'eek', eekId, eekVersion },
    entity: {
      entityName: 'ManagerDevice',
      tableName: 'mgr_devices',
      primaryKeyValue: pk,
    },
    dataProviderId: ROTATION_PROVIDER_ID,
    keyFormatId: KEY_FORMAT_ID,
    aad: 'fixture',
  });
  const plaintext = input.secret ?? 'device-secret';
  const encrypted = await input.data.encrypt({
    plaintext,
    keyMaterial: material,
    key: {
      kind: 'eek',
      eek: {
        providerId: ROTATION_PROVIDER_ID,
        entityName: 'ManagerDevice',
        tableName: 'mgr_devices',
        primaryKeyValue: pk,
        eekId,
        eekVersion,
      },
    },
    aad: 'fixture',
    context: {
      entityName: 'ManagerDevice',
      tableName: 'mgr_devices',
      fieldName: 'secret',
    },
  });
  const envelope: YdbEnvelopeV1 = {
    format: ENVELOPE_FORMAT,
    mode: 'per-entity',
    eek: {
      id: eekId,
      version: eekVersion,
      keyFormatId: KEY_FORMAT_ID,
      wrappedKey: encodeBase64(wrapped.wrappedKey),
      wrapping: { kind: 'mek', reference: mekReference },
    },
    fields: {
      secret: {
        providerId: ROTATION_PROVIDER_ID,
        key: { kind: 'eek', eekId, eekVersion },
      },
    },
  };
  return {
    row: {
      id: deviceId,
      secret: encrypted.ciphertext,
      _ydb_enc_scheme: 'per-entity',
      _ydb_envelope: encodeEnvelope(envelope),
    },
    envelope,
    ciphertext: encrypted.ciphertext,
  };
}

/** Job row of a rewrapMek job with persisted keyspace filters. */
export function rewrapMekJob(input: {
  keyspaces?: string[];
  entities?: { name: string; tableName: string }[];
  mekProviderId: string;
  mekId?: string;
  mekVersion?: string;
}): import('../../src/encryption/jobs/job-store.js').YdbEncryptionJobRow {
  return decodedJob({
    kind: 'rewrapMek',
    keyspace: undefined,
    targetRef: {
      ...(input.keyspaces !== undefined ? { keyspaces: input.keyspaces } : {}),
      ...(input.entities !== undefined ? { entities: input.entities } : {}),
      mekProviderId: input.mekProviderId,
      ...(input.mekId !== undefined ? { mekId: input.mekId } : {}),
      ...(input.mekVersion !== undefined
        ? { mekVersion: input.mekVersion }
        : {}),
    },
    manifest: {
      mekProviderId: input.mekProviderId,
      ...(input.mekId !== undefined ? { mekId: input.mekId } : {}),
      ...(input.mekVersion !== undefined
        ? { mekVersion: input.mekVersion }
        : {}),
    },
  });
}
