import { Injectable, Logger } from '@nestjs/common';
import {
  OnTopicEvent,
  YdbTopicEventsListener,
  type YdbTopicConsumerEvent,
} from '@ycforge/ydb-orm-nestjs';

/**
 * Connection-level listener: получает события ВСЕХ consumer'ов своей
 * конфигурации (аналог @QueueEventsListener). Наблюдение и логирование.
 */
@Injectable()
@YdbTopicEventsListener()
export class TopicOpsListener {
  private readonly logger = new Logger(TopicOpsListener.name);
  readonly events: string[] = [];

  @OnTopicEvent('consumer-started')
  onStarted(event: YdbTopicConsumerEvent): void {
    this.events.push(`started:${event.consumer}`);
    this.logger.log(`consumer ${event.consumer} started on ${event.topicPath}`);
  }

  @OnTopicEvent('consumer-failed')
  onFailed(event: YdbTopicConsumerEvent): void {
    this.events.push(`failed:${event.consumer}`);
    this.logger.error(
      `consumer ${event.consumer} failed in phase "${event.failure?.phase}"`,
      event.failure?.error,
    );
  }

  @OnTopicEvent('consumer-stopped')
  onStopped(event: YdbTopicConsumerEvent): void {
    this.events.push(`stopped:${event.consumer}`);
  }
}
