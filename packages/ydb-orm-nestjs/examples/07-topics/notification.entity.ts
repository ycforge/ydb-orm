import {
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
} from '@ycforge/ydb-orm';

/**
 * Строка, которую транзакционный consumer и транзакционная публикация пишут
 * атомарно вместе с сообщением/offset'ом.
 */
@YdbEntity('nest_topic_notifications')
export class NotificationEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  text!: string;
}
