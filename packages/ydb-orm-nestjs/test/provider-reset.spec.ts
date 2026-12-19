import 'reflect-metadata';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { Module } from '@nestjs/common';
import { createAuth } from '@ycforge/auth';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_DRIVER,
  YDB_QUERY,
  createActiveRecordEntityProvider,
} from '../src/index.js';
import type {
  YdbEncryptionProvider,
  YdbBlindIndexProvider,
  YdbOrmScope,
} from '@ycforge/ydb-orm';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  createOrmScope,
  getEntityOrmScope,
} from '@ycforge/ydb-orm';
import { getEntityRuntime } from '@ycforge/ydb-orm/internal';
import { PhotoEntity } from './fixtures/photo/photo.entity.js';
import { createMockExecutor, MockExecutor } from './helpers/mock-executor.js';

@Module({
  imports: [YdbOrmModule.forFeature([PhotoEntity])],
})
class TestFeatureModule {}

/** Entity without encrypted fields — verifies factory-level resets. */
@YdbEntity('reset_plain')
class ResetPlain extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  name!: string;
}

/** Tagged provider stubs: the value shows which one was used. */
function makeTaggedProviders(tag: string): {
  encryptionProvider: YdbEncryptionProvider;
  blindIndexProvider: YdbBlindIndexProvider;
} {
  return {
    encryptionProvider: {
      encrypt: (_plaintext: string) =>
        Promise.resolve(new TextEncoder().encode(`enc:${tag}`)),
      decrypt: (ciphertext: Uint8Array) =>
        Promise.resolve(
          new TextDecoder().decode(ciphertext).replace(/^enc:/, ''),
        ),
    },
    blindIndexProvider: {
      hash: (plaintext: string) => Promise.resolve(`bi:${tag}:${plaintext}`),
    },
  };
}

async function bootstrap(
  providers: {
    encryptionProvider?: YdbEncryptionProvider;
    blindIndexProvider?: YdbBlindIndexProvider;
  },
  rows: any[][] = [[]],
): Promise<{ mock: MockExecutor; close: () => Promise<void> }> {
  const mock = createMockExecutor(rows);
  const module = await Test.createTestingModule({
    imports: [
      YdbCoreModule.forRootAsync({
        useFactory: () => ({
          endpoint: 'grpc://localhost:2136/local',
          auth: createAuth({ type: 'anonymous' }),
          ...providers,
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

  return { mock, close: () => module.close() };
}

describe('NestJS integration: сброс провайдеров при повторном бутстрапе', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    // Clean entity runtime state between tests
    for (const e of [PhotoEntity, ResetPlain]) {
      e.setExecutor(undefined);
      e.setEncryptionProvider(undefined);
      e.setBlindIndexProvider(undefined);
    }
  });

  it('повторный бутстрап подменяет провайдеры новыми', async () => {
    const first = await bootstrap(makeTaggedProviders('A'));
    cleanup = first.close;
    await first.close();

    const second = await bootstrap(makeTaggedProviders('B'));
    cleanup = second.close;

    const photo = new PhotoEntity();
    photo.title = 'Sunset';
    photo.author_email = 'a@b.c';
    await PhotoEntity.save(photo);

    // New providers are used, not the ones left from the previous bootstrap
    const [upsert] = second.mock.queries;
    expect((upsert.params.author_email as any).value).toEqual(
      new TextEncoder().encode('enc:B'),
    );
    expect((upsert.params.author_email_bi as any).value).toBe('bi:B:a@b.c');
  });

  it('бутстрап без провайдеров не проходит молча: валидация называет сущность', async () => {
    const first = await bootstrap(makeTaggedProviders('A'));
    cleanup = first.close;
    await first.close();

    // PhotoEntity has @YdbEncrypted fields — bootstrap without encryptionProvider
    // must fail with a clear error instead of keeping previous providers.
    await expect(bootstrap({})).rejects.toThrow(
      /PhotoEntity[\s\S]*metadata validation failed[\s\S]*no encryptionProvider is configured/,
    );
  });

  it('createActiveRecordEntityProvider: повторный вызов без провайдеров сбрасывает их', async () => {
    const provider = createActiveRecordEntityProvider(ResetPlain);
    const useFactory = (
      provider as unknown as {
        useFactory: (
          db: any,
          opts: any,
          encryptionProvider?: YdbEncryptionProvider,
          blindIndexProvider?: YdbBlindIndexProvider,
        ) => Promise<unknown>;
      }
    ).useFactory;
    const opts = {
      endpoint: 'grpc://localhost:2136/local',
      auth: createAuth({ type: 'anonymous' }),
    };
    const db = createMockExecutor().executor;
    const { encryptionProvider, blindIndexProvider } = makeTaggedProviders('A');

    await useFactory(db, opts, encryptionProvider, blindIndexProvider);
    expect(getEntityRuntime(ResetPlain).encryptionProvider).toBe(
      encryptionProvider,
    );
    expect(getEntityRuntime(ResetPlain).blindIndexProvider).toBe(
      blindIndexProvider,
    );

    // Repeated initialization without providers explicitly resets to undefined
    await useFactory(db, opts, undefined, undefined);
    expect(getEntityRuntime(ResetPlain).encryptionProvider).toBeUndefined();
    expect(getEntityRuntime(ResetPlain).blindIndexProvider).toBeUndefined();
  });

  it('createActiveRecordEntityProvider: сбой конфигурации откатывает ранее сконфигурированную сущность (#200)', async () => {
    const provider = createActiveRecordEntityProvider(ResetPlain);
    const useFactory = (
      provider as unknown as {
        useFactory: (
          db: any,
          opts: any,
          encryptionProvider?: YdbEncryptionProvider,
          blindIndexProvider?: YdbBlindIndexProvider,
          _validationProvider?: unknown,
          _entityAppScope?: unknown,
          ormScope?: YdbOrmScope,
        ) => Promise<unknown>;
      }
    ).useFactory;

    const opts = {
      endpoint: 'grpc://localhost:2136/local',
      auth: createAuth({ type: 'anonymous' }),
      uuidVersion: 'v4' as const,
    };
    const scope = createOrmScope('factory-rollback-scope', {
      transactions: { ambient: true },
    });
    const firstDb = createMockExecutor().executor;
    const secondDb = createMockExecutor().executor;
    const { encryptionProvider, blindIndexProvider } = makeTaggedProviders('A');

    // 1. Successful configuration — the entity is configured before the failing call.
    await useFactory(
      firstDb,
      opts,
      encryptionProvider,
      blindIndexProvider,
      undefined,
      undefined,
      scope,
    );

    const before = getEntityRuntime(ResetPlain);
    const repositoryBefore = before.repository;
    expect(repositoryBefore).toBeDefined();
    expect(before.scope).toBe(scope);

    // 2. The second configuration mutates the runtime (new executor, uuid v7,
    //    providers are reset, repository is recreated), then it fails.
    const setExecutorSpy = jest.spyOn(ResetPlain, 'setExecutor');
    setExecutorSpy.mockImplementationOnce(() => {
      throw new Error('simulated configuration failure');
    });

    try {
      await expect(
        useFactory(
          secondDb,
          opts,
          undefined,
          undefined,
          undefined,
          undefined,
          scope,
        ),
      ).rejects.toThrow('simulated configuration failure');
    } finally {
      setExecutorSpy.mockRestore();
    }

    // 3. The runtime is restored EXACTLY to the previous state — by reference.
    const after = getEntityRuntime(ResetPlain);
    expect(after.executor).toBe(firstDb);
    expect(after.encryptionProvider).toBe(encryptionProvider);
    expect(after.blindIndexProvider).toBe(blindIndexProvider);
    expect(after.uuidGenerator).toBe(before.uuidGenerator);
    expect(after.scope).toBe(scope);
    expect(after.transactions).toBe(scope.transactions);
    expect(after.repository).toBe(repositoryBefore);

    // 4. Ownership is unchanged: the entity stays with its scope.
    expect(getEntityOrmScope(ResetPlain)).toBe(scope);
  });
});
