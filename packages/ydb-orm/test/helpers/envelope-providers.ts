import type {
  YdbDataCryptoProvider,
  YdbDataDecryptRequest,
  YdbDataEncryptRequest,
  YdbDataEncryptResult,
  YdbDataUnwrapKeyRequest,
  YdbDataWrapKeyRequest,
  YdbDataWrapKeyResult,
} from '../../src/encryption/providers/data-crypto-provider.interface.js';
import type {
  YdbMasterKeyProvider,
  YdbMasterUnwrapKeyRequest,
  YdbMasterWrapKeyRequest,
  YdbMasterWrapKeyResult,
} from '../../src/encryption/providers/master-key-provider.interface.js';
import type { YdbEnvelopeBlindIndexProvider } from '../../src/encryption/providers/blind-index-provider.interface.js';
import type { YdbEncryptionContext } from '../../src/encryption/ydb-encryption-provider.interface.js';

/**
 * Deterministic, dependency-free provider doubles for metadata/config tests.
 * They perform NO cryptography: bytes are prefix-tagged so round trips and
 * argument passing are observable. Production providers live in
 * @ycforge/orm-security-providers.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function tagged(tag: string, bytes: Uint8Array): Uint8Array {
  const prefix = encoder.encode(`stub:${tag}:`);
  const out = new Uint8Array(prefix.length + bytes.length);
  out.set(prefix, 0);
  out.set(bytes, prefix.length);
  return out;
}

function untag(tag: string, bytes: Uint8Array): Uint8Array {
  const prefix = `stub:${tag}:`;
  const text = decoder.decode(bytes);
  if (!text.startsWith(prefix)) {
    throw new Error(`stub provider: expected tag "${tag}"`);
  }
  return bytes.slice(prefix.length);
}

export class StubMasterKeyProvider implements YdbMasterKeyProvider {
  readonly providerId: string;
  readonly mekId: string;
  readonly mekVersion: string;

  constructor(
    providerId: string,
    mekId = `mek:${providerId}`,
    mekVersion = '1',
  ) {
    this.providerId = providerId;
    this.mekId = mekId;
    this.mekVersion = mekVersion;
  }

  wrapKey(request: YdbMasterWrapKeyRequest): Promise<YdbMasterWrapKeyResult> {
    return Promise.resolve({
      wrappedKey: tagged(`master:${this.providerId}`, request.keyMaterial),
      mek: {
        providerId: this.providerId,
        mekId: this.mekId,
        mekVersion: this.mekVersion,
      },
      algorithmId: 'stub.master',
    });
  }

  unwrapKey(request: YdbMasterUnwrapKeyRequest): Promise<Uint8Array> {
    if (request.mek.providerId !== this.providerId) {
      throw new Error(
        `stub master: reference provider "${request.mek.providerId}" does not match "${this.providerId}"`,
      );
    }
    return Promise.resolve(
      untag(`master:${this.providerId}`, request.wrappedKey),
    );
  }
}

export class StubDataCryptoProvider implements YdbDataCryptoProvider {
  readonly providerId: string;
  readonly keyFormatId: string;

  constructor(providerId: string, keyFormatId = 'ycforge.stub-raw-256:v1') {
    this.providerId = providerId;
    this.keyFormatId = keyFormatId;
  }

  generateKey(request: {
    purpose: 'tek' | 'eek';
    signal?: AbortSignal;
  }): Promise<{ keyMaterial: Uint8Array; keyFormatId: string }> {
    const seed = `${this.providerId}:${request.purpose}`;
    const material = new Uint8Array(32);
    for (let i = 0; i < material.length; i += 1) {
      material[i] = seed.charCodeAt(i % seed.length) & 0xff;
    }
    return Promise.resolve({
      keyMaterial: material,
      keyFormatId: this.keyFormatId,
    });
  }

  wrapKey(request: YdbDataWrapKeyRequest): Promise<YdbDataWrapKeyResult> {
    return Promise.resolve({
      wrappedKey: tagged(`data:${this.providerId}`, request.keyMaterial),
      parentTek: request.parentTek,
      algorithmId: 'stub.data',
    });
  }

  unwrapKey(request: YdbDataUnwrapKeyRequest): Promise<Uint8Array> {
    return Promise.resolve(
      untag(`data:${this.providerId}`, request.wrappedKey),
    );
  }

  encrypt(request: YdbDataEncryptRequest): Promise<YdbDataEncryptResult> {
    return Promise.resolve({
      ciphertext: tagged(
        `field:${this.providerId}`,
        encoder.encode(request.plaintext),
      ),
      providerId: this.providerId,
      key: request.key,
      algorithmId: 'stub.field',
    });
  }

  decrypt(request: YdbDataDecryptRequest): Promise<string> {
    return Promise.resolve(
      decoder.decode(untag(`field:${this.providerId}`, request.ciphertext)),
    );
  }
}

export class StubBlindIndexProvider implements YdbEnvelopeBlindIndexProvider {
  readonly providerId: string;

  constructor(providerId: string) {
    this.providerId = providerId;
  }

  hash(plaintext: string, context: YdbEncryptionContext): Promise<string> {
    return Promise.resolve(
      `${this.providerId}|${context.tableName}|${context.fieldName}|${plaintext.length}|${plaintext}`,
    );
  }
}

/** One deterministic provider set, usable as a connection configuration. */
export function stubEncryptionStack(prefix = 'stub'): {
  master: StubMasterKeyProvider;
  data: StubDataCryptoProvider;
  blindIndex: StubBlindIndexProvider;
} {
  return {
    master: new StubMasterKeyProvider(`acme.mek-${prefix}:v1`),
    data: new StubDataCryptoProvider(`acme.data-${prefix}:v1`),
    blindIndex: new StubBlindIndexProvider(`acme.bi-${prefix}:v1`),
  };
}
