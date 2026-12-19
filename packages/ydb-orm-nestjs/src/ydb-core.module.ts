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
  getReferencedTenantDescriptors,
  createOrmScope,
  getDefaultOrmScope,
  releaseOrmScope,
  buildExpectedSchemas,
  type YdbOrmScope,
} from '@ycforge/ydb-orm';
import type {
  CredentialsProvider,
  YdbBaseEntity,
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
  YdbEncryptionSchemaOptions,
  YdbExecutor,
  YdbModuleOptions,
  YdbValidationProvider,
} from '@ycforge/ydb-orm';
import {
  createEntityScope,
  detachEncryptionManager,
  detachEncryptionRuntime,
  getAttachedEncryptionRuntime,
  validateEncryptionNamespaces,
  type YdbEncryptionRuntime,
} from '@ycforge/ydb-orm/internal';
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
import { clearEncryptionEntityList } from './encryption/encryption-entities.js';
import {
  createEncryptionManagerProvider,
  createEncryptionRuntimeProvider,
} from './encryption/encryption-manager.provider.js';
import {
  getEncryptionManagerToken,
  getEncryptionRuntimeToken,
} from './encryption/encryption.tokens.js';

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
 * Releases everything a module instance owns in a deliberate order
 * (contract K.2): the scoped manager and runtime registrations are detached
 * first (so `getEncryptionManager(scope)` rejects and a re-bootstrap cannot
 * reuse a disposed runtime), then the key-cache/config caches are zeroized,
 * then topics close, then the owned driver, and only after that the entity
 * scope and the connection-name claim.
 *
 * Every step is idempotent and independent: one failing step never skips the
 * next one — the first failure is rethrown after the cleanup. Options that
 * were passed from outside (driver overrides, externally created topics) are
 * not closed. Both the shutdown hook and the provider-failure paths call it,
 * so a failed bootstrap leaves nothing behind (#232).
 */
async function runDisposeCoreModule(
  state: CoreModuleState,
  resources: {
    topics?: YdbTopics;
    encryptionRuntime?: YdbEncryptionRuntime;
  },
  opts: { ignoreCloseErrors?: boolean } = {},
): Promise<void> {
  let failure: Error | undefined;
  const record = (error: unknown): void => {
    if (failure === undefined && !opts.ignoreCloseErrors) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
  };

  // 1. Detach and dispose only the registrations owned by THIS state: when the
  //    scope already carries a replacement runtime (default-scope restart), a
  //    late cleanup must neither detach its manager nor dispose its runtime.
  const ownedRuntime = resources.encryptionRuntime ?? state.encryptionRuntime;
  const scope = state.ormScope;
  const attachedRuntime = scope
    ? getAttachedEncryptionRuntime(scope)
    : undefined;
  if (ownedRuntime) {
    state.encryptionRuntime = undefined;
    try {
      if (scope && attachedRuntime === ownedRuntime) {
        detachEncryptionManager(scope);
        await detachEncryptionRuntime(scope, ownedRuntime);
      } else {
        await ownedRuntime.dispose();
      }
    } catch (error) {
      record(error);
    }
  }
  if (scope) clearEncryptionEntityList(scope);

  // 2. Topic resources (writers/readers) before the driver they use.
  const topics = resources.topics ?? state.topics;
  try {
    await topics?.close();
  } catch (error) {
    record(error);
  }

  // 3. Owned driver (never one supplied from outside).
  try {
    await closeOwnedDriver(state, opts);
  } catch (error) {
    record(error);
  }

  // 4. Release the configuration's entities; a later bootstrap in this
  //    process may claim them again (#199).
  if (scope) releaseOrmScope(scope);
  state.ormScope = undefined;

  // 5. Free the connection name last: the configuration is fully torn down.
  releaseCoreModuleInit(state);

  if (failure !== undefined) throw failure;
}

/**
 * Idempotent, memoized cleanup of one module instance (contract K.2): the
 * scoped manager and runtime registrations are detached first (so
 * `getEncryptionManager(scope)` rejects and a re-bootstrap cannot reuse a
 * disposed runtime), then the key-cache/config caches are zeroized, then
 * topics close, then the owned driver, and only after that the entity scope and
 * the connection-name claim.
 *
 * Every entry point — the shutdown hook, provider failure paths and the
 * exported cleanup callback — joins the SAME promise. A retained callback from
 * an old bootstrap therefore cannot detach a replacement configuration's
 * manager or clear its entity registrations, and concurrent failures never run
 * the teardown twice.
 */
function disposeCoreModule(
  state: CoreModuleState,
  resources: {
    topics?: YdbTopics;
    encryptionRuntime?: YdbEncryptionRuntime;
  },
  opts: { ignoreCloseErrors?: boolean } = {},
): Promise<void> {
  if (state.disposePromise === undefined) {
    state.disposePromise = runDisposeCoreModule(state, resources, opts);
  }
  return state.disposePromise;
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
 *   not closed — the caller owns it. Repeated/concurrent shutdown is safe
 *   and every caller awaits the same memoized teardown.
 */
class YdbCoreModuleLifecycle
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  constructor(
    private readonly state: CoreModuleState,
    private readonly schemaSyncer: YdbSchemaSyncer,
    private readonly topics: YdbTopics,
    private readonly encryptionRuntime?: YdbEncryptionRuntime,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const prefix = this.state.options?.prefix;
    if (!this.state.options?.sync && prefix === undefined) return;
    try {
      // Sync only sees the entities of THIS application (#142): those bound
      // by this container's forFeature providers through YDB_CORE_SCOPE.
      const entities = getRegisteredYdbEntities(this.state.entityScope);
      if (prefix !== undefined) {
        // Validate the declared table namespace even when sync is disabled
        // (prefixed configurations only, #315): collisions fail bootstrap
        // before any SQL/DDL through the cleanup path below.
        const runtime = this.encryptionRuntime ?? this.state.encryptionRuntime;
        validateEncryptionNamespaces(
          entities as (typeof YdbBaseEntity)[],
          runtime?.options,
          prefix,
        );
        buildExpectedSchemas(entities, {
          ...this.encryptionSchemaOptions(entities),
          prefix,
        });
      }
      if (!this.state.options?.sync) return;
      await this.schemaSyncer.sync(
        entities,
        this.encryptionSchemaOptions(entities),
      );
    } catch (error) {
      // After a failed bootstrap the application never started: unregister the
      // instance, release the encryption runtime and close the driver right
      // away — NestJS only calls the shutdown hooks on a successful init(),
      // otherwise the initialization slot would stay occupied forever. The
      // original schema error propagates up.
      await this.dispose({ ignoreCloseErrors: true });
      throw error;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.dispose();
  }

  /**
   * Schema options of the internal encryption tables (contract E.4). Absent
   * for a configuration without an `encryption` object: plain legacy setups
   * keep their previous schema-sync behavior (no internal tables).
   */
  private encryptionSchemaOptions(entities: unknown[]): {
    encryption?: YdbEncryptionSchemaOptions;
  } {
    const runtime = this.encryptionRuntime ?? this.state.encryptionRuntime;
    if (runtime?.options === undefined) return {};
    return {
      encryption: {
        mode: runtime.options.mode,
        tenantDescriptors: getReferencedTenantDescriptors(
          entities as (typeof YdbBaseEntity)[],
        ),
        // Logical option values: builders apply prefix once (#315).
        ...(runtime.options.jobs?.tableName !== undefined
          ? { jobTableName: runtime.options.jobs.tableName }
          : {}),
        ...(runtime.options.audit?.tableName !== undefined
          ? { auditTableName: runtime.options.audit.tableName }
          : {}),
      },
    };
  }

  /**
   * Idempotent: runtime dispose → topics → driver → scope → name claim.
   * Every invocation (including a concurrent second shutdown) awaits the
   * state's memoized cleanup promise instead of returning early.
   */
  private async dispose(
    opts: { ignoreCloseErrors?: boolean } = {},
  ): Promise<void> {
    await disposeCoreModule(
      this.state,
      { topics: this.topics, encryptionRuntime: this.encryptionRuntime },
      opts,
    );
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
      encryptionManager: getEncryptionManagerToken(name),
      encryptionRuntime: getEncryptionRuntimeToken(name),
      cleanup: getCoreCleanupToken(name),
    };
    const state: CoreModuleState = {
      entityScope: createEntityScope(),
      name,
      // The ORM scope is built after options validation in the YDB_ORM_SCOPE
      // provider (#315): a prefixed default configuration and every named
      // configuration get their own scope; only the unprefixed default keeps
      // the process-wide singleton (#199).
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
          useFactory: (driver: ConstructorParameters<typeof YdbTopics>[0]) => {
            const topics = new YdbTopics(driver, { connectionName: name });
            state.topics = topics;
            return topics;
          },
          inject: [tokens.driver],
        },
        {
          // Idempotent cleanup for post-driver provider failures (#232), e.g.
          // invalid entity metadata thrown by a forFeature repository factory
          // after the driver already exists. Disposal follows the shutdown
          // order: encryption runtime → topics → driver → scope → name claim.
          // The original error is preserved: close errors are ignored here.
          provide: tokens.cleanup,
          useFactory:
            (topics?: YdbTopics, runtime?: YdbEncryptionRuntime) => () =>
              disposeCoreModule(
                state,
                { topics, encryptionRuntime: runtime },
                { ignoreCloseErrors: true },
              ),
          inject: [
            { token: tokens.topics, optional: true },
            { token: tokens.encryptionRuntime, optional: true },
          ],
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
          // Built after options validation (prefix/transactions) and shared
          // by all consumers of this configuration (#315).
          provide: tokens.ormScope,
          useFactory: (opts: YdbModuleOptions): YdbOrmScope => {
            const transactions = {
              ambient: opts.transactions?.ambient ?? false,
              warnOutsideTransaction:
                opts.transactions?.warnOutsideTransaction ?? false,
            };
            const scope =
              state.name === DEFAULT_CONNECTION_NAME &&
              opts.prefix === undefined
                ? getDefaultOrmScope()
                : createOrmScope(state.name, {
                    ...(opts.prefix !== undefined
                      ? { prefix: opts.prefix }
                      : {}),
                    transactions,
                  });
            scope.transactions = transactions;
            state.ormScope = scope;
            return scope;
          },
          inject: [tokens.options],
        },

        // Scoped encryption runtime, then the manager built on top of it.
        // State tracking covers failure paths that run before the runtime
        // provider's value is consumed; a validation error releases the
        // connection-name claim.
        createEncryptionRuntimeProvider(name, {
          onCreated: (runtime) => {
            state.encryptionRuntime = runtime;
          },
          onError: () => {
            releaseCoreModuleInit(state);
          },
        }),

        {
          // Credentials provider (#96): an explicit opts.credentialsProvider
          // is used as-is; otherwise auth (AuthManager from @ycforge/auth);
          // otherwise driverOptions.credentialsProvider.
          //
          // It depends on the validated encryption runtime so the runtime is
          // already attached when credentials resolution runs: a credentials
          // failure can then dispose it before releasing the name, and no
          // sibling provider can attach a runtime afterwards.
          provide: tokens.credentials,
          useFactory: async (
            opts: YdbModuleOptions,
            _encryptionRuntime: YdbEncryptionRuntime,
          ) => {
            try {
              return resolveCredentialsProvider(opts);
            } catch (error) {
              // Compilation failed after the claim — run the ordered cleanup
              // (runtime/topics/driver/scope/name) so a later bootstrap in
              // this process is possible.
              await disposeCoreModule(state, {}, { ignoreCloseErrors: true });
              throw error;
            }
          },
          inject: [tokens.options, tokens.encryptionRuntime],
        },

        {
          provide: tokens.driver,
          useFactory: async (
            opts: YdbModuleOptions,
            credentialsProvider: CredentialsProvider,
            // Required so the encryption runtime validates the options before
            // any driver work; the value itself is not needed here.
            _encryptionRuntime: YdbEncryptionRuntime,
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
              await disposeCoreModule(state, {}, { ignoreCloseErrors: true });
              throw error;
            }
          },
          inject: [
            tokens.options,
            tokens.credentials,
            tokens.encryptionRuntime,
          ],
        },

        {
          provide: tokens.query,
          useFactory: async (
            driver: ConstructorParameters<typeof YdbTopics>[0],
            opts: YdbModuleOptions,
            topics: YdbTopics,
          ): Promise<YdbExecutor> => {
            try {
              return createExecutor(driver, opts);
            } catch (error) {
              // Executor creation failed after the owned driver and topics
              // were created (#232). Route through the ordered cleanup so the
              // runtime is detached/disposed, topics close before the driver,
              // and the connection name is released last.
              await disposeCoreModule(
                state,
                { topics },
                { ignoreCloseErrors: true },
              );
              throw error;
            }
          },
          inject: [tokens.driver, tokens.options, tokens.topics],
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
            opts: YdbModuleOptions,
          ): YdbSchemaSyncer =>
            new YdbSchemaSyncer(
              driver,
              executor,
              opts.prefix !== undefined ? { prefix: opts.prefix } : undefined,
            ),
          inject: [tokens.driver, tokens.query, tokens.options],
        },

        // Scoped manager (contract K.2). Created after options/executor and
        // the schema syncer it uses as `schemaInspector`; the token is
        // exported and therefore injectable in the application.
        createEncryptionManagerProvider(name),

        {
          provide: tokens.lifecycle,
          useFactory: (
            syncer: YdbSchemaSyncer,
            topics: YdbTopics,
            runtime?: YdbEncryptionRuntime,
          ) => new YdbCoreModuleLifecycle(state, syncer, topics, runtime),
          inject: [
            tokens.schemaSync,
            tokens.topics,
            { token: tokens.encryptionRuntime, optional: true },
          ],
        },

        {
          // The configuration's transaction manager (#199): its settings come
          // from its scope, not from process-global ones.
          provide: tokens.transactionManager,
          useFactory: (db: YdbExecutor, scope: YdbOrmScope) =>
            new YdbTransactionManager(db, scope.transactions),
          inject: [tokens.query, tokens.ormScope],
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
        tokens.encryptionRuntime,
        tokens.encryptionManager,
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
    };

    // Validates and applies one resolved configuration. Encryption options
    // are validated by the scoped runtime provider (contract C.1 step 2–4 /
    // K.2) — the driver provider depends on that token, so a missing/unknown
    // `mode`, conflicting legacy provider sources or `readFallback` without a
    // legacy provider fail before any driver work.
    const applyOptions = (opts: YdbModuleOptions): YdbModuleOptions => {
      validateYdbModuleOptions(opts);
      state.prefix = opts.prefix;
      claimCoreModuleInit(state);
      try {
        state.options = opts;
        applyTransactions(opts);
      } catch (error) {
        state.prefix = undefined;
        releaseCoreModuleInit(state);
        throw error;
      }
      return opts;
    };

    if (options.useFactory) {
      return [
        {
          provide: optionsToken,
          useFactory: async (...args: unknown[]) =>
            applyOptions(await options.useFactory!(...args)),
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
        useFactory: async (optionsFactory: YdbOptionsFactory) =>
          applyOptions(await optionsFactory.createYdbOptions()),
        inject,
      },
      ...(options.useClass
        ? [{ provide: options.useClass, useClass: options.useClass }]
        : []),
    ];
  }
}
