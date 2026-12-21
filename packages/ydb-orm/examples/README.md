# Примеры использования @ycforge/ydb-orm

Здесь собраны готовые к запуску примеры работы с библиотекой: от простейшего
консольного сценария до миграций. NestJS-примеры живут в отдельном пакете:
[`packages/ydb-orm-nestjs/examples`](../../ydb-orm-nestjs/examples/README.md).

```
examples/
├── 01-users/          базовый пример: подключение, сохранение и чтение сущности
├── 02-crud/           полный CRUD: insertMany, updateBy, delete, deleteBy, count
├── 03-search/         поиск: find / findOneBy / findAll / findBy, пагинация
├── 04-relations/      связи: 1:N, N:1, 1:1, многие-ко-многим, eager/ленивая загрузка
├── 05-query-builder/  YdbQueryBuilder: AND/OR, сортировка, лимиты, проекция
├── 06-encryption/     шифрование полей, blind index, Security AAD, ленивая дешифровка
├── 07-transactions/   транзакции: runInTransaction, retry, ambient/reuse, таймауты
├── 08-schema-sync/    автосинхронизация схемы БД и проверка через YdbSchemaSyncer
├── 09-migrations/     миграции: runner, loader, пример конфига для CLI
├── 10-repository/     YdbRepository / YdbEntityManager без DI
├── 11-advanced/       продвинутые декораторы: enum, json, TTL, индексы, таймстампы, хуки
├── 12-topics/         топики YDB: типизированные publish/consume,
│                      staged-публикация таблица+топик, commit/rollback
├── 13-cache/          кеширование запросов: InMemoryQueryCache, MISS→HIT, инвалидация
├── 14-relation-shadow-fk/ связи без скалярного FK: shadow-колонки, составной PK,
│                          частичные объекты, связанные фильтры
├── 15-envelope-encryption/ envelope-шифрование MEK → TEK → EEK: режимы full /
│                          per-tenant / per-entity / legacy, tenant-binding,
│                          blind index, lazy, перенос tenant-а и CLI-заметки
└── 16-primary-key-order/ явный порядок PK и интроспекция (без БД): ведущая
                          колонка, shadow-компоненты, describeEntityPrimaryKey
```

Общие сущности и провайдеры лежат в `shared/`, каждый пример импортирует
только то, что ему нужно.

## Требования

- Node.js ≥ 22.18 и yarn.
- Собранный пакет (`yarn build`). Root-команда `yarn examples:build` сама
  собирает пакеты, затем компилирует примеры в `packages/ydb-orm/dist-examples/`.
- Для запуска против реальной БД нужен запущенный YDB. По умолчанию примеры
  рассчитаны на локальный Docker YDB: `grpc://localhost:2136/local` (anonymous).
  Можно переопределить через `YDB_ENDPOINT` и передать свой `auth`
  (см. `shared/options.ts`).

## Запуск

Из корня репозитория:

```bash
yarn install
yarn examples:build            # build пакетов + компиляция примеров
node packages/ydb-orm/dist-examples/examples/01-users/main.js
```

Из каталога ядра:

```bash
cd packages/ydb-orm
yarn build
yarn examples:build
node dist-examples/examples/01-users/main.js
```

Каждый пример — исполняемый сценарий: подключается к БД, создаёт таблицы
(`sync: true` в DEV-режиме), прогоняет операции и печатает результат в консоль.
Примеры идемпотентны (чистят свои данные) настолько, насколько это уместно.

### Переменные окружения

- `YDB_ENDPOINT` — endpoint YDB (`grpc://localhost:2136/local` по умолчанию).
- `YDB_DISABLE_DISCOVERY=1` — отключает discovery: нужно для некоторых
  одноузловых локальных YDB, которые объявляют недоступный извне hostname.
- `YDB_ORM_ENC_KEY` / `YDB_ORM_BI_KEY` — ключи шифрования (base64, по 32 байта),
  обязательны для примеров `06-encryption` и `15-envelope-encryption`
  (в 15 они используются и как MEK/HMAC локального стека, и как Legacy-ключи).

## Топики

Пример `12-topics` сам создаёт временный топик с consumer'ом через Topic
service и временную таблицу (schema sync), а в конце удаляет и то, и другое.
Отдельная подготовка не нужна: нужны лишь права на создание/drop таблиц и
топиков. Он показывает:

- `defineTopic` и типизированные `publish`/`publishMany`;
- `consume`: handler, commit offset'а после handler'а, `stop`;
- staged-публикация: `topics.publish(..., { trx })` пишет строку таблицы и
  сообщение в одной транзакции (результат `{ status: 'staged' }`);
- commit и намеренный rollback: строка таблицы и сообщение откатываются
  вместе.

`publish`/`publishMany` вне транзакции публикуют сразу, а со `{ trx }` (или в
ambient-транзакции) откладывают сообщение до commit; `writer()`/`consume()`
работают только вне транзакции (подробности — в разделе
[«Топики YDB»](../README.md#топики-ydb) ядра).

```bash
node packages/ydb-orm/dist-examples/examples/12-topics/main.js
```

## Миграции и CLI

Пример `09-migrations` показывает как программный runner, так и CLI-конфиг
`ydb-orm.config.ts`. `migrationsDir` резолвится от самого конфига, поэтому
команды работают из любого CWD.

Из каталога примера (конфиг находится автоматически):

```bash
cd packages/ydb-orm/examples/09-migrations
YDB_DISABLE_DISCOVERY=1 yarn ydb-orm migration:status
YDB_DISABLE_DISCOVERY=1 yarn ydb-orm migration:run
YDB_DISABLE_DISCOVERY=1 yarn ydb-orm migration:revert
```

Из корня репозитория — с явным `--config` и собранным CLI:

```bash
yarn build
YDB_DISABLE_DISCOVERY=1 \
  node packages/ydb-orm/dist/cli/cli.js migration:status \
  --config packages/ydb-orm/examples/09-migrations/ydb-orm.config.ts
```

`YDB_DISABLE_DISCOVERY=1` нужен только для одноузлового локального YDB,
который объявляет внутренний hostname; для облачного endpoint discovery
остаётся включённым.

Для `migration:generate` добавьте массив `entities` в конфиг — сущности
должны быть доступны нативному `import()` (скомпилированный JS). Сгенерированная
миграция пишется в `migrationsDir`, заданный в конфиге: это единственный
создаваемый файл (только исполняемая step-миграция с отформатированным YQL,
без `.schema.json`). Следующая генерация снова сравнивает текущие сущности с
фактической схемой БД через `DescribeTable`; снимки схемы не требуются.
Программно тот же модуль можно получить через `planMigration` +
`renderMigrationModule`.

## Структура одного примера

Каждый пример — самодостаточная папка:

- `main.ts` — точка входа: настройка подключения, `configureEntities`, сценарий.
- опционально собственные сущности/сервисы.

Комментарии в примерах — на русском (примеры служат документацией);
комментарии в `src/` и `test/` — на английском. Идентификаторы — на английском.
