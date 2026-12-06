import {
  YdbTopics,
  createDriver,
  createExecutor,
  resolveCredentialsProvider,
  validateYdbModuleOptions,
  YdbTransactionManager,
  configureTransactionContext,
  YdbSchemaSyncer,
  getRegisteredYdbEntities,
  createOrmScope,
  getDefaultOrmScope,
  releaseOrmScope,
} from '@ycforge/ydb-orm';
import type {
  CredentialsProvider,
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
  YdbExecutor,
  YdbModuleOptions,
  YdbValidationProvider,
} from '@ycforge/ydb-orm';
import { createEntityScope } from '@ycforge/ydb-orm/internal';
import {
  DynamicModule,
  Global,
  Module,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Provider,
  Type,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  YDB_DRIVER,
  YDB_QUERY,
  YDB_OPTIONS,
  YDB_CREDENTIALS_PROVIDER,
  YDB_ENCRYPTION_PROVIDER,
  YDB_BLIND_INDEX_PROVIDER,
  YDB_VALIDATION_PROVIDER,
  YDB_CACHE_PROVIDER,
  YDB_SCHEMA_SYNC,
  YDB_CORE_LIFECYCLE,
  YDB_CORE_SCOPE,
  YDB_ORM_SCOPE,
  YDB_CONNECTION_NAME,
  DEFAULT_CONNECTION_NAME,
  getScopedToken,
  getTransactionManagerToken,
  getTopicsToken,
  getCoreCleanupToken,
} from './constants.js';
import type { YdbModuleAsyncOptions, YdbOptionsFactory } from './interfaces.js';
import {
  YdbHealthIndicator,
  getHealthIndicatorToken,
} from './health/ydb-health-indicator.js';
import {
  claimCoreModuleInit,
  releaseCoreModuleInit,
  CoreModuleState,
} from './core-module-registry.js';

/**
 * Closes the driver created by a module instance at most once (#232). The
 * owned driver is nulled out BEFORE closing, so a repeated call — the normal
 * lifecycle shutdown after a failed provider, or two shutdowns — cannot close
 * it twice. A close error is rethrown unless `ignoreCloseErrors` is set; then
 * it is only logged so the original bootstrap error keeps propagating.
 */
async function closeOwnedDriver(
  state: CoreModuleState,
  opts: { ignoreCloseErrors?: boolean } = {},
): Promise<void> {
  const driver = state.ownedDriver;
  if (!driver) return;
  state.ownedDriver = undefined;
  try {
    // Driver close() is synchronous (void) in @ydbjs/core, but a custom
    // driverFactory may return a driver with async closing — wait for it.
    const closing = driver.close() as unknown;
    if (closing instanceof Promise) {
      await closing;
    }
  } catch (error) {
    if (!opts.ignoreCloseErrors) throw error;
    // On a failed bootstrap the original configuration error must propagate
    // up, so the driver close error is only logged.
    console.error(
      'Failed to close YDB driver after failed bootstrap:',
      (error as Error)?.message ?? error,
    );
  }
}

/**
 * Releases everything a module instance owns: the connection-name claim, the
 * ORM entity scope, topic resources and the owned driver. Every step is
 * idempotent, so both the shutdown hook and post-driver provider failure
 * paths can call it safely (#232).
 */
async function disposeCoreModule(
  state: CoreModuleState,
  topics: YdbTopics | undefined,
  opts: { ignoreCloseErrors?: boolean } = {},
): Promise<void> {
  releaseCoreModuleInit(state);
  // The configuration's entities are released: after shutdown they can be
  // claimed by another configuration (#199).
  releaseOrmScope(state.ormScope);
  try {
    await topics?.close();
  } catch (error) {
    if (!opts.ignoreCloseErrors) throw error;
  } finally {
    await closeOwnedDriver(state, opts);
  }
}

/**
 * Internal core lifecycle provider (#93).
 *
 * - onApplicationBootstrap: schema sync (if `sync: true`). The hook runs
 *   after all modules are compiled and every `forFeature` entity received
 *   its executor — the initialization order is deterministic, the result
 *   no longer depends on the import order of entities. A DDL error
 *   propagates from app.init() as the original schema error, not as an
 *   obscure DI-factory failure. DDL races between replicas are not solved
 *   at this level — safety is ensured by schema sync itself (DescribeTable
 *   before each DDL).
 *
 * - onApplicationShutdown: unregisters the instance (see
 *   core-module-registry) and closes the driver created by the module
 *   itself. A driver passed from outside (overrideProvider/useValue) is
 *   not closed — the caller owns it. Repeated shutdown is safe
 *   (idempotent).
 */
class YdbCoreModuleLifecycle
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private disposed = false;

  constructor(
    private readonly state: CoreModuleState,
    private readonly schemaSyncer: YdbSchemaSyncer,
    private readonly topics: YdbTopics,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.state.options?.sync) return;
    try {
      // Sync only sees the entities of THIS application (#142): those bound
      // by this container's forFeature providers through YDB_CORE_SCOPE.
      await this.schemaSyncer.sync(
        getRegisteredYdbEntities(this.state.entityScope),
      );
    } catch (error) {
      // After a failed bootstrap the application never started: unregister the
      // instance and close the driver right away — NestJS only calls the
      // shutdown hooks on a successful init(), otherwise the initialization
      // slot would stay occupied forever. The original schema error
      // propagates up.
      await this.dispose({ ignoreCloseErrors: true });
      throw error;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.dispose();
  }

  /** Idempotent: unregister + release the entity scope (#199)
   * + close topics and the module-created driver. */
  private async dispose(
    opts: { ignoreCloseErrors?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await disposeCoreModule(this.state, this.topics, opts);
  }
}

@Global()
@Module({})
export class YdbCoreModule {
  /**
   * Registers one named YDB configuration (#199): creates the driver, the
   * YdbExecutor (via query(driver)) and the credentials provider — from
   * `auth` (AuthManager from @ycforge/auth) or an explicit
   * credentialsProvider / driverOptions.credentialsProvider (conflicting
   * sources → error). Optional encryption/blind-index/validation providers
   * are lifted from the options; schema sync runs at bootstrap when
   * `sync: true`.
   *
   * @param options - async module options (useFactory/useClass/useExisting)
   */
  static forRootAsync(options: YdbModuleAsyncOptions): DynamicModule {
    // The module instance state: lives in the providers' closure; the
    // claim/release and driver-ownership accounting operate on it. The
    // entity scope is created here too — one per DynamicModule instance:
    // forFeature providers bind entities to it via the YDB_CORE_SCOPE DI
    // token and don't depend on provider resolution order (#142).
    // Configuration name (#199): configurations with different names
    // coexist in one process, their DI tokens are separated via
    // getScopedToken.
    const name = options.name ?? DEFAULT_CONNECTION_NAME;
    if (!name) {
      throw new Error(
        'YdbCoreModule.forRootAsync(): "name" must be a non-empty string.',
      );
    }
    const tokens = {
      options: getScopedToken(YDB_OPTIONS, name),
      driver: getScopedToken(YDB_DRIVER, name),
      query: getScopedToken(YDB_QUERY, name),
      credentials: getScopedToken(YDB_CREDENTIALS_PROVIDER, name),
      encryption: getScopedToken(YDB_ENCRYPTION_PROVIDER, name),
      blindIndex: getScopedToken(YDB_BLIND_INDEX_PROVIDER, name),
      validation: getScopedToken(YDB_VALIDATION_PROVIDER, name),
      cache: getScopedToken(YDB_CACHE_PROVIDER, name),
      schemaSync: getScopedToken(YDB_SCHEMA_SYNC, name),
      coreScope: getScopedToken(YDB_CORE_SCOPE, name),
      ormScope: getScopedToken(YDB_ORM_SCOPE, name),
      lifecycle: getScopedToken(YDB_CORE_LIFECYCLE, name),
      transactionManager: getTransactionManagerToken(name),
      topics: getTopicsToken(name),
      healthIndicator: getHealthIndicatorToken(name),
      cleanup: getCoreCleanupToken(name),
    };
    const state: CoreModuleState = {
      entityScope: createEntityScope(),
      name,
      // The default configuration uses a process-singleton scope: a repeated
      // bootstrap (tests, hot-restart) with the same entities is an
      // idempotent claim, as before. Two live instances named 'default'
      // cannot exist at once (claimCoreModuleInit), so sharing the scope is
      // safe. Named configurations are isolated.
      ormScope:
        name === DEFAULT_CONNECTION_NAME
          ? getDefaultOrmScope()
          : createOrmScope(name),
    };
    const asyncProviders = this.createAsyncProviders(
      options,
      state,
      tokens.options,
    );

    return {
      module: YdbCoreModule,
      imports: [...(options.imports || [])],
      providers: [
        {
          provide: tokens.topics,
          useFactory: (driver: ConstructorParameters<typeof YdbTopics>[0]) =>
            new YdbTopics(driver, { connectionName: name }),
          inject: [tokens.driver],
        },
        {
          // Idempotent cleanup for post-driver provider failures (#232), e.g.
          // invalid entity metadata thrown by a forFeature repository factory
          // after the driver already exists. The original error is preserved:
          // close errors are ignored here.
          provide: tokens.cleanup,
          useFactory: (topics?: YdbTopics) => () =>
            disposeCoreModule(state, topics, { ignoreCloseErrors: true }),
          inject: [{ token: tokens.topics, optional: true }],
        },
        ...asyncProviders,

        {
          // Configuration name (#199): the useValue string makes this
          // DynamicModule's module token unique per name — otherwise NestJS
          // deduplicates two forRootAsync calls of the same class into one
          // module.
          provide: YDB_CONNECTION_NAME,
          useValue: name,
        },

        {
          provide: tokens.coreScope,
          useValue: state.entityScope,
        },

        {
          provide: tokens.ormScope,
          useValue: state.ormScope,
        },

        {
          // Credentials provider (#96): an explicit opts.credentialsProvider
          // is used as-is; otherwise auth (AuthManager from @ycforge/auth);
          // otherwise driverOptions.credentialsProvider.
          provide: tokens.credentials,
          useFactory: (opts: YdbModuleOptions) => {
            try {
              return resolveCredentialsProvider(opts);
            } catch (error) {
              // Compilation failed after the claim — release the slot so a
              // later bootstrap in this process is possible.
              releaseCoreModuleInit(state);
              throw error;
            }
          },
          inject: [tokens.options],
        },

        {
          provide: tokens.driver,
          useFactory: async (
            opts: YdbModuleOptions,
            credentialsProvider: CredentialsProvider,
          ) => {
            try {
              // driverFactory is a custom creation path (tests / non-standard
              // transports); such a driver is also considered created by the
              // module and is closed on shutdown.
              const driver =
                opts.driverFactory !== undefined
                  ? await opts.driverFactory()
                  : await createDriver(opts, credentialsProvider);
              state.ownedDriver = driver;
              return driver;
            } catch (error) {
              releaseCoreModuleInit(state);
              throw error;
            }
          },
          inject: [tokens.options, tokens.credentials],
        },

        {
          provide: tokens.query,
          useFactory: async (
            driver: ConstructorParameters<typeof YdbTopics>[0],
            opts: YdbModuleOptions,
          ): Promise<YdbExecutor> => {
            try {
              return createExecutor(driver, opts);
            } catch (error) {
              // Executor creation failed after the owned driver was created
              // (#232): close that driver exactly once and release the
              // connection-name claim, otherwise the driver stays open and a
              // repeated bootstrap in the same process fails as a false
              // duplicate. The original configuration error is surfaced.
              releaseCoreModuleInit(state);
              await closeOwnedDriver(state, { ignoreCloseErrors: true });
              throw error;
            }
          },
          inject: [tokens.driver, tokens.options],
        },

        {
          // Terminus-compatible health indicator (#288). The factory injects
          // the scoped executor, so an overridden YDB_QUERY is picked up.
          // ModuleRef is used only for cross-configuration pings.
          provide: tokens.healthIndicator,
          useFactory: (executor: YdbExecutor, moduleRef: ModuleRef) =>
            new YdbHealthIndicator(executor, { connection: name, moduleRef }),
          inject: [tokens.query, ModuleRef],
        },

        {
          provide: tokens.encryption,
          useFactory: (
            opts: YdbModuleOptions,
          ): YdbEncryptionProvider | undefined => opts.encryptionProvider,
          inject: [tokens.options],
        },

        {
          provide: tokens.blindIndex,
          useFactory: (
            opts: YdbModuleOptions,
          ): YdbBlindIndexProvider | undefined => opts.blindIndexProvider,
          inject: [tokens.options],
        },

        {
          provide: tokens.validation,
          useFactory: (
            opts: YdbModuleOptions,
          ): YdbValidationProvider | undefined => opts.validationProvider,
          inject: [tokens.options],
        },

        {
          provide: tokens.cache,
          useFactory: (opts: YdbModuleOptions) =>
            opts.cacheProvider ?? opts.cache?.provider,
          inject: [tokens.options],
        },

        /**
         * DB schema synchronizer. Only created here; the actual sync runs in
         * onApplicationBootstrap (see YdbCoreModuleLifecycle): by then all
         * entities of all modules are registered. The provider is exported:
         * syncer.verify() can be called manually.
         */
        {
          provide: tokens.schemaSync,
          useFactory: (
            driver: ConstructorParameters<typeof YdbTopics>[0],
            executor: YdbExecutor,
          ): YdbSchemaSyncer => new YdbSchemaSyncer(driver, executor),
          inject: [tokens.driver, tokens.query],
        },

        {
          provide: tokens.lifecycle,
          useFactory: (syncer: YdbSchemaSyncer, topics: YdbTopics) =>
            new YdbCoreModuleLifecycle(state, syncer, topics),
          inject: [tokens.schemaSync, tokens.topics],
        },

        {
          // The configuration's transaction manager (#199): its settings come
          // from its scope, not from process-global ones.
          provide: tokens.transactionManager,
          useFactory: (db: YdbExecutor) =>
            new YdbTransactionManager(db, state.ormScope.transactions),
          inject: [tokens.query],
        },
      ],
      exports: [
        tokens.topics,
        tokens.cleanup,
        tokens.options,
        tokens.driver,
        tokens.query,
        tokens.transactionManager,
        tokens.healthIndicator,
        tokens.credentials,
        tokens.encryption,
        tokens.blindIndex,
        tokens.validation,
        tokens.cache,
        tokens.schemaSync,
        tokens.coreScope,
        tokens.ormScope,
      ],
    };
  }

  private static createAsyncProviders(
    options: YdbModuleAsyncOptions,
    state: CoreModuleState,
    optionsToken: symbol,
  ): Provider[] {
    // Transaction settings (#98/#199): for the default configuration — as
    // before, process-global (even if YDB_QUERY is overridden externally,
    // the ambient/warn configuration isn't lost); for any configuration —
    // into its scope, where the forFeature AR providers and the transaction
    // manager will take them from.
    const applyTransactions = (opts: YdbModuleOptions): void => {
      if (state.name === DEFAULT_CONNECTION_NAME) {
        configureTransactionContext(opts.transactions);
      }
      state.ormScope.transactions = {
        ambient: opts.transactions?.ambient ?? false,
        warnOutsideTransaction:
          opts.transactions?.warnOutsideTransaction ?? false,
      };
    };

    if (options.useFactory) {
      return [
        {
          provide: optionsToken,
          useFactory: async (...args: unknown[]) => {
            const opts = await options.useFactory!(...args);
            validateYdbModuleOptions(opts);
            claimCoreModuleInit(state);
            state.options = opts;
            applyTransactions(opts);
            return opts;
          },
          inject: options.inject || [],
        },
      ];
    }

    if (!options.useClass && !options.useExisting) {
      throw new Error(
        'YdbCoreModule.forRootAsync() requires one of: useFactory, useClass, useExisting',
      );
    }

    const inject = [
      (options.useExisting || options.useClass) as Type<YdbOptionsFactory>,
    ];

    return [
      {
        provide: optionsToken,
        useFactory: async (optionsFactory: YdbOptionsFactory) => {
          const opts = await optionsFactory.createYdbOptions();
          validateYdbModuleOptions(opts);
          claimCoreModuleInit(state);
          state.options = opts;
          applyTransactions(opts);
          return opts;
        },
        inject,
      },
      ...(options.useClass
        ? [{ provide: options.useClass, useClass: options.useClass }]
        : []),
    ];
  }
}
