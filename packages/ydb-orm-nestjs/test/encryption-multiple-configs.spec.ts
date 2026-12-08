import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { YdbEncryptionManager } from '@ycforge/ydb-orm';
import { getEntityRuntime } from '@ycforge/ydb-orm/internal';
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
});
