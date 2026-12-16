import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantEntity,
  configureEntities,
  createOrmScope,
  getEncryptionManager,
  getEntityOrmScope,
  releaseOrmScope,
  buildExpectedSchemas,
  type YdbEncryptionContext,
  type YdbEncryptionOptions,
  type YdbEncryptionProvider,
  type Uuid,
} from '../src/index.js';
import { getAttachedEncryptionRuntime } from '../src/encryption/runtime/encryption-runtime.js';
import { resolveTenantDescriptorTables } from '../src/encryption/resolved-table-names.js';
import {
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';
import { createMockExecutor } from './helpers/mock-executor.js';

const master = new StubMasterKeyProvider('prefix.mek:v1');
const data = new StubDataCryptoProvider('prefix.data:v1');

function fullOptions(
  overrides: Partial<YdbEncryptionOptions> = {},
): YdbEncryptionOptions {
  return {
    mode: 'full',
    master: { readProviders: [master], writeProvider: master },
    data: { readProviders: [data], writeProvider: data },
    ...overrides,
  };
}

@YdbTenantEntity({ name: 'p-local', keysTable: 'p_custom_keys' })
@YdbEntity('p_tenants', { ignoreGlobalPrefix: true })
class PrefixTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('pfx_legacy_secret')
class PrefixLegacySecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

afterEach(() => {
  for (const cls of [PrefixTenant, PrefixLegacySecret]) {
    const scope = getEntityOrmScope(cls);
    if (scope) releaseOrmScope(scope);
  }
});

describe('envelope encryption table prefixing (#315)', () => {
  it('resolves physical job/audit/keys/local names while keeping keyspace names logical', () => {
    const scope = createOrmScope('enc-prefix', { prefix: 'p_' });
    configureEntities([PrefixTenant], {
      executor: createMockExecutor().executor,
      scope,
      encryption: fullOptions({
        jobs: { tableName: 'custom_jobs' },
        audit: { tableName: 'custom_audit' },
      }),
    });
    const runtime = getAttachedEncryptionRuntime(scope)!;
    expect(runtime.jobTableName).toBe('p_custom_jobs');
    expect(runtime.auditTableName).toBe('p_custom_audit');
    expect(runtime.prefix).toBe('p_');

    const byName = runtime.getTenantDescriptor('p-local');
    expect(byName.name).toBe('p-local');
    expect(byName.keysTable).toBe('p_p_custom_keys');
    expect(byName.localTableName).toBe('p_tenants');

    const byClass = runtime.getTenantDescriptor(PrefixTenant);
    expect(byClass.name).toBe('p-local');
    expect(byClass.keysTable).toBe('p_p_custom_keys');

    const config = runtime.getEntityConfig(PrefixTenant);
    expect(config.tenantBinding?.descriptor.name).toBe('p-local');
    expect(config.tenantBinding?.descriptor.keysTable).toBe('p_p_custom_keys');
    expect(config.tenantBinding?.descriptor.localTableName).toBe('p_tenants');

    const resolved = resolveTenantDescriptorTables(
      {
        name: 'p-local',
        source: 'local',
        keysTable: 'p_custom_keys',
        primaryKey: [{ property: 'id', type: 'Uuid' }],
        localEntity: PrefixTenant,
        localTableName: 'p_tenants',
      },
      'p_',
    );
    expect(resolved.keysTable).toBe('p_p_custom_keys');
    expect(resolved.localTableName).toBe('p_tenants');
  });

  it('expected schema/init use physical internal tables without double prefixing', async () => {
    const scope = createOrmScope('enc-init', {
      prefix: 'b_',
      transactions: {},
    });
    const mock = createMockExecutor();
    const encryption = fullOptions({
      jobs: { tableName: 'ops_jobs' },
      audit: { tableName: 'ops_audit' },
    });
    const described: string[] = [];
    const inspector = {
      describeTable: (tableName: string) => {
        described.push(tableName);
        return Promise.resolve(null);
      },
    };
    configureEntities([PrefixTenant], {
      executor: mock.executor,
      scope,
      encryption,
      encryptionSchemaInspector: inspector,
    });

    const expected = buildExpectedSchemas([PrefixTenant], {
      prefix: 'b_',
      encryption: {
        mode: 'full',
        tenantDescriptors: [
          {
            name: 'p-local',
            source: 'local',
            keysTable: 'p_custom_keys',
            primaryKey: [{ property: 'id', type: 'Uuid' }],
            localEntity: PrefixTenant,
            localTableName: 'p_tenants',
          },
        ],
        jobTableName: 'ops_jobs',
        auditTableName: 'ops_audit',
      },
    });
    expect(expected.map((s) => s.tableName)).toEqual([
      'p_tenants',
      'b_p_custom_keys',
      'b_ops_jobs',
      'b_ops_audit',
    ]);

    const manager = getEncryptionManager(scope);
    const initResult = await manager.init({ dryRun: true });
    expect(initResult.createdTables).toEqual([
      'b_p_custom_keys',
      'b_ops_jobs',
      'b_ops_audit',
    ]);
    expect(described).toEqual(['b_p_custom_keys', 'b_ops_jobs', 'b_ops_audit']);
    expect(mock.queries).toHaveLength(0);
    expect(initResult.createdTables.some((s) => s.includes('b_b_'))).toBe(
      false,
    );
  });

  it('passes the physical entity table name to legacy provider context', async () => {
    const contexts: Array<{ tableName: string; aad: string }> = [];
    const provider: YdbEncryptionProvider = {
      encrypt(plaintext, aad, context: YdbEncryptionContext) {
        contexts.push({ tableName: context.tableName, aad });
        return Promise.resolve(new TextEncoder().encode(`enc:${plaintext}`));
      },
      decrypt(ciphertext) {
        const text = new TextDecoder().decode(ciphertext);
        return Promise.resolve(text.slice(4));
      },
    };
    const mock = createMockExecutor();
    const scope = createOrmScope('enc-legacy', { prefix: 'x_' });
    configureEntities([PrefixLegacySecret], {
      executor: mock.executor,
      scope,
      encryptionProvider: provider,
    });
    const entity = Object.assign(new PrefixLegacySecret(), {
      secret: 'hello',
    });
    await PrefixLegacySecret.save(entity);
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts[0].tableName).toBe('x_pfx_legacy_secret');
    expect(
      mock.queries.some((q) => q.sql.includes('`x_pfx_legacy_secret`')),
    ).toBe(true);
  });
});
