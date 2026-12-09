import { Injectable } from '@nestjs/common';
import type { YdbConsumedMessage } from '@ycforge/ydb-orm';
import { OnTopicMessage, YdbTopicConsumer } from '@ycforge/ydb-orm-nestjs';
import {
  NOTIFICATION_CONSUMER,
  notificationTopic,
  type NotificationPayload,
} from './notification.topic.js';

/**
 * Декларативный consumer: класс-провайдер с @YdbTopicConsumer и методом
 * @OnTopicMessage. Запускается на bootstrap, останавливается на shutdown.
 */
@Injectable()
@YdbTopicConsumer(notificationTopic, {
  consumer: NOTIFICATION_CONSUMER,
  waitMs: 500,
})
export class NotificationsConsumer {
  private readonly received: NotificationPayload[] = [];
  private readonly waiters = new Set<() => void>();

  @OnTopicMessage(notificationTopic)
  onMessage(message: YdbConsumedMessage<NotificationPayload>): void {
    this.received.push(message.value);
    for (const waiter of [...this.waiters]) waiter();
    this.waiters.clear();
  }

  get receivedCount(): number {
    return this.received.length;
  }

  get receivedValues(): readonly NotificationPayload[] {
    return this.received;
  }

  /** Ждёт доставки `count` сообщений consumer'ом примера. */
  async waitForMessages(count: number, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.received.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${count} topic message(s).`);
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for ${count} topic message(s).`));
        }, remaining);
        const waiter = (): void => {
          clearTimeout(timer);
          resolve();
        };
        this.waiters.add(waiter);
      });
    }
  }
}
