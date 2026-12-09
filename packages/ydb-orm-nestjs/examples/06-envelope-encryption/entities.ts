/**
 * Сущности NestJS-примера 06: tenant + документ в режиме `per-tenant`.
 *
 * Режим задаёт конфигурация подключения (см. `encryption.config.ts`);
 * `@YdbTenant` создаёт shadow-FK `organizationId`.
 */
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
  type Uuid,
} from '@ycforge/ydb-orm';

@YdbTenantEntity({
  name: 'nest-env-org',
  keysTable: 'nest_env_org_tenant_keys',
})
@YdbEntity('nest_env_organizations')
export class Organization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('nest_env_orders')
export class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbTenant(() => Organization)
  declare organization: Organization;

  @YdbColumn('Utf8')
  declare title: string;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;

  @YdbEncrypted({ lazy: true })
  declare internalNote: string;
}
