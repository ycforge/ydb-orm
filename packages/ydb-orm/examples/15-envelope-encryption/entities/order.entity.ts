/**
 * `full`: MEK → TEK → EEK → данные.
 *
 * Режим берётся из конфигурации подключения (см. `shared/encryption.ts`).
 * `@YdbTenant` создаёт shadow-FK `organizationId` и привязывает строку к
 * keyspace организации. `secret` ищется через blind index в tenant-домене,
 * `internalNote` — ленивое поле: расшифровывается только явно.
 */
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  type Uuid,
} from '../../../src/index.js';
import { Organization } from './organization.entity.js';

@YdbEntity('env15_orders')
export class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => Organization)
  declare organization: Organization;

  @YdbColumn('Utf8')
  declare title: string;

  /** Шифруется; blind index позволяет равенство внутри tenant-а. */
  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  /** Ленивое поле: в инстансе лежит ciphertext до decryptLazyFields(). */
  @YdbEncrypted({ lazy: true })
  declare internalNote: string;
}
