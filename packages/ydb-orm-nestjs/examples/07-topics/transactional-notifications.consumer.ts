import { Injectable } from '@nestjs/common';
import type {
  YdbConsumedMessage,
  YdbConsumeContext,
  YdbExecutor,
  YdbRepository,
} from '@ycforge/ydb-orm';
import {
  InjectRepository,
  OnTopicMessage,
  YdbTopicConsumer,
} from '@ycforge/ydb-orm-nestjs';
import { NotificationEntity } from './notification.entity.js';
import {
  TRANSACTIONAL_CONSUMER,
  notificationTopic,
  type NotificationPayload,
} from './notification.topic.js';

/**
 * Транзакционный consumer: сообщение читается и строка таблицы пишется в одной
 * транзакции; commit транзакции фиксирует и offset. В handler'е ОБЯЗАТЕЛЬНО
 * передавать `{ trx: ctx.trx }` — иначе операция выйдет из транзакции.
 */
@Injectable()
@YdbTopicConsumer(notificationTopic, {
  consumer: TRANSACTIONAL_CONSUMER,
  transactional: true,
})
export class TransactionalNotificationsConsumer {
  private readonly committed: string[] = [];

  constructor(
    @InjectRepository(NotificationEntity)
    private readonly notifications: YdbRepository<NotificationEntity>,
  ) {}

  @OnTopicMessage(notificationTopic)
  async onMessage(
    message: YdbConsumedMessage<NotificationPayload>,
    ctx: YdbConsumeContext & { trx: YdbExecutor },
  ): Promise<void> {
    const entity = new NotificationEntity();
    entity.text = message.value.text;
    await this.notifications.save(entity, { trx: ctx.trx });
    this.committed.push(entity.text);
  }

  get committedCount(): number {
    return this.committed.length;
  }

  get committedValues(): readonly string[] {
    return this.committed;
  }
}
