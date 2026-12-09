import { Injectable, Logger } from '@nestjs/common';
import type {
  YdbConsumedMessage,
  YdbConsumerFailure,
  YdbInvalidMessage,
} from '@ycforge/ydb-orm';
import { OnTopicMessage, YdbTopicConsumer } from '@ycforge/ydb-orm-nestjs';
import {
  notificationTopic,
  type NotificationPayload,
} from './notification.topic.js';

/**
 * Poison-message consumer: битый payload не валит поток и не теряется молча,
 * а передаётся в `deadLetterInvalid` до commit'а порции.
 *
 * Здесь DLQ-«хранилищем» служит лог. В приложении хук пишет в таблицу/топик;
 * запись должна быть идемпотентной (ключ `partitionId:offset`), потому что
 * потребитель at-least-once и транзакционное тело может повториться.
 */
@Injectable()
@YdbTopicConsumer(notificationTopic, {
  consumer: 'notifications-dlq',
  onInvalidMessage: 'dead-letter',
  deadLetterInvalid(
    invalid: YdbInvalidMessage,
    failure: YdbConsumerFailure,
  ): void {
    Logger.warn(
      `[dlq] ${invalid.topicPath}:${invalid.partitionId}:${invalid.offset} ` +
        `phase=${invalid.phase} bytes=${invalid.payload.length} ` +
        `commitCertainty=${failure.commitCertainty ?? 'unknown'} ` +
        `reason=${String(invalid.error)}`,
      'DeadLetterConsumer',
    );
  },
})
export class DeadLetterConsumer {
  @OnTopicMessage(notificationTopic)
  onMessage(_message: YdbConsumedMessage<NotificationPayload>): void {
    // Валидные сообщения этого consumer'а обрабатываются как обычно; в примере
    // достаточно того, что DLQ-путь не мешает основному consumer'у.
  }
}
