import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { createAuth } from '@ycforge/auth';
import type { Driver } from '@ydbjs/core';
import {
  YdbSchemaSyncer,
  YdbTekKeyCache,
  getDefaultOrmScope,
  getEncryptionManager,
  getEntityOrmScope,
} from '@ycforge/ydb-orm';
import {
  getAttachedEncryptionRuntime,
  type YdbEncryptionRuntime,
} from '@ycforge/ydb-orm/internal';
import * as nestApi from '../src/index.js';
import {
  YdbCoreModule,
  YdbOrmModule,
  YDB_CORE_LIFECYCLE,
  YDB_ORM_SCOPE,
  YDB_QUERY,
  getCoreCleanupToken,
  getEncryptionManagerToken,
  getScopedToken,
  getTopicsToken,
} from '../src/index.js';
import { getEncryptionRuntimeToken } from '../src/encryption/encryption.tokens.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { baseOptions, encryptionOptions } from './helpers/envelope-nest.js';
import {
  NestEnvelopeDocument,
  NestEnvelopeInvalidEntity,
} from './fixtures/envelope/nest-envelope.entities.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(__dirname, '..', 'src');

describe('NestJS: envelope encryption lifecycle (WS6a)', () => {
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

  it('validates encryption options before any driver work', async () => {
    const driverFactory = jest.fn(() => ({ close: () => undefined }));
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            useFactory: () => ({
              ...baseOptions(),
              driverFactory: driverFactory as unknown as () => Driver,
              encryption: { mode: undefined } as never,
            }),
          }),
        ],
      }).compile(),
    ).rejects.toThrow(/"encryption\.mode" is required/);
    expect(driverFactory).not.toHaveBeenCalled();

    // readFallback without a legacy provider is the same class of bootstrap
    // error: rejected during options resolution, no driver work.
    const { encryption } = encryptionOptions('fallback');
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'fallback',
            useFactory: () => ({
              ...baseOptions(),
              driverFactory: driverFactory as unknown as () => Driver,
              encryption: {
                ...encryption,
                legacy: { readFallback: true },
              },
            }),
          }),
        ],
      }).compile(),
    ).rejects.toThrow(
      /legacy.readFallback is enabled but no legacy encryption provider/,
    );
    expect(driverFactory).not.toHaveBeenCalled();
  });

  it('never echoes a secret-shaped unknown mode in bootstrap errors', async () => {
    const sentinel = 'sk-live-0123456789abcdef';
    let message = '';
    try {
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            useFactory: () => ({
              ...baseOptions(),
              encryption: { mode: sentinel } as never,
            }),
          }),
        ],
      }).compile();
      throw new Error('expected bootstrap to fail');
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain(
      '"encryption.mode" must be one of: legacy, full, per-tenant, per-entity',
    );
    expect(message).not.toContain(sentinel);
  });

  it('executor failure cleans topics before the driver and frees the name last', async () => {
    const events: string[] = [];
    let markCloseStarted!: () => void;
    const closeStarted = new Promise<void>((resolve) => {
      markCloseStarted = resolve;
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const driver = {
      get identity() {
        throw new Error('executor initialization failed');
      },
      close: () => {
        events.push('driver');
        markCloseStarted();
        return closeGate;
      },
    };
    const topics = {
      close: () => {
        events.push('topics');
        return Promise.resolve();
      },
    };
    const { encryption } = encryptionOptions('execfail');

    const compilation = Test.createTestingModule({
      imports: [
        YdbCoreModule.forRootAsync({
          name: 'execfail',
          useFactory: () => ({
            ...baseOptions(),
            encryption,
            driverFactory: () => driver as unknown as Driver,
          }),
        }),
      ],
    })
      .overrideProvider(getTopicsToken('execfail'))
      .useValue(topics)
      .compile();
    const outcome = compilation.then(
      () => undefined,
      (error: unknown) => error,
    );

    // The ordered cleanup has reached the gated driver close; topics were
    // closed first and the connection name is still held.
    await closeStarted;
    expect(events).toEqual(['topics', 'driver']);
    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'execfail',
            useFactory: () => baseOptions(),
          }),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    ).rejects.toThrow(/Duplicate YDB module initialization/);

    releaseClose();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'executor initialization failed',
    );

    // Releasing the name last makes an immediate same-name retry possible.
    const retry = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'execfail',
            useFactory: () => baseOptions(),
          }),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await retry.init();
  });

  it('a default-scope re-bootstrap with identical options allocates a fresh runtime', async () => {
    const { encryption } = encryptionOptions('restart');
    const options = { ...baseOptions(), encryption };

    const first = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({ useFactory: () => options }),
          YdbOrmModule.forFeature([NestEnvelopeDocument]),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await first.init();
    const firstRuntime = first.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken(),
    );
    const scope = first.get(getScopedToken(YDB_ORM_SCOPE, 'default'));
    await first.close();
    expect(getAttachedEncryptionRuntime(scope)).toBeUndefined();

    const second = track(
      await Test.createTestingModule({
        imports: [
          // Identical options object: without detaching, the disposed runtime
          // would satisfy the reuse check and be handed out again.
          YdbCoreModule.forRootAsync({ useFactory: () => options }),
          YdbOrmModule.forFeature([NestEnvelopeDocument]),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await second.init();
    const secondRuntime = second.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken(),
    );

    expect(getAttachedEncryptionRuntime(scope)).toBe(secondRuntime);
    expect(secondRuntime).not.toBe(firstRuntime);
    expect(second.get(getEncryptionManagerToken())).toBeDefined();
  });

  it('a retained cleanup callback cannot tear down a restarted configuration', async () => {
    const { encryption } = encryptionOptions('stale');
    const options = { ...baseOptions(), encryption };
    const create = async () =>
      track(
        await Test.createTestingModule({
          imports: [
            YdbCoreModule.forRootAsync({ useFactory: () => options }),
            YdbOrmModule.forFeature([NestEnvelopeDocument]),
          ],
        })
          .overrideProvider(YDB_QUERY)
          .useValue(createMockExecutor().executor)
          .compile(),
      );

    const first = await create();
    await first.init();
    const staleCleanup = first.get<() => Promise<void>>(getCoreCleanupToken());
    const firstManager = first.get(getEncryptionManagerToken());
    const scope = first.get(getScopedToken(YDB_ORM_SCOPE, 'default'));
    await first.close();
    expect(getAttachedEncryptionRuntime(scope)).toBeUndefined();

    // Successful restart on the same (default) scope with identical options.
    const second = await create();
    await second.init();
    const secondRuntime = second.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken(),
    );
    const secondManager = second.get(getEncryptionManagerToken());
    expect(getAttachedEncryptionRuntime(scope)).toBe(secondRuntime);
    expect(secondManager).not.toBe(firstManager);

    // The retained callback of the old module joins its memoized cleanup; it
    // must not detach the replacement manager, clear its entity registrations
    // or release the new configuration's state.
    await staleCleanup();
    await staleCleanup();

    expect(getAttachedEncryptionRuntime(scope)).toBe(secondRuntime);
    expect(getEncryptionManager(scope)).toBe(secondManager);
    expect(getEntityOrmScope(NestEnvelopeDocument)?.name).toBe('default');
    expect(second.get(getEncryptionManagerToken())).toBe(secondManager);
  });

  it('credentials failure disposes the runtime and retries with the same options', async () => {
    const { encryption } = encryptionOptions('cred');
    const failingAuth = {
      get config(): never {
        throw new Error('credentials adapter failed');
      },
    } as never;
    const options = {
      ...baseOptions(),
      auth: failingAuth,
      encryption,
    };

    await expect(
      Test.createTestingModule({
        imports: [YdbCoreModule.forRootAsync({ useFactory: () => options })],
      }).compile(),
    ).rejects.toThrow('credentials adapter failed');

    // The runtime provider runs BEFORE credentials, so its failure path can
    // dispose an already attached runtime and no pending sibling attaches it
    // after the name was released.
    const scope = getDefaultOrmScope();
    expect(getAttachedEncryptionRuntime(scope)).toBeUndefined();

    const retry = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            useFactory: () => ({
              ...options,
              auth: createAuth({ type: 'anonymous' }),
            }),
          }),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await retry.init();

    const retryRuntime = retry.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken(),
    );
    expect(getAttachedEncryptionRuntime(scope)).toBe(retryRuntime);
    expect(getEncryptionManager(scope)).toBe(
      retry.get(getEncryptionManagerToken()),
    );
  });

  it('concurrent shutdown invocations both await the same teardown', async () => {
    const events: string[] = [];
    let markTopicsStarted!: () => void;
    const topicsStarted = new Promise<void>((resolve) => {
      markTopicsStarted = resolve;
    });
    let releaseTopics!: () => void;
    const topicsGate = new Promise<void>((resolve) => {
      releaseTopics = resolve;
    });
    const topics = {
      close: () => {
        events.push('topics');
        markTopicsStarted();
        return topicsGate;
      },
    };
    const driver = {
      close: () => {
        events.push('driver');
      },
    };
    const { encryption } = encryptionOptions('concurrent');

    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'concurrent',
            useFactory: () => ({
              ...baseOptions(),
              encryption,
              driverFactory: () => driver as unknown as Driver,
            }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeDocument], 'concurrent'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .overrideProvider(getTopicsToken('concurrent'))
        .useValue(topics)
        .compile(),
    );
    await module.init();

    const lifecycle = module.get<{ onApplicationShutdown(): Promise<void> }>(
      getScopedToken(YDB_CORE_LIFECYCLE, 'concurrent'),
    );
    let firstDone = false;
    let secondDone = false;
    const first = lifecycle.onApplicationShutdown().then(() => {
      firstDone = true;
    });
    const second = lifecycle.onApplicationShutdown().then(() => {
      secondDone = true;
    });

    // Teardown is gated at topics.close(): neither caller may observe
    // completion, and the connection name is still held.
    await topicsStarted;
    const firstDoneWhileGated = firstDone;
    const secondDoneWhileGated = secondDone;
    try {
      await expect(
        Test.createTestingModule({
          imports: [
            YdbCoreModule.forRootAsync({
              name: 'concurrent',
              useFactory: () => baseOptions(),
            }),
          ],
        })
          .overrideProvider(YDB_QUERY)
          .useValue(createMockExecutor().executor)
          .compile(),
      ).rejects.toThrow(/Duplicate YDB module initialization/);
    } finally {
      releaseTopics();
    }
    await Promise.all([first, second]);

    expect(firstDoneWhileGated).toBe(false);
    expect(secondDoneWhileGated).toBe(false);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(events).toEqual(['topics', 'driver']);
    expect(getEntityOrmScope(NestEnvelopeDocument)).toBeUndefined();

    // The name is released last: an immediate same-name bootstrap succeeds.
    const retry = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'concurrent',
            useFactory: () => baseOptions(),
          }),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await retry.init();
  });

  it('disposes the runtime before topics, driver and entity-scope release', async () => {
    const events: string[] = [];
    let scopeAtDriverClose: string | undefined;
    const { encryption } = encryptionOptions('lifecycle');
    const driver = {
      close: () => {
        events.push('driver');
        scopeAtDriverClose = getEntityOrmScope(NestEnvelopeDocument)?.name;
      },
    };
    const topics = {
      close: () => {
        events.push('topics');
        return Promise.resolve();
      },
    };

    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'lifecycle',
            useFactory: () => ({
              ...baseOptions(),
              encryption,
              driverFactory: () => driver as unknown as Driver,
            }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeDocument], 'lifecycle'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .overrideProvider(getTopicsToken('lifecycle'))
        .useValue(topics)
        .compile(),
    );
    await module.init();

    const runtime = module.get<YdbEncryptionRuntime>(
      getEncryptionRuntimeToken('lifecycle'),
    );
    const scope = module.get(getScopedToken(YDB_ORM_SCOPE, 'lifecycle'));
    const manager = module.get(getEncryptionManagerToken('lifecycle'));
    expect(getAttachedEncryptionRuntime(scope)).toBe(runtime);
    expect(getEncryptionManager(scope)).toBe(manager);

    const originalDispose = runtime.dispose.bind(runtime);
    const dispose = jest.fn(async () => {
      events.push('encryption');
      await originalDispose();
    });
    (runtime as { dispose: () => Promise<void> }).dispose = dispose;

    await module.close();

    expect(events).toEqual(['encryption', 'topics', 'driver']);
    // The entity scope still owns the entities while the driver closes; the
    // release happens afterwards.
    expect(scopeAtDriverClose).toBe('lifecycle');
    expect(getEntityOrmScope(NestEnvelopeDocument)).toBeUndefined();

    // Both registrations are detached: no shutdown manager backed by a closed
    // executor stays reachable, and a re-bootstrap cannot reuse the disposed
    // runtime.
    expect(getAttachedEncryptionRuntime(scope)).toBeUndefined();
    expect(() => getEncryptionManager(scope)).toThrow(
      /No encryption manager is attached/,
    );

    // Repeated shutdown is a no-op.
    await module.close();
    expect(events).toEqual(['encryption', 'topics', 'driver']);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('failed bootstrap disposes the runtime, closes the driver and frees the name', async () => {
    const { encryption } = encryptionOptions('cleanup');
    const disposeSpy = jest.spyOn(YdbTekKeyCache.prototype, 'dispose');
    jest
      .spyOn(YdbSchemaSyncer.prototype, 'sync')
      .mockRejectedValue(new Error('schema sync exploded'));
    const closeSpy = jest.fn(() => undefined);

    const failing = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'cleanup',
            useFactory: () => ({
              ...baseOptions(),
              encryption,
              sync: true,
              driverFactory: () => ({ close: closeSpy }) as unknown as Driver,
            }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeDocument], 'cleanup'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );

    await expect(failing.init()).rejects.toThrow('schema sync exploded');

    // Runtime caches are disposed, the owned driver is closed and the entity
    // scope is released even though the bootstrap failed.
    expect(disposeSpy).toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(getEntityOrmScope(NestEnvelopeDocument)).toBeUndefined();

    // The failed configuration detached both scope registrations too: the
    // core accessor refuses a manager backed by a closed executor.
    const failedScope = failing.get(getScopedToken(YDB_ORM_SCOPE, 'cleanup'));
    expect(getAttachedEncryptionRuntime(failedScope)).toBeUndefined();
    expect(() => getEncryptionManager(failedScope)).toThrow(
      /No encryption manager is attached/,
    );

    // The connection name is free: a repeated bootstrap with the same name
    // succeeds in the same process.
    jest.restoreAllMocks();
    const retry = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'cleanup',
            useFactory: () => ({ ...baseOptions(), encryption }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeDocument], 'cleanup'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await retry.init();
    expect(moduleManager(retry)).toBeDefined();
  });

  it('rejects an invalid entity before binding and leaves no ownership behind', async () => {
    const { encryption } = encryptionOptions('invalid');
    const mock = createMockExecutor();

    await expect(
      Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'invalid',
            useFactory: () => ({ ...baseOptions(), encryption }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeInvalidEntity], 'invalid'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(mock.executor)
        .compile(),
    ).rejects.toThrow(/metadata validation failed/);

    expect(getEntityOrmScope(NestEnvelopeInvalidEntity)).toBeUndefined();
    // The failed configuration is fully released: the next bootstrap with the
    // same name is allowed.
    const retry = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'invalid',
            useFactory: () => ({ ...baseOptions(), encryption }),
          }),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await retry.init();
  });

  it('passes the encryption schema options to schema sync', async () => {
    const { encryption } = encryptionOptions('schema');
    const syncSpy = jest
      .spyOn(YdbSchemaSyncer.prototype, 'sync')
      .mockResolvedValue(undefined);

    const module = track(
      await Test.createTestingModule({
        imports: [
          YdbCoreModule.forRootAsync({
            name: 'schema',
            useFactory: () => ({
              ...baseOptions(),
              encryption,
              sync: true,
            }),
          }),
          YdbOrmModule.forFeature([NestEnvelopeDocument], 'schema'),
        ],
      })
        .overrideProvider(YDB_QUERY)
        .useValue(createMockExecutor().executor)
        .compile(),
    );
    await module.init();

    expect(syncSpy).toHaveBeenCalledTimes(1);
    const [entities, options] = syncSpy.mock.calls[0];
    expect(entities).toContain(NestEnvelopeDocument);
    expect(options).toEqual({
      encryption: {
        mode: 'per-entity',
        tenantDescriptors: [],
        jobTableName: 'schema_jobs',
        auditTableName: 'schema_audit',
      },
    });
  });

  it('does not re-export the core encryption API', () => {
    const indexSource = readFileSync(resolve(SRC_DIR, 'index.ts'), 'utf8');
    expect(indexSource).not.toMatch(/export\s+\*\s+from\s+'@ycforge\/ydb-orm'/);
    const exportedLines = indexSource
      .split('\n')
      .filter((line) => line.trimStart().startsWith('export'));
    for (const line of exportedLines) {
      expect(line).not.toMatch(/\bYdbEncryptionManager\b/);
      expect(line).not.toMatch(/\bYdbEncryptionRuntime\b/);
      expect(line).not.toMatch(/\bcreateEncryptionManager\b/);
      expect(line).not.toMatch(/\bYdbTekStore\b/);
    }

    const runtimeExports = nestApi as unknown as Record<string, unknown>;
    expect(runtimeExports.YdbEncryptionManager).toBeUndefined();
    expect(runtimeExports.YdbEncryptionRuntime).toBeUndefined();
    expect(runtimeExports.getEncryptionManagerToken).toBeDefined();
    expect(runtimeExports.InjectEncryptionManager).toBeDefined();
    expect(runtimeExports.YDB_ENCRYPTION_MANAGER).toBeDefined();

    const manifest = JSON.parse(
      readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    for (const group of [
      manifest.dependencies,
      manifest.peerDependencies,
      manifest.devDependencies,
    ]) {
      expect(group?.['@ycforge/orm-security-providers']).toBeUndefined();
    }
  });
});

/** Manager of a fresh configuration, for a light post-retry sanity check. */
function moduleManager(module: TestingModule): unknown {
  return module.get(getEncryptionManagerToken('cleanup'));
}
