import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSchemaSyncer,
  YdbTenantEntity,
  YdbTenantKey,
  configureEntities,
  decodeEnvelope,
  getEncryptionManager,
  getEntityOrmScope,
  mapToYdb,
  releaseEntitiesFromScope,
  type Uuid,
  type YdbEnvelopeV1,
} from '../../src/index.js';
import {
  StubMasterKeyProvider,
  authenticatedStubEncryptionStack,
} from '../helpers/envelope-providers.js';
import {
  closeE2eContext,
  createE2eContext,
  createTableForEntity,
  dropTableForEntity,
  hasYdbCredentials,
  type E2eContext,
} from './setup.js';

/**
 * Real-YDB rotation e2e (spec §26.10): full rewrap-eek, full reencrypt-data,
 * MEK rewrap and one-row EEK rotation. Skipped without YDB environment.
 */

@YdbTenantEntity({ name: 'e2e-rot-org', keysTable: 'e2e_rot_org_keys' })
@YdbEntity('e2e_rot_orgs')
class E2eRotOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('e2e_rot_devices')
class E2eRotDevice extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted()
  declare secret: string;
}

@YdbEncryption({ mode: 'full' })
@YdbEntity('e2e_rot_documents')
class E2eRotDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => E2eRotOrg, (tenant) => tenant.id)
  declare orgId: Uuid;

  @YdbEncrypted()
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare lazySecret: string;
}

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const DOC_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE_ID = '77777777-7777-4777-8777-777777777777';
const ENTITIES = [E2eRotOrg, E2eRotDocument, E2eRotDevice] as const;
const NEW_MASTER = new StubMasterKeyProvider(
  'acme.mek-rot-new:v1',
  'mek-new',
  '2',
);

let ctx: E2eContext | null = null;

beforeAll(async () => {
  ctx = await createE2eContext();
  if (!ctx) return;

  const stack = authenticatedStubEncryptionStack('e2e-rot');
  configureEntities([...ENTITIES], {
    executor: ctx.executor,
    encryptionSchemaInspector: new YdbSchemaSyncer(ctx.driver, ctx.executor),
    encryption: {
      mode: 'full',
      master: {
        readProviders: [stack.master, NEW_MASTER],
        writeProvider: stack.master,
      },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    },
  });
  // `init()` creates every key/job/audit table of the configuration.
  await getEncryptionManager().init();
  await createTableForEntity(ctx.executor, E2eRotOrg);
  await createTableForEntity(ctx.executor, E2eRotDocument);
  await createTableForEntity(ctx.executor, E2eRotDevice);

  const org = new E2eRotOrg();
  org.id = ORG_ID;
  await E2eRotOrg.insertMany([org]);

  const document = new E2eRotDocument();
  document.id = DOC_ID;
  document.orgId = ORG_ID;
  document.secret = 'rotation-secret';
  document.lazySecret = 'rotation-lazy';
  await E2eRotDocument.insertMany([document]);

  const device = new E2eRotDevice();
  device.id = DEVICE_ID;
  device.secret = 'device-secret';
  await E2eRotDevice.insertMany([device]);
});

afterAll(async () => {
  if (!ctx) return;
  await dropTableForEntity(ctx.executor, E2eRotDevice);
  await dropTableForEntity(ctx.executor, E2eRotDocument);
  await dropTableForEntity(ctx.executor, E2eRotOrg);
  for (const table of [
    'e2e_rot_org_keys',
    'ydb_encryption_jobs',
    'ydb_encryption_audit',
  ]) {
    try {
      await ctx.executor([
        `DROP TABLE IF EXISTS \`${table}\``,
      ] as unknown as TemplateStringsArray);
    } catch {
      // Ignore cleanup errors.
    }
  }
  const scope = getEntityOrmScope(E2eRotDocument);
  if (scope) releaseEntitiesFromScope(scope, [...ENTITIES]);
  closeE2eContext(ctx);
});

const describeE2e = () => (hasYdbCredentials() ? describe : describe.skip);

/** Reads the raw envelope of one row (rotation assertions only). */
async function readEnvelope(table: string, id: string): Promise<YdbEnvelopeV1> {
  const sql = `SELECT _ydb_envelope, _ydb_enc_scheme FROM \`${table}\` WHERE id = $id`;
  const query = ctx!.executor([sql] as unknown as TemplateStringsArray);
  query.parameter('id', mapToYdb('Uuid', id));
  const result = (await query) as unknown as Record<string, unknown>[][];
  const row = (result[0] ?? [])[0];
  expect(row).toBeDefined();
  expect(row._ydb_enc_scheme).toBeDefined();
  return decodeEnvelope(row._ydb_envelope as Uint8Array);
}

async function expectReadable(): Promise<void> {
  const loaded = await E2eRotDocument.find({ id: DOC_ID });
  expect(loaded).not.toBeNull();
  expect(loaded!.secret).toBe('rotation-secret');
  await loaded!.decryptLazyFields();
  expect(loaded!.lazySecret).toBe('rotation-lazy');
}

describeE2e()('Envelope rotation e2e', () => {
  it('rotates the TEK with rewrap-eek, keeps old versions and the data readable', async () => {
    const manager = getEncryptionManager();
    const job = await manager.rotateTek({
      keyspace: 'e2e-rot-org',
      tenant: { id: ORG_ID },
      strategy: 'rewrap-eek',
    });
    const result = await job.run({ signal: AbortSignal.timeout(120_000) });
    expect(result.state).toBe('completed');

    await expectReadable();
    const status = await manager.status({ keyspace: 'e2e-rot-org' });
    const family = status.keyspaces[0];
    expect(family.currentVersion).not.toBe('1');
    expect(
      family.versions.find((version) => version.version === '1'),
    ).toMatchObject({ status: 'enabled' });
    expect(family.issues ?? []).not.toContain('CURRENT_KEY_DISABLED');

    const verified = await manager.verify({ entity: E2eRotDocument.name });
    expect(verified.complete).toBe(true);
    expect(verified.issues).toEqual([]);
  });

  it('rotates the TEK with reencrypt-data and creates a new EEK generation', async () => {
    const manager = getEncryptionManager();
    const before = await readEnvelope('e2e_rot_documents', DOC_ID);
    expect(before.eek).toBeDefined();
    const job = await manager.rotateTek({
      keyspace: 'e2e-rot-org',
      tenant: { id: ORG_ID },
      strategy: 'reencrypt-data',
    });
    const result = await job.run({ signal: AbortSignal.timeout(120_000) });
    expect(result.state).toBe('completed');
    const after = await readEnvelope('e2e_rot_documents', DOC_ID);
    expect(after.eek?.id).not.toBe(before.eek?.id);
    expect(after.eek?.version).toBe('1');
    await expectReadable();
  });

  it('rewraps TEK/EEK material under the new MEK while keeping data readable', async () => {
    const manager = getEncryptionManager();
    const before = await readEnvelope('e2e_rot_devices', DEVICE_ID);
    expect(before.eek?.wrapping.kind).toBe('mek');
    const job = await manager.rewrapMek({
      keyspaces: ['e2e-rot-org'],
      targetMasterProviderId: NEW_MASTER.providerId,
    });
    const result = await job.run({ signal: AbortSignal.timeout(120_000) });
    expect(result.state).toBe('completed');
    await expectReadable();
    const after = await readEnvelope('e2e_rot_devices', DEVICE_ID);
    expect(after.eek?.wrapping.kind).toBe('mek');
    if (after.eek?.wrapping.kind === 'mek') {
      expect(after.eek.wrapping.reference.providerId).toBe(
        NEW_MASTER.providerId,
      );
      expect(after.eek.wrapping.reference.mekId).toBe(NEW_MASTER.mekId);
      expect(after.eek.wrapping.reference.mekVersion).toBe('2');
    }
    const device = await E2eRotDevice.find({ id: DEVICE_ID });
    expect(device?.secret).toBe('device-secret');
    const status = await manager.status({ keyspace: 'e2e-rot-org' });
    expect(
      status.keyspaces[0].versions.every(
        (version) => version.mekProviderId === NEW_MASTER.providerId,
      ),
    ).toBe(true);
  });

  it('rotates one row EEK explicitly and keeps the row readable', async () => {
    const manager = getEncryptionManager();
    const job = await manager.rotateEek({
      entity: E2eRotDocument,
      pk: { id: DOC_ID },
    });
    const result = await job.run({ signal: AbortSignal.timeout(120_000) });
    expect(result.state).toBe('completed');
    await expectReadable();
  });
});
