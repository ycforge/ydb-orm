import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  OneToMany,
  EagerLoad,
} from '../../src/index.js';

@YdbEntity('e2e_shadow_accounts')
export class E2eShadowAccount extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  label!: string;
}

@YdbEntity('e2e_shadow_organizations')
export class E2eShadowOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('e2e_shadow_orders')
export class E2eShadowOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => E2eShadowOrganization)
  organization?: E2eShadowOrganization;

  @ManyToOne(() => E2eShadowAccount)
  account?: E2eShadowAccount;
}

@YdbEntity('e2e_shadow_eager_orders')
@EagerLoad(['organization'])
export class E2eShadowEagerOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => E2eShadowOrganization)
  organization?: E2eShadowOrganization;
}

@YdbEntity('e2e_shadow_inverse_organizations')
export class E2eShadowInverseOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @OneToMany(() => E2eShadowInverseOrder, {
    inverse: (order) => order.organization,
  })
  orders?: E2eShadowInverseOrder[];
}

@YdbEntity('e2e_shadow_inverse_orders')
export class E2eShadowInverseOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => E2eShadowInverseOrganization)
  organization?: E2eShadowInverseOrganization;
}

@YdbEntity('e2e_shadow_migrate_orders')
export class E2eShadowMigrateOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => E2eShadowOrganization)
  organization?: E2eShadowOrganization;
}
