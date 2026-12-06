import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_QUERY,
  getRepositoryToken,
  getScopedToken,
  getTransactionManagerToken,
} from '../src/index.js';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbTransactionManager,
  getEntityOrmScope,
  releaseOrmScope,
  wrapExecutorWithLogging,
  type QueryLogger,
} from '@ycforge/ydb-orm';
import { createMockExecutor } from './helpers/mock-executor.js';

@YdbEntity('mc_users')
class McUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('mc_reports')
class McReport extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  title!: string;
}

@YdbEntity('mc_conflict')
class McConflict extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

/** Minimal driver stub: queries go through the YDB_QUERY override anyway. */
function fakeDriver() {
  return { close: () => undefined } as any;
}

function coreOptions() {
  return {
    endpoint: 'grpc://localhost:2136/local',
    auth: createAuth({ type: 'anonymous' }),
    driverFactory: () => fakeDriver(),
  };
}

describe('NestJS: несколько независимых конфигураций (#199)', () => {
  let openModules: TestingModule[];

  beforeEach(() => {
    openModules = [];
  });

  afterEach(async () => {
    for (const module of openModules) {
      await module.close().catch(() => undefined);
    }
    openModules = [];
  });

  function track(module: TestingModule): TestingModule {
    openModules.push(module);
    return module;
  }

  it('default + именованная конфигурация сосуществуют и изолированы', async () => {
    const execDefault = createMockExecutor();
    const execReporting = createMockExecutor();

    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
          YdbCoreModule.forRootAsync({
            name: 'reporting',
            useFactory: () => coreOptions(),
          }),
          YdbOrmModule.forFeature([McUser]),
          YdbOrmModule.forFeature([McReport], 'reporting'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(execDefault.executor)
        .overrideProvider(getScopedToken(YDB_QUERY, 'reporting'))
        .useValue(execReporting.executor)
        .compile(),
    );
    await module.init();

    // Each entity goes to the executor of ITS configuration.
    await McUser.find({ uuid: '00000000-0000-0000-0000-000000000001' });
    await McReport.findAll();
    expect(execDefault.queries.map((q) => q.sql)).toEqual([
      expect.stringContaining('mc_users'),
    ]);
    expect(execReporting.queries.map((q) => q.sql)).toEqual([
      expect.stringContaining('mc_reports'),
    ]);

    // DI repositories are separated by configuration tokens.
    expect(module.get(getRepositoryToken(McUser))).toBeDefined();
    expect(module.get(getRepositoryToken(McReport, 'reporting'))).toBeDefined();

    // Transaction managers are separate instances per configuration.
    const tmDefault = module.get(YdbTransactionManager);
    const tmReporting = module.get(getTransactionManagerToken('reporting'));
    expect(tmReporting).toBeDefined();
    expect(tmReporting).not.toBe(tmDefault);

    // Ambient state must not redirect reporting operations to the default DB.
    await tmDefault.runInTransaction(
      async () => {
        await expect(McReport.findAll()).rejects.toThrow(
          /different connection/,
        );
        await expect(
          McReport.updateBy({ title: 'private' }, { title: 'changed' }),
        ).rejects.toThrow(/different connection/);
        await expect(McReport.deleteBy({ title: 'private' })).rejects.toThrow(
          /different connection/,
        );
      },
      { ambient: true },
    );
    expect(execDefault.queries).toHaveLength(1);
    expect(execReporting.queries).toHaveLength(1);
  });

  it('одна сущность в двух конфигурациях — детерминированная ошибка', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'cfg-a',
            useFactory: () => coreOptions(),
          }),
          YdbCoreModule.forRootAsync({
            name: 'cfg-b',
            useFactory: () => coreOptions(),
          }),
          YdbOrmModule.forFeature([McConflict], 'cfg-a'),
          YdbOrmModule.forFeature([McConflict], 'cfg-b'),
        ],
      })
        .overrideProvider(getScopedToken(YDB_QUERY, 'cfg-a'))
        .useValue(createMockExecutor().executor)
        .overrideProvider(getScopedToken(YDB_QUERY, 'cfg-b'))
        .useValue(createMockExecutor().executor)
        .compile(),
    ).rejects.toThrow(/already registered in another YDB configuration/);

    // A failed bootstrap does not release the claim automatically — we clean up
    // manually so it does not affect subsequent tests in the file.
    const scope = getEntityOrmScope(McConflict);
    if (scope) releaseOrmScope(scope);
  });

  it('дубликат имени конфигурации — прежняя ошибка двойной инициализации', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'reporting-dup',
            useFactory: () => coreOptions(),
          }),
          YdbCoreModule.forRootAsync({
            name: 'reporting-dup',
            useFactory: () => coreOptions(),
          }),
        ],
      })
        .overrideProvider(getScopedToken(YDB_QUERY, 'reporting-dup'))
        .useValue(createMockExecutor().executor)
        .compile(),
    ).rejects.toThrow(/Duplicate YDB module initialization/);
  });

  it('после shutdown сущность можно привязать к другой конфигурации', async () => {
    const first = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
          YdbCoreModule.forRootAsync({
            name: 'reporting',
            useFactory: () => coreOptions(),
          }),
          YdbOrmModule.forFeature([McReport], 'reporting'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .overrideProvider(getScopedToken(YDB_QUERY, 'reporting'))
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await first.init();
    expect(getEntityOrmScope(McReport)?.name).toBe('reporting');

    await first.close();
    expect(getEntityOrmScope(McReport)).toBeUndefined();

    // The same entity — now in the default configuration of the new application.
    const second = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({ useFactory: () => coreOptions() }),
          YdbOrmModule.forFeature([McReport]),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await second.init();
    expect(getEntityOrmScope(McReport)?.name).toBe('default');
  });

  it('конфигурации не делятся логгерами: предупреждения идут в логгер СВОЕЙ конфигурации (#206)', async () => {
    const execDefault = createMockExecutor();
    const execReporting = createMockExecutor();
    const warnsDefault: string[] = [];
    const warnsReporting: string[] = [];
    const loggerDefault: QueryLogger = {
      log: () => undefined,
      warn: (m) => warnsDefault.push(m),
    };
    const loggerReporting: QueryLogger = {
      log: () => undefined,
      warn: (m) => warnsReporting.push(m),
    };

    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            useFactory: () => ({
              ...coreOptions(),
              transactions: { warnOutsideTransaction: true },
            }),
          }),
          YdbCoreModule.forRootAsync({
            name: 'reporting',
            useFactory: () => ({
              ...coreOptions(),
              transactions: { warnOutsideTransaction: true },
            }),
          }),
          YdbOrmModule.forFeature([McUser]),
          YdbOrmModule.forFeature([McReport], 'reporting'),
        ],
      })
        // Each configuration carries ITS OWN logger on its executor (as with
        // logQueries in createExecutor): warnings must not leak.
        .overrideProvider(YDB_QUERY)
        .useValue(wrapExecutorWithLogging(execDefault.executor, loggerDefault))
        .overrideProvider(getScopedToken(YDB_QUERY, 'reporting'))
        .useValue(
          wrapExecutorWithLogging(execReporting.executor, loggerReporting),
        )
        .compile(),
    );
    await module.init();

    await McUser.find({ uuid: '00000000-0000-0000-0000-000000000001' });
    expect(warnsDefault).toHaveLength(1);
    expect(warnsDefault[0]).toMatch(
      'McUser: query executed outside any transaction',
    );
    // The foreign configuration did not receive the warning.
    expect(warnsReporting).toHaveLength(0);

    await McReport.findAll();
    expect(warnsDefault).toHaveLength(1);
    expect(warnsReporting).toHaveLength(1);
    expect(warnsReporting[0]).toMatch(
      'McReport: query executed outside any transaction',
    );
  });
});
