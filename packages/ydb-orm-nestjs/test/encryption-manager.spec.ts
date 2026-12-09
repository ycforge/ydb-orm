import 'reflect-metadata';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { Injectable, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  YdbEncryptionManager,
  YdbSchemaSyncer,
  type YdbEncryptionProvider,
  type YdbEncryptionRotationStrategies,
} from '@ycforge/ydb-orm';
import { getEntityRuntime } from '@ycforge/ydb-orm/internal';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_ENCRYPTION_PROVIDER,
  YDB_QUERY,
  getEncryptionManagerToken,
  getEncryptionStrategiesToken,
  getScopedToken,
  InjectEncryptionManager,
} from '../src/index.js';
import { getEncryptionRuntimeToken } from '../src/encryption/encryption.tokens.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import {
  baseOptions,
  describeExpected,
  encryptionOptions,
  expectedInternalTables,
} from './helpers/envelope-nest.js';
import {
  NestEnvelopeBetaNote,
  NestEnvelopeDocument,
  NestEnvelopeReport,
} from './fixtures/envelope/nest-envelope.entities.js';

/** Application-level consumer: proves the token is injectable. */
@Injectable()
class ManagerConsumer {
  constructor(
    @InjectEncryptionManager()
    readonly manager: YdbEncryptionManager | undefined,
  ) {}
}

const strategies = {
  rotateTek: { createHandler: () => Promise.reject(new Error('unused')) },
  rewrapMek: { createHandler: () => Promise.reject(new Error('unused')) },
  rotateEek: { createHandler: () => Promise.reject(new Error('unused')) },
  moveTenant: { createHandler: () => Promise.reject(new Error('unused')) },
} as unknown as YdbEncryptionRotationStrategies;

@Module({
  providers: [
    { provide: getEncryptionStrategiesToken(), useValue: strategies },
  ],
  exports: [getEncryptionStrategiesToken()],
})
class StrategyModule {}

describe('NestJS: scoped envelope encryption manager (WS6a)', () => {
  const openModules: TestingModule[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const module of openModules.splice(0)) {
      await module.close().catch(() => undefined);
    }
  });

  function track(module: TestingModule): TestingModule {
    openModules.push(module);
    return module;
  }

  async function createModule(
    rows: unknown[][] = [[]],
    options: { strategies?: boolean; sequential?: boolean } = {},
  ): Promise<{
    module: TestingModule;
    mock: ReturnType<typeof createMockExecutor>;
    encryption: ReturnType<typeof encryptionOptions>['encryption'];
    stack: ReturnType<typeof encryptionOptions>['stack'];
  }> {
    const { encryption, stack } = encryptionOptions('mgr');
    const mock = createMockExecutor(rows, {
      sequential: options.sequential ?? false,
    });
    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            imports: options.strategies ? [StrategyModule] : [],
            useFactory: () => ({ ...baseOptions(), encryption }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeDocument]),
        ],
        providers: [ManagerConsumer],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(mock.executor)
        .compile(),
    );
    return { module, mock, encryption, stack };
  }

  it('resolves one manager per configuration and injects it into the app', async () => {
    const { module, stack } = await createModule();

    const manager = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken(),
    );
    expect(manager).toBeInstanceOf(YdbEncryptionManager);
    expect(manager).toBe(module.get<ManagerConsumer>(ManagerConsumer).manager);

    // The per-entity effective config comes from THIS configuration's registry.
    const attached = getEntityRuntime(NestEnvelopeDocument).encryption;
    expect(attached?.runtime.scopeName).toBe('default');
    expect(attached?.config.mode).toBe('per-entity');
    expect(attached?.config.master?.write.providerId).toBe(
      stack.master.providerId,
    );
    expect(attached?.config.data?.write.providerId).toBe(stack.data.providerId);
  });

  it('status() scans only this configuration entities and its job table', async () => {
    const { module, mock } = await createModule([[], [[{ c: 0 }]]], {
      sequential: true,
    });
    const manager = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken(),
    );

    const status = await manager.status({ entity: 'NestEnvelopeDocument' });
    expect(status.mode).toBe('per-entity');
    expect(status.entities).toEqual([
      expect.objectContaining({
        entityName: 'NestEnvelopeDocument',
        tableName: 'nest_env_documents',
        mode: 'per-entity',
      }),
    ]);
    expect(status.migrationCounts).toEqual([
      {
        table: 'nest_env_documents',
        totalRows: 0,
        legacyRows: 0,
        envelopeRows: 0,
      },
    ]);
    expect(mock.queries[0].sql).toContain('`mgr_jobs`');
    expect(
      mock.queries.some((query) => query.sql.includes('`nest_env_documents`')),
    ).toBe(true);
  });

  it('verify() is wired to the manager and read-only', async () => {
    const { module, mock } = await createModule();
    const manager = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken(),
    );

    const report = await manager.verify();
    expect(report.complete).toBe(true);
    expect(report.checkedRows).toBe(0);
    expect(report.issues).toEqual([]);
    // SELECT-only scan of the enrolled entity table.
    expect(mock.queries.length).toBeGreaterThan(0);
    for (const query of mock.queries) {
      expect(query.sql.trim().toUpperCase().startsWith('SELECT')).toBe(true);
      expect(query.sql).toContain('`nest_env_documents`');
    }
  });

  it('uses YdbSchemaSyncer.describeTable as the authoritative schema inspector', async () => {
    const { module, mock, encryption } = await createModule();
    const expected = expectedInternalTables(encryption);
    const describeSpy = jest
      .spyOn(YdbSchemaSyncer.prototype, 'describeTable')
      .mockImplementation((tableName: string) => {
        const schema = expected.find((item) => item.tableName === tableName);
        return Promise.resolve(schema ? describeExpected(schema) : null);
      });
    const manager = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken(),
    );

    const result = await manager.init();

    expect(describeSpy).toHaveBeenCalled();
    expect(describeSpy.mock.calls.map(([table]) => table).sort()).toEqual(
      expected.map((schema) => schema.tableName).sort(),
    );
    expect(result.verifiedTables.sort()).toEqual(
      expected.map((schema) => schema.tableName).sort(),
    );
    // Authoritative descriptions match: no DDL is issued.
    expect(result.createdTables).toEqual([]);
    expect(result.createdColumns).toEqual([]);
    expect(mock.queries).toEqual([]);
  });

  it('rotation methods fail closed without injected strategies', async () => {
    const { module } = await createModule();
    const manager = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken(),
    );

    await expect(
      manager.rotateTek({ keyspace: 'mgr' } as never),
    ).rejects.toThrow(/requires an injected YdbEncryptionRotationStrategies/);
  });

  it('uses strategies provided through DI instead of failing closed', async () => {
    const { module } = await createModule([[]], { strategies: true });
    const manager = module.get<YdbEncryptionManager>(
      getEncryptionManagerToken(),
    );

    // The strategy is present, so the call proceeds past the fail-closed guard
    // and stops at tenant resolution — still without touching the database.
    await expect(
      manager.rotateTek({ keyspace: 'mgr-unknown' } as never),
    ).rejects.toThrow(/tenant keyspace "mgr-unknown" is not referenced/);
  });

  it('fails bootstrap when the resolved config lacks required providers', async () => {
    // Resolution succeeds (per-entity needs no tenant binding), so the failure
    // proves forFeature hands the RESOLVED config to metadata validation.
    const { encryption } = encryptionOptions('novalidate');
    const withoutBlindIndex = {
      mode: encryption.mode,
      master: encryption.master,
      data: encryption.data,
      jobs: encryption.jobs,
      audit: encryption.audit,
    };
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'novalidate',
            useFactory: () => ({
              ...baseOptions(),
              encryption: withoutBlindIndex,
            }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeReport], 'novalidate'),
        ],
      })
        .overrideProvider(getScopedToken(YDB_QUERY, 'novalidate'))
        .useValue(createMockExecutor().executor)
        .compile(),
    ).rejects.toThrow(/no blindIndex providers are configured/);
  });

  it('resolves legacy providers from scoped DI into runtime and validation', async () => {
    const { encryption } = encryptionOptions('legacy-di');
    const legacy = {
      encrypt: () => Promise.resolve(new Uint8Array([1])),
      decrypt: () => Promise.resolve('legacy'),
    } satisfies YdbEncryptionProvider;

    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'legacy-di',
            useFactory: () => ({
              ...baseOptions(),
              // readFallback without an option-level provider is valid only
              // when the scoped DI override reaches bootstrap validation.
              encryption: { ...encryption, legacy: { readFallback: true } },
            }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeReport], 'legacy-di'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .overrideProvider(getScopedToken(YDB_ENCRYPTION_PROVIDER, 'legacy-di'))
        .useValue(legacy)
        .compile(),
    );

    const runtime = module.get(getEncryptionRuntimeToken('legacy-di'));
    expect(runtime.options?.legacy?.encryptionProvider).toBe(legacy);
    expect(runtime.options?.legacy?.readFallback).toBe(true);

    // The same instance reaches the entity setter and the resolved config, so
    // pre-driver validation and CRUD observe one legacy source.
    const attached = getEntityRuntime(NestEnvelopeReport).encryption;
    expect(attached?.config.legacy.encryptionProvider).toBe(legacy);
    expect(getEntityRuntime(NestEnvelopeReport).encryptionProvider).toBe(
      legacy,
    );
  });

  it('legacy-only configuration resolves the manager token to undefined', async () => {
    const mock = createMockExecutor();
    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            useFactory: () => baseOptions(),
          }),
        ],
        providers: [ManagerConsumer],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(mock.executor)
        .compile(),
    );

    expect(module.get(getEncryptionManagerToken())).toBeUndefined();
    expect(
      module.get<ManagerConsumer>(ManagerConsumer).manager,
    ).toBeUndefined();
    // No envelope runtime was attached to a newly declared entity: the legacy
    // path is untouched.
    expect(getEntityRuntime(NestEnvelopeBetaNote).encryption).toBeUndefined();
  });
});
