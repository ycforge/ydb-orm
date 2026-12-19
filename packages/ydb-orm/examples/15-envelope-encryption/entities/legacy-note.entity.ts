/**
 * Legacy-режим в конфигурации с envelope-шифрованием.
 *
 * `@YdbEncryption({ mode: 'legacy' })` оставляет сущность на старом
 * одноуровневом провайдере (`encryptionProvider`/`encryption.legacy`). Строки
 * пишутся с `_ydb_enc_scheme = NULL`; физически synthetic-колонки у сущности
 * есть (она enrolled из-за декоратора), но не используются.
 *
 * Читать Legacy-строки в сущности с НОВЫМ режимом можно только при
 * `legacy.readFallback: true`; иначе — `ENCRYPTION_LEGACY_DISABLED`.
 */
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  type Uuid,
} from '../../../src/index.js';

@YdbEncryption({ mode: 'legacy' })
@YdbEntity('env15_legacy_notes')
export class LegacyNote extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare title: string;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}
