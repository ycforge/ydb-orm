import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { Module } from '@nestjs/common';
import { CredentialsProvider } from '@ydbjs/auth';
import { createAuth } from '@ycforge/auth';
import {
  YdbCoreModule,
  YDB_CREDENTIALS_PROVIDER,
  YDB_DRIVER,
  YDB_QUERY,
  type YdbOptionsFactory,
} from '../src/index.js';
import type { YdbModuleOptions } from '@ycforge/ydb-orm';
import type { TestingModule } from '@nestjs/testing';
import { createMockExecutor } from './helpers/mock-executor.js';

/**
 * Regression tests #96: a custom CredentialsProvider in module options.
 *
 * No network: the driver and executor are replaced via overrideProvider.
 * The fact that the provider reaches createDriver is covered by the unit spec
 * src/core/driver.spec.ts (the Driver stub records constructor arguments);
 * here we verify module DI wiring: the YDB_CREDENTIALS_PROVIDER token
 * resolves to exactly the configured provider — that is what is injected
 * by the YDB_DRIVER factory into createDriver().
 */

/** Test provider implementation with a marker. */
class TaggedCredentialsProvider extends CredentialsProvider {
  constructor(private readonly tag: string) {
    super();
  }
  getToken(): Promise<string> {
    return Promise.resolve(`token:${this.tag}`);
  }
}

/** useExisting pattern: an existing config that returns module options. */
class TaggedCredentialsConfig implements YdbOptionsFactory {
  constructor(private readonly provider: CredentialsProvider) {}
  createYdbOptions(): YdbModuleOptions {
    return {
      endpoint: 'grpc://localhost:2136/local',
      auth: createAuth({ type: 'anonymous' }),
      credentialsProvider: this.provider,
      sync: false,
    };
  }
}

@Module({
  providers: [TaggedCredentialsConfig],
  exports: [TaggedCredentialsConfig],
})
class ConfigHolderModule {}

async function bootstrapWithOptions(
  options: Partial<YdbModuleOptions>,
): Promise<{ moduleRef: TestingModule; close: () => Promise<void> }> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      YdbCoreModule.forRootAsync({
        useFactory: () => ({
          endpoint: 'grpc://localhost:2136/local',
          auth: createAuth({ type: 'anonymous' }),
          sync: false as const,
          ...options,
        }),
      }),
    ],
  })
    .overrideProvider(YDB_DRIVER)
    .useValue({})
    .overrideProvider(YDB_QUERY)
    .useValue(createMockExecutor().executor)
    .compile();

  return { moduleRef, close: () => moduleRef.close() };
}

async function bootstrapUseExisting(
  provider: CredentialsProvider,
): Promise<{ moduleRef: TestingModule; close: () => Promise<void> }> {
  const config = new TaggedCredentialsConfig(provider);
  const moduleRef = await Test.createTestingModule({
    imports: [
      YdbCoreModule.forRootAsync({
        useExisting: TaggedCredentialsConfig,
        imports: [ConfigHolderModule],
      }),
    ],
  })
    .overrideProvider(TaggedCredentialsConfig)
    .useValue(config)
    .overrideProvider(YDB_DRIVER)
    .useValue({})
    .overrideProvider(YDB_QUERY)
    .useValue(createMockExecutor().executor)
    .compile();

  return { moduleRef, close: () => moduleRef.close() };
}

describe('NestJS integration: кастомный CredentialsProvider (#96)', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it('useFactory: кастомный провайдер резолвится из токена YDB_CREDENTIALS_PROVIDER', async () => {
    const custom = new TaggedCredentialsProvider('factory');
    const boot = await bootstrapWithOptions({ credentialsProvider: custom });
    cleanup = boot.close;

    expect(boot.moduleRef.get(YDB_CREDENTIALS_PROVIDER)).toBe(custom);
  });

  it('useExisting: провайдер из готовой конфигурации попадает в DI', async () => {
    const custom = new TaggedCredentialsProvider('existing');
    const boot = await bootstrapUseExisting(custom);
    cleanup = boot.close;

    expect(boot.moduleRef.get(YDB_CREDENTIALS_PROVIDER)).toBe(custom);
  });

  it('конфликт credentialsProvider и driverOptions.credentialsProvider — понятная ошибка компиляции', async () => {
    await expect(
      bootstrapWithOptions({
        credentialsProvider: new TaggedCredentialsProvider('custom'),
        driverOptions: {
          credentialsProvider: new TaggedCredentialsProvider('low-level'),
        },
      }),
    ).rejects.toThrow(/Conflicting YDB credentials configuration/);
  });

  it('без кастомного провайдера используется auth (AuthManager)', async () => {
    const boot = await bootstrapWithOptions({});
    cleanup = boot.close;

    const resolved = boot.moduleRef.get(YDB_CREDENTIALS_PROVIDER);
    expect(resolved.constructor.name).toBe('AnonymousCredentialsProvider');
  });

  it('повторный бутстрап подменяет провайдер; сброс возвращает провайдер по auth', async () => {
    const first = new TaggedCredentialsProvider('A');
    const firstBoot = await bootstrapWithOptions({
      credentialsProvider: first,
    });
    cleanup = firstBoot.close;
    expect(firstBoot.moduleRef.get(YDB_CREDENTIALS_PROVIDER)).toBe(first);
    await firstBoot.close();

    const second = new TaggedCredentialsProvider('B');
    const secondBoot = await bootstrapWithOptions({
      credentialsProvider: second,
    });
    cleanup = secondBoot.close;
    expect(secondBoot.moduleRef.get(YDB_CREDENTIALS_PROVIDER)).toBe(second);
    await secondBoot.close();

    const defaultBoot = await bootstrapWithOptions({});
    cleanup = defaultBoot.close;
    const resolved = defaultBoot.moduleRef.get(YDB_CREDENTIALS_PROVIDER);
    expect(resolved).not.toBe(first);
    expect(resolved).not.toBe(second);
    expect(resolved.constructor.name).toBe('AnonymousCredentialsProvider');
  });
});
