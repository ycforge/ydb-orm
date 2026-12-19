import {
  isEnvelopeMode,
  type YdbEncryptionOptions,
} from '../config/ydb-encryption-options.js';
import { isValidProviderId } from '../envelope/references.js';
import { YdbEncryptionError } from '../errors.js';
import type { YdbMasterKeyProvider } from './master-key-provider.interface.js';
import type { YdbDataCryptoProvider } from './data-crypto-provider.interface.js';
import type { YdbEnvelopeBlindIndexProvider } from './blind-index-provider.interface.js';

export type YdbEncryptionProviderRole = 'master' | 'data' | 'blindIndex';

interface IdentifiedProvider {
  readonly providerId: string;
}

/**
 * Immutable provider registry of one ORM scope (spec §5.1, contract A.9).
 *
 * Maps only ever contain providers registered for their role in the connection
 * configuration; the write provider is auto-included in its read map.
 */
export interface YdbEncryptionProviderRegistry {
  readonly master: ReadonlyMap<string, YdbMasterKeyProvider>;
  readonly data: ReadonlyMap<string, YdbDataCryptoProvider>;
  readonly blindIndex: ReadonlyMap<string, YdbEnvelopeBlindIndexProvider>;
  readonly masterWriteId: string;
  readonly dataWriteId: string;
  readonly blindIndexWriteId?: string;
}

/** Empty registry used by legacy-only configurations (new providers unused). */
export function createEmptyEncryptionProviderRegistry(): YdbEncryptionProviderRegistry {
  return Object.freeze({
    master: Object.freeze(new Map<string, YdbMasterKeyProvider>()),
    data: Object.freeze(new Map<string, YdbDataCryptoProvider>()),
    blindIndex: Object.freeze(new Map<string, YdbEnvelopeBlindIndexProvider>()),
    masterWriteId: '',
    dataWriteId: '',
  });
}

function describeId(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value) ?? typeof value;
  } catch {
    return typeof value;
  }
}

function freezeMap<T>(map: Map<string, T>): ReadonlyMap<string, T> {
  return Object.freeze(map);
}

function addProviders<T extends IdentifiedProvider>(
  map: Map<string, T>,
  providers: readonly T[] | undefined,
  role: YdbEncryptionProviderRole,
): void {
  for (const provider of providers ?? []) {
    const id = (provider as { providerId?: unknown } | undefined)?.providerId;
    if (!isValidProviderId(id)) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_ID_DUPLICATE',
        `provider id ${JSON.stringify(id ?? null)} in role ${role} is not a valid ` +
          `stable id (expected /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)`,
        { role, providerId: describeId(id) },
      );
    }
    const existing = map.get(id);
    if (existing !== undefined && existing !== provider) {
      throw new YdbEncryptionError(
        'ENCRYPTION_PROVIDER_ID_DUPLICATE',
        `provider id "${id}" is registered twice in role ${role} with different instances`,
        { role, providerId: id },
      );
    }
    map.set(id, provider);
  }
}

function writeProviderId<T extends IdentifiedProvider>(
  provider: T | undefined,
  role: YdbEncryptionProviderRole,
): string | undefined {
  if (provider === undefined) return undefined;
  const id = (provider as { providerId?: unknown }).providerId;
  if (!isValidProviderId(id)) {
    throw new YdbEncryptionError(
      'ENCRYPTION_PROVIDER_ID_DUPLICATE',
      `write provider id ${JSON.stringify(id ?? null)} in role ${role} is not a valid ` +
        `stable id (expected /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)`,
      { role, providerId: describeId(id) },
    );
  }
  return id;
}

function assertKeyFormatIds(
  data: ReadonlyMap<string, YdbDataCryptoProvider>,
): void {
  for (const [id, provider] of data) {
    const keyFormatId = (provider as { keyFormatId?: unknown }).keyFormatId;
    if (typeof keyFormatId !== 'string' || keyFormatId.length === 0) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `data provider "${id}" does not expose a non-empty keyFormatId`,
        { providerId: id },
      );
    }
  }
}

/**
 * Builds the immutable provider registry of one connection configuration
 * (contract A.9). The write provider is auto-added to its read map; a duplicate
 * ID with a different instance (or a malformed ID) fails bootstrap.
 *
 * For `legacy` the new providers are optional and never used (decision-table
 * row 1/10); for every envelope mode both master and data providers are
 * required (rows 7/8 → ENCRYPTION_MODE_INVALID).
 */
export function buildEncryptionProviderRegistry(
  options: YdbEncryptionOptions,
): YdbEncryptionProviderRegistry {
  const master = new Map<string, YdbMasterKeyProvider>();
  const data = new Map<string, YdbDataCryptoProvider>();
  const blindIndex = new Map<string, YdbEnvelopeBlindIndexProvider>();

  const masterWrite = options.master?.writeProvider;
  const dataWrite = options.data?.writeProvider;
  const blindIndexWrite = options.blindIndex?.writeProvider;

  addProviders(master, options.master?.readProviders, 'master');
  addProviders(master, masterWrite ? [masterWrite] : undefined, 'master');
  addProviders(data, options.data?.readProviders, 'data');
  addProviders(data, dataWrite ? [dataWrite] : undefined, 'data');
  addProviders(blindIndex, options.blindIndex?.readProviders, 'blindIndex');
  addProviders(
    blindIndex,
    blindIndexWrite ? [blindIndexWrite] : undefined,
    'blindIndex',
  );

  const masterWriteId = writeProviderId(masterWrite, 'master');
  const dataWriteId = writeProviderId(dataWrite, 'data');
  const blindIndexWriteId = writeProviderId(blindIndexWrite, 'blindIndex');

  assertKeyFormatIds(data);

  if (isEnvelopeMode(options.mode)) {
    if (!masterWriteId || master.size === 0) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `mode "${options.mode}" requires at least one master provider (encryption.master)`,
        { mode: options.mode, role: 'master' },
      );
    }
    if (!dataWriteId || data.size === 0) {
      throw new YdbEncryptionError(
        'ENCRYPTION_MODE_INVALID',
        `mode "${options.mode}" requires at least one data provider (encryption.data)`,
        { mode: options.mode, role: 'data' },
      );
    }
  }

  return Object.freeze({
    master: freezeMap(master),
    data: freezeMap(data),
    blindIndex: freezeMap(blindIndex),
    masterWriteId: masterWriteId ?? '',
    dataWriteId: dataWriteId ?? '',
    ...(blindIndexWriteId !== undefined ? { blindIndexWriteId } : {}),
  });
}
