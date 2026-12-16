# @ycforge/ydb-orm-nestjs

NestJS-интеграция для [`@ycforge/ydb-orm`](https://www.npmjs.com/package/@ycforge/ydb-orm):
модули `YdbOrmModule` / `YdbCoreModule`, DI-токены и репозитории.

Пакет экспортирует **только NestJS-специфичный API** и не реэкспортирует ядро.
Сущности, декораторы, `YdbRepository`, транзакции, топики и схема импортируются
из `@ycforge/ydb-orm`.

## Установка

```bash
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs

# опционально:
yarn add class-validator
```

Health-check через Terminus (`@nestjs/terminus`) устанавливается отдельно —
пакет от него не зависит и в `dependencies`/`peerDependencies` его нет:

```bash
yarn add @nestjs/terminus@^11   # Terminus 11: Nest 10/11
# или
yarn add @nestjs/terminus@^12   # Terminus 12: Nest 11+
```

Terminus 11 поддерживает Nest 10 и 11; Terminus 12 требует Nest 11+ и Node
`^22.12`/`>=24`. Terminus 10 **не поддерживается**: он не смотрит на `status`
выполненного результата и считает `down`-проверку здоровой. Пример и
type-тест в репозитории закреплены на `12.2.0`.

`@ycforge/ydb-orm` — обязательный peer Nest-пакета. Держите оба пакета на одной
мажорной версии: внутренний контракт `@ycforge/ydb-orm/internal` не является
semver-стабильным.

## Быстрый старт

```ts
import { Module } from '@nestjs/common';
import { createAuth } from '@ycforge/auth';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
} from '@ycforge/ydb-orm';
import { YdbOrmModule } from '@ycforge/ydb-orm-nestjs';

@YdbEntity('users')
export class UserEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({
        endpoint: process.env.YDB_ENDPOINT!,
        auth: createAuth({ type: 'metadata' }),
        sync: true, // dev only
      }),
    }),
    YdbOrmModule.forFeature([UserEntity]),
  ],
})
export class AppModule {}
```

`forRoot` принимает те же async-опции, что и `YdbCoreModule.forRootAsync`
(`useFactory` / `useClass` / `useExisting`), и реэкспортирует ядро модуля.

## Репозиторий через DI

```ts
import { Injectable } from '@nestjs/common';
import { YdbRepository } from '@ycforge/ydb-orm';
import { InjectRepository } from '@ycforge/ydb-orm-nestjs';
import { UserEntity } from './user.entity.js';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly users: YdbRepository<UserEntity>,
  ) {}

  getByUuid(uuid: string) {
    return this.users.findOneBy({ uuid });
  }
}
```

`YdbOrmModule.forFeature([...])` обязателен: без него Active Record-методы
падают с «YDB executor not set».

## Несколько конфигураций

```ts
YdbCoreModule.forRootAsync({ useFactory: () => defaultOptions }),
YdbCoreModule.forRootAsync({
  name: 'reporting',
  useFactory: () => reportingOptions,
}),

YdbOrmModule.forFeature([UserEntity]),
YdbOrmModule.forFeature([ReportEntity], 'reporting'),
```

Именованные конфигурации получают собственные DI-токены:
`getRepositoryToken(Entity, name)`, `getTransactionManagerToken(name)`,
`getTopicsToken(name)`, `getCoreCleanupToken(name)` и `getScopedToken(base, name)`.
Одна сущность может принадлежать только одной активной конфигурации.

## Префикс таблиц

Задайте `prefix` в объекте `YdbModuleOptions`, возвращаемом
`useFactory`/`useClass`/`useExisting` (это не поле
`YdbModuleAsyncOptions`): таблицы сущностей (кроме объявивших
`@YdbEntity(..., { ignoreGlobalPrefix: true })`), M:N join-таблицы, учёт
миграций и служебные таблицы envelope получают имя `prefix + logicalName`.
Допустимы ASCII-буквы, цифры и подчёркивание; `undefined` отключает префикс,
явная пустая строка завершает bootstrap ошибкой `INVALID_TABLE_PREFIX`.
Коллизии имён проверяются при bootstrap даже при `sync: false`, а две активные
конфигурации с разными именами и одинаковым непустым `prefix` печатают
предупреждение. Именованные и префиксованные default-конфигурации получают
изолированные ORM scope, освобождаемые при shutdown.

## Envelope-шифрование

Nest-пакет не содержит криптографии: он регистрирует scoped
`YdbEncryptionManager`, DI-токены и lifecycle. Контракты провайдеров, режимы и
хранение ключей описаны в [ядре](../ydb-orm/README.md#envelope-шифрование-mek--tek--eek);
локальные провайдеры — в
[`@ycforge/orm-security-providers`](../orm-security-providers/README.md).

```ts
import { Module } from '@nestjs/common';
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';
import type { YdbEncryptionOptions } from '@ycforge/ydb-orm';
import { YdbCoreModule, YdbOrmModule } from '@ycforge/ydb-orm-nestjs';

// 32 байта каждый; в реальном приложении — из секрет-хранилища.
const stack = createLocalEnvelopeStack({
  masterKey,
  hmacKey,
  providerPrefix: 'acme.local',
});

const encryption: YdbEncryptionOptions = {
  mode: 'per-tenant',
  master: { readProviders: [stack.master], writeProvider: stack.master },
  data: { readProviders: [stack.data], writeProvider: stack.data },
  blindIndex: {
    readProviders: [stack.blindIndex],
    writeProvider: stack.blindIndex,
  },
};

@Module({
  imports: [
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        endpoint: process.env.YDB_ENDPOINT!,
        auth,
        sync: true, // dev only
        encryption,
      }),
    }),
    YdbOrmModule.forFeature([Organization, Order]),
  ],
})
export class AppModule {}
```

Проверки разделены по времени:

- **До создания драйвера** валидируются опции подключения: наличие `mode`,
  совместимость Legacy-провайдеров (`encryptionProvider` vs
  `encryption.legacy`), `readFallback` без провайдера и построение реестра
  (стабильные ID, `keyFormatId`, write ∈ read).
- **Во время `YdbOrmModule.forFeature([...])`** разрешается эффективная
  конфигурация каждой сущности: режим, ровно один tenant binding и subset
  provider ID. Это происходит уже после создания драйвера, но до того, как
  репозиторий станет доступен; ошибка откатывает привязку сущности и запускает
  cleanup (runtime → driver).
- **Коллизии физических имён в пределах одной конфигурации** проверяются
  построением ожидаемых схем — при `sync`, `encryption:init`,
  `migration:generate` и `schema:verify`. Коллизия `keysTable` двух keyspace
  даёт `ENCRYPTION_MODE_INVALID` с именами обоих владельцев, а совпадение
  job/audit-таблицы с таблицей сущности называет только таблицу. Проверка
  **не межконфигурационная**: две именованные конфигурации с одинаковыми
  `ydb_encryption_jobs`/`ydb_encryption_audit` builder не отвергает, а
  `ensureTable` молча принимает уже существующую таблицу — поэтому задавайте
  разные имена (см. «Несколько конфигураций»).

### Инъекция менеджера

Тип менеджера импортируется из ядра, декоратор — из Nest-пакета:

```ts
import { Injectable } from '@nestjs/common';
import type { YdbEncryptionManager } from '@ycforge/ydb-orm';
import { InjectEncryptionManager } from '@ycforge/ydb-orm-nestjs';

@Injectable()
export class EncryptionAdminService {
  constructor(
    @InjectEncryptionManager()
    private readonly manager: YdbEncryptionManager | undefined,
  ) {}

  async report() {
    if (!this.manager) return { mode: 'legacy' as const };
    await this.manager.init({ dryRun: true });
    return this.manager.status();
  }
}
```

- Для Legacy-конфигурации (нет `encryption` или `mode: 'legacy'`) токен
  резолвится в `undefined`: иерархии ключей нет, bootstrap не падает.
- Менеджер доступен и через `getEncryptionManagerToken(name)`; ядро также
  отдаёт `getEncryptionManager(scope)`.
- `init()`, `status()` и `verify()` — идемпотентные операции; `status`/`verify`
  только читают БД.

### Ротация и стратегии

Методы `rotateTek`, `rewrapMek`, `rotateEek` и `moveTenant` только
регистрируют job и возвращают `YdbEncryptionJobHandle`; выполнение запускает
`handle.run()`. Построчное переписывание выполняют штатные
`YdbEncryptionRotationStrategies`, которые входят в релиз и используются
менеджером (и CLI) по умолчанию.

`YDB_ENCRYPTION_STRATEGIES` (или `getEncryptionStrategiesToken(name)`) — точка
замены штатных стратегий собственной реализацией, например обёрткой над
корпоративным job-раннером:

```ts
import { Module } from '@nestjs/common';
import type { YdbEncryptionRotationStrategies } from '@ycforge/ydb-orm';
import { getEncryptionStrategiesToken } from '@ycforge/ydb-orm-nestjs';

@Module({
  providers: [
    {
      provide: getEncryptionStrategiesToken(),
      useValue: strategies satisfies YdbEncryptionRotationStrategies,
    },
  ],
  exports: [getEncryptionStrategiesToken()],
})
export class EncryptionStrategiesModule {}
```

Импортируйте модуль в `YdbCoreModule.forRootAsync({ imports: [...] })` только
если действительно нужна своя реализация. `YDB_ENCRYPTION_STRATEGIES` — тонкая
DI-обёртка: она не реэкспортирует криптографический API ядра.

### Несколько конфигураций

Именованные конфигурации изолируют **runtime-состояние**: свои экземпляры
провайдеров, реестр, key cache, ORM scope и менеджер. Физические имена таблиц
по умолчанию **общие** — `ydb_encryption_jobs`, `ydb_encryption_audit` и
`${tenantName}_tenant_keys`, — поэтому две конфигурации в одной БД должны
задать разные `jobs.tableName`, `audit.tableName` и `keysTable` (или
использовать разные tenant-имена). Иначе они будут читать и блокировать одни и
те же строки ключей/job-ов, хотя реестры и кеши у них независимы.

```ts
YdbCoreModule.forRootAsync({ useFactory: () => defaultOptions });
YdbCoreModule.forRootAsync({
  name: 'reporting',
  useFactory: () => reportingOptions,
});

@Injectable()
class ReportingAdmin {
  constructor(
    @InjectEncryptionManager('reporting')
    readonly manager: YdbEncryptionManager,
  ) {}
}
```

```ts
YdbCoreModule.forRootAsync({
  name: 'reporting',
  useFactory: () => ({
    ...reportingOptions,
    encryption: {
      ...reportingEncryption,
      jobs: { tableName: 'reporting_encryption_jobs' },
      audit: { tableName: 'reporting_encryption_audit' },
    },
  }),
});
```

Keyspace-таблицы задаются на tenant-дескрипторе (`@YdbTenantEntity({ keysTable })`
или `@YdbExtendedTenant(name, { keysTable })`).

Одна сущность принадлежит только одной активной конфигурации; попытка
зарегистрировать её во второй — ошибка bootstrap. Менеджер привязан к своему
`YdbOrmScope`: после переконфигурации scope старый экземпляр «протухает» и
завершается ошибкой вместо использования чужого executor-а.

### Lifecycle

При shutdown (и при сбое bootstrap после создания драйвера) cleanup идёт в
порядке: `encryptionRuntime.dispose()` (затирание key cache, очистка реестра и
кэша конфигураций) → закрытие топиков → закрытие owned driver → освобождение
ORM scope → освобождение claim имени конфигурации. Планировщик job-ов не
запускается: job выполняет только явный `run()`.

## Health checks (Terminus)

`YdbHealthIndicator` выполняет `SELECT 1;` через `YdbExecutor` конфигурации и
возвращает обычный объект, структурно совместимый с Terminus
`HealthIndicatorResult`. Рантайм-зависимости от `@nestjs/terminus` нет:
индикатор работает с Terminus **11+** напрямую.

Требуется Terminus 11+ (Terminus 11 также поддерживает Nest 10). Terminus 10
не поддерживается: он игнорирует `status` выполненного результата и показал бы
лежащую БД как `ok`.

```ts
import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { YdbHealthIndicator } from '@ycforge/ydb-orm-nestjs';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly ydb: YdbHealthIndicator,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    // Передавайте функцию, а не готовый Promise.
    return this.health.check([() => this.ydb.pingCheck('ydb')]);
  }
}
```

`HealthCheckService.check()` бросает `ServiceUnavailableException` при
агрегате `error` (`@HealthCheck()` отдаёт 503) — это поведение Terminus, а не
индикатора. Сам `pingCheck()` при проблеме с БД всегда резолвит
`{ ydb: { status: 'down', message, code? } }` и никогда не бросает: бросаются
только ошибки валидации аргументов (пустой `key`, нечисловой/неположительный
`timeout`, пустой `connection`).

- Индикатор default-конфигурации доступен по классу `YdbHealthIndicator`;
  именованные конфигурации (#199) — по `getHealthIndicatorToken(name)`.
- `pingCheck(key, { connection, timeout })`: `connection` пингует другую
  конфигурацию через `ModuleRef`, `timeout` — жёсткий дедлайн (по умолчанию
  1000 мс; запрос отменяется по `AbortSignal`).
- В результате есть `responseTime` (мс) и, при ошибке SDK, числовой `code`.
- Для юнит-тестов без Nest индикатор создаётся напрямую:
  `new YdbHealthIndicator(executor)`.

## Topics consumers

Декларативные consumer'ы топиков: класс-провайдер декорируется
`@YdbTopicConsumer`, метод — `@OnTopicMessage`/`@OnTopicBatch`. Список классов
передаётся в `YdbTopicsModule.forFeature([...])`; классы **обязаны** быть
провайдерами своего модуля (модуль не создаёт их повторно).

```ts
import { Injectable } from '@nestjs/common';
import { OnTopicMessage, YdbTopicConsumer } from '@ycforge/ydb-orm-nestjs';
import type { YdbConsumedMessage } from '@ycforge/ydb-orm';
import {
  notificationTopic,
  type NotificationPayload,
} from './notification.topic.js';

@Injectable()
@YdbTopicConsumer(notificationTopic, { consumer: 'notifications-worker' })
export class NotificationsConsumer {
  @OnTopicMessage(notificationTopic)
  async onMessage(msg: YdbConsumedMessage<NotificationPayload>): Promise<void> {
    // msg.value типизирован определением топика.
  }
}

@Module({
  imports: [YdbTopicsModule.forFeature([NotificationsConsumer])],
  providers: [NotificationsConsumer],
})
export class TopicsModule {}
```

- `@YdbTopicConsumer(topicOrTopics, options)` — один топик или массив
  (`YdbTopicDefinition`/raw-путь; смешивать definitions и строки нельзя):
  `raw: true` — raw-режим (`Uint8Array`); `consumer` по умолчанию — имя класса;
  `connection` выбирает другую конфигурацию (#199); `manualRegistration`
  отключает автостарт; `batchSize`/`waitMs` задают окно чтения; `critical`
  помечает consumer как критичный для readiness; `restart` настраивает политику
  перезапуска (см. ниже).
- `@OnTopicMessage(topic)` — одиночная доставка (всегда `batchSize: 1`),
  `@OnTopicBatch(topic, { batchSize, waitMs })` — батч. В multi-topic режиме
  аргумент обязателен и выбирает топик; в raw-режиме можно передать путь
  строкой. У каждого топика ровно один handler; дубликат, «чужой» топик и
  топик без handler'а — детерминированные ошибки bootstrap.
- `YdbTopicConsumerHost` — аналог `WorkerHost`: наследник реализует
  `process()` вместо `@OnTopicMessage`; в multi-topic режиме `process()`
  обслуживает все топики consumer'а. Доступны хуки `onStarted`/`onIdle`/
  `onError`/`onStop`.
- `@YdbTopicEventsListener()` + `@OnTopicEvent('consumer-started' |
'consumer-stopped' | 'consumer-failed')` — connection-level события всех
  consumer'ов конфигурации. На consumer-классе доступны `started`/`idle`/
  `error`/`stop`; `idle` срабатывает один раз на каждое пустое окно чтения.

### Несколько топиков на один consumer (#303)

Один логический consumer (connection + `consumer`) может читать N топиков.
Offset'ы остаются per topic/partition, имя consumer'а общее. Каждый топик
читается собственным reader'ом, поэтому handler'ы выбираются по топику:

```ts
@YdbTopicConsumer([ordersTopic, refundsTopic], { consumer: 'billing-worker' })
export class BillingConsumer {
  @OnTopicMessage(ordersTopic)
  async onOrder(msg: YdbConsumedMessage<OrderEvent>): Promise<void> {
    /* ... */
  }

  @OnTopicMessage(refundsTopic)
  async onRefund(msg: YdbConsumedMessage<RefundEvent>): Promise<void> {
    /* ... */
  }
}
```

Менеджер агрегирует всё по логическому consumer'у: `stats()` возвращает одну
запись с суммой счётчиков по топикам и `topics[]` с per-topic деталями;
`healthSummary()` считает consumer'а один раз; `start(name)`/`stop(name)`
запускают/останавливают все топики. `handles()` возвращает
`YdbConsumerGroupHandle` — он структурно совместим с прежним
`YdbConsumerHandle` (`started`/`done`/`stop`/`stats`), а per-topic handle'ы
лежат в `group.handles` (topic path → `YdbConsumerHandle`). Для одного топика
поведение и форма прежние.

`stats()` возвращает по одной записи на **логического** consumer'а, включая
ещё не запущенных (в том числе `manualRegistration`), у которых
`state: 'idle'`. Каждая запись содержит `topicPaths`, `topics[]` (per-topic
state и счётчики), `state`, `critical`, `attempts`, `nextRetryAt`,
`lastFailure` и агрегированные счётчики в `stats`.

### Политика перезапуска (#303)

По умолчанию consumer перезапускается после терминального сбоя с
экспоненциальным backoff'ом и jitter'ом:

```ts
@YdbTopicConsumer(eventsTopic, {
  consumer: 'events-worker',
  critical: true,
  restart: {
    maxAttempts: 10,   // по умолчанию 5; 0 — без перезапусков
    backoffMs: 250,    // по умолчанию 500
    maxBackoffMs: 20_000, // по умолчанию 30_000
    resetAfterMs: 30_000, // по умолчанию 60_000
  },
})
export class EventsConsumer {}
```

Формула: `base = min(maxBackoffMs, backoffMs * 2^(attempts-1))`,
`delay = round(base/2 + random * base/2)` — от 50% до 100% базы. С дефолтами
это 250–500, 500–1000, 1000–2000, 2000–4000, 4000–8000 мс. `restart: false` —
эквивалент `maxAttempts: 0`.

Состояния: `idle → starting → running`, при сбое — `restarting` (таймер
взведён) или `failed` после исчерпания `maxAttempts` (circuit breaker);
`stop`/shutdown — `stopping → stopped`. В `stats()` и `healthSummary()`
доступны `attempts`, `nextRetryAt` и `lastFailure`; `restarting` — транзиентное
состояние и readiness не флапает. После стабильной работы `resetAfterMs`
счётчик попыток сбрасывается. Открытый circuit breaker закрывается только
ручным `manager.start(name)` (счётчик попыток обнуляется). Таймеры снимаются
при `stop()` и на shutdown — после остановки рестартов не бывает.
Перезапускается только упавший топик; остальные продолжают читать. Политика
работает для plain, batch и transactional consumer'ов, а также для сбоя
DLQ-хука (#304) — это обычный терминальный сбой.

### Readiness (#303)

`healthSummary()` — единственная точка для readiness: `running`, `starting`,
`restarting`, `failed`, `stopped`, `criticalDown` и `details` (имя, состояние,
`attempts`, `nextRetryAt`, `lastFailure`). `criticalDown` — число
**критичных** consumer'ов (`critical: true`) в состоянии `failed`; транзиентный
`restarting` в него не входит. Рантайм-зависимости от `@nestjs/terminus` нет —
индикатор подключается в приложении:

```ts
@Injectable()
export class TopicConsumersHealthIndicator {
  constructor(
    private readonly health: HealthIndicatorService,
    private readonly manager: YdbTopicsConsumerManager,
  ) {}

  check(key = 'topic-consumers') {
    const indicator = this.health.check(key);
    const summary = this.manager.healthSummary();
    return summary.criticalDown > 0
      ? indicator.down({
          criticalDown: summary.criticalDown,
          details: summary.details,
        })
      : indicator.up({ ...summary });
  }
}
```

DI: `@InjectTopics()` — `YdbTopics` конфигурации, `@InjectTopicsConsumerManager()`
— `YdbTopicsConsumerManager` (`start`/`stop`/`handles`/`stats`/
`healthSummary`). Токены — `getTopicsConsumerManagerToken(connectionName)`.
Имена consumer'ов уникальны в пределах конфигурации: `handles()` ключуется
`${connectionName}\0${consumerName}`, `start(name)` требует явную конфигурацию,
если имя есть в нескольких, а `stop(name)` без неё останавливает все совпадения.
Менеджер стартует consumer'ов на bootstrap в порядке списка `forFeature` и
делает graceful drain на shutdown до закрытия `YdbTopics`/Driver'а. Сбой старта
одного consumer'а не роняет приложение: он попадает в политику перезапуска
(`restarting`/`failed`) и логируется; ручной повтор — `manager.start(...)`.

### Семантика commit/offset

Коммит offset'а в YDB Topics — **водяной знак по партиции**: коммит offset'а N
подтверждает все offset'ы ≤ N этой партиции; внутри партиции коммиты
упорядочены; покоммитного ack по отдельному сообщению нет. Партиции
независимы. Поэтому частичный ack внутри батча одной партиции невозможен, а
`partialFailure: 'per-partition'` (только для batch-handler'ов) — единственная
честная «частичная» форма: сбой коммита одной партиции не терминален для
остальных.

Политика ошибок (`onError`): `'log'` (по умолчанию), `'stop'` (немедленный
`abort` handle'а) или `fn(failure)`. Сбой доставки терминален для текущего
handle'а (`restarting` при включённой политике перезапуска, иначе `failed`),
`onError` не ретраит сам. `deadLetter(messages, failure)` вызывается только на
сбое фазы `handler`, не глотает сбой и не коммитит offset'ы.

### Ядовитые сообщения

`onInvalidMessage` задаёт судьбу сообщения, которое не декодируется codec'ом
или не проходит schema:

- `'throw'` (по умолчанию) — текущая доставка падает, offset не двигается;
  при следующем старте сообщение перечитается. По умолчанию consumer
  перезапускается по политике #303 (`restarting`), после исчерпания попыток —
  `failed`. Fail-fast для потоков, где остановка лучше потери.
- `'skip'` — сообщение теряется, offset продвигается. Допустимо для
  необязательных потоков (телеметрия).
- `'dead-letter'` — требует `deadLetterInvalid(invalid, failure)`: валидные
  сообщения порции обрабатываются handler'ом, битые передаются в хук, и только
  after успеха **обоих** шагов батч коммитится (fail-closed). Сбой хука —
  commit не выполняется, сбой уходит в политику перезапуска (`restarting` /
  `failed`), а `onError` получает фазу `decode`/`validate`, `offsets` битого
  сообщения и `commitCertainty: 'not-applied'`.

Сбой хука всплывает как `TopicConsumerError` с `phase` битого сообщения;
детерминированный текст `Topic consumer "<name>" deadLetterInvalid failed for
<topicPath>:<partitionId>:<offset>.` и исходная ошибка хука лежат в цепочке
`cause` (`failure.error.cause.cause`). Это сделано намеренно: сбой остаётся
fail-closed, а `phase`/`offsets` берутся из самого сообщения.

`deadLetter(messages, failure)` остаётся хуком только для сбоя фазы `handler`
и не вызывается для битых сообщений. `deadLetterInvalid` получает
`YdbInvalidMessage`: `topicPath`, `partitionId`, `offset`, `producer`,
`seqNo`, `createdAt?`, `metadata`, `error`, `phase` и `payload` — **сырые
байты ровно в том виде, в каком они прочитаны**; ORM их не перекодирует.
Запись в DLQ делайте идемпотентной (ключ `partitionId:offset`): доставка
at-least-once.

Автоматический рестарт после сбоя управляется политикой `restart` (см. раздел
«Политика перезапуска»); по умолчанию она включена. Незакоммиченный батч при
перезапуске будет перечитан.

```ts
@YdbTopicConsumer(eventsTopic, {
  consumer: 'events-worker',
  onInvalidMessage: 'dead-letter',
  async deadLetterInvalid(invalid, failure) {
    await DlqEntity.save({
      id: `${invalid.partitionId}:${invalid.offset}`,
      topic: invalid.topicPath,
      phase: invalid.phase,
      payload: invalid.payload, // Uint8Array как есть
      reason: String(invalid.error),
      commitCertainty: failure.commitCertainty,
    });
  },
})
export class EventsConsumer {
  @OnTopicMessage(eventsTopic)
  async onMessage(message: YdbConsumedMessage<Event>): Promise<void> {
    await this.service.apply(message.value);
  }
}
```

### Транзакционный consumer и публикация

`@YdbTopicConsumer(topic, { transactional: true })` читает батч и вызывает
handler внутри одной транзакции: `ctx.trx` **обязателен** для операций
репозитория (`save(entity, { trx: ctx.trx })`), commit транзакции фиксирует и
offset. Ограничения: `batchSize ≤ 100`, `waitMs: 0`, `partialFailure` не
поддерживается. Доступны `timeout` (на попытку, по умолчанию 5000 мс),
`transactionalIdleBackoffMs` (пауза после пустого окна, по умолчанию 250 мс) и
`retry` (политика ORM, по умолчанию `{ maxAttempts: 3 }`). Повторные попытки
транзакции могут повторить побочные эффекты handler'а — он должен быть
идемпотентным.

С `onInvalidMessage: 'dead-letter'` хук `deadLetterInvalid` выполняется
**внутри транзакции доставки** после handler'а. Запись в DLQ через
сущность/репозиторий присоединится к транзакции только при включённых
ambient-транзакциях (`transactions: { ambient: true }`); без них это отдельная
best-effort запись (at-least-once, возможны дубликаты при повторе тела
транзакции — делайте её идемпотентной по `partitionId:offset`).

В обратную сторону staged-публикация внутри транзакции:

```ts
await this.tx.runInTransaction(async (trx) => {
  await this.notifications.save(entity, { trx });
  await this.topics.publish(
    notificationTopic,
    { id: entity.uuid, text },
    { trx },
  );
  // Commit фиксирует и строку, и сообщение; rollback отбрасывает сообщение.
});
```

Без явных опций `publish` может присоединиться к ambient-транзакции и вернуть
staged-результат. Для `publish` сужайте union по литеральному `status`
(`'staged'` или `'aggregate'`); для `publishMany` используйте
`Array.isArray(result)`, чтобы отличить массив staged-результатов от агрегата.

Ручной API (`topics.consume`, `topics.writer`, `topics.raw.*`) остаётся
доступным как escape hatch — см.
[`examples/07-topics/manual-consumer.service.ts`](examples/07-topics/manual-consumer.service.ts).

## Публичный API

- Модули: `YdbOrmModule`, `YdbCoreModule`
- Провайдер: `createActiveRecordEntityProvider`
- Репозитории: `getRepositoryToken`, `getActiveRecordInitToken`, `InjectRepository`
- Токены: `YDB_DRIVER`, `YDB_QUERY`, `YDB_OPTIONS`, `YDB_CREDENTIALS_PROVIDER`,
  `YDB_ENCRYPTION_PROVIDER`, `YDB_BLIND_INDEX_PROVIDER`, `YDB_VALIDATION_PROVIDER`,
  `YDB_SCHEMA_SYNC`, `YDB_CORE_SCOPE`, `YDB_CORE_LIFECYCLE`, `YDB_ORM_SCOPE`,
  `YDB_CONNECTION_NAME`, `DEFAULT_CONNECTION_NAME`
- Хелперы токенов: `getScopedToken`, `getTransactionManagerToken`,
  `getTopicsToken`, `getTopicsConsumerManagerToken`, `getCoreCleanupToken`,
  `getHealthIndicatorToken`, `getEncryptionManagerToken`,
  `getEncryptionStrategiesToken`
- Topics consumers: `YdbTopicsModule`, `YdbTopicConsumer`, `OnTopicMessage`,
  `OnTopicBatch`, `OnTopicEvent`, `YdbTopicEventsListener`,
  `YdbTopicConsumerHost`, `YdbTopicsConsumerManager`, `InjectTopics`,
  `InjectTopicsConsumerManager`, `DEFAULT_RESTART_POLICY`, `backoffDelay`,
  `resolveRestartPolicy`
- Типы topics: `YdbConsumerGroupHandle`, `YdbConsumerManagedState`,
  `YdbManagedConsumerSnapshot`, `YdbManagedConsumerStats`,
  `YdbManagedTopicSnapshot`, `YdbConsumerHealthSummary`,
  `YdbConsumerHealthDetail`, `YdbConsumerRestartOptions`, `YdbConsumerTopic`
- Envelope-шифрование: `YDB_ENCRYPTION_MANAGER`, `YDB_ENCRYPTION_STRATEGIES`,
  `InjectEncryptionManager`
- Health-check: `YdbHealthIndicator`, `DEFAULT_YDB_HEALTH_TIMEOUT_MS`
- Типы: `YdbOptionsFactory`, `YdbModuleAsyncOptions`, `YdbPingCheckSettings`,
  `YdbHealthIndicatorOptions`, `YdbHealthIndicatorResult`,
  `YdbHealthIndicatorData`, `YdbHealthIndicatorStatus`

`YDB_CACHE_PROVIDER` определён в ядре; импортируйте его из `@ycforge/ydb-orm`.
Ядро (`YdbBaseEntity`, `YdbRepository`, `YdbTransactionManager`, `YdbTopics`,
`YdbSchemaSyncer`, декораторы) из этого пакета намеренно не экспортируется.

## CommonJS

```js
const { load } = require('@ycforge/ydb-orm-nestjs/cjs');
const { YdbCoreModule } = await load();
```

Синхронный `require()` ESM-пакета не поддерживается.

## Примеры

- [`examples/01-crud`](examples/01-crud)
- [`examples/02-transactions`](examples/02-transactions)
- [`examples/03-encryption`](examples/03-encryption)
- [`examples/04-schema-sync`](examples/04-schema-sync)
- [`examples/05-health`](examples/05-health)
- [`examples/06-envelope-encryption`](examples/06-envelope-encryption)
- [`examples/07-topics`](examples/07-topics) — декларативные consumer'ы,
  транзакционный consumer, events listener и ручной escape hatch
- [`examples/serverless-nest`](examples/serverless-nest)

## Переход с 1.x

Подпуть `@ycforge/ydb-orm/nest` удалён в 2.0.0. См.
[MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).
