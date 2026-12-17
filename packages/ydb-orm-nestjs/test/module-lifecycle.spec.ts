import 'reflect-metadata';
import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { DynamicModule, Module, Type } from '@nestjs/common';
import { createAuth } from '@ycforge/auth';
import { Driver } from '@ydbjs/core';
import { create } from '@bufbuild/protobuf';
import { anyPack } from '@bufbuild/protobuf/wkt';
import {
  CreateSessionResultSchema,
  DescribeTableResultSchema,
} from '@ydbjs/api/table';
import { IssueMessageSchema, StatusIds_StatusCode } from '@ydbjs/api/operation';
import { TypeSchema, Type_PrimitiveTypeId } from '@ydbjs/api/value';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_CORE_SCOPE,
  YDB_DRIVER,
  YDB_QUERY,
} from '../src/index.js';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  getRegisteredYdbEntities,
  registerYdbEntity,
} from '@ycforge/ydb-orm';
import { UserEntity } from './fixtures/user/user.entity.js';
import { UserRoleEntity } from './fixtures/user_role/user_role.entity.js';
import { PhotoEntity } from './fixtures/photo/photo.entity.js';
import { TestOnlyEncryptionProvider } from '@ycforge/js-dev-tools';
import { createMockExecutor } from './helpers/mock-executor.js';

@Module({
  imports: [YdbOrmModule.forFeature([UserEntity, UserRoleEntity, PhotoEntity])],
})
class TestFeatureModule {}

/** Metadata-invalid entity: no primary key (validation throws in forFeature). */
@YdbEntity('invalid_no_pk')
// eslint-disable-next-line @ycforge/ydb-orm/require-entity-primary-key -- intentional invalid fixture
class InvalidEntity extends YdbBaseEntity {
  @YdbColumn('Utf8')
  name!: string;
}

@Module({
  imports: [YdbOrmModule.forFeature([InvalidEntity])],
})
class InvalidFeatureModule {}

/**
 * Fake driver for schema sync. By default all tables "do not exist"
 * (SCHEME_ERROR not-found, #91) — sync must emit CREATE TABLE through the executor.
 * `describePathError` overrides the response for a specific table.
 */
function createFakeDriver(
  describeOverride?: (
    path: string,
  ) =>
    | { status: number; issues?: unknown[] }
    | { status: number; result: unknown }
    | undefined,
) {
  const sessionResult = anyPack(
    CreateSessionResultSchema,
    create(CreateSessionResultSchema, { sessionId: 'session-1' }),
  );

  const tableClient = {
    createSession: jest.fn(() =>
      Promise.resolve({
        operation: { result: sessionResult },
      }),
    ),
    describeTable: jest.fn((args: { path: string }) => {
      const custom = describeOverride?.(args.path);
      if (custom) {
        return Promise.resolve({ operation: custom });
      }
      return Promise.resolve({
        operation: {
          status: StatusIds_StatusCode.SCHEME_ERROR,
          issues: [
            create(IssueMessageSchema, {
              message: `path '${args.path}' does not exist`,
              severity: 1,
            }),
          ],
        },
      });
    }),
    deleteSession: jest.fn(() => Promise.resolve({})),
  };

  const driver = {
    database: '/local',
    createClient: jest.fn(() => tableClient),
  };

  return { driver, tableClient };
}

/** Replacement driver for ownership checks: the object only has close(). */
function makeClosableDriver() {
  return { closeCalls: 0, close: () => undefined };
}

function coreImports(
  sync = false,
  overrides: {
    driverFactory?: () => Driver | Promise<Driver>;
    poolOptions?: {
      minSize?: number;
      maxSize?: number;
      sessionTimeout?: number;
    };
    retry?: { maxAttempts?: number };
  } = {},
) {
  return [
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        endpoint: 'grpc://localhost:2136/local',
        auth: createAuth({ type: 'anonymous' }),
        encryptionProvider: new TestOnlyEncryptionProvider(),
        blindIndexProvider: new TestOnlyEncryptionProvider(),
        sync,
        ...overrides,
      }),
    }),
    TestFeatureModule,
  ];
}

describe('NestJS integration: жизненный цикл YdbCoreModule (#93)', () => {
  let openModules: TestingModule[];

  beforeEach(() => {
    openModules = [];
  });

  afterEach(async () => {
    for (const m of openModules.splice(0)) {
      await m.close().catch(() => undefined);
    }
  });

  it('двойной forRootAsync в одном процессе падает с понятной ошибкой', async () => {
    const mock = createMockExecutor();

    const first = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(first);

    await expect(
      Test.createTestingModule({
        imports: coreImports(),
      })
        .overrideProvider(YDB_DRIVER)
        .useValue({})
        .overrideProvider(YDB_QUERY)
        .useValue(mock.executor)
        .compile(),
    ).rejects.toThrow(/Duplicate YDB module initialization/);

    // Lifecycle-aware protection: after the first application closes
    // a new bootstrap is allowed (not "permanently blocked" by a flag)
    await first.close();
    openModules.pop();

    const second = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(second);

    await second.init();
    const count = await UserEntity.count({});
    expect(count).toBe(0);
  });

  it('schema sync выполняется на бутстрапе, после регистрации сущностей', async () => {
    const mock = createMockExecutor();
    const { driver, tableClient } = createFakeDriver();

    // Entities are declared only through TestFeatureModule (forFeature):
    // decorators already ran on file import and will not run again —
    // forFeature itself restores visibility in the application scope (#142)

    const module = await Test.createTestingModule({
      imports: coreImports(true),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue(driver)
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(module);

    // Before bootstrap the DI factory performs no DB queries
    expect(mock.queries).toEqual([]);
    expect(tableClient.createSession).not.toHaveBeenCalled();

    await module.init();

    const ddl = mock.queries.map((q) => q.sql);
    expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `users`'))).toBe(
      true,
    );
    expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `photos`'))).toBe(
      true,
    );

    // Entities received an executor and work after schema sync
    const count = await UserEntity.count({});
    expect(count).toBe(0);
    expect(mock.queries.some((q) => q.sql.includes('SELECT COUNT(*)'))).toBe(
      true,
    );

    expect(tableClient.deleteSession).toHaveBeenCalled();
  });

  it('ошибка schema sync доходит до init() как исходная ошибка схемы', async () => {
    const mock = createMockExecutor();
    // The users table "exists", but the uuid column has type String instead of Uuid:
    // sync must throw the original type-mismatch error.
    // The other tables do not exist — they return not-found and CREATE TABLE.
    const { driver } = createFakeDriver((path) => {
      if (path.endsWith('/users')) {
        return {
          status: StatusIds_StatusCode.SUCCESS,
          result: anyPack(
            DescribeTableResultSchema,
            create(DescribeTableResultSchema, {
              columns: [
                {
                  name: 'uuid',
                  type: create(TypeSchema, {
                    type: {
                      case: 'typeId',
                      value: Type_PrimitiveTypeId.STRING,
                    },
                  }),
                },
              ],
              primaryKey: ['uuid'],
              indexes: [],
            }),
          ),
        };
      }
      return undefined;
    });

    const module = await Test.createTestingModule({
      imports: coreImports(true),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue(driver)
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(module);

    await expect(module.init()).rejects.toThrow(
      /Schema sync failed for table "users".*column type mismatch/,
    );
  });

  it('graceful shutdown закрывает созданный модулем драйвер ровно один раз', async () => {
    const mock = createMockExecutor();
    const fakeDriver = makeClosableDriver();
    let closeCount = 0;
    fakeDriver.close = () => {
      closeCount++;
    };

    // YDB_DRIVER is not replaced: the module creates the driver itself (via driverFactory)
    const module = await Test.createTestingModule({
      imports: coreImports(false, {
        driverFactory: () => fakeDriver as unknown as Driver,
      }),
    })
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(module);

    await module.init();
    expect(closeCount).toBe(0);

    await module.close();
    expect(closeCount).toBe(1);

    // Repeated shutdown must not close the driver twice
    await module.close();
    expect(closeCount).toBe(1);

    openModules.pop();
  });

  it('драйвер, переданный снаружи, при shutdown не закрывается', async () => {
    const mock = createMockExecutor();
    const closeSpy = jest.fn(() => Promise.resolve());

    const module = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({ close: closeSpy })
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(module);

    await module.init();
    await module.close();

    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('неудача создания драйвера освобождает слот инициализации', async () => {
    // The error is the original cause (network), not a DI wrapper
    await expect(
      Test.createTestingModule({
        imports: coreImports(false, {
          driverFactory: () => Promise.reject(new Error('connection refused')),
        }),
      }).compile(),
    ).rejects.toThrow(/connection refused/);

    // The slot is released: the next bootstrap passes without a duplicate error
    const retry = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .compile();
    openModules.push(retry);
    await retry.init();
  });

  it('невалидная retry-конфигурация валидируется до создания ресурсов (#232)', async () => {
    const closeSpy = jest.fn(() => undefined);
    const driverFactory = jest.fn(
      () => ({ close: closeSpy }) as unknown as Driver,
    );

    await expect(
      Test.createTestingModule({
        imports: coreImports(false, {
          driverFactory,
          retry: { maxAttempts: 0 },
        }),
      }).compile(),
    ).rejects.toThrow(/"maxAttempts" must be an integer >= 1/);

    // Validated BEFORE the claim and driver creation: the factory is not called.
    expect(driverFactory).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();

    // The name slot is free: a repeated bootstrap with the same name succeeds.
    const retry = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .compile();
    openModules.push(retry);
    await retry.init();
  });

  it('ошибка создания executor после драйвера закрывает его и освобождает слот (#232)', async () => {
    let closeCount = 0;
    const fakeDriver = {
      get identity() {
        throw new Error('executor initialization failed');
      },
      close: () => {
        closeCount++;
      },
    };

    // SessionPool reads identity after the driver has been created.
    await expect(
      Test.createTestingModule({
        imports: coreImports(false, {
          driverFactory: () => fakeDriver as unknown as Driver,
        }),
      }).compile(),
    ).rejects.toThrow('executor initialization failed');

    // The original configuration error is propagated; the driver is closed
    // exactly once.
    expect(closeCount).toBe(1);

    // The name slot is free: a repeated bootstrap with the same name succeeds
    // and the driver is not closed again.
    const retry = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .compile();
    openModules.push(retry);
    await retry.init();
    expect(closeCount).toBe(1);
  });

  it('ошибка forFeature после драйвера закрывает его и освобождает слот (#232)', async () => {
    let closeCount = 0;
    const fakeDriver = {
      close: () => {
        closeCount++;
      },
    };

    await expect(
      Test.createTestingModule({
        imports: [
          ...coreImports(false, {
            driverFactory: () => fakeDriver as unknown as Driver,
          }),
          InvalidFeatureModule,
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    ).rejects.toThrow(/metadata validation failed/);

    // The post-driver forFeature failure releases the whole configuration:
    // the owned driver is closed exactly once and the name claim is free.
    expect(closeCount).toBe(1);

    const retry = await Test.createTestingModule({
      imports: coreImports(),
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(createMockExecutor().executor)
      .compile();
    openModules.push(retry);
    await retry.init();
    expect(closeCount).toBe(1);
  });

  it('YdbOrmModule.forRoot наследует защиту от дублей', async () => {
    const mock = createMockExecutor();
    const first = await Test.createTestingModule({
      imports: [
        YdbOrmModule.forRoot({
          useFactory: () => ({
            endpoint: 'grpc://localhost:2136/local',
            auth: createAuth({ type: 'anonymous' }),
            encryptionProvider: new TestOnlyEncryptionProvider(),
            blindIndexProvider: new TestOnlyEncryptionProvider(),
          }),
        }),
        TestFeatureModule,
      ],
    })
      .overrideProvider(YDB_DRIVER)
      .useValue({})
      .overrideProvider(YDB_QUERY)
      .useValue(mock.executor)
      .compile();
    openModules.push(first);

    await expect(
      Test.createTestingModule({ imports: coreImports() })
        .overrideProvider(YDB_DRIVER)
        .useValue({})
        .overrideProvider(YDB_QUERY)
        .useValue(mock.executor)
        .compile(),
    ).rejects.toThrow(/Duplicate YDB module initialization/);
  });

  describe('изоляция реестра сущностей между приложениями (#142)', () => {
    type AppImport = DynamicModule | Type<unknown>;

    /** Core with sync:true — the base import of the app in these tests. */
    function syncedCoreImport(): DynamicModule {
      return YdbCoreModule.forRootAsync({
        useFactory: () => ({
          endpoint: 'grpc://localhost:2136/local',
          auth: createAuth({ type: 'anonymous' }),
          encryptionProvider: new TestOnlyEncryptionProvider(),
          blindIndexProvider: new TestOnlyEncryptionProvider(),
          sync: true,
        }),
      });
    }

    /** Closes all applications opened by the test. */
    async function closeOpenModules(): Promise<void> {
      // closing a module whose init() failed rethrows the error
      // of bootstrap (Nest keeps initializationPromise) — we swallow it
      for (const m of openModules.splice(0)) {
        await m.close().catch(() => undefined);
      }
    }

    /**
     * Application with the syncedCoreImport() core and given feature imports;
     * bootstraps on the fake driver and returns DDL queries.
     */
    async function bootstrappSyncedApp(
      featureImports: AppImport[] = [],
    ): Promise<string[]> {
      const mock = createMockExecutor();
      const { driver } = createFakeDriver();
      const module = await Test.createTestingModule({
        imports: [syncedCoreImport(), ...featureImports],
      })
        .overrideProvider(YDB_DRIVER)
        .useValue(driver)
        .overrideProvider(YDB_QUERY)
        .useValue(mock.executor)
        .compile();
      openModules.push(module);
      await module.init();
      return mock.queries.map((q) => q.sql);
    }

    it('повторное приложение видит уже импортированную сущность из forFeature', async () => {
      // Regression #142: UserEntity is imported at file level, its decorator
      // will not run again (ESM module cache). Both applications declare it
      // only through forFeature — the second must restore visibility
      // itself.
      await bootstrappSyncedApp([YdbOrmModule.forFeature([UserEntity])]);
      await closeOpenModules();

      const ddl = await bootstrappSyncedApp([
        YdbOrmModule.forFeature([UserEntity]),
      ]);
      expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `users`'))).toBe(
        true,
      );
      await closeOpenModules();
    });

    it('живое приложение A не заражается сущностями неудачного B', async () => {
      @YdbEntity('scoped_own_a')
      class EntityA extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      @YdbEntity('scoped_foreign_b')
      class EntityB extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      // 1. Application A bootstraps successfully with its own entity
      const mockA = createMockExecutor();
      const { driver: drvA } = createFakeDriver();
      const appA = await Test.createTestingModule({
        imports: [syncedCoreImport(), YdbOrmModule.forFeature([EntityA])],
      })
        .overrideProvider(YDB_DRIVER)
        .useValue(drvA)
        .overrideProvider(YDB_QUERY)
        .useValue(mockA.executor)
        .compile();
      openModules.push(appA);
      await appA.init();

      // 2-3. Compiling B while A is live fails with the duplicate-core error —
      // in any provider resolution order
      const mockB = createMockExecutor();
      await expect(
        Test.createTestingModule({
          imports: [syncedCoreImport(), YdbOrmModule.forFeature([EntityB])],
        })
          .overrideProvider(YDB_DRIVER)
          .useValue({})
          .overrideProvider(YDB_QUERY)
          .useValue(mockB.executor)
          .compile(),
      ).rejects.toThrow(/Duplicate YDB module initialization/);

      // 4. A's live registry contains only its own entity; EntityB,
      // bound to the non-activated scope B, cannot get here
      const scopeA: Parameters<typeof getRegisteredYdbEntities>[0] =
        appA.get(YDB_CORE_SCOPE);
      expect(getRegisteredYdbEntities(scopeA)).toContain(EntityA);
      expect(getRegisteredYdbEntities(scopeA)).not.toContain(EntityB);

      // 5. After A closes, a fresh application sees the same already-imported
      // EntityB class and syncs normally
      await closeOpenModules();
      const ddl = await bootstrappSyncedApp([
        YdbOrmModule.forFeature([EntityB]),
      ]);
      expect(
        ddl.some((sql) => sql.startsWith('CREATE TABLE `scoped_foreign_b`')),
      ).toBe(true);
      await closeOpenModules();
    });

    it('закрытое приложение не протекает сущностями в следующее', async () => {
      @YdbEntity('scoped_a_only')
      class ScopedA extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      await bootstrappSyncedApp([YdbOrmModule.forFeature([ScopedA])]); // A
      await closeOpenModules();

      @YdbEntity('scoped_b_only')
      class ScopedB extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      // B declares only ScopedB: its sync has neither scoped_a_only,
      // nor file fixtures (users) accepted and released by scope A
      const ddl = await bootstrappSyncedApp([
        YdbOrmModule.forFeature([ScopedB]),
      ]);
      expect(
        ddl.some((sql) => sql.startsWith('CREATE TABLE `scoped_b_only`')),
      ).toBe(true);
      expect(ddl.some((sql) => sql.includes('scoped_a_only'))).toBe(false);
      expect(ddl.some((sql) => sql.startsWith('CREATE TABLE `users`'))).toBe(
        false,
      );
      await closeOpenModules();
    });

    it('после неудачного бутстрапа следующий стартует с чистым набором сущностей', async () => {
      @YdbEntity('scoped_fail')
      class ScopedFail extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      // Sync fails on scoped_fail (uuid type mismatch) — init() rejects
      const { driver: failingDriver } = createFakeDriver((path) => {
        if (path.endsWith('/scoped_fail')) {
          return {
            status: StatusIds_StatusCode.SUCCESS,
            result: anyPack(
              DescribeTableResultSchema,
              create(DescribeTableResultSchema, {
                columns: [
                  {
                    name: 'uuid',
                    type: create(TypeSchema, {
                      type: {
                        case: 'typeId',
                        value: Type_PrimitiveTypeId.INT32,
                      },
                    }),
                  },
                ],
                primaryKey: ['uuid'],
                indexes: [],
              }),
            ),
          };
        }
        return undefined;
      });

      const mockFailing = createMockExecutor();
      const failedModule = await Test.createTestingModule({
        imports: [syncedCoreImport(), YdbOrmModule.forFeature([ScopedFail])],
      })
        .overrideProvider(YDB_DRIVER)
        .useValue(failingDriver)
        .overrideProvider(YDB_QUERY)
        .useValue(mockFailing.executor)
        .compile();
      openModules.push(failedModule);

      let initError: unknown;
      try {
        await failedModule.init();
      } catch (error) {
        initError = error;
      }
      expect(initError).toBeInstanceOf(Error);
      expect((initError as Error).message).toMatch(
        /Schema sync failed for table "scoped_fail"/,
      );

      @YdbEntity('scoped_after_fail')
      class ScopedAfterFail extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      const ddl = await bootstrappSyncedApp([
        YdbOrmModule.forFeature([ScopedAfterFail]),
      ]);
      expect(
        ddl.some((sql) => sql.startsWith('CREATE TABLE `scoped_after_fail`')),
      ).toBe(true);
      expect(ddl.some((sql) => sql.includes('scoped_fail'))).toBe(false);

      await closeOpenModules();
    });

    it('сущности нескольких forFeature-модулей одного приложения видны sync', async () => {
      @YdbEntity('scoped_feat_one')
      class FeatOne extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      @YdbEntity('scoped_feat_two')
      class FeatTwo extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }

      @Module({
        imports: [YdbOrmModule.forFeature([FeatOne])],
      })
      class FeatureOneModule {}

      @Module({
        imports: [YdbOrmModule.forFeature([FeatTwo])],
      })
      class FeatureTwoModule {}

      const ddl = await bootstrappSyncedApp([
        FeatureOneModule,
        FeatureTwoModule,
      ]);
      expect(
        ddl.some((sql) => sql.startsWith('CREATE TABLE `scoped_feat_one`')),
      ).toBe(true);
      expect(
        ddl.some((sql) => sql.startsWith('CREATE TABLE `scoped_feat_two`')),
      ).toBe(true);

      await closeOpenModules();
    });

    it('повторная регистрация той же сущности идемпотентна', () => {
      // The class enters the detached set and leaves nothing polluted behind
      @YdbEntity('scoped_dup_reg')
      class DupReg extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }
      registerYdbEntity(DupReg);
      registerYdbEntity(DupReg);
      registerYdbEntity(DupReg);

      expect(
        getRegisteredYdbEntities().filter((c) => c === DupReg),
      ).toHaveLength(1);
    });

    it('вне Nest-приложения реестр по-прежнему глобальный', () => {
      // No application is live: getRegisteredYdbEntities returns the whole
      // registry accumulated over the process lifetime, including classes of closed
      // applications — CLI/standalone behavior is unchanged (#142)
      const entities = getRegisteredYdbEntities();
      expect(entities).toContain(UserEntity);
      expect(entities).toContain(UserRoleEntity);
      expect(entities).toContain(PhotoEntity);
    });
  });
});
