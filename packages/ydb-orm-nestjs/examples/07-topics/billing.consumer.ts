import { Injectable } from '@nestjs/common';
import type { YdbConsumedMessage } from '@ycforge/ydb-orm';
import { OnTopicMessage, YdbTopicConsumer } from '@ycforge/ydb-orm-nestjs';
import {
  BILLING_CONSUMER,
  auditTopic,
  notificationTopic,
  type AuditPayload,
  type NotificationPayload,
} from './notification.topic.js';

/**
 * Multi-topic consumer (#303): один логический consumer читает два топика.
 * Offset'ы остаются per topic/partition, имя consumer'а общее; handler
 * выбирается по топику. `restart` по умолчанию включён, `critical: true`
 * учитывается readiness-индикатором.
 */
@Injectable()
@YdbTopicConsumer([notificationTopic, auditTopic], {
  consumer: BILLING_CONSUMER,
  critical: true,
  restart: { maxAttempts: 5, backoffMs: 500, maxBackoffMs: 30_000 },
})
export class BillingConsumer {
  private notifications = 0;
  private audits = 0;

  @OnTopicMessage(notificationTopic)
  onNotification(_message: YdbConsumedMessage<NotificationPayload>): void {
    this.notifications++;
  }

  @OnTopicMessage(auditTopic)
  onAudit(_message: YdbConsumedMessage<AuditPayload>): void {
    this.audits++;
  }

  get counts(): { notifications: number; audits: number } {
    return { notifications: this.notifications, audits: this.audits };
  }
}
