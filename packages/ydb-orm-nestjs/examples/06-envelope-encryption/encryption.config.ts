/**
 * Envelope-конфигурация NestJS-примера.
 *
 * Провайдеры локальные (`@ycforge/orm-security-providers`), НЕ KMS/HSM:
 * master-провайдер печатает предупреждение при создании. Ключи — из env:
 *
 *   export YDB_ORM_ENC_KEY=$(openssl rand -base64 32)
 *   export YDB_ORM_BI_KEY=$(openssl rand -base64 32)
 */
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';
import type { YdbEncryptionOptions } from '@ycforge/ydb-orm';

function readKey(name: string): Uint8Array {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Set ${name} (base64, 32 bytes): ` +
        'export YDB_ORM_ENC_KEY=$(openssl rand -base64 32)',
    );
  }
  const key = Buffer.from(value, 'base64');
  if (key.byteLength !== 32) {
    throw new Error(`${name} must decode to exactly 32 bytes`);
  }
  return new Uint8Array(key);
}

/** `per-tenant`: MEK → TEK → данные; EEK не используется. */
export function buildEncryptionOptions(): YdbEncryptionOptions {
  const stack = createLocalEnvelopeStack({
    masterKey: readKey('YDB_ORM_ENC_KEY'),
    hmacKey: readKey('YDB_ORM_BI_KEY'),
    providerPrefix: 'ycforge.example.nest06',
    mekId: 'ycforge.example.nest06.mek',
  });

  return {
    mode: 'per-tenant',
    master: { readProviders: [stack.master], writeProvider: stack.master },
    data: { readProviders: [stack.data], writeProvider: stack.data },
    blindIndex: {
      readProviders: [stack.blindIndex],
      writeProvider: stack.blindIndex,
    },
  };
}
