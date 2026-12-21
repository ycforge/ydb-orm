import 'reflect-metadata';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
} from '@ycforge/ydb-orm';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_QUERY,
  getEncryptionManagerToken,
  getRepositoryToken,
  getScopedToken,
  type YdbOptionsFactory,
} from '../src/index.js';
import { getEncryptionRuntimeToken } from '../src/encryption/encryption.tokens.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { baseOptions, encryptionOptions } from './helpers/envelope-nest.js';
import { NestEnvelopeDocument } from './fixtures/envelope/nest-envelope.entities.js';

@YdbEntity('np_users')
class NestPrefixUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;
  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('np_countries', { ignoreGlobalPrefix: true })
class NestPrefixCountry extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;
  @YdbColumn('Utf8')
  declare title: string;
}

@YdbEntity('np_reports')
class NestPrefixReport extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;
}

@YdbEntity('np_conflict')
class NestPrefixConflictA extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;
}

@YdbEntity('b_np_conflict', { ignoreGlobalPrefix: true })
class NestPrefixConflictB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: string;
}

function options(prefix?: string): any {
  return {
    ...baseOptions(),
    ...(prefix !== undefined ? { prefix } : {}),
  };
}

describe('NestJS: table prefix wiring (#315)', () => {
  const openModules: TestingModule[] = [];
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

  afterEach(async () => {
    for (const module of openModules.splice(0)) {
      await module.close().catch(() => undefined);
    }
    warnSpy.mockClear();
  });

  it('forRootAsync useFactory + forFeature routes SQL to prefixed tables and honors ignoreGlobalPrefix', async () => {
    const exec = createMockExecutor();
    const module = await Test.createTestingModule({
      imports: [
        YdbOrmModule.forRoot({
          useFactory: () => options('billing_'),
        }),
        YdbOrmModule.forFeature([NestPrefixUser, NestPrefixCountry]),
      ],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(exec.executor)
      .compile();
    openModules.push(module);
    await module.init();

    await NestPrefixUser.findAll();
    await NestPrefixCountry.findAll();
    expect(exec.queries.map((q) => q.sql)).toEqual([
      expect.stringContaining('FROM `billing_np_users`'),
      expect.stringContaining('FROM `np_countries`'),
    ]);
    expect(exec.queries[1].sql).not.toContain('billing_np_countries');
    // Repository DI works with the prefixed entity.
    expect(module.get(getRepositoryToken(NestPrefixUser))).toBeDefined();
  });

  it('supports repository.withPrefix own-table overrides from DI without changing the base repository', async () => {
    const exec = createMockExecutor();
    const module = await Test.createTestingModule({
      imports: [
        YdbOrmModule.forRoot({
          useFactory: () => options('billing_'),
        }),
        YdbOrmModule.forFeature([NestPrefixUser]),
      ],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(exec.executor)
      .compile();
    openModules.push(module);
    await module.init();

    const repository = module.get<any>(getRepositoryToken(NestPrefixUser));
    await repository.findAll();
    const override = repository.withPrefix('svc_');
    expect(override).not.toBe(repository);
    await override.findAll();
    await repository.findAll();
    expect(exec.queries.map((q) => q.sql)).toEqual([
      expect.stringContaining('FROM `billing_np_users`'),
      expect.stringContaining('FROM `svc_np_users`'),
      expect.stringContaining('FROM `billing_np_users`'),
    ]);
    await NestPrefixUser.findAll();
    expect(exec.queries[3].sql).toContain('FROM `billing_np_users`');
  });

  it('supports useClass and useExisting factory variants', async () => {
    class Factory implements YdbOptionsFactory {
      createYdbOptions() {
        return options('cls_');
      }
    }
    const exec = createMockExecutor();
    const module = await Test.createTestingModule({
      imports: [
        YdbOrmModule.forRoot({ useClass: Factory }),
        YdbOrmModule.forFeature([NestPrefixReport]),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'default'))
      .useValue(exec.executor)
      .compile();
    openModules.push(module);
    await module.init();
    await NestPrefixReport.findAll();
    expect(exec.queries[0].sql).toContain('`cls_np_reports`');
    await module.close();

    class ExistingFactory implements YdbOptionsFactory {
      createYdbOptions() {
        return options('ex_');
      }
    }
    const exec2 = createMockExecutor();
    const module2 = await Test.createTestingModule({
      imports: [
        {
          module: class FactoryModule {},
          global: true,
          providers: [{ provide: ExistingFactory, useClass: ExistingFactory }],
          exports: [ExistingFactory],
        },
        YdbOrmModule.forRoot({ useExisting: ExistingFactory }),
        YdbOrmModule.forFeature([NestPrefixReport]),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'default'))
      .useValue(exec2.executor)
      .compile();
    openModules.push(module2);
    await module2.init();
    await NestPrefixReport.findAll();
    expect(exec2.queries[0].sql).toContain('`ex_np_reports`');
  });

  it('rejects an invalid prefix before creating the driver', async () => {
    const driverFactory = jest.fn(() => ({ close: () => undefined }) as any);
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            useFactory: () => ({
              ...baseOptions(),
              driverFactory,
              prefix: '',
            }),
          }),
          YdbOrmModule.forFeature([NestPrefixUser]),
        ],
      }).compile(),
    ).rejects.toMatchObject({ code: 'INVALID_TABLE_PREFIX' });
    expect(driverFactory).not.toHaveBeenCalled();
  });

  it('validates physical collisions at bootstrap even with sync disabled and cleans up', async () => {
    let closed = 0;
    const driverFactory = jest.fn(
      () =>
        ({
          close: () => {
            closed += 1;
          },
        }) as any,
    );
    const exec = createMockExecutor();
    const failed = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            ...baseOptions(),
            driverFactory,
            prefix: 'b_',
            sync: false,
          }),
        }),
        YdbOrmModule.forFeature([NestPrefixConflictA, NestPrefixConflictB]),
      ],
    })
      .overrideProvider(YDB_QUERY)
      .useValue(exec.executor)
      .compile();
    await expect(failed.init()).rejects.toThrow(
      /Duplicate table name "b_np_conflict"/,
    );
    // Cleanup closed the owned driver and released the connection name/scope.
    expect(closed).toBe(1);

    // Retry on the default connection with the SAME entity classes: they must
    // have been re-claimable (no stale ownership after the failed bootstrap).
    const retryExec = createMockExecutor();
    const retry = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            ...baseOptions(),
            driverFactory,
            prefix: 'other_',
            sync: false,
          }),
        }),
        YdbOrmModule.forFeature([NestPrefixConflictA, NestPrefixConflictB]),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'default'))
      .useValue(retryExec.executor)
      .compile();
    openModules.push(retry);
    await expect(retry.init()).resolves.toBeDefined();
    await NestPrefixConflictA.findAll();
    await NestPrefixConflictB.findAll();
    expect(retryExec.queries[0].sql).toContain('FROM `other_np_conflict`');
    expect(retryExec.queries[1].sql).toContain('FROM `b_np_conflict`');
    expect(driverFactory).toHaveBeenCalledTimes(2);
  });

  it('warns once per pair for a duplicate non-empty prefix and sorts names', async () => {
    const execZ = createMockExecutor();
    const execA = createMockExecutor();
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          name: 'zeta',
          useFactory: () => options('shared_'),
        }),
        YdbCoreModule.forRootAsync({
          name: 'alpha',
          useFactory: () => options('shared_'),
        }),
        YdbOrmModule.forFeature([NestPrefixUser], 'zeta'),
        YdbOrmModule.forFeature([NestPrefixReport], 'alpha'),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'zeta'))
      .useValue(execZ.executor)
      .overrideProvider(getScopedToken(YDB_QUERY, 'alpha'))
      .useValue(execA.executor)
      .compile();
    openModules.push(module);
    await module.init();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'YDB table prefix "shared_" is shared by active connections "alpha" and "zeta"; their table names may overlap.',
    );
    // Same-name duplicate is still an error, not a warning.
    warnSpy.mockClear();
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'same',
            useFactory: () => options('s_'),
          }),
          YdbCoreModule.forRootAsync({
            name: 'same',
            useFactory: () => options('s_'),
          }),
        ],
      }).compile(),
    ).rejects.toThrow(/Duplicate YDB module initialization/);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('supports prefixed ↔ unprefixed default transitions after shutdown', async () => {
    const prefixedExec = createMockExecutor();
    const prefixed = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => options('tr_'),
        }),
        YdbOrmModule.forFeature([NestPrefixUser]),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'default'))
      .useValue(prefixedExec.executor)
      .compile();
    await prefixed.init();
    await NestPrefixUser.findAll();
    expect(prefixedExec.queries[0].sql).toContain('`tr_np_users`');
    await prefixed.close();

    const plainExec = createMockExecutor();
    const plain = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => options(),
        }),
        YdbOrmModule.forFeature([NestPrefixUser]),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'default'))
      .useValue(plainExec.executor)
      .compile();
    openModules.push(plain);
    await plain.init();
    await NestPrefixUser.findAll();
    expect(plainExec.queries[0].sql).toContain('`np_users`');
    expect(plainExec.queries[0].sql).not.toContain('tr_np_users');
  });

  it('scopes the encryption manager and internal tables with the connection prefix', async () => {
    const alpha = encryptionOptions('alpha');
    const exec = createMockExecutor([[], [[{ c: 0 }]], [[{ c: 0 }]]], {
      sequential: true,
    });
    const module = await Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          useFactory: () => ({
            ...baseOptions(),
            prefix: 'p_',
            ...alpha,
          }),
        }),
        YdbOrmModule.forFeature([NestEnvelopeDocument]),
      ],
    })
      .overrideProvider(getScopedToken(YDB_QUERY, 'default'))
      .useValue(exec.executor)
      .compile();
    openModules.push(module);
    await module.init();

    const runtime = module.get(getEncryptionRuntimeToken());
    expect(runtime.jobTableName).toBe('p_alpha_jobs');
    expect(runtime.auditTableName).toBe('p_alpha_audit');
    const manager = module.get(getEncryptionManagerToken());
    expect(manager).toBeDefined();
    const status = await manager.status();
    expect(status.entities.map((e: any) => e.tableName)).toEqual([
      'p_nest_env_documents',
    ]);
    const sqls = exec.queries.map((q) => q.sql).join('\n');
    expect(sqls).toContain('`p_alpha_jobs`');
    expect(sqls).toContain('`p_nest_env_documents`');
    expect(sqls).not.toContain('p_p_');
    expect(sqls).not.toContain('FROM `alpha_jobs`');
  });
});
