import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { YdbEncryptionManager } from '@ycforge/ydb-orm';
import { getEntityRuntime } from '@ycforge/ydb-orm/internal';
import type { YdbEncryptionRuntime } from '@ycforge/ydb-orm/internal';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_QUERY,
  getEncryptionManagerToken,
  getScopedToken,
} from '../src/index.js';
import { getEncryptionRuntimeToken } from '../src/encryption/encryption.tokens.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { baseOptions, encryptionOptions } from './helpers/envelope-nest.js';
import {
  NestAlphaSecret,
  NestAlphaTenant,
  NestBetaSecret,
  NestBetaTenant,
  NestEnvelopeBetaNote,
  NestEnvelopeDocument,
} from './fixtures/envelope/nest-envelope.entities.js';

describe('NestJS: isolated envelope encryption per named configuration (WS6a)', () => {
  const openModules: TestingModule[] = [];

  afterEach(async () => {
    for (const module of openModules.splice(0)) {
      await module.close().catch(() => undefined);
    }
  });

  it('keeps runtimes, key caches, provider IDs, key tables and tokens isolated', async () => {
    const alpha = encryptionOptions('alpha');
    const beta = encryptionOptions('beta');
    const alphaExecutor = createMockExecutor([[], [[{ c: 0 }]]], {
      sequential: true,
    });
    const betaExecutor = createMockExecutor([[], [[{ c: 0 }]]], {
      sequential: true,
    });

    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          name: 'alpha',
          useFactory: () => ({ ...baseOptions(), ...alpha }),
        }),
        YdbCoreModule.forRootAsync({
          name: 'beta',
          useFactory: () => ({ ...baseOptions(), ...beta }),
        }),
        YdbOrmModule.forFeature([NestEnvelopeDocument], 'alpha'),
        YdbOrmModule.forFeature([NestEnvelopeBetaNote], 'beta'),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'alpha'))
      .useValue(alphaExecutor.executor)
      .overrideProvider(getScopedToken(YDB_QUERY, 'beta'))
      .useValue(betaExecutor.executor)
      .compile();
    openModules.push(module);

    // Tokens are scoped, memoized and never the core class token.
    expect(getEncryptionManagerToken('alpha')).toBe(
      getEncryptionManagerToken('alpha'),
    );
    expect(getEncryptionManagerToken('alpha')).not.toBe(
      getEncryptionManagerToken('beta'),
    );
    expect(getEncryptionManagerToken('alpha')).not.toBe(
      getEncryptionManagerToken(),
    );

    const managerAlpha = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken('alpha'),
    );
    const managerBeta = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken('beta'),
    );
    expect(managerAlpha).toBeInstanceOf(YdbEncryptionManager);
    expect(managerBeta).toBeInstanceOf(YdbEncryptionManager);
    expect(managerAlpha).not.toBe(managerBeta);

    const runtimeAlpha = module.get(getEncryptionRuntimeToken('alpha'));
    const runtimeBeta = module.get(getEncryptionRuntimeToken('beta'));
    expect(runtimeAlpha).not.toBe(runtimeBeta);
    expect(runtimeAlpha.scopeName).toBe('alpha');
    expect(runtimeBeta.scopeName).toBe('beta');
    expect(runtimeAlpha.keyCache).not.toBe(runtimeBeta.keyCache);
    expect(runtimeAlpha.jobTableName).toBe('alpha_jobs');
    expect(runtimeBeta.jobTableName).toBe('beta_jobs');
    expect(runtimeAlpha.auditTableName).toBe('alpha_audit');
    expect(runtimeBeta.auditTableName).toBe('beta_audit');

    // Each entity carries the resolved config of ITS configuration.
    const attachedAlpha = getEntityRuntime(NestEnvelopeDocument).encryption;
    const attachedBeta = getEntityRuntime(NestEnvelopeBetaNote).encryption;
    expect(attachedAlpha?.runtime).toBe(runtimeAlpha);
    expect(attachedBeta?.runtime).toBe(runtimeBeta);
    expect(attachedAlpha?.config.master?.write.providerId).toBe(
      alpha.stack.master.providerId,
    );
    expect(attachedBeta?.config.master?.write.providerId).toBe(
      beta.stack.master.providerId,
    );
    expect(attachedAlpha?.config.data?.write.providerId).toBe(
      alpha.stack.data.providerId,
    );
    expect(attachedBeta?.config.data?.write.providerId).toBe(
      beta.stack.data.providerId,
    );

    // status() of one configuration never touches the other one's driver or
    // tables.
    const statusAlpha = await managerAlpha.status();
    const statusBeta = await managerBeta.status();
    expect(statusAlpha.entities.map((entity) => entity.tableName)).toEqual([
      'nest_env_documents',
    ]);
    expect(statusBeta.entities.map((entity) => entity.tableName)).toEqual([
      'nest_env_beta_notes',
    ]);

    const alphaSql = alphaExecutor.queries.map((query) => query.sql).join('\n');
    const betaSql = betaExecutor.queries.map((query) => query.sql).join('\n');
    expect(alphaSql).toContain('`alpha_jobs`');
    expect(alphaSql).toContain('`nest_env_documents`');
    expect(alphaSql).not.toContain('beta');
    expect(betaSql).toContain('`beta_jobs`');
    expect(betaSql).toContain('`nest_env_beta_notes`');
    expect(betaSql).not.toContain('alpha');

    // No default configuration exists: its token is not registered at all.
    expect(() => module.get(getEncryptionManagerToken())).toThrow();
  });

  it('tenant-backed configurations keep key tables, key caches and audit isolated', async () => {
    const alpha = encryptionOptions('talpha', { mode: 'per-tenant' });
    const beta = encryptionOptions('tbeta', { mode: 'per-tenant' });
    const alphaExecutor = createMockExecutor([[], [], [[{ c: 0 }]]], {
      sequential: true,
    });
    const betaExecutor = createMockExecutor([[], [], [[{ c: 0 }]]], {
      sequential: true,
    });

    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          name: 'talpha',
          useFactory: () => ({ ...baseOptions(), ...alpha }),
        }),
        YdbCoreModule.forRootAsync({
          name: 'tbeta',
          useFactory: () => ({ ...baseOptions(), ...beta }),
        }),
        YdbOrmModule.forFeature([NestAlphaTenant, NestAlphaSecret], 'talpha'),
        YdbOrmModule.forFeature([NestBetaTenant, NestBetaSecret], 'tbeta'),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'talpha'))
      .useValue(alphaExecutor.executor)
      .overrideProvider(getScopedToken(YDB_QUERY, 'tbeta'))
      .useValue(betaExecutor.executor)
      .compile();
    openModules.push(module);

    const managerAlpha = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken('talpha'),
    );
    const managerBeta = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken('tbeta'),
    );
    const runtimeAlpha = module.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken('talpha'),
    );
    const runtimeBeta = module.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken('tbeta'),
    );

    const statusAlpha = await managerAlpha.status({
      entity: 'NestAlphaSecret',
    });
    const statusBeta = await managerBeta.status({ entity: 'NestBetaSecret' });
    expect(statusAlpha.keyspaces.map((keyspace) => keyspace.keysTable)).toEqual(
      ['nest_alpha_tenant_keys'],
    );
    expect(statusBeta.keyspaces.map((keyspace) => keyspace.keysTable)).toEqual([
      'nest_beta_tenant_keys',
    ]);

    // A populated TEK cache and an audit write of one configuration have no
    // effect on the other one.
    const alphaCacheKey = {
      scopeName: runtimeAlpha.scopeName,
      tenantName: 'nest-alpha-tenant',
      tenantPkValue: '["pk:v1",[["id","Uuid","alpha"]]]',
      tekId: 'tek-alpha',
      tekVersion: '1',
      dataProviderId: alpha.stack.data.providerId,
      keyFormatId: alpha.stack.data.keyFormatId,
    };
    const betaCacheKey = {
      ...alphaCacheKey,
      scopeName: runtimeBeta.scopeName,
      tenantName: 'nest-beta-tenant',
      tenantPkValue: '["pk:v1",[["id","Uuid","beta"]]]',
      tekId: 'tek-beta',
      dataProviderId: beta.stack.data.providerId,
      keyFormatId: beta.stack.data.keyFormatId,
    };
    await runtimeAlpha.keyCache.getOrLoad(alphaCacheKey, () =>
      Promise.resolve(new Uint8Array([1, 2, 3])),
    );
    expect(runtimeAlpha.keyCache.size).toBe(1);
    expect(runtimeAlpha.keyCache.peek(alphaCacheKey)).toBeDefined();
    expect(runtimeBeta.keyCache.size).toBe(0);
    expect(runtimeBeta.keyCache.peek(betaCacheKey)).toBeUndefined();

    await managerAlpha.audit?.append({
      operation: 'job.created',
      jobId: 'job-alpha',
      kind: 'rotateTek',
      actor: 'test',
    });

    const alphaSql = alphaExecutor.queries.map((query) => query.sql).join('\n');
    const betaSql = betaExecutor.queries.map((query) => query.sql).join('\n');
    expect(alphaSql).toContain('`talpha_jobs`');
    expect(alphaSql).toContain('`nest_alpha_tenant_keys`');
    expect(alphaSql).toContain('INSERT INTO `talpha_audit`');
    expect(alphaSql).not.toContain('tbeta');
    expect(alphaSql).not.toContain('nest_beta');
    expect(betaSql).toContain('`tbeta_jobs`');
    expect(betaSql).toContain('`nest_beta_tenant_keys`');
    expect(betaSql).not.toContain('INSERT INTO');
    expect(betaSql).not.toContain('talpha');
    expect(betaSql).not.toContain('nest_alpha');
  });
});
