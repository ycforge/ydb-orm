import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbBaseEntity,
  OneToMany,
  ManyToOne,
} from '../../../src/index.js';

/**
 * Inverse composite one-to-many. The target class is declared first because
 * emitDecoratorMetadata references it from the many-to-one property type.
 */
@YdbEntity('shadow_inverse_organizations')
export class InverseOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbColumn('Utf8')
  name?: string;

  @OneToMany(() => InverseOrder, { inverse: (order) => order.organization })
  orders?: InverseOrder[];
}

@YdbEntity('shadow_inverse_orders')
export class InverseOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => InverseOrganization)
  organization?: InverseOrganization;
}
