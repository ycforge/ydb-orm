# @ycforge/ydb-orm-nestjs

NestJS integration for [`@ycforge/ydb-orm`](https://www.npmjs.com/package/@ycforge/ydb-orm):
`YdbOrmModule` / `YdbCoreModule`, DI tokens and repositories.

The package exports **NestJS-specific API only** and does not re-export the
core. Entities, decorators, `YdbRepository`, transactions, topics and schema
helpers are imported from `@ycforge/ydb-orm`.

## Installation

```bash
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs

# optional:
yarn add class-validator
```

`@ycforge/ydb-orm` is a required peer of the Nest package. Keep both packages
on the same major version: the `@ycforge/ydb-orm/internal` contract is not
semver-stable.

## Quick start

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

`forRoot` accepts the same async options as `YdbCoreModule.forRootAsync`
(`useFactory` / `useClass` / `useExisting`) and re-exports the core module.

## Repository through DI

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

`YdbOrmModule.forFeature([...])` is mandatory: without it Active Record calls
fail with «YDB executor not set».

## Multiple configurations

```ts
YdbCoreModule.forRootAsync({ useFactory: () => defaultOptions }),
YdbCoreModule.forRootAsync({
  name: 'reporting',
  useFactory: () => reportingOptions,
}),

YdbOrmModule.forFeature([UserEntity]),
YdbOrmModule.forFeature([ReportEntity], 'reporting'),
```

Named configurations get their own DI tokens:
`getRepositoryToken(Entity, name)`, `getTransactionManagerToken(name)`,
`getTopicsToken(name)`, `getCoreCleanupToken(name)` and
`getScopedToken(base, name)`. One entity can belong to only one active
configuration.

## Public API

- Modules: `YdbOrmModule`, `YdbCoreModule`
- Provider helper: `createActiveRecordEntityProvider`
- Repositories: `getRepositoryToken`, `getActiveRecordInitToken`, `InjectRepository`
- Tokens: `YDB_DRIVER`, `YDB_QUERY`, `YDB_OPTIONS`, `YDB_CREDENTIALS_PROVIDER`,
  `YDB_ENCRYPTION_PROVIDER`, `YDB_BLIND_INDEX_PROVIDER`, `YDB_VALIDATION_PROVIDER`,
  `YDB_SCHEMA_SYNC`, `YDB_CORE_SCOPE`, `YDB_CORE_LIFECYCLE`, `YDB_ORM_SCOPE`,
  `YDB_CONNECTION_NAME`, `DEFAULT_CONNECTION_NAME`
- Token helpers: `getScopedToken`, `getTransactionManagerToken`,
  `getTopicsToken`, `getCoreCleanupToken`
- Types: `YdbOptionsFactory`, `YdbModuleAsyncOptions`

`YDB_CACHE_PROVIDER` is defined in the core; import it from
`@ycforge/ydb-orm`. Core API (`YdbBaseEntity`, `YdbRepository`,
`YdbTransactionManager`, `YdbTopics`, `YdbSchemaSyncer`, decorators) is
intentionally not exported by this package.

## CommonJS

```js
const { load } = require('@ycforge/ydb-orm-nestjs/cjs');
const { YdbCoreModule } = await load();
```

Synchronous `require()` of the ESM package is not supported.

## Examples

- [`examples/01-crud`](examples/01-crud)
- [`examples/02-transactions`](examples/02-transactions)
- [`examples/03-encryption`](examples/03-encryption)
- [`examples/04-schema-sync`](examples/04-schema-sync)
- [`examples/serverless-nest`](examples/serverless-nest)

## Migrating from 1.x

The `@ycforge/ydb-orm/nest` sub-path was removed in 2.0.0. See
[MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).
