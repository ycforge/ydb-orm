# Миграция на 2.0.0: `@ycforge/ydb-orm-nestjs`

В версии 2.0.0 NestJS-интеграция вынесена из ядра в отдельный пакет
**`@ycforge/ydb-orm-nestjs`**. Подпуть `@ycforge/ydb-orm/nest` удалён без
shim-совместимости: старый импорт падает с `ERR_PACKAGE_PATH_NOT_EXPORTED`.

## Установка

```bash
yarn add @ycforge/ydb-orm@^2.0.0 @ycforge/ydb-orm-nestjs@^2.0.0
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs
# опционально, если используются ClassValidatorProvider-сценарии:
yarn add class-validator
```

`@ycforge/ydb-orm` — обязательный peer Nest-пакета. npm 7+ устанавливает
peer-зависимости автоматически, но лучше объявить ядро явно. Держите оба
пакета на одной мажорной версии: внутренний контракт
`@ycforge/ydb-orm/internal` не является semver-стабильным и выпускается
синхронно с Nest-пакетом.

Для pnpm peer-зависимости не поднимаются автоматически:

```bash
pnpm add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
```

## Разделение импортов

| Было                                                                                                       | Стало                        |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `import { YdbOrmModule, YdbCoreModule } from '@ycforge/ydb-orm/nest'`                                      | из `@ycforge/ydb-orm-nestjs` |
| `InjectRepository`, `getRepositoryToken`, `getActiveRecordInitToken`                                       | из `@ycforge/ydb-orm-nestjs` |
| `YDB_*` DI-токены, `getScopedToken`, `getTransactionManagerToken`, `getTopicsToken`, `getCoreCleanupToken` | из `@ycforge/ydb-orm-nestjs` |
| `YdbOptionsFactory`, `YdbModuleAsyncOptions`                                                               | из `@ycforge/ydb-orm-nestjs` |
| `YdbBaseEntity`, декораторы (`@YdbEntity`, `@YdbColumn`, …)                                                | из `@ycforge/ydb-orm`        |
| `YdbRepository`, `YdbEntityManager`                                                                        | из `@ycforge/ydb-orm`        |
| `YdbTransactionManager`, `YdbTopics`                                                                       | из `@ycforge/ydb-orm`        |
| `YdbSchemaSyncer`, `YdbModuleOptions`                                                                      | из `@ycforge/ydb-orm`        |
| `YDB_CACHE_PROVIDER`                                                                                       | из `@ycforge/ydb-orm`        |

Nest-пакет намеренно **не реэкспортирует** ядро. Если после миграции
компилятор не находит `YdbRepository`/`YdbBaseEntity`, добавьте импорт из
`@ycforge/ydb-orm`.

## Пример до и после

```ts
// до
import {
  YdbOrmModule,
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  InjectRepository,
  YdbRepository,
  YDB_QUERY,
} from '@ycforge/ydb-orm/nest';

// после
import {
  YdbOrmModule,
  InjectRepository,
  YDB_QUERY,
} from '@ycforge/ydb-orm-nestjs';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbRepository,
} from '@ycforge/ydb-orm';
```

Модуль и сервис не меняются:

```ts
@Module({
  imports: [
    YdbOrmModule.forRoot({
      useFactory: () => ({ endpoint, auth, sync: true }),
    }),
    YdbOrmModule.forFeature([UserEntity]),
  ],
  providers: [UserService],
})
export class AppModule {}

@Injectable()
class UserService {
  constructor(
    @InjectRepository(UserEntity) readonly users: YdbRepository<UserEntity>,
  ) {}
}
```

## Peer-зависимости

- `@nestjs/common`, `@nestjs/core`, `rxjs`, `reflect-metadata` — обязательные
  peer-зависимости Nest-пакета.
- `class-validator` — опциональный peer.
- `reflect-metadata` теперь обычная зависимость ядра: standalone-код и CLI
  работают без Nest-хоста.
- У ядра больше нет NestJS-peer'ов и опциональных `@nestjs/*` зависимостей.

## CommonJS

`loadNest()` удалён из `@ycforge/ydb-orm/cjs`. Используйте отдельный мост:

```js
const { load } = require('@ycforge/ydb-orm-nestjs/cjs');
const { YdbCoreModule } = await load();
```

Синхронный `require()` ESM-пакета не поддерживается и не обещается.

## Envelope-шифрование (новое в 2.0.0)

В 2.0.0 ядро получило трёхуровневое envelope-шифрование (`MEK → TEK → EEK`).
Nest-пакет добавляет к нему только DI и lifecycle; включается оно опцией
`encryption` в `YdbModuleOptions`:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint,
    auth,
    encryption: {
      mode: 'full',
      master: { readProviders: [master], writeProvider: master },
      data: { readProviders: [data], writeProvider: data },
    },
  }),
});
```

Новые токены и декораторы Nest-пакета:

| API                                   | Назначение                                                         |
| ------------------------------------- | ------------------------------------------------------------------ |
| `InjectEncryptionManager(name?)`      | инъекция scoped `YdbEncryptionManager`                             |
| `getEncryptionManagerToken(name?)`    | токен менеджера (всегда symbol)                                    |
| `YDB_ENCRYPTION_MANAGER`              | базовый токен менеджера                                            |
| `YDB_ENCRYPTION_STRATEGIES`           | точка замены штатных стратегий (`YdbEncryptionRotationStrategies`) |
| `getEncryptionStrategiesToken(name?)` | токен стратегий ротации/переноса tenant-а                          |

Важные правила:

- **Ядро не реэкспортируется.** Тип `YdbEncryptionManager`, контракты
  провайдеров, режимы, `YdbEncryptionError` и декораторы tenant-ов
  импортируются из `@ycforge/ydb-orm`; из Nest-пакета — только токены и
  `InjectEncryptionManager`.
- **Legacy-конфигурация не ломается.** Без `encryption` (или с
  `mode: 'legacy'`) токен менеджера резолвится в `undefined`, а не падает.
- **Bootstrap-валидация.** Опции подключения (`mode`, совместимость
  Legacy-провайдеров, `readFallback`, реестр) проверяются до создания драйвера;
  режим/tenant-binding/ID провайдеров каждой сущности — в
  `YdbOrmModule.forFeature([...])` до того, как репозиторий станет доступен.
  Коллизии физических имён **в пределах одной конфигурации** ловит schema
  builder (`sync`/`encryption:init`/`migration:generate`); межконфигурационные
  совпадения job/audit-имён он не проверяет — задайте разные имена таблиц.
- **Lifecycle.** При shutdown key cache затирается до закрытия owned driver;
  авто-планировщика job-ов нет.
- **Именованные конфигурации.** У каждой свой менеджер, реестр и key cache;
  физические имена job/audit/keyspace-таблиц по умолчанию общие, поэтому в
  одной БД задайте разные `jobs.tableName`, `audit.tableName` и `keysTable`:
  `@InjectEncryptionManager('reporting')`.

Подробно: [README](README.md#envelope-шифрование) и
[ядро](../ydb-orm/README.md#envelope-шифрование-mek--tek--eek).

## Топики: ambient-публикация и staged-результат (2.0.0)

`topics.publish()`/`topics.publishMany()` внутри ambient-транзакции теперь
**присоединяются** к ней и выполняют staged-публикацию вместо ошибки. Сообщение
фиксируется коммитом транзакции; откат его отбрасывает. Результат
транзакционной публикации — `{ status: 'staged', seqNo? }` (`seqNo` есть только
при явной manual-последовательности: auto-writer возвращает placeholder до
инициализации сессии); обычный агрегат теперь тоже размечен литеральным
`status: 'aggregate'`. Перегрузка без опций
возвращает `YdbPublishAggregate | YdbStagedPublishResult` (для `publishMany` —
`YdbPublishAggregate | readonly YdbStagedPublishResult[]`): сужайте по
`status`.

Чтобы опубликовать вне транзакции при активном ambient-контексте, вынесите
вызов из транзакционного контекста (ALS) или используйте `topics.writer()`:
plain-путь и plain-consumer (`consume`) сохраняют прежний fail-closed guard.
`TransactionNotSupportedError` удалён из экспортов ядра.

Новое в Nest-пакете: декларативные consumer'ы (`@YdbTopicConsumer`,
`@OnTopicMessage`/`@OnTopicBatch`, `YdbTopicsModule.forFeature`,
`@YdbTopicEventsListener`) и транзакционный consumer
(`{ transactional: true }`, `ctx.trx`). Ручной API остаётся доступным как
escape hatch.

## Что не изменилось

Поведение модулей, DI-токены (кроме источника импорта), именованные
конфигурации, фабрика репозиториев, schema sync, транзакции и топики
работают как раньше. Изменилось только расположение NestJS-кода.

## Удалено и переименовано

| Что                                    | Статус в 2.0.0                                  |
| -------------------------------------- | ----------------------------------------------- |
| `@ycforge/ydb-orm/nest`                | удалён, без shim                                |
| `loadNest()` из `@ycforge/ydb-orm/cjs` | удалён                                          |
| NestJS-peer'ы ядра                     | удалены                                         |
| keyword `nestjs` у ядра                | удалён (остался у Nest-пакета)                  |
| Nest-примеры в ядре                    | перенесены в `packages/ydb-orm-nestjs/examples` |

## Диагностика

- **Две копии ядра.** `npm ls @ycforge/ydb-orm` должен показывать ровно одну
  версию `2.0.0`. Дубликат появляется, если Nest-пакет установлен с другой
  мажорной версией ядра.
- **Peer warning.** Установите `@nestjs/common`, `@nestjs/core`,
  `reflect-metadata` и `rxjs` в приложение.
- **`ERR_PACKAGE_PATH_NOT_EXPORTED`.** Остался импорт
  `@ycforge/ydb-orm/nest` — замените его по таблице выше.
- **`forRoot` вне Nest bootstrap.** `YdbOrmModule.forRoot()` должен
  выполняться внутри инициализации Nest-приложения, а не при простом импорте
  модуля.
- **ESM/CJS.** Для CommonJS используйте асинхронный мост
  `@ycforge/ydb-orm-nestjs/cjs`.
