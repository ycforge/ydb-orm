import { describe, expect, it, jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import {
  LocalRawMasterKeyProvider,
  type LocalRawMasterKeyProviderOptions,
} from '../src/index.js';

const AAD = 'ydb-orm:enc:v1\u0000tek-wrap-binding';

function key(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function createProvider(
  overrides: Partial<LocalRawMasterKeyProviderOptions> = {},
): { provider: LocalRawMasterKeyProvider; warnings: string[] } {
  const warnings: string[] = [];
  const provider = new LocalRawMasterKeyProvider({
    providerId: 'test.raw-master:v1',
    mekId: 'mek-test',
    key: key(),
    onWarning: (message) => warnings.push(message),
    ...overrides,
  });
  return { provider, warnings };
}

function wrapRequest(keyMaterial: Uint8Array, aad = AAD) {
  return {
    keyMaterial,
    purpose: 'tek' as const,
    child: { purpose: 'tek' as const, tekId: 'tek-1', tekVersion: '1' },
    dataProviderId: 'test.data:v1',
    keyFormatId: 'test.raw-256:v1',
    aad,
  };
}

function expectProviderError(
  error: unknown,
  code: string,
): YdbEncryptionProviderError {
  expect(error).toBeInstanceOf(YdbEncryptionProviderError);
  const providerError = error as YdbEncryptionProviderError;
  expect(providerError.code).toBe(code);
  return providerError;
}

function assertNoSecretLeak(text: string, ...secrets: Uint8Array[]): void {
  for (const secret of secrets) {
    const buffer = Buffer.from(secret);
    for (const encoded of [
      buffer.toString('hex'),
      buffer.toString('base64'),
      buffer.toString('base64url'),
      buffer.toString('latin1'),
    ]) {
      expect(text).not.toContain(encoded);
    }
  }
}

describe('LocalRawMasterKeyProvider', () => {
  it('wraps and unwraps the exact child key material', async () => {
    const { provider } = createProvider();
    const child = key();

    const wrapped = await provider.wrapKey(wrapRequest(child));
    const unwrapped = await provider.unwrapKey({
      wrappedKey: wrapped.wrappedKey,
      mek: wrapped.mek,
      aad: AAD,
    });

    expect(Buffer.from(unwrapped).equals(Buffer.from(child))).toBe(true);
    expect(unwrapped).not.toBe(child);
  });

  it('returns the exact MEK reference including the configured version', async () => {
    const { provider } = createProvider({ mekVersion: '7' });
    const wrapped = await provider.wrapKey(wrapRequest(key()));

    expect(wrapped.mek).toEqual({
      providerId: 'test.raw-master:v1',
      mekId: 'mek-test',
      mekVersion: '7',
    });
    expect(wrapped.algorithmId).toBe('ycforge.local-raw-mek.aes-256-gcm:v1');
    expect(provider.reference()).toEqual(wrapped.mek);
  });

  it('binds the wrap to the authenticated context', async () => {
    const { provider } = createProvider();
    const wrapped = await provider.wrapKey(wrapRequest(key(), 'context-one'));

    for (const aad of ['context-two', '', 'context-one ']) {
      const error = await provider
        .unwrapKey({ wrappedKey: wrapped.wrappedKey, mek: wrapped.mek, aad })
        .catch((caught: unknown) => caught);
      expectProviderError(error, 'CRYPTO_AUTHENTICATION_FAILED');
    }
  });

  it('rejects tampered wrapped bytes and never returns partial plaintext', async () => {
    const { provider } = createProvider();
    const child = key();
    const wrapped = await provider.wrapKey(wrapRequest(child));
    const tampered = Uint8Array.from(wrapped.wrappedKey);

    for (const index of [0, tampered.byteLength - 1, 20]) {
      const copy = Uint8Array.from(tampered);
      copy[index] = copy[index] ^ 0xff;
      await expect(
        provider.unwrapKey({ wrappedKey: copy, mek: wrapped.mek, aad: AAD }),
      ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });
    }

    await expect(
      provider.unwrapKey({
        wrappedKey: tampered.subarray(0, 20),
        mek: wrapped.mek,
        aad: AAD,
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });
  });

  it('fails closed on a foreign or unknown MEK reference', async () => {
    const { provider } = createProvider();
    const wrapped = await provider.wrapKey(wrapRequest(key()));

    await expect(
      provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        mek: { ...wrapped.mek, providerId: 'other.master:v1' },
        aad: AAD,
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });

    await expect(
      provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        mek: { ...wrapped.mek, mekId: 'other-mek' },
        aad: AAD,
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_KEY_NOT_FOUND' });

    await expect(
      provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        mek: { ...wrapped.mek, mekVersion: '2' },
        aad: AAD,
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_KEY_NOT_FOUND' });
  });

  it('rejects malformed key lengths at construction and wrap time', async () => {
    for (const length of [0, 16, 31, 33, 64]) {
      expect(
        () =>
          new LocalRawMasterKeyProvider({
            providerId: 'test.raw-master:v1',
            mekId: 'mek-test',
            key: new Uint8Array(length),
            onWarning: () => {},
          }),
      ).toThrow(YdbEncryptionProviderError);
    }

    const { provider } = createProvider();
    await expect(
      provider.wrapKey(wrapRequest(new Uint8Array(16))),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
  });

  it('emits the non-production warning exactly once', async () => {
    const { provider, warnings } = createProvider();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('NOT A KMS');
    expect(warnings[0]).toContain('test.raw-master:v1');

    await provider.wrapKey(wrapRequest(key()));
    await provider.unwrapKey({
      wrappedKey: (await provider.wrapKey(wrapRequest(key()))).wrappedKey,
      mek: provider.reference(),
      aad: AAD,
    });
    expect(warnings).toHaveLength(1);
  });

  it('warns through console.warn by default', () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      new LocalRawMasterKeyProvider({
        providerId: 'test.console-warning:v1',
        mekId: 'mek-test',
        key: key(),
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('never leaks key material through errors', async () => {
    const masterKey = key();
    const child = key();
    const { provider } = createProvider({ key: masterKey });
    const wrapped = await provider.wrapKey(wrapRequest(child));
    const tampered = Uint8Array.from(wrapped.wrappedKey);
    tampered[12] ^= 0xff;

    const failures: unknown[] = [];
    for (const attempt of [
      provider.unwrapKey({
        wrappedKey: tampered,
        mek: wrapped.mek,
        aad: AAD,
      }),
      provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        mek: { ...wrapped.mek, mekVersion: '9' },
        aad: AAD,
      }),
      provider.wrapKey(wrapRequest(new Uint8Array(16))),
    ]) {
      failures.push(await attempt.catch((caught: unknown) => caught));
    }

    for (const failure of failures) {
      const error = failure as YdbEncryptionProviderError;
      assertNoSecretLeak(String(error.message), masterKey, child);
      assertNoSecretLeak(JSON.stringify(error.context ?? {}), masterKey, child);
      assertNoSecretLeak(
        JSON.stringify(Buffer.from(wrapped.wrappedKey)),
        masterKey,
        child,
      );
    }
  });

  it('rejects ill-formed authenticated context strings before UTF-8 encoding', async () => {
    const { provider } = createProvider();

    // Unpaired surrogates would otherwise be replaced by U+FFFD and collapse
    // distinct bindings onto the same AAD bytes.
    for (const aad of ['\uD800', '\uDC00', 'prefix\uD800', '\uD800suffix']) {
      await expect(
        provider.wrapKey(wrapRequest(key(), aad)),
      ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
    }

    // Well-formed strings that look similar are accepted and round-trip.
    for (const aad of ['\uFFFD', '\uD83D\uDD10']) {
      const wrapped = await provider.wrapKey(wrapRequest(key(), aad));
      const unwrapped = await provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        mek: wrapped.mek,
        aad,
      });
      expect(unwrapped.byteLength).toBe(32);
    }
  });

  it('rejects a missing or malformed MEK reference instead of throwing TypeError', async () => {
    const { provider } = createProvider();
    const wrapped = await provider.wrapKey(wrapRequest(key()));

    const brokenReferences = [
      undefined,
      null,
      {},
      { providerId: '', mekId: 'mek-test', mekVersion: '1' },
      { providerId: 'test.raw-master:v1', mekId: '', mekVersion: '1' },
      { providerId: 'test.raw-master:v1', mekId: 'mek-test', mekVersion: '' },
      { providerId: 42, mekId: 'mek-test', mekVersion: '1' },
    ];

    for (const mek of brokenReferences) {
      const error = await provider
        .unwrapKey({
          wrappedKey: wrapped.wrappedKey,
          mek: mek as never,
          aad: AAD,
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(YdbEncryptionProviderError);
      expect((error as YdbEncryptionProviderError).code).toBe(
        'CRYPTO_INVALID_KEY_REFERENCE',
      );
    }
  });

  it('respects an aborted signal', async () => {
    const { provider } = createProvider();
    const controller = new AbortController();
    controller.abort();

    await expect(
      provider.wrapKey({ ...wrapRequest(key()), signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('copies the master key so caller buffers stay independent', async () => {
    const masterKey = key();
    const { provider } = createProvider({ key: masterKey });
    const wrapped = await provider.wrapKey(wrapRequest(key()));

    masterKey.fill(0);

    const unwrapped = await provider.unwrapKey({
      wrappedKey: wrapped.wrappedKey,
      mek: wrapped.mek,
      aad: AAD,
    });
    expect(unwrapped.byteLength).toBe(32);
  });
});
