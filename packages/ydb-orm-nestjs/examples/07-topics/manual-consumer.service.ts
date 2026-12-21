import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  YdbTopics,
  type YdbConsumerHandle,
  type YdbConsumedMessage,
} from '@ycforge/ydb-orm';
import { InjectTopics } from '@ycforge/ydb-orm-nestjs';
import {
  MANUAL_CONSUMER,
  notificationTopic,
  type NotificationPayload,
} from './notification.topic.js';

/**
 * Низкоуровневый (ручной) путь — escape hatch декларативного API.
 *
 * Сервис сам запускает `topics.consume()` на bootstrap и хранит handle. Так
 * делали до появления YdbTopicsModule; стиль остаётся доступным, когда нужен
 * полный контроль над стартом/остановкой.
 */
@Injectable()
export class ManualConsumerService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ManualConsumerService.name);
  private readonly received: NotificationPayload[] = [];
  private handle?: YdbConsumerHandle;

  constructor(@InjectTopics() private readonly topics: YdbTopics) {}

  onApplicationBootstrap(): void {
    this.handle = this.topics.consume(
      notificationTopic,
      {
        consumer: MANUAL_CONSUMER,
        waitMs: 500,
        onError: (failure) =>
          this.logger.error(
            `manual consumer failed in phase "${failure.phase}"`,
            failure.error,
          ),
      },
      (batch: readonly YdbConsumedMessage<NotificationPayload>[]) => {
        this.received.push(...batch.map((message) => message.value));
      },
    );
  }

  async onApplicationShutdown(): Promise<void> {
    await this.handle?.stop({ mode: 'drain' });
  }

  get receivedCount(): number {
    return this.received.length;
  }

  async waitForMessages(count: number, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.received.length < count) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${count} manual message(s).`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }
}
