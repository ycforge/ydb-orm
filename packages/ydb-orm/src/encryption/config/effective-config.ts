import type { YdbBaseEntity } from '../../entity/base-entity.js';
import type { YdbPrimitive } from '../../core/types.js';
import type {
  YdbBlindIndexProvider,
  YdbEncryptionProvider,
} from '../ydb-encryption-provider.interface.js';
import type { YdbMasterKeyProvider } from '../providers/master-key-provider.interface.js';
import type { YdbDataCryptoProvider } from '../providers/data-crypto-provider.interface.js';
import type { YdbEnvelopeBlindIndexProvider } from '../providers/blind-index-provider.interface.js';
import type {
  YdbEncryptionProviderRegistry,
  YdbEncryptionProviderRole,
} from '../providers/provider-registry.js';
import { YdbEncryptionError } from '../errors.js';
import { getEntityEncryptionOptions } from '../decorators/entity-encryption.decorator.js';
import type { YdbTenantDescriptor } from '../metadata/tenant-metadata.js';
import { resolveTenantDescriptorTables } from '../resolved-table-names.js';
import {
  hasDeclaredTenantBinding,
  resolveTenantBinding,
} from '../metadata/tenant-binding.js';
import {
  isEnvelopeMode,
  type YdbEekLifetime,
  type YdbEncryptionMode,
  type YdbEncryptionOptions,
  type YdbEntityEncryptionOptions,
} from './ydb-encryption-options.js';

/** One physical column of a resolved tenant binding (descriptor PK order). */
export interface ResolvedTenantBindingColumnsItem {
  /** Physical column on the owning entity (shadow FK or declared scalar). */
  column: string;
  /** Tenant descriptor PK property it references. */
  property: string;
  type: YdbPrimitive;
  shadow: boolean;
}

/** The single cryptographic tenant binding of an entity. */
export interface ResolvedTenantBinding {
  descriptor: YdbTenantDescriptor;
  kind: 'navigation' | 'scalar' | 'self';
  /** navigation: relation property on the entity. */
  relationProperty?: string;
  /** scalar: entity property names ordered by descriptor PK order. */
  scalarProperties?: readonly string[];
  /** Columns in descriptor PK order. */
  columns: readonly ResolvedTenantBindingColumnsItem[];
}

/**
 * Effective per-entity encryption configuration (contract A.10).
 *
 * `master`/`data` are absent exactly when the effective mode is `legacy`: the
 * mode matrix (spec §7.4) says the new providers are "ignored" there, and the
 * legacy path keeps using the historical provider contract. Fabricating
 * placeholder providers would be a fail-open hazard, so the fields are optional.
 */
export interface ResolvedEntityEncryptionConfig {
  mode: YdbEncryptionMode;
  eekLifetime: YdbEekLifetime;
  master?: {
    read: readonly YdbMasterKeyProvider[];
    write: YdbMasterKeyProvider;
  };
  data?: {
    read: readonly YdbDataCryptoProvider[];
    write: YdbDataCryptoProvider;
  };
  blindIndex?: {
    read: readonly YdbEnvelopeBlindIndexProvider[];
    write: YdbEnvelopeBlindIndexProvider;
  };
  legacy: {
    encryptionProvider?: YdbEncryptionProvider;
    blindIndexProvider?: YdbBlindIndexProvider;
    readFallback: boolean;
  };
  /** Exactly one; required for full/per-tenant (self-binding satisfies it). */
  tenantBinding?: ResolvedTenantBinding;
}

interface RoleOverride {
  read?: readonly string[];
  write?: string;
}

interface ResolvedRole<P> {
  read: P[];
  write: P;
}

const ALLOWED_MODES = 'legacy, full, per-tenant, per-entity';

function modeInvalid(detail: string, context?: Record<string, string>): never {
  throw new YdbEncryptionError('ENCRYPTION_MODE_INVALID', detail, context);
}

/**
 * Resolves one provider role against the connection registry and an optional
 * per-entity decorator override (contract B.7 / C.1 step 7).
 *
 * Per-entity read lists may only narrow the connection registry (unknown IDs
 * fail ENCRYPTION_PROVIDER_NOT_REGISTERED), and the effective write provider
 * must belong to the effective read set.
 */
function resolveRole<P extends { readonly providerId: string }>(args: {
  role: YdbEncryptionProviderRole;
  entityName: string;
  override?: RoleOverride;
  registry: ReadonlyMap<string, P>;
  writeProvider: P | undefined;
  writeId: string | undefined;
}): ResolvedRole<P> | undefined {
  const { role, entityName, override, registry, writeProvider, writeId } = args;
  const hasOverride =
    override !== undefined &&
    (override.read !== undefined || override.write !== undefined);
  const where = `role "${role}" of ${entityName}`;

  if (!hasOverride) {
    if (!writeProvider || writeId === undefined || writeId === '') {
      return undefined;
    }
    return { read: [...registry.values()], write: writeProvider };
  }

  if (override.read !== undefined && override.read.length === 0) {
    return modeInvalid(
      `${where}: an empty read provider list is invalid; omit the role to inherit the connection configuration`,
      { role, entity: entityName },
    );
  }

  const readIds = override.read ?? [...registry.keys()];
  const read: P[] = [];
  const seen = new Set<string>();
  for (const id of readIds) {
    const provider = registry.get(id);
    if (!provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `provider id "${id}" referenced by ${where} is not registered in the connection configuration`,
        { role, providerId: id, entity: entityName },
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      read.push(provider);
    }
  }

  const effectiveWriteId = override.write ?? writeId;
  if (!effectiveWriteId) {
    return modeInvalid(`${where}: a write provider is required`, {
      role,
      entity: entityName,
    });
  }
  const write = registry.get(effectiveWriteId);
  if (!write) {
    throw new YdbEncryptionError(
      'ENCRYPTION_PROVIDER_NOT_REGISTERED',
      `write provider id "${effectiveWriteId}" referenced by ${where} is not registered ` +
        `in the connection configuration`,
      { role, providerId: effectiveWriteId, entity: entityName },
    );
  }
  if (!seen.has(effectiveWriteId)) {
    return modeInvalid(
      `${where}: effective write provider "${effectiveWriteId}" is not part of the effective read set`,
      { role, providerId: effectiveWriteId, entity: entityName },
    );
  }
  return { read, write };
}

/**
 * Resolves the effective encryption configuration of one entity
 * (contract C.1 / C.3): decorator → connection → documented defaults.
 *
 * Throws `YdbEncryptionError` for every bootstrap configuration defect:
 * ENCRYPTION_MODE_INVALID (mode/provider matrix), ENCRYPTION_TENANT_REQUIRED,
 * ENCRYPTION_TENANT_AMBIGUOUS, ENCRYPTION_PROVIDER_NOT_REGISTERED,
 * ENCRYPTION_LEGACY_PROVIDER_MISSING.
 */
export function resolveEffectiveEncryptionConfig(
  entity: typeof YdbBaseEntity,
  connection: YdbEncryptionOptions,
  registry: YdbEncryptionProviderRegistry,
  prefix?: string,
): ResolvedEntityEncryptionConfig {
  const rawMode = (connection as { mode?: unknown }).mode;
  if (rawMode === undefined || rawMode === null) {
    return modeInvalid(
      `"encryption.mode" is required when the connection "encryption" object ` +
        `is configured`,
      { entity: entity.name },
    );
  }
  if (
    rawMode !== 'legacy' &&
    rawMode !== 'full' &&
    rawMode !== 'per-tenant' &&
    rawMode !== 'per-entity'
  ) {
    // Never echo the supplied value (it can be secret-shaped and reaches
    // logs through bootstrap errors).
    return modeInvalid(`"encryption.mode" must be one of: ${ALLOWED_MODES}`, {
      entity: entity.name,
    });
  }

  const entityOptions: YdbEntityEncryptionOptions =
    getEntityEncryptionOptions(entity) ?? {};
  const mode: YdbEncryptionMode = entityOptions.mode ?? rawMode;
  if (
    mode !== 'legacy' &&
    mode !== 'full' &&
    mode !== 'per-tenant' &&
    mode !== 'per-entity'
  ) {
    return modeInvalid(
      `@YdbEncryption({ mode }) on ${entity.name} must be one of: ${ALLOWED_MODES}`,
      { entity: entity.name },
    );
  }
  const eekLifetime: YdbEekLifetime =
    entityOptions.eekLifetime ?? connection.eekLifetime ?? 'persistent';
  const readFallback =
    entityOptions.legacy?.readFallback ??
    connection.legacy?.readFallback ??
    false;
  const legacy = {
    ...(connection.legacy?.encryptionProvider !== undefined
      ? { encryptionProvider: connection.legacy.encryptionProvider }
      : {}),
    ...(connection.legacy?.blindIndexProvider !== undefined
      ? { blindIndexProvider: connection.legacy.blindIndexProvider }
      : {}),
    readFallback,
  } satisfies ResolvedEntityEncryptionConfig['legacy'];

  const envelope = isEnvelopeMode(mode);
  const overrides = entityOptions.providers;
  const resolveRoles = envelope || overrides !== undefined;

  const master = resolveRoles
    ? resolveRole({
        role: 'master',
        entityName: entity.name,
        override: overrides?.master,
        registry: registry.master,
        writeProvider: registry.master.get(registry.masterWriteId),
        writeId: registry.masterWriteId,
      })
    : undefined;
  const data = resolveRoles
    ? resolveRole({
        role: 'data',
        entityName: entity.name,
        override: overrides?.data,
        registry: registry.data,
        writeProvider: registry.data.get(registry.dataWriteId),
        writeId: registry.dataWriteId,
      })
    : undefined;
  const blindIndex = resolveRoles
    ? resolveRole({
        role: 'blindIndex',
        entityName: entity.name,
        override: overrides?.blindIndex,
        registry: registry.blindIndex,
        writeProvider:
          registry.blindIndexWriteId !== undefined
            ? registry.blindIndex.get(registry.blindIndexWriteId)
            : undefined,
        writeId: registry.blindIndexWriteId,
      })
    : undefined;

  if (envelope) {
    if (!master) {
      return modeInvalid(
        `mode "${mode}" on ${entity.name} requires connection-level master providers ` +
          `(encryption.master.readProviders/writeProvider)`,
        { entity: entity.name, mode, role: 'master' },
      );
    }
    if (!data) {
      return modeInvalid(
        `mode "${mode}" on ${entity.name} requires connection-level data providers ` +
          `(encryption.data.readProviders/writeProvider)`,
        { entity: entity.name, mode, role: 'data' },
      );
    }
    if (readFallback && !legacy.encryptionProvider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_LEGACY_PROVIDER_MISSING',
        `legacy.readFallback is enabled for ${entity.name} but no legacy encryption provider is configured`,
        { entity: entity.name, mode },
      );
    }
  }

  const rawTenantBinding =
    mode === 'legacy' && !hasDeclaredTenantBinding(entity)
      ? undefined
      : resolveTenantBinding(entity);
  const tenantBinding = rawTenantBinding
    ? {
        ...rawTenantBinding,
        descriptor: resolveTenantDescriptorTables(
          rawTenantBinding.descriptor,
          prefix,
        ),
      }
    : undefined;

  if ((mode === 'full' || mode === 'per-tenant') && !tenantBinding) {
    const descriptorHint =
      mode === 'per-tenant'
        ? '@YdbTenantKey' // per-tenant still needs a keyspace identity
        : '@YdbTenant/@YdbTenantKey or @YdbTenantEntity';
    throw new YdbEncryptionError(
      'ENCRYPTION_TENANT_REQUIRED',
      `tenant binding missing for ${entity.name}: mode "${mode}" requires exactly one ` +
        `tenant binding (${descriptorHint})`,
      { entity: entity.name, mode },
    );
  }

  return {
    mode,
    eekLifetime,
    ...(master !== undefined
      ? { master: { read: Object.freeze(master.read), write: master.write } }
      : {}),
    ...(data !== undefined
      ? { data: { read: Object.freeze(data.read), write: data.write } }
      : {}),
    ...(blindIndex !== undefined
      ? {
          blindIndex: {
            read: Object.freeze(blindIndex.read),
            write: blindIndex.write,
          },
        }
      : {}),
    legacy,
    ...(tenantBinding !== undefined ? { tenantBinding } : {}),
  };
}
