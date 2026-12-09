/**
 * `per-tenant`: MEK → TEK → данные, без EEK.
 *
 * Binding здесь скалярный: `@YdbTenantKey` связывает объявленную колонку
 * `organizationId` с PK организации. Такой вариант удобен, когда FK — обычная
 * колонка (в том числе часть собственного PK).
 */
import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantKey,
  type Uuid,
} from '../../../src/index.js';
import { Organization } from './organization.entity.js';

@YdbEncryption({ mode: 'per-tenant' })
@YdbEntity('env15_invoices')
export class Invoice extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: Uuid;

  @YdbColumn('Uuid')
  @YdbTenantKey(() => Organization, (tenant) => tenant.id)
  declare organizationId: string;

  @YdbColumn('Utf8')
  declare title: string;

  /** Шифруется текущим TEK; blind index — в tenant-домене. */
  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}
