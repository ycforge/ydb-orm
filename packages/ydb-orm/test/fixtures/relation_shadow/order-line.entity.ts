import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
} from '../../../src/index.js';
import { Organization } from './organization.entity.js';

/** Shadow PK components follow declared PK components (REL-API-05). */
@YdbEntity('shadow_order_lines')
export class OrderLine extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  line_id!: string;

  @YdbColumn('Int32')
  quantity!: number;

  @ManyToOne(() => Organization, { primary: true })
  organization?: Organization;
}
