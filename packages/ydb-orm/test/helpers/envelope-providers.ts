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
import { YdbEncryptionProviderError } from '../../src/encryption/providers/provider-errors.js';
import { createHash } from 'node:crypto';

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

function digest(aad: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(aad, 'utf8').digest());
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function authenticated(what: string, _aad: string): never {
  throw new YdbEncryptionProviderError(
    'CRYPTO_AUTHENTICATION_FAILED',
    `stub ${what} failed authenticated binding`,
  );
}

/**
 * Data provider double that authenticates the supplied binding AAD. Unlike
 * `StubDataCryptoProvider` it fails closed on AAD/ciphertext tamper, which is
 * required by spec §6.3 and used by scripted CRUD tests.
 */
export class AuthenticatedStubDataCryptoProvider extends StubDataCryptoProvider {
  private counter = 0;

  override generateKey(request: {
    purpose: 'tek' | 'eek';
    signal?: AbortSignal;
  }): Promise<{ keyMaterial: Uint8Array; keyFormatId: string }> {
    const seed = `${this.providerId}:${request.purpose}:${this.counter++}`;
    const material = new Uint8Array(32);
    for (let i = 0; i < material.length; i += 1) {
      material[i] = seed.charCodeAt(i % seed.length) & 0xff;
    }
    return Promise.resolve({
      keyMaterial: material,
      keyFormatId: this.keyFormatId,
    });
  }

  override wrapKey(
    request: YdbDataWrapKeyRequest,
  ): Promise<YdbDataWrapKeyResult> {
    return Promise.resolve({
      wrappedKey: tagged(
        `adatawrap:${this.providerId}`,
        concatBytes(digest(request.aad), request.keyMaterial),
      ),
      parentTek: request.parentTek,
      algorithmId: 'stub.data',
    });
  }

  override unwrapKey(request: YdbDataUnwrapKeyRequest): Promise<Uint8Array> {
    const bytes = untag(`adatawrap:${this.providerId}`, request.wrappedKey);
    if (bytes.length < 32) return authenticated('EEK unwrap', request.aad);
    const stored = bytes.slice(0, 32);
    if (!equalBytes(stored, digest(request.aad))) {
      return authenticated('EEK unwrap', request.aad);
    }
    return Promise.resolve(bytes.slice(32));
  }

  override encrypt(
    request: YdbDataEncryptRequest,
  ): Promise<YdbDataEncryptResult> {
    return Promise.resolve({
      ciphertext: tagged(
        `afield:${this.providerId}`,
        concatBytes(digest(request.aad), encoder.encode(request.plaintext)),
      ),
      providerId: this.providerId,
      key: request.key,
      algorithmId: 'stub.field',
    });
  }

  override decrypt(request: YdbDataDecryptRequest): Promise<string> {
    const bytes = untag(`afield:${this.providerId}`, request.ciphertext);
    if (bytes.length < 32) return authenticated('field decrypt', request.aad);
    const stored = bytes.slice(0, 32);
    if (!equalBytes(stored, digest(request.aad))) {
      return authenticated('field decrypt', request.aad);
    }
    return Promise.resolve(decoder.decode(bytes.slice(32)));
  }
}

/** Master provider double that authenticates the wrap binding AAD. */
export class AuthenticatedStubMasterKeyProvider extends StubMasterKeyProvider {
  override wrapKey(
    request: YdbMasterWrapKeyRequest,
  ): Promise<YdbMasterWrapKeyResult> {
    return Promise.resolve({
      wrappedKey: tagged(
        `amaster:${this.providerId}`,
        concatBytes(digest(request.aad), request.keyMaterial),
      ),
      mek: {
        providerId: this.providerId,
        mekId: this.mekId,
        mekVersion: this.mekVersion,
      },
      algorithmId: 'stub.master',
    });
  }

  override unwrapKey(request: YdbMasterUnwrapKeyRequest): Promise<Uint8Array> {
    if (request.mek.providerId !== this.providerId) {
      throw new Error(
        `stub master: reference provider "${request.mek.providerId}" does not match "${this.providerId}"`,
      );
    }
    const bytes = untag(`amaster:${this.providerId}`, request.wrappedKey);
    if (bytes.length < 32) return authenticated('MEK unwrap', request.aad);
    const stored = bytes.slice(0, 32);
    if (!equalBytes(stored, digest(request.aad))) {
      return authenticated('MEK unwrap', request.aad);
    }
    return Promise.resolve(bytes.slice(32));
  }
}

/** Authenticated deterministic stack for scripted CRUD tests. */
export function authenticatedStubEncryptionStack(prefix = 'auth'): {
  master: AuthenticatedStubMasterKeyProvider;
  data: AuthenticatedStubDataCryptoProvider;
  blindIndex: StubBlindIndexProvider;
} {
  return {
    master: new AuthenticatedStubMasterKeyProvider(`acme.mek-${prefix}:v1`),
    data: new AuthenticatedStubDataCryptoProvider(`acme.data-${prefix}:v1`),
    blindIndex: new StubBlindIndexProvider(`acme.bi-${prefix}:v1`),
  };
}
