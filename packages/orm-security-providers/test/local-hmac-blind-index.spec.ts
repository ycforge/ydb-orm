import { describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type { YdbEncryptionContext } from '@ycforge/ydb-orm';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import { LocalHmacBlindIndexProvider } from '../src/index.js';

function secret(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function context(
  overrides: Partial<YdbEncryptionContext> = {},
): YdbEncryptionContext {
  return {
    entityName: 'Order',
    tableName: 'orders',
    fieldName: 'email',
    aadFields: {},
    ...overrides,
  };
}

describe('LocalHmacBlindIndexProvider', () => {
  it('is deterministic for the same value and context', async () => {
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: secret(),
    });

    const first = await provider.hash('user@example.com', context());
    const second = await provider.hash('user@example.com', context());

    expect(first).toBe(second);
    expect(provider.providerId).toBe('test.hmac:v1');
  });

  it('returns unpadded base64url by default and hex on request', async () => {
    const base = { providerId: 'test.hmac:v1', secret: secret() };
    const base64url = await new LocalHmacBlindIndexProvider(base).hash(
      'value',
      context(),
    );
    const hex = await new LocalHmacBlindIndexProvider({
      ...base,
      encoding: 'hex',
    }).hash('value', context());

    expect(base64url).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(base64url).toHaveLength(43);
    expect(base64url).not.toContain('=');
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
  });

  it('separates domains by entity, table and field', async () => {
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: secret(),
    });
    const value = 'user@example.com';

    const base = await provider.hash(value, context());
    const variants = [
      await provider.hash(value, context({ entityName: 'Customer' })),
      await provider.hash(value, context({ tableName: 'customers' })),
      await provider.hash(value, context({ fieldName: 'phone' })),
    ];

    for (const variant of variants) {
      expect(variant).not.toBe(base);
    }
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it('does not depend on the primary key or AAD fields', async () => {
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: secret(),
    });

    const withoutPk = await provider.hash('value', context());
    const withPk = await provider.hash(
      'value',
      context({
        primaryKeyValue:
          '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]',
      }),
    );
    const withAad = await provider.hash(
      'value',
      context({ aadFields: { tenant: 'org' } }),
    );

    expect(withPk).toBe(withoutPk);
    expect(withAad).toBe(withoutPk);
  });

  it('is stable across secrets of the same generation and differs across secrets', async () => {
    const first = secret();
    const second = secret();
    const a = await new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: first,
    }).hash('value', context());
    const b = await new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: Uint8Array.from(first),
    }).hash('value', context());
    const c = await new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: second,
    }).hash('value', context());

    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it('hashes unicode values deterministically and distinctly', async () => {
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: secret(),
    });

    const cyrillic = await provider.hash('секрет', context());
    const emoji = await provider.hash('🔐', context());
    expect(cyrillic).toBe(await provider.hash('секрет', context()));
    expect(cyrillic).not.toBe(emoji);
  });

  it('rejects malformed secrets and encodings', () => {
    for (const length of [0, 16, 31, 33, 64]) {
      expect(
        () =>
          new LocalHmacBlindIndexProvider({
            providerId: 'test.hmac:v1',
            secret: new Uint8Array(length),
          }),
      ).toThrow(YdbEncryptionProviderError);
    }

    expect(
      () =>
        new LocalHmacBlindIndexProvider({
          providerId: 'test.hmac:v1',
          secret: secret(),
          encoding: 'rot13' as never,
        }),
    ).toThrow(YdbEncryptionProviderError);
  });

  it('rejects incomplete domain context', async () => {
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: secret(),
    });

    for (const broken of [
      context({ entityName: '' }),
      context({ tableName: '' }),
      context({ fieldName: '' }),
      undefined as unknown as YdbEncryptionContext,
    ]) {
      await expect(provider.hash('value', broken)).rejects.toMatchObject({
        code: 'CRYPTO_INVALID_KEY_REFERENCE',
      });
    }
  });

  it('rejects ill-formed blind-index inputs instead of collapsing them', async () => {
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: secret(),
    });

    // Unpaired surrogates would otherwise encode to U+FFFD and collide.
    for (const value of ['\uD800', '\uDC00', 'a\uD800b']) {
      await expect(provider.hash(value, context())).rejects.toMatchObject({
        code: 'CRYPTO_INVALID_KEY_REFERENCE',
      });
    }
    await expect(
      provider.hash('value', context({ tableName: 'x\uD800' })),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
    await expect(
      provider.hash('value', context({ entityName: '\uDC00' })),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
    await expect(
      provider.hash('value', context({ fieldName: '\uD800' })),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });

    // Well-formed look-alikes stay distinct and usable.
    const replacement = await provider.hash('\uFFFD', context());
    const emoji = await provider.hash('\uD83D\uDD10', context());
    expect(replacement).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(emoji).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(emoji).not.toBe(replacement);
  });

  it('never leaks the secret or plaintext through errors', async () => {
    const hmacSecret = secret();
    const provider = new LocalHmacBlindIndexProvider({
      providerId: 'test.hmac:v1',
      secret: hmacSecret,
    });

    const error = (await provider
      .hash('user@example.com', context({ fieldName: '' }))
      .catch((caught: unknown) => caught)) as YdbEncryptionProviderError;

    expect(error).toBeInstanceOf(YdbEncryptionProviderError);
    const text = `${error.message}\n${JSON.stringify(error.context ?? {})}`;
    for (const encoded of [
      Buffer.from(hmacSecret).toString('hex'),
      Buffer.from(hmacSecret).toString('base64'),
      Buffer.from(hmacSecret).toString('latin1'),
    ]) {
      expect(text).not.toContain(encoded);
    }
    expect(text).not.toContain('user@example.com');
  });
});
