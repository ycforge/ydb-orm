/**
 * Сервис уведомлений: high-level и транзакционная публикация.
 *
 * Consumer'ы примера объявлены декларативно (см. notifications.consumer.ts и
 * transactional-notifications.consumer.ts); ручной путь показан в
 * manual-consumer.service.ts.
 */
import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  YdbTopics,
  YdbTransactionManager,
  type YdbPublishAggregate,
  type YdbRepository,
} from '@ycforge/ydb-orm';
import { InjectRepository, InjectTopics } from '@ycforge/ydb-orm-nestjs';
import { NotificationEntity } from './notification.entity.js';
import { auditTopic, notificationTopic } from './notification.topic.js';

@Injectable()
export class NotificationsService {
  constructor(
    @InjectTopics() private readonly topics: YdbTopics,
    @Inject(YdbTransactionManager)
    private readonly tx: YdbTransactionManager,
    @InjectRepository(NotificationEntity)
    private readonly notifications: YdbRepository<NotificationEntity>,
  ) {}

  /** High-level публикация: типизированное значение, один одноразовый writer. */
  async publish(text: string): Promise<YdbPublishAggregate> {
    const result = await this.topics.publish(notificationTopic, {
      id: randomUUID(),
      text,
    });
    // Вне транзакции publish возвращает агрегат; staged-результат возможен
    // только при активной ambient-транзакции.
    if (result.status !== 'aggregate') {
      throw new Error(
        'Expected a plain publish aggregate outside a transaction.',
      );
    }
    return result;
  }

  /**
   * Таблица + сообщение одной транзакцией.
   *
   * `topics.publish(..., { trx })` staged-публикация: сообщение фиксируется
   * коммитом транзакции, откат его отбрасывает.
   */
  publishWithRecord(text: string): Promise<NotificationEntity> {
    return this.tx.runInTransaction(async (trx) => {
      const entity = new NotificationEntity();
      entity.text = text;
      await this.notifications.save(entity, { trx });
      await this.topics.publish(
        notificationTopic,
        { id: entity.uuid, text },
        { trx },
      );
      return entity;
    });
  }

  /** Публикация в audit-топик: второй топик multi-topic consumer'а. */
  async publishAudit(action: string): Promise<void> {
    await this.topics.publish(auditTopic, { id: randomUUID(), action });
  }

  async cleanup(): Promise<void> {
    const rows = await this.notifications.findAll({});
    for (const row of rows) await this.notifications.delete(row.uuid);
  }
}
