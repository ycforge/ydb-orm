/**
 * Подготовка топиков для примера 07.
 *
 * Создание топиков не входит в ORM: пример делает это через Topic service
 * отдельным короткоживущим Driver'ом. Имена топиков уникальны для запуска,
 * поэтому пример можно повторять на одной базе. `BILLING_CONSUMER` подписан на
 * оба топика (multi-topic consumer).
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
  BILLING_CONSUMER,
  MANUAL_CONSUMER,
  NOTIFICATION_CONSUMER,
  TRANSACTIONAL_CONSUMER,
  auditPath,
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

async function createTopic(
  driver: Driver,
  path: string,
  consumers: readonly string[],
): Promise<void> {
  const client = driver.createClient(TopicServiceDefinition);
  try {
    const response = await client.createTopic(
      create(CreateTopicRequestSchema, {
        path,
        partitioningSettings: { minActivePartitions: 1n },
        consumers: consumers.map((name) => ({ name })),
      }),
    );
    const status = response.operation?.status;
    if (
      status !== StatusIds_StatusCode.SUCCESS &&
      status !== StatusIds_StatusCode.ALREADY_EXISTS
    ) {
      throw new Error(`CreateTopic ${path} failed with status ${status}.`);
    }
  } catch (error) {
    if (error instanceof Error && /already exists/i.test(error.message)) return;
    throw error;
  }
}

/** Создаёт оба топика и их consumer'ов; повторный запуск переиспользует их. */
export function provisionExampleTopic(): Promise<void> {
  return withDriver(async (driver) => {
    await createTopic(driver, notificationPath, [
      NOTIFICATION_CONSUMER,
      TRANSACTIONAL_CONSUMER,
      MANUAL_CONSUMER,
      BILLING_CONSUMER,
    ]);
    await createTopic(driver, auditPath, [BILLING_CONSUMER]);
  });
}

async function dropTopic(driver: Driver, path: string): Promise<void> {
  const client = driver.createClient(TopicServiceDefinition);
  try {
    await client.dropTopic(create(DropTopicRequestSchema, { path }));
  } catch {
    // Топик мог не создаться.
  }
}

/** Удаляет топики примера; сбой очистки не должен скрывать результат. */
export function dropExampleTopic(): Promise<void> {
  return withDriver(async (driver) => {
    await dropTopic(driver, notificationPath);
    await dropTopic(driver, auditPath);
  });
}
