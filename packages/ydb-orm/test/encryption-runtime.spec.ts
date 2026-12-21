import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  YdbBaseEntity,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  YdbEncryptionError,
  createOrmScope,
} from '../src/index.js';
import type {
  YdbEncryptionOptions,
  YdbEncryptionProvider,
  Uuid,
} from '../src/index.js';
import {
  getAttachedEncryptionRuntime,
  getOrCreateEncryptionRuntime,
} from '../src/internal.js';
import { createEncryptionRuntime } from '../src/encryption/runtime/encryption-runtime.js';
import {
  StubDataCryptoProvider,
  StubMasterKeyProvider,
} from './helpers/envelope-providers.js';

const masterOld = new StubMasterKeyProvider('acme.mek:old');
const masterWrite = new StubMasterKeyProvider('acme.mek:new');
const dataOld = new StubDataCryptoProvider('acme.data:v1');
const dataWrite = new StubDataCryptoProvider('acme.data:v2');

const legacyEncryptionProvider: YdbEncryptionProvider = {
  encrypt: () => Promise.resolve(new Uint8Array([1])),
  decrypt: () => Promise.resolve('legacy'),
};

function fullConnection(
  overrides: Partial<YdbEncryptionOptions> = {},
): YdbEncryptionOptions {
  return {
    mode: 'full',
    master: {
      readProviders: [masterWrite, masterOld],
      writeProvider: masterWrite,
    },
    data: {
      readProviders: [dataWrite, dataOld],
      writeProvider: dataWrite,
    },
    ...overrides,
  };
}

@YdbTenantEntity()
@YdbEntity('rt_orgs')
class RuntimeOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;
}

@YdbEntity('rt_orders')
class RuntimeOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => RuntimeOrg)
  declare organization: RuntimeOrg;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('rt_legacy')
class RuntimeLegacy extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Legacy coexistence (contract C.1 steps 2–4)
// ─────────────────────────────────────────────────────────────────────────────
describe('encryption runtime setup', () => {
  const scope = createOrmScope('cfg-runtime');

  it('requires an explicit mode whenever "encryption" is configured', () => {
    expect(() =>
      createEncryptionRuntime(scope, { mode: undefined } as never),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*"encryption\.mode" is required/);
  });

  it('rejects an unknown mode without echoing the supplied value', () => {
    const sentinel = 'sk-live-0123456789abcdef';
    let thrown: unknown;
    try {
      createEncryptionRuntime(scope, { mode: sentinel } as never);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(YdbEncryptionError);
    const message = (thrown as Error).message;
    expect(message).toContain('ENCRYPTION_MODE_INVALID');
    expect(message).toContain(
      '"encryption.mode" must be one of: legacy, full, per-tenant, per-entity',
    );
    expect(message).not.toContain(sentinel);
    expect(
      JSON.stringify((thrown as YdbEncryptionError).context ?? {}),
    ).not.toContain(sentinel);
  });

  it('accepts the same legacy provider in both sources', () => {
    const runtime = createEncryptionRuntime(
      scope,
      fullConnection({
        legacy: { encryptionProvider: legacyEncryptionProvider },
      }),
      { encryptionProvider: legacyEncryptionProvider },
    );
    expect(runtime.options?.legacy?.encryptionProvider).toBe(
      legacyEncryptionProvider,
    );
  });

  it('rejects conflicting legacy provider sources', () => {
    const other: YdbEncryptionProvider = {
      encrypt: () => Promise.resolve(new Uint8Array()),
      decrypt: () => Promise.resolve('other'),
    };
    expect(() =>
      createEncryptionRuntime(
        scope,
        fullConnection({
          legacy: { encryptionProvider: legacyEncryptionProvider },
        }),
        { encryptionProvider: other },
      ),
    ).toThrow(/ENCRYPTION_MODE_INVALID[\s\S]*conflicting legacy encryption/);
  });

  it('defaults encryption.legacy providers to the top-level providers', () => {
    const runtime = createEncryptionRuntime(scope, fullConnection(), {
      encryptionProvider: legacyEncryptionProvider,
    });
    expect(runtime.options?.legacy?.encryptionProvider).toBe(
      legacyEncryptionProvider,
    );
    expect(runtime.options?.legacy?.readFallback).toBe(false);
  });

  it('exposes job/audit table defaults and overrides', () => {
    const defaults = createEncryptionRuntime(scope, fullConnection());
    expect(defaults.jobTableName).toBe('ydb_encryption_jobs');
    expect(defaults.auditTableName).toBe('ydb_encryption_audit');

    const custom = createEncryptionRuntime(
      scope,
      fullConnection({
        jobs: { tableName: 'my_jobs' },
        audit: { tableName: 'my_audit' },
      }),
    );
    expect(custom.jobTableName).toBe('my_jobs');
    expect(custom.auditTableName).toBe('my_audit');
  });

  it('a legacy-only runtime resolves mode legacy for every entity', () => {
    const runtime = createEncryptionRuntime(scope, undefined, {
      encryptionProvider: legacyEncryptionProvider,
    });
    expect(runtime.options).toBeUndefined();
    const config = runtime.getEntityConfig(RuntimeLegacy);
    expect(config.mode).toBe('legacy');
    expect(config.legacy.encryptionProvider).toBe(legacyEncryptionProvider);
  });

  it('caches resolved configs and clears the cache on dispose', async () => {
    const runtime = createEncryptionRuntime(scope, fullConnection());
    const first = runtime.getEntityConfig(RuntimeOrder);
    expect(runtime.getEntityConfig(RuntimeOrder)).toBe(first);
    await runtime.dispose();
    const second = runtime.getEntityConfig(RuntimeOrder);
    expect(second).not.toBe(first);
    expect(second.mode).toBe('full');
  });

  it('keeps registries isolated per ORM scope', () => {
    const scopeA = createOrmScope('cfg-scope-a');
    const scopeB = createOrmScope('cfg-scope-b');
    const stackA = new StubMasterKeyProvider('acme.mek:a');
    const stackB = new StubMasterKeyProvider('acme.mek:b');
    const dataA = new StubDataCryptoProvider('acme.data:a');
    const dataB = new StubDataCryptoProvider('acme.data:b');

    const runtimeA = getOrCreateEncryptionRuntime(scopeA, {
      mode: 'per-entity',
      master: { readProviders: [stackA], writeProvider: stackA },
      data: { readProviders: [dataA], writeProvider: dataA },
    });
    const runtimeB = getOrCreateEncryptionRuntime(scopeB, {
      mode: 'per-entity',
      master: { readProviders: [stackB], writeProvider: stackB },
      data: { readProviders: [dataB], writeProvider: dataB },
    });

    expect(runtimeA).not.toBe(runtimeB);
    expect(getAttachedEncryptionRuntime(scopeA)).toBe(runtimeA);
    expect(getAttachedEncryptionRuntime(scopeB)).toBe(runtimeB);
    expect(runtimeA.registry.masterWriteId).toBe('acme.mek:a');
    expect(runtimeB.registry.masterWriteId).toBe('acme.mek:b');
  });

  it('reuses the attached runtime for identical setup and replaces it otherwise', () => {
    const isolated = createOrmScope('cfg-reuse');
    const options = fullConnection();
    const first = getOrCreateEncryptionRuntime(isolated, options, {});
    expect(getOrCreateEncryptionRuntime(isolated, options, {})).toBe(first);
    const second = getOrCreateEncryptionRuntime(isolated, fullConnection(), {});
    expect(second).not.toBe(first);
    expect(getAttachedEncryptionRuntime(isolated)).toBe(second);
  });
});
