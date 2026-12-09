/**
 * NestJS-пример 07: декларативные topic-consumer'ы.
 *
 * `YdbTopicsModule.forFeature` регистрирует consumer'ов и listener'а
 * конфигурации: они стартуют на bootstrap и drain'ятся на shutdown раньше,
 * чем YdbCoreModule закроет YdbTopics и Driver. Классы-потребители обязаны
 * быть провайдерами этого модуля.
 */
import { Module } from '@nestjs/common';
import { YdbOrmModule, YdbTopicsModule } from '@ycforge/ydb-orm-nestjs';
import { buildYdbOptions } from '../shared/options.js';
import { BillingConsumer } from './billing.consumer.js';
import { DeadLetterConsumer } from './dead-letter.consumer.js';
import { ManualConsumerService } from './manual-consumer.service.js';
import { NotificationEntity } from './notification.entity.js';
import { NotificationsConsumer } from './notifications.consumer.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';
import { TopicOpsListener } from './topic-ops.listener.js';
import { TransactionalNotificationsConsumer } from './transactional-notifications.consumer.js';

@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({
        ...buildYdbOptions(),
        sync: true, // только для dev: в проде — миграции.
      }),
    }),
    YdbOrmModule.forFeature([NotificationEntity]),
    YdbTopicsModule.forFeature([
      NotificationsConsumer,
      TransactionalNotificationsConsumer,
      DeadLetterConsumer,
      BillingConsumer,
      TopicOpsListener,
    ]),
  ],
  controllers: [NotificationsController],
  providers: [
    NotificationsConsumer,
    TransactionalNotificationsConsumer,
    DeadLetterConsumer,
    BillingConsumer,
    TopicOpsListener,
    NotificationsService,
    ManualConsumerService,
  ],
})
export class AppModule {}
