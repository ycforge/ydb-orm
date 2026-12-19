// photo/photo.entity.ts
import {
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  YdbEncrypted,
  YdbBaseEntity,
} from '@ycforge/ydb-orm';

/**
 * Test entity for schema sync (sync: true):
 * covers all supported YDB primitives and the synthetic
 * the {field}_bi blind index column. Relations are intentionally absent.
 */
@YdbEntity('photos')
export class PhotoEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid: string;

  @YdbColumn('Utf8')
  title: string;

  @YdbColumn('Utf8')
  description: string;

  @YdbColumn('Int32')
  width: number;

  @YdbColumn('Int32')
  height: number;

  @YdbColumn('Int64')
  file_size: bigint;

  @YdbColumn('Double')
  rating: number;

  @YdbColumn('Bool')
  is_public: boolean;

  @YdbEncrypted({ blindIndex: true })
  author_email: string;

  @YdbColumn('Int32')
  like_count: number;
}
