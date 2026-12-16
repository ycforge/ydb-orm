import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbOrmScope } from '../../core/orm-scope.js';
import type {
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
} from '../ydb-encryption-provider.interface.js';
import {
  isEnvelopeMode,
  type YdbEncryptionMode,
  type YdbEncryptionOptions,
} from '../config/ydb-encryption-options.js';
import {
  resolveEffectiveEncryptionConfig,
  type ResolvedEntityEncryptionConfig,
} from '../config/effective-config.js';
import {
  buildEncryptionProviderRegistry,
  createEmptyEncryptionProviderRegistry,
  type YdbEncryptionProviderRegistry,
} from '../providers/provider-registry.js';
import {
  getReferencedTenantDescriptors,
  getExtendedTenantRegistry,
  getTenantDescriptor as resolveMetadataTenantDescriptor,
  type YdbTenantDescriptor,
  type YdbTenantDescriptorClass,
} from '../metadata/tenant-metadata.js';
import {
  resolveEncryptionTableNames,
  resolveTenantDescriptorTables,
} from '../resolved-table-names.js';
import {
  hasDeclaredTenantBinding,
  resolveTenantBinding,
} from '../metadata/tenant-binding.js';
import { YdbEncryptionError } from '../errors.js';
import { YdbTekKeyCache } from '../keys/key-cache.js';
import {
  DEFAULT_ENCRYPTION_KEY_CACHE_MAX_ENTRIES,
  DEFAULT_ENCRYPTION_KEY_CACHE_TTL_MS,
} from '../config/ydb-encryption-options.js';

/** Legacy providers coming from the connection options (top-level). */
export interface LegacyEncryptionProviders {
  encryptionProvider?: YdbEncryptionProvider;
  blindIndexProvider?: YdbBlindIndexProvider;
}

/**
 * Per-ORM-scope encryption runtime (contract A.12, plan AD-2).
 *
 * Holds the normalized connection options, the immutable provider registry and
 * the per-entity effective-config cache. Nothing here is process-global: two
 * named configurations own independent registries and (in WS2) key caches.
 *
 * `options` is absent for a legacy-only configuration: there is no
 * `encryption` object and the effective mode of every entity is `legacy`.
 */
export interface YdbEncryptionRuntime {
  readonly scopeName: string;
  /** Physical table prefix of the owning ORM scope (#315). */
  readonly prefix?: string;
  readonly options?: YdbEncryptionOptions;
  readonly registry: YdbEncryptionProviderRegistry;
  readonly keyCache: YdbTekKeyCache;
  /** Effective physical names of the internal encryption tables. */
  readonly jobTableName: string;
  readonly auditTableName: string;
  getEntityConfig(entity: typeof YdbBaseEntity): ResolvedEntityEncryptionConfig;
  getTenantDescriptor(
    ref: string | YdbTenantDescriptorClass | object,
  ): YdbTenantDescriptor;
  /** Resolves table names of a logical descriptor for this runtime's prefix. */
  resolveTenantDescriptor(descriptor: YdbTenantDescriptor): YdbTenantDescriptor;
  dispose(): Promise<void>;
}

interface RuntimeSetup {
  rawOptions?: YdbEncryptionOptions;
  legacy: LegacyEncryptionProviders;
}

const attachedRuntimes = new WeakMap<YdbOrmScope, YdbEncryptionRuntime>();
const runtimeSetups = new WeakMap<YdbEncryptionRuntime, RuntimeSetup>();

const VALID_MODES: readonly YdbEncryptionMode[] = [
  'legacy',
  'full',
  'per-tenant',
  'per-entity',
];

function modeInvalid(detail: string, context?: Record<string, string>): never {
  throw new YdbEncryptionError('ENCRYPTION_MODE_INVALID', detail, context);
}

function assertMode(options: YdbEncryptionOptions): YdbEncryptionMode {
  const mode = (options as { mode?: unknown }).mode;
  if (mode === undefined || mode === null) {
    return modeInvalid(
      '"encryption.mode" is required when the connection "encryption" object ' +
        'is configured',
    );
  }
  if (!VALID_MODES.includes(mode as YdbEncryptionMode)) {
    // Never echo the supplied value: a malformed mode can be secret-shaped and
    // bootstrap errors reach logs. Allowed modes are fixed public metadata.
    return modeInvalid(
      `"encryption.mode" must be one of: ${VALID_MODES.join(', ')}`,
    );
  }
  return mode as YdbEncryptionMode;
}

/**
 * Validates legacy/provider coexistence and returns the normalized connection
 * options (contract C.1 steps 2–4): `encryption.legacy.*` defaults to the
 * top-level providers, a conflicting duplicate source fails bootstrap, and
 * `legacy.readFallback: true` requires a resolvable legacy provider for every
 * envelope mode.
 */
function normalizeEncryptionOptions(
  options: YdbEncryptionOptions,
  legacy: LegacyEncryptionProviders,
): YdbEncryptionOptions {
  const mode = assertMode(options);

  const configuredLegacyEncryption = options.legacy?.encryptionProvider;
  if (
    configuredLegacyEncryption !== undefined &&
    legacy.encryptionProvider !== undefined &&
    configuredLegacyEncryption !== legacy.encryptionProvider
  ) {
    return modeInvalid(
      'conflicting legacy encryption providers: encryption.legacy.encryptionProvider ' +
        'and the top-level encryptionProvider must be the same instance',
    );
  }
  const configuredLegacyBlindIndex = options.legacy?.blindIndexProvider;
  if (
    configuredLegacyBlindIndex !== undefined &&
    legacy.blindIndexProvider !== undefined &&
    configuredLegacyBlindIndex !== legacy.blindIndexProvider
  ) {
    return modeInvalid(
      'conflicting legacy blind-index providers: encryption.legacy.blindIndexProvider ' +
        'and the top-level blindIndexProvider must be the same instance',
    );
  }

  const encryptionProvider =
    configuredLegacyEncryption ?? legacy.encryptionProvider;
  const blindIndexProvider =
    configuredLegacyBlindIndex ?? legacy.blindIndexProvider;
  const readFallback = options.legacy?.readFallback ?? false;

  if (isEnvelopeMode(mode) && readFallback && !encryptionProvider) {
    throw new YdbEncryptionError(
      'ENCRYPTION_LEGACY_PROVIDER_MISSING',
      'legacy.readFallback is enabled but no legacy encryption provider is configured',
      { mode },
    );
  }

  return {
    ...options,
    mode,
    legacy: {
      readFallback,
      ...(encryptionProvider !== undefined ? { encryptionProvider } : {}),
      ...(blindIndexProvider !== undefined ? { blindIndexProvider } : {}),
    },
  };
}

function buildLegacyEntityConfig(
  entity: typeof YdbBaseEntity,
  legacy: LegacyEncryptionProviders,
  prefix?: string,
): ResolvedEntityEncryptionConfig {
  const rawTenantBinding = hasDeclaredTenantBinding(entity)
    ? resolveTenantBinding(entity)
    : undefined;
  const tenantBinding = rawTenantBinding
    ? {
        ...rawTenantBinding,
        descriptor: resolveTenantDescriptorTables(
          rawTenantBinding.descriptor,
          prefix,
        ),
      }
    : undefined;
  return {
    mode: 'legacy',
    eekLifetime: 'persistent',
    legacy: {
      ...(legacy.encryptionProvider !== undefined
        ? { encryptionProvider: legacy.encryptionProvider }
        : {}),
      ...(legacy.blindIndexProvider !== undefined
        ? { blindIndexProvider: legacy.blindIndexProvider }
        : {}),
      readFallback: false,
    },
    ...(tenantBinding !== undefined ? { tenantBinding } : {}),
  };
}

/**
 * Creates a runtime for one ORM scope WITHOUT attaching it (bootstrap
 * validation uses it before entity binding; `getOrCreateEncryptionRuntime`
 * attaches the result).
 */
export function createEncryptionRuntime(
  scope: YdbOrmScope,
  options?: YdbEncryptionOptions,
  legacy: LegacyEncryptionProviders = {},
): YdbEncryptionRuntime {
  const normalized =
    options !== undefined
      ? normalizeEncryptionOptions(options, legacy)
      : undefined;
  const registry =
    normalized !== undefined
      ? buildEncryptionProviderRegistry(normalized)
      : createEmptyEncryptionProviderRegistry();

  let configCache = new WeakMap<
    typeof YdbBaseEntity,
    ResolvedEntityEncryptionConfig
  >();

  const keyCacheOptions = normalized?.keyCache;
  const keyCache = new YdbTekKeyCache({
    enabled: keyCacheOptions?.enabled ?? true,
    ttlMs: keyCacheOptions?.ttlMs ?? DEFAULT_ENCRYPTION_KEY_CACHE_TTL_MS,
    maxEntries:
      keyCacheOptions?.maxEntries ?? DEFAULT_ENCRYPTION_KEY_CACHE_MAX_ENTRIES,
  });

  const prefix = scope.prefix;
  const tableNames = resolveEncryptionTableNames(normalized, prefix);
  const resolveDescriptor = (
    descriptor: YdbTenantDescriptor,
  ): YdbTenantDescriptor => resolveTenantDescriptorTables(descriptor, prefix);
  const runtime: YdbEncryptionRuntime = {
    scopeName: scope.name,
    ...(prefix !== undefined ? { prefix } : {}),
    ...(normalized !== undefined ? { options: normalized } : {}),
    registry,
    keyCache,
    jobTableName: tableNames.jobTableName,
    auditTableName: tableNames.auditTableName,
    getEntityConfig(
      entity: typeof YdbBaseEntity,
    ): ResolvedEntityEncryptionConfig {
      const cached = configCache.get(entity);
      if (cached) return cached;
      const resolved =
        normalized !== undefined
          ? resolveEffectiveEncryptionConfig(
              entity,
              normalized,
              registry,
              prefix,
            )
          : buildLegacyEntityConfig(entity, legacy, prefix);
      configCache.set(entity, resolved);
      return resolved;
    },
    resolveTenantDescriptor(
      descriptor: YdbTenantDescriptor,
    ): YdbTenantDescriptor {
      return resolveDescriptor(descriptor);
    },
    getTenantDescriptor(
      ref: string | YdbTenantDescriptorClass | object,
    ): YdbTenantDescriptor {
      if (typeof ref !== 'string') {
        return resolveDescriptor(
          resolveMetadataTenantDescriptor(ref as YdbTenantDescriptorClass),
        );
      }
      const name = ref;
      const referenced = getReferencedTenantDescriptors([...scope.entities]);
      const known = referenced.find((descriptor) => descriptor.name === name);
      if (known) return resolveDescriptor(known);
      const registered = [...getExtendedTenantRegistry().values()].filter(
        (descriptor) => descriptor.name === name,
      );
      if (registered.length === 1) return resolveDescriptor(registered[0]);
      if (registered.length > 1) {
        const keysTables = new Set(
          registered.map((descriptor) => descriptor.keysTable),
        );
        if (keysTables.size > 1) {
          return modeInvalid(
            `tenant keyspace "${name}" is registered with different keys tables ` +
              `(${[...keysTables].join(', ')})`,
            { keyspace: name },
          );
        }
        return resolveDescriptor(registered[0]);
      }
      return modeInvalid(
        `tenant keyspace "${name}" is not referenced by the current configuration`,
        { keyspace: name },
      );
    },
    dispose(): Promise<void> {
      // Clearing the cache keeps a restored runtime usable after a failed
      // re-bootstrap while dropping every resolved config reference.
      configCache = new WeakMap();
      return keyCache.dispose();
    },
  };

  runtimeSetups.set(runtime, {
    ...(options !== undefined ? { rawOptions: options } : {}),
    legacy,
  });
  return runtime;
}

function sameSetup(
  setup: RuntimeSetup | undefined,
  options: YdbEncryptionOptions | undefined,
  legacy: LegacyEncryptionProviders,
): boolean {
  if (!setup) return false;
  return (
    setup.rawOptions === options &&
    setup.legacy.encryptionProvider === legacy.encryptionProvider &&
    setup.legacy.blindIndexProvider === legacy.blindIndexProvider
  );
}

/** Returns the runtime attached to the scope, if any. */
export function getAttachedEncryptionRuntime(
  scope: YdbOrmScope,
): YdbEncryptionRuntime | undefined {
  return attachedRuntimes.get(scope);
}

/** Attaches a runtime to a scope (replacing any previously attached one). */
export function attachEncryptionRuntime(
  scope: YdbOrmScope,
  runtime: YdbEncryptionRuntime,
): void {
  const previous = attachedRuntimes.get(scope);
  attachedRuntimes.set(scope, runtime);
  if (previous !== undefined && previous !== runtime) {
    void previous.dispose().catch(() => undefined);
  }
}

/**
 * Detaches the runtime from the scope when it is still the attached one and
 * disposes it. Returns the disposal promise so shutdown hooks can await cache
 * zeroization before closing topics/driver (NestJS does).
 */
export function detachEncryptionRuntime(
  scope: YdbOrmScope,
  runtime: YdbEncryptionRuntime,
): Promise<void> {
  if (attachedRuntimes.get(scope) === runtime) {
    attachedRuntimes.delete(scope);
  }
  return runtime.dispose().catch(() => undefined);
}

/**
 * Returns the scope's runtime, reusing the attached one when it was created
 * from the same options/provider references, creating and attaching otherwise
 * (contract A.12).
 */
export function getOrCreateEncryptionRuntime(
  scope: YdbOrmScope,
  options?: YdbEncryptionOptions,
  legacy: LegacyEncryptionProviders = {},
): YdbEncryptionRuntime {
  const attached = attachedRuntimes.get(scope);
  if (attached && sameSetup(runtimeSetups.get(attached), options, legacy)) {
    return attached;
  }
  const runtime = createEncryptionRuntime(scope, options, legacy);
  attachEncryptionRuntime(scope, runtime);
  return runtime;
}
