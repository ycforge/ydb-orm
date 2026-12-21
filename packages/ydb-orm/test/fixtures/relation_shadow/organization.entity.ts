import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
} from '../../../src/index.js';

/** Composite-PK target: shadow FK columns follow target PK declaration order. */
@YdbEntity('shadow_organizations')
export class Organization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbColumn('Utf8')
  name!: string;
}
