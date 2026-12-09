/**
 * Локальный tenant: организация — keyspace для envelope-шифрования.
 *
 * `@YdbTenantEntity()` без аргументов взял бы имя keyspace из `@YdbEntity`,
 * а таблицу ключей — `${name}_tenant_keys`. Здесь оба имени заданы явно,
 * чтобы пример не зависел от имени таблицы.
 *
 * Собственных зашифрованных полей у организации нет: TEK этого keyspace
 * создастся автоматически при первой записи дочерней сущности (Order/Invoice).
 */
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantEntity,
  type Uuid,
} from '../../../src/index.js';

@YdbTenantEntity({ name: 'env15-org', keysTable: 'env15_org_tenant_keys' })
@YdbEntity('env15_organizations')
export class Organization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare name: string;
}
