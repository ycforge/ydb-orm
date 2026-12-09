import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbBaseEntity,
} from '@ycforge/ydb-orm';

@YdbEntity('nest_shadow_organizations')
export class NestOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbColumn('Utf8')
  name!: string;
}
