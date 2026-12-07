import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  YdbIndex,
  ManyToOne,
} from '../../../src/index.js';
import { Organization } from './organization.entity.js';
import { Account } from './single-target.entity.js';

/** Single PK target class must precede the owner (emitDecoratorMetadata). */
@YdbEntity('shadow_billing_accounts')
export class BillingAccount extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

/**
 * Composite implicit relation, single implicit relation with an adopted
 * declared column, and a plain explicit relation.
 */
@YdbEntity('shadow_orders')
@YdbIndex({ columns: ['organizationId'] })
export class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  // Adopted: the generated name `accountId` is declared with the exact PK type.
  @YdbColumn('Uuid')
  accountId!: string;

  @ManyToOne(() => Organization)
  organization?: Organization;

  @ManyToOne(() => Account)
  account?: Account;

  // Second implicit relation to a single-PK target: `billingAccountId`.
  @ManyToOne(() => BillingAccount)
  billingAccount?: BillingAccount;
}
