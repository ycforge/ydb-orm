# Примеры @ycforge/ydb-orm-nestjs

Самодостаточные примеры NestJS-интеграции. Импорты разделены:

- NestJS API (`YdbOrmModule`, `InjectRepository`, `YDB_SCHEMA_SYNC`) — из
  `packages/ydb-orm-nestjs/src` (в опубликованном пакете —
  `@ycforge/ydb-orm-nestjs`);
- API ядра (`YdbBaseEntity`, декораторы, `YdbRepository`,
  `YdbTransactionManager`, `YdbSchemaSyncer`) — из `@ycforge/ydb-orm`.

```
examples/
├── 01-crud/           модуль, Active Record и инжектируемый репозиторий
├── 02-transactions/   транзакции через YdbTransactionManager из DI
├── 03-encryption/     шифрование через DI-провайдеры
├── 04-schema-sync/    sync: true при старте и ручная проверка схемы
├── serverless-nest/   отдельная сборка tsc → esbuild для serverless
└── shared/            сущности, опции подключения и AES-GCM провайдер
```

## Запуск

Из корня репозитория:

```bash
yarn install
yarn build                     # сначала собирает ядро, затем Nest-пакет
yarn examples:build            # packages/ydb-orm-nestjs/dist-examples/
node packages/ydb-orm-nestjs/dist-examples/examples/01-crud/main.js
```

По умолчанию примеры используют локальный YDB
`grpc://localhost:2136/local` с anonymous-аутентификацией. Переопределите
`YDB_ENDPOINT` и `auth` в `shared/options.ts` для облачной базы.

`03-encryption` требует `YDB_ORM_ENC_KEY` и `YDB_ORM_BI_KEY` (base64, 32 байта).

## Serverless

[`serverless-nest`](serverless-nest/README.md) показывает сборку
`tsc → esbuild` и CommonJS-мост `@ycforge/ydb-orm-nestjs/cjs`. Проверка
выполняется командой `yarn test:package`.

## Требования

- Node.js ≥ 22.18.
- Собранный `@ycforge/ydb-orm` (root `yarn build` делает это автоматически).
- Запущенная YDB для примеров 01–04 (кроме сборки serverless).
