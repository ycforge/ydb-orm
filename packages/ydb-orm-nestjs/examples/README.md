# Примеры @ycforge/ydb-orm-nestjs

Самодостаточные примеры NestJS-интеграции. Импорты разделены:

- NestJS API (`YdbOrmModule`, `InjectRepository`, `YDB_SCHEMA_SYNC`) — из
  опубликованного пакета `@ycforge/ydb-orm-nestjs` (workspace self-reference);
- API ядра (`YdbBaseEntity`, декораторы, `YdbRepository`,
  `YdbTransactionManager`, `YdbSchemaSyncer`) — из `@ycforge/ydb-orm`.

## Запуск

Root-команда сама собирает оба пакета, затем компилирует примеры:

```bash
yarn install
yarn examples:build   # внутри: yarn build + examples:build обоих пакетов
node packages/ydb-orm-nestjs/dist-examples/examples/01-crud/main.js
```

Если запускаете только Nest-примеры из каталога пакета, соберите зависимости
заранее:

```bash
cd packages/ydb-orm-nestjs
cd ../.. && yarn build       # ядро и Nest-пакет должны иметь dist/
cd packages/ydb-orm-nestjs
yarn examples:build
node dist-examples/examples/01-crud/main.js
```

По умолчанию примеры используют локальный YDB
`grpc://localhost:2136/local` с anonymous-аутентификацией. Переопределите
`YDB_ENDPOINT` и `auth` в `shared/options.ts` для облачной базы.

`03-encryption` и `06-envelope-encryption` требуют `YDB_ORM_ENC_KEY` и
`YDB_ORM_BI_KEY` (base64, 32 байта).

## Health-check (05-health)

[`05-health`](05-health) показывает `YdbHealthIndicator` из пакета вместе с
`@nestjs/terminus` (Terminus 11+). Проверка выполняется запросом `SELECT 1;`
через `YdbExecutor` конфигурации. Как и остальные примеры, запуск требует
доступной YDB: драйвер подключается на bootstrap. Недоступная уже после
старта база даёт `status: "error"` и код выхода 0 (health-check — это
результат, а не падение приложения).

```bash
node packages/ydb-orm-nestjs/dist-examples/examples/05-health/main.js
```

Пример использует application context (без HTTP-сервера), но настоящий
`HealthCheckService` и настоящий контроллер.

## Envelope-шифрование (06-envelope-encryption)

[`06-envelope-encryption`](06-envelope-encryption) показывает:

- `encryption` в `YdbCoreModule.forRootAsync` (`per-tenant`);
- tenant-сущность и навигационный `@YdbTenant` binding;
- `@InjectEncryptionManager()` и read-only `init({ dryRun: true })`,
  `status()`, `verify()`;
- прозрачный перенос одной строки в другой tenant;
- `CustomEncryptionStrategiesModule` — пример DI-проводки собственной
  реализации `YdbEncryptionRotationStrategies` через
  `YDB_ENCRYPTION_STRATEGIES`; штатные стратегии релиза используются по
  умолчанию и этот модуль в примере не подключён.

```bash
node packages/ydb-orm-nestjs/dist-examples/examples/06-envelope-encryption/main.js
```

Тип `YdbEncryptionManager` и tenant-декораторы импортируются из
`@ycforge/ydb-orm`; из Nest-пакета — только `InjectEncryptionManager` и токены.

## Topics (07-topics)

[`07-topics`](07-topics) показывает декларативные consumer'ы топиков:

- `@YdbTopicConsumer` + `@OnTopicMessage` — типизированная доставка;
- `transactional: true` — сообщение и строка таблицы в одной транзакции
  (`ctx.trx` обязателен для репозитория);
- `@YdbTopicEventsListener` — connection-level события consumer'ов;
- `topics.publish(..., { trx })` — staged-публикация «строка + сообщение»;
- `manual-consumer.service.ts` — ручной `topics.consume()` как escape hatch.

```bash
node packages/ydb-orm-nestjs/dist-examples/examples/07-topics/main.js
```

## Serverless

[`serverless-nest`](serverless-nest/README.md) показывает сборку
`tsc → esbuild` и CommonJS-мост `@ycforge/ydb-orm-nestjs/cjs`. Проверка
выполняется командой `yarn test:package`.

## Требования

- Node.js ≥ 22.18.
- Собранный `@ycforge/ydb-orm` (root `yarn build` делает это автоматически).
- Запущенная YDB для примеров 01–05 (кроме сборки serverless).
