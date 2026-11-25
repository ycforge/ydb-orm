# Дизайн: высокоуровневый API топиков YDB

Дата: 2026-11-25
Статус: согласован (ревью Sol: Section 1–4 — YES, Overall APPROVE)
Область: `@ycforge/ydb-orm`, мажорный релиз

## 1. Цель

Дать ORM-уровневую абстракцию для работы с топиками YDB: типизированная публикация, чтение с кодеком и схемой, consumer-loop с предсказуемыми гарантиями, транзакционная обработка «таблица + offset + выходное сообщение» и тонкая интеграция с NestJS. `getNativeTransaction()` остаётся escape hatch, но перестаёт быть основным путём.

Сейчас `YdbTopics` — тонкая обёртка над `@ydbjs/topic`: пользователь сам кодирует байты (`TextEncoder` + `JSON.stringify`), сам разбирает `partitionSession`/`offset`, сам пишет цикл чтения и вручную коммитит. Транзакционная атомарность уже возможна, но API не выражает её удобно.

## 2. Объём

Входит:

- дескриптор топика `defineTopic` с кодеком и опциональной схемой;
- `publish` / `publishMany` / типизированный `writer`;
- `consume` (handler-based) и `subscribe` (async iterator);
- транзакционный consumer с собственным staging offset'ов;
- `topics.raw` для SDK-уровня;
- NestJS: `YdbTopicsModule.forFeature` + `@OnYdbTopic`, единый bootstrap-владелец;
- статистика, фазы ошибок, graceful shutdown;
- миграция и тест-план.

Не входит:

- создание/настройка/удаление топиков и consumer'ов;
- NestJS microservices transport (`@MessagePattern`/`ClientProxy`, reply-протокол);
- dead-letter topic как встроенная функция;
- метрики лага и backend метрик;
- per-partition concurrency;
- schema evolution/версионирование сообщений.

## 3. Термины

- **Партиция** — независимая часть топика; порядок гарантирован только внутри партиции.
- **Consumer** — имя группы, прогресс хранится на сервере для пары «топик + consumer».
- **Сессия партиции** — временное назначение партиции читателю; при reconnect/перераспределении создаётся новая сессия с новым ID.
- **Offset** — номер сообщения в партиции.
- **Staging** — включение сдвига offset'ов в текущую транзакцию через `UpdateOffsetsInTransaction`; применяется только при коммите транзакции.
- **Батч** — порция сообщений, выданная reader'ом за один `read()`; единица коммита.

## 4. Публичный API (ядро)

### 4.1 Дескриптор топика

```ts
interface YdbTopicCodec<T> {
  readonly contentType: string;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array): T;
}

interface YdbTopicDefinition<T> {
  readonly path: string;
  readonly codec: YdbTopicCodec<T>;
  readonly schema?: StandardSchemaV1<T>;
}

function defineTopic<T>(options: {
  path: string;
  codec?: YdbTopicCodec<T>; // нет кодека — JSON
  schema?: StandardSchemaV1<T>;
}): YdbTopicDefinition<T>;

function jsonCodec<T>(): YdbTopicCodec<T>;
function textCodec(): YdbTopicCodec<string>;
function bytesCodec(): YdbTopicCodec<Uint8Array>;
```

Правила:

- `schema` — **валидатор wire-value**, а не трансформация. Он проверяет логическое значение при публикации и декодированное значение при чтении. Трансформации (например, `string -> number`) не поддерживаются — для них нужен свой codec.
- Схема обязана быть синхронной. Если `validate` вернул `Promise`, бросается `AsynchronousSchemaError` на каждом вызове; это ошибка конфигурации, а не skippable poison.
- `contentType` — заголовок формата. При публикации записывается в `metadata['content-type']` (UTF-8 байты), если не переопределён явным `metadata` того же ключа; при чтении доступен в `YdbConsumedMessage.metadata['content-type']`. Это не SDK-кодек сжатия.

### 4.2 Публикация

```ts
type YdbSequencing = 'auto' | 'manual';

type YdbWriteExtra = {
  seqNo?: bigint;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
};

type YdbPublishStatus = 'written' | 'skipped' | 'staged' | 'indeterminate';
// ORM -> SDK ack mapping:
//   written      = SDK 'written' (plain-запись подтверждена)
//   staged       = SDK 'writtenInTx' (staging в транзакции)
//   skipped      = SDK 'skipped' (сервер пропустил; причина не раскрывается)
//   indeterminate = пропущенный/неожиданный ack либо 'skipped' в транзакции

interface YdbPublishResult {
  readonly seqNo: bigint;
  readonly status: YdbPublishStatus;
}

interface YdbPublishAggregate {
  readonly acknowledged: number; // written/staged
  readonly skipped: number;
  readonly indeterminate: number; // никогда не success
}

interface YdbWriteTicket {
  readonly seqNo: bigint; // провизорный; SDK может перенумеровать буфер
}

type YdbPublishOptionsBase = {
  trx?: YdbExecutor;
  producer?: string;
  metadata?: Record<string, Uint8Array | string>;
  createdAt?: Date;
};

type YdbAutoEntry<T> = { value: T } & Omit<YdbWriteExtra, 'seqNo'> & {
    seqNo?: never;
  };
type YdbManualEntry<T> = { value: T } & YdbWriteExtra & { seqNo: bigint };

type YdbWriterOptionsBase = {
  producer?: string;
  maxBufferBytes?: bigint;
  flushIntervalMs?: number;
  sequencing?: YdbSequencing; // по умолчанию 'auto'
};
type YdbWriterOptionsPlain = YdbWriterOptionsBase & { trx?: never };
type YdbWriterOptionsTx = YdbWriterOptionsBase & { trx: YdbExecutor };

type YdbFlushResult<M extends YdbSequencing> = M extends 'manual'
  ? readonly YdbPublishResult[]
  : YdbPublishAggregate;

interface YdbPlainWriter<T, M extends YdbSequencing> extends AsyncDisposable {
  write(value: T, extra?: YdbWriteExtra): YdbWriteTicket;
  flush(signal?: AbortSignal): Promise<YdbFlushResult<M>>;
  close(signal?: AbortSignal): Promise<void>;
}

interface YdbTxWriter<T, M extends YdbSequencing> {
  write(value: T, extra?: YdbWriteExtra): YdbWriteTicket;
  flush(signal?: AbortSignal): Promise<YdbFlushResult<M>>;
  // close() нет: ресурс принадлежит SDK и живёт до конца попытки
}
```

```ts
class YdbTopics {
  constructor(
    driver: Driver,
    options?: {
      producer?: string;
      transactions?: YdbTransactionManager;
      /** Имя конфигурации; в standalone по умолчанию 'default', в Nest — имя соединения. */
      connectionName?: string;
    },
  );

  readonly raw: YdbTopicSdkFacade;

  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options: YdbPublishOptionsBase & { seqNo: bigint },
  ): Promise<YdbPublishResult>;

  publish<T>(
    topic: YdbTopicDefinition<T>,
    value: T,
    options?: YdbPublishOptionsBase & { seqNo?: never },
  ): Promise<YdbPublishAggregate>;

  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbManualEntry<T>[],
    options: YdbPublishOptionsBase & { sequencing: 'manual' },
  ): Promise<readonly YdbPublishResult[]>;

  publishMany<T>(
    topic: YdbTopicDefinition<T>,
    entries: readonly YdbAutoEntry<T>[],
    options?: YdbPublishOptionsBase & { sequencing?: 'auto' },
  ): Promise<YdbPublishAggregate>;

  writer<T>(
    topic: YdbTopicDefinition<T>,
    options?: YdbWriterOptionsPlain & { sequencing?: 'auto' },
  ): YdbPlainWriter<T, 'auto'>;

  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsPlain & { sequencing: 'manual' },
  ): YdbPlainWriter<T, 'manual'>;

  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsTx & { sequencing?: 'auto' },
  ): YdbTxWriter<T, 'auto'>;

  writer<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbWriterOptionsTx & { sequencing: 'manual' },
  ): YdbTxWriter<T, 'manual'>;

  consume<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbConsumeOptionsPlain,
    handler: (
      batch: readonly YdbConsumedMessage<T>[],
      ctx: YdbConsumeContext,
    ) => void | Promise<void>,
  ): YdbConsumerHandle;

  consume<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbConsumeOptionsTx,
    handler: (
      batch: readonly YdbConsumedMessage<T>[],
      ctx: YdbTransactionalConsumeContext,
    ) => void | Promise<void>,
  ): YdbConsumerHandle;

  subscribe<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbSubscribeOptionsPlain,
  ): AsyncIterable<YdbSubscriptionBatch<T>>;

  subscribe<T>(
    topic: YdbTopicDefinition<T>,
    options: YdbSubscribeOptionsTx,
  ): AsyncIterable<YdbSubscriptionBatchTx<T>>;
  close(): Promise<void>;
}
```

Правила публикации:

- **Режим секвенирования явный.** Для `publishMany` — опция `sequencing`; для writer — режим фиксируется при создании; для одиночного `publish` наличие `seqNo` означает ручной режим.
- **Ручной режим:** каждый элемент задаёт `seqNo`; результаты — по элементам, коррелируются по этому `seqNo`. Повторное использование `seqNo`, пока ack не получен для того же producer, отклоняется синхронно (`DuplicateSequenceNumberError`); реестр — на клиент/producer.
- **Авто-режим:** `seqNo` запрещён; SDK может перенумеровывать буфер, поэтому результат — только агрегат. `ticket.seqNo` провизорный и не ключ корреляции.
- **Пустой батч:** manual → `[]`; auto → `{ acknowledged: 0, skipped: 0, indeterminate: 0 }`. Для writer flush без записей — по режиму создания. I/O не выполняется.
- **Смешанный режим** — типовая ошибка и `MixedSequencingError` в рантайме.
- **`skipped`** — сервер пропустил запись; причина в 6.1.4 наружу не отдаётся. В plain это `skipped` (не `deduplicated`), в транзакции — `indeterminate`, и commit отменяется. `writtenInTx` — единственное доказательство staging; `written` — доказательство plain-записи.
- **Результаты `writer.flush()`** для tx-writer содержат только `staged` (из `writtenInTx`) и `indeterminate` (из `skipped`/пропущенного/неожиданного ack); `written` в tx-режиме не выдаётся.
- **Sticky failure.** Любой `skipped` в tx, отсутствующий или неожиданный ack навсегда помечает writer попытки как failed. Precommit-хук флашит все поставленные записи (включая ни разу не флашенные) и накладывает вето на commit при failed/неподтверждённых записях (`PublishAcknowledgementError`), даже если приложение проглотило предыдущую ошибку.
- **Ошибка подтверждения:**
  ```ts
  class PublishAcknowledgementError extends Error {
    readonly aggregate?: YdbPublishAggregate;
    readonly results?: readonly YdbPublishResult[];
  }
  ```
  `flush()`/`close()` реджектят при `indeterminate`/пропущенном ack и несут агрегат (auto) либо по-элементные результаты (manual). Успешный возврат никогда не содержит `indeterminate`.
- **Producer:** per-call > клиентский default; per-topic producer отсутствует.
- **Метаданные:** `options.metadata` — база для всего вызова/флаша; `metadata` элемента (или аргумента `write`) накладывается поверх, побеждает по ключу. `createdAt` элемента переопределяет `options.createdAt`; `seqNo` из опций вызова не применяется к элементам `publishMany`.
- **`writer.close(signal?)`:** сначала флашит все поставленные записи, затем закрывает ресурс; при `indeterminate`/пропущенном ack реджектит `PublishAcknowledgementError`; идемпотентен (повторный вызов — no-op после завершения).
- **Транзакционная проверка:** `trx` должен быть живым, `serializableReadWrite`, принадлежать тому же driver, не быть закрытым и не конфликтовать с текущей активной транзакцией (`InvalidTransactionError`). Инжектированный `YdbTransactionManager` проверяется при создании `YdbTopics` (`TransactionManagerDriverMismatch`); менеджер публикует идентичность своего driver.
  - Для проверки изоляции `YdbNativeTransaction` расширяется полем `readonly isolation: YdbIsolationLevel`: `createExecutor()` уже знает уровень и заполняет его при биндинге; `@ydbjs/query` настройки после `beginTransaction` не сохраняет. Executor без нативного биндинга отвергается как «не активная транзакция».
  - Если `trx` не является executor'ом из `createExecutor()` (нет биндинга) — `InvalidTransactionError` до записи.
- **`writer()` без `trx`** никогда не присоединяется к ambient: это всегда plain-writer, и вызов внутри активной транзакции — ошибка. Plain-writer запоминает транзакционный контекст при создании; `write()` внутри другого контекста — `TransactionEscapeError`. `publish`/`publishMany` могут присоединяться к ambient только при включённом ambient и отсутствии `trx`; в не-ambient активной транзакции без `trx` — ошибка.

### 4.3 Сообщение и контекст

```ts
type YdbConsumedMessage<T> = {
  readonly value: T;
  readonly topicPath: string;
  readonly partitionId: bigint;
  readonly offset: bigint;
  readonly producer: string;
  readonly seqNo: bigint;
  readonly createdAt?: Date;
  readonly metadata: Readonly<Record<string, Uint8Array>>;
  /** `${topicPath}:${partitionId}:${offset}`; уникален в пределах одной БД и incarnation топика */
  readonly messageId: string;
};

type YdbConsumeContext = {
  connectionName: string;
  topicPath: string;
  consumer: string;
  attempt: number;
  signal: AbortSignal;
};

type YdbTransactionalConsumeContext = YdbConsumeContext & { trx: YdbExecutor };

type YdbConsumeHandler<T, C> = (
  batch: readonly YdbConsumedMessage<T>[],
  ctx: C,
) => void | Promise<void>;
```

- `partitionId` — `bigint`, как в SDK.
- `connectionName` в контексте берётся из `YdbTopics.options.connectionName`: в standalone по умолчанию `'default'`, в Nest — имя конфигурации, к которой привязан воркер. Отдельного DI-значения не требуется.
- `messageId` не глобально уникален между именованными конфигурациями/пересозданием топика — это документируется.
- Отсутствие координат (нет offset или мертвая сессия на моменте выдачи) — `invalid-coordinates` до вызова handler'а, без подтверждения.

### 4.4 Consumer

```ts
interface YdbConsumeOptionsBase {
  consumer: string;
  batchSize?: number; // default 1
  waitMs?: number; // default 1000; для transaction: true — 5000
  signal?: AbortSignal;
  onInvalidMessage?: 'throw' | 'skip'; // default 'throw'
  onError?: (failure: YdbConsumerFailure) => void; // только уведомление
  readerOptions?: {
    from?: Date | number; // начальная точка чтения (timestamp)
    maxLag?: number; // миллисекунды; 0 — не ограничивать
    partitionIds?: bigint[];
  };
}

interface YdbConsumeOptionsPlain extends YdbConsumeOptionsBase {
  transaction?: false;
  retry?: never;
}

interface YdbConsumeOptionsTx extends YdbConsumeOptionsBase {
  transaction: true;
  retry?: { maxAttempts: number }; // default 1
  transactionDeadlineMs?: number; // глобальный дедлайн попытки
}

interface YdbConsumerHandle {
  readonly started: Promise<void>; // цикл готов выдать первый read
  readonly done: Promise<void>; // resolve при stop(), reject при терминальном сбое
  stop(options?: {
    mode?: 'drain' | 'abort';
    timeoutMs?: number;
  }): Promise<void>;
  readonly stats: Readonly<YdbConsumerStats>;
}

interface YdbConsumerStats {
  state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  batches: number;
  messages: number;
  deduplicated: number;
  skipped: number;
  observerErrors: number;
  failures: number;
  lastSuccessAt?: Date;
  lastFailure?: YdbConsumerFailure;
}

interface YdbConsumerFailure {
  phase:
    | 'read'
    | 'decode'
    | 'validate'
    | 'handler'
    | 'offset-staging'
    | 'commit'
    | 'cleanup';
  error: unknown;
  connectionName: string;
  topicPath: string;
  consumer: string;
  attempt: number;
  offsets?: ReadonlyArray<{
    topicPath: string;
    partitionId: bigint;
    first: bigint;
    last: bigint;
  }>;
  commitCertainty?: 'not-applied' | 'applied' | 'unknown';
}
```

`consume` перегружается: с `transaction: true` контекст содержит обязательный `trx`, с `transaction?: false` — не содержит. `transaction: true` требует `YdbTopics.options.transactions`, иначе старт реджектится `MissingTransactionManager`. `ambient` в consume отсутствует: транзакция передаётся явно через `ctx.trx`.

### 4.5 Подписка

```ts
interface YdbSubscribeOptionsBase extends Omit<
  YdbConsumeOptionsBase,
  'onError'
> {
  settlementTimeoutMs?: number; // default 30_000
  subscriptionIdleTimeoutMs?: number; // default 300_000; 0 — отключить idle-cleanup
}
interface YdbSubscribeOptionsPlain extends YdbSubscribeOptionsBase {
  transaction?: false;
}
interface YdbSubscribeOptionsTx extends YdbSubscribeOptionsBase {
  transaction: true;
  transactionDeadlineMs?: number;
}

interface YdbSubscriptionBatch<T> {
  readonly messages: readonly YdbConsumedMessage<T>[];
  commit(): Promise<void>;
  rollback(): Promise<void>; // завершает итерацию
}
type YdbSubscriptionBatchTx<T> = YdbSubscriptionBatch<T> & {
  readonly trx: YdbExecutor;
};
```

Подписка не использует ambient: итератор выдаёт батчи вне транзакционного контекста вызывающего, транзакция — явно в `batch.trx`. `commit()` ждёт подтверждения **всех** партиционных сессий батча; ошибка — `SubscriptionCommitError` с per-group исходами. `rollback()` завершает итерацию. `break`/исключение вызывает `return()` и откат. Автоматических ретраев у подписки нет: ошибка commit/rollback завершает итерацию; повтор — решение вызывающего (новый `subscribe` или `consume` с opt-in `retry`).

### 4.6 SDK-уровень

`topics.raw` — единственный путь к `createReader`/`createWriter`. Эти операции вне гарантий high-level API (fail-closed reader, producer ownership). `getNativeTransaction()` остаётся escape hatch для узких сценариев.

## 5. Семантика

### 5.1 Plain-режим

1. `read()` выдаёт батч (массив сообщений) или пустой массив (idle).
2. Handler вызывается один раз на батч.
3. После успешного handler'а сообщения группируются **по одной partition session на вызов** `reader.commit(group)`; дедупликация и сортировка по offset внутри группы.
4. Исход каждой группы: `confirmed`, `not-applied`, `unknown`. Группы, до которых не дошли, — `not-applied`. При первом не-`confirmed` цикл останавливается; в ошибке/статистике перечисляются все исходы. Нельзя утверждать «ничего не подтверждено», если часть групп подтвердилась.
5. Пустой указатель SDK — idle: handler не вызывается, commit не делается.
6. Нормальное завершение ограниченного итератора чтения отличается от EOF потока: consumer использует неограниченный цикл; пустой yield — idle, возврат генератора без явного лимита — `stream-eof` (терминальная ошибка).

### 5.2 Транзакционный режим

1. Одна транзакция на батч; tx-reader создаётся внутри попытки; читаем один раз.
2. **Свой staging:** сразу после чтения reader закрывается (его `readOffsets` очищаются, SDK-хук становится no-op). В `tx.onCommit` ORM сам отправляет `UpdateOffsetsInTransaction`:
   - identity транзакции (`sessionId` + `transactionId`) из нативной транзакции;
   - consumer;
   - topic path, `partitionId`, точные непрерывные диапазоны `[first, last+1)`; при дырках — несколько диапазонов, без моста;
   - запрос выполняется с сигналом попытки;
   - положительное подтверждение — `operation.ready !== false` и `status === SUCCESS`; иначе commit отменяется.
3. **Диапазоны и курсор:**
   - сессии отслеживаются локально; если одна логическая партиция представлена несколькими сессиями, стейджатся оба диапазона; пересечение/регресс — отказ батча;
   - доверенный нижний курсор — `partitionSession.partitionCommittedOffset` и `partitionOffsets.start`; первый выданный offset не ниже `max(committed, start)`;
   - начальный скачок выше `committed` допустим только при объяснении retention (`partitionOffsets.start`), явным `readerOptions.from` или `maxLag`; иначе — `cursor-jump`, батч отвергается;
   - дубликаты и нарушение порядка — отказ;
   - потреблённые, но пропущенные (`onInvalidMessage: 'skip'`) сообщения входят в диапазон.
4. **Одна эффектная попытка.** Consumer никогда не вызывает `executor.transaction()` напрямую: он использует `YdbTransactionManager.runInTransaction(fn, { singleAttempt: true, ... })`. Менеджер оборачивает callback, precommit-хуки и staging общим once-only gate:
   - повторный вход — `SdkRetrySupersededError` (внутренний маркер `transaction/`, из корня пакета не экспортируется; публично — структурно) до любых эффектов;
   - первая ошибка (фаза + причина) фиксируется до cleanup и становится итоговой, если SDK пытался сделать ещё цикл;
   - SDK-ретраи до callback (session acquisition, `BeginTransaction`) разрешены и безэффектны; это не replay consumer'а;
   - replay инициирует только consumer coordinator; каждый replay переоткрывает reader и может выдать другой батч.
   - `singleAttempt` — новая опция `RunInTransactionOptions`; при ней менеджер также гасит SDK-ретраи транзакции (не только маркером callback'а) и сохраняет первую ошибку. Вне consumer'а опция доступна как обычная, но не является дефолтом.
   - Маппинг опций consumer'а: `runInTransaction` всегда вызывается с `singleAttempt: true` и **без** `retry`/`idempotent`; `transactionDeadlineMs` превращается в глобальный `AbortSignal.timeout(...)` (дедлайн попытки), а не в `timeout` менеджера. Комбинация `singleAttempt: true` + `idempotent: true` — ошибка валидации `InvalidTransactionOptionsError`. ORM-level replay тела в этом режиме невозможен; replay делает только consumer-loop.
5. **Классификация коммита** (по убыванию приоритета):
   1. положительное доказательство: успешный ответ commit или `tx.onClose(true)` → `committed`; ошибка cleanup после этого исход не меняет;
   2. доказанное неприменение: staging не отправлен/упал; либо `CommitError` с документированным статусом, гарантирующим отсутствие коммита (`ABORTED`, `BAD_SESSION`, `SESSION_BUSY`, `NOT_FOUND`, `PRECONDITION_FAILED`; список проверяется на реальной YDB) → `not-applied`;
   3. иначе (staging SUCCESS без положительного/отрицательного доказательства, транспорт, таймаут, `onClose(false)` после staging) → `commit-unknown`.
      `onClose(false)` сам по себе **не** означает `not-applied`. Ретрай — только для `not-applied` с retryable-статусом и opt-in `retry`; handler/валидация терминальны даже при retryable-статусе. `commit-unknown` терминален, без replay. `committed` + ошибка cleanup — отдельный `committed-cleanup-error`, offset остаётся продвинутым, replay нет.
6. **Sealing.** Состояние попытки `open → sealing → sealed`. `sealing` ставится синхронно до любого drain; все допущенные writer'ы/publish зарегистрированы в момент допуска. После sealing новые `write()`/`publish()`/`publishMany()`/записи сущностей через ORM бросают `TransactionSealedError`. Перед staging менеджер флашит все отслеживаемые writer'ы под дедлайном; зависшая работа — провал попытки до staging.
   - Sealing существует **только для транзакций, которыми владеет consumer** (попытка `singleAttempt`). Обычные пользовательские транзакции и ambient не запечатываются.
   - Состояние хранится в контексте попытки (`transaction-context`/attempt context) и привязано к идентичности executor'а.
   - Enforcement — только на входных точках **записи сущностей** (persistence: `save`/`insertMany`/`updateBy`/`deleteBy`; relations-записи): проверка выполняется до построения SQL и бросает `TransactionSealedError`. READ/SELECT никогда не блокируются — `executeYdbQuery` не различает чтение и запись и не используется как guard.
   - Внутренние staging/finalization-запросы consumer'а освобождены от проверки, чтобы попытка не запечатала сама себя.
   - Вне запечатанной попытки проверка — no-op.
7. **Idle:** пустой read → откат (без коммита) и backoff; tx `waitMs` по умолчанию 5 с, backoff до 10 с после серии пустых, сброс при данных.
8. **Дедупликация handler-входа** по `(partitionId, offset)`.

### 5.3 Общие правила

- Handler бросил → остановка, offset не коммитится, транзакция откатывается; внешние эффекты plain-режима могут повториться.
- Битое сообщение: `throw` по умолчанию (до handler'а, без подтверждения); `skip` фильтрует битые, обрабатывает валидных соседей и подтверждает **исходный** батч; все битые → handler не вызывается, батч подтверждается. Счётчик skip увеличивается только после подтверждения.
- `started` — готовность локального цикла выдать первый read (не назначение партиции и не первое сообщение). Ошибка старта реджектит и `started`, и `done`.
- Обработчики регистрируются в координаторе для cleanup **до** `await started`.
- `stop()`: закрывает приём, отменяет idle-read; `drain` по умолчанию 30 с (дождаться батча и коммита); `abort` эскалирует, сигналит handler/транзакцию и огораживает staging до dispatch; повторные `stop()` разделяют завершение. Некооперативный JS-handler не убить: на дедлайне shutdown завершается ошибкой, поздний результат фенсится; «успешный drain» не объявляется.
- Порядок закрытия: consumers → топик-ресурсы → ORM scope/claims → driver.
- **Подписка:** single-flight; на каждый незавершённый батч — `settlementTimeoutMs`; commit/rollback/expiry/stop проходят через одну точку решения (первое решение выигрывает, остальные — no-op/fenced); `batch.trx` и все полученные из него writer'ы/запросы блокируются (fence) в момент решения. Cleanup: `return()`/`Symbol.asyncDispose`, coordinator shutdown и `subscriptionIdleTimeoutMs` — при отсутствии активности. Idle-timeout cleanup **обещается**; не обещается только автоматическая финализация при сборке мусора (GC) без `return()`/dispose.
- **Ошибка observer'а:** исключение из `onError` перехватывается, увеличивает `stats.observerErrors` и не меняет исход обработки/коммита; вложенная ошибка observer'а не маскирует исходную.
- **Idle-expiry подписки** использует тот же классификатор: нет dispatch → `not-applied` (plain — per-group), staging без доказательств → `commit-unknown`, положительное подтверждение → `committed`; expiry не ретраит.
- **Граница exactly-once:** записи YDB в той же транзакции + staged offset. Внешние эффекты (HTTP, email) требуют outbox/идемпотентности.
- **Статистика** локальная: original/deduplicated/skipped, `observerErrors`, per-group исходы, фазы, последние успех/ошибка; лаг не считается.

## 6. NestJS

- `YdbTopics` — DI-провайдер (как сейчас, включая именованные конфигурации `getTopicsToken(name)`).
- Единый application-wide bootstrap-реестр владельцев соединений:
  - владелец регистрируется **до** любого async-старта;
  - при первом сбое выставляется общий `failed`, закрывается приём новых владельцев/воркеров;
  - всем in-flight владельцам отправляется abort; их startup-промисы джойнятся; ресурсы освобождаются в обратном порядке;
  - исходная ошибка сохраняется как итоговая, ошибки cleanup прикладываются как `cause`/`AggregateError` и не заменяют её.
  - Для каждого соединения порядок: schema sync (если включён) → readiness → старт воркеров → регистрация. `sync: false` резолвит readiness сразу; сбой sync реджектит.
- `YdbTopicsModule.forFeature([Worker...], connectionName?)` — явная регистрация, без сканирования. Владение ключуется конкретным экземпляром dynamic-модуля, не классом.
- `@OnYdbTopic(topic, options)` на методе; options = опции consume + `connection?`.
- Валидация scope:
  - ровно один instance wrapper с metatype воркера в этом dynamic-модуле; дубликат — ошибка старта;
  - `isDependencyTreeStatic()` должен быть `true`;
  - явный отказ `Scope.TRANSIENT`/`Scope.REQUEST` для корня;
  - контракт сужен: транзитивные transient-зависимости покрываются настолько, насколько их отражает `isDependencyTreeStatic()`; ограничение документируется.
- Старт: `started` ожидается для каждого воркера, `done` супервизится. Терминальный сбой логируется с фазой/координатами, помечает health degraded. `onTerminalFailure: 'shutdown'` — application-wide once-only запрос shutdown, обрабатываемый реестром; не inline `app.close()` из падающего воркера.
- Установка signal-хуков отдельная; требуется `app.enableShutdownHooks()`.

## 7. Стратегия по SDK

- Пин: `@ydbjs/topic@6.1.4`, `@ydbjs/query@6.3.0`, `@ydbjs/retry@6.3.0`.
- В 6.1.4 reader имеет дефекты: очистка `readOffsets` на reconnect/teardown, общий `resolve` в plain-commit, внутренние ретраи стрима. Поэтому tx-consumer использует собственный staging (раздел 5.2).
- В 7.0 (release PR #636, `@ydbjs/topic@7.0.0`) reader переписан: offset'ы ключуются по «топик+партиция», grow-only, коммиты по high-water mark, fail-closed staging. После выхода и проверки реальным набором тестов:
  - обновить весь набор `@ydbjs/*` мажорно;
  - удалить собственный staging и guard;
  - повторить release-gating тесты на точной сборке 7.0.
- Публичная библиотека не тянет git-зависимость, форк, `overrides` или vendoring.
- Если точная сборка 7.0 не проходит gate — сохраняем собственный staging (известно-рабочий путь) или откладываем апгрейд; откат к нетранзакционным коммитам не допускается.

## 8. Producer и дедупликация

- Локальная эксклюзивность в процессе на проверенный dedup-namespace: один активный writer/tx-владелец на producer; второй — отказ `ProducerOwnershipError` до settlement. Владение держится до завершения попытки (commit/rollback), не только до flush.
- `publish`/`publishMany` берут владение на время вызова: с первой записи до подтверждения/закрытия writer'а. Два одновременных вызова с одним и тем же явным `producer` не сериализуются — второй получает `ProducerOwnershipError` детерминированно.
- Если `producer` не задан ни в вызове, ни в клиенте — SDK генерирует случайный producer на writer; владение и dedup не гарантируются, это документируется.
- Межпроцессная эксклюзивность — требование деплоя, не гарантия ORM.
- После `commit-unknown` ключ producer'а карантинится **на время жизни процесса**; рестарт/передача требуют ротации producer'а или ручной сверки. Персистентного карантина нет и он не обещается.
- Авто-seqNo не защищает от дублей после reconnect (SDK может перенумеровать уже отправленную запись при потере ack).
- Ручной `seqNo` даёт более сильную гарантию только после проверки на реальной YDB: dedup-скоуп сервера и поведение `lastSeqNo` после rollback. Если проверка не проходит — контракт сужается до «duplicates possible», автоматическая dedup-гарантия не предлагается.

## 9. Матрица отказов

| Событие                                | Поведение                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------- |
| Handler бросил посреди батча           | stop; нет подтверждения; tx rollback                                             |
| Битые байты/схема                      | `throw` по умолчанию; `skip` подтверждает исходный батч                          |
| Сессия партиции потеряна после чтения  | точные диапазоны не стейджатся; commit отменяется; redelivery                    |
| Staging non-SUCCESS                    | `not-applied`; commit не отправлен; ретрай только при opt-in и retryable-статусе |
| `onClose(false)` после staging SUCCESS | `commit-unknown`; без replay                                                     |
| Потерян ответ commit после применения  | `commit-unknown`; без replay                                                     |
| `committed` + ошибка cleanup           | `committed-cleanup-error`; offset продвинут; без replay                          |
| ABORTED/INTERNAL/RESOURCE_EXHAUSTED    | SDK-ретраи подавлены; consumer решает по доказательствам                         |
| SIGTERM во время handler               | drain до дедлайна, затем abort/fence                                             |
| Падение после handler до commit        | offset не сдвинут; tx-записи не сохраняются                                      |
| Poison после попыток                   | терминальный отказ с координатами; ручной разбор                                 |
| Пустой read                            | idle; tx откатывается с backoff                                                  |
| Брошенная подписка                     | `return()`/dispose/coordinator/idle-timeout; без обещания GC-финализации         |

## 10. Инварианты и гарантии

1. Handler выполняется не более одного раза на эффектную попытку; повторный вход блокируется до эффектов.
2. В plain-режиме батч считается подтверждённым только когда подтверждены все партиционные сессии; частичное подтверждение отражается в исходах и не выдаётся за полный успех.
3. В tx-режиме offset'ы попадают в транзакцию только через собственный staging; положительное подтверждение — единственное основание считать staging успешным.
4. `commit-unknown` никогда не ретраится; `committed` не откатывается cleanup-ошибкой.
5. Внешние эффекты не входят в атомарность YDB.
6. Порядок гарантирован только внутри партиции.
7. Никаких бесконечных автоматических ретраев handler'а: только opt-in и только по доказанному non-commit.

## 11. Допущения и release-gates

Проверяются на реальной YDB до выпуска tx-режима и повторяются на точной сборке 7.0:

1. Сервер принимает `UpdateOffsetsInTransaction` после закрытия read-потока (операция адресуется транзакции).
2. Поведение диапазонов: дырки, начальные скачки, retention; корректность `partitionOffsets.start`.
3. Атомарность offset + таблица + выходное сообщение.
4. Abort на границе commit'а и классификация статусов `CommitError` (список `not-applied`).
5. Потерянный ответ commit после применения (должен дать `commit-unknown`, не replay).
6. `committed` + cleanup failure (offset остаётся продвинутым).
7. Dedup-скоуп сервера и `lastSeqNo` после rollback (для контракта ручного `seqNo`).
8. Счётчики вызовов handler'а во всех сценариях.
9. Бросок внутри `tx.onCommit` отменяет коммит: `@ydbjs/query` выполняет commit-хуки через `Promise.all` до `commitTransaction`, reject уводит в rollback. Это контракт, на котором держится собственный staging, и он пинится тестом.
10. `singleAttempt` действительно не даёт SDK повторно войти в callback/хуки и сохраняет первую ошибку (проверяется на `@ydbjs/query@6.3.0`).

Если gate не проходит: tx-режим не выпускается; при провале 7.0 — сохраняется собственный staging либо откладывается апгрейд.

## 12. Тест-план

**Unit:** типы/оверлоады (включая пустые батчи и режимы writer'а), валидация опций, `DuplicateSequenceNumberError`, `MixedSequencingError`, `ProducerOwnershipError`, `TransactionSealedError`, `AsynchronousSchemaError`, `InvalidTransactionOptionsError` (`singleAttempt` + `idempotent`), гонки старт/стоп, skip-all, ошибка observer'а, позднее завершение handler'а, fence, классификатор commit-исходов, round-trip `content-type` в metadata.

**Scripted executor + fake reader:** порядок read → handler → staging → commit, rollback, ограниченное число эффектных попыток, подавление SDK-транзакционных ретраев и сохранение первой ошибки, изменённый батч при replay, stop при unknown, изоляция именованных соединений, порядок закрытия, подписка: settlement/idle-expiry, конкурирующие commit/rollback/expiry.

**Real YDB e2e:** атомарный commit/rollback входа+таблицы+выхода; poison + валидный сосед; принудительный ABORTED; перераспределение партиции; отмена idle-read; SIGTERM посреди батча; staging после закрытия reader'а; дырки/скачки курсора; потерянный commit-ответ; `committed` + cleanup; перезапуск с тем же consumer и сверка durable offset'ов с эффектами; счётчики handler'ов.

**Assertions по исходам:**

- post-handler definitively non-applied при выключенных ретраях → handler один раз, автоматического replay нет, отдельно запущенный consumer видит батч;
- `commit-unknown` → нет replay и **не требуется** redelivery (сервер мог закоммитить);
- `committed-cleanup-error` → offset остаётся продвинутым;
- opt-in replay тестируется отдельно.

## 13. Этапы реализации

1. Ядро: `defineTopic`, кодеки, `publish`/`publishMany`, `writer`, `topics.raw`, статистика/ошибки.
2. Plain consumer: per-session commit, исходы, invalid-message, stop/shutdown.
3. Tx consumer: собственный staging, эффектная одна попытка, классификатор commit'а, sealed-состояние, дедупликация, idle/backoff; прогон real-server gate.
4. Подписка: single-flight, settlement/idle-expiry, fence.
5. NestJS: `YdbTopicsModule.forFeature`, `@OnYdbTopic`, application-wide bootstrap-реестр, scope-валидация, терминальный сбой.
6. Документация, примеры, миграционный гайд.
7. Переход на 7.0 и удаление собственного staging (после gate).

DLT, метрики лага и per-partition concurrency — отдельными спеками.

Этапы 1–2 и 3–4 оформляются отдельными планами реализации (этот документ — общий дизайн), чтобы не смешивать независимые подсистемы в одном плане.

## 14. Миграция и ломающие изменения

- `YdbTopics.createReader`/`createWriter` → `topics.raw.createReader`/`createWriter`.
- `YdbTopics` становится высокоуровневым фасадом; `getNativeTransaction`/`YdbNativeTransaction` остаются escape hatch. Контракт использования не меняется; тип `YdbNativeTransaction` получает аддитивное поле `isolation` (см. §4.2).
- Обновляются README, AGENTS.md, `examples/12-topics`, Nest-примеры и serverless-пример.
- Миграционный гайд: before/after для `topics.raw`, транзакционной публикации, consume/subscribe, producer ownership через reconnect/restart.
- Мажорная версия; обратная совместимость не поддерживается.

## 15. Рассмотренные альтернативы

| Вариант                                                     | Решение                                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Liveness-guard на 6.1.4 (проверка `isStopped`/`isEnded`)    | Отвергнут: `destroy()` очищает `readOffsets`, не помечая сессии остановленными; guard пропускал бы коммит без offset'ов |
| Форк/vendoring `@ydbjs/topic`, git-зависимость, `overrides` | Отвергнуты для публичной библиотеки: supply-chain, поддержка, дрейф API                                                 |
| Ждать 7.0 и не выпускать tx-режим                           | Отложено: собственный staging даёт положительное подтверждение на 6.1.4; 7.0 — целевое состояние                        |
| Per-message ack (KafkaJS/BullMQ)                            | Невозможен: транзакционный reader коммитит весь батч                                                                    |
| Spring-подобный DLT/error-handler сразу                     | Отложено: карантин одного элемента после частичных эффектов батча несостоятелен                                         |
| Автообнаружение воркеров (DiscoveryService)                 | Отвергнуто: явная регистрация, как у сущностей                                                                          |
| Отдельный `YdbTopicClient`                                  | Отвергнуто: один объект `YdbTopics` + `topics.raw`, без второго DI-токена                                               |

## 16. Открытые вопросы

1. Точный список статусов `CommitTransaction`, гарантирующих неприменение (release gate).
2. Поведение `UpdateOffsetsInTransaction` после закрытия read-потока на всех поддерживаемых версиях YDB (release gate).
3. Серверный dedup-скоуп: per topic или per producer глобально; `lastSeqNo` после rollback (release gate).
4. Сроки релиза 7.0 и возможность prerelease (влияет только на этап 7).
