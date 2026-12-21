import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  ENCRYPTION_ERROR_CODES,
  buildEncryptionProviderRegistry,
  YdbEncryptionProviderError,
  YdbEncryptionError,
} from '../src/index.js';
import type {
  YdbDataCryptoProvider,
  YdbEncryptionOptions,
  YdbMasterKeyProvider,
} from '../src/index.js';
import {
  StubBlindIndexProvider,
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';

function connection(
  overrides: Partial<YdbEncryptionOptions> = {},
): YdbEncryptionOptions {
  const master = new StubMasterKeyProvider('acme.mek:v1');
  const data = new StubDataCryptoProvider('acme.data:v1');
  return {
    mode: 'full',
    master: { readProviders: [master], writeProvider: master },
    data: { readProviders: [data], writeProvider: data },
    ...overrides,
  };
}

describe('buildEncryptionProviderRegistry', () => {
  it('auto-adds the write provider to its read map', () => {
    const readMaster = new StubMasterKeyProvider('acme.mek:old');
    const writeMaster = new StubMasterKeyProvider('acme.mek:new');
    const readData = new StubDataCryptoProvider('acme.data:v1');
    const writeData = new StubDataCryptoProvider('acme.data:v2');
    const registry = buildEncryptionProviderRegistry({
      mode: 'full',
      master: { readProviders: [readMaster], writeProvider: writeMaster },
      data: { readProviders: [readData], writeProvider: writeData },
    });

    expect([...registry.master.keys()]).toEqual([
      'acme.mek:old',
      'acme.mek:new',
    ]);
    expect([...registry.data.keys()]).toEqual(['acme.data:v1', 'acme.data:v2']);
    expect(registry.masterWriteId).toBe('acme.mek:new');
    expect(registry.dataWriteId).toBe('acme.data:v2');
    expect(registry.blindIndexWriteId).toBeUndefined();
    expect(registry.master.get('acme.mek:new')).toBe(writeMaster);
  });

  it('deduplicates the same instance listed twice', () => {
    const master = new StubMasterKeyProvider('acme.mek:v1');
    const registry = buildEncryptionProviderRegistry(
      connection({
        master: { readProviders: [master, master], writeProvider: master },
      }),
    );
    expect([...registry.master.keys()]).toEqual(['acme.mek:v1']);
  });

  it('rejects one ID with two different instances (per role)', () => {
    const first = new StubMasterKeyProvider('acme.mek:v1');
    const second = new StubMasterKeyProvider('acme.mek:v1');
    expect(() =>
      buildEncryptionProviderRegistry(
        connection({
          master: {
            readProviders: [first, second],
            writeProvider: first,
          },
        }),
      ),
    ).toThrow(/ENCRYPTION_PROVIDER_ID_DUPLICATE/);

    const dataFirst = new StubDataCryptoProvider('acme.data:v1');
    const dataSecond = new StubDataCryptoProvider('acme.data:v1');
    expect(() =>
      buildEncryptionProviderRegistry(
        connection({
          data: {
            readProviders: [dataFirst],
            writeProvider: dataSecond,
          },
        }),
      ),
    ).toThrow(/ENCRYPTION_PROVIDER_ID_DUPLICATE/);

    const blindFirst = new StubBlindIndexProvider('acme.bi:v1');
    const blindSecond = new StubBlindIndexProvider('acme.bi:v1');
    expect(() =>
      buildEncryptionProviderRegistry(
        connection({
          blindIndex: {
            readProviders: [blindFirst, blindSecond],
            writeProvider: blindFirst,
          },
        }),
      ),
    ).toThrow(/ENCRYPTION_PROVIDER_ID_DUPLICATE/);
  });

  it('rejects an empty or malformed provider ID', () => {
    const empty = { providerId: '' } as YdbMasterKeyProvider;
    expect(() =>
      buildEncryptionProviderRegistry(
        connection({
          master: { readProviders: [empty], writeProvider: empty },
        }),
      ),
    ).toThrow(/ENCRYPTION_PROVIDER_ID_DUPLICATE/);

    const symbolId = {
      providerId: Symbol('id'),
    } as unknown as YdbDataCryptoProvider;
    expect(() =>
      buildEncryptionProviderRegistry(
        connection({
          data: { readProviders: [symbolId], writeProvider: symbolId },
        }),
      ),
    ).toThrow(/ENCRYPTION_PROVIDER_ID_DUPLICATE/);
  });

  it('rejects a data provider without keyFormatId', () => {
    const broken = {
      providerId: 'acme.data:broken',
    } as unknown as YdbDataCryptoProvider;
    expect(() =>
      buildEncryptionProviderRegistry(
        connection({
          data: { readProviders: [broken], writeProvider: broken },
        }),
      ),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*keyFormatId/);
  });

  it('requires master and data providers for every envelope mode', () => {
    const data = new StubDataCryptoProvider('acme.data:v1');
    expect(() =>
      buildEncryptionProviderRegistry({
        mode: 'per-entity',
        master: { readProviders: [], writeProvider: undefined as never },
        data: { readProviders: [data], writeProvider: data },
      }),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*master provider/);

    const master = new StubMasterKeyProvider('acme.mek:v1');
    expect(() =>
      buildEncryptionProviderRegistry({
        mode: 'per-tenant',
        master: { readProviders: [master], writeProvider: master },
        data: { readProviders: [], writeProvider: undefined as never },
      }),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*data provider/);
  });

  it('allows a legacy configuration without any new providers', () => {
    const registry = buildEncryptionProviderRegistry({
      mode: 'legacy',
    } as YdbEncryptionOptions);
    expect(registry.master.size).toBe(0);
    expect(registry.data.size).toBe(0);
    expect(registry.masterWriteId).toBe('');
    expect(registry.dataWriteId).toBe('');
  });

  it('freezes the provider maps after build', () => {
    const registry = buildEncryptionProviderRegistry(connection());
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(registry.master)).toBe(true);
    expect(Object.isFrozen(registry.data)).toBe(true);
    expect(Object.isFrozen(registry.blindIndex)).toBe(true);
  });

  it('registers data providers with different key formats (migration)', () => {
    const oldProvider = new StubDataCryptoProvider('acme.data:v1', 'fmt:a');
    const newProvider = new StubDataCryptoProvider('acme.data:v2', 'fmt:b');
    const registry = buildEncryptionProviderRegistry(
      connection({
        data: {
          readProviders: [newProvider, oldProvider],
          writeProvider: newProvider,
        },
      }),
    );
    expect(registry.data.get('acme.data:v1')?.keyFormatId).toBe('fmt:a');
    expect(registry.data.get('acme.data:v2')?.keyFormatId).toBe('fmt:b');
  });
});

describe('encryption error taxonomy', () => {
  it('formats encrypted errors as "<code>: <detail>" with public context', () => {
    const error = new YdbEncryptionError(
      'ENCRYPTION_TENANT_REQUIRED',
      'missing',
      {
        entity: 'Order',
      },
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('ENCRYPTION_TENANT_REQUIRED: missing');
    expect(error.code).toBe('ENCRYPTION_TENANT_REQUIRED');
    expect(error.context).toEqual({ entity: 'Order' });
  });

  it('carries the WS0 cache code plus the documented extensions', () => {
    expect(ENCRYPTION_ERROR_CODES).toContain('ENCRYPTION_CACHE_INVALID');
    expect(ENCRYPTION_ERROR_CODES).toContain('ENCRYPTION_TENANT_MOVE_REQUIRED');
    expect(ENCRYPTION_ERROR_CODES[0]).toBe('ENCRYPTION_MODE_INVALID');
  });

  it('exposes structured provider errors with codes', () => {
    const error = new YdbEncryptionProviderError(
      'CRYPTO_AUTHENTICATION_FAILED',
      'tag mismatch',
      { providerId: 'acme.kms:v1' },
    );
    expect(error.message).toBe('CRYPTO_AUTHENTICATION_FAILED: tag mismatch');
    expect(error.code).toBe('CRYPTO_AUTHENTICATION_FAILED');
    expect(error.context).toEqual({ providerId: 'acme.kms:v1' });
  });
});
