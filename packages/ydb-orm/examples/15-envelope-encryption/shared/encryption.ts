/**
 * Envelope-конфигурация примера.
 *
 * Провайдеры берутся из `@ycforge/orm-security-providers` — это ЛОКАЛЬНЫЕ
 * реализации на `node:crypto`, а не KMS/HSM. Master-провайдер печатает
 * одноразовое предупреждение при создании: так и должно быть.
 *
 * Ключи читаются из env (base64, ровно 32 байта каждый):
 *
 *   export YDB_ORM_ENC_KEY=$(openssl rand -base64 32)   # MEK + legacy AES-GCM
 *   export YDB_ORM_BI_KEY=$(openssl rand -base64 32)    # HMAC secret
 *
 * Никогда не коммитьте ключи и не хардкодьте их в коде.
 */
import {
  createLocalEnvelopeStack,
  type LocalEnvelopeStack,
} from '@ycforge/orm-security-providers';
import type {
  YdbEncryptionOptions,
  YdbEncryptionProvider,
} from '../../../src/index.js';
import { createEncryptionProvider } from '../../shared/providers/aes-gcm-encryption.provider.js';

export interface ExampleEncryption {
  /** Локальный набор MEK/data/blind-index провайдеров. */
  stack: LocalEnvelopeStack;
  /** Legacy-провайдер для сущности с `mode: 'legacy'`. */
  legacy: YdbEncryptionProvider;
  options: YdbEncryptionOptions;
}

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

/** Собирает провайдеры и конфигурацию `mode: 'full'` для примера. */
export function buildExampleEncryption(): ExampleEncryption {
  const masterKey = readKey('YDB_ORM_ENC_KEY');
  const hmacKey = readKey('YDB_ORM_BI_KEY');

  const stack = createLocalEnvelopeStack({
    masterKey,
    hmacKey,
    providerPrefix: 'ycforge.example.envelope',
    mekId: 'ycforge.example.mek',
  });
  // Тот же секрет использует Legacy-провайдер (пример 06); в реальном
  // приложении это разные ключи с разным жизненным циклом.
  const legacy = createEncryptionProvider();

  const options: YdbEncryptionOptions = {
    mode: 'full',
    master: { readProviders: [stack.master], writeProvider: stack.master },
    data: { readProviders: [stack.data], writeProvider: stack.data },
    blindIndex: {
      readProviders: [stack.blindIndex],
      writeProvider: stack.blindIndex,
    },
    eekLifetime: 'persistent',
    keyCache: { enabled: true },
    legacy: {
      encryptionProvider: legacy,
      blindIndexProvider: legacy,
      readFallback: false,
    },
  };

  return { stack, legacy, options };
}
