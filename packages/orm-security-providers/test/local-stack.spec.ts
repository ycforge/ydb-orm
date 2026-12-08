import { describe, expect, it } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import {
  buildEncryptionProviderRegistry,
  encodeEekWrapBinding,
  encodeFieldBinding,
  encodeTekWrapBinding,
  YdbEncryptionProviderError,
} from '@ycforge/ydb-orm';
import {
  createLocalEncryptionStack,
  createLocalEnvelopeStack,
  DEFAULT_LOCAL_PROVIDER_PREFIX,
  type LocalEnvelopeStackOptions,
} from '../src/index.js';

const TENANT_PK =
  '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]';
const ENTITY_PK =
  '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]';

function masterKey(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function options(
  overrides: Partial<LocalEnvelopeStackOptions> = {},
): LocalEnvelopeStackOptions {
  return {
    masterKey: masterKey(),
    hmacKey: masterKey(),
    onWarning: () => {},
    ...overrides,
  };
}

describe('createLocalEnvelopeStack', () => {
  it('derives stable, distinct provider ids from one prefix', () => {
    const first = createLocalEnvelopeStack(options());
    const second = createLocalEnvelopeStack(options());

    expect(first.providerIds).toEqual(second.providerIds);
    expect(first.providerIds).toEqual({
      master: `${DEFAULT_LOCAL_PROVIDER_PREFIX}.raw-master:v1`,
      data: `${DEFAULT_LOCAL_PROVIDER_PREFIX}.aes-gcm:v1`,
      blindIndex: `${DEFAULT_LOCAL_PROVIDER_PREFIX}.hmac:v1`,
    });
    expect(
      new Set([
        first.master.providerId,
        first.data.providerId,
        first.blindIndex.providerId,
      ]).size,
    ).toBe(3);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.providerIds)).toBe(true);
  });

  it('honours a custom prefix and the optional overrides', async () => {
    const stack = createLocalEnvelopeStack(
      options({
        providerPrefix: 'acme.local',
        mekId: 'acme-mek',
        mekVersion: '3',
        dataKeyFormatId: 'acme.raw-256:v2',
        blindIndexEncoding: 'hex',
      }),
    );

    expect(stack.providerIds).toEqual({
      master: 'acme.local.raw-master:v1',
      data: 'acme.local.aes-gcm:v1',
      blindIndex: 'acme.local.hmac:v1',
    });
    expect(stack.master.mekId).toBe('acme-mek');
    expect(stack.master.mekVersion).toBe('3');
    expect(stack.data.keyFormatId).toBe('acme.raw-256:v2');
    expect(stack.blindIndex.encoding).toBe('hex');
    expect(
      await stack.blindIndex.hash('value', {
        entityName: 'Order',
        tableName: 'orders',
        fieldName: 'email',
        aadFields: {},
      }),
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it('defaults the MEK identity to the prefix', () => {
    const stack = createLocalEnvelopeStack(
      options({ providerPrefix: 'acme.local' }),
    );
    expect(stack.master.mekId).toBe('acme.local.mek');
    expect(stack.master.mekVersion).toBe('1');
  });

  it('passes an opaque key format through and rejects an explicit null', () => {
    const stack = createLocalEnvelopeStack(
      options({ dataKeyFormatId: 'acme/aes-256:v1' }),
    );
    expect(stack.data.keyFormatId).toBe('acme/aes-256:v1');

    // `??` must not turn an explicit null into the default.
    expect(() =>
      createLocalEnvelopeStack(options({ dataKeyFormatId: null as never })),
    ).toThrow(YdbEncryptionProviderError);
  });

  it('emits the non-production warning once per stack', () => {
    const warnings: string[] = [];
    createLocalEnvelopeStack(
      options({ onWarning: (message) => warnings.push(message) }),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('NOT A KMS');
  });

  it('registers cleanly in the ORM provider registry', () => {
    const stack = createLocalEnvelopeStack(options());
    const registry = buildEncryptionProviderRegistry({
      mode: 'full',
      master: { readProviders: [stack.master], writeProvider: stack.master },
      data: { readProviders: [stack.data], writeProvider: stack.data },
      blindIndex: {
        readProviders: [stack.blindIndex],
        writeProvider: stack.blindIndex,
      },
    });

    expect([...registry.master.keys()]).toEqual([stack.providerIds.master]);
    expect([...registry.data.keys()]).toEqual([stack.providerIds.data]);
    expect([...registry.blindIndex.keys()]).toEqual([
      stack.providerIds.blindIndex,
    ]);
    expect(registry.masterWriteId).toBe(stack.providerIds.master);
    expect(registry.dataWriteId).toBe(stack.providerIds.data);
    expect(registry.blindIndexWriteId).toBe(stack.providerIds.blindIndex);
  });

  it('keeps the plan-era factory name as an alias', () => {
    expect(createLocalEncryptionStack).toBe(createLocalEnvelopeStack);
  });

  it('drives the full MEK → TEK → EEK → data chain with canonical bindings', async () => {
    const stack = createLocalEnvelopeStack(options());

    const tekKeys = await stack.data.generateKey({ purpose: 'tek' });
    const tekReference = {
      providerId: stack.data.providerId,
      tenantName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: 'tek-org-1',
      tekVersion: '1',
    };
    const tekWrapAad = encodeTekWrapBinding({
      keyspaceName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: 'tek-org-1',
      tekVersion: '1',
      dataProviderId: stack.data.providerId,
      keyFormatId: stack.data.keyFormatId,
    });
    const wrappedTek = await stack.master.wrapKey({
      keyMaterial: tekKeys.keyMaterial,
      purpose: 'tek',
      child: { purpose: 'tek', tekId: 'tek-org-1', tekVersion: '1' },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      dataProviderId: stack.data.providerId,
      keyFormatId: stack.data.keyFormatId,
      aad: tekWrapAad,
    });
    const tekMaterial = await stack.master.unwrapKey({
      wrappedKey: wrappedTek.wrappedKey,
      mek: wrappedTek.mek,
      aad: tekWrapAad,
    });

    const eekKeys = await stack.data.generateKey({ purpose: 'eek' });
    const eekReference = {
      providerId: stack.data.providerId,
      entityName: 'Order',
      tableName: 'orders',
      primaryKeyValue: ENTITY_PK,
      eekId: 'eek-order-1',
      eekVersion: '1',
    };
    const eekWrapAad = encodeEekWrapBinding({
      tableName: 'orders',
      entityName: 'Order',
      primaryKeyValue: ENTITY_PK,
      eekId: 'eek-order-1',
      eekVersion: '1',
      parent: { kind: 'tek', reference: tekReference },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      dataProviderId: stack.data.providerId,
      keyFormatId: stack.data.keyFormatId,
    });
    const wrappedEek = await stack.data.wrapKey({
      keyMaterial: eekKeys.keyMaterial,
      purpose: 'eek',
      eek: { eekId: 'eek-order-1', eekVersion: '1' },
      parentTek: tekReference,
      parentTekMaterial: tekMaterial,
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
      entity: {
        entityName: 'Order',
        tableName: 'orders',
        primaryKeyValue: ENTITY_PK,
      },
      keyFormatId: stack.data.keyFormatId,
      aad: eekWrapAad,
    });
    const eekMaterial = await stack.data.unwrapKey({
      wrappedKey: wrappedEek.wrappedKey,
      parentTek: tekReference,
      parentTekMaterial: tekMaterial,
      aad: eekWrapAad,
    });

    const fieldBinding = {
      format: 'ydb-orm.envelope/v1' as const,
      mode: 'full' as const,
      entityName: 'Order',
      tableName: 'orders',
      primaryKeyValue: ENTITY_PK,
      fieldName: 'secret',
      providerId: stack.data.providerId,
      key: { kind: 'eek' as const, eekId: 'eek-order-1', eekVersion: '1' },
      tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    };
    const fieldAad = encodeFieldBinding(fieldBinding);
    const fieldKey = { kind: 'eek' as const, eek: eekReference };
    const context = {
      entityName: 'Order',
      tableName: 'orders',
      fieldName: 'secret',
    };

    const encrypted = await stack.data.encrypt({
      plaintext: 'top secret order',
      keyMaterial: eekMaterial,
      key: fieldKey,
      aad: fieldAad,
      context,
    });
    const decrypted = await stack.data.decrypt({
      ciphertext: encrypted.ciphertext,
      keyMaterial: eekMaterial,
      key: fieldKey,
      aad: fieldAad,
      context,
    });
    expect(decrypted).toBe('top secret order');

    // Any mandatory binding component change must fail authentication.
    const tamperedAad = encodeFieldBinding({
      ...fieldBinding,
      fieldName: 'other',
    });
    await expect(
      stack.data.decrypt({
        ciphertext: encrypted.ciphertext,
        keyMaterial: eekMaterial,
        key: fieldKey,
        aad: tamperedAad,
        context,
      }),
    ).rejects.toMatchObject({ code: 'CRYPTO_AUTHENTICATION_FAILED' });

    const blindIndex = await stack.blindIndex.hash('top secret order', {
      entityName: 'Order',
      tableName: 'orders',
      fieldName: 'secret',
      aadFields: {},
    });
    expect(blindIndex).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
