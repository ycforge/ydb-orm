/**
 * Точка входа примера 07-topics (декларативный стиль).
 *
 * Сценарий:
 *  1. создаёт временный топик с тремя consumer'ами (вне ORM, Topic service);
 *  2. поднимает Nest-приложение — consumer'ы стартуют на bootstrap;
 *  3. публикует типизированное событие через `YdbTopics.publish`;
 *  4. пишет строку таблицы и сообщение одной транзакцией;
 *  5. проверяет декларативного, транзакционного и ручного consumer'ов;
 *  6. `app.close()` drain'ит consumer'ов до закрытия YdbTopics и Driver.
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ManualConsumerService } from './manual-consumer.service.js';
import { NotificationsConsumer } from './notifications.consumer.js';
import { BillingConsumer } from './billing.consumer.js';
import { NotificationsController } from './notifications.controller.js';
import { TopicOpsListener } from './topic-ops.listener.js';
import { TransactionalNotificationsConsumer } from './transactional-notifications.consumer.js';
import { dropExampleTopic, provisionExampleTopic } from './provision.js';

async function bootstrap(): Promise<void> {
  await provisionExampleTopic();
  try {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    try {
      const controller = app.get(NotificationsController);
      const consumer = app.get(NotificationsConsumer);
      const transactional = app.get(TransactionalNotificationsConsumer);
      const manual = app.get(ManualConsumerService);
      const listener = app.get(TopicOpsListener);
      const billing = app.get(BillingConsumer);

      const ack = await controller.publish({
        text: 'Событие через high-level publish',
      });
      console.log('High-level publish:', ack);
      await consumer.waitForMessages(1);
      console.log('Декларативный consumer получил:', consumer.receivedCount);

      const entity = await controller.publishWithRecord({
        text: 'Строка и событие в одной транзакции',
      });
      await consumer.waitForMessages(2);
      await manual.waitForMessages(1);
      console.log('Транзакция сохранила строку:', entity.uuid);
      console.log(
        'Транзакционный consumer записал:',
        transactional.committedCount,
      );
      console.log(
        'Таблица:',
        (await controller.list()).map((row) => row.text),
      );
      console.log('Ручной consumer получил:', manual.receivedCount);

      // Multi-topic consumer: одно сообщение в каждый из двух топиков.
      await controller.publish({ text: 'Multi-topic: notification' });
      await controller.publishAudit({ action: 'multi-topic: audit' });
      await consumer.waitForMessages(3);
      const billingDeadline = Date.now() + 5_000;
      while (billing.counts.audits < 1 && Date.now() < billingDeadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      console.log('Multi-topic consumer:', billing.counts);
      console.log("События listener'а:", listener.events);

      await controller.cleanup();
    } finally {
      // shutdown: декларативные consumer'ы → drain → YdbTopics → Driver.
      await app.close();
    }
  } finally {
    await dropExampleTopic();
  }
}

void bootstrap().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
