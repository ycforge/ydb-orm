import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
} from '../../../../src/index.js';
import { Account } from '../single-target.entity.js';
import { Organization } from '../organization.entity.js';

/** Base class with an implicit relation. */
@YdbEntity('shadow_inherit_base')
export class BaseShadowOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => Account)
  account?: Account;
}

/** Redeclares the same property with a different target: last declaration wins. */
@YdbEntity('shadow_inherit_child')
export class ChildShadowOrder extends BaseShadowOrder {
  @ManyToOne(() => Organization)
  declare account?: any;
}
