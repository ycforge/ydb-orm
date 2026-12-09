/**
 * `per-entity`: MEK → EEK → данные.
 *
 * Tenant не нужен: EEK каждой строки оборачивается напрямую мастер-ключом.
 * Цена режима — потенциально один MEK-вызов на генерацию EEK при
 * `eekLifetime: 'per-write'` (по умолчанию `persistent`).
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

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('env15_devices')
export class Device extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  declare organizationId: string;

  @YdbColumn('Utf8')
  declare label: string;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}
