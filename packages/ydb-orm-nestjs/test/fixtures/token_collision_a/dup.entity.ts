// Fixture for DI token collision regression tests (#94).
// The class name intentionally matches DupEntity from ../token_collision_b/dup.entity.ts.
import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbBaseEntity,
} from '@ycforge/ydb-orm';

@YdbEntity('token_dup_a')
export class DupEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  title!: string;
}
