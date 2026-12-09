/**
 * Пример 12: высокоуровневая работа с топиками YDB.
 *
 * Топики и consumers создаются этим примером через Topic service (в
 * приложении их обычно заводят CLI/Terraform/административным API). Имена
 * уникальны для запуска, поэтому пример можно повторять на одной базе.
 *
 * Показано:
 *  - defineTopic + типизированные publish/publishMany;
 *  - consume: handler, commit offset'а после handler'а, stop;
 *  - staged-публикация: таблица и топик в одной транзакции, commit и rollback;
 *  - типизированный publish({ trx }) откладывает сообщение до commit, а при
 *    rollback сообщение и строка откатываются вместе;
 *  - messageGroupId: партиционная близость и порядок внутри одного writer'а.
 *  - decode-aware DLQ: битый payload уходит в deadLetterInvalid, а не в
 *    вечный цикл перечитывания.
 */
import { create } from '@bufbuild/protobuf';
import type { Driver } from '@ydbjs/core';
import { StatusIds_StatusCode } from '@ydbjs/api/operation';
import { identifier } from '@ydbjs/query';
import {
  CreateTopicRequestSchema,
  DropTopicRequestSchema,
  TopicServiceDefinition,
} from '@ydbjs/api/topic';
import {
  defineTopic,
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTopics,
  YdbTransactionManager,
  type YdbConsumedMessage,
  type YdbInvalidMessage,
  type YdbStagedPublishResult,
} from '../../src/index.js';
import { buildYdbOptions } from '../shared/options.js';
import { connectToYdb } from '../shared/setup.js';

interface NewsEvent {
  id: string;
  title: string;
}

const CONSUMER = 'processor';
const RUN_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const NEWS_TABLE = `orm_topics_news_${RUN_ID}`;
const dbPath = databasePath(buildYdbOptions().endpoint);
const newsTopic = defineTopic<NewsEvent>({
  path: `${dbPath}/orm_example_news_${RUN_ID}`,
});

@YdbEntity(NEWS_TABLE)
class NewsEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  title!: string;
}

/** Путь базы из endpoint: `?database=` или pathname (`.../local`). */
function databasePath(endpoint: string): string {
  const url = new URL(endpoint);
  return (
    url.searchParams.get('database') ??
    (url.pathname !== '/' ? url.pathname : '/local')
  );
}

/** Идемпотентно создаёт топик с одним consumer'ом. */
async function ensureTopic(driver: Driver, path: string): Promise<void> {
  const client = driver.createClient(TopicServiceDefinition);
  try {
    const response = await client.createTopic(
      create(CreateTopicRequestSchema, {
        path,
        partitioningSettings: { minActivePartitions: 1n },
        consumers: [{ name: CONSUMER }],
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
    // Повторный запуск на той же базе: топик уже существует.
    if (error instanceof Error && /already exists/i.test(error.message)) return;
    throw error;
  }
}

/** Удаляет демо-топик; сбой очистки не должен скрывать результат примера. */
async function dropTopic(driver: Driver, path: string): Promise<void> {
  const client = driver.createClient(TopicServiceDefinition);
  try {
    await client.dropTopic(create(DropTopicRequestSchema, { path }));
  } catch {
    // Топик мог не создаться.
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out after ${timeoutMs} ms.`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Запускает high-level consumer, ждёт `expected` сообщений и останавливает
 * его. stop() вызывается снаружи handler'а: внутри был бы дедлок (handler
 * должен вернуться, чтобы loop дошёл до commit).
 */
async function consumeEvents(
  topics: YdbTopics,
  expected: number,
): Promise<YdbConsumedMessage<NewsEvent>[]> {
  const received: YdbConsumedMessage<NewsEvent>[] = [];
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const delivered = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  const handle = topics.consume(
    newsTopic,
    {
      consumer: CONSUMER,
      waitMs: 500,
      onError: (failure) => reject(failure.error),
    },
    (batch) => {
      received.push(...batch);
      if (received.length >= expected) resolve();
    },
  );

  try {
    await withTimeout(delivered, 10_000);
    return received;
  } finally {
    await handle.stop();
  }
}

/**
 * Проверяет декод-aware DLQ: битый payload не залипает в цикле перечитывания,
 * а уходит в dead-letter-хук; валидные сообщения той же порции обрабатываются,
 * и только после успеха обоих шагов батч коммитится.
 *
 * Возвращает битое сообщение, которое получил хук.
 */
async function consumePoisoned(topics: YdbTopics): Promise<YdbInvalidMessage> {
  // Сырой writer нужен, чтобы записать именно невалидные для jsonCodec байты.
  const writer = topics.raw.createWriter({
    topic: newsTopic.path,
    producer: 'poison-source',
  });
  try {
    writer.write(new Uint8Array([0xff, 0xfe]));
    await writer.flush();
  } finally {
    if ('close' in writer) await writer.close();
  }

  let resolveInvalid!: (invalid: YdbInvalidMessage) => void;
  const deadLettered = new Promise<YdbInvalidMessage>((resolve) => {
    resolveInvalid = resolve;
  });
  const handle = topics.consume(
    newsTopic,
    {
      consumer: CONSUMER,
      waitMs: 500,
      onInvalidMessage: 'dead-letter',
      // Хук выполняется до commit: ошибка здесь оставит батч незакоммиченным.
      deadLetterInvalid: (invalid) => resolveInvalid(invalid),
      onError: (failure) => {
        throw failure.error;
      },
    },
    () => {
      // Валидные сообщения этой порции обрабатываются как обычно.
    },
  );
  try {
    return await withTimeout(deadLettered, 10_000);
  } finally {
    await handle.stop();
  }
}

/**
 * Читает оставшиеся сообщения без commit: так проверяется, что rollback не
 * опубликовал событие. Offset consumer'а при этом не сдвигается.
 */
async function readRemaining(topics: YdbTopics): Promise<number> {
  const reader = topics.raw.createReader({
    topic: newsTopic.path,
    consumer: CONSUMER,
  });
  let count = 0;
  try {
    for await (const batch of reader.read({
      limit: 10,
      waitMs: 500,
      signal: AbortSignal.timeout(10_000),
    })) {
      count += batch.length;
    }
    return count;
  } finally {
    if ('close' in reader) await reader.close();
  }
}

async function main(): Promise<void> {
  const { driver, executor } = await connectToYdb([NewsEntity]);
  // Общий producer не нужен: для серии одноразовых publish auto-нумерация
  // по умолчанию корректна (см. раздел «producer и seqNo» в README).
  // Для replay-safe доставки задайте явные producer + seqNo.
  const topics = new YdbTopics(driver);
  const transactions = new YdbTransactionManager(executor);
  const createdIds: string[] = [];

  try {
    await ensureTopic(driver, newsTopic.path);

    // --- Высокоуровневая публикация: типизированные значения ---
    const first = await topics.publish(newsTopic, {
      id: 'evt-1',
      title: 'Первое событие',
    });
    await topics.publishMany(newsTopic, [
      { value: { id: 'evt-2', title: 'Второе событие' } },
    ]);
    console.log('Опубликовано (первая публикация):', first);

    // --- Consumer: handler -> commit offset'а ---
    const consumed = await consumeEvents(topics, 2);
    console.log(
      "Получено consumer'ом:",
      consumed.map((message) => message.value.title),
    );

    // --- Таблица + сообщение одним commit (staged-публикация) ---
    const row = new NewsEntity();
    row.title = 'Строка и событие в одной транзакции';
    let staged: YdbStagedPublishResult | undefined;
    await transactions.runInTransaction(
      async (trx) => {
        await NewsEntity.save(row, { trx });

        // publish() со { trx } откладывает сообщение в транзакционный
        // SDK-writer: commit опубликует его, rollback отбросит.
        staged = await topics.publish(
          newsTopic,
          { id: row.uuid, title: row.title },
          { trx },
        );
      },
      { idempotent: false },
    );
    createdIds.push(row.uuid);
    console.log('Staged-публикация:', staged);

    const [committed] = await consumeEvents(topics, 1);
    const stored = await NewsEntity.findOneBy({ uuid: row.uuid });
    console.log(
      'Commit: строка в таблице =',
      stored?.title,
      '| событие =',
      committed.value.title,
    );
    if (!stored) throw new Error('Строка не сохранилась после commit.');

    // --- Таблица + сообщение с намеренным rollback ---
    const rolledBack = new NewsEntity();
    rolledBack.title = 'Эта строка не должна сохраниться';
    let rollbackError: unknown;
    try {
      await transactions.runInTransaction(
        async (trx) => {
          await NewsEntity.save(rolledBack, { trx });
          await topics.publish(
            newsTopic,
            { id: rolledBack.uuid, title: rolledBack.title },
            { trx },
          );
          throw new Error('Намеренный rollback демонстрации');
        },
        { idempotent: false },
      );
    } catch (error) {
      rollbackError = error;
    }
    console.log(
      'Rollback завершился ошибкой:',
      rollbackError instanceof Error ? rollbackError.message : rollbackError,
    );

    // SDK откатывает транзакцию fire-and-forget: перед проверкой чтением
    // даём серверу применить rollback (та же рекомендация, что в e2e-тестах).
    await new Promise((resolve) => setTimeout(resolve, 500));
    const leakedRow = await NewsEntity.findOneBy({ uuid: rolledBack.uuid });
    const leakedMessages = await readRemaining(topics);
    console.log(
      'Rollback: строка =',
      leakedRow,
      '| сообщений в топике =',
      leakedMessages,
    );
    if (leakedRow) throw new Error('Rollback не отменил строку таблицы.');
    if (leakedMessages > 0)
      throw new Error('Rollback не отменил сообщение топика.');

    // --- Группа сообщений: affinity и порядок внутри одного writer'а ---
    // messageGroupId даёт партиционную близость. Порядок гарантирован только
    // внутри одного writer'а: одиночный publish() на каждый вызов его не даёт.
    const grouped = topics.writer(newsTopic, { messageGroupId: 'account-42' });
    try {
      grouped.write({ id: 'ordered-1', title: 'Порядок: шаг 1' });
      grouped.write({ id: 'ordered-2', title: 'Порядок: шаг 2' });
      await grouped.flush();
    } finally {
      await grouped.close();
    }

    const ordered = await consumeEvents(topics, 2);
    console.log(
      'Порядок в группе:',
      ordered.map((message) => message.value.title),
    );
    if (ordered[0]?.value.title !== 'Порядок: шаг 1')
      throw new Error('messageGroupId не сохранил порядок записи.');
    // --- DLQ: битый payload не зацикливает consumer ---
    const poisoned = await consumePoisoned(topics);
    console.log('DLQ-хук получил битое сообщение:', {
      phase: poisoned.phase,
      partitionId: poisoned.partitionId.toString(),
      offset: poisoned.offset.toString(),
      bytes: poisoned.payload.length,
      reason: String(poisoned.error),
    });
  } finally {
    try {
      for (const id of createdIds) {
        await NewsEntity.delete(id).catch(() => undefined);
      }
      await dropTopic(driver, newsTopic.path);
      try {
        await executor`DROP TABLE ${identifier(NEWS_TABLE)}`;
      } catch {
        // Таблица могла не создаться, если schema sync упал раньше.
      }
    } finally {
      try {
        await topics.close();
      } finally {
        driver.close();
      }
    }
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
