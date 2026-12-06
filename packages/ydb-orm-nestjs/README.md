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

## Публичный API

- Модули: `YdbOrmModule`, `YdbCoreModule`
- Провайдер: `createActiveRecordEntityProvider`
- Репозитории: `getRepositoryToken`, `getActiveRecordInitToken`, `InjectRepository`
- Токены: `YDB_DRIVER`, `YDB_QUERY`, `YDB_OPTIONS`, `YDB_CREDENTIALS_PROVIDER`,
  `YDB_ENCRYPTION_PROVIDER`, `YDB_BLIND_INDEX_PROVIDER`, `YDB_VALIDATION_PROVIDER`,
  `YDB_SCHEMA_SYNC`, `YDB_CORE_SCOPE`, `YDB_CORE_LIFECYCLE`, `YDB_ORM_SCOPE`,
  `YDB_CONNECTION_NAME`, `DEFAULT_CONNECTION_NAME`
- Хелперы токенов: `getScopedToken`, `getTransactionManagerToken`,
  `getTopicsToken`, `getCoreCleanupToken`
- Типы: `YdbOptionsFactory`, `YdbModuleAsyncOptions`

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
- [`examples/serverless-nest`](examples/serverless-nest)

## Переход с 1.x

Подпуть `@ycforge/ydb-orm/nest` удалён в 2.0.0. См.
[MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).
