import { describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import type {
  YdbDataKeyRef,
  YdbEntityKeyReference,
  YdbTenantKeyReference,
} from '@ycforge/ydb-orm';
import { YdbEncryptionProviderError } from '@ycforge/ydb-orm';
import {
  DEFAULT_LOCAL_KEY_FORMAT_ID,
  LocalAesGcmDataCryptoProvider,
  type LocalAesGcmDataCryptoProviderOptions,
} from '../src/index.js';

const PROVIDER_ID = 'test.aes-gcm:v1';
const AAD = 'field-binding\u0000order.secret';

function key(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function createProvider(
  overrides: Partial<LocalAesGcmDataCryptoProviderOptions> = {},
): LocalAesGcmDataCryptoProvider {
  return new LocalAesGcmDataCryptoProvider({
    providerId: PROVIDER_ID,
    ...overrides,
  });
}

function tekReference(
  providerId = PROVIDER_ID,
  tekVersion = '1',
): YdbTenantKeyReference {
  return {
    providerId,
    tenantName: 'org',
    tenantPrimaryKeyValue:
      '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]',
    tekId: 'tek-org-1',
    tekVersion,
  };
}

function eekReference(): YdbEntityKeyReference {
  return {
    providerId: PROVIDER_ID,
    entityName: 'Order',
    tableName: 'orders',
    primaryKeyValue:
      '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]',
    eekId: 'eek-order-1',
    eekVersion: '1',
  };
}

function eekKeyRef(reference = eekReference()): YdbDataKeyRef {
  return { kind: 'eek', eek: reference };
}

function encryptRequest(
  plaintext: string,
  keyMaterial: Uint8Array,
  aad = AAD,
  ref = eekKeyRef(),
) {
  return {
    plaintext,
    keyMaterial,
    key: ref,
    aad,
    context: { entityName: 'Order', tableName: 'orders', fieldName: 'secret' },
  };
}

function wrapRequest(
  eekMaterial: Uint8Array,
  parentTekMaterial: Uint8Array,
  aad = 'eek-wrap-binding',
  keyFormatId: string = DEFAULT_LOCAL_KEY_FORMAT_ID,
) {
  return {
    keyMaterial: eekMaterial,
    purpose: 'eek' as const,
    eek: { eekId: 'eek-order-1', eekVersion: '1' },
    parentTek: tekReference(),
    parentTekMaterial,
    tenant: {
      name: 'org',
      primaryKeyValue:
        '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]',
    },
    entity: {
      entityName: 'Order',
      tableName: 'orders',
      primaryKeyValue:
        '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]',
    },
    keyFormatId,
    aad,
  };
}

function assertNoSecretLeak(
  text: string,
  ...secrets: (Uint8Array | string)[]
): void {
  for (const secret of secrets) {
    const buffer =
      typeof secret === 'string'
        ? Buffer.from(secret, 'utf8')
        : Buffer.from(secret);
    for (const encoded of [
      buffer.toString('hex'),
      buffer.toString('base64'),
      buffer.toString('base64url'),
      buffer.toString('latin1'),
    ]) {
      if (encoded.length < 8) continue;
      expect(text).not.toContain(encoded);
    }
  }
}

describe('LocalAesGcmDataCryptoProvider', () => {
  it('exposes a stable provider id and default key format', () => {
    const provider = createProvider();
    expect(provider.providerId).toBe(PROVIDER_ID);
    expect(provider.keyFormatId).toBe(DEFAULT_LOCAL_KEY_FORMAT_ID);
    expect(provider.keyFormatId).toBe('ycforge.raw-aes-256:v1');
    expect(
      createProvider({ keyFormatId: 'custom.format:v2' }).keyFormatId,
    ).toBe('custom.format:v2');
  });

  it('generates 32-byte keys for TEK and EEK purposes', async () => {
    const provider = createProvider();
    const tek = await provider.generateKey({ purpose: 'tek' });
    const eek = await provider.generateKey({ purpose: 'eek' });

    for (const generated of [tek, eek]) {
      expect(generated.keyMaterial).toBeInstanceOf(Uint8Array);
      expect(generated.keyMaterial.byteLength).toBe(32);
      expect(generated.keyFormatId).toBe(DEFAULT_LOCAL_KEY_FORMAT_ID);
    }
    expect(
      Buffer.from(tek.keyMaterial).equals(Buffer.from(eek.keyMaterial)),
    ).toBe(false);
  });

  it('rejects ill-formed plaintext and authenticated context strings', async () => {
    const provider = createProvider();
    const material = key();
    const context = {
      entityName: 'Order',
      tableName: 'orders',
      fieldName: 'secret',
    };

    // Unpaired surrogates would otherwise be replaced by U+FFFD: two distinct
    // plaintexts would produce identical ciphertext bytes.
    for (const plaintext of ['\uD800', '\uDC00', 'ok\uD800', '\uDC00ok']) {
      await expect(
        provider.encrypt(encryptRequest(plaintext, material)),
      ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
    }
    for (const aad of ['\uD800', 'aad\uDC00', '\uD800suffix']) {
      await expect(
        provider.encrypt(encryptRequest('value', material, aad)),
      ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
    }

    // Well-formed look-alikes are accepted, including a real surrogate pair.
    for (const plaintext of ['\uFFFD', '\uD83D\uDD10 pair']) {
      const encrypted = await provider.encrypt(
        encryptRequest(plaintext, material),
      );
      await expect(
        provider.decrypt({
          ciphertext: encrypted.ciphertext,
          keyMaterial: material,
          key: encrypted.key,
          aad: AAD,
          context,
        }),
      ).resolves.toBe(plaintext);
    }
  });

  it('accepts opaque key format ids and rejects empty, whitespace, control or null values', () => {
    // Key-format IDs are opaque operator metadata, not provider IDs: the
    // format only matters to the provider that owns the key bytes.
    for (const keyFormatId of [
      'acme/aes-256:v1',
      'with space inside:v1',
      'ycforge.raw-aes-256:v1',
    ]) {
      expect(
        new LocalAesGcmDataCryptoProvider({
          providerId: PROVIDER_ID,
          keyFormatId,
        }).keyFormatId,
      ).toBe(keyFormatId);
    }

    for (const keyFormatId of [
      '',
      '   ',
      '\t\n',
      'a\u0000b',
      'a\u001fb',
      'a\u007fb',
      'a\u009fb',
      'x'.repeat(129),
      42,
      null,
    ]) {
      expect(
        () =>
          new LocalAesGcmDataCryptoProvider({
            providerId: PROVIDER_ID,
            keyFormatId: keyFormatId as never,
          }),
      ).toThrow(YdbEncryptionProviderError);
    }

    // The default applies only when the option is omitted.
    expect(
      new LocalAesGcmDataCryptoProvider({ providerId: PROVIDER_ID })
        .keyFormatId,
    ).toBe(DEFAULT_LOCAL_KEY_FORMAT_ID);
    expect(
      new LocalAesGcmDataCryptoProvider({
        providerId: PROVIDER_ID,
        keyFormatId: undefined,
      }).keyFormatId,
    ).toBe(DEFAULT_LOCAL_KEY_FORMAT_ID);
  });

  it('rejects a missing parent TEK reference instead of throwing TypeError', async () => {
    const provider = createProvider();

    for (const parentTek of [undefined, null]) {
      const error = await provider
        .unwrapKey({
          wrappedKey: new Uint8Array(28),
          parentTek: parentTek as never,
          parentTekMaterial: key(),
          aad: AAD,
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(YdbEncryptionProviderError);
      expect((error as YdbEncryptionProviderError).code).toBe(
        'CRYPTO_INVALID_KEY_REFERENCE',
      );
    }
  });

  it('respects an aborted signal in generateKey and encrypt', async () => {
    const provider = createProvider();
    const controller = new AbortController();
    controller.abort();

    await expect(
      provider.generateKey({ purpose: 'tek', signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      provider.encrypt({
        ...encryptRequest('value', key()),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('round-trips field plaintext including unicode and empty strings', async () => {
    const provider = createProvider();
    const material = key();

    for (const plaintext of [
      '',
      'ascii-secret',
      'секрет с пробелами',
      'emoji 🔐 and \u0000 control',
      'x'.repeat(10_000),
    ]) {
      const encrypted = await provider.encrypt(
        encryptRequest(plaintext, material),
      );
      const decrypted = await provider.decrypt({
        ciphertext: encrypted.ciphertext,
        keyMaterial: material,
        key: encrypted.key,
        aad: AAD,
        context: {
          entityName: 'Order',
          tableName: 'orders',
          fieldName: 'secret',
        },
      });
      expect(decrypted).toBe(plaintext);
    }
  });

  it('echoes provider id and the exact key reference', async () => {
    const provider = createProvider();
    const keyRef = eekKeyRef();
    const encrypted = await provider.encrypt(
      encryptRequest('value', key(), AAD, keyRef),
    );

    expect(encrypted.providerId).toBe(PROVIDER_ID);
    expect(encrypted.key).toEqual(keyRef);
    expect(encrypted.key).toBe(keyRef);
    expect(encrypted.algorithmId).toBe('ycforge.aes-256-gcm:v1');
  });

  it('uses a fresh 96-bit IV and the documented iv||ct||tag layout', async () => {
    const provider = createProvider();
    const material = key();
    const request = encryptRequest('same plaintext', material);

    const first = await provider.encrypt(request);
    const second = await provider.encrypt(request);

    expect(
      Buffer.from(first.ciphertext).equals(Buffer.from(second.ciphertext)),
    ).toBe(false);
    expect(first.ciphertext.byteLength).toBe(
      12 + Buffer.byteLength('same plaintext') + 16,
    );
    expect(first.ciphertext.subarray(0, 12)).not.toEqual(
      second.ciphertext.subarray(0, 12),
    );
  });

  it('fails closed on AAD mismatch, tamper and wrong key', async () => {
    const provider = createProvider();
    const material = key();
    const encrypted = await provider.encrypt(
      encryptRequest('secret', material),
    );

    const decryptWith = (overrides: {
      ciphertext?: Uint8Array;
      keyMaterial?: Uint8Array;
      aad?: string;
    }) =>
      provider.decrypt({
        ciphertext: overrides.ciphertext ?? encrypted.ciphertext,
        keyMaterial: overrides.keyMaterial ?? material,
        key: encrypted.key,
        aad: overrides.aad ?? AAD,
        context: {
          entityName: 'Order',
          tableName: 'orders',
          fieldName: 'secret',
        },
      });

    await expect(decryptWith({ aad: `${AAD} ` })).rejects.toMatchObject({
      code: 'CRYPTO_AUTHENTICATION_FAILED',
    });
    await expect(decryptWith({ keyMaterial: key() })).rejects.toMatchObject({
      code: 'CRYPTO_AUTHENTICATION_FAILED',
    });

    for (const index of [0, 12, encrypted.ciphertext.byteLength - 1]) {
      const tampered = Uint8Array.from(encrypted.ciphertext);
      tampered[index] ^= 0x01;
      await expect(decryptWith({ ciphertext: tampered })).rejects.toMatchObject(
        {
          code: 'CRYPTO_AUTHENTICATION_FAILED',
        },
      );
    }

    await expect(
      decryptWith({ ciphertext: encrypted.ciphertext.subarray(0, 20) }),
    ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });
  });

  it('rejects key material that does not match the key format', async () => {
    const provider = createProvider();
    const encrypted = await provider.encrypt(encryptRequest('secret', key()));

    await expect(
      provider.decrypt({
        ciphertext: encrypted.ciphertext,
        keyMaterial: new Uint8Array(16),
        key: encrypted.key,
        aad: AAD,
        context: {
          entityName: 'Order',
          tableName: 'orders',
          fieldName: 'secret',
        },
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });

    await expect(
      provider.encrypt(encryptRequest('secret', new Uint8Array(31))),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
  });

  it('wraps and unwraps an EEK under its exact parent TEK', async () => {
    const provider = createProvider();
    const eekMaterial = key();
    const tekMaterial = key();

    const wrapped = await provider.wrapKey(
      wrapRequest(eekMaterial, tekMaterial),
    );
    expect(wrapped.parentTek).toEqual(tekReference());
    expect(wrapped.parentTek).not.toBe(tekReference());
    expect(wrapped.algorithmId).toBe('ycforge.aes-256-gcm:v1');

    const unwrapped = await provider.unwrapKey({
      wrappedKey: wrapped.wrappedKey,
      parentTek: wrapped.parentTek,
      parentTekMaterial: tekMaterial,
      aad: 'eek-wrap-binding',
    });
    expect(Buffer.from(unwrapped).equals(Buffer.from(eekMaterial))).toBe(true);
  });

  it('rejects a mismatched key format and malformed parent references', async () => {
    const provider = createProvider();
    const eekMaterial = key();
    const tekMaterial = key();

    await expect(
      provider.wrapKey(
        wrapRequest(eekMaterial, tekMaterial, 'eek-wrap-binding', 'other:v9'),
      ),
    ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });

    const wrapped = await provider.wrapKey(
      wrapRequest(eekMaterial, tekMaterial),
    );

    // A well-formed foreign owner id is legal: the key format decides, not the
    // provider id (provider migration keeps the format, not the instance).
    const foreignParent = tekReference('foreign.data:v1');
    const foreignAad = 'eek-wrap-binding';
    expect(
      Buffer.from(
        await provider.unwrapKey({
          wrappedKey: wrapped.wrappedKey,
          parentTek: foreignParent,
          parentTekMaterial: tekMaterial,
          aad: foreignAad,
        }),
      ).equals(Buffer.from(eekMaterial)),
    ).toBe(true);

    for (const broken of [
      { ...tekReference(), tekId: '' },
      { ...tekReference(), providerId: '' },
      { ...tekReference(), tekVersion: '0' },
      { ...tekReference(), tekVersion: 'v1' },
    ]) {
      await expect(
        provider.unwrapKey({
          wrappedKey: wrapped.wrappedKey,
          parentTek: broken,
          parentTekMaterial: tekMaterial,
          aad: foreignAad,
        }),
      ).rejects.toMatchObject({ code: 'CRYPTO_INVALID_KEY_REFERENCE' });
    }

    await expect(
      provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        parentTek: tekReference(PROVIDER_ID, '2'),
        parentTekMaterial: key(),
        aad: 'eek-wrap-binding',
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });
  });

  it('rejects tampered wrapped EEK bytes and a different wrap AAD', async () => {
    const provider = createProvider();
    const tekMaterial = key();
    const wrapped = await provider.wrapKey(wrapRequest(key(), tekMaterial));
    const tampered = Uint8Array.from(wrapped.wrappedKey);
    tampered[tampered.byteLength - 1] ^= 0xff;

    await expect(
      provider.unwrapKey({
        wrappedKey: tampered,
        parentTek: wrapped.parentTek,
        parentTekMaterial: tekMaterial,
        aad: 'eek-wrap-binding',
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });

    await expect(
      provider.unwrapKey({
        wrappedKey: wrapped.wrappedKey,
        parentTek: wrapped.parentTek,
        parentTekMaterial: tekMaterial,
        aad: 'eek-wrap-binding\u0000other',
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });
  });

  it('classifies malformed AAD as an invalid reference on decrypt', async () => {
    const provider = createProvider();
    const material = key();
    const encrypted = await provider.encrypt(encryptRequest('value', material));

    const error = await provider
      .decrypt({
        ciphertext: encrypted.ciphertext,
        keyMaterial: material,
        key: encrypted.key,
        aad: '\uD800',
        context: {
          entityName: 'Order',
          tableName: 'orders',
          fieldName: 'secret',
        },
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(YdbEncryptionProviderError);
    // Malformed input must not trigger the ORM's authentication-only AAD
    // fallback; it is a broken reference, not a failed authentication.
    expect((error as YdbEncryptionProviderError).code).toBe(
      'CRYPTO_INVALID_KEY_REFERENCE',
    );
  });

  it('never leaks plaintext, key material or ciphertext through errors', async () => {
    const provider = createProvider();
    const eekMaterial = key();
    const tekMaterial = key();
    const plaintext = 'super-secret-value';
    const encrypted = await provider.encrypt(
      encryptRequest(plaintext, eekMaterial),
    );

    const failures: unknown[] = [];
    for (const attempt of [
      provider.decrypt({
        ciphertext: Uint8Array.from(encrypted.ciphertext).fill(0xff),
        keyMaterial: eekMaterial,
        key: encrypted.key,
        aad: AAD,
        context: {
          entityName: 'Order',
          tableName: 'orders',
          fieldName: 'secret',
        },
      }),
      provider.wrapKey(wrapRequest(eekMaterial, tekMaterial, 'a', 'bad:v1')),
      provider.unwrapKey({
        wrappedKey: new Uint8Array(40),
        parentTek: tekReference(),
        parentTekMaterial: tekMaterial,
        aad: 'b',
      }),
    ]) {
      failures.push(await attempt.catch((caught: unknown) => caught));
    }

    for (const failure of failures) {
      const error = failure as YdbEncryptionProviderError;
      expect(error).toBeInstanceOf(YdbEncryptionProviderError);
      assertNoSecretLeak(
        `${error.message}\n${JSON.stringify(error.context ?? {})}`,
        eekMaterial,
        tekMaterial,
      );
      expect(error.message).not.toContain(plaintext);
      expect(error.message).not.toContain(
        Buffer.from(encrypted.ciphertext).toString('base64'),
      );
    }
  });
});
