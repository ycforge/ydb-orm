import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import { LocalAesGcmDataCryptoProvider } from './local-aes-gcm-data.provider.js';
import {
  LocalHmacBlindIndexProvider,
  type LocalBlindIndexEncoding,
} from './local-hmac-blind-index.provider.js';
import { LocalRawMasterKeyProvider } from './local-raw-master-key.provider.js';
import { requireProviderId } from './crypto/bytes.js';

/** Default prefix of the provider IDs created by the stack factory. */
export const DEFAULT_LOCAL_PROVIDER_PREFIX = 'ycforge.local';

/** Options of {@link createLocalEnvelopeStack}. */
export interface LocalEnvelopeStackOptions {
  /** Raw 32-byte master encryption key (MEK). */
  masterKey: Uint8Array;
  /** Raw 32-byte HMAC secret for blind indexes (independent from the MEK). */
  hmacKey: Uint8Array;
  /** Prefix of the three provider IDs; defaults to `ycforge.local`. */
  providerPrefix?: string;
  /** Opaque MEK identity; defaults to `${providerPrefix}.mek`. */
  mekId?: string;
  /** Opaque MEK version; defaults to `"1"`. */
  mekVersion?: string;
  /** Key-material format; defaults to `ycforge.raw-aes-256:v1`. */
  dataKeyFormatId?: string;
  /** Blind-index digest encoding; defaults to `base64url`. */
  blindIndexEncoding?: LocalBlindIndexEncoding;
  /** Receives the one-time non-production warning. Defaults to `console.warn`. */
  onWarning?: (message: string) => void;
}

/** One consistent set of local providers for an envelope-mode configuration. */
export interface LocalEnvelopeStack {
  readonly master: LocalRawMasterKeyProvider;
  readonly data: LocalAesGcmDataCryptoProvider;
  readonly blindIndex: LocalHmacBlindIndexProvider;
  /** Stable IDs of the three providers, for `readProviders`/`writeProvider` wiring. */
  readonly providerIds: {
    readonly master: string;
    readonly data: string;
    readonly blindIndex: string;
  };
}

function requirePrefix(value: unknown): string {
  const prefix = requireProviderId(value, 'providerPrefix');
  // The composed IDs append a role suffix, so the prefix must leave room.
  if (prefix.length > 96) {
    throw new YdbEncryptionProviderError(
      'CRYPTO_INVALID_KEY_REFERENCE',
      'providerPrefix is too long: composed provider ids must stay within 128 characters',
    );
  }
  return prefix;
}

/**
 * Creates a coherent local provider stack for development and self-managed
 * installations: raw MEK, AES-256-GCM data crypto and HMAC blind index.
 *
 * The three provider IDs are derived from one stable prefix, so every process
 * that receives the same configuration persists identical references. The
 * stack is NOT a production KMS substitute (see the emitted warning).
 */
export function createLocalEnvelopeStack(
  options: LocalEnvelopeStackOptions,
): LocalEnvelopeStack {
  const prefix = requirePrefix(
    options.providerPrefix ?? DEFAULT_LOCAL_PROVIDER_PREFIX,
  );
  const masterId = `${prefix}.raw-master:v1`;
  const dataId = `${prefix}.aes-gcm:v1`;
  const blindIndexId = `${prefix}.hmac:v1`;

  const master = new LocalRawMasterKeyProvider({
    providerId: masterId,
    mekId: options.mekId ?? `${prefix}.mek`,
    ...(options.mekVersion === undefined
      ? {}
      : { mekVersion: options.mekVersion }),
    key: options.masterKey,
    ...(options.onWarning === undefined
      ? {}
      : { onWarning: options.onWarning }),
  });
  const data = new LocalAesGcmDataCryptoProvider({
    providerId: dataId,
    // Pass an explicit value through untouched (including null, which the
    // provider rejects): the default must apply only to an omitted option.
    ...(options.dataKeyFormatId === undefined
      ? {}
      : { keyFormatId: options.dataKeyFormatId }),
  });
  const blindIndex = new LocalHmacBlindIndexProvider({
    providerId: blindIndexId,
    secret: options.hmacKey,
    ...(options.blindIndexEncoding === undefined
      ? {}
      : { encoding: options.blindIndexEncoding }),
  });

  return Object.freeze({
    master,
    data,
    blindIndex,
    providerIds: Object.freeze({
      master: master.providerId,
      data: data.providerId,
      blindIndex: blindIndex.providerId,
    }),
  });
}

/**
 * Historical name from the implementation plan. Prefer
 * {@link createLocalEnvelopeStack}.
 */
export const createLocalEncryptionStack = createLocalEnvelopeStack;
