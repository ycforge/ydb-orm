import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
} from '@ycforge/ydb-orm';
import { NestOrganization } from './organization.entity.js';

@YdbEntity('nest_shadow_orders')
export class NestOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => NestOrganization)
  organization?: NestOrganization;
}
