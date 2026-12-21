import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
} from '../../../src/index.js';
import { CompatOrg } from './compat-org.entity.js';

/** Declared scalar only: the pre-feature model, unchanged. */
@YdbEntity('compat_orders_declared')
export class DeclaredOnlyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  orgId!: string;

  @ManyToOne(() => CompatOrg, 'orgId')
  org?: CompatOrg;
}

/** Implicit shadow only. */
@YdbEntity('compat_orders_shadow')
export class ShadowOnlyOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => CompatOrg)
  organization?: CompatOrg;
}

/** Declared scalar adopted by the implicit naming rule. */
@YdbEntity('compat_orders_adopted')
export class AdoptedOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  organizationId!: string;

  @ManyToOne(() => CompatOrg)
  organization?: CompatOrg;
}

/** Declared scalar plus a matching navigation value. */
@YdbEntity('compat_orders_matching')
export class MatchingOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  orgId!: string;

  @ManyToOne(() => CompatOrg, 'orgId')
  org?: CompatOrg;
}

/** Declared scalar plus a conflicting navigation value. */
@YdbEntity('compat_orders_conflicting')
export class ConflictingOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  orgId!: string;

  @ManyToOne(() => CompatOrg, 'orgId')
  org?: CompatOrg;
}
