/**
 * Определение топиков примера 07.
 *
 * Имена уникальны для запуска: пример создаёт топики сам и удаляет их в конце.
 * Пути абсолютные — от корня базы. У `notificationTopic` три consumer'а:
 * декларативный, транзакционный и ручной; `auditTopic` и `notificationTopic`
 * вместе читает один multi-topic consumer (см. billing.consumer.ts).
 */
import { defineTopic } from '@ycforge/ydb-orm';
import { buildYdbOptions } from '../shared/options.js';

export interface NotificationPayload {
  id: string;
  text: string;
}

export interface AuditPayload {
  id: string;
  action: string;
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
export const BILLING_CONSUMER = 'nest-billing-worker';

const database = databasePath(
  buildYdbOptions().endpoint ?? 'grpc://localhost:2136/local',
);

export const notificationPath = `${database}/nest_example_notifications_${RUN_ID}`;
export const auditPath = `${database}/nest_example_audit_${RUN_ID}`;

export const notificationTopic = defineTopic<NotificationPayload>({
  path: notificationPath,
});

export const auditTopic = defineTopic<AuditPayload>({ path: auditPath });
