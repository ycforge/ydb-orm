/**
 * `@ycforge/orm-security-providers` — local implementations of the
 * algorithm-agnostic `@ycforge/ydb-orm` envelope-encryption provider contracts.
 *
 * The public surface is an explicit allowlist: provider classes, their options,
 * stable default IDs and the stack factory. Nothing from the core package is
 * re-exported here; import contracts from `@ycforge/ydb-orm` directly.
 */
export {
  LocalRawMasterKeyProvider,
  LOCAL_RAW_MASTER_ALGORITHM_ID,
} from './local-raw-master-key.provider.js';
export type { LocalRawMasterKeyProviderOptions } from './local-raw-master-key.provider.js';

export {
  LocalAesGcmDataCryptoProvider,
  DEFAULT_LOCAL_KEY_FORMAT_ID,
  LOCAL_AES_GCM_ALGORITHM_ID,
} from './local-aes-gcm-data.provider.js';
export type { LocalAesGcmDataCryptoProviderOptions } from './local-aes-gcm-data.provider.js';

export {
  LocalHmacBlindIndexProvider,
  LOCAL_BLIND_INDEX_DOMAIN,
} from './local-hmac-blind-index.provider.js';
export type {
  LocalBlindIndexEncoding,
  LocalHmacBlindIndexProviderOptions,
} from './local-hmac-blind-index.provider.js';

export {
  createLocalEnvelopeStack,
  createLocalEncryptionStack,
  DEFAULT_LOCAL_PROVIDER_PREFIX,
} from './local-stack.js';
export type {
  LocalEnvelopeStack,
  LocalEnvelopeStackOptions,
} from './local-stack.js';

export type { LocalProviderWarningSink } from './warning.js';
