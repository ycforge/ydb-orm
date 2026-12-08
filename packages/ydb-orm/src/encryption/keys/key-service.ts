import type { YdbTenantDescriptor } from '../metadata/tenant-metadata.js';
import type { YdbTenantIdentity } from '../jobs/job-types.js';
import type { YdbEncryptionProviderRegistry } from '../providers/provider-registry.js';
import { YdbEncryptionProviderError } from '../providers/provider-errors.js';
import type { YdbTenantKeyReference } from '../envelope/references.js';
import { YdbEncryptionError } from '../errors.js';
import { encodeTekWrapBinding } from '../envelope/binding.js';
import type { YdbTekStore, TekVersionRow } from './tek-store.js';
import type { YdbTekKeyCache } from './key-cache.js';

export interface YdbKeyServiceDeps {
  scopeName: string;
  store: YdbTekStore;
  cache: YdbTekKeyCache;
  registry: YdbEncryptionProviderRegistry;
}

/**
 * Key materialization service (contract F.2).
 *
 * The minimal WS2 surface: exact-version and current-version TEK plaintext.
 * EEK unwrapping/creation and full write preparation belong to WS3.
 */
export class YdbKeyService {
  private readonly scopeName: string;
  private readonly store: YdbTekStore;
  private readonly cache: YdbTekKeyCache;
  private readonly registry: YdbEncryptionProviderRegistry;

  constructor(deps: YdbKeyServiceDeps) {
    this.scopeName = deps.scopeName;
    this.store = deps.store;
    this.cache = deps.cache;
    this.registry = deps.registry;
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
