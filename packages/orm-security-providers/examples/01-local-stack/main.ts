/**
 * Пример 01: локальный стек провайдеров envelope-шифрования.
 *
 * Стек `createLocalEnvelopeStack` создаёт три провайдера с согласованными
 * стабильными ID:
 *
 *   - master     — raw MEK (AES-256-GCM wrap/unwrap);
 *   - data       — AES-256-GCM (TEK/EEK wrap + шифрование полей);
 *   - blindIndex — HMAC-SHA256 (детерминированный blind index).
 *
 * Пример показывает полную цепочку MEK → TEK → EEK → данные с каноническими
 * AAD-привязками из `@ycforge/ydb-orm`, а также вычисление blind index.
 * Ключи берутся из env (base64 от 32 байт):
 *
 *   YDB_ORM_MASTER_KEY=<base64 32 bytes>
 *   YDB_ORM_HMAC_KEY=<base64 32 bytes>
 *
 * Без env генерируются временные ключи — только для локального запуска.
 *
 * ВАЖНО: это локальные провайдеры для разработки/тестов, НЕ замена KMS.
 */
import { randomBytes } from 'node:crypto';
import {
  encodeEekWrapBinding,
  encodeFieldBinding,
  encodeTekWrapBinding,
} from '@ycforge/ydb-orm';
import { createLocalEnvelopeStack } from '../../src/index.js';

const TENANT_PK =
  '["pk:v1",[["id","Uuid","0b6c2b0e-6d1c-4f07-9b2f-2f4b7a1c3d55"]]]';
const ENTITY_PK =
  '["pk:v1",[["id","Uuid","5e9d0693-5aa5-4c21-a511-b4de4cf20960"]]]';

function readKey(variable: string): { key: Uint8Array; generated: boolean } {
  const raw = process.env[variable];
  if (raw) {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.byteLength !== 32) {
      throw new Error(`${variable} must be base64 of exactly 32 bytes`);
    }
    return { key: new Uint8Array(decoded), generated: false };
  }
  return { key: new Uint8Array(randomBytes(32)), generated: true };
}

async function main(): Promise<void> {
  const master = readKey('YDB_ORM_MASTER_KEY');
  const hmac = readKey('YDB_ORM_HMAC_KEY');
  if (master.generated || hmac.generated) {
    console.log(
      'Внимание: ключи не заданы в env, сгенерированы временные (только для демонстрации).',
    );
  }

  const stack = createLocalEnvelopeStack({
    masterKey: master.key,
    hmacKey: hmac.key,
    providerPrefix: 'example.local',
  });

  console.log('ID мастер-провайдера: ', stack.providerIds.master);
  console.log('ID data-провайдера:   ', stack.providerIds.data);
  console.log('Формат ключей:        ', stack.data.keyFormatId);

  const tek = await stack.data.generateKey({ purpose: 'tek' });
  const tekReference = {
    providerId: stack.data.providerId,
    tenantName: 'org',
    tenantPrimaryKeyValue: TENANT_PK,
    tekId: 'tek-org-1',
    tekVersion: '1',
  };

  const wrappedTek = await stack.master.wrapKey({
    keyMaterial: tek.keyMaterial,
    purpose: 'tek',
    child: { purpose: 'tek', tekId: tekReference.tekId, tekVersion: '1' },
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    dataProviderId: stack.data.providerId,
    keyFormatId: stack.data.keyFormatId,
    aad: encodeTekWrapBinding({
      keyspaceName: 'org',
      tenantPrimaryKeyValue: TENANT_PK,
      tekId: tekReference.tekId,
      tekVersion: '1',
      dataProviderId: stack.data.providerId,
      keyFormatId: stack.data.keyFormatId,
    }),
  });
  console.log(
    'TEK упакован в MEK:',
    wrappedTek.wrappedKey.byteLength,
    'байт; MEK:',
    wrappedTek.mek.mekId,
    '@',
    wrappedTek.mek.mekVersion,
  );

  const eek = await stack.data.generateKey({ purpose: 'eek' });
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
    eekId: eekReference.eekId,
    eekVersion: '1',
    parent: { kind: 'tek', reference: tekReference },
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    dataProviderId: stack.data.providerId,
    keyFormatId: stack.data.keyFormatId,
  });
  const wrappedEek = await stack.data.wrapKey({
    keyMaterial: eek.keyMaterial,
    purpose: 'eek',
    eek: { eekId: eekReference.eekId, eekVersion: '1' },
    parentTek: tekReference,
    parentTekMaterial: tek.keyMaterial,
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
    entity: {
      entityName: 'Order',
      tableName: 'orders',
      primaryKeyValue: ENTITY_PK,
    },
    keyFormatId: stack.data.keyFormatId,
    aad: eekWrapAad,
  });
  console.log('EEK упакован в TEK:', wrappedEek.wrappedKey.byteLength, 'байт');

  const fieldAad = encodeFieldBinding({
    format: 'ydb-orm.envelope/v1',
    mode: 'full',
    entityName: 'Order',
    tableName: 'orders',
    primaryKeyValue: ENTITY_PK,
    fieldName: 'secret',
    providerId: stack.data.providerId,
    key: { kind: 'eek', eekId: eekReference.eekId, eekVersion: '1' },
    tenant: { name: 'org', primaryKeyValue: TENANT_PK },
  });
  const fieldKey = { kind: 'eek' as const, eek: eekReference };
  const context = {
    entityName: 'Order',
    tableName: 'orders',
    fieldName: 'secret',
  };

  const encrypted = await stack.data.encrypt({
    plaintext: 'данные заказа',
    keyMaterial: eek.keyMaterial,
    key: fieldKey,
    aad: fieldAad,
    context,
  });
  console.log('Шифротекст:', encrypted.ciphertext.byteLength, 'байт');

  const decrypted = await stack.data.decrypt({
    ciphertext: encrypted.ciphertext,
    keyMaterial: eek.keyMaterial,
    key: fieldKey,
    aad: fieldAad,
    context,
  });
  console.log('Расшифровано:', decrypted);

  const blindIndex = await stack.blindIndex.hash('данные заказа', {
    entityName: 'Order',
    tableName: 'orders',
    fieldName: 'secret',
    aadFields: {},
  });
  console.log(
    'Blind index:',
    blindIndex,
    '(shadow-колонка secret_bi, поиск работает по равенству)',
  );
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
