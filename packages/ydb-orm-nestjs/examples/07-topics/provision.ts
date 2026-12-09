/**
 * Подготовка топика для примера 07.
 *
 * Создание топиков не входит в ORM: пример делает это через Topic service
 * отдельным короткоживущим Driver'ом. Имя топика уникально для запуска,
 * поэтому пример можно повторять на одной базе.
 */
import { create } from '@bufbuild/protobuf';
import type { Driver } from '@ydbjs/core';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import {
  CreateTopicRequestSchema,
  DropTopicRequestSchema,
  TopicServiceDefinition,
} from '@ydbjs/api/topic';
import { createDriver } from '@ycforge/ydb-orm';
import { buildYdbOptions } from '../shared/options.js';
import {
  MANUAL_CONSUMER,
  NOTIFICATION_CONSUMER,
  TRANSACTIONAL_CONSUMER,
  notificationPath,
} from './notification.topic.js';

async function withDriver<T>(fn: (driver: Driver) => Promise<T>): Promise<T> {
  const driver = await createDriver(buildYdbOptions());
  try {
    return await fn(driver);
  } finally {
    driver.close();
  }
}

/** Создаёт топик и трёх consumer'ов; повторный запуск переиспользует топик. */
export function provisionExampleTopic(): Promise<void> {
  return withDriver(async (driver) => {
    const client = driver.createClient(TopicServiceDefinition);
    try {
      const response = await client.createTopic(
        create(CreateTopicRequestSchema, {
          path: notificationPath,
          partitioningSettings: { minActivePartitions: 1n },
          consumers: [
            { name: NOTIFICATION_CONSUMER },
            { name: TRANSACTIONAL_CONSUMER },
            { name: MANUAL_CONSUMER },
          ],
        }),
      );
      const status = response.operation?.status;
      if (
        status !== StatusIds_StatusCode.SUCCESS &&
        status !== StatusIds_StatusCode.ALREADY_EXISTS
      ) {
        throw new Error(
          `CreateTopic ${notificationPath} failed with status ${status}.`,
        );
      }
    } catch (error) {
      if (error instanceof Error && /already exists/i.test(error.message))
        return;
      throw error;
    }
  });
}

/** Удаляет топик примера; сбой очистки не должен скрывать результат. */
export function dropExampleTopic(): Promise<void> {
  return withDriver(async (driver) => {
    const client = driver.createClient(TopicServiceDefinition);
    try {
      await client.dropTopic(
        create(DropTopicRequestSchema, { path: notificationPath }),
      );
    } catch {
      // Топик мог не создаться.
    }
  });
}
