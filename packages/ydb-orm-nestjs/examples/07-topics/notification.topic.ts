/**
 * Определение топика примера 07.
 *
 * Имя уникально для запуска: пример создаёт топик сам и удаляет его в конце.
 * Путь абсолютный — от корня базы. У топика три consumer'а: декларативный,
 * транзакционный и ручной (escape hatch).
 */
import { defineTopic } from '@ycforge/ydb-orm';
import { buildYdbOptions } from '../shared/options.js';

export interface NotificationPayload {
  id: string;
  text: string;
}

const RUN_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

function databasePath(endpoint: string): string {
  const url = new URL(endpoint);
  return (
    url.searchParams.get('database') ??
    (url.pathname !== '/' ? url.pathname : '/local')
  );
}

/** Имена consumer'ов: у каждого свой offset. */
export const NOTIFICATION_CONSUMER = 'nest-worker';
export const TRANSACTIONAL_CONSUMER = 'nest-tx-worker';
export const MANUAL_CONSUMER = 'nest-manual-worker';

export const notificationPath = `${databasePath(
  buildYdbOptions().endpoint ?? 'grpc://localhost:2136/local',
)}/nest_example_notifications_${RUN_ID}`;

export const notificationTopic = defineTopic<NotificationPayload>({
  path: notificationPath,
});
