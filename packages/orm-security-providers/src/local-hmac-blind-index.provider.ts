import { createHmac } from 'node:crypto';
import type {
  YdbEncryptionContext,
  YdbEnvelopeBlindIndexProvider,
} from '@ycforge/ydb-orm';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import {
  copyBytes,
  encodeComponents,
  requireProviderId,
  requireRawKey,
} from './crypto/bytes.js';
import { promiseOf } from './crypto/promise.js';

/** Domain tag of the local blind-index preimage (versioned for future rotation). */
export const LOCAL_BLIND_INDEX_DOMAIN = 'ycforge.hmac-blind-index:v1';

/** Supported output encodings of the blind-index digest. */
export type LocalBlindIndexEncoding = 'base64url' | 'hex';

/** Options of {@link LocalHmacBlindIndexProvider}. */
export interface LocalHmacBlindIndexProviderOptions {
  /** Stable, non-secret ID persisted with blind-index metadata. */
  providerId: string;
  /** Raw 32-byte HMAC secret, independent from MEK/TEK/EEK material. */
  secret: Uint8Array;
  /** Digest encoding; defaults to `base64url` (URL-safe, SQL parameter friendly). */
  encoding?: LocalBlindIndexEncoding;
}

function resolveEncoding(
  value: unknown,
  providerId: string,
): LocalBlindIndexEncoding {
  if (value === undefined) return 'base64url';
  if (value === 'base64url' || value === 'hex') return value;
  throw new YdbEncryptionProviderError(
    'CRYPTO_INVALID_KEY_REFERENCE',
    'blind-index encoding must be "base64url" or "hex"',
    { providerId },
  );
}

/**
 * Local blind-index provider: HMAC-SHA256 over a length-prefixed, versioned
 * domain (spec §6.4, contract A.7).
 *
 * The digest must stay stable across TEK/EEK rotation and must not depend on a
 * row primary key, so the preimage is
 * `domain || entityName || tableName || fieldName || plaintext` with
 * `u32be(length)` prefixes. Tenant domain separation is owned by the ORM.
 */
export class LocalHmacBlindIndexProvider implements YdbEnvelopeBlindIndexProvider {
  readonly providerId: string;
  readonly encoding: LocalBlindIndexEncoding;

  readonly #secret: Uint8Array;

  constructor(options: LocalHmacBlindIndexProviderOptions) {
    this.providerId = requireProviderId(options.providerId, 'providerId');
    this.encoding = resolveEncoding(options.encoding, this.providerId);
    this.#secret = copyBytes(
      requireRawKey(options.secret, 'blind-index secret'),
    );
  }

  hash(plaintext: string, context: YdbEncryptionContext): Promise<string> {
    return promiseOf(() => this.digest(plaintext, context));
  }

  private digest(plaintext: string, context: YdbEncryptionContext): string {
    if (typeof plaintext !== 'string') {
      throw new YdbEncryptionProviderError(
        'CRYPTO_INVALID_KEY_REFERENCE',
        'blind-index plaintext must be a string',
        { providerId: this.providerId },
      );
    }
    const domain = this.requireDomain(context);
    const digest = createHmac('sha256', this.#secret)
      .update(
        encodeComponents([
          LOCAL_BLIND_INDEX_DOMAIN,
          domain.entityName,
          domain.tableName,
          domain.fieldName,
          plaintext,
        ]),
      )
      .digest();
    return this.encoding === 'hex'
      ? digest.toString('hex')
      : digest.toString('base64url');
  }

  /**
   * Table/field separation comes from the ORM-supplied context. The primary
   * key is deliberately ignored: the same value must be searchable without
   * knowing a record's PK.
   */
  private requireDomain(context: YdbEncryptionContext | undefined): {
    entityName: string;
    tableName: string;
    fieldName: string;
  } {
    return {
      entityName: this.requireDomainPart(context?.entityName, 'entityName'),
      tableName: this.requireDomainPart(context?.tableName, 'tableName'),
      fieldName: this.requireDomainPart(context?.fieldName, 'fieldName'),
    };
  }

  private requireDomainPart(value: string | undefined, label: string): string {
    if (typeof value !== 'string' || value.length === 0) {
      throw new YdbEncryptionProviderError(
        'CRYPTO_INVALID_KEY_REFERENCE',
        `blind-index context must provide a non-empty ${label}`,
        { providerId: this.providerId },
      );
    }
    return value;
  }
}
