import { v4 as uuidv4 } from 'uuid';
import type { YdbTenantDescriptor } from '../metadata/tenant-metadata.js';
import type { YdbTenantIdentity } from '../jobs/job-types.js';
import type { YdbEncryptionProviderRegistry } from '../providers/provider-registry.js';
import { YdbEncryptionProviderError } from '../providers/provider-errors.js';
import type {
  YdbEntityKeyReference,
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from '../envelope/references.js';
import { YdbEncryptionError } from '../errors.js';
import {
  encodeEekWrapBinding,
  encodeTekWrapBinding,
} from '../envelope/binding.js';
import type {
  YdbEnvelopeEek,
  YdbEnvelopeEekWrapping,
} from '../envelope/types.js';
import { decodeBase64 } from '../envelope/codec.js';
import type { YdbMasterKeyProvider } from '../providers/master-key-provider.interface.js';
import type { YdbDataCryptoProvider } from '../providers/data-crypto-provider.interface.js';
import type { YdbEekLifetime } from '../config/ydb-encryption-options.js';
import type { ResolvedEntityEncryptionConfig } from '../config/effective-config.js';
import type {
  PreparedTenantKeyFamily,
  TekVersionRow,
  YdbTekStore,
} from './tek-store.js';
import type { YdbTekKeyCache } from './key-cache.js';

export interface YdbKeyServiceDeps {
  scopeName: string;
  store: YdbTekStore;
  cache: YdbTekKeyCache;
  registry: YdbEncryptionProviderRegistry;
  generateId?: () => string;
}

/** Current TEK material plus the exact stored version row. */
export interface YdbResolvedTek {
  reference: YdbTenantKeyReference;
  row: TekVersionRow;
  material: Uint8Array;
}

/** Current TEK resolved for a write; `pending` is set when state is missing. */
export interface YdbPreparedWriteTek extends YdbResolvedTek {
  pending?: PreparedTenantKeyFamily;
}

/** Input of `createEekForWrite` (contract F.2 / spec §11.3). */
export interface YdbCreateEekInput {
  config: ResolvedEntityEncryptionConfig;
  entityName: string;
  tableName: string;
  /** Canonical complete entity PK (`pk:v1`). */
  entityPk: string;
  /** Required for `full`; absent for `per-entity`. */
  tenant?: { name: string; primaryKeyValue: string };
  /** Required for `full`: exact current TEK reference + plaintext material. */
  tek?: {
    reference: YdbTenantKeyReference;
    material: Uint8Array;
    keyFormatId: string;
  };
  eekLifetime: YdbEekLifetime;
  signal?: AbortSignal;
}

/** Result of `createEekForWrite`. */
export interface YdbCreatedEek {
  reference: YdbEntityKeyReference;
  /** Plaintext EEK material; never persisted or cached. */
  material: Uint8Array;
  wrappedKey: Uint8Array;
  keyFormatId: string;
  wrapping: YdbEnvelopeEekWrapping;
  algorithmId?: string;
}

/** Row context used to rebuild the exact EEK wrap binding on read. */
export interface YdbEekRowContext {
  entityName: string;
  tableName: string;
  primaryKeyValue: string;
  tenant?: { name: string; primaryKeyValue: string };
  /** Data provider that created the EEK (per-entity binding). */
  dataProviderId?: string;
}

/** Effective read providers used for one EEK unwrap. */
export interface YdbEekUnwrapOptions {
  signal?: AbortSignal;
  /** Narrows data-provider resolution for a TEK-wrapped EEK. */
  dataProviders?: readonly YdbDataCryptoProvider[];
  /** Narrows master-provider resolution for a MEK-wrapped EEK. */
  masterProviders?: readonly YdbMasterKeyProvider[];
}

/** Input of `rewrapEekForWrite` (contract §11.4: EEK converges to current TEK). */
export interface YdbRewrapEekInput {
  /** Stored EEK entry whose parent TEK is being superseded. */
  eek: YdbEnvelopeEek;
  /** Row context used to rebuild the exact old EEK wrap binding. */
  rowContext: YdbEekRowContext;
  /** Current TEK the EEK must be rewrapped under. */
  tek: {
    reference: YdbTenantKeyReference;
    material: Uint8Array;
    keyFormatId: string;
  };
  tenant: { name: string; primaryKeyValue: string };
  /** Effective data read providers (old and new parent provider). */
  dataProviders?: readonly YdbDataCryptoProvider[];
  signal?: AbortSignal;
}

function invalidProvider(detail: string, providerId?: string): never {
  throw new YdbEncryptionError(
    'ENCRYPTION_PROVIDER_INCOMPATIBLE',
    detail,
    providerId !== undefined ? { providerId } : undefined,
  );
}

function equalReference(
  left: YdbTenantKeyReference,
  right: YdbTenantKeyReference,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.tenantName === right.tenantName &&
    left.tenantPrimaryKeyValue === right.tenantPrimaryKeyValue &&
    left.tekId === right.tekId &&
    left.tekVersion === right.tekVersion
  );
}

function sameMasterReference(
  left: YdbMasterKeyReference,
  right: YdbMasterKeyReference,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.mekId === right.mekId &&
    left.mekVersion === right.mekVersion
  );
}

/**
 * Reads a provider's configured MEK identity when it exposes one. The wrap AAD
 * contains the exact parent reference (contract D.4), so a per-entity EEK needs
 * the MEK identity before `wrapKey` returns it. Providers that only resolve the
 * version inside `wrapKey` are handled by a second wrap with the resolved AAD.
 */
function configuredMasterReference(
  provider: YdbMasterKeyProvider,
): YdbMasterKeyReference | undefined {
  const candidate = provider as unknown as {
    mekId?: unknown;
    mekVersion?: unknown;
    currentMekReference?: unknown;
  };
  if (
    typeof candidate.mekId === 'string' &&
    typeof candidate.mekVersion === 'string'
  ) {
    return {
      providerId: provider.providerId,
      mekId: candidate.mekId,
      mekVersion: candidate.mekVersion,
    };
  }
  const current = candidate.currentMekReference;
  if (current !== null && typeof current === 'object') {
    const reference = current as Partial<YdbMasterKeyReference>;
    if (
      typeof reference.mekId === 'string' &&
      typeof reference.mekVersion === 'string'
    ) {
      return {
        providerId: provider.providerId,
        mekId: reference.mekId,
        mekVersion: reference.mekVersion,
      };
    }
  }
  return undefined;
}

/**
 * Key materialization service (contract F.2).
 *
 * Resolves exact TEK generations, creates row EEKs for writes and unwraps the
 * exact EEK referenced by a stored envelope. Plaintext EEK material is never
 * cached; only TEK plaintext uses `YdbTekKeyCache`.
 */
export class YdbKeyService {
  private readonly scopeName: string;
  private readonly store: YdbTekStore;
  private readonly cache: YdbTekKeyCache;
  private readonly registry: YdbEncryptionProviderRegistry;
  private readonly generateId: () => string;

  constructor(deps: YdbKeyServiceDeps) {
    this.scopeName = deps.scopeName;
    this.store = deps.store;
    this.cache = deps.cache;
    this.registry = deps.registry;
    this.generateId = deps.generateId ?? (() => uuidv4());
  }

  private referenceFor(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    row: TekVersionRow,
  ): YdbTenantKeyReference {
    return {
      providerId: row.dataProviderId,
      tenantName: descriptor.name,
      tenantPrimaryKeyValue: identity.primaryKeyValue,
      tekId: row.tekId,
      tekVersion: String(row.version),
    };
  }

  private async materializeTek(
    reference: YdbTenantKeyReference,
    row: TekVersionRow,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.cache.getOrLoad(
      {
        scopeName: this.scopeName,
        tenantName: reference.tenantName,
        tenantPkValue: reference.tenantPrimaryKeyValue,
        tekId: reference.tekId,
        tekVersion: reference.tekVersion,
        dataProviderId: row.dataProviderId,
        keyFormatId: row.keyFormatId,
      },
      async () => this.unwrapTek(reference, row, signal),
    );
  }

  /** Resolves one exact TEK generation (row + plaintext) without substitution. */
  async resolveTekExact(
    reference: YdbTenantKeyReference,
    options?: { signal?: AbortSignal },
  ): Promise<YdbResolvedTek> {
    const row = await this.store.getTekExact(reference);
    const material = await this.materializeTek(reference, row, options?.signal);
    return { reference, row, material };
  }

  /**
   * Resolves the current TEK for a write without writing key state. When the
   * tenant has no state row yet, candidate state + version-1 rows and their
   * plaintext material are returned for the caller's atomic transaction.
   */
  async prepareCurrentTekForWrite(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    options?: { signal?: AbortSignal },
  ): Promise<YdbPreparedWriteTek> {
    const state = await this.store.getStateRow(descriptor, identity);
    if (!state) {
      const pending = await this.store.prepareTenantKeyFamily(
        descriptor,
        identity,
        options?.signal,
      );
      const reference: YdbTenantKeyReference = {
        providerId: pending.row.dataProviderId,
        tenantName: descriptor.name,
        tenantPrimaryKeyValue: identity.primaryKeyValue,
        tekId: pending.tekId,
        tekVersion: '1',
      };
      return {
        reference,
        row: pending.row,
        material: pending.material,
        pending,
      };
    }
    const row = await this.store.getTekVersionRow(
      descriptor,
      identity,
      state.currentVersion,
    );
    if (!row || row.tekId !== state.tekId) {
      throw new YdbEncryptionError(
        'ENCRYPTION_KEY_NOT_FOUND',
        `current TEK ${state.tekId}:${state.currentVersion} of tenant "${descriptor.name}" was not found`,
        { tenant: descriptor.name, tekVersion: state.currentVersion },
      );
    }
    if (row.status === 'disabled') {
      throw new YdbEncryptionError(
        'ENCRYPTION_CURRENT_KEY_DISABLED',
        `current TEK ${row.tekId}:${row.version} of tenant "${descriptor.name}" is disabled; ` +
          `rotate to create a new version`,
        { tenant: descriptor.name, tekVersion: row.version },
      );
    }
    const reference = this.referenceFor(descriptor, identity, row);
    const material = await this.materializeTek(reference, row, options?.signal);
    return { reference, row, material };
  }

  /**
   * Creates one row EEK (version `1`) for an insert (contract F.2 / spec
   * §11.3). `persistent` and `per-write` are identical on the initial insert.
   */
  async createEekForWrite(input: YdbCreateEekInput): Promise<YdbCreatedEek> {
    const data = input.config.data?.write;
    if (!data) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `mode "${input.config.mode}" requires a data write provider to create an EEK`,
        { entity: input.entityName },
      );
    }
    const eekId = this.generateId();
    const eekVersion = '1';
    const reference: YdbEntityKeyReference = {
      providerId: data.providerId,
      entityName: input.entityName,
      tableName: input.tableName,
      primaryKeyValue: input.entityPk,
      eekId,
      eekVersion,
    };

    if (input.config.mode === 'full') {
      if (!input.tenant || !input.tek) {
        throw new YdbEncryptionError(
          'ENCRYPTION_MODE_INVALID',
          `mode "full" requires a tenant binding and the current TEK to create an EEK`,
          { entity: input.entityName },
        );
      }
      if (input.tek.keyFormatId !== data.keyFormatId) {
        return invalidProvider(
          `data provider "${data.providerId}" (${data.keyFormatId}) cannot wrap an EEK under ` +
            `TEK format "${input.tek.keyFormatId}"`,
          data.providerId,
        );
      }
      const wrapper = input.config.data?.read.find(
        (provider) => provider.providerId === input.tek!.reference.providerId,
      );
      if (!wrapper) {
        throw new YdbEncryptionError(
          'ENCRYPTION_PROVIDER_NOT_REGISTERED',
          `data provider "${input.tek.reference.providerId}" of the current TEK is not ` +
            `registered for ${input.entityName}`,
          { providerId: input.tek.reference.providerId },
        );
      }
      if (wrapper.keyFormatId !== input.tek.keyFormatId) {
        return invalidProvider(
          `data provider "${wrapper.providerId}" (${wrapper.keyFormatId}) cannot wrap an ` +
            `EEK under TEK format "${input.tek.keyFormatId}"`,
          wrapper.providerId,
        );
      }
      return this.createTekWrappedEek(
        input,
        data,
        wrapper,
        reference,
        eekId,
        eekVersion,
      );
    }

    if (input.config.mode === 'per-entity') {
      return this.createMekWrappedEek(
        input,
        data,
        reference,
        eekId,
        eekVersion,
      );
    }

    throw new YdbEncryptionError(
      'ENCRYPTION_MODE_INVALID',
      `mode "${input.config.mode}" does not use an EEK`,
      { entity: input.entityName, mode: input.config.mode },
    );
  }

  private async createTekWrappedEek(
    input: YdbCreateEekInput,
    data: YdbDataCryptoProvider,
    wrapper: YdbDataCryptoProvider,
    reference: YdbEntityKeyReference,
    eekId: string,
    eekVersion: string,
  ): Promise<YdbCreatedEek> {
    const tenant = input.tenant!;
    const tek = input.tek!;
    const generated = await wrapper.generateKey({
      purpose: 'eek',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const keyFormatId = generated.keyFormatId;
    if (keyFormatId !== wrapper.keyFormatId) {
      generated.keyMaterial.fill(0);
      return invalidProvider(
        `data provider "${wrapper.providerId}" generated EEK format "${keyFormatId}" ` +
          `instead of its declared "${wrapper.keyFormatId}"`,
        wrapper.providerId,
      );
    }
    const aad = encodeEekWrapBinding({
      tableName: input.tableName,
      entityName: input.entityName,
      primaryKeyValue: input.entityPk,
      eekId,
      eekVersion,
      parent: { kind: 'tek', reference: tek.reference },
      tenant,
      dataProviderId: wrapper.providerId,
      keyFormatId,
    });
    let wrapped;
    try {
      wrapped = await wrapper.wrapKey({
        keyMaterial: generated.keyMaterial,
        purpose: 'eek',
        eek: { eekId, eekVersion },
        parentTek: tek.reference,
        parentTekMaterial: tek.material,
        tenant,
        entity: {
          entityName: input.entityName,
          tableName: input.tableName,
          primaryKeyValue: input.entityPk,
        },
        keyFormatId,
        aad,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      generated.keyMaterial.fill(0);
      throw error;
    }
    if (!equalReference(wrapped.parentTek, tek.reference)) {
      generated.keyMaterial.fill(0);
      return invalidProvider(
        `data provider "${wrapper.providerId}" wrapped the EEK with a different parent TEK ` +
          `(${wrapped.parentTek.tekId}:${wrapped.parentTek.tekVersion}) than requested ` +
          `(${tek.reference.tekId}:${tek.reference.tekVersion})`,
        wrapper.providerId,
      );
    }
    if (keyFormatId !== data.keyFormatId) {
      generated.keyMaterial.fill(0);
      return invalidProvider(
        `data provider "${data.providerId}" (${data.keyFormatId}) cannot encrypt fields ` +
          `with EEK format "${keyFormatId}"`,
        data.providerId,
      );
    }
    return {
      reference,
      material: generated.keyMaterial,
      wrappedKey: wrapped.wrappedKey,
      keyFormatId,
      wrapping: {
        kind: 'tek',
        reference: tek.reference,
        ...(wrapped.algorithmId !== undefined
          ? { algorithmId: wrapped.algorithmId }
          : {}),
      },
      ...(wrapped.algorithmId !== undefined
        ? { algorithmId: wrapped.algorithmId }
        : {}),
    };
  }

  private async createMekWrappedEek(
    input: YdbCreateEekInput,
    data: YdbDataCryptoProvider,
    reference: YdbEntityKeyReference,
    eekId: string,
    eekVersion: string,
  ): Promise<YdbCreatedEek> {
    const master = input.config.master?.write;
    if (!master) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `mode "per-entity" requires a master write provider to wrap an EEK`,
        { entity: input.entityName },
      );
    }
    const generated = await data.generateKey({
      purpose: 'eek',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const keyFormatId = generated.keyFormatId;
    if (keyFormatId !== data.keyFormatId) {
      generated.keyMaterial.fill(0);
      return invalidProvider(
        `data provider "${data.providerId}" generated EEK format "${keyFormatId}" ` +
          `instead of its declared "${data.keyFormatId}"`,
        data.providerId,
      );
    }

    const known = configuredMasterReference(master);
    const provisional: YdbMasterKeyReference = known ?? {
      providerId: master.providerId,
      mekId: '',
      mekVersion: '',
    };
    const buildAad = (mek: YdbMasterKeyReference): string =>
      encodeEekWrapBinding({
        tableName: input.tableName,
        entityName: input.entityName,
        primaryKeyValue: input.entityPk,
        eekId,
        eekVersion,
        parent: { kind: 'mek', reference: mek },
        dataProviderId: data.providerId,
        keyFormatId,
      });
    const doWrap = (mek: YdbMasterKeyReference) =>
      master.wrapKey({
        keyMaterial: generated.keyMaterial,
        purpose: 'eek',
        child: { purpose: 'eek', eekId, eekVersion },
        entity: {
          entityName: input.entityName,
          tableName: input.tableName,
          primaryKeyValue: input.entityPk,
        },
        dataProviderId: data.providerId,
        keyFormatId,
        aad: buildAad(mek),
        ...(input.signal ? { signal: input.signal } : {}),
      });

    let wrapped;
    try {
      const wrappedOnce = await doWrap(provisional);
      if (wrappedOnce.mek.providerId !== master.providerId) {
        generated.keyMaterial.fill(0);
        return invalidProvider(
          `master provider "${master.providerId}" returned a reference for a different ` +
            `provider "${wrappedOnce.mek.providerId}"`,
          master.providerId,
        );
      }
      if (wrappedOnce.mek.mekId === '' || wrappedOnce.mek.mekVersion === '') {
        generated.keyMaterial.fill(0);
        return invalidProvider(
          `master provider "${master.providerId}" returned an incomplete MEK reference`,
          master.providerId,
        );
      }
      if (known !== undefined) {
        if (!sameMasterReference(wrappedOnce.mek, known)) {
          generated.keyMaterial.fill(0);
          return invalidProvider(
            `master provider "${master.providerId}" wrapped the EEK with a different ` +
              `exact MEK reference than configured`,
            master.providerId,
          );
        }
        wrapped = wrappedOnce;
      } else {
        // The exact MEK reference is part of the wrap AAD; rewrap with the
        // resolved reference so the persisted envelope can authenticate it.
        // Snapshot the identity as strings first: a provider may return (and
        // mutate) one shared object, so comparing the second result with the
        // first call's object could compare that object with itself.
        const referenceOnce: YdbMasterKeyReference = {
          providerId: wrappedOnce.mek.providerId,
          mekId: wrappedOnce.mek.mekId,
          mekVersion: wrappedOnce.mek.mekVersion,
        };
        wrapped = await doWrap(referenceOnce);
        if (!sameMasterReference(wrapped.mek, referenceOnce)) {
          generated.keyMaterial.fill(0);
          return invalidProvider(
            `master provider "${master.providerId}" changed the primary MEK version ` +
              `between wrap calls; the envelope reference would not match its AAD`,
            master.providerId,
          );
        }
      }
    } catch (error) {
      generated.keyMaterial.fill(0);
      throw error;
    }
    return {
      reference,
      material: generated.keyMaterial,
      wrappedKey: wrapped.wrappedKey,
      keyFormatId,
      wrapping: {
        kind: 'mek',
        reference: wrapped.mek,
        ...(wrapped.algorithmId !== undefined
          ? { algorithmId: wrapped.algorithmId }
          : {}),
      },
      ...(wrapped.algorithmId !== undefined
        ? { algorithmId: wrapped.algorithmId }
        : {}),
    };
  }

  /**
   * Unwraps the exact EEK referenced by a stored envelope (contract F.2).
   * Never uses the current TEK and never caches plaintext EEK material.
   */
  async unwrapEek(
    eek: YdbEnvelopeEek,
    rowContext: YdbEekRowContext,
    options?: YdbEekUnwrapOptions,
  ): Promise<Uint8Array> {
    const wrappedKey = decodeBase64(eek.wrappedKey, 'envelope.eek.wrappedKey');
    if (eek.wrapping.kind === 'tek') {
      const parent = eek.wrapping.reference;
      const resolved = await this.resolveTekExact(parent, options);
      try {
        if (resolved.row.keyFormatId !== eek.keyFormatId) {
          return invalidProvider(
            `EEK ${eek.id}:${eek.version} declares key format "${eek.keyFormatId}" but ` +
              `TEK ${parent.tekId}:${parent.tekVersion} was generated as ` +
              `"${resolved.row.keyFormatId}"`,
            parent.providerId,
          );
        }
        const provider = (
          options?.dataProviders ?? [...this.registry.data.values()]
        ).find((candidate) => candidate.providerId === parent.providerId);
        if (!provider) {
          throw new YdbEncryptionError(
            'ENCRYPTION_PROVIDER_NOT_REGISTERED',
            `data provider "${parent.providerId}" referenced by EEK ${eek.id}:${eek.version} ` +
              `is not registered`,
            { providerId: parent.providerId },
          );
        }
        if (provider.keyFormatId !== eek.keyFormatId) {
          return invalidProvider(
            `data provider "${provider.providerId}" (${provider.keyFormatId}) cannot unwrap ` +
              `EEK format "${eek.keyFormatId}"`,
            provider.providerId,
          );
        }
        const aad = encodeEekWrapBinding({
          tableName: rowContext.tableName,
          entityName: rowContext.entityName,
          primaryKeyValue: rowContext.primaryKeyValue,
          eekId: eek.id,
          eekVersion: eek.version,
          parent: { kind: 'tek', reference: parent },
          ...(rowContext.tenant !== undefined
            ? { tenant: rowContext.tenant }
            : {}),
          dataProviderId: parent.providerId,
          keyFormatId: eek.keyFormatId,
        });
        return await provider.unwrapKey({
          wrappedKey,
          parentTek: parent,
          parentTekMaterial: resolved.material,
          aad,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      } finally {
        resolved.material.fill(0);
      }
    }

    const parent = eek.wrapping.reference;
    if (rowContext.tenant !== undefined) {
      throw new YdbEncryptionError(
        'ENCRYPTION_ENVELOPE_INVALID',
        `per-entity EEK ${eek.id}:${eek.version} must not carry a tenant binding`,
        { eekId: eek.id },
      );
    }
    if (!rowContext.dataProviderId) {
      return invalidProvider(
        `per-entity EEK ${eek.id}:${eek.version} cannot be unwrapped without the ` +
          `creating data provider id`,
      );
    }
    const provider = (
      options?.masterProviders ?? [...this.registry.master.values()]
    ).find((candidate) => candidate.providerId === parent.providerId);
    if (!provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `master provider "${parent.providerId}" referenced by EEK ${eek.id}:${eek.version} ` +
          `is not registered`,
        { providerId: parent.providerId },
      );
    }
    const aad = encodeEekWrapBinding({
      tableName: rowContext.tableName,
      entityName: rowContext.entityName,
      primaryKeyValue: rowContext.primaryKeyValue,
      eekId: eek.id,
      eekVersion: eek.version,
      parent: { kind: 'mek', reference: parent },
      dataProviderId: rowContext.dataProviderId,
      keyFormatId: eek.keyFormatId,
    });
    try {
      return await provider.unwrapKey({
        wrappedKey,
        mek: parent,
        aad,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (error instanceof YdbEncryptionProviderError) {
        if (error.code === 'CRYPTO_KEY_NOT_FOUND') {
          throw new YdbEncryptionError(
            'ENCRYPTION_KEY_NOT_FOUND',
            `EEK ${eek.id}:${eek.version} has no available MEK version ` +
              `${parent.providerId}/${parent.mekId}/${parent.mekVersion}`,
            { providerId: parent.providerId, eekId: eek.id },
          );
        }
        if (error.code === 'CRYPTO_KEY_DISABLED') {
          throw new YdbEncryptionError(
            'ENCRYPTION_KEY_DISABLED',
            `EEK ${eek.id}:${eek.version} is disabled at the MEK provider`,
            { providerId: parent.providerId, eekId: eek.id },
          );
        }
      }
      throw error;
    }
  }

  /** Inserts prepared initial key rows on the caller's executor/transaction. */
  async insertPreparedKeyFamily(
    prepared: PreparedTenantKeyFamily,
    executor: import('../../core/interfaces.js').YdbExecutor,
  ): Promise<void> {
    await this.store.insertPreparedKeyFamily(prepared, executor);
  }

  /**
   * Rewraps a stored EEK under the current TEK without changing its identity
   * (contract §11.4: a persistent EEK converges to the current TEK parent and
   * never regresses to an older one). Plaintext EEK material lives only for the
   * duration of this call and is zeroized on every path.
   */
  async rewrapEekForWrite(input: YdbRewrapEekInput): Promise<{
    wrappedKey: Uint8Array;
    wrapping: YdbEnvelopeEekWrapping;
  }> {
    if (input.eek.wrapping.kind !== 'tek') {
      throw new YdbEncryptionError(
        'ENCRYPTION_ENVELOPE_INVALID',
        `EEK ${input.eek.id}:${input.eek.version} is not wrapped by a TEK and cannot be rewrapped`,
        { eekId: input.eek.id },
      );
    }
    if (input.tek.keyFormatId !== input.eek.keyFormatId) {
      return invalidProvider(
        `data provider of the current TEK (${input.tek.keyFormatId}) cannot rewrap EEK ` +
          `format "${input.eek.keyFormatId}"`,
        input.tek.reference.providerId,
      );
    }
    const providers = input.dataProviders ?? [...this.registry.data.values()];
    const provider = providers.find(
      (candidate) => candidate.providerId === input.tek.reference.providerId,
    );
    if (!provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `data provider "${input.tek.reference.providerId}" of the current TEK is not ` +
          `registered for rewrapping EEK ${input.eek.id}:${input.eek.version}`,
        { providerId: input.tek.reference.providerId },
      );
    }
    const material = await this.unwrapEek(input.eek, input.rowContext, {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.dataProviders !== undefined
        ? { dataProviders: input.dataProviders }
        : {}),
    });
    try {
      const aad = encodeEekWrapBinding({
        tableName: input.rowContext.tableName,
        entityName: input.rowContext.entityName,
        primaryKeyValue: input.rowContext.primaryKeyValue,
        eekId: input.eek.id,
        eekVersion: input.eek.version,
        parent: { kind: 'tek', reference: input.tek.reference },
        tenant: input.tenant,
        dataProviderId: provider.providerId,
        keyFormatId: input.eek.keyFormatId,
      });
      const wrapped = await provider.wrapKey({
        keyMaterial: material,
        purpose: 'eek',
        eek: { eekId: input.eek.id, eekVersion: input.eek.version },
        parentTek: input.tek.reference,
        parentTekMaterial: input.tek.material,
        tenant: input.tenant,
        entity: {
          entityName: input.rowContext.entityName,
          tableName: input.rowContext.tableName,
          primaryKeyValue: input.rowContext.primaryKeyValue,
        },
        keyFormatId: input.eek.keyFormatId,
        aad,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!equalReference(wrapped.parentTek, input.tek.reference)) {
        return invalidProvider(
          `data provider "${provider.providerId}" rewrapped EEK ` +
            `${input.eek.id}:${input.eek.version} under a different TEK than requested`,
          provider.providerId,
        );
      }
      return {
        wrappedKey: wrapped.wrappedKey,
        wrapping: {
          kind: 'tek',
          reference: input.tek.reference,
          ...(wrapped.algorithmId !== undefined
            ? { algorithmId: wrapped.algorithmId }
            : {}),
        },
      };
    } finally {
      this.releaseWriteMaterial(material);
    }
  }

  /** Best-effort zeroization of material held by a prepared write plan. */
  releaseWriteMaterial(material: Uint8Array | undefined): void {
    if (material === undefined) return;
    try {
      material.fill(0);
    } catch {
      // Best effort.
    }
  }

  /** Resolves the exact current TEK reference (no plaintext materialization). */
  async currentTekReference(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    options?: { createIfMissing?: boolean; signal?: AbortSignal },
  ): Promise<{ reference: YdbTenantKeyReference; state: TekVersionRow }> {
    let state = await this.store.getStateRow(descriptor, identity);
    if (!state) {
      if (options?.createIfMissing === false) {
        throw new YdbEncryptionError(
          'ENCRYPTION_KEY_NOT_FOUND',
          `tenant "${descriptor.name}" has no TEK state row`,
          { tenant: descriptor.name },
        );
      }
      await this.store.ensureTenantKeyFamily(descriptor, identity, {
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      state = await this.store.getStateRow(descriptor, identity);
      if (!state) {
        throw new YdbEncryptionError(
          'ENCRYPTION_KEY_NOT_FOUND',
          `tenant "${descriptor.name}" has no TEK state row after creation`,
          { tenant: descriptor.name },
        );
      }
    }
    const row = await this.store.getTekVersionRow(
      descriptor,
      identity,
      state.currentVersion,
    );
    if (!row || row.tekId !== state.tekId) {
      throw new YdbEncryptionError(
        'ENCRYPTION_KEY_NOT_FOUND',
        `current TEK ${state.tekId}:${state.currentVersion} of tenant "${descriptor.name}" was not found`,
        { tenant: descriptor.name, tekVersion: state.currentVersion },
      );
    }
    if (row.status === 'disabled') {
      throw new YdbEncryptionError(
        'ENCRYPTION_CURRENT_KEY_DISABLED',
        `current TEK ${row.tekId}:${row.version} of tenant "${descriptor.name}" is disabled; ` +
          `rotate to create a new version`,
        { tenant: descriptor.name, tekVersion: row.version },
      );
    }
    return {
      reference: this.referenceFor(descriptor, identity, row),
      state: row,
    };
  }

  /**
   * Resolves plaintext TEK material for the exact stored generation. The
   * result is cached per scope/TEK generation; decryption never substitutes a
   * different "current" version.
   */
  async tekMaterialExact(
    reference: YdbTenantKeyReference,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const row = await this.store.getTekExact(reference);
    return this.cache.getOrLoad(
      {
        scopeName: this.scopeName,
        tenantName: reference.tenantName,
        tenantPkValue: reference.tenantPrimaryKeyValue,
        tekId: reference.tekId,
        tekVersion: reference.tekVersion,
        dataProviderId: row.dataProviderId,
        keyFormatId: row.keyFormatId,
      },
      async () => this.unwrapTek(reference, row, options?.signal),
    );
  }

  /** Resolves plaintext material of the current TEK (singleflight-cached). */
  async currentTekMaterial(
    descriptor: YdbTenantDescriptor,
    identity: YdbTenantIdentity,
    options?: { createIfMissing?: boolean; signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const { reference, state } = await this.currentTekReference(
      descriptor,
      identity,
      options,
    );
    return this.cache.getOrLoad(
      {
        scopeName: this.scopeName,
        tenantName: reference.tenantName,
        tenantPkValue: reference.tenantPrimaryKeyValue,
        tekId: reference.tekId,
        tekVersion: reference.tekVersion,
        dataProviderId: state.dataProviderId,
        keyFormatId: state.keyFormatId,
      },
      async () => this.unwrapTek(reference, state, options?.signal),
    );
  }

  private async unwrapTek(
    reference: YdbTenantKeyReference,
    row: TekVersionRow,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const provider = this.registry.master.get(row.mekProviderId);
    if (!provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_NOT_REGISTERED',
        `master provider "${row.mekProviderId}" referenced by TEK ` +
          `${row.tekId}:${row.version} is not registered`,
        { providerId: row.mekProviderId },
      );
    }
    const aad = encodeTekWrapBinding({
      keyspaceName: reference.tenantName,
      tenantPrimaryKeyValue: reference.tenantPrimaryKeyValue,
      tekId: row.tekId,
      tekVersion: String(row.version),
      dataProviderId: row.dataProviderId,
      keyFormatId: row.keyFormatId,
    });
    try {
      return await provider.unwrapKey({
        wrappedKey: row.wrappedKey,
        mek: {
          providerId: row.mekProviderId,
          mekId: row.mekId,
          mekVersion: row.mekVersion,
        },
        aad,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof YdbEncryptionProviderError) {
        if (error.code === 'CRYPTO_KEY_NOT_FOUND') {
          throw new YdbEncryptionError(
            'ENCRYPTION_KEY_NOT_FOUND',
            `TEK ${row.tekId}:${row.version} has no available MEK version ` +
              `${row.mekProviderId}/${row.mekId}/${row.mekVersion}`,
            { providerId: row.mekProviderId, tekId: row.tekId },
          );
        }
        if (error.code === 'CRYPTO_KEY_DISABLED') {
          throw new YdbEncryptionError(
            'ENCRYPTION_KEY_DISABLED',
            `TEK ${row.tekId}:${row.version} is disabled at the MEK provider`,
            { providerId: row.mekProviderId, tekId: row.tekId },
          );
        }
      }
      throw error;
    }
  }
}
