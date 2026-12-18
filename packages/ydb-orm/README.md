# @ycforge/ydb-orm

[![npm (scoped)](https://img.shields.io/npm/v/@ycforge/ydb-orm)](https://www.npmjs.com/package/@ycforge/ydb-orm)
[![NPM](https://img.shields.io/npm/l/@ycforge/ydb-orm)](./LICENSE)
[![GitHub issues](https://img.shields.io/github/issues/ycforge/ydb-orm)](https://github.com/ycforge/ydb-orm/issues)

TypeORM-like ORM для [YDB (Yandex Database)](https://ydb.tech/) на TypeScript: Active Record, relations, шифрование полей с blind index, schema sync, транзакции, топики YDB и миграции. **Ядро пакета каркасно-нейтральное** — работает без NestJS; интеграция с NestJS вынесена в отдельный пакет [`@ycforge/ydb-orm-nestjs`](https://www.npmjs.com/package/@ycforge/ydb-orm-nestjs).

Принципы: удобство, минимализм (по памяти и CPU) и функционал.

Runtime — Node.js ≥ 22.18 (нативный импорт `.ts` через type stripping), ESM (`"type": "module"`, `module: nodenext`). Драйвер — [`@ydbjs/*`](https://github.com/ydb-platform/ydb-js-sdk) (новое поколение SDK).

## Установка

```bash
# только ядро (standalone, CLI, скрипты):
yarn add @ycforge/ydb-orm

# ядро + NestJS-интеграция и её peer-зависимости:
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs

# опционально, для ClassValidatorProvider-сценариев:
yarn add class-validator
```

`@ycforge/ydb-orm-nestjs` — отдельный пакет, который **не реэкспортирует ядро**:
`YdbBaseEntity`, декораторы, `YdbRepository`, транзакции и топики импортируются
из `@ycforge/ydb-orm`; модули, DI-токены и `InjectRepository` — из
`@ycforge/ydb-orm-nestjs`.

> **2.0.0:** подпуть `@ycforge/ydb-orm/nest` удалён. Установите
> `@ycforge/ydb-orm-nestjs` и обновите импорты — см.
> [MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).

---

## Быстрый старт (standalone, без фреймворков)

### 1. Определение сущности

```ts
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
  configureEntities,
  createDriver,
  createExecutor,
  YdbTransactionManager,
} from '@ycforge/ydb-orm';
import { createAuth, authKeyFromFile } from '@ycforge/auth';

@YdbEntity('users')
class UserEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  name!: string;
}
```

### 2. Настройка executor'а

```ts
const opts = {
  endpoint:
    'grpcs://ydb.serverless.yandexcloud.net:2135/?database=/ru-central1/...',
  auth: createAuth(authKeyFromFile('./authorized_key.json')),
};

const driver = await createDriver(opts);
const executor = createExecutor(driver, opts);

configureEntities([UserEntity], { executor });
// с этого момента Active Record-методы сущности работают
```

`configureEntities` связывает executor и провайдеры шифрования с сущностями напрямую, без DI.

### 3. Active Record

```ts
// одна запись по PK
const user = await UserEntity.find({ uuid: '...' });

// выборка с условиями и лимитом
const admins = await UserEntity.findAll({ is_admin: true }, { limit: 50 });

// INSERT/UPDATE
const u = new UserEntity();
u.name = 'Ivan';
await UserEntity.save(u); // uuid генерируется автоматически (v7)

// транзакции
const txManager = new YdbTransactionManager(executor);
await txManager.runInTransaction(async (trx) => {
  await UserEntity.save(user, { trx });
});
```

### Репозиторий (standalone)

Помимо Active Record (`UserEntity.find(...)`) доступен прямой доступ к репозиторию:

```ts
import { getOrCreateRepository } from '@ycforge/ydb-orm';

// репозиторий создаётся автоматически после configureEntities
const repo = getOrCreateRepository(UserEntity);

const user = await repo.findOneBy({ uuid });
const users = await repo.findAll({ name: 'Ivan' }, { limit: 50 });
const count = await repo.count({ is_admin: true });
await repo.save(entity);
await repo.insertMany([u1, u2]);
await repo.updateBy({ status: 'old' }, { status: 'archived' });
await repo.deleteBy({ status: 'deprecated' });
```

`YdbEntityManager` — фабрика репозиториев (удобно, если нужно работать с разными сущностями через единый интерфейс):

```ts
import { YdbEntityManager } from '@ycforge/ydb-orm';

const manager = new YdbEntityManager();
const userRepo = manager.getRepository(UserEntity);
const postRepo = manager.getRepository(PostEntity);

// CRUD через репозиторий
const user = await userRepo.findOneBy({ uuid });
const users = await userRepo.findAll({ is_admin: true }, { limit: 10 });
await userRepo.save(user);

const posts = await postRepo.findBy({ author_uuid: user.uuid });
await postRepo.insertMany([post1, post2, post3]);
await postRepo.updateBy({ status: 'draft' }, { status: 'published' });
await postRepo.deleteBy({ status: 'archived' });

// QueryBuilder
const popular = await postRepo
  .query()
  .where({ is_public: true })
  .orderBy('views', 'DESC')
  .limit(20)
  .getMany();

// Транзакции — передаём { trx } в любой метод
const txManager = new YdbTransactionManager(executor);
await txManager.runInTransaction(async (trx) => {
  await userRepo.save(user, { trx });
  await postRepo.save(post, { trx });
});
```

`YdbRepository` — ядро ORM: вся CRUD-логика живёт в нём (и в `YdbEntityPersistence`/`YdbEntityRelations` под капотом). Active Record остаётся полностью работоспособным: статические методы `UserEntity.find(...)` — тонкий фасад, делегирующий в тот же репозиторий. Оба стиля (Active Record и Repository) можно смешивать в одном приложении.

### Схема.sync в standalone-режиме

```ts
import { YdbSchemaSyncer } from '@ycforge/ydb-orm';

const syncer = new YdbSchemaSyncer(executor);

// проверка без изменений
const issues = await syncer.verify([UserEntity]);
console.log(issues);

// применение (CREATE TABLE / ALTER TABLE ADD COLUMN)
await syncer.sync([UserEntity]);
```

---

## Быстрый старт (NestJS, опционально)

Для NestJS-приложений установите [`@ycforge/ydb-orm-nestjs`](https://www.npmjs.com/package/@ycforge/ydb-orm-nestjs).
Модули и DI-токены импортируются из Nest-пакета, сущности и декораторы — из ядра:

```ts
import { Module } from '@nestjs/common';
import { createAuth, authKeyFromFile } from '@ycforge/auth';
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbColumn,
} from '@ycforge/ydb-orm';
import { YdbCoreModule, YdbOrmModule } from '@ycforge/ydb-orm-nestjs';

@YdbEntity('users')
export class UserEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@Module({
  imports: [
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        endpoint:
          'grpcs://ydb.serverless.yandexcloud.net:2135/?database=/ru-central1/...',
        auth: createAuth(authKeyFromFile('./authorized_key.json')),
        sync: true, // как synchronize в TypeORM — только для dev!
      }),
    }),
    YdbOrmModule.forFeature([UserEntity]),
  ],
})
export class AppModule {}
```

`YdbCoreModule.forRootAsync` поддерживает `useFactory` / `useClass` / `useExisting` (как в NestJS). `YdbOrmModule.forFeature([...Entity])` обязателен для NestJS: без него статические методы сущности упадут с «YDB executor not set».

### Репозиторий (NestJS DI)

Помимо Active Record (`UserEntity.find(...)`) `YdbOrmModule.forFeature` регистрирует инжектируемый `YdbRepository<Entity>`:

```ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@ycforge/ydb-orm-nestjs';
import { YdbRepository } from '@ycforge/ydb-orm';
import { UserEntity } from './user.entity.js';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepo: YdbRepository<UserEntity>,
  ) {}

  async getByUuid(uuid: string) {
    return this.userRepo.findOneBy({ uuid });
  }
}
```

Также доступен `YdbEntityManager` — фабрика репозиториев (`manager.getRepository(UserEntity)`). `YdbRepository` — ядро ORM: вся CRUD-логика живёт в нём (и в `YdbEntityPersistence`/`YdbEntityRelations` под капотом). Active Record остаётся полностью работоспособным: статические методы `UserEntity.find(...)` и т.д. — тонкий фасад, делегирующий в репозиторий.

---

## Несколько независимых конфигураций в одном процессе (#199)

Один процесс может обслуживать несколько независимых YDB-конфигураций (разные endpoint/аутентификация/провайдеры/транзакции) — например, основная БД и аналитический DW. Конфигурация идентифицируется именем (`'default'` по умолчанию).

### Контракт владения сущностями

- **Одна сущность — одна активная конфигурация.** Класс сущности физически не может принадлежать двум конфигурациям: executor и провайдеры хранятся per-class.
- Попытка зарегистрировать сущность в иной активной конфигурации — **детерминированная ошибка** при bootstrap.
- Повторная регистрация **в той же** конфигурации (re-bootstrap) **идемпотентна**.
- После закрытия конфигурации (`app.close()` в NestJS, либо пересоздание скоупа в standalone) сущности освобождаются и могут быть переиспользованы в другой конфигурации.
- Если `configureEntities()` / `forFeature` падает во время инициализации (валидация, executor, runtime-ошибка), владение **откатывается** — сущность не остаётся «зомби» в чужой конфигурации.

### Standalone

```ts
import {
  createOrmScope,
  configureEntities,
  createDriver,
  createExecutor,
} from '@ycforge/ydb-orm';
import { createAuth } from '@ycforge/auth';

// Конфигурация 'default' (как обычно)
const defaultExecutor = createExecutor(
  createDriver({
    endpoint: 'grpcs://default...',
    auth: createAuth({ type: 'metadata' }),
  }),
);
configureEntities([UserEntity], { executor: defaultExecutor });

// Именованная конфигурация 'reporting' с собственными executor и настройками
const reportingScope = createOrmScope('reporting', {
  transactions: { ambient: true, warnOutsideTransaction: true },
});
const reportingExecutor = createExecutor(
  createDriver({
    endpoint: 'grpcs://reporting...',
    auth: createAuth({ type: 'metadata' }),
  }),
);
configureEntities([ReportEntity], {
  executor: reportingExecutor,
  scope: reportingScope,
});
```

Без `scope` сущности привязываются к процессному скоупу `'default'` — прежнее поведение.

### NestJS

```ts
import { Module, Inject } from '@nestjs/common';
import {
  YdbCoreModule,
  YdbOrmModule,
  getRepositoryToken,
  InjectRepository,
  getTransactionManagerToken,
} from '@ycforge/ydb-orm-nestjs';
import { YdbTransactionManager, YdbRepository } from '@ycforge/ydb-orm';
import { UserEntity } from './user.entity.js';
import { ReportEntity } from './report.entity.js';

@Module({
  imports: [
    // 'default' конфигурация
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        endpoint: 'grpcs://default...',
        auth: createAuth({ type: 'metadata' }),
      }),
    }),

    // 'reporting' конфигурация — отдельный executor, отдельные транзакции
    YdbCoreModule.forRootAsync({
      name: 'reporting',
      useFactory: () => ({
        endpoint: 'grpcs://reporting...',
        auth: createAuth({ type: 'metadata' }),
        transactions: { ambient: true, warnOutsideTransaction: true },
      }),
    }),

    // Сущности привязываются к своей конфигурации:
    // forFeature без имени → 'default'; forFeature([...], 'reporting') → 'reporting'
    YdbOrmModule.forFeature([UserEntity]),
    YdbOrmModule.forFeature([ReportEntity], 'reporting'),
  ],
})
export class AppModule {}
```

Инъекция репозитория и менеджера транзакций по имени конфигурации:

```ts
@Injectable()
export class ReportService {
  constructor(
    // репозиторий из конфигурации 'reporting'
    @InjectRepository(ReportEntity, 'reporting')
    private readonly reportRepo: YdbRepository<ReportEntity>,
    // менеджер транзакций из конфигурации 'reporting' (отдельный инстанс)
    @Inject(getTransactionManagerToken('reporting'))
    private readonly txManager: YdbTransactionManager,
  ) {}
}
```

Для конфигурации `'default'` токены и имена совпадают с историческими:

```ts
// эквивалентно: InjectRepository(UserEntity) и module.get(YdbTransactionManager)
@InjectRepository(UserEntity)           // → getRepositoryToken(UserEntity)
@Inject(YdbTransactionManager)          // → getTransactionManagerToken('default')
```

### Публичные API для именованных конфигураций

| API                                                  | Описание                                                                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `YdbModuleAsyncOptions.name`                         | Имя конфигурации в `YdbCoreModule.forRootAsync()`. `'default'` (по умолчанию) — единственная конфигурация; именованные создают изолированный набор DI-токенов. |
| `YdbOrmModule.forFeature(entities, connectionName?)` | Регистрирует сущности в конфигурацию. `connectionName` по умолчанию `'default'`.                                                                               |
| `getRepositoryToken(Entity, connectionName?)`        | DI-токен репозитория. Для `'default'` — исторический формат; для именованных — токен суффицируется `@<name>`.                                                  |
| `@InjectRepository(Entity, connectionName?)`         | Декоратор для инъекции репозитория.                                                                                                                            |
| `getTransactionManagerToken(name)`                   | DI-токен `YdbTransactionManager`. Для `'default'` — класс-токен; для именованных — символ.                                                                     |
| `createOrmScope(name, { transactions, prefix })`     | Standalone: создаёт скоуп конфигурации (включая необязательный префикс таблиц, #315). Передаётся в `configureEntities(..., { scope })`.                         |
| `releaseOrmScope(scope)`                             | Освобождает все сущности скоупа (вызывается автоматически `app.close()` в NestJS).                                                                             |

### Изоляция настроек транзакций

Настройки `ambient` и `warnOutsideTransaction` привязаны к конкретной конфигурации через её скоуп. Изолированность гарантирована: `ambient: true` в конфигурации `'reporting'` не влияет на `'default'`, и наоборот. При активной ambient-транзакции запрос сущности другой конфигурации завершается ошибкой до отправки SQL, в том числе при явной передаче `{ trx }` этой транзакции. Выполняйте операции другой БД вне этого контекста или в её собственной транзакции. Ambient-контекст не заменяет регистрацию сущности через `forFeature`/`configureEntities`.

### Миграция с одиночной конфигурации

Существующие приложения **не требуют изменений**. Если вы используете одну конфигурацию (`YdbCoreModule.forRootAsync()` без `name`, `YdbOrmModule.forFeature([...])` без `connectionName`), всё работает как прежде — это и есть конфигурация `'default'`.

Чтобы добавить вторую конфигурацию:

1. Добавьте второй `YdbCoreModule.forRootAsync({ name: 'имя', ... })` с собственным `endpoint`/`auth`.
2. Подключите сущности второй конфигурации через `YdbOrmModule.forFeature([...], 'имя')`.
3. Инъекции репозиториев и менеджера транзакций для второй конфигурации используйте с именем: `@InjectRepository(Entity, 'имя')`, `getTransactionManagerToken('имя')`.

Сущности не могут быть разделены между конфигурациями: если `UserEntity` нужна и в `'default'`, и в `'reporting'`, объявите отдельный класс-сущность для каждой конфигурации.

### Префикс таблиц (`prefix`, #315)

`YdbModuleOptions.prefix` (опции NestJS `forRoot`/`forRootAsync`, standalone-скоуп `createOrmScope(name, { prefix })`, CLI `ydb-orm.config.*`) задаёт буквальную конкатенацию имён таблиц `prefix + logicalName`:

- допустимый `prefix`: только ASCII-буквы, цифры и подчёркивание (`[A-Za-z0-9_]+`); `undefined` отключает префикс, явный `''` или иное значение дают `TypeError` с `code: 'INVALID_TABLE_PREFIX'`. Исходное и итоговое имя должны быть корректными SQL-идентификаторами; итоговое имя — не длиннее 255 символов;
- `@YdbEntity('countries', { ignoreGlobalPrefix: true })` оставляет логическое имя `countries`; флаг — собственная метадата и не наследуется. Таблицы `@JoinTable` для M:N всегда получают префикс независимо от флага на любой стороне;
- учёт миграций (`ydb_migrations` и зарезервированное имя `ydb_migration_steps`), keys/jobs/audit envelope-шифрования и их физические имена используют тот же префикс; имена keyspace и tenant PK остаются логическими; привязанные к таблице контексты AAD/blind-index и payload job-ов используют физическое имя;
- `schema:verify`, `metadata:dump` и `entity:diagram` показывают физические имена; сгенерированный SQL миграций содержит физические имена, ручной SQL выполняется дословно. Read-only команды не откатываются к непрефиксованному учёту;
- коллизии физических имён в одной конфигурации (включая `ignoreGlobalPrefix`, join-таблицы, учёт миграций и служебные таблицы envelope) — ошибка конфигурации; две активные NestJS-конфигурации с одинаковым непустым `prefix` (разные `name`) печатают одно предупреждение на пару;
- ключи и теги встроенного кеша включают пару `(scope.name, prefix)`; без префикса SQL, DDL, дампы и форматы кеша байт-в-байт совпадают с прежними версиями.

---

## Active Record

```ts
await UserEntity.find({ uuid }); // одна запись или null
await UserEntity.findAll({ name: 'Ivan' }, { limit: 50, offset: 0 });
await UserEntity.count({ name: 'Ivan' });
await UserEntity.save(user); // insert (uuid генерируется, по умолчанию v7) или update по uuid
await UserEntity.insertMany([u1, u2]); // батчи по 100
await user.loadRelations(['roles']);
```

`QueryOptions`: `trx`, `timeout` (мс), `signal` (AbortSignal), `idempotent`, `limit`, `offset`, `select`. Явный `limit` имеет семантику билдера (0 → пустой результат, максимум 1000, отрицательное/дробное → ошибка). Без `limit` метод `findAll` возвращает все matching строки без неявного LIMIT. Метод `findAllPaged` считается устаревшим (deprecated) — используйте `findAll`. У QueryBuilder остаётся защитный предел 100 по умолчанию.

`insertMany()` обрабатывает вход батчами по 100 строк: шифрование и удержание данных ограничены текущим батчем. Как и при ошибке записи SQL-батча, сбой предобработки/шифрования в более позднем батче оставляет ранее записанные батчи в БД (частичная вставка); операция целиком не откатывается.

Явная проекция (`select` в `find`/`findAll` или `select()` в QueryBuilder) при выборе `@YdbEncrypted`-поля автоматически добавляет в SQL недостающие `@YdbSecurityAAD`-колонки — иначе дешифровка построила бы неполный аутентифицированный контекст. Эти добавленные поля будут присутствовать и в возвращённом инстансе (и в `toJSON()`). Поля с `aadOverride` дополнительных колонок не требуют.

`count()` возвращает `Promise<number>`. YDB отдаёт `COUNT(*)` как Int64, который может прийти из драйвера в виде `bigint`, `number` или `string`. Значения до `Number.MAX_SAFE_INTEGER` (2^53 − 1 = `9007199254740991`) возвращаются точно; значение выше диапазона безопасных целых не представимо типом `number` без потери точности, поэтому вместо молчаливого округления `count()` бросает ошибку с фактическим значением. Сужайте выборку через `where`, чтобы считать меньше строк. `QueryBuilder.getCount()` использует ту же семантику.

## QueryBuilder

Цепочный builder поверх Active Record (`src/query/`):

```ts
const photos = await PhotoEntity.query()
  .where({ is_public: true })
  .andWhere({ author_email: 'a@b.c' }) // encrypted + blind index — как в find
  .orderBy('rating', 'DESC')
  .addOrderBy('title')
  .limit(20)
  .offset(10)
  .getMany();

await PhotoEntity.query().where({ is_public: true }).getOne(); // первая или null
await PhotoEntity.query().where({ is_public: true }).getCount(); // COUNT(*)
const { sql, values } = await PhotoEntity.query()
  .where({ is_public: true })
  .toYql(); // без выполнения
```

Билдер переиспользуем: `getOne()`/`getMany()`/`toYql()` не меняют его состояние,
один и тот же builder можно выполнять несколько раз (например, `getOne()`, затем
`getMany()` с сохранённым лимитом).

Явная семантика `limit()` (без молчаливого clamp в 1..1000):

| вызов                                         | итоговый `LIMIT`                                             |
| --------------------------------------------- | ------------------------------------------------------------ |
| лимит не задан                                | `100` — защитный дефолт (константа `DEFAULT_RETRIEVE_LIMIT`) |
| `limit(0)`                                    | `0` — гарантированно пустой результат                        |
| `limit(n)`, 1 ≤ n ≤ 1000                      | `n`                                                          |
| `limit(n)`, n > 1000                          | `1000` — защитный потолок (`MAX_RETRIEVE_LIMIT`)             |
| `limit(отрицательное / дробное / неконечное)` | ошибка `Invalid LIMIT`                                       |

WHERE поддерживает операторы сравнения, логические группы `$or`/`$and` и JSON-операторы. Поля в WHERE/ORDER BY валидируются по метаданным сущности.

### WHERE-операторы

```ts
await UserEntity.findAll({
  $or: [{ balance: { $gte: 100 } }, { is_admin: true }],
  is_banned: false,
});
```

Поддерживаемые операторы:

- `$eq` — равенство (`=`), используется по умолчанию при `{ field: value }`.
- `$ne` — не равно (`!=`), поддерживает `null` (`IS NOT NULL`).
- `$gt`, `$gte`, `$lt`, `$lte` — числовые/строковые сравнения.
- `$like` — `LIKE` (только `Utf8`-колонки).
- `$in` — `IN (...)` (массив непустой).
- `$between` — `BETWEEN lo AND hi` (массив из двух значений).
- `$jsonExists` / `$jsonValue` — для `Json` / `JsonDocument` / `@YdbJson()` колонок.

Логические группы:

- `$and: [...]` — объединяет вложенные условия через `AND`.
- `$or: [...]` — объединяет вложенные условия через `OR`.

Группы можно вкладывать друг в друга.

### Фильтрация по связанным сущностям (#17)

В WHERE вместо колонки можно указать свойство-связь (`@OneToMany` / `@ManyToOne` / `@OneToOne` / `@ManyToMany`) с объектом условий по колонкам связанной сущности — корневые строки фильтруются по наличию подходящей связанной строки:

```ts
// Пользователи, у которых есть роль 'admin' (one-to-many)
await UserEntity.findAll({ userRoles: { is_global: true } });

// Несколько related-предикатов + обычные условия корня (AND)
await PhotoWithTagsEntity.findAll({
  title: { $like: '%sunset%' },
  tags: { name: 'nature' }, // many-to-many через join-таблицу
  author: { status: 'active' }, // many-to-one
});

// Логические группы смешивают колонки корня и связи
await UserEntity.findAll({
  $or: [{ uuid: someUuid }, { userRoles: { role_uuid: adminRoleUuid } }],
});
```

Поддержанные формы связи и генерируемый YQL (полуслияние `IN` с некоррелированным подзапросом — семантика `EXISTS`; коррелированные подзапросы ядром YQL не поддерживаются, а такой `IN` не порождает дубликатов корневых строк, поэтому `DISTINCT`/`JOIN` не нужны):

| связь                    | условие                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| one-to-many              | `root.pk IN (SELECT child.fk FROM target WHERE pred)`                                                |
| many-to-one / one-to-one | `root.fk IN (SELECT target.pk FROM target WHERE pred)`                                               |
| many-to-many             | `root.pk IN (SELECT jt.owner FROM jt WHERE jt.inverse IN (SELECT target.pk FROM target WHERE pred))` |

Для **составных** shadow-связей (`REL-13.2`/`REL-13.3`) форма зависит от предиката:

- если предикат задаёт **полный PK цели**, предикат транслируется напрямую в равенства по FK-колонкам (`fk1 = $w AND fk2 = $w`) — один запрос, без выборки цели;
- если нужен не-PK столбец цели, сначала читаются идентичности цели (`SELECT pk1, pk2 FROM target WHERE ...`), затем к корню применяется bounded grouped predicate `(fk1 = $w AND fk2 = $w) OR (...)`. Слишком большой набор идентичностей отвергается `RELATION_COMPOSITE_UNSUPPORTED` (не раздуваем запрос и не ломаем `limit`/`offset`);
- одиночные (одноколоночные) связи сохраняют прежнюю форму `IN (SELECT ...)` и число запросов.

Пустой предикат `{ tags: {} }` означает «есть хотя бы одна связанная строка». Связи можно вкладывать (`{ linkedUser: { roles: { role: 'admin' } } }`). В bulk-операциях (`updateBy`/`deleteBy`) такой пустой предикат не считается значимым условием WHERE: если он единственный, операция отвергается как потенциально full-table.

Ограничения и гарантии:

- **Только нешифрованные колонки**: `@YdbEncrypted`-поля связанной сущности (включая их `{field}_bi`) в related-фильтрах запрещены — попытка ищется понятной ошибкой.
- Валидация путей по метаданным: неизвестная связь/колонка, необъявленная join-колонка, несовместимые типы join-колонок, составной PK на стороне соединения (для one-to-many — у корня, для many-to-one/one-to-one — у цели) или отсутствие `@JoinTable` у many-to-many отвергаются ошибкой **до выполнения SQL**.
- Все значения биндятся параметрами запроса; литералы в SQL не попадают.
- Работает во всех методах с общим конвейером WHERE: `find`/`findOneBy`, `findAll`/`findBy`, `count`, `updateBy`, `deleteBy` и в QueryBuilder (`where`/`andWhere`/`orWhere`); `{ trx }`/ambient-транзакции и лимиты сохраняются.

## Декораторы

### Связи без скалярного FK (relation-owned shadow foreign keys)

`@ManyToOne` может владеть физическими FK-колонками сам — без объявленного
скалярного свойства. Это работает для односоставного и составного PK цели:

```ts
@YdbEntity('organizations')
class Organization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') id: string;
  @YdbPrimaryColumn('Utf8') region_id: string;
}

@YdbEntity('orders')
class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') id: string;

  // Физические колонки: organizationId, organizationRegionId
  @ManyToOne(() => Organization)
  organization: Organization;
}
```

Правила:

- **Именование** — `camelCase(`${relationProperty}_${referencedProperty}`)`
  (`organization` + `id` → `organizationId`, `organization` + `region_id` →
  `organizationRegionId`). Имя генерирует единственная функция
  `relationJoinColumnName()`.
- **Запись** — через полный или частичный объект цели; частичный обязан
  содержать **весь** PK-кортеж (`{ id, region_id }`). `undefined` (свойство не
  задано) оставляет FK без изменений. У **non-primary** связи `null` очищает все
  компоненты у attached instance (`save`/`update`); у новой keyed сущности без
  stored snapshot явный `null` в update не порождает очистку (FK не попадает в
  SET); stateless `updateBy(where, { relation: null })` компилирует типизированный
  `NULL`. У **primary** связи `null` (и эквивалентный ему all-null объект)
  отвергается `RELATION_VALUE_REQUIRED` до SQL, а изменённый не-null tuple —
  rekey-ошибкой. Явная очистка attached instance работает и тогда, когда
  FK-колонки не были выбраны проекцией: attached определяется по сохранённому
  physical key.
- **Составной declared FK** — составной FK, заданный только объявленными
  скалярами, должен быть полным или полностью `null`; смесь `null` и значений
  отвергается (`RELATION_VALUE_INCOMPLETE`, при `null` в primary-компоненте —
  `RELATION_VALUE_REQUIRED`).
- **Висячая ссылка** — если shadow-FK указывает на отсутствующую строку,
  свойство связи остаётся незаданным (`undefined`, ключа нет в `Object.keys()`),
  чтобы последующий `save()` не стёр сохранённую связь. Явный `null`,
  присвоенный приложением на attached instance, очищает все компоненты; tuple,
  полностью NULL в БД, загружается как `null`. Проекция без FK-колонок оставляет
  связь незаданной: обычный `save()` не пишет FK-колонки, а явный `null` у
  attached instance очищает их типизированным `NULL` даже без выбранного tuple.
- **Перезагрузка и равенство** — `loadRelations()`/eager при успехе обновляет
  свойство, при промахе оставляет текущее значение (pending `null`/объект
  сохраняются), а при собственном `null` не делает запрос. Только у attached
  instance объект с тем же canonical-tuple, что и сохранённый FK, считается
  неизменённым и не попадает в SET; `insert`/`insertMany` всегда пишут
  переданный tuple. После `save()`/`update()` входной instance обновляет
  сохранённый tuple из `RETURNING`, поэтому последующее присвоение старого
  объекта конфликтует с новым скаляром. Сохранённый tuple неизменяем: `WHERE`,
  encryption/AAD, eviction и `delete()` используют один нормализованный tuple,
  а изменяемые компоненты (`Bytes`, массивы) снимаются копией при захвате.
  Изменение PK-компонента (объявленного или primary-связи) у загруженного
  instance — это rekey: `save()` отвергается, `delete()` использует сохранённый
  tuple. У новой (fresh/detached)
  сущности с полным ключом `save()` по-прежнему адресует эту строку (legacy
  семантика «обновить, если ключ полный»). Bulk `updateBy` может менять обычный
  объявленный PK-компонент (legacy), но не компонент primary-связи (shadow или
  adopted) — такой патч отвергается до SQL. Если у сущности есть
  `@YdbEncrypted`-поля, смена PK через `updateBy` запрещена: ciphertext и AAD
  привязаны к старому ключу, поэтому rekey существующей строки не выполняется —
  удалите строку и вставьте её заново. Разрешённый
  rekey сносит кеш по обеим идентичностям — старой (из prepared `where`) и новой
  (из prepared-патча); если идентичность доказать нельзя, сносится тег таблицы.
- **Явные связи** — `@ManyToOne`/`@OneToOne` с объявленной join-колонкой
  остаются scalar-driven: объект связи не пишется, не очищает и не конфликтует
  с объявленным скалярным FK.
- **Конфликт** — если объявленное скалярное поле и объект связи дают разные
  идентичности, запись отвергается `RELATION_VALUE_CONFLICT` до SQL.
- **Скрытость** — shadow-значения не становятся enumerable-свойствами: их нет
  в `Object.keys()`/`toJSON()`, но они участвуют в `loadRelations()`/eager.
- **Владение PK** — `@ManyToOne(() => Target, { primary: true })` включает все
  сгенерированные компоненты в PK владельца. Объявленные PK-колонки всегда
  идут первыми, shadow-компоненты — в порядке объявления связей и PK цели.
  Изменение участия в PK существующей таблицы — ручная миграция.
- **Adoption** — если колонка сгенерированного имени уже объявлена и её тип
  совпадает с типом PK цели, используется она (остаётся видимой); duplicate
  shadow-колонки не создаётся. Несовпадение типа — `RELATION_SHADOW_COLUMN_TYPE_MISMATCH`.
  `{ primary: true }` применяется только к сгенерированным shadow-компонентам:
  для adopted объявленной колонки участие в PK определяет её собственный
  `@YdbPrimaryColumn`, а опция игнорируется.
- **Обратная связь** — `@OneToMany(() => Order, { inverse: (order) => order.organization })`.
  Для составного PK родителя форма `{ inverse }` обязательна; колонки берутся
  из дочернего `@ManyToOne`, второй список FK не создаётся.
- **Ошибки** — `RELATION_JOIN_OPTIONS_CONFLICT`, `RELATION_INVERSE_MISMATCH`,
  `RELATION_SHADOW_COLUMN_COLLISION`, `RELATION_VALUE_INCOMPLETE`,
  `RELATION_VALUE_REQUIRED`, `RELATION_STORED_VALUE_INCOMPLETE`,
  `RELATION_COMPOSITE_UNSUPPORTED` (класс `YdbRelationError`, `code`).
- **Схема и dump** — shadow-колонки входят в schema sync, `migration:generate`,
  `metadata:dump` (текущий формат — **version 3**, только декларативные
  метаданные; v2 был историческим форматом, добавившим shadow-колонки) и
  ER-диаграммы. Индексы по физическим shadow-именам разрешены.

Прежняя явная форма (`@YdbColumn('Uuid') organizationId` +
`@ManyToOne(() => Organization, 'organizationId')`) не меняется: SQL-формы,
схемы и сообщения об ошибках прежние.

#### Обновление

- Формат `metadata:dump` в 2.0.0 — **version 3** (v2 — исторический формат
  shadow-колонок; v3 добавил tenant-дескрипторы и блок `encryption`).
  Закоммиченные v1/v2-дампы и потребители старой формы нужно перегенерировать
  командой `ydb-orm metadata:dump`; версии не взаимозаменяемы. Для
  shadow-колонок новые опциональные ключи появились ещё в v2; в v3 к ним
  добавились encryption-поля.
- Поведение rename-подсказок для таблиц, построенных из метаданных и **без**
  shadow-колонок, не изменилось (подсказки по-прежнему выдаются).
  Неоднозначность возможна только для удалённого shadow-источника, если
  предыдущие shadow-колонки не переданы.
- `RELATION_COMPOSITE_UNSUPPORTED` теперь выдаётся для составных целей
  one-to-one и many-to-many, которые раньше моделировались некорректно.
- Добавление/удаление `{ primary: true }` у существующей таблицы считается
  расхождением PK и требует ручной миграции.
- Явные FK-объявления, SQL-формы single-PK связей и число запросов
  related-фильтров не меняются.

- `@YdbEntity('table')` — имя таблицы; класс попадает в глобальный реестр сущностей (используется schema sync).
- `@YdbColumn('Uuid' | 'Utf8' | 'Bytes' | 'Int32' | 'Int64' | 'Bool' | 'Double' | 'Float' | 'Date' | 'Datetime' | 'Timestamp' | 'Json' | 'JsonDocument')` — колонка. Дата-типы принимают `Date`, число (мс от эпохи) или ISO-строку; **точность `Timestamp` ограничена миллисекундами**: JS `Date` хранит только мс, поэтому субмиллисекундные значения (микро-/наносекунды) не сохраняются — при чтении младшие разряды YDB-микросекунд теряются.
- `@YdbPrimaryColumn(type)` — колонка первичного ключа (поддерживается составной PK: несколько таких колонок). **PK обязателен**: без `@YdbPrimaryColumn` сущность нельзя инициализировать — `validateEntityMetadata` (при старте модуля), schema sync и runtime-операции бросают ошибку `must declare at least one primary key via @YdbPrimaryColumn или primary-связи ({ primary: true })`. «Дефолтного `uuid`-PK» не существует. Если среди PK-колонок объявлена колонка `uuid` типа `Uuid`, её значение генерируется автоматически при вставке (по умолчанию UUID v7, настраивается опцией `uuidVersion`).
- `@YdbEntity('table', { primaryKeyOrder?: readonly string[], ignoreGlobalPrefix?: boolean })` — явный физический порядок колонок PK и опциональное исключение из префикса таблиц (#315). YDB хранит строки отсортированными по PK, и ведущая колонка определяет локальность данных и шардирование, поэтому `[tenant_id, id]` и `[id, tenant_id]` — физически разные таблицы. `primaryKeyOrder` перечисляет **физические (database) имена колонок**, а не имена свойств: если имя колонки в БД отличается от имени свойства, в порядке нужно указывать имя колонки. Если порядок задан, он должен перечислить **каждую** физическую PK-колонку ровно один раз: объявленные `@YdbPrimaryColumn` и relation-owned shadow-компоненты (`@ManyToOne(..., { primary: true })`, `@YdbTenant(..., { primary: true })`). Пропуск, лишнее или неизвестное имя дают `PRIMARY_KEY_ORDER_MISMATCH` при разрешении метаданных (`forFeature`/`configureEntities`, до первого запроса к БД); дубликат и неверная форма — `PRIMARY_KEY_ORDER_INVALID` сразу при декорировании. Без опции порядок прежний: объявленные PK, затем shadow-компоненты в порядке объявления связей. `primaryKeyOrder` не наследуется подклассом (как `tableName`); подкласс со своим `@YdbEntity` может переупорядочить унаследованные PK, перечислив все колонки, включая добавленные. Порядок задаётся до первой записи: YDB не умеет менять PK на месте — для существующей таблицы нужен rebuild, а для per-tenant encrypted данных ещё и перешифрование (`pk:v1`/AAD привязаны к порядку).

```ts
import {
  describeEntityPrimaryKey,
  getEntityPrimaryKeyColumns,
} from '@ycforge/ydb-orm';

@YdbEntity('orders', { primaryKeyOrder: ['tenant_id', 'order_id'] })
class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') order_id!: string;
  @YdbPrimaryColumn('Utf8') tenant_id!: string;
}

getEntityPrimaryKeyColumns(Order); // ['tenant_id', 'order_id']
describeEntityPrimaryKey(Order);
// { entity: 'Order', tableName: 'orders', explicit: true,
//   order: ['tenant_id', 'order_id'],
//   columns: [
//     { name: 'tenant_id', type: 'Utf8', source: 'declared' },
//     { name: 'order_id', type: 'Uuid', source: 'declared' },
//   ] }
```

- `@YdbEncrypted({ blindIndex, lazy })` — поле шифруется перед записью и дешифруется после чтения; `blindIndex: true` (по умолчанию) добавляет synthetic колонку `{field}_bi` для поиска по хешу. Шифротекст хранится в колонке `Bytes` (raw bytes), тип из `@YdbColumn` для таких полей игнорируется. Опция `lazy: true` откладывает дешифровку: поле не дешифруется при SELECT (экономия CPU), plaintext возвращают `await entity.decryptField('field')` / `await entity.decryptLazyFields()` (результат кешируется в инстансе); `toJSON()`/`JSON.stringify()` бросают ошибку, пока lazy-поля не дешифрованы.
- `@YdbSecurityAAD()` — незашифрованное поле участвует в AAD (может применяться только к PK-колонкам).
- `@YdbJson()` — поле хранится как JSON-строка в `Utf8`; ORM автоматически сериализует/парсит значения. Нативные `Json`/`JsonDocument` доступны через `@YdbColumn('Json')` / `@YdbColumn('JsonDocument')`.
- `@OneToMany` / `@ManyToOne` / `@OneToOne` / `@ManyToMany` — relations; `@EagerLoad([...])` — batch-загрузка одним `IN (...)` запросом (без N+1). `@ManyToMany` требует `@JoinTable('join_table_name')` на владеющей стороне; join-таблица попадает в schema sync и миграции автоматически.
- `@YdbIndex({ columns, name?, unique?, cover? })` — вторичный индекс (GLOBAL SYNC); класс-декоратор, можно несколько. Имя по умолчанию `{table}__{col1}_{col2}`; `unique: true` даёт `GLOBAL UNIQUE SYNC`, `cover` — дополнительные COVER-колонки. Попадает в CREATE TABLE при schema sync и в `migration:generate` для новых таблиц.
- `@YdbEnum({ values, storage? })` — enum-колонка. `storage: 'Utf8'` (по умолчанию) хранит строковое значение enum; `storage: 'Int32'` — порядковый номер значения в `values`. Навешивается на свойство вместе с `@YdbColumn` соответствующего типа (`Utf8` или `Int32`).
- `@YdbCreateDateColumn()` / `@YdbUpdateDateColumn()` — колонка автоматически заполняется `new Date()`: `@YdbCreateDateColumn` — на вставке (при значении `undefined` → если задано явно, не перезаписывается); `@YdbUpdateDateColumn` — на вставке и на обновлении: `save()` существующей записи перезаписывает поле всегда, `updateBy` и `insertMany` заполняют только если значение не задано. Сам объявляет `Timestamp`, если тип колонки не задан явно.
- `@YdbTtl({ interval, column, unit? })` — декларативный TTL таблицы (класс-декоратор, один раз на класс). `interval` — ISO 8601 duration (`"PT2H"`, `"P30D"`); `column` — обязательная колонка, объявленная через `@YdbColumn` (типы `Date`/`Datetime`/`Timestamp` без `unit`, либо числовые `Uint32`/`Uint64`/`DyNumber` — тогда обязателен `unit`); `unit` — единица для числовой колонки (`seconds` | `milliseconds` | `microseconds` | `nanoseconds`). Генерирует секцию `WITH (TTL = Interval(...) ON column)` в CREATE TABLE. Ошибки формата бросаются сразу при декорировании, несовместимость со схемой сущности — при инициализации модуля.
- `@BeforeInsert` / `@AfterInsert` / `@BeforeUpdate` / `@AfterFind` / `@BeforeRemove` — lifecycle-хуки (метод-декораторы без скобок). Подробности и гарантии вызовов — в разделе [Lifecycle hooks](#lifecycle-hooks).

### Наследование метаданных

Правила наследования декораторов между родительским и дочерним классами (#92):

- **`@YdbEntity` не наследуется.** Сущностью является только класс, непосредственно декорированный `@YdbEntity`. Подкласс без собственного `@YdbEntity` — не сущность: он не наследует tableName родителя, не попадает в реестр и в expected-схемы schema sync/миграций, а Active Record-вызовы на нём падают с понятной ошибкой «is not decorated with @YdbEntity». Передавать такой класс в `forFeature`/`configureEntities`/список entities нельзя. Опции `@YdbEntity`, включая `primaryKeyOrder` и `ignoreGlobalPrefix`, — тоже own metadata: подкласс со своим `@YdbEntity` не наследует их и должен задать явно.
- **Колонки наследуются** (`@YdbColumn`, `@YdbPrimaryColumn`, `@YdbEncrypted`, `@YdbSecurityAAD`, `@YdbJson`, `@YdbEnum`, timestamp-декораторы, lifecycle-хуки): дочерний класс получает объединение метаданных предков, переопределение на наследнике не меняет родителя (copy-on-write). Повторы и переопределения: `@YdbEnum` — last-write-wins, AAD/PK — дедупликация по имени поля.
- **`@YdbIndex` и `@YdbTtl` не наследуются** — они привязаны к физической таблице класса. Класс со своим `@YdbEntity` начинает без индексов и TTL и объявляет свои явно; это гарантирует, что индексы/TTL родителя (возможно, по чужим или переопределённым колонкам) никогда не попадут в DDL дочерней таблицы.
- **`@EagerLoad` наследуется объединением**: связи родителя сохраняются, список ребёнка дополняет их без повторов (первое объявление выигрывает).
- **Дубликат tableName у двух разных сущностей** (например, родитель и наследник, декорированные одним именем) — ошибка `Duplicate table name "..."` при построении схемы (`buildExpectedSchemas`): sync/verify/`migration:generate` всегда работают с ровно одной ожидаемой схемой на таблицу.

```ts
@YdbEntity('events')
@YdbTtl({ interval: 'P30D', column: 'created_at' })
class EventEntity extends YdbBaseEntity {
  /* ... */
}

// Своя таблица: колонки родителя наследуются, TTL/индексы — нет
@YdbEntity('audit_events')
class AuditEventEntity extends EventEntity {
  /* ... */
}

// Ошибка: Duplicate table name "events"
@YdbEntity('events')
class BrokenChildEntity extends EventEntity {
  /* ... */
}
```

```ts
@YdbEntity('photos')
@EagerLoad(['tags'])
class Photo extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') uuid: string;
  @YdbColumn('Utf8') title: string;

  @ManyToMany(() => Tag, (tag) => tag.photos)
  @JoinTable('photo_tag')
  tags: Tag[];
}

@YdbEntity('tags')
class Tag extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') uuid: string;
  @YdbColumn('Utf8') name: string;

  @ManyToMany(() => Photo, (photo) => photo.tags)
  photos: Photo[];
}
```

## Lifecycle hooks

Декораторы `@BeforeInsert`, `@AfterInsert`, `@BeforeUpdate`, `@AfterFind`, `@BeforeRemove` навешивают хуки на методы сущности. Семантика вызовов единая для всех путей чтения и записи:

| Хук             | Когда вызывается                                                                                                                                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@BeforeInsert` | `save()` новой сущности; каждый элемент `insertMany()` — до валидации, шифрования и формирования параметров, мутации полей попадают в БД                                                                                         |
| `@AfterInsert`  | после успешной записи (`insert()`, каждый элемент `insertMany()`)                                                                                                                                                                |
| `@BeforeUpdate` | `save()` существующей сущности (по PK)                                                                                                                                                                                           |
| `@AfterFind`    | все пути чтения: `find()`/`findOneBy()`, `findAll()`/`findBy()`, `query().getMany()`/`getOne()`, а также внутренние выборки — eager-загрузка связей и `loadRelations()` (batch `IN (...)`) и загрузка инстанса внутри `delete()` |
| `@BeforeRemove` | только `delete()`; сущность предварительно загружается через `find()`                                                                                                                                                            |

Гарантии:

- `@AfterFind` вызывается **ровно один раз** для каждого инстанса в рамках операции чтения и **не вызывается при пустом результате**.
- Порядок: хуки связанных сущностей срабатывают раньше хуков корневых; `@AfterFind` корневой сущности видит уже присоединённые связи.
- Глубина eager не меняется: связи загружаются только для сущностей выборки (один уровень). Связанные сущности получают свой `@AfterFind`, но их собственные eager-связи догружаются только явным `loadRelations()`/отдельным запросом — это исключает бесконечную рекурсию на циклических/self-referencing связях.
- `updateBy()` и `deleteBy()` — массовые операции: per-entity хуки для затронутых строк не вызываются. Если нужна бизнес-логика на каждую строку — используйте `save()`/`delete()` или выполняйте её явно до bulk-вызова.
- `count()`, `updateBy()`, `deleteBy()` не загружают сущности, поэтому хуков чтения/удаления у них нет.

```ts
@YdbEntity('users')
class User extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') uuid: string;
  @YdbColumn('Utf8') name?: string;

  @BeforeInsert
  normalize() {
    this.name = this.name?.trim();
  }

  @AfterFind
  touch() {
    // вызывается и для корневых сущностей, и для eager/lazy relations
  }
}
```

## Шифрование

Провайдеры передаются в опции модуля/standalone-конфиг:

```ts
{
  encryptionProvider: myEncryptionProvider,   // { encrypt(value, aad, ctx) → Uint8Array, decrypt(ciphertext, aad, ctx) → string }
  blindIndexProvider: myBlindIndexProvider,   // { hash(value, ctx) → string }
}
```

`encrypt` возвращает raw ciphertext (`Uint8Array`), который ORM пишет в колонку `Bytes`
(без base64-кодирования — экономия ~33% по сравнению с `Utf8`). `decrypt` принимает
`Uint8Array` из колонки `Bytes`. Blind index (`{field}_bi`) — обычная `Utf8`-колонка.

Тестовая заглушка `TestOnlyEncryptionProvider` (без реальной криптографии, с громким
WARNING при использовании) вынесена в отдельный dev-пакет
[`@ycforge/js-dev-tools`](https://github.com/ycforge/js-dev-tools) — подключайте её
только в тестах через `devDependencies`. Готовые боевые провайдеры (AES-256-GCM,
HMAC-SHA256, KMS) — в пакете `@ycforge/orm-security-providers`.

При `updateBy()` для зашифрованного поля все компоненты PK должны быть заданы
прямыми равенствами или `{ $eq: value }` на верхнем уровне where. AAD берётся из
тех же однозначных значений. `aadOverride` меняет только дополнительный AAD и
не отключает привязку к PK. Для массового изменения зашифрованного поля нужно
читать строки и вызывать `save()` для каждой (при необходимости в одной транзакции).
Очистка поля через `null` не создаёт ciphertext и допускает массовый фильтр.

**`updateBy()` не меняет `@YdbSecurityAAD`-поля.** AAD аутентифицируется в каждом ciphertext, а bulk-обновление не перешифровывает существующие значения. Поэтому патч, содержащий AAD-поле (обычно это PK), отвергается до выполнения запроса: иначе строки стали бы нерасшифровываемыми. Используйте `save()` для перешифровки сущности или обновляйте только не-AAD поля.

**Контракт `updateBy()` для lazy-полей — только plaintext.** В отличие от `save()`, `updateBy()` принимает обычный патч и не знает, что значение скопировано из ещё не расшифрованного `@YdbEncrypted({ lazy: true })` поля. Поэтому ciphertext (`Uint8Array`/`Buffer`) в патче отвергается до выполнения запроса: сначала получите plaintext через `await entity.decryptField('field')` / `await entity.decryptLazyFields()` и передайте его, либо не включайте поле в патч, чтобы оставить значение в БД без изменений. Обычные `string`/`number`/`boolean` значения шифруются как прежде.

Этот режим (далее — **Legacy**) сохранён без изменений на всё время `2.x`.
Трёхуровневое envelope-шифрование (`MEK → TEK → EEK`) описано в следующем
разделе; оно включается только явной опцией `encryption` и не меняет поведение
существующих приложений.

## Envelope-шифрование (MEK → TEK → EEK)

Начиная с 2.0.0 ядро поддерживает алгоритм-независимое envelope-шифрование с
тремя уровнями ключей:

```text
MEK (master) → TEK (tenant) → EEK (entity) → данные
```

Ядро `@ycforge/ydb-orm` владеет метаданными, хранением ключей, маршрутизацией
провайдеров, кешем, интеграцией с CRUD, job-движком и восстановлением. Самих
криптоалгоритмов в ядре нет: боевые и локальные реализации живут в отдельном
пакете [`@ycforge/orm-security-providers`](../orm-security-providers/README.md).

| Уровень | Ключ                   | Где хранится                                                           |
| ------- | ---------------------- | ---------------------------------------------------------------------- |
| MEK     | Master Encryption Key  | Внешний KMS/HSM или локальный секрет; ключевой материал в YDB не пишется |
| TEK     | Tenant Encryption Key  | Обёрнутый (wrapped) TEK в таблице ключей своего keyspace                |
| EEK     | Entity Encryption Key  | Обёрнутый EEK в конверте строки (`_ydb_envelope`)                       |

Режимы (глобально или на сущность):

| Режим        | Путь ключа               | Tenant binding        | EEK                    |
| ------------ | ------------------------ | --------------------- | ---------------------- |
| `legacy`     | провайдер → данные       | не требуется          | нет                    |
| `full`       | MEK → TEK → EEK → данные | ровно один            | да, обёрнут TEK        |
| `per-tenant` | MEK → TEK → данные       | ровно один            | нет                    |
| `per-entity` | MEK → EEK → данные       | не требуется          | да, обёрнут напрямую MEK |

Отсутствие объекта `encryption` в опциях означает `mode: 'legacy'`. Новый
режим никогда не включается молча: при наличии `encryption` поле `mode`
обязательно.

### Конфигурация подключения

```ts
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';
import type { YdbEncryptionOptions } from '@ycforge/ydb-orm';

// 32 байта каждый; в реальном приложении — из секрет-хранилища.
const stack = createLocalEnvelopeStack({
  masterKey,
  hmacKey,
  providerPrefix: 'acme.local',
});

const encryption: YdbEncryptionOptions = {
  mode: 'full',
  master: {
    readProviders: [stack.master],
    writeProvider: stack.master,
  },
  data: {
    readProviders: [stack.data],
    writeProvider: stack.data,
  },
  blindIndex: {
    readProviders: [stack.blindIndex],
    writeProvider: stack.blindIndex,
  },
  eekLifetime: 'persistent',
  keyCache: { enabled: true, ttlMs: 300_000, maxEntries: 1000 },
  jobs: {
    batchSize: 100,
    leaseMs: 120_000,
    heartbeatMs: 30_000,
    tableName: 'ydb_encryption_jobs',
  },
  audit: { tableName: 'ydb_encryption_audit' },
  legacy: {
    encryptionProvider: legacyProvider,
    blindIndexProvider: legacyBlindIndexProvider,
    readFallback: false,
  },
};
```

Standalone: `configureEntities(entities, { executor, encryption })`.
NestJS: `YdbOrmModule.forRoot({ useFactory: () => ({ ..., encryption }) })`.

Значения по умолчанию:

| Опция                     | По умолчанию                  |
| ------------------------- | ----------------------------- |
| `eekLifetime`             | `persistent`                  |
| `keyCache.enabled`        | `true`                        |
| `keyCache.ttlMs`          | `300_000` (5 минут)           |
| `keyCache.maxEntries`     | `1000` на ORM scope           |
| `jobs.batchSize`          | `100` (допустимо 1..10000)    |
| `jobs.leaseMs`            | `120_000`                     |
| `jobs.heartbeatMs`        | `30_000` (должно быть < leaseMs) |
| `jobs.tableName`          | `ydb_encryption_jobs`         |
| `audit.tableName`         | `ydb_encryption_audit`        |
| `legacy.readFallback`     | `false` для нового режима     |

`writeProvider` автоматически входит в соответствующий read-набор, даже если
не перечислен в `readProviders`. Провайдеры — это **экземпляры**; в
per-entity декораторе указываются только их стабильные **ID**.

#### Сосуществование с Legacy

Старые опции (`encryptionProvider`, `blindIndexProvider`, `aadFormat`,
`aadReadFallback`) продолжают работать.

- Только старые опции ⇒ `mode: 'legacy'` и прежнее поведение байт-в-байт.
- `encryption.legacy.encryptionProvider` и верхнеуровневый
  `encryptionProvider` могут быть заданы одновременно только как один и тот же
  объект; иначе bootstrap завершается `ENCRYPTION_MODE_INVALID`.
- `legacy.readFallback: true` без разрешимого legacy-провайдера ⇒
  `ENCRYPTION_LEGACY_PROVIDER_MISSING` на bootstrap.
- `aadReadFallback` (формат AAD) и `legacy.readFallback` (схема строки) —
  независимые настройки.

#### Переопределение на сущность

```ts
import { YdbEncryption, YdbBaseEntity, YdbEntity } from '@ycforge/ydb-orm';

@YdbEntity('orders')
@YdbEncryption({
  mode: 'full',
  eekLifetime: 'persistent',
  providers: {
    master: { read: ['acme.yandex-kms:new', 'acme.yandex-kms:old'], write: 'acme.yandex-kms:new' },
    data: { read: ['acme.aes-gcm:v2', 'acme.aes-gcm:v1'], write: 'acme.aes-gcm:v2' },
    blindIndex: { read: ['acme.hmac:v2', 'acme.hmac:v1'], write: 'acme.hmac:v2' },
  },
  legacy: { readFallback: true },
})
export class Order extends YdbBaseEntity {
  // ...
}
```

Приоритет: декоратор сущности → `encryption` подключения → значения по
умолчанию. Read-наборы могут только сужать реестр подключения: неизвестный ID
даёт `ENCRYPTION_PROVIDER_NOT_REGISTERED`, эффективный write-провайдер обязан
входить в read-набор (`ENCRYPTION_MODE_INVALID`). Переопределять провайдера или
режим на уровне поля нельзя — `@YdbEncrypted` остаётся единственным полевым
декоратором.

### Матрица валидации режимов

| Режим                    | Tenant binding | master | data | Legacy-провайдеры | Итог                       |
| ------------------------ | -------------- | ------ | ---- | ----------------- | -------------------------- |
| `legacy`                 | опционально    | не нужен | не нужен | нужен для полей | допустим                |
| `full`                   | ровно 1        | нужен  | нужен | опционально       | допустим                   |
| `per-tenant`             | ровно 1        | нужен  | нужен | опционально       | допустим                   |
| `per-entity`             | ≤ 1 (не для ключей) | нужен | нужен | опционально  | допустим                   |
| `full` / `per-tenant` без binding | 0     | —      | —    | —                 | `ENCRYPTION_TENANT_REQUIRED` |
| любая с ≥ 2 binding      | ≥ 2            | —      | —    | —                 | `ENCRYPTION_TENANT_AMBIGUOUS` |
| новый режим без master/data | —           | нет    | нет  | —                 | `ENCRYPTION_MODE_INVALID`  |

Все эти проверки выполняются на bootstrap — до создания драйвера в NestJS и до
привязки сущностей в `configureEntities`. `eekLifetime` для `per-tenant`
игнорируется.

### Tenant-метаданные

Tenant — это keyspace, к которому криптографически привязаны строки. Одна
сущность может иметь не более одного binding.

#### Локальная сущность tenant-а

```ts
import {
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantEntity,
} from '@ycforge/ydb-orm';

@YdbTenantEntity({ name: 'org' }) // keysTable: 'org_tenant_keys'
@YdbEntity('organizations')
export class Organization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;
}
```

`@YdbTenantEntity()` без аргументов берёт `name` из имени таблицы
(`@YdbEntity`), а `keysTable` — из `${name}_tenant_keys`. Класс обязан
наследовать `YdbBaseEntity` и иметь `@YdbEntity`; собственные зашифрованные
поля такой сущности используют её же keyspace (self-binding).

#### Внешний (extended) tenant

Если бизнес-сущности tenant-а в этой БД нет:

```ts
import { YdbExtendedTenant, YdbExtendedTenantPK } from '@ycforge/ydb-orm';

@YdbExtendedTenant('org', { keysTable: 'org_tenant_keys' })
export class OrganizationTenant {
  @YdbExtendedTenantPK('Uuid')
  declare id: string;

  @YdbExtendedTenantPK('Utf8')
  declare regionId: string;
}
```

Класс-дескриптор не наследует `YdbBaseEntity`, для него не создаётся ни
репозиторий, ни таблица данных. Порядок PK — порядок объявления. Дескриптор
попадает в схему только если на него ссылается сконфигурированная сущность.

#### Навигационный binding

```ts
@YdbEntity('orders')
export class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbTenant(() => Organization)
  declare organization: Organization;
}
```

`@YdbTenant` регистрирует `ManyToOne`-семантику и создаёт shadow-FK-колонки по
PK цели: `organizationId`, а для составного PK — `organizationRegionId` (порядок
PK цели сохраняется). Значения читаются из полного или частичного объекта:
`order.organization = { id } as Organization` достаточно. Второй `@ManyToOne`
на том же свойстве запрещён. `@YdbTenant(() => Org, { primary: true })` включает
все сгенерированные FK в собственный PK сущности.

#### Скалярный binding

```ts
@YdbColumn('Uuid')
@YdbTenantKey(() => OrganizationTenant, (tenant) => tenant.id)
declare organizationId: string;

@YdbColumn('Utf8')
@YdbTenantKey(() => OrganizationTenant, (tenant) => tenant.regionId)
declare organizationRegionId: string;
```

Несколько `@YdbTenantKey` на один дескриптор образуют один составной binding;
порядок — порядок PK дескриптора. Тип колонки обязан точно совпадать с типом
соответствующего PK. Колонка может входить в собственный PK сущности.

Инварианты: для `full`/`per-tenant` кортеж tenant-а обязателен и не может быть
`null` (иначе `ENCRYPTION_TENANT_REQUIRED` до шифрования); несовпадение сырых FK
и tenant-а из конверта при чтении — `ENCRYPTION_TENANT_BINDING_MISMATCH`.
Tenant binding — это криптографическое разделение, **не** авторизация: доступ
по-прежнему проверяет приложение.

### Провайдеры: контракты, стабильные ID, реестр

Три роли:

| Роль        | Интерфейс                      | Что делает                                             |
| ----------- | ------------------------------ | ------------------------------------------------------ |
| master (MEK) | `YdbMasterKeyProvider`        | wrap/unwrap TEK и per-entity EEK                        |
| data        | `YdbDataCryptoProvider`        | генерация TEK/EEK, wrap EEK под TEK, encrypt/decrypt    |
| blind index | `YdbEnvelopeBlindIndexProvider` | детерминированный hash по preimage, который строит ORM |

```ts
interface YdbMasterKeyProvider {
  readonly providerId: string;
  wrapKey(request: YdbMasterWrapKeyRequest): Promise<YdbMasterWrapKeyResult>;
  unwrapKey(request: YdbMasterUnwrapKeyRequest): Promise<Uint8Array>;
  generateWrappedKey?(request: YdbMasterGenerateWrappedKeyRequest): Promise<YdbMasterGenerateWrappedKeyResult>;
}

interface YdbDataCryptoProvider {
  readonly providerId: string;
  readonly keyFormatId: string;
  generateKey(request: { purpose: 'tek' | 'eek'; signal?: AbortSignal }): Promise<{ keyMaterial: Uint8Array; keyFormatId: string }>;
  wrapKey(request: YdbDataWrapKeyRequest): Promise<YdbDataWrapKeyResult>;
  unwrapKey(request: YdbDataUnwrapKeyRequest): Promise<Uint8Array>;
  encrypt(request: YdbDataEncryptRequest): Promise<YdbDataEncryptResult>;
  decrypt(request: YdbDataDecryptRequest): Promise<string>;
}
```

Правила:

- `providerId` — стабильная непустая строка (`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`),
  попадает в конверты и строки ключей. Случайные/символьные ID запрещены.
- Два разных экземпляра с одним ID в одном реестре ⇒
  `ENCRYPTION_PROVIDER_ID_DUPLICATE` на bootstrap.
- `keyFormatId` описывает интерпретацию ключевого материала. Запись под
  существующим TEK/EEK требует совпадения формата, иначе
  `ENCRYPTION_PROVIDER_INCOMPATIBLE` до доступа к данным. Смена формата
  возможна только через новую генерацию ключа (ротация), а не переинтерпретацию
  старых байтов.
- Реестр строится из опций: write-провайдер добавляется в read-map, ID
  заморожены, per-entity read-наборы — только подмножества.
- Ротация провайдеров поддерживается стабильными ID: старые и новые провайдеры
  регистрируются одновременно; обычная запись использует write-провайдер, чтение
  выбирает провайдера по ID из конверта (без перебора всех провайдеров).

Ошибки провайдеров (`YdbEncryptionProviderError`):

| Код                           | Поведение ORM                                                        |
| ----------------------------- | -------------------------------------------------------------------- |
| `CRYPTO_AUTHENTICATION_FAILED` | только он может запустить настроенный fallback дополнительного AAD |
| `CRYPTO_KEY_NOT_FOUND`         | у ORM-ключа → `ENCRYPTION_KEY_NOT_FOUND`, без key bytes             |
| `CRYPTO_KEY_DISABLED`          | fail closed; у ORM-ключа → `ENCRYPTION_KEY_DISABLED`                |
| `CRYPTO_INVALID_KEY_REFERENCE` | fail до повторного доступа к данным                                  |
| `CRYPTO_PROVIDER_UNAVAILABLE`  | без автоматической смены AAD/провайдера и без Legacy-downgrade       |
| `CRYPTO_UNSUPPORTED_OPERATION` | ошибка операции или bootstrap для статических путей                  |

Коды `YdbEncryptionError` (`code`, стабильный машинный канал; сообщение
начинается с кода, key bytes/plaintext в него не попадают):

| Код                                        | Когда возникает                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| `ENCRYPTION_MODE_INVALID`                  | несовместимая комбинация режима/провайдеров/ключа, ошибка конфигурации |
| `ENCRYPTION_PROVIDER_ID_DUPLICATE`         | два разных провайдера с одним ID в одном реестре                       |
| `ENCRYPTION_PROVIDER_NOT_REGISTERED`       | конверт ссылается на незарегистрированный provider ID                  |
| `ENCRYPTION_PROVIDER_INCOMPATIBLE`         | несовместимый `keyFormatId`/capability или ответ провайдера            |
| `ENCRYPTION_TENANT_REQUIRED`               | обязательный tenant binding отсутствует/неполон                        |
| `ENCRYPTION_TENANT_AMBIGUOUS`              | объявлено более одного binding/keyspace                                |
| `ENCRYPTION_TENANT_UNRESOLVED`             | поиск/update не может определить tenant без дополнительных данных      |
| `ENCRYPTION_TENANT_BINDING_MISMATCH`       | сырые tenant FK не совпадают с tenant-ом конверта                      |
| `ENCRYPTION_ENVELOPE_INVALID`              | разбор/версия/схема/согласованность конверта                           |
| `ENCRYPTION_KEY_NOT_FOUND`                 | точная версия TEK/EEK/MEK недоступна                                   |
| `ENCRYPTION_KEY_DISABLED`                  | ключ отключён                                                          |
| `ENCRYPTION_CURRENT_KEY_DISABLED`          | запись требует текущий TEK, но он отключён                             |
| `ENCRYPTION_LEGACY_DISABLED`               | Legacy-строка, а `legacy.readFallback` выключен                        |
| `ENCRYPTION_LEGACY_PROVIDER_MISSING`       | `readFallback` включён без legacy-провайдера                           |
| `ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE` | попытка убрать провайдера, на который ещё ссылаются данные             |
| `ENCRYPTION_ROTATION_CONFLICT`             | конкурентное изменение current-версии                                   |
| `ENCRYPTION_JOB_LEASE_LOST`                | lease/fencing token больше не валиден                                  |
| `ENCRYPTION_JOB_STATE_INVALID`             | недопустимый переход job-а/стратегия (в т.ч. `backfillLegacy`)         |
| `ENCRYPTION_KEY_REFERENCED`                | destroy заблокирован живыми ссылками/незавершёнными job-ами            |
| `ENCRYPTION_ESCROW_WRITE_FAILED`           | сбой escrow sink до коммита батча                                      |
| `ENCRYPTION_RECOVERY_INCOMPATIBLE`         | export/строка/провайдер/привязка несовместимы                          |
| `ENCRYPTION_CACHE_INVALID`                 | в кеше неверный тип ciphertext или нет binding-колонки                 |
| `ENCRYPTION_TENANT_MOVE_REQUIRED`          | массовая смена tenant-а через общий `where` вместо явного job-а        |

#### Кеш ключей

- В процессе, на каждый ORM scope; LRU с TTL (по умолчанию 5 минут, 1000
  записей).
- Ключ кеша: scope, tenant, канонический tenant PK, `tekId`, `tekVersion`,
  data-provider и `keyFormatId`.
- Одновременные промахи объединяются (singleflight) — один unwrap на ключ.
- Кешируется только plaintext TEK. MEK и EEK не кешируются.
- `enabled: false` полностью отключает сохранение.
- Освобождение/истечение/`dispose()` затирает буферы best-effort; managed
  runtime может сохранить копию.
- Отключение TEK очищает локальный кеш процесса. Другие процессы могут
  использовать уже закешированный ключ до истечения TTL — это документированная
  граница отзыва.

### Хранение

#### Таблица ключей keyspace

Имя — `keysTable` дескриптора (по умолчанию `${tenantName}_tenant_keys`).
PK: `(колонки tenant PK…, key_version Int64)`.

Строка состояния `key_version = 0` (без ключевого материала):

| Колонка           | Смысл                                  |
| ----------------- | -------------------------------------- |
| `tek_id`          | текущее семейство TEK                  |
| `current_version` | версия для новых записей               |
| `latest_version`  | high-water mark, запрещает переиспользование версий |
| `created_at`, `updated_at` | служебные метки               |

Строки версий `key_version > 0`: `tek_id`, `status` (`enabled`/`disabled`),
`wrapped_key`, `mek_provider_id`, `mek_id`, `mek_version`, `data_provider_id`,
`key_format_id`, `wrap_algorithm_id`, `created_at`, `disabled_at`.

Инварианты: версия 0 не содержит `wrapped_key`; состояние и первая версия
создаются одной `serializableReadWrite` транзакцией; ротация меняет
`current_version` через optimistic CAS; уничтожение версии не сбрасывает
`latest_version`.

#### Колонки строки

Каждая «включённая» (enrolled) сущность получает две синтетические колонки:

| Колонка           | Тип             | Смысл                                              |
| ----------------- | --------------- | -------------------------------------------------- |
| `_ydb_enc_scheme` | `Utf8`, nullable | `full` / `per-tenant` / `per-entity`; `NULL` — Legacy |
| `_ydb_envelope`   | `Bytes`, nullable | канонический UTF-8 JSON конверта                  |

Колонки входят в schema sync, миграции и дампы, скрыты из инстансов и
`toJSON()`, маскируются в логах. Пользовательские колонки с префиксом `_ydb_`
запрещены (`ENCRYPTION_MODE_INVALID`).

Enrollment: сущность включена, если у неё есть `@YdbEncryption` **или**
эффективный режим подключения не `legacy`. Legacy-only сущность без декоратора
сохраняет прежнюю физическую схему байт-в-байт.

#### Служебные таблицы job-ов и аудита

`ydb_encryption_jobs` (имя настраивается): `job_id` PK, `kind`, `state`
(`pending|running|completed|failed`), `entity_name`, `table_name`, `keyspace`,
`tenant_pk`, `strategy`, `target_ref`, `checkpoint`, `lease_owner`,
`lease_expires_at`, `fencing_token`, `dedupe_key`, `error_code`,
`error_message`, `created_at`, `updated_at`, `completed_at`, `manifest`,
`verification_state`, `rows_processed`, `batches_processed`.
`checkpoint` — канонический `pk:v1` последней обработанной строки; `target_ref`
и `manifest` — канонический JSON без ключевого материала;
`verification_state` — чекпоинт проверки завершения, `rows_processed` и
`batches_processed` — счётчики job-а.

`ydb_encryption_audit`: `audit_id` PK, `operation`, `keyspace`, `tenant_pk`,
`tek_id`, `tek_version`, `actor`, `at`, `details` (санитизированный JSON).
Таблица append-only: ORM не делает UPDATE/DELETE.

#### Формат конверта

```json
{
  "format": "ydb-orm.envelope/v1",
  "mode": "full",
  "tenant": { "name": "org", "primaryKeyValue": "[\"pk:v1\",[[\"id\",\"Uuid\",\"550e8400-e29b-41d4-a716-446655440000\"]]]" },
  "eek": {
    "id": "eek-family-id",
    "version": "1",
    "keyFormatId": "ycforge.raw-aes-256:v1",
    "wrappedKey": "AAECAwQFBgcICQ==",
    "wrapping": {
      "kind": "tek",
      "reference": {
        "providerId": "acme.aes-gcm:v1",
        "tenantName": "org",
        "tenantPrimaryKeyValue": "[\"pk:v1\",[[\"id\",\"Uuid\",\"550e8400-e29b-41d4-a716-446655440000\"]]]",
        "tekId": "tek-family-id",
        "tekVersion": "3"
      }
    }
  },
  "fields": {
    "secret": {
      "providerId": "acme.aes-gcm:v1",
      "key": { "kind": "eek", "eekId": "eek-family-id", "eekVersion": "1" }
    }
  }
}
```

- `full`: есть `tenant` и `eek` (`wrapping.kind = 'tek'`), поля ссылаются на EEK.
- `per-tenant`: есть `tenant`, нет `eek`; каждое поле ссылается на точную версию TEK.
- `per-entity`: нет `tenant`, `eek.wrapping.kind = 'mek'`, поля ссылаются на EEK.

Канонический JSON: ключи объектов сортируются рекурсивно по code point, без
незначащих пробелов; бинарные значения — стандартный padded base64; версии —
десятичные строки. Парсер отклоняет дубликаты ключей, неизвестный формат/режим и лишние поля,
а также размер > 1 MiB; читатель дополнительно сверяет `_ydb_enc_scheme` с
`envelope.mode` (все случаи — `ENCRYPTION_ENVELOPE_INVALID`). Метаданные конверта считаются недоверенными до
успешной аутентификации: они выбирают кандидатов, но не дают plaintext.

#### AAD и привязка

Каждое поле аутентифицируется версионированной length-prefixed привязкой
`ydb-orm:enc:v1`: формат конверта, режим, имя сущности, таблица, полный PK,
имя поля, провайдер, точная ссылка на ключ (TEK/EEK), tenant name/PK и
дополнительный пользовательский AAD.

`aadOverride` заменяет **только** дополнительный компонент; обязательная
привязка к PK/tenant/полю не отключается. `aadReadFallback` применяется только к
дополнительному компоненту и только после `CRYPTO_AUTHENTICATION_FAILED`.
Обёртки ключей привязаны к keyspace/tenant, `tekId`/`tekVersion` (для TEK) и к
таблице/PK/`eekId`/`eekVersion`/родителю (для EEK). Изменяемое состояние
(`enabled`, current pointer, job state) в AAD не входит.

### CRUD

- **insert**: проверяется полный PK и tenant-кортеж; при необходимости
  создаётся TEK; для `full` создаётся EEK и оборачивается под текущий TEK, для
  `per-entity` — напрямую под MEK, для `per-tenant` поля шифруются текущим TEK.
  Создание состояния TEK, первой версии и строки данных атомарно в одной
  транзакции; параллельные создатели сталкиваются на PK и используют
  победителя.
- **save**: неизменённые зашифрованные поля могут сохранять ciphertext, пока
  привязка валидна. Полная перезагрузка всех зашифрованных полей (включая lazy и
  невыбранные проекцией) требуется при смене режима/tenant-а, `per-write` EEK,
  явной ротации EEK, конверсии Legacy и любом изменении обязательной привязки.
  Для `full` + `persistent` обычный save переиспользует EEK; если текущий TEK
  изменился, EEK перевыпускается под текущий TEK, чтобы строка не «откатилась».
  Для `per-tenant` изменённые поля используют текущий TEK, неизменённые
  сохраняют старые версии/провайдеров.
- **insertMany**: пакеты, создающие ключи, коммитят ключи и строки в одной
  транзакции; поиск TEK дедуплицируется singleflight; план шифрования на строку
  неизменяем, поэтому retry не генерирует новые IV/ключи.
- **updateBy**: для зашифрованного патча нужны все компоненты PK. Tenant
  определяется по фиксированным FK в `where`, иначе проекцией по полному PK,
  иначе `ENCRYPTION_TENANT_UNRESOLVED`. Смена tenant-а через общий `where`
  запрещена (`ENCRYPTION_TENANT_MOVE_REQUIRED`) — используйте явный job.
- **Чтение**: всегда читаются PK, tenant FK, scheme/envelope и AAD-колонки.
  Порядок: scheme → Legacy dispatch (только при разрешённом fallback) → разбор
  конверта → сверка tenant-а → точные версии TEK/EEK (никогда не «текущие по
  умолчанию») → провайдер по ID → аутентификация и расшифровка. Отсутствующий
  провайдер — `ENCRYPTION_PROVIDER_NOT_REGISTERED`, без trial-расшифровки.
- **lazy**: прежнее поведение `decryptField`/`decryptLazyFields`/`toJSON`; в
  fingerprint входят режим, формат, PK, tenant, ссылка на ключ и AAD.
- **relations**: eager/lazy выборки дочерних сущностей включают
  scheme/envelope/tenant-колонки и проходят тот же decrypt pipeline.
- **кеш запросов**: хранит только ciphertext (`Uint8Array`) и сырые
  scheme/envelope/tenant-колонки; plaintext в кеш не попадает. Проверяется
  miss→hit для каждого режима, lazy и non-lazy.
- **delete/count**: удаление не удаляет и не отключает ключи; count не
  расшифровывает строки.

#### Перенос tenant-а

Смена tenant-а через `save()` или `updateBy()` с полным PK — прозрачная
операция в одной `serializableReadWrite` транзакции: чтение строки, расшифровка
старой привязкой, создание/выбор TEK нового tenant-а, новая генерация EEK для
`full`, перешифровка всех полей, пересчёт всех tenant-domain blind index (даже
если plaintext не изменился), атомарный UPDATE с CAS по старому конверту.

Массовый перенос — только явный job (`moveTenant()` /
`encryption:tenant:move`): bounded keyset-батчи, чекпоинты, безопасный retry,
`run({ signal })`. Общий `updateBy` по `where` его не выполняет.

#### Blind index

Для `full`/`per-tenant` preimage версионирован и разделён по tenant-у:
`bd1:<len>:<tenantName>:<len>:<tenantPk>:<len>:<plaintext>` (все длины —
length-prefix, без коллизий разделителей). Для `per-entity` —
`bd1e:<len>:<table>:<len>:<plaintext>`. Legacy сохраняет исторический preimage
без tenant-домена.

- Ротация TEK/EEK не меняет blind index; перенос tenant-а пересчитывает все
  tenant-domain значения.
- Поиск: если tenant FK зафиксированы в `where` — дополнительный запрос не
  нужен; если зафиксирован полный PK — ORM сначала читает tenant проекцией;
  иначе `ENCRYPTION_TENANT_UNRESOLVED`. Кросс-tenant `$or`/`$in` не
  поддерживается.
- При `legacy.readFallback: true` равенство ищется по обоим кандидатам:
  `field_bi IN ($legacy_hash, $tenant_domain_hash)`.
- При `legacy.readFallback: false` legacy-кандидат в поиск **не добавляется**:
  Legacy-строка просто не совпадает по blind index и может отсутствовать в
  результатах без ошибки. Это отличается от чтения конкретной Legacy-строки по
  PK/полному ключу в enrolled-сущности с новым режимом — такое чтение падает
  `ENCRYPTION_LEGACY_DISABLED`. Оба поведения — осознанная цена выключенного
  fallback; включайте его на время миграции, пока Legacy-строки ещё нужны.
- При миграции blind-index провайдера запись идёт только через write-провайдер,
  поиск — по кандидатам всех read-провайдеров и включённых доменов,
  дедуплицированных в параметризованный `IN`. `null` очищает `_bi`.

#### Конверсия Legacy

Строка Legacy в enrolled-сущности (`_ydb_enc_scheme IS NULL`) при обычном
полном `save()` конвертируется в текущий режим: строка перечитывается целиком в
`serializableReadWrite` (включая lazy/невыбранные поля) и перезаписывается с
CAS по старому конверту/`NULL`. При `legacy.readFallback: false` чтение такой
строки даёт `ENCRYPTION_LEGACY_DISABLED`.

### Ротация, escrow и восстановление

Программный API — `YdbEncryptionManager`:

```ts
const manager = getEncryptionManager(); // после configureEntities({ encryption })
// NestJS: @InjectEncryptionManager() manager: YdbEncryptionManager | undefined

await manager.init({ dryRun: true });          // идемпотентно; true — только чтение/план
// init() требует авторитетный schema inspector: в standalone передайте
// configureEntities({ encryptionSchemaInspector: syncer });
// в NestJS YdbSchemaSyncer подключён автоматически.
await manager.status({ keyspace: 'org' });     // только чтение
await manager.verify({ entity: 'Order' });     // только чтение

const job = await manager.rotateTek({
  keyspace: 'org',
  tenant: { id: organizationId },
  strategy: 'rewrap-eek',
});
await job.run({ signal });
await job.status();

// Каждый вызов создаёт job и возвращает handle: без run() работа не начнётся.
const rewrap = await manager.rewrapMek({ keyspaces: ['org'] });
await rewrap.run({ signal });

const eekJob = await manager.rotateEek({
  entity: 'Order',
  pk: { id: orderId },
  escrow: { outputPath: './eek.jsonl' },
});
await eekJob.run({ signal });

const move = await manager.moveTenant({
  entity: 'Order',
  from: { id: sourceOrganizationId },
  to: { id: targetOrganizationId },
});
await move.run({ signal });

const tenant = { id: organizationId };
await manager.disableTek({ keyspace: 'org', tenant, tekId, tekVersion: '2' });
await manager.enableTek({ keyspace: 'org', tenant, tekId, tekVersion: '2' });
await manager.destroyTek({ keyspace: 'org', tenant, tekId, tekVersion: '2', force: true });

await manager.resetJobLeasesAfterRestore({ workersStopped: true });
```

> **Ротация и стратегии.** Раздел описывает контракт релиза 2.0.0.
> `rotateTek`, `rewrapMek`, `rotateEek` и `moveTenant` только регистрируют job и
> возвращают `YdbEncryptionJobHandle`; выполнение запускает `handle.run()`.
> Построчное переписывание строк выполняют штатные
> `YdbEncryptionRotationStrategies`, которые входят в релиз и используются
> менеджером по умолчанию (включая CLI). Собственную реализацию можно подставить
> через `configureEntities({ encryptionStrategies })`,
> `createEncryptionManager({ strategies })` или Nest-токен
> `YDB_ENCRYPTION_STRATEGIES` — например, обёртку над корпоративным
> job-раннером. Менеджер, собранный вручную вообще без стратегий, работает
> fail closed (`ENCRYPTION_MODE_INVALID`), а не выполняет частичную ротацию.

#### Жизненный цикл TEK

| Состояние              | Новые записи                         | Расшифровка                         |
| ---------------------- | ------------------------------------ | ----------------------------------- |
| текущая + enabled      | разрешены                            | разрешена                           |
| не текущая + enabled   | не выбирается                        | разрешена                           |
| текущая + disabled     | запрещены до явной ротации           | падает после истечения локального/внешнего кеша |
| не текущая + disabled  | не выбирается                        | падает после истечения кеша         |

Новая версия создаётся `enabled`; ротация переключает `current_version`, старые
версии остаются `enabled`. Отключение текущей версии не продвигает старую;
включение старой не делает её текущей. `destroyTek` допустим только для
отключённой нетекущей версии без найденных ссылок и незавершённых job-ов,
сохраняет `latest_version` и пишет audit. Внешние версии MEK ORM никогда не
отключает и не уничтожает.

#### Стратегии ротации TEK

| Стратегия        | TEK                 | EEK                        | Ciphertext полей |
| ---------------- | ------------------- | -------------------------- | ---------------- |
| `rewrap-eek`     | новая текущая       | то же material, новая обёртка | без изменений |
| `reencrypt-data` | новая текущая       | новая генерация            | перешифрован     |

`rewrap-eek` допустим только для `full`; для `per-tenant` — только
`reencrypt-data`, иначе `ENCRYPTION_MODE_INVALID` до создания job-а/версии.
`rewrap-eek` **не заменяет** скомпрометированный материал EEK и ciphertext
полей — он только перевыпускает обёртку; это предупреждение выводится
оператору. Ротация разрешена при отключённой текущей версии (создание и
переключение на новую — единственный путь восстановления записи), но батчи,
которым нужен старый отключённый TEK, падают, пока его явно не включат; ротация
не включает старую версию неявно.

#### Job-движок

- ORM не запускает планировщик при bootstrap: job выполняет только явный
  `run()` в CLI-процессе, контейнере или Kubernetes Job.
- Аренда в БД: claim/heartbeat/batch-commit идут в `serializableReadWrite`;
  каждый job имеет монотонный `fencing_token`, который инкрементируется только
  при claim и проверяется CAS-ом в транзакции батча. Потеря аренды —
  `ENCRYPTION_JOB_LEASE_LOST`; устаревший worker не может закоммитить батч.
- Батчи по умолчанию 100 строк, детерминированная keyset-пагинация по полному
  PK, чекпоинт — `pk:v1` последней строки. Abort/SIGINT останавливает после
  безопасной границы батча; повторный запуск продолжает с чекпоинта.
- `BATCH UPDATE` для data-dependent перешифровки не используется; DDL — вне
  транзакций данных.
- `kind`: `createMissingTek`, `rotateTek`, `rewrapMek`, `rotateEek`,
  `moveTenant`; `backfillLegacy` зарезервирован и отклоняется в 2.0.0.
- Дедупликация зависит от вида и источника:
  - `createMissingTek` переиспользует pending/running job для того же keyspace и
    источника: discovery, точного набора явных tenant-ов (порядок не важен) или
    стабильного `sourceId` потока. Повторный потоковый запрос с тем же
    `sourceId` **отклоняется**, а не оборачивает новый iterable: продолжить
    нужно через `reattach: { jobId, sourceId }` (CLI `encryption:job:run --job`
    с тем же `--tenants-file`/`--from-entity`), чтобы не потерять чекпоинт.
  - `rotateTek` переиспользует pending/running job для того же
    keyspace/tenant/strategy.
  - `rewrapMek`, `rotateEek` и `moveTenant` не дедуплицируются: каждый вызов
    создаёт новый job (per-row/явные фильтры не входят в идентичность).
  - `completed`/`failed` job-ы никогда не дедуплицируются.

#### MEK rewrap и EEK rotation

`rewrapMek` перевыпускает обёрнутые TEK и per-entity EEK под новый MEK, не
перешифровывая ciphertext полей. Оба MEK-провайдера (старый и новый) должны быть
зарегистрированы. Каждая обёртка сохраняет фактическую версию MEK. Ошибка
распаковки старого MEK прерывает затронутый батч, не удаляет старую ссылку и
оставляет job возобновляемым; job не помечается completed.

`rotateEek` создаёт новую генерацию EEK для одной строки, перешифровывает все
поля, атомарно заменяет конверт; blind index меняется только по правилам домена
(при том же tenant-е — нет). Перед заменой EEK может быть выгружен в escrow.

#### Escrow выведенных EEK

Формат — JSONL, одна запись на строку, `format:
"ycforge.ydb-orm.retired-eek/v1"`. Запись содержит детерминированный `exportId`,
tenant (если есть), таблицу и полный PK, `eekId`/`eekVersion`/`keyFormatId`,
wrapped EEK (base64), точную исходную родительскую ссылку (TEK/MEK) или
получателя archival rewrap, метаданные полей и время экспорта. Plaintext ключей
не выгружается никогда.

- Доставка **at-least-once**: sink пишется и `flush()`-ится до коммита
  соответствующего батча; сбой sink отменяет батч (`ENCRYPTION_ESCROW_WRITE_FAILED`).
  Повтор после неопределённого коммита может дать дубликаты с тем же
  `exportId` — потребитель дедуплицирует по нему.
- `YdbJsonlRetiredEekSink.open({ path })` создаёт файл эксклюзивно с правами
  `0600` и не перезаписывает существующий.
- `--rewrap-provider`/`rewrapWith` включает archival rewrap: EEK распаковывается
  старым родителем и сразу оборачивается archival-провайдером; в файл попадает
  только archival-представление (`wrapping.kind = 'recipient'`).

#### Восстановление

Восстановление — публичная свободная функция (не метод менеджера):

```ts
import {
  buildEncryptionProviderRegistry,
  recoverWithExportedEek,
  YdbKeyService,
  YdbTekKeyCache,
  YdbTekStore,
} from '@ycforge/ydb-orm';

const registry = buildEncryptionProviderRegistry(encryption);
const cache = new YdbTekKeyCache();
const store = new YdbTekStore({
  executor,
  master: stack.master,
  data: stack.data,
  keyCache: cache,
  resolveDescriptor, // (tenantName) => YdbTenantDescriptor
});
const keyService = new YdbKeyService({
  scopeName: 'recovery',
  store,
  cache,
  registry,
});

const restored = await recoverWithExportedEek(
  { records, row, fields: ['secret'] },
  { registry, keyService },
);
```

`recoverWithExportedEek(input, deps)` принимает записи escrow (объекты или
JSONL-строки) и сырую восстановленную строку с ciphertext/конвертом.
`deps.registry` — реестр провайдеров (из тех же `YdbEncryptionOptions`);
`deps.keyService` — read-only доступ к таблице ключей (структурно достаточно
`unwrapEek`) и нужен только для записей, обёрнутых старым TEK: для
archival-wrapped записей (`wrapping.kind = 'recipient'`) он не требуется.
EEK распаковывается точным родителем или archival-провайдером; выбранные поля
расшифровываются историческим провайдером/привязкой. Функция ничего не пишет в
живые таблицы, не импортирует EEK, не делает старый TEK текущим и не обходит
отключённый ключ (`ENCRYPTION_RECOVERY_INCOMPATIBLE` /
`ENCRYPTION_KEY_DISABLED`).

### CLI

13 команд (полный список и флаги — `ydb-orm --help` / `ydb-orm <command> --help`):

| Команда                       | Обязательные флаги                                        | Пишет        | Exit |
| ----------------------------- | --------------------------------------------------------- | ------------ | ---- |
| `encryption:init`             | — (`--dry-run` — план)                                    | DDL          | 0/1  |
| `encryption:status`           | — (`--keyspace --entity --job --state --json`)            | ничего       | 0/1  |
| `encryption:verify`           | — (`--entity --keyspace --job --batch-size --json`)       | ничего       | 0/1/2/3 |
| `encryption:tek:create`       | `--keyspace` (+ `--tenant` / `--tenants-file` / `--from-entity`) | данные | 0/1/3/4 |
| `encryption:tek:rotate`       | `--keyspace --tenant --strategy` (+ `--batch-size --output --rewrap-provider`) | данные | 0/2/3/4 |
| `encryption:job:run`          | `--job`                                                   | данные       | 0/2/3/4 |
| `encryption:mek:rewrap`       | — (`--keyspace --entity --batch-size`)                    | данные       | 0/2/3/4 |
| `encryption:eek:rotate`       | `--entity --pk` (+ `--output --rewrap-provider`)           | данные       | 0/2/3/4 |
| `encryption:tenant:move`      | `--entity` + (`--from-tenant --to-tenant` или `--tenants-file`) | данные | 0/2/3/4 |
| `encryption:tek:disable`      | `--keyspace --tenant --tek-version` (+ `--tek-id`)        | данные       | 0/1  |
| `encryption:tek:enable`       | `--keyspace --tenant --tek-version` (+ `--tek-id`)        | данные       | 0/1  |
| `encryption:tek:destroy`      | `--keyspace --tenant --tek-version --force --confirm`     | необратимо   | 0/1/5 |
| `encryption:job:reset-leases` | `--confirm`                                               | данные       | 0/1/4 |

Общие флаги: `--config <path>`, `--json`, `--verbose`, `--help/-h`,
`--dry-run`, `--batch-size <1..10000>`, `--strategy
rewrap-eek|reencrypt-data`, `--output <path>`, `--rewrap-provider <id>`,
`--force`, `--confirm <token>`, `--keyspace`, `--tenant`, `--tenants-file`,
`--entity`, `--pk`, `--job`, `--state`, `--tek-version`, `--tek-id`,
`--from-entity`, `--from-tenant`, `--to-tenant`.

- `--tenant` — JSON `{"name":string,"primaryKeyValue":"pk:v1…"}`; `--pk` —
  канонический `pk:v1` tuple. Некорректный JSON — usage-ошибка (exit 1).
- `--tenants-file` — UTF-8 JSON Lines, по одной идентичности на строку
  (для `tenant:move` — `{"from":{…},"to":{…}}`), потоково и с ограниченной
  памятью: не более **64 КиБ на строку** и **100 000 записей на поток**;
  превышение — usage-ошибка. Идентификаторы tenant-ов не выводятся в логи.
- `--from-entity` — best-effort перечисление tenant-ов по FK одной зависимой
  таблицы; набор заведомо неполный и не заменяет полный реестр внешних tenant-ов.
- `encryption:job:run` для потокового `createMissingTek` требует тот же
  `--tenants-file`/`--from-entity`, что и при создании: команда перепривязывается
  к job-у по стабильному `sourceId`. Для остальных типов job-ов эти флаги
  отклоняются.
- `--dry-run` — только чтения/валидация и печать плана, без DML/DDL.
- `status`/`verify` не делают DML/DDL; `--json` пишет весь отчёт в stdout,
  диагностика — в stderr; plaintext и ключевой материал не выводятся никогда.
- `encryption:verify` сканирует страницами в пределах бюджета одного запуска.
  Если бюджет закончился, а issues нет, отчёт помечен `complete: false`
  (есть `checkpoint` и `unverifiedRows`), команда возвращает exit **3** и пишет
  в stderr, что проверка неполная. Это не «чисто»: повторный запуск начинает
  сканирование **с начала** (чекпоинт между запусками не сохраняется), поэтому
  для больших таблиц увеличивайте `--batch-size`/запускайте на меньшем scope.
- `encryption:tek:destroy` требует отключённую нетекущую версию, чистое
  bounded-сканирование зарегистрированных таблиц, отсутствие незавершённых
  job-ов, `--force` и точный токен
  `--confirm destroy:<keyspace>:<tekId>:<version>`. Нарушение — exit 5.
- `encryption:job:reset-leases` требует подтверждения остановки всех worker-ов
  и токен `--confirm reset:<jobTableName>` (по умолчанию
  `reset:ydb_encryption_jobs`); сбрасывает `lease_owner`/`lease_expires_at`,
  сохраняя `fencing_token`.

Exit-коды: `0` успех/чистая проверка, `1` usage/config/provider/неожиданный
сбой, `2` ошибка проверки/расшифровки или расхождение схемы, `3`
незавершённый/возобновляемый job **или неполная проверка** (`verify`, бюджет
сканирования закончился без issues), `4` конфликт lease/fencing/
конкурентности/состояния ключа, `5` небезопасное уничтожение или живые ссылки
на ключ.

Примеры:

```bash
ydb-orm encryption:init --dry-run
ydb-orm encryption:status --keyspace org --json
ydb-orm encryption:tek:create --keyspace org
ydb-orm encryption:tek:rotate --keyspace org \
  --tenant '{"name":"org","primaryKeyValue":"[\"pk:v1\",[[\"id\",\"Uuid\",\"550e8400-e29b-41d4-a716-446655440000\"]]]"}' \
  --strategy rewrap-eek
ydb-orm encryption:verify --entity Order --json
```

### Схема, миграции и обновление

- `sync: true` создаёт таблицы ключей найденных дескрипторов, job/audit-таблицы
  и синтетические колонки enrolled-сущностей (идемпотентно, через
  describe/reconcile).
- `migration:generate` включает те же объекты, если в конфиге есть `encryption`;
  без `encryption` и `@YdbEncryption` вывод байт-в-байт прежний.
- `encryption:init` — явная идемпотентная альтернатива для установок, которые
  управляют служебными таблицами отдельно; `--dry-run` печатает план.
- CRUD и расшифровка никогда не выполняют DDL; отсутствующая схема даёт
  actionable-ошибку с указанием `migration:generate` / `encryption:init`.
- `metadata:dump` — версия **3**: добавлены `tenantDescriptors`, блок
  `encryption` сущности (режим, lifetime, ID провайдеров, readFallback, binding,
  envelope-колонки), `synthetic`/`encryptionRole` у колонок и `domain` у
  зашифрованных полей. Дамп детерминирован и не содержит инстансов, секретов и
  ключевого материала.
- Коллизии имён: `keysTable` не может совпадать с таблицей сущности или с другой
  keyspace; job/audit-таблицы не могут совпадать с таблицами сущностей или друг
  с другом (`ENCRYPTION_MODE_INVALID` на bootstrap).

#### Backup/restore

Единый согласованный набор восстановления: таблицы данных + **все** таблицы
ключей + job-таблица (audit-таблицу рекомендуется сохранять как операционный
журнал). Внешние версии MEK и archival-ключи хранятся независимо, не меньше
самого длинного окна восстановления.

- Восстановление старой копии после ротаций допустимо: смешанные поколения
  версий — нормальное состояние.
- После restore остановите старые worker-ы, затем выполните
  `encryption:job:reset-leases` / `resetJobLeasesAfterRestore({ workersStopped: true })`
  (сбрасывает `lease_owner`/`lease_expires_at`, сохраняет fencing), проверьте
  `status`/`verify` и возобновляйте только job-ы, чьё восстановленное состояние
  совпадает с целью. Сброс аренды **не обнаруживает живых worker-ов** и не
  пытается их фехтовать: остановка старых процессов — обязательное условие
  оператора, иначе pre-restore worker может продолжить работу со своим
  сохранённым fencing token.
- Восстановление в другую БД с другим MEK: старый MEK должен оставаться
  доступным для unwrap до завершения `rewrapMek`.
- Удаление живых ключей не доказывает стирание из уже созданных backup-ов;
  backup-safe crypto-shredding не обещается.

**Проверяется только на реальном развёртывании (не в CI):** полный
S3 export/import согласованного набора; restore backup-collection в сохранённую
restore point (произвольный PITR не предполагается); гонки DDL при нескольких
репликах. В CI покрыт семантический подмножественный сценарий на уровне таблиц
и операторский runbook.

#### Ограничения и эксплуатация

- Строки, записанные сырым SQL или в незарегистрированных таблицах, вне
  управления ротацией/проверкой; `verify` явно сообщает это как coverage
  limitation.
- Немедленный кросс-процессный отзыв кеша не обещается: окно — TTL кеша
  (по умолчанию 5 минут); при инциденте учитывайте запущенные процессы и
  кеширование внешнего KMS.
- При недоступности MEK-провайдера чтения могут работать на закешированном TEK;
  операции, требующие нового unwrap/TEK/EEK, падают. Downgrade в Legacy или
  plaintext из-за сбоя провайдера невозможен.
- `per-entity` и `eekLifetime: 'per-write'` могут требовать один MEK-вызов на
  генерацию EEK — это осознанная стоимость режима.
- Провайдеры `@ycforge/orm-security-providers` держат сырые ключи в памяти и
  печатают предупреждение при создании: это локальная разработка/self-managed,
  не замена KMS/HSM.

#### План удаления Legacy в 3.0.0

Legacy-режим, Legacy read/write fallback и старые контракты провайдеров будут
удалены в `3.0.0`. До перехода нужно: выполнить backfill Legacy-строк (в `2.x`
для этого появится CLI поверх того же job-движка), завершить миграции
провайдеров, проверить отсутствие обязательных Legacy-строк/ссылок и явно
применить политику хранения backup-ов. Пока обязательные Legacy-строки или
backup-ы существуют, Legacy-провайдеры нельзя выводить из эксплуатации.

Готовый сценарий: [`examples/15-envelope-encryption`](examples/15-envelope-encryption).

## JSON-колонки

Поддерживаются три варианта:

- `@YdbColumn('Json')` — нативный YDB `Json`.
- `@YdbColumn('JsonDocument')` — нативный YDB `JsonDocument`.
- `@YdbJson()` — JSON-объект хранится как строка в `Utf8` (ORM сам делает `JSON.stringify`/`JSON.parse`).

```ts
@YdbEntity('events')
class EventEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') uuid: string;

  @YdbJson()
  @YdbColumn('Utf8')
  metadata: Record<string, any>;

  @YdbColumn('Json')
  payload: any;
}
```

Для JSON-колонок в `query()`/QueryBuilder доступны операторы:

```ts
await EventEntity.query()
  .andWhereJsonExists('metadata', '$.settings.theme')
  .andWhereJsonValue('metadata', '$.role', 'admin')
  .getMany();
```

Несколько JSON-предикатов для одной колонки не перезаписывают друг друга,
а объединяются через `AND` (#201):

```ts
// metadata: $.settings.theme существует И $.role = 'admin'
await EventEntity.query()
  .andWhereJsonExists('metadata', '$.settings.theme')
  .andWhereJsonValue('metadata', '$.role', 'admin')
  .getMany();
// WHERE (JSON_EXISTS(`metadata`, $w0)
//    AND JSON_VALUE(`metadata`, $w1) = $w2)
```

## Schema sync

### Standalone

```ts
import { YdbSchemaSyncer } from '@ycforge/ydb-orm';

const syncer = new YdbSchemaSyncer(executor);

// verify — проверяет схему, ничего не меняет
const issues = await syncer.verify([UserEntity, PostEntity]);

// sync — подстраивает схему
await syncer.sync([UserEntity, PostEntity]);
```

- нет таблицы → `CREATE TABLE`;
- нет колонок → `ALTER TABLE ADD COLUMN`;
- лишние колонки → только warn в лог (данные не удаляются);
- расхождение типа колонки или PK → ошибка (в YDB не меняется, нужна миграция).

### NestJS

В NestJS-приложении schema sync выполняется автоматически в `onApplicationBootstrap`:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: '...',
    auth: createAuth(authKeyFromFile('./authorized_key.json')),
    sync: true, // только для dev! В проде — миграции.
  }),
});
```

Провайдер `YDB_SCHEMA_SYNC` экспортируется из `YdbCoreModule` (`@ycforge/ydb-orm-nestjs`): `syncer.verify(entities)` проверяет схему без изменений. Генераторы DDL (`generateCreateTableYql` и т.д.) доступны в публичном API ядра — их можно использовать для миграций.

#### Жизненный цикл модуля (#93)

- **Schema sync выполняется в `onApplicationBootstrap`**, а не в DI-фабрике: к этому моменту зарегистрированы все сущности всех модулей, порядок инициализации детерминирован, а ошибка DDL приходит из `app.init()` как исходная ошибка схемы. Для тестов это значит: sync срабатывает после `module.init()` / `app.init()`, а не после `compile()`.
- **Защита от двойного `forRootAsync`**: повторная инициализация ядра в одном процессе, пока предыдущее приложение не закрыто (`app.close()`), падает с понятной ошибкой `Duplicate YDB module initialization`. Последовательные бутстрапы (тесты, hot-restart) разрешены.
- **Изоляция реестра сущностей**: у каждого экземпляра `YdbCoreModule` (каждого Nest-приложения) есть собственный скоуп сущностей — он создаётся на статической стороне `forRootAsync` и доступен провайдерам через DI-токен `YDB_CORE_SCOPE`. `YdbOrmModule.forFeature([...])` при создании провайдеров привязывает объявленные сущности к скоупу СВОЕГО приложения: декоратор `@YdbEntity` выполняется один раз за жизнь процесса (кеш модулей), поэтому восстановление видимости при повторном бутстрапе делает сама forFeature. Порядок резолва провайдеров роли не играет — приложение, упавшее с `Duplicate YDB module initialization`, не может загрязнить сущностями живое (#142). После `app.close()` набор приложения уходит вместе с его состоянием; CLI/standalone видят весь глобальный реестр.
- **Graceful shutdown**: драйвер, созданный модулем, закрывается в `onApplicationShutdown` (включите `app.enableShutdownHooks()`). Драйверы, переданные извне через `overrideProvider`, не закрываются. Опция `driverFactory` позволяет подставить собственную фабрику драйвера — такой драйвер считается принадлежащим модулю и тоже закрывается.

## Транзакции

### Нативная транзакция SDK и YDB Topics (getNativeTransaction)

Внутри транзакционного колбэка можно получить **нативный объект транзакции SDK**
(`@ydbjs/query` TX) и передать его напрямую в транзакционные writer/reader
`@ydbjs/topic` (`createTxWriter` / `createTxReader`). Это позволяет одной
YDB-транзакцией атомарно изменить таблицу и записать сообщение в топик — например,
вместо паттерна outbox, когда таблица и топик живут в одной БД:

```ts
import { topic as createTopicClient } from '@ydbjs/topic';
import { getNativeTransaction } from '@ycforge/ydb-orm';

const topics = createTopicClient(driver);

await txManager.runInTransaction(async (trx) => {
  const nativeTx = getNativeTransaction(trx); // тот же объект, что отдал SDK

  // Изменение таблицы через ORM — как обычно.
  await OrderEntity.save(order, { trx });

  // Транзакционный writer Topics на ТОЙ ЖЕ транзакции.
  const writer = topics.createTxWriter(nativeTx, {
    topic: `${dbPath}/orders-events`,
    producer: 'order-service',
  });
  writer.write(new TextEncoder().encode(JSON.stringify(eventPayload)));
  await writer.flush();
  // Commit/close writer вручную НЕ нужны: хук onCommit у writer сработает
  // до коммита транзакции (SDK сам завершит транзакцию после возврата колбэка).
});
```

Работает и на уровне executor'а:

```ts
await executor.transaction().execute(async (trx) => {
  const writer = topics.createTxWriter(getNativeTransaction(trx), { topic });
  await trx`UPSERT INTO orders ...`;
  writer.write(...);
  await writer.flush();
});
```

Свойства и границы гарантии:

- **Атомарность — это атомарность изменений YDB** (строка таблицы + сообщение
  топика в одной БД), а не «ровно один раз» для внешних систем: HTTP-вызов или
  отправка в ГАС внутри транзакции не откатываются и не повторяются —
  такие эффекты остаются на совести приложения.
- **Жизненный цикл транзакции управляется ORM и SDK**: приложение не коммитит,
  не откатывает и не закрывает транзакцию; при исключении в колбэке SDK
  откатывает и строку, и сообщение (сервер мог подтвердить отправку как
  `writtenInTx`, но после отката сообщение потребителю недоступно).
- **Каждая попытка — новая транзакция**: при retry-политике/`idempotent`
  колбэк исполняется заново и получает новый объект транзакции; writer
  предыдущей попытки использовать нельзя (его хуки уже отработали). Регистрируйте
  writer внутри колбэка на каждой попытке.
- `getNativeTransaction()` вне транзакции (или после её завершения) бросает
  понятную ошибку — обычный executor не «притворяется» активной транзакцией.
  Обёртки executor'а (логирование, retry-политика) и вложенные вызовы с
  `reuse: true` видят ту же нативную транзакцию.
- YQL `INSERT INTO topic` **не** заменяет транзакционный writer.
- Альтернатива без прямого SDK: `topics.publish(..., { trx })` выполняет
  staged-публикацию, `topics.consumeTransactional(...)` читает и обрабатывает
  в одной транзакции, а `topics.raw` даёт транзакционные reader/writer через
  `{ trx }`. `getNativeTransaction` нужен, когда приложение работает с
  `@ydbjs/topic` напрямую.

### Standalone

```ts
import {
  YdbTransactionManager,
  createExecutor,
  createDriver,
} from '@ycforge/ydb-orm';
import { createAuth } from '@ycforge/auth';

const driver = createDriver({
  endpoint: '...',
  auth: createAuth({ type: 'anonymous' }),
});
const executor = createExecutor(driver);
const txManager = new YdbTransactionManager(executor);

await txManager.runInTransaction(async (trx) => {
  const user = await UserEntity.find({ uuid: userId }, { trx });
  await UserEntity.save(user, { trx });
});
```

### NestJS

В NestJS `YdbTransactionManager` инжектируется из DI (предоставляется автоматически `YdbCoreModule`):

```ts
@Injectable()
export class OrderService {
  constructor(private readonly txManager: YdbTransactionManager) {}

  async transfer(fromId: string, toId: string) {
    await this.txManager.runInTransaction(async (trx) => {
      const from = await UserEntity.find({ uuid: fromId }, { trx });
      await UserEntity.save(from, { trx });
    });
  }
}
```

### Опции исполнения (#98)

`runInTransaction(fn, options)` принимает опции, которые пробрасываются в вызов транзакции SDK (`client.transaction(options, ...)`):

```ts
await txManager.runInTransaction(
  async (trx, signal) => {
    await OrderEntity.save(order, { trx });
  },
  {
    isolation: 'snapshotReadWrite', // serializableReadWrite (по умолчанию) | snapshotReadOnly | snapshotReadWrite
    timeout: 5_000, // таймаут НА КАЖДУЮ ПОПЫТКУ (см. ниже)
    signal: controller.signal, // ГЛОБАЛЬНАЯ отмена: вся операция, все попытки
    idempotent: true, // см. «Retry-семантика» ниже
  },
);
```

**Семантика отмены при `idempotent: true`** — у `signal` и `timeout` разный охват:

- `signal` — **глобальный**: пробрасывается в SDK как есть и отменяет операцию целиком, включая все retry-попытки;
- `timeout` — **на каждую попытку**: SDK может повторить колбэк заново (`idempotent: true`), и каждая попытка получает свежее окно таймаута — retry никогда не стартует с уже истёкшим дедлайном первой попытки. Сигнал, который получает колбэк (`fn(trx, signal)`), объединяет сигнал попытки от SDK и `AbortSignal.timeout(timeout)` этой попытки.

Полный дедлайн на всю операцию задаётся явно через пользовательский сигнал:

```ts
await txManager.runInTransaction(fn, {
  idempotent: true,
  signal: AbortSignal.timeout(30_000), // общий лимит на все попытки
});
```

Опции валидируются fail-fast: неизвестный ключ (опечатка), невалидный уровень изоляции, неположительный `timeout`, не-`AbortSignal` — ошибка сразу.

### Вложенные транзакции

Вложенный `runInTransaction()` по умолчанию **запрещён**: второй вызов откроет независимую транзакцию на другой сессии, что почти всегда ошибка. Чтобы присоединиться к активной транзакции (коммит/откат остаются у внешнего вызова), передайте `{ reuse: true }`:

```ts
await txManager.runInTransaction(async () => {
  await txManager.runInTransaction(async (trx2) => {
    // Error: Nested runInTransaction() detected ...
  });
});

await txManager.runInTransaction(async () => {
  await txManager.runInTransaction(
    async (sameTrx) => {
      // та же транзакция, что и снаружи
    },
    { reuse: true },
  );
});
```

Вложенность определяется по AsyncLocalStorage-цепочке и только для того же executor'а БД; вложенные транзакции на другом драйвере/базе считаются независимыми.

### Ambient-контекст (opt-in)

Один пропущенный `{ trx }` — и запрос молча уйдёт вне транзакции. Ambient-режим решает это: операции репозиториев без явного `{ trx }` автоматически выполняются в активной транзакции.

```ts
// NestJS: глобально при инициализации модуля
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    // ...
    transactions: { ambient: true },
  }),
});

// Standalone: через опции модуля (YdbModuleOptions)
// или точечно, на один вызов:
await txManager.runInTransaction(
  async () => {
    await OrderEntity.save(order); // уйдёт в транзакцию автоматически
    await OrderEntity.save(other, { trx }); // явный trx тоже работает
  },
  { ambient: true },
);
```

Правила безопасности:

- если при активной ambient-транзакции явно передан **другой** `{ trx }` — ошибка смешивания, а не молчаливое расхождение данных;
- после commit/rollback контекст очищается;
- параллельные транзакции не перетекают друг в друга;
- ambient выключен по умолчанию: явный `{ trx }` работает как раньше.

### Запросы вне транзакции

Для отладки можно включить предупреждение о каждом запросе вне какой бы то ни было транзакции:

```ts
transactions: {
  warnOutsideTransaction: true;
} // предупреждение на каждый такой запрос
```

По умолчанию выключено — предупреждения не шумят.

Предупреждения маршрутизируются через тот же логгер, что и запросы (#206): они уходят
в логгер, сконфигурированный через `logQueries`, через опциональный хук
`QueryLogger.warn(message)`. Без кастомного логгера используется устоявшийся
фолбэк `ConsoleQueryLogger` (вывод в `console.warn`) — поведение не меняется.
Если свой логгер хочет видеть транзакционные предупреждения, добавьте `warn`:

```ts
const myLogger: QueryLogger = {
  log(entry) {
    // SQL, paramNames, maskedParams, durationMs, error
  },
  warn(message) {
    // '[ydb-orm] UserEntity: query executed outside any transaction ...'
  },
};
```

Логгер скоупится по конфигурации: каждая конфигурация (#199) передаёт на
executor'ах свой логгер, поэтому предупреждение одной конфигурации не попадает
в логгер другой. Утилиты `getExecutorLogger(executor)` /
`resolveExecutorLogger(executor)` достают логгер из (обёрнутого) executor'а —
второй возвращает консольный фолбэк, если логирование не настроено.

### Retry-семантика (важно!)

SDK (`@ydbjs/query`) при `idempotent: true` повторяет **весь колбэк** транзакции при retryable-ошибках (сбой сети, смерть сессии). Это значит:

- побочные эффекты колбэка выполняются повторно;
- lifecycle hooks (`@BeforeInsert`, `@AfterInsert`, ...) срабатывают больше одного раза;
- каждая попытка получает новую сессию/транзакцию (новый `trx`).

Колбэк должен быть устойчив к повтору. Без `idempotent: true` повторов нет. Настраиваемая политика ORM с ограничением попыток — опцией `retry`: см. «Retry-политика по типу ошибки (#27)» ниже.

### Retry-политика по типу ошибки (#27)

SDK (`@ydbjs/query`) ретраит одиночные запросы и тело транзакции **внутри себя** (неограниченный бюджет по умолчанию, настройкам не поддаётся). ORM подключает свою политику **плагинами** в executor и транзакции так, чтобы слои повтора не перемножались. Приоритет слоёв детерминирован:

| Конфигурация                               | Кто ретраит                                                                                                        | Попытки                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| Политика выключена (по умолчанию)          | только SDK (как в #98)                                                                                             | без изменений                          |
| `retry` на executor'е / `YdbModuleOptions` | политика ORM для ЯВНО помеченных идемпотентных запросов; внутренний цикл SDK гасится через событие `retry` запроса | ровно `maxAttempts` обращений к БД     |
| `retry` в `runInTransaction()`             | политика ORM: одна попытка тела на попытку политики (внутренний цикл SDK гасится защитным лимитом)                 | ровно `maxAttempts` исполнений колбэка |

#### Правило идемпотентности (#27, fail-safe)

Политика повторяет **только явно помеченные идемпотентными** запросы:

```ts
// ❌ Не помечен (INSERT/UPSERT/UPDATE/DELETE по умолчанию):
// выполнится РОВНО ОДИН раз даже при retry: true.
await UserEntity.save(user);

// ❌ Транзитная ошибка у незнакомой записи → повтор небезопасен:
await OrderEntity.findBy({ status: 'new' }); // тоже один раз

// ✅ Помечен идемпотентным: политика может повторить при
// ABORTED / UNAVAILABLE / OVERLOADED.
const users = await UserEntity.findAll({}, { idempotent: true });
await UserEntity.save(user, { idempotent: true }); // операция устойчива к повтору
await executor`SELECT ...`.idempotent(true); // прямой executor
```

Почему так: после двусмысленного сбоя транспорта (`UNAVAILABLE` и т.п.) невозможно знать, применилась ли запись на сервере. Повтор незнакомой записи может продублировать побочные эффекты, поэтому по умолчанию любой непомеченный запрос выполняется ровно один раз (внутренний цикл SDK для него тоже гасится). Помечайте `{ idempotent: true }` только операции, устойчивые к повтору. Пометка пробрасывается в SDK как `.idempotent(true)`.

Транзакции — отдельный контракт: опция `retry` в `runInTransaction()` управляет телом целиком и требует идемпотентности КОЛБЭКА (#98); пометки отдельных запросов внутри тела на это не влияют (SDK их там игнорирует).

#### Подключение к executor

```ts
import { createAuth } from '@ycforge/auth';
import { createExecutor, createDriver } from '@ycforge/ydb-orm';

const driver = createDriver({
  endpoint: '...',
  auth: createAuth({ type: 'anonymous' }),
});

// standalone:
const executor = createExecutor(driver, { retry: { maxAttempts: 5 } });

// Вручную поверх готового executor'а (оборачивать ОДИН раз):
import { withRetryPolicy } from '@ycforge/ydb-orm';
const resilient = withRetryPolicy(executor, { maxAttempts: 5 });
```

NestJS:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: '...',
    auth: createAuth({ type: 'anonymous' }),
    retry: true, // или объект YdbRetryPolicyOptions; false/undefined — выключено
  }),
});
```

#### Подключение к транзакциям

```ts
await txManager.runInTransaction(
  async (trx) => {
    await OrderEntity.save(order, { trx });
  },
  {
    idempotent: true, // семантика #98: колбэк обязан быть устойчивым к повтору
    retry: true, // или объект политики; нельзя совмещать с reuse
    maxAttempts: 5,
  },
);
```

При заданной политике повторами тела владеет ORM: между попытками — bounded backoff с jitter, повторяются только транзитные статусы, `timeout` по-прежнему действует на каждую попытку (свежее окно), глобальный `signal` и `idempotent` пробрасываются в SDK как раньше. Без опции `retry` поведение прежнее (#98): тело ретраит только SDK.

#### Классификация ошибок

Структурная — по статус-кодам YDB (`@ydbjs/error`), текст сообщений не анализируется:

- **повторяются только** `ABORTED`, `UNAVAILABLE`, `OVERLOADED` (и `CommitError`, в причине которого такой статус);
- всё остальное пробрасывается немедленно: детерминированные ошибки приложения/валидации/схемы, включая статусы, которые SDK ретраит сам (`BAD_SESSION`, `SESSION_BUSY`, `SESSION_EXPIRED`, `UNDETERMINED`, `TIMEOUT`);
- при исчерпании попыток наружу выходит **последняя исходная ошибка** как есть.

**Задержка** перед попыткой N: `min(baseDelayMs * 2^(N-1), maxDelayMs)`, затем jitter сжимает её в коридор `[(1 - jitterRatio) * raw, raw]`. Дефолты: `maxAttempts: 3`, `baseDelayMs: 100`, `maxDelayMs: 5000`, `jitterRatio: 0.25`. Для тестов инъецируются `sleep(ms, signal)` и `rng()`.

**Требования идемпотентности** — те же, что у `idempotent`-транзакций (#98): при повторе заново выполняется вся операция (колбэк/запрос), побочные эффекты и lifecycle hooks могут сработать больше одного раза. Отмена (`signal.reason`) не превращается в повтор — операция завершается причиной отмены. Для запросов через executor действует правило идемпотентности выше: без явной пометки запрос не ретрается вовсе.

Для составных потоков вне транзакции доступна и явная обёртка:

```ts
import { runWithRetry } from '@ycforge/ydb-orm';

const result = await runWithRetry(
  async () => {
    const user = await UserEntity.find({ uuid }, {});
    const orders = await OrderEntity.findBy(
      { userId: user.uuid },
      { limit: 50 },
    );
    return buildReport(user, orders);
  },
  { maxAttempts: 5 },
);
```

Не вкладывайте `runWithRetry()` внутрь уже покрытых политикой executor'а/`runInTransaction()` — это то самое перемножение, которое встроенные интеграции исключают. Точка расширения для нестандартных обёрток ошибок — `shouldRetry(error)`; утилиты `classifyYdbError()` / `isTransientYdbError()` доступны отдельно.

## Топики YDB

`YdbTopics` работает с **уже существующими** топиками и consumers: создание,
настройка и удаление этих объектов в API не входят. Заведите их заранее,
например через ydb CLI:

```bash
ydb -e grpc://localhost:2136/local topic create /local/news \
  --consumers name=search-indexer
```

Версии SDK-пакетов `@ydbjs/*` синхронизированы с
[`packages/ydb-orm/package.json`](package.json); Node.js ≥ 22.18.
Транзакционные сценарии требуют сервер YDB, поддерживающий транзакционные
Topics через Query Service и `UpdateOffsetsInTransaction`. Если поддержки
нет, ошибка сервера передаётся вызывающему коду: подмены общей транзакции
независимыми операциями нет.

Уровни API:

| Слой | Что даёт | Транзакции |
| --- | --- | --- |
| `defineTopic`, `publish`, `publishMany` | типизированные payload'ы (кодек + schema), producer ownership; с `{ trx }` или в ambient-транзакции — **staged**-публикация: commit фиксирует сообщение, rollback его отбрасывает | **да** — `{ trx }` или ambient |
| `writer`, `consume` | долгоживущий writer с буфером/flush и plain consumer: цикл чтения, commit offset'ов, graceful shutdown | **нет** — plain-ресурс управляет своим жизненным циклом |
| `consumeTransactional` | транзакционный consumer: батч читается транзакционным reader'ом, handler и коммит offset'ов живут в одной транзакции | **да** — по транзакции на доставку |
| `topics.raw.*` | прямой SDK: `createWriter`/`createReader`, `commit`, транзакционные writer/reader через `{ trx }` | **да** |
| `getNativeTransaction(trx)` | нативный объект транзакции `@ydbjs/query` для `createTxWriter`/`createTxReader` из `@ydbjs/topic` | **да** |

Правило: **вне транзакции** — высокоуровневый типизированный API;
**внутри транзакции** — `publish`/`publishMany` со `{ trx }` (staged),
`consumeTransactional` для обработки сообщений и `topics.raw` (или нативный
SDK), если нужен доступ к SDK-ресурсам напрямую. Только `writer()` и
`consume()` сохраняют запрет на транзакцию: долгоживущий writer нельзя
«присоединить» к чужому commit, а plain consumer сам управляет offset'ами.

### Определение топика

```ts
import { defineTopic } from '@ycforge/ydb-orm';

interface NewsEvent {
  id: string;
  title: string;
}

const newsTopic = defineTopic<NewsEvent>({
  // Путь абсолютный: от корня базы, а не от текущего каталога.
  path: `${dbPath}/news`,
  // codec по умолчанию — jsonCodec; есть также textCodec() и bytesCodec().
  // Любая синхронная Standard Schema (zod, valibot, arktype, ...):
  // schema: NewsEventSchema,
});
```

- `path` обязан начинаться с `/`, иначе `defineTopic` бросает ошибку.
- `codec` отвечает за `Uint8Array` ↔ значение и за метадату `content-type`
  (`application/json`, `text/plain; charset=utf-8`,
  `application/octet-stream`).
- `schema` валидирует значение **до** кодирования и **до** создания
  SDK-ресурса. Асинхронная валидация не поддерживается
  (`AsynchronousSchemaError`), ошибка валидации — `SchemaValidationError` с
  `issues`.

### Публикация

Одна публикация — один одноразовый writer, который сам делает flush и close:

```ts
import { YdbTopics } from '@ycforge/ydb-orm';

const topics = new YdbTopics(driver);

const ack = await topics.publish(newsTopic, {
  id: 'a1',
  title: 'ORM поддерживает топики',
});
// { status: 'aggregate', acknowledged: 1, skipped: 0, indeterminate: 0 }
```

- `acknowledged` — сообщения, подтверждённые сервером (`written` или
  `staged`); `skipped` — дедуплицированные YDB по `producer` + `seqNo`;
  `indeterminate` — подтверждение не получено. Литеральный
  `status: 'aggregate'` отличает агрегат от staged-результата.
- Если есть `indeterminate`, `publish()` бросает `PublishAcknowledgementError`:
  сообщение **могло** быть записано. Повтор автоматической публикации может
  дать дубль; для replay-safe сценариев используйте `producer` + `seqNo`.
- `producer` из конструктора `YdbTopics` — значение по умолчанию для
  публикаций и writer'ов; `options.producer` его переопределяет. Один
  producer на соединение принадлежит одному активному writer'у (см. «Writer:
  буфер, flush и закрытие»).
- Внутри транзакции `publish` становится staged-публикацией: см.
  «Транзакции: таблица и топик одним commit».
- Дополнительные метаданные и время создания:

```ts
await topics.publish(newsTopic, payload, {
  metadata: { 'trace-id': requestId },
  createdAt: new Date(),
});
```

`content-type` подставляется из кодека, если не задан явно.

Пакетная публикация:

```ts
const batchAck = await topics.publishMany(
  newsTopic,
  events.map((value) => ({ value })),
);
```

`publishMany` принимает либо **все** записи с `seqNo` и
`{ sequencing: 'manual' }`, либо **все** без `seqNo` (автоматическая
последовательность). Смешивание — `MixedSequencingError`.

**Пакет не атомарен вне транзакции.** Записи уходят в SDK по одной, а flush
происходит при закрытии writer'а: если поздняя запись упала, ранее принятые
могут быть опубликованы. Отклонённый batch не означает «ничего не записалось»,
а повтор автоматического batch может дать дубли.

#### messageGroupId: affinity и порядок

`messageGroupId` привязывает запись к группе сообщений YDB
(`message_group_id`): группа даёт **партиционную близость** — сообщения группы
попадают в один раздел.

**Порядок гарантирован только внутри одного writer'а** для пары
`(producer, messageGroupId)`, в порядке записи. Отсюда:

- `writer({ messageGroupId })` — упорядоченный поток одной группы: пока
  writer жив, его сообщения сохраняют порядок записи;
- `publishMany(..., { messageGroupId })` — весь batch уходит в один writer в
  порядке записей, поэтому тоже упорядочен;
- одиночный `publish(..., { messageGroupId })` создаёт свой writer на вызов:
  это даёт только affinity, но **не** порядок между вызовами.

```ts
await using writer = topics.writer(eventsTopic, {
  producer: 'ledger-writer',
  messageGroupId: 'account-42',
});
writer.write({ id: 'a1', amount: 10 });
writer.write({ id: 'a2', amount: -3 });
await writer.flush(); // порядок a1 -> a2

await topics.publishMany(
  eventsTopic,
  [{ value: { id: 'b1' } }, { value: { id: 'b2' } }],
  { messageGroupId: 'account-42' },
);
```

Staged-публикация (`{ trx }` или ambient-транзакция) передаёт группу в
транзакционный writer. Порядок по-прежнему держится в пределах одного writer'а
или одного вызова `publishMany`: каждый одиночный `publish` со `{ trx }` создаёт
свой tx-writer и упорядочивает только собственное сообщение.

YDB требует, чтобы `producer` и `messageGroupId` в init-запросе writer'а
совпадали (ограничение временное — YDB снимет его позже). Поэтому если
`messageGroupId` задан, а `producer` нет, ORM подставляет
`producer = messageGroupId`; если заданы оба и они различаются, запись падает
детерминированно — `TopicMessageGroupError` с кодом
`TOPIC_MESSAGE_GROUP_CONFLICT` до создания SDK-ресурса и producer-claim.
`topics.raw.createWriter` ведёт себя так же.

Валидация выполняется до создания SDK-ресурса: непустая строка не длиннее 2048
символов, без управляющих символов (`U+0000–U+001F`, `U+007F`). Иначе —
`TopicMessageGroupError` с кодом `TOPIC_MESSAGE_GROUP_INVALID`. В `topics.raw`
`messageGroupId` и `partitionId` взаимоисключающие: `TOPIC_MESSAGE_GROUP_CONFLICT`
вместо «сырой» ошибки SDK. Высокоуровневый API не таргетирует партиции:
`partitionId` в опциях `publish`/`publishMany`/`writer` отклоняется
(`TOPIC_MESSAGE_GROUP_CONFLICT` вместе с группой, `TOPIC_MESSAGE_GROUP_INVALID`
отдельно), а не отбрасывается молча.

#### producer и seqNo

YDB дедуплицирует сообщения по паре `producer` + `seqNo`. Это же пара делает
повторную публикацию replay-safe.

Автонумерация работает корректно: SDK назначает реальный `seqNo` в момент
отправки, а ORM сопоставляет подтверждения в порядке записи. Поэтому серия
одноразовых `publish`/`publishMany` с одним и тем же `producer` больше не даёт
ложный `indeterminate`, а результат несёт фактический `seqNo`. Прежнее
поведение (предварительный `seqNo` и ложный `indeterminate`) было дефектом —
исправлено в #301 (закрывает #296).

Для **replay-safe / exactly-once** доставки по-прежнему задавайте явные
`producer` + `seqNo`:

- `publish(topic, value, { producer, seqNo })`;
- `publishMany(topic, entries, { sequencing: 'manual' })` и `seqNo` в каждой
  записи;
- в транзакции `publishMany(..., { trx, sequencing: 'manual' })` возвращает
  staged-результаты с явным `seqNo`; одиночный `publish` со `{ trx }` — всегда
  auto-последовательность, поэтому staged-результат без `seqNo`.

YDB дедуплицирует пару `producer` + `seqNo` в пределах retention: повтор с тем
же `seqNo` вернёт `skipped`, а auto-последовательность при повторе может дать
дубль.

Для потока сообщений по-прежнему удобнее один долгоживущий `writer()` с этим
producer: он держит буфер, делает flush по интервалу и не создаёт SDK-writer на
каждое сообщение.

### Writer: буфер, flush и закрытие

Для потока сообщений держите один writer:

```ts
await using writer = topics.writer(newsTopic, {
  producer: 'news-batcher',
  maxBufferBytes: 1_048_576n,
  flushIntervalMs: 1_000,
});

const { seqNo } = writer.write({ id: 'a2', title: 'Второе событие' });
const flushAck = await writer.flush(); // aggregate; бросает на indeterminate
```

- `write()` синхронно валидирует и кодирует значение, возвращает ticket с
  `seqNo`. Ошибка кодирования/валидации не создаёт SDK-writer.
- `flush()` дожидается SDK и возвращает результат, очищая буфер; для
  manual-режима — массив результатов, для auto — aggregate.
- `writer.outstanding` — сколько результатов ещё не забрано `flush()`.
- `maxBufferBytes` и `flushIntervalMs` передаются в SDK.
- `close()` делает flush и закрывает writer; `[Symbol.asyncDispose]` вызывает
  `close()`, поэтому работает `await using`.
- `drain()` делает flush, но **не забирает** результаты — их увидит
  собственный `flush()` публикации. Так shutdown не отнимает результат у
  незавершённой операции.
- `abort()` уничтожает writer без flush и сразу освобождает producer.
- Один `producer` на соединение может принадлежать только одному активному
  writer'у: второй получит `ProducerOwnershipError`. Для параллельных потоков
  используйте разные producer ID.

### Consumer

```ts
const handle = topics.consume(
  newsTopic,
  {
    consumer: 'search-indexer',
    batchSize: 100,
    waitMs: 1_000,
    onInvalidMessage: 'skip',
    onError: (failure) => logger.error({ failure }, 'topic consumer failed'),
    readerOptions: { from: new Date(Date.now() - 60_000) },
  },
  async (batch, ctx) => {
    for (const message of batch) {
      await indexMessage(message.value, message.messageId);
    }
  },
);

await handle.started;
// ...
await handle.stop({ mode: 'drain' });
```

Сообщение (`YdbConsumedMessage`) содержит `value` (результат codec + schema),
`topicPath`, `partitionId`, `offset`, `producer`, `seqNo`, `createdAt`,
`metadata` и стабильный `messageId` вида
`${topicPath}:${partitionId}:${offset}`.

- **Commit — после handler'а.** Сначала вызывается handler для всей порции,
  затем `reader.commit(batch)`. Это at-least-once: падение между handler'ом и
  commit'ом приведёт к повторной доставке.
- **Дедупликация — только внутри порции** по `partitionId:offset`. Между
  порциями и перезапусками дедупликации нет; для идемпотентной обработки
  используйте `messageId`/`producer`+`seqNo` в своей таблице.
- `batchSize` (по умолчанию `1`, целое ≥ 1) и `waitMs` (по умолчанию `1000`,
  от `0` до `300_000`) ограничивают одно чтение; некорректные значения —
  `RangeError` до создания reader'а.
- `onInvalidMessage` управляет битыми сообщениями (ошибка codec или schema):
  - `'throw'` (по умолчанию) — consumer падает терминально, offset не
    двигается, `YdbConsumerFailure` несёт `offsets` битого сообщения и
    `commitCertainty: 'not-applied'`;
  - `'skip'` — сообщение теряется, `stats.skipped` растёт, offset коммитится
    вместе с порцией;
  - `'dead-letter'` — для каждого битого сообщения вызывается
    `deadLetterInvalid(invalid)`; коммит происходит только после успешного
    handler'а **и** всех вызовов хука.
- `readerOptions.from` задаёт стартовую позицию; если у consumer'а уже есть
  сохранённый offset, чтение продолжается с него. `maxLag` и `partitionIds`
  передаются в SDK.
- `onError` получает `YdbConsumerFailure` с `phase` (`read`, `decode`,
  `validate`, `handler`, `offset-staging`, `commit`, `cleanup`), `attempt` и,
  для ошибки invalid/handler/commit, `commitCertainty`/`offsets`. Без `onError`
  сбой виден только в `handle.stats.lastFailure`, а `handle.done`
  реджектится.
- `handle.stats` — `state`, `batches`, `messages`, `deduplicated`, `skipped`,
  `deadLettered`, `failures`, `lastSuccessAt`, `lastFailure`.
- `stop({ mode })`: `'drain'` (по умолчанию) ждёт текущую порцию, `'abort'`
  отменяет чтение сигналом, если handler не занят. `timeoutMs` по умолчанию
  `30_000`; по таймауту `stop()` реджектится, а повторный вызов может
  завершить остановку позже. **Не вызывайте `stop()` из handler'а и не ждите
  его там** — получите дедлок: handler должен вернуться, чтобы loop дошёл до
  commit.
- **Backpressure.** В одном handle одновременно выполняется только один
  handler: следующая порция не читается, пока текущая не обработана и не
  закоммичена. Медленный handler = медленное чтение; увеличивайте
  `batchSize`, распараллеливайте по partitions/процессам, но не запускайте
  несколько handler'ов на один reader.

#### Offset'ы и watermark

- Commit offset'а — **водяной знак по партиции**: коммит offset'а N
  подтверждает все offset'ы ≤ N этой партиции. Покоммитного ack по отдельному
  сообщению нет, поэтому «закоммитить только это сообщение» из середины
  партиции нельзя.
- Партиции независимы: коммит одной не двигает offset'ы другой.
- `partialFailure: 'per-partition'` (только для batch-handler'ов) —
  единственная честная частичная форма: сбой коммита одной партиции не
  терминален для остальных, а упавшая партиция будет доставлена повторно
  (at-least-once). Внутри одной партиции частичного подтверждения не
  существует.
- `onIdle` вызывается один раз на каждое пустое окно чтения. Это наблюдатель,
  а не триггер commit'а.

#### Ядовитые сообщения и DLQ

Битое сообщение (не декодируется codec'ом или не проходит schema) — единственный
случай, когда consumer может встать навсегда: без движения offset'а он
перечитывает его при каждом старте. Выбор политики:

- `'throw'` (по умолчанию) — fail-fast. Consumer терминально падает, offset не
  двигается: сообщение останется в топике, пока его не исправят или не
  разберут вручную. Подходит, если остановка потока лучше потери.
- `'skip'` — потерять сообщение, но продвинуть offset. Допустимо для
  необязательных потоков (телеметрия), где потеря лучше остановки. Счётчик —
  `stats.skipped`.
- `'dead-letter'` — обработать валидные, отдать битые в `deadLetterInvalid` и
  закоммитить оба результата. Это рекомендуемый путь для «ядовитых» сообщений.

Гарантия fail-closed: батч коммитится только после успешного handler'а **и**
успешного вызова хука для каждого битого сообщения. Если хук бросил ошибку,
commit не выполняется ни для одной партиции (даже с
`partialFailure: 'per-partition'`), `YdbConsumerFailure` получает фазу битого
сообщения (`decode`/`validate`), его `offsets` и
`commitCertainty: 'not-applied'`. Счётчик `stats.deadLettered` растёт только
для закоммиченных партиций.

`YdbInvalidMessage` содержит `topicPath`, `partitionId`, `offset`, `producer`,
`seqNo`, `createdAt?`, `metadata`, `error`, `phase` и `payload` — **сырые
байты ровно в том виде, в каком они прочитаны**; ORM их не перекодирует.
Пишите в DLQ оригинальный `payload`: ключ идемпотентности удобно строить из
`partitionId:offset` (доставка at-least-once, дубликаты возможны).

```ts
const handle = topics.consume(
  newsTopic,
  {
    consumer: 'search-indexer',
    onInvalidMessage: 'dead-letter',
    async deadLetterInvalid(invalid) {
      await DlqEntity.save({
        id: `${invalid.partitionId}:${invalid.offset}`,
        topic: invalid.topicPath,
        phase: invalid.phase,
        payload: invalid.payload, // Uint8Array как есть
        reason: String(invalid.error),
      });
    },
    onError: (failure) => logger.error({ failure }, 'invalid message failed'),
  },
  async (batch) => {
    for (const message of batch) await indexMessage(message.value);
  },
);
```

В NestJS-пакете автоматический рестарт consumer'а после сбоя — отдельная
политика (issue #303); до её появления сбой остаётся терминальным (`failed`) и
требует `manager.start()`. DLQ-политика от этого не зависит: незакоммиченный
батч будет перечитан при следующем старте.

### Транзакционный consumer (`consumeTransactional`)

`topics.consumeTransactional(topic, options, handler)` обрабатывает каждую
доставку в собственной транзакции: батч читается транзакционным reader'ом,
handler выполняется в той же транзакции, а commit транзакции продвигает
offset'ы. Падение handler'а или commit'а откатывает и строки таблицы, и
продвижение offset'ов.

```ts
const handle = topics.consumeTransactional(
  newsTopic,
  {
    consumer: 'search-indexer',
    transactions, // YdbTransactionManager того же соединения
    batchSize: 10,
    timeout: 5_000,
  },
  async (messages, ctx) => {
    for (const message of messages) {
      await SearchIndexEntity.save(
        { id: message.messageId, title: message.value.title },
        { trx: ctx.trx },
      );
    }
  },
);

await handle.stop({ mode: 'drain' });
```

- `transactions` обязателен: менеджер транзакций **того же** соединения.
- `batchSize` — по умолчанию `1`, максимум `100`: размер и время транзакции
  в YDB ограничены, это не throughput-режим (для пропускной способности —
  plain consumer или несколько consumer'ов на разные партиции).
- `waitMs` обязан быть `0`: чтение внутри транзакции удерживает сессию. Пауза
  после пустого окна задаётся `transactionalIdleBackoffMs` (по умолчанию
  `250` мс).
- `timeout` — дедлайн одной попытки, по умолчанию `5000` мс.
- `retry` — ORM-политика повторов (по умолчанию `{ maxAttempts: 3 }`),
  `idempotent` — по умолчанию `true` (SDK может повторить тело транзакции).
  Повтор **перечитывает батч заново** и повторно вызывает handler, поэтому
  handler должен быть идемпотентным.
- `onError`/`onIdle`, `onInvalidMessage` и `readerOptions` — как у plain
  consumer. `partialFailure` не поддерживается: у транзакции единственная
  точка commit'а.
- С `onInvalidMessage: 'dead-letter'` хук `deadLetterInvalid` выполняется
  **внутри транзакции доставки** после handler'а. Запись в DLQ через
  сущность/репозиторий присоединится к транзакции только при включённых
  ambient-транзакциях (`transactions: { ambient: true }`); без них это
  отдельная best-effort запись (at-least-once, дубликаты при повторе тела
  транзакции — делайте запись идемпотентной по `partitionId:offset`).
- `stop({ mode, timeoutMs })` — тот же контракт, что у plain consumer
  (по умолчанию `'drain'`, `timeoutMs` `30_000`).
- Запускать consumer нужно **вне** транзакции: он открывает собственную
  транзакцию на каждую доставку, и запуск внутри активной транзакции —
  ошибка.
- `ctx` в handler'е содержит `trx`: передавайте его во все операции
  репозитория (`{ trx: ctx.trx }`), иначе запись выйдет из транзакции.

### Декларативные consumer'ы в NestJS

В приложении на NestJS consumer'ы объявляются декларативно — это отдельный
пакет [`@ycforge/ydb-orm-nestjs`](https://www.npmjs.com/package/@ycforge/ydb-orm-nestjs):

```ts
@Injectable()
@YdbTopicConsumer(newsTopic, { consumer: 'search-indexer' })
export class NewsConsumer {
  @OnTopicMessage(newsTopic)
  async onMessage(message: YdbConsumedMessage<NewsEvent>): Promise<void> {
    await indexMessage(message.value, message.messageId);
  }
}

@Module({
  imports: [YdbTopicsModule.forFeature([NewsConsumer])],
  providers: [NewsConsumer],
})
export class TopicsModule {}
```

- `YdbTopicsModule.forFeature([...])` регистрирует consumer'ов: они стартуют
  на bootstrap и drain'ятся на shutdown раньше закрытия `YdbTopics`/`Driver`.
  Класс обязан быть провайдером своего модуля.
- `@OnTopicMessage(topic)` — одиночная доставка (`batchSize: 1`),
  `@OnTopicBatch(topic, { batchSize, waitMs })` — батч. `@InjectTopics()` даёт
  `YdbTopics` конфигурации; `YdbTopicConsumerHost` — аналог `WorkerHost`.
- `transactional: true` в `@YdbTopicConsumer` включает транзакционный
  consumer: handler получает `ctx.trx`, commit фиксирует и offset. Ограничения
  те же, что у `consumeTransactional`: `batchSize ≤ 100`, `waitMs: 0`,
  без `partialFailure`.
- **Осторожно с «одно сообщение — одна транзакция»:** `@OnTopicMessage` всегда
  читает по одному сообщению, поэтому каждая доставка — отдельная транзакция
  (больше накладных расходов, но меньше объём отката). Для батча в одной
  транзакции используйте `@OnTopicBatch` с `batchSize ≤ 100`.
- Полный справочник (события, dead letter, ручной escape hatch, семантика
  ошибок) — в
  [README пакета NestJS](../ydb-orm-nestjs/README.md#topics-consumers).

### Транзакции: таблица и топик одним commit

Высокоуровневый `publish`/`publishMany` принимает `{ trx }` и выполняет
**staged**-публикацию: сообщение уходит в транзакционный SDK-writer и
фиксируется вместе с транзакцией. Commit публикует сообщение, rollback его
отбрасывает.

```ts
await txManager.runInTransaction(
  async (trx) => {
    const row = new NewsEntity();
    row.title = 'Новость и событие атомарно';
    await NewsEntity.save(row, { trx });

    const staged = await topics.publish(
      newsTopic,
      { id: row.uuid, title: row.title },
      { trx },
    );
    // { status: 'staged' } — сообщение зафиксирует commit транзакции.
    console.log(staged);
  },
  { idempotent: false },
);
```

Результат без явных опций — union: `publish` может присоединиться к
ambient-транзакции и вернуть `YdbPublishAggregate | YdbStagedPublishResult`
(сужайте по литеральному `status`: `'aggregate'` или `'staged'`). Для
`publishMany` — `YdbPublishAggregate | readonly YdbStagedPublishResult[]`,
различайте через `Array.isArray`. Явный `{ trx }` даёт
`YdbStagedPublishResult` (для `publishMany` — массив staged-результатов).

Пакетная staged-публикация поддерживает manual-последовательность:

```ts
await topics.publishMany(
  newsTopic,
  events.map((event) => ({ value: event, seqNo: event.version })),
  { trx, sequencing: 'manual' },
);
```

Staged-пакет уходит в одну транзакцию: commit фиксирует все его сообщения,
rollback отбрасывает все — частичной публикации batch'а нет.

Если callback бросит исключение, откатятся **и строка таблицы, и сообщение**;
входные offset'ы транзакционного reader'а тоже не продвинутся. После ошибки
commit результат может быть неизвестен — не повторяйте внешние эффекты
вслепую.

Правила привязки:

- `trx` должен быть получен из `YdbTransactionManager` над `createExecutor()`
  **того же** `Driver`. Чужой драйвер, завершённая или неподдерживаемая
  транзакция отклоняются до создания ресурса.
- Поддерживается только `serializableReadWrite`. Другие уровни изоляции —
  ошибка.
- Внутри активной не-ambient транзакции ресурс **без** `{ trx }` бросает
  ошибку: иначе writer опубликовал бы сообщение даже при rollback таблиц.
  Явный `{ trx }` разрешён; смешивание с другой активной транзакцией того же
  драйвера отвергается.
- С `transactions.ambient` (или `{ ambient: true }` у вызова) `{ trx }` можно
  не передавать — ресурс присоединится к активной транзакции:

```ts
await txManager.runInTransaction(
  async () => {
    await NewsEntity.save(row); // ambient: без { trx }
    // publish присоединяется к ambient-транзакции: результат staged.
    await topics.publish(newsTopic, { id: row.uuid, title: row.title });
  },
  { ambient: true, idempotent: false },
);
```

- Транзакционные reader/writer создавайте **заново в каждой попытке**
  callback: при retry это новая транзакция, а ресурсы прошлой попытки уже
  завершены. Кэшировать их между вызовами нельзя.
- У транзакционного writer'а нет `close()`, у reader'а нет `commit()`: их
  жизненным циклом управляет SDK. Раннее закрытие reader'а потеряло бы
  накопленные offset'ы до commit.
- Транзакционный reader учитывает **все сообщения каждой выданной порции**.
  Обработайте порцию целиком или бросьте ошибку для rollback; «пропустить
  половину порции и успешно закоммитить» нельзя.
- Вложенные транзакции по умолчанию запрещены. `{ reuse: true }` возвращает
  ту же транзакцию; топик-ресурсы должны использовать именно её.

Если нужен доступ к самому SDK-ресурсу (например, собственный цикл чтения),
используйте `topics.raw` с явным `{ trx }`:

```ts
await txManager.runInTransaction(
  async (trx) => {
    const writer = topics.raw.createWriter(
      { topic: newsTopic.path, producer: 'news-writer' },
      { trx },
    );
    writer.write(newsTopic.codec.encode({ id: 'a1', title: 'Событие' }));
    // writer.close()/commit() не нужны: SDK сбросит буфер до commit,
    // а транзакцией управляет ORM/SDK.
  },
  { idempotent: false },
);
```

Транзакционное чтение: offset входа + таблица + выходной топик в одной
транзакции:

```ts
await txManager.runInTransaction(
  async (trx, signal) => {
    const reader = topics.raw.createReader(
      { topic: newsTopic.path, consumer: 'processor' },
      { trx },
    );
    const writer = topics.raw.createWriter(
      { topic: processedTopic.path, producer: 'processor' },
      { trx },
    );

    for await (const batch of reader.read({
      limit: 10,
      waitMs: 1_000,
      signal,
    })) {
      for (const message of batch) {
        await ProcessedEntity.save(
          { id: message.messageId, payload: message.value },
          { trx },
        );
        writer.write(processedTopic.codec.encode(message.value));
      }
    }
  },
  { idempotent: false, signal: AbortSignal.timeout(30_000) },
);
```

Здесь commit общей транзакции фиксирует и строки таблицы, и выходные
сообщения, и входные offset'ы. При rollback не сохраняется ничего.

### Нативная транзакция SDK

Если приложение уже работает с `@ydbjs/topic` напрямую, возьмите нативную
транзакцию через `getNativeTransaction(trx)` и передайте её в
`createTxWriter`/`createTxReader`:

```ts
import { topic as createTopicClient } from '@ydbjs/topic';
import { getNativeTransaction } from '@ycforge/ydb-orm';

const topicClient = createTopicClient(driver);

await txManager.runInTransaction(async (trx) => {
  await OrderEntity.save(order, { trx });

  const writer = topicClient.createTxWriter(getNativeTransaction(trx), {
    topic: `${dbPath}/orders`,
    producer: 'order-service',
  });
  writer.write(new TextEncoder().encode(JSON.stringify(orderEvent)));
});
```

`getNativeTransaction()` вне транзакции или после её завершения бросает
понятную ошибку. Обёртки executor'а и `reuse: true` видят ту же нативную
транзакцию. YQL `INSERT INTO topic` **не** заменяет транзакционный writer.

### Outbox или общая транзакция?

Если таблица и топик живут в одной YDB, общая транзакция заменяет outbox:
не нужны отдельная таблица исходящих событий, поллер и дедупликация на
доставке в топик. Это атомарность **изменений YDB**, а не «ровно один раз»
для внешнего мира: HTTP-вызов, отправка письма или запись во внешний индекс
в транзакцию не входят и при откате не отменяются. Для внешних систем
остаются outbox + воркер либо собственная идемпотентность.

### Повторные попытки, ошибки и идемпотентность

- `retry`/`idempotent` у `runInTransaction()` повторяют **весь callback**;
  lifecycle hooks и запись в топик выполняются заново. Callback должен быть
  replay-safe.
- Для replay-safe публикации используйте стабильный `producer` и
  manual-`seqNo`: YDB дедуплицирует сообщения по этой паре в пределах
  retention. Автоматическая последовательность при повторе может дать дубль.
- `PublishAcknowledgementError` означает «судьба сообщения неизвестна».
  Проверяйте `aggregate`/`results` и повторяйте только идемпотентно.
- Plain consumer — at-least-once. Падение handler'а или commit'а приводит к
  повторной доставке; дедупликация в памяти помогает только в пределах одной
  порции.
- `consumeTransactional` тоже at-least-once: повтор транзакции перечитывает
  батч и повторно вызывает handler, а сбой commit'а может доставить батч
  заново. Handler обязан быть идемпотентным (ключ — `messageId`).

### Shutdown, retention и безопасность

- Порядок остановки: завершить активные транзакции → остановить consumer'ы →
  drain/close writer'ов → закрыть `YdbTopics` → закрыть `Driver`.
  `topics.close()` делает это сам: consumer'ы останавливаются с отдельным
  лимитом (не более 5 с), user-held writer'ы сначала `drain`, при истечении
  `shutdownTimeoutMs` (по умолчанию `30_000`, максимум `2^31 - 1`) —
  `abort()` с предупреждением и числом невыданных результатов. Writer'ы
  одноразовых `publish`/`publishMany` прерываются, чтобы не отнимать
  результат у незавершённой публикации.
- `close()` идемпотентен, ошибки закрытия собираются в `AggregateError`.
  `YdbTopics` **не закрывает** переданный `Driver` — это делает владелец.
- `messageId`, `producer`, `seqNo` и `metadata` — не секреты, но и не место
  для паролей: содержимое топика хранится в YDB и доступно всем, у кого есть
  права на чтение. Шифрование полей ORM на топики не распространяется;
  шифруйте payload на уровне приложения, если это нужно.
- Retention и квоты задаются на топике; consumer offset хранится YDB для
  конкретного consumer'а. Пересоздание consumer'а сбрасывает позицию.
  Порядок гарантируется внутри partition, не между partitions.
- Топики и consumers создаются вне ORM (CLI/API/IaC) и требуют прав YDB.
  Для локального одноузлового YDB может понадобиться
  `YDB_DISABLE_DISCOVERY=1` (см. примеры).

Готовый сценарий — [`examples/12-topics`](examples/12-topics/main.ts):
типизированные publish/consume, staged-публикация таблицы и события в одной
транзакции и проверка rollback.

Интеграционные тесты топиков на подготовленной YDB:

```bash
YDB_ENDPOINT=grpc://localhost:2136/local YDB_AUTH_TYPE=anonymous \
  YDB_DISABLE_DISCOVERY=1 \
  yarn test:e2e --runInBand --runTestsByPath test/e2e/topics.e2e.spec.ts
```

Тесты создают временные топики, consumer'ов и таблицу и удаляют их; нужна
тестовая БД и учётная запись с соответствующими правами.

## Кеширование запросов

Read-through кеш горячих чтений — строго opt-in: без провайдера и явного включения кеша (per-call `{ cache: {...} }`/`.cache()` либо декоратор `@YdbCache`) каждый вызов идёт в YDB.

```ts
import {
  InMemoryQueryCache,
  YdbCache,
  configureEntities,
} from '@ycforge/ydb-orm';

const cache = new InMemoryQueryCache(1000); // LRU + TTL, для одного инстанса
configureEntities([User], { executor, cache: { provider: cache } });
```

Чтение — явным указанием TTL (дефолта нет):

```ts
// Точечное чтение: MISS идёт в YDB, повтор — HIT (0 запросов).
const user = await User.findOneBy({ id }, { cache: { ttlMs: 60_000 } });

// Явный ключ — для справочников, читаемых под разным where.
const settings = await Settings.findAll(
  {},
  { cache: { key: 'settings:v1', ttlMs: 300_000 } },
);

// QueryBuilder: .cache() для getMany/getOne/getCount, .noCache() — отказ.
const top = await Photo.query()
  .where({ is_public: true })
  .orderBy('rating', 'DESC')
  .limit(20)
  .cache(30_000)
  .getMany();
const total = await Photo.query().where({}).cache(15_000).getCount(); // number, не сущности

// Отказ точечно — мимо любого декоратора/политики.
const fresh = await User.findOneBy({ id }, { cache: false });
```

Дефолт на сущность — классовый декоратор (только дефолт, переопределяется per-call):

```ts
import { YdbCache } from '@ycforge/ydb-orm';

@YdbEntity('users')
@YdbCache({ ttlMs: 30_000, only: ['find', 'query'] })
export class User extends YdbBaseEntity {
  /* ... */
}
```

`only` ограничивает покрытие (`'find' | 'findAll' | 'count' | 'query' | 'query-count'`); `'query'` покрывает и builder-`getCount()` (ключ у него отдельный), а `'count'` — **только** репозиторный `count()`, но **не** builder-`getCount()` (для него нужен `'query'` или явный `'query-count'`).

Наследование отключается точечно — на наследнике (или на самой сущности):

```ts
@YdbEntity('archived_users')
@YdbCache({ disabled: true })
export class ArchivedUser extends User {
  /* ... */
}
```

В этом режиме `ttlMs` не требуется, а `keyPrefix`/`only`/`tags` инертны (в `metadata:dump` попадает только `{ disabled: true }`); явный per-call `{ cache }` при этом всё равно кеширует одиночное чтение. Программно `getYdbCacheOptions()` для такой сущности возвращает `{ disabled: true }` без `ttlMs` — проверяйте `disabled` перед чтением TTL.

Инвалидация — автоматическая: запись с полным PK (`save` сущности, `updateBy`/`deleteBy` по PK) сносит кеш **только** по PK-тегу, любая другая запись — по тегу таблицы. Ручной сброс — через теги/ключи провайдера.

> ⚠️ Gotcha: точечная запись **не** сносит тег таблицы. `save()` одной строки оставляет тёплыми все `findAll`-кеши (`WHERE` без полного PK, явные `key:` — теги у них всё равно `[tableTag]`), и повторный `findAll` может вернуть stale-данные. Если консистентность списков важна — пишите через `updateBy`/`deleteBy` с не-PK `WHERE` (сносит весь тег таблицы) либо читайте точечно `findOneBy({ pk })` (его ключ сносится всегда).

Что кеш никогда не делает:

- чтение/запись внутри живой транзакции (явный `{ trx }`, ambient-контекст или тело `runInTransaction`) — всегда мимо кеша; записи в транзакции инвалидируют кеш только после успешного коммита, откат ничего не сносит;
- хранение расшифрованного текста: `@YdbEncrypted` кешируется шифротекстом, дешифровка — после хита;
- включение без TTL: без явного `ttlMs` (в `@YdbCache` или в `options.cache`) кеш не включается — невалидный TTL кидает `Invalid cache TTL`.

Наблюдаемость — `provider.stats?.()` (`hits`/`misses`/`evicts`). Для прод-вычитки с нескольких инстансов реализуйте `YdbQueryCacheProvider` поверх Valkey (`get`/`set(key, value, ttlMs, tags?)`/`delByKeys`/`delByTags`/`clear`) и передайте его так же через `cacheProvider` — теги едут четвёртым аргументом `set()`, утилита `buildQueryCacheTags(name, pkFingerprint?, scope?)` строит теги, совместимые с внутренними. Полный пример — `examples/13-cache/`.

## Логирование запросов

### Standalone

```ts
import {
  createExecutor,
  createDriver,
  ConsoleQueryLogger,
} from '@ycforge/ydb-orm';
import { createAuth, authKeyFromFile } from '@ycforge/auth';

const driver = createDriver({
  endpoint: '...',
  auth: createAuth(authKeyFromFile('./authorized_key.json')),
});

const executor = createExecutor(driver, {
  logQueries: true, // ConsoleQueryLogger по умолчанию
});
```

### NestJS

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: '...',
    auth: createAuth(authKeyFromFile('./authorized_key.json')),
    logQueries: true,
    // logQueries: myLogger, // или свой экземпляр QueryLogger
  }),
});
```

- `logQueries: true` — используется `ConsoleQueryLogger` (вывод `[YDB] QUERY <ms>` с SQL и замаскированными параметрами).
- `logQueries: <QueryLogger>` — собственный логгер: интерфейс `QueryLogger { log(entry: QueryLogEntry): void; warn?(message: string): void }`. `QueryLogEntry` содержит `sql`, `paramNames`, `paramFields`, `maskedParams`, `durationMs` и опциональную `error`. `paramFields` сопоставляет непрозрачные имена WHERE/SET-параметров (`w0`, `s1`) с исходными полями (`uuid`, `email_encrypted_bi`). Опциональный `warn` получает предупреждения ORM (см. `warnOutsideTransaction`).
- Утилита `wrapExecutorWithLogging(executor, logger, options?)` позволяет обернуть executor логированием вручную — она же логирует каждый запрос внутри `runInTransaction`.
- **Значения параметров по умолчанию скрыты (#168)**: raw-значения не попадают в журналы вообще, только тип и укрупнённый класс размера (`<string:1-31>`, `<json:512-2047>`, `<bytes:128-511>`). Точная длина скрыта (чтобы по журналам нельзя было различать значения). Это intentional behavior change: раньше маскировался лишь конечный денylist имён (`password`, `token`, `email`, ...), и значения с произвольными именами (`salary`, `medical_record`, blind-index хеши не из денylist) утекали в лог.
- **Бинарные значения маскируются всегда**, даже при явном opt-in: ciphertext шифрованных колонок логируется только как `<bytes:<класс размера>>`.
- **Опциональное raw-раскрытие** — `logParamValues` в `YdbModuleOptions` (standalone и NestJS) или `options.values` у `wrapExecutorWithLogging`:
  - `true` — все значения (кроме бинарных);
  - `string[]` — только перечисленные имена параметров или логические поля (для WHERE/SET ORM сравнивает и с `paramFields`, например `"email_encrypted_bi"`);
  - `RegExp` — только имена/логические поля по маске;
  - `(name) => boolean` — предикат приложения (получает и имя параметра, и логическое поле).
    При opt-in длинные строки обрезаются до 64 символов. Blind-index хеши — обычные строки: по умолчанию маскируются, раскрываются только при явном opt-in на их имя.

## Аутентификация

Аутентификация делегируется пакету [`@ycforge/auth`](https://github.com/ycforge/auth):
`ydb-orm` больше не реализует собственные стратегии и не парсит env-переменные
типа `YDB_AUTH_TYPE`. Все способы входа описываются через `AuthManager`, который
передаётся в опцию `auth`:

При создании драйвера ORM проверяет транспорт: для `grpc://` выводится однократное предупреждение о незашифрованном соединении. Используйте `grpcs://` вне локальной разработки.

```ts
import { createAuth, authKeyFromFile } from '@ycforge/auth';

// authorized key сервисного аккаунта
const auth = createAuth(authKeyFromFile('./authorized_key.json'));

// или другие стратегии:
const auth = createAuth({ type: 'metadata' });
const auth = createAuth({ type: 'anonymous' });
const auth = createAuth({ type: 'iam_token', token: process.env.IAM_TOKEN! });
const auth = createAuth({ type: 'static', username: 'user', password: 'pass' });
```

Standalone:

```ts
const driver = createDriver({
  endpoint: process.env.YDB_ENDPOINT!,
  auth,
});
```

NestJS:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: process.env.YDB_ENDPOINT!,
    auth,
  }),
});
```

`AuthManager` адаптируется в `CredentialsProvider` через
`createYdbCredentialsProvider(auth, YDB_AUTH_USAGE, options)` из
`@ycforge/auth/ydb` (ORM делает это автоматически). Для стратегии `static`
адаптеру нужен `endpoint` модуля.

### Вместе с `@ycforge/auth/nestjs`

Если в проекте уже используется `@ycforge/auth/nestjs`, можно создать
`AuthManager` в DI и передать его в ORM (NestJS):

```ts
import { Module } from '@nestjs/common';
import { YcAuthModule, InjectAuth } from '@ycforge/auth/nestjs';
import { YdbCoreModule } from '@ycforge/ydb-orm-nestjs';

@Module({
  imports: [
    YcAuthModule.forRoot({
      config: authKeyFromFile('./authorized_key.json'),
      global: true,
    }),
    YdbCoreModule.forRootAsync({
      useFactory: (@InjectAuth() auth) => ({
        endpoint: process.env.YDB_ENDPOINT!,
        auth,
      }),
      inject: [YcAuthModule], // или токен YCFORGE_AUTH
    }),
  ],
})
export class AppModule {}
```

### Кастомный CredentialsProvider

Готовый провайдер можно передать напрямую — опция `credentialsProvider`
(тип `CredentialsProvider` из `@ydbjs/auth`, реэкспортирован из пакета):

```ts
import { CredentialsProvider } from '@ycforge/ydb-orm';
import { createDriver } from '@ycforge/ydb-orm';

class OAuthTokenProvider extends CredentialsProvider {
  getToken(): Promise<string> {
    return fetchOAuthToken(); // ваша реализация получения токена
  }
}

// standalone
const driver = createDriver({
  endpoint: process.env.YDB_ENDPOINT!,
  credentialsProvider: new OAuthTokenProvider(),
});
```

NestJS:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: process.env.YDB_ENDPOINT!,
    credentialsProvider: new OAuthTokenProvider(),
  }),
});
```

Провайдер также доступен для инжекции через DI-токен `YDB_CREDENTIALS_PROVIDER`
(экспортируется из `@ycforge/ydb-orm-nestjs`). Приоритет источников провайдера детерминирован:

1. `credentialsProvider` — явная опция модуля;
2. `auth` — `AuthManager` из `@ycforge/auth`;
3. DI-провайдер `YDB_CREDENTIALS_PROVIDER`;
4. `driverOptions.credentialsProvider`.

Задание одновременно `driverOptions.credentialsProvider` и верхнеуровневого
источника (`credentialsProvider` или `auth`) — ошибка конфигурации
(`Conflicting YDB credentials configuration`): молчаливый выбор одного из них
не выполняется. Если ни `auth`, ни `credentialsProvider`, ни инжектированный
провайдер не заданы — `ydb-orm` бросает `YDB auth is required: pass "auth"`
(AuthManager) or a CredentialsProvider`.

---

## Миграции

По аналогии с TypeORM: миграция — класс с `up`/`down`, получающий `YdbExecutor`. Применённые миграции хранятся в таблице `ydb_migrations` (создаётся автоматически). Файлы миграций — `<timestamp>-<Name>.ts` в директории `./migrations`, порядок выполнения — по имени файла. Node ≥ 22.18 импортирует `.ts` напрямую, отдельный ts-node не нужен. Из-за нативного стриппинга типы (`YdbMigration`, `YdbExecutor`) импортируйте через `import type` — обычный именованный импорт типа упадёт в рантайме.

Надёжность выполнения (#101):

- **Стабильная идентичность**: каждая миграция получает SHA-256 содержимого файла (`migration.hash`). Сопоставление с `ydb_migrations` идёт по хешу, поэтому переименование файла не приводит к повторному применению; изменение содержимого уже применённой миграции — ошибка (нужен явный reconcile). Дубликаты имён/содержимого во входном списке завершаются понятной ошибкой.
- **Идентичность только из контента (#169)**: файл миграции не может объявить собственный `hash` — загрузчик стирает его и всегда вычисляет заново из содержимого файла. Объявленный hash, отличающийся от контентного, — ошибка загрузки (признак подделки или устаревшего шаблона). Это поведение намеренно; см. «Обновление с версий до content-based identity» ниже.
- **Частичное применение**: DDL в YDB не транзакционен, поэтому перед `up()`/`down()` пишется маркер `state='started'`, который заменяется на `'applied'` только после успеха. Падение посреди миграции оставляет маркер: повторный `run()` не начнёт её заново вслепую, а `revert()` откажется откатывать такую запись, пока её состояние не разрешат явно — `runner.markMigrationApplied(name)` (изменения дозаведены вручную) или `runner.removeMigrationRecord(name)` (изменения откачены вручную). В CLI то же самое: `ydb-orm migration:repair <name> --as-applied|--as-reverted`.
- **Параллельные запуски**: claim на применение — INSERT строки с id, детерминированным из хеша миграции. Два процесса, стартовавшие одну миграцию, сталкиваются на PRIMARY KEY: второй падает с понятной ошибкой до выполнения `up()` — двойное применение невозможно без внутрипроцессных локов.
- **`migration:show`** показывает orphan-записи (`[!]` — применена, но файла миграции больше нет), прерванные (`[~]`), упавшие (`[F]`) и изменённые после применения (`[#]`).

```ts
import type { YdbMigration, YdbExecutor } from '@ycforge/ydb-orm';
import { executeSql } from '@ycforge/ydb-orm';

export class CreateUsers1755000000000 implements YdbMigration {
  readonly name = '1755000000000-CreateUsers';

  async up(executor: YdbExecutor): Promise<void> {
    await executeSql(
      executor,
      'CREATE TABLE `users` (`uuid` Uuid, PRIMARY KEY (`uuid`))',
    );
  }

  async down(executor: YdbExecutor): Promise<void> {
    await executeSql(executor, 'DROP TABLE `users`');
  }
}
```

### Микрики: парные шаги (#313)

Помимо legacy-миграции можно объявить декларативные **парные шаги** — каждая операция имеет собственные `up`/`down`, долговременный прогресс и детерминированную компенсацию:

```ts
import { ddl, step, tx } from '@ycforge/ydb-orm';
import type { YdbStepMigrationDefinition } from '@ycforge/ydb-orm';

const migration: YdbStepMigrationDefinition = {
  name: '1755000000000-AddUsers',
  steps: [
    step('create-users', {
      up: ddl(`
        CREATE TABLE users (
          id Uuid,
          email Utf8,

          INDEX by_email GLOBAL UNIQUE SYNC ON (email),

          PRIMARY KEY (id)
        )
      `),
      down: ddl(`
        DROP TABLE users
      `),
    }),
    step('backfill-users', {
      // Несколько DML-стейтментов — одна логическая serializable-транзакция.
      up: tx(async ({ executor }) => {
        await executor`UPSERT INTO users (id) VALUES ($id)`
          .parameter('id', /* ... */ null);
      }),
      down: tx(async ({ executor }) => {
        await executor`DELETE FROM users`;
      }),
    }),
  ],
};

export default migration;
```

Правила:

- `steps` — непустой массив; имена шагов непустые и уникальные внутри миграции; у шага ровно одно `up`- и одно `down`-действие.
- `ddl(sql)` синхронно проверяет SQL ещё до создания миграции: ровно один top-level стейтмент (с учётом строк `'…'`/`"…"`, `@@…@@`, бэктиков и комментариев) и ведущая ключевая фраза из whitelist DDL-команд YDB. Коды ошибок: `MIGRATION_DDL_EMPTY`, `MIGRATION_DDL_SCAN_ERROR`, `MIGRATION_DDL_MULTIPLE_STATEMENTS`, `MIGRATION_DDL_NOT_DDL`; у ошибок есть позиция (`offset`/`line`/`column`) и, для мульти-стейтментов, span'ы. Директива `--!ansi_lexer` не поддерживается и даёт `MIGRATION_DDL_SCAN_ERROR`. `ddl(sql, { force: true })` — аварийный обход обеих проверок (пустой SQL отвергается и с `force`); гарантий «ровно один стейтмент» и пострабатементной компенсации тогда нет.
- `tx(fn)` исполняет колбэк в одной логической транзакции `serializableReadWrite` с `idempotent: false`. SDK может физически повторить колбэк при retryable-ошибках: колбэки SHOULD быть детерминированными и MUST NOT иметь небезопасно-повторяемых побочных эффектов. Все стейтменты — только через `ctx.executor`; вложенный `.transaction()` даёт доменную ошибку `MIGRATION_NESTED_TRANSACTION`. Замыкание на внешний executor — выход из транзакции шага.
- DDL-шаг исполняется вне транзакции; DML-шаг и запись успеха шага коммитятся атомарно. Перед действием пишется `started`, после успеха — `applied`.
- Прогресс хранится в `ydb_migration_steps` (`migration_id` — полный SHA-256 содержимого файла, `step_index` с единицы, `direction`, `state`, `updated_at`; PK `(migration_id, step_index)`). Таблица создаётся лениво — только непосредственно перед первым шагом/revert/repair, который меняет строки шагов; legacy-операции и read-only команды её не создают.
- В основной таблице `ydb_migrations` есть колонка `kind` (`legacy` или `step`), записываемая при claim. Старые таблицы автоматически догоняются через DescribeTable (`ALTER TABLE ADD COLUMN kind`, как `hash`/`state`); строки без `kind` читаются fail-safe: repair определяет вид по файлу миграции, если он доступен, иначе по строкам `ydb_migration_steps`, иначе считает legacy. Неизвестное значение `kind` — ошибка bookkeeping. Это позволяет repair отличить step-миграцию, упавшую между claim и первой строкой шага, и не оставить её `applied` без строк шагов. В `--json` отчёте `migration:check/status/show` аддитивно присутствует `migrations[].kind`, когда колонка заполнена.
- Доказанно не-применённый сбой `up(k)` (явно распознанные статусы YDB, отказ commit'а или обычная ошибка колбэка после rollback'а) компенсирует уже применённые шаги `k-1 … 1` в обратном порядке; `down(k)` никогда не выполняется. После полной компенсации основная запись переходит в `failed`.
- Неопределённый исход (сырые transport/socket/session-ошибки, `AbortError`/`TimeoutError`, `UNDETERMINED` и неизвестные статусы) **никогда не компенсируется**: основная запись и шаг остаются `started`. Сбой компенсации немедленно останавливает её, основная запись — `failed`, требуется явный repair.
- Успешный явный revert выполняет `down`-шаги по убыванию индекса, сохраняет терминальные строки `down/applied` и удаляет только основную запись. Сбой `down`-шага не компенсируется вперёд: основная запись остаётся `started`, строка шага — `down/failed` или `down/started`.

#### Состояние `failed` и восстановление

`MigrationRecordState` расширен значением `failed` (2.0.0, additive для типов, но exhaustive-switch в прикладном коде может потребовать обновления). Запись `failed` **никогда не читается как applied**: `applied=false`, `YdbMigrationStatus.failed=true`, `migration:run` и `migration:revert` блокируются до repair, последующие миграции поверх неё не выполняются. Readiness-состояние `failed` блокирующее и использует exit-код **2** (как `interrupted`); в тексте — маркер `[F] failed` и секция с подсказкой `migration:repair`; в `--json` — `migrations[].failed` (при наличии) и верхнеуровневый `failed[]`. Неизвестное значение `state` в таблице учёта — fail-closed ошибка bookkeeping.

> **Breaking note:** CLI/код старых версий читает `failed` как `applied`. Не запускайте старый CLI против bookkeeping, обновлённого новой версией.

`migration:repair <name>` для step-миграции требует присутствующий и валидный файл (перечислить объявленные шаги). `--as-applied` не выполняет колбэки: основная запись → `applied`, каждый объявленный шаг upsert'ится как `up/applied` — всё одной транзакцией `serializableReadWrite`. `--as-reverted`: удаляется только основная запись, шаги upsert'ятся как `down/applied` (строки шагов не удаляются), также одной транзакцией. Транзакция гарантирует отсутствие частичных строк, но не безусловную идемпотентность повтора: при доказанно не-применённом сбое (`not-applied`) изменения не закоммичены и повтор безопасен; при неопределённом исходе (`indeterminate`, например сырой транспортный сбой на commit) транзакция могла уже закоммититься — перед повтором `migration:repair` проверьте запись учёта и строки шагов (повтор `--as-reverted` по уже удалённой записи завершится «No migration record found»). Оба флага одновременно — детерминированная usage-ошибка до подключения к БД. Repair запрещён при возможном активном прогоне другой миграции; fencing/lease не добавляются.

#### Автоматическая генерация миграций и форматирование YQL

`ydb-orm migration:generate <Name>` сравнивает ожидаемые схемы сущностей (с учётом `prefix`, связей и `encryption`) с фактическим состоянием БД через `DescribeTable` и создаёт миграцию из операций `planMigration`. Каталог миграций по умолчанию содержит **только исполняемые файлы миграций** — `.schema.json` и другие снимки схемы не создаются и не требуются ни для генерации next-миграций, ни для `migration:run`/`migration:revert`/`migration:show`/`migration:check`: история хранится в `ydb_migrations`/`ydb_migration_steps`, а каждый следующий `migration:generate` заново сравнивает текущие модели с БД. Явная выгрузка метаданных сущностей доступна отдельной командой `metadata:dump` (для миграций она не нужна).

Каталог миграций выглядит так:

```text
migrations/
├── 1755000000000-CreateUsers.ts
├── 1755000000001-AddPhotos.ts
└── 1755000000002-AddSessions.ts
```

`migration:generate` планирует операции попарно и рендерит step-миграции; legacy-рендер и вывод `renderMigrationFile` остаются байт-в-байт, а ранее созданные миграции выполняются без изменений. Сгенерированный YQL форматируется детерминированно: отступ в два пробела, вложенность относительно JavaScript-конструкции (`ddl(\`…\`)`), настоящие переносы строк, пустые строки между колонками, индексами, `PRIMARY KEY` и `WITH`/TTL, без пробелов в конце строк. Идентификаторы экранируются минимально: безопасные ASCII-имена выводятся без кавычек, зарезервированные слова YQL и имена со спецсимволами/пробелами/путями — в бэктиках с C-экранированием; безопасная сериализация backtick/`\`/`${...}` в template literals выполняется при сборке JS-модуля.

Пример сгенерированного файла:

```ts
import { ddl, step } from '@ycforge/ydb-orm';
import type { YdbStepMigrationDefinition } from '@ycforge/ydb-orm';

/**
 * Migration: 0001-baseline
 */
const migration: YdbStepMigrationDefinition = {
  name: '0001-baseline',
  steps: [
    step('create-table-id_users', {
      up: ddl(`
        CREATE TABLE id_users (
          uuid Uuid,
          email Utf8,
          first_name Utf8,
          last_name Utf8,
          created_at Timestamp,
          updated_at Timestamp,

          INDEX by_email GLOBAL UNIQUE SYNC ON (email),
          INDEX by_created_at GLOBAL SYNC ON (created_at),

          PRIMARY KEY (uuid)
        )
      `),
      down: ddl(`
        DROP TABLE id_users
      `),
    }),
  ],
};

export default migration;
```

Программная генерация модуля миграции (публичный API):

```ts
import fs from 'node:fs';
import {
  planMigration,
  renderMigrationModule,
  YdbSchemaSyncer,
  type ExpectedTableSchema,
} from '@ycforge/ydb-orm';

const syncer = new YdbSchemaSyncer(driver, executor);
const expected: ExpectedTableSchema = {
  tableName: 'users',
  columns: { id: 'Uuid', email: 'Utf8' },
  primaryKey: ['id'],
  indexes: [{ name: 'by_email', columns: ['email'], unique: true }],
};
const existing = await syncer.describeTable(expected.tableName);
const plan = planMigration([expected], [existing]);
fs.writeFileSync(
  'migrations/1755000000000-AddUsers.ts',
  renderMigrationModule('AddUsers1755000000000', '1755000000000-AddUsers', plan),
);
```

`renderMigrationModule` выбирает step- или legacy-формат автоматически; также экспортируются `planMigration`, `renderStepMigrationFile`, `renderMigrationFile`, `createMigrationFile`, `escapeTemplateLiteral`, `formatDdlStatement`, `formatYqlIdentifier` и `quoteYqlIdentifier`. Структурированное представление операций (`YqlDdlStatement`) отделено от форматирования YQL и сериализации JavaScript-модуля. Проектам, использующим ORM, изменения не требуются: новые файлы миграций сразу генерируются отформатированными, старые продолжают загружаться и выполняться по прежнему контракту.

### Обновление с версий до content-based identity

До появления content-based идентичности (#101) миграции сопоставлялись по имени, а загрузчик ещё в одной промежуточной версии позволял файлу объявить собственный `hash`, который перекрывал контентный (#169). При обновлении проекта с таких версий:

- **Проверьте, нет ли в файлах миграций объявленного `hash`** (например, `readonly hash = '...'` на классе или `hash: '...'` в объекте). Если есть — удалите это свойство.
- Если миграция с объявленным hash **уже применялась** при старой версии, её строка в `ydb_migrations` имеет id, производный от **объявленного** hash. После удаления свойства контентный hash не совпадёт с записью, и runner **откажется** выполнять такую миграцию повторно (ошибка «was modified after it was applied», в `migration:show` — `[#]`). Это защита от тихих повторных применений: silent corruption невозможен.
- Чтобы перейти на контентную идентичность безопасно: убедитесь, что изменения схемы от этой миграции реально в БД, затем вручную приведите запись к новому состоянию — `ydb-orm migration:repair <name> --as-applied` (или программно `runner.markMigrationApplied(<migration объект>)`). После этого запись будет сопоставлена уже с новым (контентным) хешем.
- Старые записи **без хеша** (самая первая версия, сопоставление по имени) поддерживаются и сейчас: они сопоставляются по имени, пока не будут перезаписаны reconcile'ом. Изменение содержимого такой миграции после применения — та же ошибка `modified`.

### CLI

Пакет ставит бинарь `ydb-orm`:

```bash
ydb-orm migration:create CreateUsers      # пустая миграция ./migrations/<ts>-CreateUsers.ts
ydb-orm migration:generate AddPhotos      # миграция по diff сущностей и БД
ydb-orm migration:run                     # применить все новые миграции
ydb-orm migration:revert                  # откатить последнюю
ydb-orm migration:show                    # статус миграций (алиас — migration:status)
ydb-orm migration:check                   # проверка готовности для CI (exit != 0, если не готово)
ydb-orm migration:repair 1755000000000-CreateUsers --as-applied   # прерванная миграция дозаведена вручную
ydb-orm entity:create UserProfile         # сущность ./src/user-profile.entity.ts
ydb-orm metadata:dump                     # метаданные сущностей в JSON (stdout, без БД)
ydb-orm entity:diagram                    # Mermaid ER-диаграмма по метаданным (stdout/--output, без БД)
ydb-orm completion bash                   # скрипт shell-автодополнения (bash|zsh|fish)
```

Опции: `--dir <path>` (директория миграций, по умолчанию `./migrations`; для `entity:create` — `./src`), `--config <path>`, `--output <file>` (для `entity:diagram`; существующий файл не перезаписывается), `--json` (для `migration:show`/`migration:status`/`migration:check`), `--verbose` (полный стек ошибки и цепочка cause при сбое). Неизвестные флаги и пустые значения опций считаются ошибкой.

#### Проверка готовности (#152)

`migration:check`, `migration:status` и `migration:show` используют единый **read-only** workflow: команды только читают состояние (`DescribeTable` для `ydb_migrations` + голый `SELECT` записей; для сущностей — `DescribeTable`) и ничего не меняют — в частности, таблица учёта **не создаётся и не изменяется** (никакого `CREATE TABLE`/`ALTER TABLE`). Различимые состояния:

| Состояние      | Exit-код | Значение                                                                                                                       |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| готово         | 0        | все миграции применены; схема совпадает, если проверялась                                                                      |
| `pending`      | 1        | есть неприменённые миграции                                                                                                    |
| `failed`       | 2        | есть упавшие миграции (`state='failed'`, #313): step-миграция требует `migration:repair`                                       |
| `interrupted`  | 2        | есть прерванные миграции (`state='started'`, #101): прошлый запуск оборвался посреди миграции, БД может быть частично изменена |
| `schema-drift` | 3        | схема БД расходится с метаданными сущностей (проверяется только если в конфиге задан массив `entities`)                        |
| `modified`     | 4        | содержимое применённой миграции изменилось после применения (#101)                                                             |
| ошибка команды | 5        | не удалось подключиться/прочитать состояние/неожиданный сбой                                                                   |

Упавшие, прерванные и изменённые миграции явно НЕ считаются успешно применёнными; orphan-записи (файл удалён после применения) выводятся в отчёте, но сами по себе готовность не ломают (кроме orphan в `started`/`failed`). При нескольких состояниях exit-код выбирается по приоритету: `failed` → `interrupted` → `modified` → `pending` → `schema-drift`.

Если таблица учёта `ydb_migrations` ещё не существует (свежая база), она не создаётся: считается, что не применено ничего — при наличии файлов миграций это pending (exit 1), без них — готово (exit 0). В `--json` такое состояние различается полем `bookkeeping: {exists: false}`; легаси-таблицы без колонок `hash`/`state` читаются как есть, без ALTER.

Текстовый режим: сводка/список — в stdout, проблемы и diff схемы — в stderr, итоговая строка начинается с `Up to date:` или `Not ready:`. Цвет diff определяется по реальному потоку вывода и отключается вне TTY и по `NO_COLOR`. Для машинного разбора используйте `--json`: весь отчёт — в stdout со стабильной схемой (`ready`, `state`, `states`, `exitCode`, `pending`/`failed`/`interrupted`/`modified`/`orphaned`, детальный массив `migrations` с опциональными `failed` и `kind`, блок `schema` со списком issues и опциональная аддитивная секция `steps.records`, присутствующая только когда таблица `ydb_migration_steps` существует); не полагайтесь на цвет и формулировки текстового вывода.

#### Интерактивный `entity:create` (#24)

В TTY команда запускает мастер генерации сущности: имя таблицы → колонки
(имя → тип YDB → PK / `@YdbEncrypted` + blind index / `@YdbEnum` со значениями и хранилищем /
`@YdbCreateDateColumn`/`@YdbUpdateDateColumn`) → опциональный TTL (`@YdbTtl`, ISO 8601 duration,
для date-like колонок) → предпросмотр и подтверждение записи.

Гарантии:

- все введённые определения валидируются **до** записи файла (имя таблицы, имена свойств,
  наличие PK, значения enum, типы date-колонок, интервал TTL);
- существующий файл никогда не перезаписывается — коллизия завершается ошибкой до старта вопросов;
- отмена (Ctrl+C) и EOF (Ctrl+D) — чистый выход (exit-код 130), файл не создаётся;
- никаких обращений к БД и DDL — только локальная генерация файла;
- вне TTY (CI, скрипты, закрытый stdin) ввод не читается вовсе: детерминированно создаётся
  шаблон по умолчанию (`uuid` PK + `name`), команда не зависает.

Программная генерация (для скриптов и инструментов) — через публичный API:

```ts
import { createEntityFileFromSpec } from '@ycforge/ydb-orm';

const created = createEntityFileFromSpec('./src', {
  className: 'OrderEntity',
  tableName: 'orders',
  columns: [
    { name: 'uuid', type: 'Uuid', primary: true },
    {
      name: 'status',
      type: 'Utf8',
      enumValues: ['active'],
      enumStorage: 'Utf8',
    },
    { name: 'created_at', type: 'Timestamp', createDate: true },
  ],
});
```

Также экспортируются `validateEntitySpec`, `renderEntityFile`, `buildDefaultEntitySpec`,
`runEntityCreateCommand`/`runEntityCreateWizard` (интерактивный мастер над произвольными
потоками ввода/вывода).

`migration:generate` и `schema:verify` печатают цветной diff расхождений «сущности vs БД», сгруппированный по таблицам; цвет определяется по потоку, куда попадает вывод (для `schema:verify` это stderr), отключается при выводе не в TTY или переменной `NO_COLOR`.

#### Экспорт метаданных: `metadata:dump` (#37)

Read-only команда выгружает метаданные сущностей из конфига (`entities`, как у `migration:generate`) в детерминированный JSON — **без подключения к БД**: ни драйвер, ни executor, ни DDL не задействуются. Команда по природе JSON-only (весь дамп — в stdout), отдельного текстового режима нет.

```bash
ydb-orm metadata:dump
```

Формат версионируется (`format`/`version`); в 2.0.0 это **version 3**:
добавлены `tenantDescriptors` (имя, source, keysTable, PK) и блок `encryption`
сущности (режим, `eekLifetime`, ID провайдеров, `legacy.readFallback`,
tenant binding, envelope-колонки), а у зашифрованных полей — `domain`.
Для каждой сущности выгружаются:

- имя класса и таблицы; колонки с YDB-типами (включая synthetic `{field}_bi` blind-index-колонки, `_ydb_enc_scheme`/`_ydb_envelope` и их `synthetic`/`encryptionRole`) и PK с эффективным порядком колонок; при явном `@YdbEntity({ primaryKeyOrder })` дополнительно эмитится `primaryKeyExplicit: true` (без опции поле отсутствует, поэтому версия формата остаётся **3**, а вывод сущностей без опции побайтово прежний);
- связи всех типов: тип, целевая сущность/таблица, join-колонка, обратное свойство (`inverseProperty`), для many-to-many — ссылка на join-таблицу; физические описания join-таблиц — отдельным списком `joinTables` (колонки, типы из фактических PK, владелец);
- индексы (имя, колонки с учётом порядка, unique) и TTL (колонка, ISO 8601 interval, unit);
- шифрование без секретов: режим, `eekLifetime`, ID провайдеров (только строки), tenant binding, envelope-колонки и декларативные флаги полей (blind index + имя `_bi`-колонки, lazy, aadOverride) с AAD-полями PK; инстансы провайдеров, секреты, ключевой и runtime-материал не экспортируются никогда;
- enum-метаданные (значения в семантическом порядке, storage), JSON-колонки и eager-связи.

Детерминированность: стабильный порядок сущностей (по имени таблицы), колонок, индексов, связей и ключей JSON — повторный запуск даёт побайтово одинаковый вывод. Наследование следует правилам #92/#107: собственные `@YdbIndex`/`@YdbTtl` не наследуются, колонки/PK/шифрование/eager наследуются. Невалидные метаданные (класс без `@YdbEntity`, дубликат таблицы, отсутствие PK, конфликтующие join-таблицы #139, невалидный селектор join-колонки #87, несовместимый TTL) роняют команду с понятной ошибкой до какого-либо вывода.

Программный API для внешних инструментов: `buildMetadataDump(entities)` (+ типы `MetadataDump` и др.) экспортируется из пакета.

#### Mermaid ER-диаграмма: `entity:diagram` (#36)

Read-only команда рендерит те же канонические метаданные (тот же источник, что у `metadata:dump`, — `buildMetadataDump`) в Mermaid ER-диаграмму — **без подключения к БД**. Валидные метаданные обязательны: любая ошибка конфигурации роняет команду до первого байта вывода.

```bash
ydb-orm entity:diagram                    # Mermaid-текст в stdout
ydb-orm entity:diagram --output docs/schema.mmd   # в файл (перезапись запрещена)
```

Что на диаграмме:

- все сущности из `entities` конфига — блоками с колонками и YDB-типами; PK-колонки идут первыми **в эффективном порядке** (явный `primaryKeyOrder` или порядок объявления; порядок составного PK значим, #89) с маркером `PK`;
- связи one-to-many / many-to-one по одной join-колонке дают одну линию `||--o{`; однонаправленный one-to-many рисуется от родителя; one-to-one — `||--o|`; FK-колонки помечены `FK`;
- many-to-many — через физическую join-таблицу (#90/#139): отдельный блок с обеими колонками (`PK, FK`) и двумя линиями владелец → join → обратная сторона;
- детерминизм: порядок блоков/линий стабилен и не зависит от порядка входного списка — повторный запуск даёт побайтово одинаковый вывод;
- безопасные имена: имена таблиц и метки связей всегда в кавычках, недопустимые для атрибутов Mermaid имена колонок санитизируются, а оригинал сохраняется комментарием.

Программный API: `buildEntityDiagram(entities)` и `writeDiagramFile(path, diagram)` экспортируются из пакета.

Автодополнение команд и флагов для шелла:

```bash
# bash
ydb-orm completion bash | sudo tee /etc/bash_completion.d/ydb-orm
# zsh (путь из $fpath)
ydb-orm completion zsh > ~/.zsh/completions/_ydb-orm
# fish
ydb-orm completion fish > ~/.config/fish/completions/ydb-orm.fish
```

Конфиг подключения — `./ydb-orm.config.ts` (или `.mts`/`.mjs`/`.js`; ищется в текущей директории и выше, до корня ФС; поддерживается как default, так и именованный экспорт):

```ts
import { createAuth, authKeyFromFile } from '@ycforge/auth';
import { UserEntity } from './src/user.entity.js';

export default {
  endpoint: process.env.YDB_ENDPOINT!,
  auth: createAuth(authKeyFromFile('./authorized_key.json')),
  entities: [UserEntity], // нужно для migration:generate
  migrationsDir: './migrations', // опционально
};
```

Без конфига CLI читает `YDB_ENDPOINT` (или `YDB_CONNECTION_STRING`), но для задания `auth` всё равно потребуется `ydb-orm.config.ts`. Необязательный `prefix` верхнего уровня (тот же контракт, что `YdbModuleOptions.prefix`, #315) проверяется при загрузке конфига, включая офлайн-команды (`metadata:dump`, `entity:diagram`).

`migration:generate` строит diff по всем `entities` из конфига: нет таблицы → `CREATE TABLE` (+ `DROP TABLE` в `down`), нет колонок → `ADD COLUMN` (+ `DROP COLUMN` в `down`). Расхождения типа/PK и лишние колонки не меняются автоматически — попадают в миграцию как `WARNING`-комментарии.

Если расхождение выглядит как переименование (ровно одна лишняя колонка БД и одна новая колонка сущности с тем же типом, без участия PK/индексов/TTL/blind-index), генератор не делает ADD/DROP молча: в `up()`/`down()` добавляется комментарий-подсказка вида `ALTER TABLE ... RENAME COLUMN ... TO ...`, а применение остаётся ручным — YQL пока не поддерживает `RENAME COLUMN`. При неоднозначности (несколько кандидатов, ключевые колонки, метаданные шифрования) поведение прежнее: `ADD COLUMN` + `WARNING`. Таблицы, построенные из метаданных и без shadow-колонок, сохраняют rename-подсказки. Остающееся ограничение: если последний shadow-источник удалён и `previousShadowColumns` не передан, удалённая shadow-колонка может выглядеть кандидатом на переименование — подсказку нужно проверить вручную.

### Программный API

`YdbMigrationRunner` (run/revert/status, восстановление после сбоев — `markMigrationApplied`/`removeMigrationRecord`), `loadMigrationsFromDir`, `planMigration`, `executeSql` экспортируются из пакета — можно встроить миграции в свой пайплайн.

В `YdbMigrationStatus` поле `applied` равно `true` **только** для здорово применённой миграции: изменённая после применения (`contentChanged`) и прерванная (`interrupted`) миграции — не `applied` (флаг несёт истинную причину); orphan-записи информационны. Не полагайтесь на `applied` как на «есть запись учёта» — проверяйте готовность через `evaluateMigrationCheck`/`migration:check`.

---

## Разработка

Монорепозиторий (Yarn 4 workspaces): ядро — `packages/ydb-orm`, NestJS-интеграция — `packages/ydb-orm-nestjs`.

```bash
yarn install
yarn build             # оба пакета: tsc → dist/ (ESM + .d.ts)
yarn test              # jest (ESM), unit + NestJS-интеграционные тесты обоих пакетов
yarn test:e2e          # e2e против реальной YDB (нужен YDB_ENDPOINT)
yarn test:package      # CJS-мосты, pack-манифесты, consumer type-check
yarn lint              # eslint --fix
yarn format            # prettier --write
```

Тесты не ходят в сеть: NestJS-интеграционные тесты (`packages/ydb-orm-nestjs/test/`)
подменяют `YDB_DRIVER` / `YDB_QUERY` через `overrideProvider`.

## Замечания

- Версия `@bufbuild/protobuf` запинена на `2.12.0`: на `^` ломается типизация `anyUnpack` из-за расхождения branded-типов с `@ydbjs/*`.
- Запросы к YDB параметризованы (`query.parameter(...)`) — значения никогда не конкатенируются в SQL.

## Привязка шифрования к записи

`YdbEncryptionContext.primaryKeyValue` для encrypt/decrypt — канонический JSON:
`["pk:v1", [[имя, тип YDB, значение], ...]]`. Все компоненты обязательны;
отсутствующий PK не заменяется частичной строкой. Значения нормализуются к
представлению, сохраняемому SDK: UUID, точность Date/Datetime/Timestamp, Bytes,
Int64 и enum. Blind-index поиск не требует PK; провайдер должен разделять
индексы по таблице и полю, не включая идентичность конкретной строки.

Явная проекция зашифрованного поля автоматически включает полный PK, даже при
`aadOverride`, а также необходимые AAD-поля. Eager и lazy decrypt получают одну
и ту же идентичность записи. `save()` не переиспользует pending lazy ciphertext,
если PK или AAD изменились: сначала вызовите `decryptField()`/`decryptLazyFields()`,
**до изменения привязки**, затем меняйте поля и сохраняйте plaintext. Иначе
запись отклоняется до SQL. Lazy decrypt после изменения привязки также
отклоняется; сначала восстановите исходные значения ключа/AAD.

Боевые провайдеры `orm-security-providers` дополнительно аутентифицируют
таблицу, поле, полный PK и AAD. При использовании одного ключа для нескольких
БД задавайте разные `domain` у провайдеров. Новый формат beta-провайдеров и
blind indexes несовместим со старым; автоматический legacy-read для них не
предусмотрен. Кастомным провайдерам, использующим primaryKeyValue, нужно учесть
новый формат PK перед обновлением.

## Serverless: безопасные настройки и сборка

```ts
import { serverlessYdbOptions } from '@ycforge/ydb-orm';

const options = serverlessYdbOptions({
  endpoint: process.env.YDB_ENDPOINT!,
  auth, // готовый AuthManager
  // Переопределяйте лимит с учётом параллельности и RU-бюджета.
  poolOptions: { maxSize: 4 },
});
```

Профиль задаёт `sync: false`, `minSize: 0`, `maxSize: 4`,
`waitQueueFactor: 2`, `ydb.sdk.ready_timeout_ms: 10000` и
`ydb.sdk.discovery_timeout_ms: 5000`. Это отправная точка, а не оптимальные
значения для любой нагрузки. Явно заданные параметры имеют приоритет.

Пул принадлежит экземпляру приложения: 20 тёплых функций с `maxSize: 4`
могут создать до 80 сессий. Начните с 1–4 сессий на функцию, измеряйте очередь,
задержку запросов и перегрузки, затем увеличивайте лимит. `minSize` у текущего
SDK не прогревает сессии заранее. `poolOptions.sessionTimeout` SDK не
поддерживает: теперь неизвестные опции отвергаются вместо молчаливого
игнорирования. Для idle-соединений смотрите
`driverOptions['ydb.sdk.connection_idle_timeout_ms']` — это таймаут соединения,
а не сессии пула.

Задавайте дедлайн операции явно, например
`{ signal: AbortSignal.timeout(5000), timeout: 3000 }`. Общий бюджет функции
должен включать ready/discovery, запросы и возможные повторы. Создавайте
Driver/ORM один раз вне handler и переиспользуйте на тёплых вызовах; не
закрывайте общий Driver после каждого запроса.

Для production применяйте миграции при развёртывании, оставляя `sync: false`.
При `sync: true` библиотека обязана проверить актуальную схему: описание таблиц
теперь выполняется группами до четырёх параллельных RPC, а DDL — последовательно
после успешной проверки описаний. Между холодными экземплярами кеша схемы нет;
задержка проверки не может исчезнуть без отказа от проверки. На serverless
ответ `SCHEME_ERROR` без issues дополнительно проверяется через
Scheme.DescribePath; неоднозначные и permission-ошибки не превращаются в
CREATE TABLE. Для такого fallback нужны права вызова Scheme API.

### CommonJS и NestJS/esbuild

Основная сборка остаётся ESM; для CommonJS есть асинхронный мост, не зависящий
от синхронного `require(esm)` и не создающий вторую копию ORM:

```js
const { load } = require('@ycforge/ydb-orm/cjs');
async function bootstrap() {
  const { YdbSchemaSyncer } = await load();
}

// NestJS-интеграция — отдельный мост:
const { load: loadPackage } = require('@ycforge/ydb-orm-nestjs/cjs');
const { YdbCoreModule } = await loadPackage();
```

Синхронный `require('@ycforge/ydb-orm')` не является переносимым способом
потребления ESM. Поддерживаемый runtime — Node ≥22.18.0. Полный проверяемый
пример `tsc → esbuild`, настройки metadata для DI и external dependencies:
[packages/ydb-orm-nestjs/examples/serverless-nest](https://github.com/ycforge/ydb-orm/tree/main/packages/ydb-orm-nestjs/examples/serverless-nest).

### Изменения поведения и переход существующих приложений

- **2.0.0: NestJS-интеграция вынесена в `@ycforge/ydb-orm-nestjs`.**
  Подпуть `@ycforge/ydb-orm/nest` удалён без shim, `loadNest()` удалён из
  `@ycforge/ydb-orm/cjs`. Ядро больше не содержит NestJS-кода и peer-зависимостей.
  Инструкция: [MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).
- `findAll()` без `limit` возвращает все matching строки без неявного
  LIMIT. При явном `limit` остаётся ограниченная выборка (максимум
  1000 строк). Метод `findAllPaged()` считается устаревшим — используйте
  `findAll()`.
- В JSON-полях обычная строка теперь всегда является **JSON-значением**:
  `'hello'` записывается как `"hello"`; `'123'` остаётся строкой при чтении.
  Для уже сериализованного текста используйте `rawJson('{"x":1}')` из основного
  пакета. Маркер проверяет валидность JSON до отправки запроса. Это изменение
  контракта: прежние вызовы с готовым JSON-текстом нужно перевести на rawJson.
  Объекты и массивы работают как прежде. Native Json/JsonDocument читаются как
  значения, уже декодированные SDK; custom executor должен соблюдать этот
  контракт. `@YdbJson` на Utf8 декодируется ORM. Старые невалидные строки в Utf8
  необходимо мигрировать отдельно; автоматически исправлять данные при чтении
  библиотека не пытается.
- `@YdbCreateDateColumn()` / `@YdbUpdateDateColumn()` сами объявляют Timestamp,
  если колонка ещё не объявлена. Существующий явный `@YdbColumn` сохраняется.
- `orderBy` / `addOrderBy` принимают ключи сущности на уровне типов и проверяют
  наличие колонки сразу при вызове; опечатка больше не ждёт выполнения запроса.
