# @ycforge/ydb-orm

[![npm (scoped)](https://img.shields.io/npm/v/@ycforge/ydb-orm)](https://www.npmjs.com/package/@ycforge/ydb-orm)
[![NPM](https://img.shields.io/npm/l/@ycforge/ydb-orm)](./LICENSE)
[![GitHub issues](https://img.shields.io/github/issues/ycforge/ydb-orm)](https://github.com/ycforge/ydb-orm/issues)

A TypeORM-like ORM for [YDB (Yandex Database)](https://ydb.tech/) in TypeScript: Active Record, relations, field encryption with blind index, schema sync, transactions, YDB topics, and migrations. **The package core is framework-agnostic** — it works without NestJS; the NestJS integration is extracted into the separate [`@ycforge/ydb-orm-nestjs`](https://www.npmjs.com/package/@ycforge/ydb-orm-nestjs) package.

Principles: convenience, minimalism (in memory and CPU usage), and functionality.

Runtime — Node.js ≥ 22.18 (native `.ts` import via type stripping), ESM (`"type": "module"`, `module: nodenext`). Driver — [`@ydbjs/*`](https://github.com/ydb-platform/ydb-js-sdk) (the new-generation SDK).

## Installation

```bash
# core only (standalone, CLI, scripts):
yarn add @ycforge/ydb-orm

# core + NestJS integration and its peer dependencies:
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs

# optional, for ClassValidatorProvider scenarios:
yarn add class-validator
```

`@ycforge/ydb-orm-nestjs` is a separate package that **does not re-export the
core**: `YdbBaseEntity`, decorators, `YdbRepository`, transactions and topics
are imported from `@ycforge/ydb-orm`; modules, DI tokens and
`InjectRepository` — from `@ycforge/ydb-orm-nestjs`.

> **2.0.0:** the `@ycforge/ydb-orm/nest` sub-path has been removed. Install
> `@ycforge/ydb-orm-nestjs` and update imports — see
> [MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).

---

## Quick start (standalone, without frameworks)

### 1. Defining an entity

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

### 2. Setting up the executor

```ts
const opts = {
  endpoint:
    'grpcs://ydb.serverless.yandexcloud.net:2135/?database=/ru-central1/...',
  auth: createAuth(authKeyFromFile('./authorized_key.json')),
};

const driver = await createDriver(opts);
const executor = createExecutor(driver, opts);

configureEntities([UserEntity], { executor });
// from this point on, the entity's Active Record methods work
```

`configureEntities` binds the executor and encryption providers to entities directly, without DI.

### 3. Active Record

```ts
// a single record by PK
const user = await UserEntity.find({ uuid: '...' });

// a query with conditions and a limit
const admins = await UserEntity.findAll({ is_admin: true }, { limit: 50 });

// INSERT/UPDATE
const u = new UserEntity();
u.name = 'Ivan';
await UserEntity.save(u); // uuid is generated automatically (v7)

// transactions
const txManager = new YdbTransactionManager(executor);
await txManager.runInTransaction(async (trx) => {
  await UserEntity.save(user, { trx });
});
```

### Repository (standalone)

In addition to Active Record (`UserEntity.find(...)`), direct access to the repository is available:

```ts
import { getOrCreateRepository } from '@ycforge/ydb-orm';

// the repository is created automatically after configureEntities
const repo = getOrCreateRepository(UserEntity);

const user = await repo.findOneBy({ uuid });
const users = await repo.findAll({ name: 'Ivan' }, { limit: 50 });
const count = await repo.count({ is_admin: true });
await repo.save(entity);
await repo.insertMany([u1, u2]);
await repo.updateBy({ status: 'old' }, { status: 'archived' });
await repo.deleteBy({ status: 'deprecated' });
```

`YdbEntityManager` is a repository factory (handy when you need to work with different entities through a single interface):

```ts
import { YdbEntityManager } from '@ycforge/ydb-orm';

const manager = new YdbEntityManager();
const userRepo = manager.getRepository(UserEntity);
const postRepo = manager.getRepository(PostEntity);

// CRUD through the repository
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

// Transactions — pass { trx } to any method
const txManager = new YdbTransactionManager(executor);
await txManager.runInTransaction(async (trx) => {
  await userRepo.save(user, { trx });
  await postRepo.save(post, { trx });
});
```

`YdbRepository` is the core of the ORM: all the CRUD logic lives in it (and in `YdbEntityPersistence`/`YdbEntityRelations` under the hood). Active Record remains fully functional: the static methods `UserEntity.find(...)` are a thin facade delegating to the same repository. Both styles (Active Record and Repository) can be mixed in a single application.

### Schema sync in standalone mode

```ts
import { YdbSchemaSyncer } from '@ycforge/ydb-orm';

const syncer = new YdbSchemaSyncer(executor);

// verification without changes
const issues = await syncer.verify([UserEntity]);
console.log(issues);

// applying (CREATE TABLE / ALTER TABLE ADD COLUMN)
await syncer.sync([UserEntity]);
```

---

## Quick start (NestJS, optional)

For NestJS applications, install [`@ycforge/ydb-orm-nestjs`](https://www.npmjs.com/package/@ycforge/ydb-orm-nestjs).
Modules and DI tokens come from the Nest package; entities and decorators come
from the core:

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
        sync: true, // like synchronize in TypeORM — dev only!
      }),
    }),
    YdbOrmModule.forFeature([UserEntity]),
  ],
})
export class AppModule {}
```

`YdbCoreModule.forRootAsync` supports `useFactory` / `useClass` / `useExisting` (as in NestJS). `YdbOrmModule.forFeature([...Entity])` is required for NestJS: without it, the entity's static methods fail with «YDB executor not set».

### Repository (NestJS DI)

In addition to Active Record (`UserEntity.find(...)`), `YdbOrmModule.forFeature` registers an injectable `YdbRepository<Entity>`:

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

`YdbEntityManager`, a repository factory, is also available (`manager.getRepository(UserEntity)`). `YdbRepository` is the core of the ORM: all the CRUD logic lives in it (and in `YdbEntityPersistence`/`YdbEntityRelations` under the hood). Active Record remains fully functional: the static methods `UserEntity.find(...)` etc. are a thin facade delegating to the repository.

---

## Multiple independent configurations in one process (#199)

A single process can serve several independent YDB configurations (different endpoints/authentication/providers/transactions) — for example, the main database and an analytical data warehouse. A configuration is identified by a name (`'default'` by default).

### Entity ownership contract

- **One entity — one active configuration.** An entity class physically cannot belong to two configurations: the executor and providers are stored per class.
- An attempt to register an entity in a different active configuration is a **deterministic error** at bootstrap.
- Re-registration **in the same** configuration (re-bootstrap) is **idempotent**.
- After a configuration is closed (`app.close()` in NestJS, or recreating the scope in standalone), its entities are released and can be reused in another configuration.
- If `configureEntities()` / `forFeature` fails during initialization (validation, executor, runtime error), ownership is **rolled back** — the entity does not remain a «zombie» in a foreign configuration.

### Standalone

```ts
import {
  createOrmScope,
  configureEntities,
  createDriver,
  createExecutor,
} from '@ycforge/ydb-orm';
import { createAuth } from '@ycforge/auth';

// The 'default' configuration (as usual)
const defaultExecutor = createExecutor(
  createDriver({
    endpoint: 'grpcs://default...',
    auth: createAuth({ type: 'metadata' }),
  }),
);
configureEntities([UserEntity], { executor: defaultExecutor });

// A named configuration 'reporting' with its own executor and settings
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

Without a `scope`, entities are bound to the process-level `'default'` scope — the previous behavior.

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
    // the 'default' configuration
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        endpoint: 'grpcs://default...',
        auth: createAuth({ type: 'metadata' }),
      }),
    }),

    // the 'reporting' configuration — a separate executor, separate transactions
    YdbCoreModule.forRootAsync({
      name: 'reporting',
      useFactory: () => ({
        endpoint: 'grpcs://reporting...',
        auth: createAuth({ type: 'metadata' }),
        transactions: { ambient: true, warnOutsideTransaction: true },
      }),
    }),

    // Entities are bound to their configuration:
    // forFeature without a name → 'default'; forFeature([...], 'reporting') → 'reporting'
    YdbOrmModule.forFeature([UserEntity]),
    YdbOrmModule.forFeature([ReportEntity], 'reporting'),
  ],
})
export class AppModule {}
```

Injecting the repository and the transaction manager by configuration name:

```ts
@Injectable()
export class ReportService {
  constructor(
    // the repository from the 'reporting' configuration
    @InjectRepository(ReportEntity, 'reporting')
    private readonly reportRepo: YdbRepository<ReportEntity>,
    // the transaction manager from the 'reporting' configuration (a separate instance)
    @Inject(getTransactionManagerToken('reporting'))
    private readonly txManager: YdbTransactionManager,
  ) {}
}
```

For the `'default'` configuration, tokens and names match the historical ones:

```ts
// equivalent to: InjectRepository(UserEntity) and module.get(YdbTransactionManager)
@InjectRepository(UserEntity)           // → getRepositoryToken(UserEntity)
@Inject(YdbTransactionManager)          // → getTransactionManagerToken('default')
```

### Public API for named configurations

| API                                                  | Description                                                                                                                                                     |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `YdbModuleAsyncOptions.name`                         | The configuration name in `YdbCoreModule.forRootAsync()`. `'default'` (by default) is the single configuration; named ones create an isolated set of DI tokens. |
| `YdbOrmModule.forFeature(entities, connectionName?)` | Registers entities into a configuration. `connectionName` defaults to `'default'`.                                                                              |
| `getRepositoryToken(Entity, connectionName?)`        | The repository DI token. For `'default'` — the historical format; for named ones, the token is suffixed with `@<name>`.                                         |
| `@InjectRepository(Entity, connectionName?)`         | A decorator for injecting a repository.                                                                                                                         |
| `getTransactionManagerToken(name)`                   | The `YdbTransactionManager` DI token. For `'default'` — a class token; for named ones — a symbol.                                                               |
| `createOrmScope(name, { transactions, prefix })`     | Standalone: creates a configuration scope (including an optional table prefix, #315). Passed to `configureEntities(..., { scope })`.                            |
| `releaseOrmScope(scope)`                             | Releases all entities of the scope (called automatically by `app.close()` in NestJS).                                                                           |

### Isolation of transaction settings

The `ambient` and `warnOutsideTransaction` settings are bound to a specific configuration through its scope. Isolation is guaranteed: `ambient: true` in the `'reporting'` configuration does not affect `'default'`, and vice versa.

### Migrating from a single configuration

Existing applications **do not require changes**. If you use a single configuration (`YdbCoreModule.forRootAsync()` without `name`, `YdbOrmModule.forFeature([...])` without `connectionName`), everything works as before — that is exactly the `'default'` configuration.

To add a second configuration:

1. Add a second `YdbCoreModule.forRootAsync({ name: 'name', ... })` with its own `endpoint`/`auth`.
2. Wire up the second configuration's entities via `YdbOrmModule.forFeature([...], 'name')`.
3. For repository and transaction manager injections of the second configuration, use the name: `@InjectRepository(Entity, 'name')`, `getTransactionManagerToken('name')`.

Entities cannot be shared between configurations: if `UserEntity` is needed both in `'default'` and in `'reporting'`, declare a separate entity class for each configuration.

### Table prefix (`prefix`, #315)

`YdbModuleOptions.prefix` (NestJS `forRoot`/`forRootAsync` options, standalone scope via `createOrmScope(name, { prefix })`, CLI `ydb-orm.config.*`) prefixes physical table names with a literal concatenation `prefix + logicalName`:

- allowed `prefix`: ASCII letters, digits and underscores only (`[A-Za-z0-9_]+`); `undefined` disables prefixing, an explicit `''` or any other value fails with `TypeError` and `code: 'INVALID_TABLE_PREFIX'`. With a prefix configured, both the source logical name and the effective name must be valid SQL identifiers; the effective name is additionally limited to 255 characters;
- `@YdbEntity('countries', { ignoreGlobalPrefix: true })` keeps the logical table name `countries`; the flag is own metadata and is not inherited. Many-to-many `@JoinTable` tables are always prefixed regardless of the flag on either side;
- migration bookkeeping (`ydb_migrations` and reserved `ydb_migration_steps`), envelope keys/jobs/audit tables and their effective physical names follow the same prefix; tenant keyspace names and tenant PK values stay logical; blind-index/AAD table-bound contexts and job payloads use the physical name;
- `schema:verify`, `metadata:dump` and `entity:diagram` show effective physical names; generated migration SQL embeds physical names, hand-written migration SQL is executed verbatim. Read-only commands never fall back to unprefixed bookkeeping;
- within one configuration physical collisions (including `ignoreGlobalPrefix`, join tables, migration bookkeeping and internal envelope tables) fail configuration; two active NestJS configurations with the same non-empty prefix (different `name`) log one warning per pair;
- generated client cache keys/tags include the `(scope.name, prefix)` pair; without a prefix SQL, DDL, dumps and cache formats are byte-identical to previous versions.

---

## Active Record

```ts
await UserEntity.find({ uuid }); // a single record or null
await UserEntity.findAll({ name: 'Ivan' }, { limit: 50, offset: 0 });
await UserEntity.count({ name: 'Ivan' });
await UserEntity.save(user); // insert (uuid generated, v7 by default) or update by uuid
await UserEntity.insertMany([u1, u2]); // batches of 100
await user.loadRelations(['roles']);
```

`QueryOptions`: `trx`, `timeout` (ms), `signal` (AbortSignal), `limit` (no implicit default for `findAll` — all matching rows; max 1000 when set; the semantics are the same as for the builder's `limit()` — see the table below: `0` → empty result, negative/fractional — `Invalid LIMIT` error), `offset`.

## QueryBuilder

A fluent builder on top of Active Record (`src/query/`):

```ts
const photos = await PhotoEntity.query()
  .where({ is_public: true })
  .andWhere({ author_email: 'a@b.c' }) // encrypted + blind index — same as in find
  .orderBy('rating', 'DESC')
  .addOrderBy('title')
  .limit(20)
  .offset(10)
  .getMany();

await PhotoEntity.query().where({ is_public: true }).getOne(); // the first one or null
await PhotoEntity.query().where({ is_public: true }).getCount(); // COUNT(*)
const { sql, values } = await PhotoEntity.query()
  .where({ is_public: true })
  .toYql(); // without executing
```

The builder is reusable: `getOne()`/`getMany()`/`toYql()` do not mutate its state; the same builder can be executed multiple times (for example, `getOne()`, then `getMany()` with the retained limit).

The explicit `limit()` semantics (no silent clamp into 1..1000):

| call                                        | resulting `LIMIT`                                              |
| ------------------------------------------- | -------------------------------------------------------------- |
| limit not set                               | `100` — protective default (constant `DEFAULT_RETRIEVE_LIMIT`) |
| `limit(0)`                                  | `0` — guaranteed empty result                                  |
| `limit(n)`, 1 ≤ n ≤ 1000                    | `n`                                                            |
| `limit(n)`, n > 1000                        | `1000` — protective ceiling (`MAX_RETRIEVE_LIMIT`)             |
| `limit(negative / fractional / non-finite)` | `Invalid LIMIT` error                                          |

WHERE supports comparison operators, the logical groups `$or`/`$and`, and JSON operators. Fields in WHERE/ORDER BY are validated against the entity metadata.

### WHERE operators

```ts
await UserEntity.findAll({
  $or: [{ balance: { $gte: 100 } }, { is_admin: true }],
  is_banned: false,
});
```

Supported operators:

- `$eq` — equality (`=`), used by default with `{ field: value }`.
- `$ne` — not equal (`!=`), supports `null` (`IS NOT NULL`).
- `$gt`, `$gte`, `$lt`, `$lte` — numeric/string comparisons.
- `$like` — `LIKE` (`Utf8` columns only).
- `$in` — `IN (...)` (the array must be non-empty).
- `$between` — `BETWEEN lo AND hi` (an array of two values).
- `$jsonExists` / `$jsonValue` — for `Json` / `JsonDocument` / `@YdbJson()` columns.

Logical groups:

- `$and: [...]` — joins nested conditions with `AND`.
- `$or: [...]` — joins nested conditions with `OR`.

Groups can be nested inside each other.

### Filtering by related entities (#17)

In WHERE, instead of a column, you can specify a relation property (`@OneToMany` / `@ManyToOne` / `@OneToOne` / `@ManyToMany`) with a conditions object over the columns of the related entity — root rows are filtered by the presence of a matching related row:

```ts
// Users who have a role 'admin' (one-to-many)
await UserEntity.findAll({ userRoles: { is_global: true } });

// Several related predicates + ordinary root conditions (AND)
await PhotoWithTagsEntity.findAll({
  title: { $like: '%sunset%' },
  tags: { name: 'nature' }, // many-to-many through a join table
  author: { status: 'active' }, // many-to-one
});

// Logical groups mix root columns and relations
await UserEntity.findAll({
  $or: [{ uuid: someUuid }, { userRoles: { role_uuid: adminRoleUuid } }],
});
```

Supported relation forms and the generated YQL (a semi-join `IN` with a non-correlated subquery — the `EXISTS` semantics; the YQL core does not support correlated subqueries, and such an `IN` does not produce duplicate root rows, so `DISTINCT`/`JOIN` are not needed):

| relation                 | condition                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| one-to-many              | `root.pk IN (SELECT child.fk FROM target WHERE pred)`                                                |
| many-to-one / one-to-one | `root.fk IN (SELECT target.pk FROM target WHERE pred)`                                               |
| many-to-many             | `root.pk IN (SELECT jt.owner FROM jt WHERE jt.inverse IN (SELECT target.pk FROM target WHERE pred))` |

For **composite** shadow relations (`REL-13.2`/`REL-13.3`) the shape depends on the predicate:

- a predicate containing the **complete target PK** is translated directly into equality predicates on the FK columns (`fk1 = $w AND fk2 = $w`) — one query, no target fetch;
- a predicate over non-PK target columns first fetches target identities (`SELECT pk1, pk2 FROM target WHERE ...`) and then applies a bounded grouped predicate to the root query `(fk1 = $w AND fk2 = $w) OR (...)`. An identity set too large for one bounded predicate is rejected with `RELATION_COMPOSITE_UNSUPPORTED` (no unbounded generated query, `limit`/`offset` unchanged);
- single-column relations keep the legacy `IN (SELECT ...)` shape and query count.

An empty predicate `{ tags: {} }` means «there is at least one related row». Relations can be nested (`{ linkedUser: { roles: { role: 'admin' } } }`).

Constraints and guarantees:

- **Only unencrypted columns**: `@YdbEncrypted` fields of the related entity (including their `{field}_bi`) are forbidden in related filters — an attempted use fails with a clear error.
- Path validation against metadata: an unknown relation/column, an undeclared join column, incompatible join-column types, a composite PK on the join side (for one-to-many — on the root; for many-to-one/one-to-one — on the target), or a missing `@JoinTable` for many-to-many are rejected with an error **before the SQL is executed**.
- All values are bound as query parameters; literals never end up in the SQL.
- Works in all the methods sharing the WHERE pipeline: `find`/`findOneBy`, `findAll`/`findBy`, `count`, `updateBy`, `deleteBy`, and in the QueryBuilder (`where`/`andWhere`/`orWhere`); `{ trx }`/ambient transactions and limits are preserved.

## Decorators

### Relations without a scalar FK (relation-owned shadow foreign keys)

`@ManyToOne` can own the physical FK columns itself — no declared scalar property
is required. This works for single and composite target PKs:

```ts
@YdbEntity('organizations')
class Organization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') id: string;
  @YdbPrimaryColumn('Utf8') region_id: string;
}

@YdbEntity('orders')
class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid') id: string;

  // Physical columns: organizationId, organizationRegionId
  @ManyToOne(() => Organization)
  organization: Organization;
}
```

Rules:

- **Naming** — `camelCase(`${relationProperty}_${referencedProperty}`)`
  (`organization` + `id` → `organizationId`, `organization` + `region_id` →
  `organizationRegionId`). `relationJoinColumnName()` is the only generator.
- **Writes** — a full or partial target object is accepted; a partial object must
  contain the **whole** PK tuple (`{ id, region_id }`). An unset (`undefined`)
  property leaves the FK unchanged. For a **non-primary** relation, `null` clears
  every component on an attached instance (`save`/`update`); a fresh keyed
  instance without a stored snapshot does not derive a clear from `null` on
  update (the FK is omitted from SET); a stateless
  `updateBy(where, { relation: null })` compiles a typed `NULL`. For a **primary**
  relation, `null` (and the equivalent all-null object) rejects with
  `RELATION_VALUE_REQUIRED` before SQL, while a changed non-null tuple is a rekey
  error. An explicit clear on an attached instance also works when the FK columns
  were not selected: attachment is defined by the captured physical key.
- **Composite declared FK** — a composite FK supplied only through declared
  scalars must be complete or all-null; a mix of `null` and non-null values is
  rejected (`RELATION_VALUE_INCOMPLETE`, or `RELATION_VALUE_REQUIRED` when a
  primary component is `null`).
- **Dangling reference** — when a shadow FK points to a missing row, the relation
  property stays unset (`undefined`, absent from `Object.keys()`) so a later
  `save()` cannot clear the stored FK. An explicit `null` assigned on an attached
  instance clears every component; an all-NULL stored tuple loads as `null`. A
  projection without FK columns leaves the relation unset: an ordinary `save()`
  writes no FK columns, while an explicit `null` on an attached instance clears
  them with a typed `NULL` even without a selected tuple.
- **Reloads and equality** — a successful `loadRelations()`/eager reload
  refreshes the property; a miss leaves the current value (a pending `null` or
  object survives), and an own `null` skips the query. Only on an attached
  instance is an object with the same canonical tuple as the stored FK treated
  as unchanged (omitted from SET); `insert`/`insertMany` always write the
  supplied tuple. After `save()`/`update()` the input instance refreshes its
  stored tuple from `RETURNING`, so a later assignment of the old object
  conflicts with the new scalar. The stored tuple is immutable: `WHERE`,
  encryption/AAD, eviction and `delete()` use one normalized tuple, and mutable
  components (`Bytes`, arrays) are captured as copies. Mutating a PK component
  (declared or primary relation) of a loaded instance is a rekey: `save()`
  rejects it and `delete()` uses the stored tuple. For a fresh/detached instance
  with a complete key,
  `save()` still addresses that row (the legacy "update when the key is
  complete" semantics). Bulk `updateBy` may change a plain declared PK component
  (legacy), but not a primary-relation component (shadow or adopted) — such a
  patch is rejected before SQL. When the entity has `@YdbEncrypted` fields, a
  PK-changing `updateBy` is rejected: ciphertext and AAD are bound to the old
  key, and rekeying an existing row is not performed — delete and re-insert it.
  An allowed rekey evicts the cache for both
  identities — the old one prepared from `where` and the new one from the
  prepared patch; when the identity cannot be proven, the table tag is evicted.
- **Explicit relations** — `@ManyToOne`/`@OneToOne` with a declared join column
  remain scalar-driven: a navigation object never writes, clears or conflicts
  with the declared scalar FK.
- **Conflicts** — a declared scalar and a navigation object disagreeing on the
  identity fail with `RELATION_VALUE_CONFLICT` before any SQL.
- **Hidden values** — shadow values never become enumerable properties: they are
  absent from `Object.keys()`/`toJSON()` but drive `loadRelations()`/eager loading.
- **PK ownership** — `@ManyToOne(() => Target, { primary: true })` includes every
  generated component in the owning PK. Declared PK columns come first, shadow
  components follow relation declaration order and target PK order. Changing PK
  participation of an existing table requires a manual migration.
- **Adoption** — a declared column with the generated name and the exact referenced
  PK type is reused (and stays visible); no duplicate shadow column is created.
  A type mismatch fails with `RELATION_SHADOW_COLUMN_TYPE_MISMATCH`.
  `{ primary: true }` applies only to generated shadow components: for an adopted
  declared column its own `@YdbPrimaryColumn` decides PK membership, and the
  option is ignored.
- **Inverse side** — `@OneToMany(() => Order, { inverse: (order) => order.organization })`.
  `{ inverse }` is mandatory for a composite parent; columns come from the child
  `@ManyToOne`, no second FK list exists.
- **Errors** — `RELATION_JOIN_OPTIONS_CONFLICT`, `RELATION_INVERSE_MISMATCH`,
  `RELATION_SHADOW_COLUMN_COLLISION`, `RELATION_VALUE_INCOMPLETE`,
  `RELATION_VALUE_REQUIRED`, `RELATION_STORED_VALUE_INCOMPLETE`,
  `RELATION_COMPOSITE_UNSUPPORTED` (`YdbRelationError`, `code`).
- **Schema and dump** — shadow columns are part of schema sync,
  `migration:generate`, `metadata:dump` (current format is **version 3**,
  declarative data only; v2 was the historical format that added shadow columns)
  and ER diagrams. Indexes over physical shadow names are allowed.

The explicit form (`@YdbColumn('Uuid') organizationId` +
`@ManyToOne(() => Organization, 'organizationId')`) is unchanged: SQL shapes,
schemas and error messages stay as before.

#### Upgrading

- The 2.0.0 `metadata:dump` format is **version 3** (v2 was the historical
  shadow-column format; v3 added tenant descriptors and the `encryption` block).
  Committed v1/v2 dumps and consumers of the old shape must be regenerated with
  `ydb-orm metadata:dump`; versions are not interchangeable. The new optional
  keys for shadow columns appeared in v2; v3 adds the encryption fields.
- Rename-hint behavior for metadata-built tables without shadow columns is
  unchanged (hints are still reported). Ambiguity is possible only for a removed
  shadow source whose previous shadow columns are not supplied.
- `RELATION_COMPOSITE_UNSUPPORTED` is raised for one-to-one and many-to-many
  composite targets that were previously modelled incorrectly.
- Adding/removing `{ primary: true }` on an existing table is reported as a PK
  divergence and requires a manual migration.
- Explicit FK declarations, single-PK SQL shapes and related-filter query counts
  are unchanged.

- `@YdbEntity('table')` — the table name; the class goes into the global entity registry (used by schema sync).
- `@YdbColumn('Uuid' | 'Utf8' | 'Bytes' | 'Int32' | 'Int64' | 'Bool' | 'Double' | 'Float' | 'Date' | 'Datetime' | 'Timestamp' | 'Json' | 'JsonDocument')` — a column. Date types accept `Date`, a number (ms since the epoch), or an ISO string; **`Timestamp` precision is limited to milliseconds**: a JS `Date` stores only ms, so sub-millisecond values (micro-/nanoseconds) are not persisted — on read, the low-order YDB microseconds are lost.
- `@YdbPrimaryColumn(type)` — a primary key column (composite PK is supported: several such columns). **A PK is required**: an entity without `@YdbPrimaryColumn` cannot be initialized — `validateEntityMetadata` (at module startup), schema sync, and runtime operations throw the error `must declare at least one primary key via @YdbPrimaryColumn or a primary relation ({ primary: true })`. There is no «default `uuid` PK». If a column named `uuid` of type `Uuid` is declared among the PK columns, its value is generated automatically on insert (UUID v7 by default, configurable via the `uuidVersion` option).
- `@YdbEntity('table', { primaryKeyOrder?: readonly string[], ignoreGlobalPrefix?: boolean })` — explicit physical PK column order and optional exclusion from a configured table prefix (#315). YDB stores rows sorted by PK, and the leading column determines data locality and sharding, so `[tenant_id, id]` and `[id, tenant_id]` are physically different tables. `primaryKeyOrder` lists **physical (database) column names**, not property names: when a column's database name differs from its property name, the order must use the database name. When set, the order MUST list **every** physical PK column exactly once: declared `@YdbPrimaryColumn` properties and relation-owned shadow components (`@ManyToOne(..., { primary: true })`, `@YdbTenant(..., { primary: true })`). A missing, extra or unknown name raises `PRIMARY_KEY_ORDER_MISMATCH` while metadata is resolved (`forFeature`/`configureEntities`, before the first DB query); a duplicate or an invalid shape raises `PRIMARY_KEY_ORDER_INVALID` at decoration time. Without the option the order is unchanged: declared PKs, then shadow components in relation declaration order. `primaryKeyOrder` is not inherited by a subclass (like `tableName`); a subclass with its own `@YdbEntity` may reorder inherited PKs by listing all columns, including added ones. The order is fixed before the first write: YDB cannot alter a primary key in place — an existing table needs a rebuild, and per-tenant encrypted data also needs re-encryption (`pk:v1`/AAD are bound to the order).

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

- `@YdbEncrypted({ blindIndex, lazy })` — the field is encrypted before write and decrypted after read; `blindIndex: true` (by default) adds a synthetic `{field}_bi` column for hash-based lookup. The ciphertext is stored in a `Bytes` column (raw bytes); for such fields, the type from `@YdbColumn` is ignored. With `lazy: true` decryption is deferred: the field is not decrypted on SELECT (CPU savings), the plaintext is returned by `await entity.decryptField('field')` / `await entity.decryptLazyFields()` (the result is cached on the instance); `toJSON()`/`JSON.stringify()` throw an error while lazy fields are not decrypted.
- `@YdbSecurityAAD()` — an unencrypted field participates in AAD (can only be applied to PK columns).
- `@YdbJson()` — the field is stored as a JSON string in `Utf8`; the ORM serializes/parses values automatically. Native `Json`/`JsonDocument` are available via `@YdbColumn('Json')` / `@YdbColumn('JsonDocument')`.
- `@OneToMany` / `@ManyToOne` / `@OneToOne` / `@ManyToMany` — relations; `@EagerLoad([...])` — batch loading with a single `IN (...)` query (without N+1). `@ManyToMany` requires `@JoinTable('join_table_name')` on the owning side; the join table gets into schema sync and migrations automatically.
- `@YdbIndex({ columns, name?, unique?, cover? })` — a secondary index (GLOBAL SYNC); a class decorator, can be used multiple times. The default name is `{table}__{col1}_{col2}`; `unique: true` produces `GLOBAL UNIQUE SYNC`, `cover` adds COVER columns. It gets into CREATE TABLE during schema sync and into `migration:generate` for new tables.
- `@YdbEnum({ values, storage? })` — an enum column. `storage: 'Utf8'` (by default) stores the string value of the enum; `storage: 'Int32'` stores the ordinal number of the value in `values`. Attached to a property together with `@YdbColumn` of the corresponding type (`Utf8` or `Int32`).
- `@YdbCreateDateColumn()` / `@YdbUpdateDateColumn()` — a column automatically filled with `new Date()`: `@YdbCreateDateColumn` — on insert (when the value is `undefined` → if set explicitly, it is not overwritten); `@YdbUpdateDateColumn` — on insert and on update: `save()` of an existing record always overwrites the field, `updateBy` and `insertMany` fill it only if the value is not set. Declared on a property together with `@YdbColumn('Timestamp')`.
- `@YdbTtl({ interval, column, unit? })` — declarative table TTL (a class decorator, once per class). `interval` — an ISO 8601 duration (`"PT2H"`, `"P30D"`); `column` — a required column declared via `@YdbColumn` (types `Date`/`Datetime`/`Timestamp` without `unit`, or numeric `Uint32`/`Uint64`/`DyNumber` — then `unit` is required); `unit` — a unit for a numeric column (`seconds` | `milliseconds` | `microseconds` | `nanoseconds`). Generates the clause `WITH (TTL = Interval(...) ON column)` in CREATE TABLE. Format errors are thrown right at decoration time; incompatibility with the entity schema — at module initialization.
- `@BeforeInsert` / `@AfterInsert` / `@BeforeUpdate` / `@AfterFind` / `@BeforeRemove` — lifecycle hooks (method decorators without parentheses). Details and call guarantees are in the [Lifecycle hooks](#lifecycle-hooks) section.

### Metadata inheritance

Decorator inheritance rules between a parent and a child class (#92):

- **`@YdbEntity` is not inherited.** Only the class directly decorated with `@YdbEntity` is an entity. A subclass without its own `@YdbEntity` is not an entity: it does not inherit the parent's tableName, does not get into the registry or into the expected schemas of schema sync/migrations, and Active Record calls on it fail with a clear error «is not decorated with @YdbEntity». Such a class must not be passed to `forFeature`/`configureEntities`/entity lists. `@YdbEntity` options, including `primaryKeyOrder`, are own metadata too: a subclass with its own `@YdbEntity` does not inherit the order and must set it explicitly.
- **Columns are inherited** (`@YdbColumn`, `@YdbPrimaryColumn`, `@YdbEncrypted`, `@YdbSecurityAAD`, `@YdbJson`, `@YdbEnum`, timestamp decorators, lifecycle hooks): a child class gets the union of the ancestors' metadata; overriding on the child does not change the parent (copy-on-write). Duplicates and overrides: `@YdbEnum` — last-write-wins, AAD/PK — deduplicated by field name.
- **`@YdbIndex` and `@YdbTtl` are not inherited** — they are bound to the physical table of the class. A class with its own `@YdbEntity` starts without indexes and TTL and declares its own explicitly; this guarantees that the parent's indexes/TTL (possibly over foreign or overridden columns) never get into the child table's DDL.
- **`@EagerLoad` is inherited by union**: the parent's relations are preserved, the child's list extends them without duplicates (the first declaration wins).
- **A duplicate tableName across two different entities** (for example, a parent and a child decorated with the same name) — the error `Duplicate table name "..."` when building the schema (`buildExpectedSchemas`): sync/verify/`migration:generate` always work with exactly one expected schema per table.

```ts
@YdbEntity('events')
@YdbTtl({ interval: 'P30D', column: 'created_at' })
class EventEntity extends YdbBaseEntity {
  /* ... */
}

// Its own table: the parent's columns are inherited, TTL/indexes — not
@YdbEntity('audit_events')
class AuditEventEntity extends EventEntity {
  /* ... */
}

// Error: Duplicate table name "events"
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

The decorators `@BeforeInsert`, `@AfterInsert`, `@BeforeUpdate`, `@AfterFind`, `@BeforeRemove` attach hooks to entity methods. The call semantics are uniform across all read and write paths:

| Hook            | When it is called                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@BeforeInsert` | `save()` of a new entity; each element of `insertMany()` — before validation, encryption, and parameter building; field mutations get into the DB                                                                                            |
| `@AfterInsert`  | after a successful write (`insert()`, each element of `insertMany()`)                                                                                                                                                                        |
| `@BeforeUpdate` | `save()` of an existing entity (by PK)                                                                                                                                                                                                       |
| `@AfterFind`    | all read paths: `find()`/`findOneBy()`, `findAll()`/`findBy()`, `query().getMany()`/`getOne()`, as well as internal fetches — eager-loading of relations and `loadRelations()` (batch `IN (...)`) and the instance loading inside `delete()` |
| `@BeforeRemove` | only `delete()`; the entity is first loaded via `find()`                                                                                                                                                                                     |

Guarantees:

- `@AfterFind` is called **exactly once** for each instance within a read operation and **is not called on an empty result**.
- Order: hooks of related entities fire before the hooks of root ones; `@AfterFind` of the root entity sees already-attached relations.
- Eager depth does not change: relations are loaded only for the entities of the query (one level). Related entities get their own `@AfterFind`, but their own eager relations are loaded only by an explicit `loadRelations()`/a separate query — this rules out infinite recursion on cyclic/self-referencing relations.
- `updateBy()` and `deleteBy()` are bulk operations: per-entity hooks for the affected rows are not called. If you need per-row business logic, use `save()`/`delete()` or run it explicitly before the bulk call.
- `count()`, `updateBy()`, `deleteBy()` do not load entities, so they have no read/delete hooks.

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
    // called for both root entities and eager/lazy relations
  }
}
```

## Encryption

Providers are passed in the module options / standalone config:

```ts
{
  encryptionProvider: myEncryptionProvider,   // { encrypt(value, aad, ctx) → Uint8Array, decrypt(ciphertext, aad, ctx) → string }
  blindIndexProvider: myBlindIndexProvider,   // { hash(value, ctx) → string }
}
```

`encrypt` returns the raw ciphertext (`Uint8Array`), which the ORM writes into the `Bytes` column (without base64 encoding — ~33% savings compared to `Utf8`). `decrypt` accepts a `Uint8Array` from the `Bytes` column. The blind index (`{field}_bi`) is an ordinary `Utf8` column.

The test stub `TestOnlyEncryptionProvider` (no real cryptography, with a loud WARNING when used) is extracted into a separate dev package [`@ycforge/js-dev-tools`](https://github.com/ycforge/js-dev-tools) — connect it only in tests via `devDependencies`. Ready production providers (AES-256-GCM, HMAC-SHA256, KMS) are in the `@ycforge/orm-security-providers` package.

For `updateBy()` on an encrypted field, the ORM assembles AAD from the values of the AAD fields fixed in `where` (for example, by PK). If the AAD cannot be unambiguously determined from the predicate, the ORM throws an error — for an explicit override, `aadOverride` can be used in `@YdbEncrypted({ aadOverride: '...' })`.

This mode (called **Legacy** below) stays unchanged for the whole `2.x`
line. Three-level envelope encryption (`MEK → TEK → EEK`) is described in the
next section; it is enabled only by the explicit `encryption` option and does
not change existing applications.

## Envelope encryption (MEK → TEK → EEK)

Since 2.0.0 the core supports algorithm-agnostic envelope encryption with three
key levels:

```text
MEK (master) → TEK (tenant) → EEK (entity) → data
```

The `@ycforge/ydb-orm` core owns metadata, key storage, provider routing,
caching, CRUD integration, the job engine and recovery. It contains no
cryptographic algorithms: production and local implementations live in the
separate [`@ycforge/orm-security-providers`](../orm-security-providers/README_EN.md)
package.

| Level | Key                   | Stored at                                                       |
| ----- | --------------------- | --------------------------------------------------------------- |
| MEK   | Master Encryption Key | External KMS/HSM or a local secret; key material is never written to YDB |
| TEK   | Tenant Encryption Key | Wrapped TEK in the key table of its keyspace                    |
| EEK   | Entity Encryption Key | Wrapped EEK in the row envelope (`_ydb_envelope`)               |

Modes (global or per entity):

| Mode         | Key path                 | Tenant binding       | EEK                     |
| ------------ | ------------------------ | -------------------- | ----------------------- |
| `legacy`     | provider → data          | not required         | no                      |
| `full`       | MEK → TEK → EEK → data   | exactly one          | yes, wrapped by TEK     |
| `per-tenant` | MEK → TEK → data         | exactly one          | no                      |
| `per-entity` | MEK → EEK → data         | not required         | yes, wrapped directly by MEK |

An absent `encryption` object means `mode: 'legacy'`. A new mode is never
enabled silently: when `encryption` is present, `mode` is required.

### Connection configuration

```ts
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';
import type { YdbEncryptionOptions } from '@ycforge/ydb-orm';

// 32 bytes each; in a real application load them from a secret store.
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

Defaults:

| Option                    | Default                       |
| ------------------------- | ----------------------------- |
| `eekLifetime`             | `persistent`                  |
| `keyCache.enabled`        | `true`                        |
| `keyCache.ttlMs`          | `300_000` (five minutes)      |
| `keyCache.maxEntries`     | `1000` per ORM scope          |
| `jobs.batchSize`          | `100` (valid 1..10000)        |
| `jobs.leaseMs`            | `120_000`                     |
| `jobs.heartbeatMs`        | `30_000` (must be < leaseMs)  |
| `jobs.tableName`          | `ydb_encryption_jobs`         |
| `audit.tableName`         | `ydb_encryption_audit`        |
| `legacy.readFallback`     | `false` for a new mode        |

`writeProvider` is automatically added to its read set even when it is not
listed in `readProviders`. Providers are **instances**; per-entity decorators
reference only their stable **IDs**.

#### Coexistence with Legacy

The old options (`encryptionProvider`, `blindIndexProvider`, `aadFormat`,
`aadReadFallback`) keep working.

- Old options only ⇒ `mode: 'legacy'` and byte-identical legacy behavior.
- `encryption.legacy.encryptionProvider` and the top-level
  `encryptionProvider` may both be set only as the same object; otherwise
  bootstrap fails with `ENCRYPTION_MODE_INVALID`.
- `legacy.readFallback: true` without a resolvable legacy provider ⇒
  `ENCRYPTION_LEGACY_PROVIDER_MISSING` at bootstrap.
- `aadReadFallback` (AAD serialization) and `legacy.readFallback` (row scheme)
  are independent settings.

#### Per-entity override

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

Precedence: entity decorator → connection `encryption` → documented defaults.
Read sets may only narrow the connection registry: an unknown ID fails with
`ENCRYPTION_PROVIDER_NOT_REGISTERED`, and the effective write provider must be
part of the read set (`ENCRYPTION_MODE_INVALID`). Field-level mode or provider
overrides are not allowed — `@YdbEncrypted` remains the only field decorator.

### Mode validation matrix

| Mode                     | Tenant binding | master | data | Legacy providers | Verdict                       |
| ------------------------ | -------------- | ------ | ---- | ---------------- | ----------------------------- |
| `legacy`                 | optional       | unused | unused | required for fields | valid                      |
| `full`                   | exactly 1      | required | required | optional     | valid                         |
| `per-tenant`             | exactly 1      | required | required | optional     | valid                         |
| `per-entity`             | ≤ 1 (not for keys) | required | required | optional | valid                      |
| `full` / `per-tenant` without a binding | 0 | — | — | —      | `ENCRYPTION_TENANT_REQUIRED`  |
| any mode with ≥ 2 bindings | ≥ 2        | —      | —    | —                | `ENCRYPTION_TENANT_AMBIGUOUS` |
| new mode without master/data | —        | missing | missing | —            | `ENCRYPTION_MODE_INVALID`     |

All these checks run at bootstrap — before driver creation in NestJS and before
entity binding in `configureEntities`. `eekLifetime` is ignored for
`per-tenant`.

### Tenant metadata

A tenant is a keyspace to which rows are cryptographically bound. An entity has
at most one binding.

#### Local tenant entity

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

`@YdbTenantEntity()` without arguments takes `name` from the `@YdbEntity` table
name and defaults `keysTable` to `${name}_tenant_keys`. The class must extend
`YdbBaseEntity` and carry `@YdbEntity`; its own encrypted fields use its own
keyspace (self-binding).

#### External (extended) tenant

When the tenant's business entity does not exist in this database:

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

The descriptor does not extend `YdbBaseEntity`; no repository or data table is
created for it. PK order is declaration order. The descriptor enters the schema
only when a configured entity references it.

#### Navigation binding

```ts
@YdbEntity('orders')
export class Order extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbTenant(() => Organization)
  declare organization: Organization;
}
```

`@YdbTenant` registers `ManyToOne` semantics and creates shadow FK columns per
target PK component: `organizationId`, and `organizationRegionId` for a
composite PK (target PK order is preserved). Values are read from a complete or
partial object: `order.organization = { id } as Organization` is enough. A
second `@ManyToOne` on the same property is forbidden.
`@YdbTenant(() => Org, { primary: true })` adds every generated FK to the
entity's own primary key.

#### Scalar binding

```ts
@YdbColumn('Uuid')
@YdbTenantKey(() => OrganizationTenant, (tenant) => tenant.id)
declare organizationId: string;

@YdbColumn('Utf8')
@YdbTenantKey(() => OrganizationTenant, (tenant) => tenant.regionId)
declare organizationRegionId: string;
```

Several `@YdbTenantKey` decorators for one descriptor form one composite
binding in descriptor PK order. The column type must exactly match the
referenced PK type. The column may be part of the entity's own PK.

Invariants: `full`/`per-tenant` rows require a complete non-null tenant tuple
(otherwise `ENCRYPTION_TENANT_REQUIRED` before encryption); a raw FK tuple that
differs from the envelope tenant fails with
`ENCRYPTION_TENANT_BINDING_MISMATCH`. Tenant binding is cryptographic
separation, **not** authorization: the application still enforces access.

### Providers: contracts, stable IDs, registry

Three roles:

| Role        | Interface                       | Responsibility                                        |
| ----------- | ------------------------------- | ----------------------------------------------------- |
| master (MEK) | `YdbMasterKeyProvider`         | wrap/unwrap TEK and per-entity EEK                    |
| data        | `YdbDataCryptoProvider`         | generate TEK/EEK, wrap EEK under TEK, encrypt/decrypt |
| blind index | `YdbEnvelopeBlindIndexProvider` | deterministic hash over the ORM-provided preimage     |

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

Rules:

- `providerId` is a stable non-empty string
  (`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`) persisted in envelopes and key
  rows. Random or symbol-based IDs are forbidden.
- Two different instances with one ID in a registry ⇒
  `ENCRYPTION_PROVIDER_ID_DUPLICATE` at bootstrap.
- `keyFormatId` describes the interpretation of key material. Writing under an
  existing TEK/EEK family requires a matching format, otherwise
  `ENCRYPTION_PROVIDER_INCOMPATIBLE` before any data access. Changing the
  format requires a new key generation (rotation), never reinterpretation of
  old bytes.
- The registry is built from options: the write provider is added to the read
  map, IDs are frozen, and per-entity read sets are narrowing only.
- Provider migration is supported by stable IDs: old and new providers are
  registered together; writes use the write provider, reads select the provider
  from the envelope by ID (never trial decryption across providers).

Provider errors (`YdbEncryptionProviderError`):

| Code                          | ORM behavior                                                       |
| ----------------------------- | ------------------------------------------------------------------ |
| `CRYPTO_AUTHENTICATION_FAILED` | the only code that may trigger the configured supplementary-AAD fallback |
| `CRYPTO_KEY_NOT_FOUND`         | ORM-managed key → `ENCRYPTION_KEY_NOT_FOUND`, no key bytes        |
| `CRYPTO_KEY_DISABLED`          | fail closed; ORM-managed key → `ENCRYPTION_KEY_DISABLED`          |
| `CRYPTO_INVALID_KEY_REFERENCE` | fail before retrying data access                                   |
| `CRYPTO_PROVIDER_UNAVAILABLE`  | no automatic AAD/provider switch and no Legacy downgrade           |
| `CRYPTO_UNSUPPORTED_OPERATION` | operation error or bootstrap failure for static paths              |

`YdbEncryptionError` codes (`code` is the stable machine channel; the message
starts with the code and never contains key bytes or plaintext):

| Code                                       | Raised when                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| `ENCRYPTION_MODE_INVALID`                  | incompatible mode/provider/key combination or invalid configuration    |
| `ENCRYPTION_PROVIDER_ID_DUPLICATE`         | two different providers share one ID in a registry                     |
| `ENCRYPTION_PROVIDER_NOT_REGISTERED`       | an envelope references an unavailable provider ID                      |
| `ENCRYPTION_PROVIDER_INCOMPATIBLE`         | incompatible `keyFormatId`/capability or provider response             |
| `ENCRYPTION_TENANT_REQUIRED`               | the required tenant binding is missing/incomplete                      |
| `ENCRYPTION_TENANT_AMBIGUOUS`              | more than one binding/keyspace is declared                             |
| `ENCRYPTION_TENANT_UNRESOLVED`             | search/update cannot determine one tenant without extra data           |
| `ENCRYPTION_TENANT_BINDING_MISMATCH`       | raw tenant FKs differ from the envelope tenant                         |
| `ENCRYPTION_ENVELOPE_INVALID`              | envelope parse/version/schema/consistency failure                      |
| `ENCRYPTION_KEY_NOT_FOUND`                 | the exact TEK/EEK/MEK generation is unavailable                        |
| `ENCRYPTION_KEY_DISABLED`                  | the key is disabled                                                    |
| `ENCRYPTION_CURRENT_KEY_DISABLED`          | a write needs the current TEK, but it is disabled                      |
| `ENCRYPTION_LEGACY_DISABLED`               | a Legacy row while `legacy.readFallback` is off                        |
| `ENCRYPTION_LEGACY_PROVIDER_MISSING`       | `readFallback` is on without a legacy provider                         |
| `ENCRYPTION_PROVIDER_MIGRATION_INCOMPLETE` | an operator removes a provider still referenced by live data           |
| `ENCRYPTION_ROTATION_CONFLICT`             | concurrent current-version change                                      |
| `ENCRYPTION_JOB_LEASE_LOST`                | lease/fencing token is no longer valid                                 |
| `ENCRYPTION_JOB_STATE_INVALID`             | invalid job transition/strategy (including `backfillLegacy`)           |
| `ENCRYPTION_KEY_REFERENCED`                | destroy blocked by live references/unfinished jobs                     |
| `ENCRYPTION_ESCROW_WRITE_FAILED`           | escrow sink failed before the batch commit                             |
| `ENCRYPTION_RECOVERY_INCOMPATIBLE`         | export/row/provider/binding cannot be used together                    |
| `ENCRYPTION_CACHE_INVALID`                 | cached ciphertext has an invalid type or misses a binding column       |
| `ENCRYPTION_TENANT_MOVE_REQUIRED`          | bulk tenant change through a general `where` instead of the explicit job |

#### Key cache

- In-process, per ORM scope; bounded LRU with TTL (default five minutes, 1000
  entries).
- Cache key: scope, tenant, canonical tenant PK, `tekId`, `tekVersion`, data
  provider and `keyFormatId`.
- Concurrent misses are coalesced (singleflight) — one unwrap per key.
- Only plaintext TEK is cached. MEK and EEK are never cached.
- `enabled: false` disables storage entirely.
- Eviction/expiry/`dispose()` overwrite buffers best-effort; a managed runtime
  may keep a copy.
- Disabling a TEK purges the local cache of that process. Other processes may
  use an already cached key until TTL expiry — this is the documented
  revocation bound.

### Storage

#### Keyspace key table

Name: the descriptor's `keysTable` (default `${tenantName}_tenant_keys`).
PK: `(tenant PK columns…, key_version Int64)`.

State row `key_version = 0` (no key material):

| Column            | Meaning                                       |
| ----------------- | --------------------------------------------- |
| `tek_id`          | current TEK family                            |
| `current_version` | version selected for new writes               |
| `latest_version`  | high-water mark preventing version reuse      |
| `created_at`, `updated_at` | operational timestamps               |

Version rows `key_version > 0`: `tek_id`, `status` (`enabled`/`disabled`),
`wrapped_key`, `mek_provider_id`, `mek_id`, `mek_version`, `data_provider_id`,
`key_format_id`, `wrap_algorithm_id`, `created_at`, `disabled_at`.

Invariants: version 0 never contains `wrapped_key`; state and the first version
are created in one `serializableReadWrite` transaction; rotation switches
`current_version` with optimistic CAS; destroying a version never resets
`latest_version`.

#### Row columns

Every enrolled entity gets two synthetic columns:

| Column            | Type            | Meaning                                                |
| ----------------- | --------------- | ------------------------------------------------------ |
| `_ydb_enc_scheme` | `Utf8`, nullable | `full` / `per-tenant` / `per-entity`; `NULL` means Legacy |
| `_ydb_envelope`   | `Bytes`, nullable | canonical UTF-8 JSON envelope                        |

They are part of schema sync, migrations and dumps, hidden from instances and
`toJSON()`, and masked in logs. User-declared columns with the `_ydb_` prefix
are rejected (`ENCRYPTION_MODE_INVALID`).

Enrollment: an entity is enrolled when it has `@YdbEncryption` **or** the
effective connection mode is not `legacy`. A legacy-only entity without the
decorator keeps its previous physical schema byte-for-byte.

#### Job and audit tables

`ydb_encryption_jobs` (configurable): `job_id` PK, `kind`, `state`
(`pending|running|completed|failed`), `entity_name`, `table_name`, `keyspace`,
`tenant_pk`, `strategy`, `target_ref`, `checkpoint`, `lease_owner`,
`lease_expires_at`, `fencing_token`, `dedupe_key`, `error_code`,
`error_message`, `created_at`, `updated_at`, `completed_at`, `manifest`,
`verification_state`, `rows_processed`, `batches_processed`.
`checkpoint` is the canonical `pk:v1` of the last processed row; `target_ref`
and `manifest` are canonical JSON without key material;
`verification_state` is the completion-verification checkpoint, and
`rows_processed`/`batches_processed` are job counters.

`ydb_encryption_audit`: `audit_id` PK, `operation`, `keyspace`, `tenant_pk`,
`tek_id`, `tek_version`, `actor`, `at`, `details` (sanitized JSON). The table is
append-only: the ORM never issues UPDATE/DELETE against it.

#### Envelope format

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

- `full`: `tenant` and `eek` (`wrapping.kind = 'tek'`); fields reference the EEK.
- `per-tenant`: `tenant` present, no `eek`; each field references an exact TEK
  version.
- `per-entity`: no `tenant`, `eek.wrapping.kind = 'mek'`; fields reference the
  EEK.

Canonical JSON: object keys are recursively sorted by code point with no
insignificant whitespace; binary values use standard padded base64; versions are
decimal strings. The parser rejects duplicate keys, unknown format/mode and extra fields, and
input over 1 MiB; the reader additionally compares `_ydb_enc_scheme` with
`envelope.mode` (all cases are `ENCRYPTION_ENVELOPE_INVALID`). Envelope metadata is treated as untrusted until
authenticated: it selects candidates but never authorizes plaintext.

#### AAD and binding

Each field is authenticated with the versioned length-prefixed
`ydb-orm:enc:v1` binding: envelope format, mode, entity name, table, complete
PK, field name, provider, exact key reference (TEK/EEK), tenant name/PK and the
supplementary user AAD.

`aadOverride` replaces **only** the supplementary component; the mandatory
PK/tenant/field binding cannot be removed. `aadReadFallback` applies only to the
supplementary component and only after `CRYPTO_AUTHENTICATION_FAILED`. Key
wraps are bound to keyspace/tenant plus `tekId`/`tekVersion` (TEK) and to
table/PK/`eekId`/`eekVersion`/parent (EEK). Mutable state (`enabled`, current
pointer, job state) is never part of AAD.

### CRUD

- **insert**: the complete PK and tenant tuple are validated; a TEK is created
  when needed; `full` creates an EEK wrapped under the current TEK,
  `per-entity` wraps the EEK directly under the MEK, `per-tenant` encrypts fields
  with the current TEK. TEK state, the first version and the data row commit in
  one transaction; concurrent creators collide on the PK and use the persisted
  winner.
- **save**: unchanged encrypted fields may keep their ciphertext while the
  binding is valid. A full reload of every encrypted field (including lazy and
  projection-omitted ones) is required on mode/tenant change, `per-write` EEK,
  explicit EEK rotation, Legacy conversion and any mandatory-binding change.
  `full` + `persistent` reuses the EEK on an ordinary save; when the current TEK
  changed, the EEK is rewrapped under the current TEK so the row never regresses.
  `per-tenant` writes patched fields with the current TEK while unpatched fields
  keep older versions/providers.
- **insertMany**: batches that create keys commit keys and rows in one
  transaction; TEK lookups are singleflight-deduplicated; the per-row encryption
  plan is immutable, so retries do not generate new IVs/keys.
- **updateBy**: an encrypted patch requires all PK components. The tenant is
  resolved from fixed FKs in `where`, otherwise by a projection SELECT on the
  complete PK, otherwise `ENCRYPTION_TENANT_UNRESOLVED`. A tenant change through
  a general `where` is rejected (`ENCRYPTION_TENANT_MOVE_REQUIRED`) — use the
  explicit job.
- **Read**: PK, tenant FKs, scheme/envelope and AAD columns are always selected.
  Order: scheme → Legacy dispatch (only when fallback is allowed) → envelope
  parse → tenant comparison → exact TEK/EEK generations (never "current by
  default") → provider by ID → authenticate and decrypt. A missing provider is
  `ENCRYPTION_PROVIDER_NOT_REGISTERED`, with no trial decryption.
- **lazy**: the existing `decryptField`/`decryptLazyFields`/`toJSON` contract;
  the fingerprint covers mode, format, PK, tenant, key reference and AAD.
- **relations**: eager/lazy child selects include scheme/envelope/tenant columns
  and go through the same decrypt pipeline.
- **query cache**: stores only ciphertext (`Uint8Array`) and raw
  scheme/envelope/tenant columns; plaintext never enters the cache. Miss→hit is
  covered for every mode, lazy and non-lazy.
- **delete/count**: deleting rows never deletes or disables keys; count never
  decrypts.

#### Tenant moves

A tenant change through `save()` or a full-PK `updateBy()` is transparent and
runs in one `serializableReadWrite` transaction: read the row, decrypt under the
old binding, resolve/create the new tenant's TEK, create a new EEK generation
for `full`, re-encrypt every field, recompute every tenant-domain blind index
(even when plaintext is unchanged), and atomically UPDATE with a CAS on the old
envelope.

A bulk move is only an explicit job (`moveTenant()` / `encryption:tenant:move`):
bounded keyset batches, checkpoints, conflict-safe retries and
`run({ signal })`. A general `updateBy` over `where` never performs it.

#### Blind indexes

For `full`/`per-tenant` the preimage is versioned and tenant-separated:
`bd1:<len>:<tenantName>:<len>:<tenantPk>:<len>:<plaintext>` (length prefixes
prevent delimiter ambiguity). For `per-entity` it is
`bd1e:<len>:<table>:<len>:<plaintext>`. Legacy keeps its historical preimage
without a tenant domain.

- TEK/EEK rotation never changes blind indexes; a tenant move recomputes all
  tenant-domain values.
- Search: fixed tenant FKs in `where` need no extra query; a fixed complete PK
  triggers a projection SELECT for the tenant; otherwise
  `ENCRYPTION_TENANT_UNRESOLVED`. Cross-tenant `$or`/`$in` is unsupported.
- With `legacy.readFallback: true`, equality search covers both candidates:
  `field_bi IN ($legacy_hash, $tenant_domain_hash)`.
- With `legacy.readFallback: false` the legacy candidate is **not** added to the
  search: a Legacy row simply does not match the blind index and may be absent
  from results without an error. This differs from reading a specific Legacy
  row by PK/full key in an enrolled entity with a new mode — that read fails
  with `ENCRYPTION_LEGACY_DISABLED`. Both behaviors are the deliberate cost of
  a disabled fallback; enable it during migration while Legacy rows are still
  needed.
- During blind-index provider migration, writes use only the write provider;
  searches build candidates from every read provider and enabled domain,
  deduplicate and use a parameterized `IN`. `null` clears `_bi`.

#### Legacy conversion

A Legacy row in an enrolled entity (`_ydb_enc_scheme IS NULL`) is converted to
the current mode by an ordinary full `save()`: the row is re-read in full
(including lazy/projection-omitted fields) inside a `serializableReadWrite`
transaction and rewritten with a CAS on the old envelope/`NULL`. With
`legacy.readFallback: false`, reading such a row fails with
`ENCRYPTION_LEGACY_DISABLED`.

### Rotation, escrow and recovery

Programmatic API — `YdbEncryptionManager`:

```ts
const manager = getEncryptionManager(); // after configureEntities({ encryption })
// NestJS: @InjectEncryptionManager() manager: YdbEncryptionManager | undefined

await manager.init({ dryRun: true });          // idempotent; true = reads/plan only
// init() needs an authoritative schema inspector: in standalone pass
// configureEntities({ encryptionSchemaInspector: syncer });
// in NestJS the YdbSchemaSyncer is wired automatically.
await manager.status({ keyspace: 'org' });     // read-only
await manager.verify({ entity: 'Order' });     // read-only

const job = await manager.rotateTek({
  keyspace: 'org',
  tenant: { id: organizationId },
  strategy: 'rewrap-eek',
});
await job.run({ signal });
await job.status();

// Every call registers a job and returns a handle: nothing runs without run().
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

> **Rotation and strategies.** This section describes the 2.0.0 release
> contract. `rotateTek`, `rewrapMek`, `rotateEek` and `moveTenant` only register
> a job and return a `YdbEncryptionJobHandle`; execution starts with
> `handle.run()`. Row rewriting is performed by the stock
> `YdbEncryptionRotationStrategies` shipped with the release and used by the
> manager (and CLI) by default. A custom implementation can be supplied through
> `configureEntities({ encryptionStrategies })`,
> `createEncryptionManager({ strategies })` or the Nest token
> `YDB_ENCRYPTION_STRATEGIES` — for example a wrapper over a corporate job
> runner. A manager assembled manually without any strategies fails closed
> (`ENCRYPTION_MODE_INVALID`) instead of doing a partial rotation.

#### TEK lifecycle

| State                   | New writes                       | Decryption                          |
| ----------------------- | -------------------------------- | ----------------------------------- |
| current + enabled       | allowed                          | allowed                             |
| not current + enabled   | not selected                     | allowed                             |
| current + disabled      | forbidden until explicit rotation | fails after local/remote cache expiry |
| not current + disabled  | not selected                     | fails after cache expiry            |

New versions start `enabled`; rotation switches `current_version` and keeps old
versions `enabled`. Disabling the current version never promotes an older one;
enabling an old version never makes it current. `destroyTek` is allowed only for
a disabled, non-current version with no detected references and no unfinished
jobs; it preserves `latest_version` and writes an audit row. External MEK
versions are never disabled or destroyed by the ORM.

#### TEK rotation strategies

| Strategy         | TEK               | EEK                           | Field ciphertext |
| ---------------- | ----------------- | ----------------------------- | ---------------- |
| `rewrap-eek`     | new current       | same material, new wrap       | unchanged        |
| `reencrypt-data` | new current       | new generation                | re-encrypted     |

`rewrap-eek` is valid only for `full`; `per-tenant` requires
`reencrypt-data`, otherwise `ENCRYPTION_MODE_INVALID` before any job row or key
version is created. `rewrap-eek` does **not** replace exposed EEK material or
field ciphertext — it only reissues the wrap; the operator is warned. Rotation
is allowed when the current version is disabled (creating and switching to a new
version is the only write-path recovery), but batches that need the disabled old
TEK fail until it is explicitly re-enabled; rotation never enables it
implicitly.

#### Job engine

- The ORM starts no scheduler at bootstrap: a job runs only through an explicit
  `run()` in a CLI process, container or Kubernetes Job.
- Database-backed leases: claim/heartbeat/batch commit run in
  `serializableReadWrite`; each job has a monotonic `fencing_token` incremented
  only on claim and validated by CAS inside the batch transaction. A lost lease
  is `ENCRYPTION_JOB_LEASE_LOST`; a stale worker can never commit a batch.
- Batches are 100 rows by default with deterministic full-PK keyset pagination;
  the checkpoint is the `pk:v1` of the last processed row. Abort/SIGINT stops
  after a safe batch boundary; a rerun resumes from the checkpoint.
- `BATCH UPDATE` is never used for data-dependent re-encryption; DDL stays
  outside data transactions.
- `kind`: `createMissingTek`, `rotateTek`, `rewrapMek`, `rotateEek`,
  `moveTenant`; `backfillLegacy` is reserved and rejected in 2.0.0.
- Deduplication depends on kind and source:
  - `createMissingTek` reuses a pending/running job for the same keyspace and
    source: discovery, the exact explicit tenant set (order-independent) or a
    stable stream `sourceId`. A second streamed request with the same
    `sourceId` is **rejected** instead of wrapping a new iterable; resume with
    `reattach: { jobId, sourceId }` (CLI `encryption:job:run --job` plus the
    same `--tenants-file`/`--from-entity`) so the checkpoint is not lost.
  - `rotateTek` reuses a pending/running job for the same
    keyspace/tenant/strategy.
  - `rewrapMek`, `rotateEek` and `moveTenant` are not deduplicated: each call
    creates a new job (per-row/explicit filters are not part of the identity).
  - `completed`/`failed` jobs are never deduplicated.

#### MEK rewrap and EEK rotation

`rewrapMek` rewraps TEK rows and per-entity EEKs under a new MEK without
re-encrypting field ciphertext. Both the old and the new MEK provider must be
registered. Every wrap records the actual MEK version. A failed old-MEK unwrap
aborts the affected batch, keeps the old reference and leaves the job resumable;
the job is never marked completed.

`rotateEek` creates a new EEK generation for one row, re-encrypts every field
and atomically replaces the envelope; blind indexes change only per domain
rules (not when the tenant is unchanged). The retired EEK can be exported to
escrow before replacement.

#### Retired EEK escrow

The format is JSONL, one record per line, `format:
"ycforge.ydb-orm.retired-eek/v1"`. A record carries a deterministic `exportId`,
the tenant (when applicable), table and complete PK,
`eekId`/`eekVersion`/`keyFormatId`, the wrapped EEK (base64), the exact original
parent reference (TEK/MEK) or archival recipient, field metadata and the export
timestamp. Plaintext keys are never exported.

- Delivery is **at-least-once**: the sink is written and `flush()`ed before the
  corresponding batch commits; a sink failure aborts the batch
  (`ENCRYPTION_ESCROW_WRITE_FAILED`). A retry after an uncertain commit may
  duplicate records with the same `exportId`; consumers deduplicate by it.
- `YdbJsonlRetiredEekSink.open({ path })` creates the file exclusively with
  `0600` permissions and never overwrites an existing file.
- `--rewrap-provider`/`rewrapWith` enables archival rewrap: the EEK is unwrapped
  with its old parent and immediately wrapped with the archival provider; only
  the archival representation is written (`wrapping.kind = 'recipient'`).

#### Recovery

Recovery is a public free function, not a manager method:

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

`recoverWithExportedEek(input, deps)` accepts escrow records (objects or JSONL
lines) and a restored raw row with its ciphertext/envelope. `deps.registry` is
the provider registry built from the same `YdbEncryptionOptions`;
`deps.keyService` is read-only key-table access (structurally only `unwrapEek`
is required) and is needed only for records wrapped by an old TEK — for
archival-wrapped records (`wrapping.kind = 'recipient'`) it is not required.
The EEK is unwrapped with the exact parent or archival provider, and the
selected fields are decrypted with the historical provider/binding. It writes
nothing to live tables, never imports an EEK, never makes an old TEK current and
never bypasses a disabled key (`ENCRYPTION_RECOVERY_INCOMPATIBLE` /
`ENCRYPTION_KEY_DISABLED`).

### CLI

13 commands (the complete list and flags: `ydb-orm --help` /
`ydb-orm <command> --help`):

| Command                       | Required flags                                            | Writes       | Exit |
| ----------------------------- | --------------------------------------------------------- | ------------ | ---- |
| `encryption:init`             | — (`--dry-run` for a plan)                                | DDL          | 0/1  |
| `encryption:status`           | — (`--keyspace --entity --job --state --json`)            | none         | 0/1  |
| `encryption:verify`           | — (`--entity --keyspace --job --batch-size --json`)       | none         | 0/1/2/3 |
| `encryption:tek:create`       | `--keyspace` (+ `--tenant` / `--tenants-file` / `--from-entity`) | data | 0/1/3/4 |
| `encryption:tek:rotate`       | `--keyspace --tenant --strategy` (+ `--batch-size --output --rewrap-provider`) | data | 0/2/3/4 |
| `encryption:job:run`          | `--job`                                                   | data         | 0/2/3/4 |
| `encryption:mek:rewrap`       | — (`--keyspace --entity --batch-size`)                    | data         | 0/2/3/4 |
| `encryption:eek:rotate`       | `--entity --pk` (+ `--output --rewrap-provider`)           | data         | 0/2/3/4 |
| `encryption:tenant:move`      | `--entity` + (`--from-tenant --to-tenant` or `--tenants-file`) | data | 0/2/3/4 |
| `encryption:tek:disable`      | `--keyspace --tenant --tek-version` (+ `--tek-id`)        | data         | 0/1  |
| `encryption:tek:enable`       | `--keyspace --tenant --tek-version` (+ `--tek-id`)        | data         | 0/1  |
| `encryption:tek:destroy`      | `--keyspace --tenant --tek-version --force --confirm`     | irreversible | 0/1/5 |
| `encryption:job:reset-leases` | `--confirm`                                               | data         | 0/1/4 |

Common flags: `--config <path>`, `--json`, `--verbose`, `--help/-h`,
`--dry-run`, `--batch-size <1..10000>`, `--strategy
rewrap-eek|reencrypt-data`, `--output <path>`, `--rewrap-provider <id>`,
`--force`, `--confirm <token>`, `--keyspace`, `--tenant`, `--tenants-file`,
`--entity`, `--pk`, `--job`, `--state`, `--tek-version`, `--tek-id`,
`--from-entity`, `--from-tenant`, `--to-tenant`.

- `--tenant` is JSON `{"name":string,"primaryKeyValue":"pk:v1…"}`; `--pk` is a
  canonical `pk:v1` tuple. Malformed JSON is a usage error (exit 1).
- `--tenants-file` is UTF-8 JSON Lines, one identity per line (`tenant:move`
  uses `{"from":{…},"to":{…}}`), streamed with bounded memory: at most
  **64 KiB per line** and **100,000 records per stream**; exceeding either is a
  usage error. Tenant identifiers are never echoed into logs.
- `--from-entity` enumerates tenants best-effort from the FKs of one dependent
  table; the set is incomplete and never replaces a full external tenant
  registry.
- For a streamed `createMissingTek`, `encryption:job:run` requires the same
  `--tenants-file`/`--from-entity` as at creation: the command reattaches to the
  job through its stable `sourceId`. Other job kinds reject these flags.
- `--dry-run` performs only reads/validation and prints the plan without
  DML/DDL.
- `status`/`verify` issue no DML/DDL; `--json` writes the whole report to stdout
  and diagnostics to stderr; plaintext and key material are never printed.
- `encryption:verify` scans in pages within a per-run budget. If the budget
  ends with no issues, the report is marked `complete: false` (with a
  `checkpoint` and `unverifiedRows`), the command exits **3** and prints to
  stderr that the verification is incomplete. This is not "clean": a fresh
  invocation starts scanning **from the beginning** (the checkpoint is not
  persisted between runs), so use a larger `--batch-size` or a smaller scope.
- `encryption:tek:destroy` requires a disabled, non-current version, a clean
  bounded scan of registered tables, no unfinished jobs, `--force` and the exact
  `--confirm destroy:<keyspace>:<tekId>:<version>` token. A violation exits 5.
- `encryption:job:reset-leases` requires the stopped-worker precondition and
  `--confirm reset:<jobTableName>` (default `reset:ydb_encryption_jobs`); it
  clears `lease_owner`/`lease_expires_at` while preserving `fencing_token`.

Exit codes: `0` success/clean verification, `1` usage/config/provider/unexpected
failure, `2` verification/decryption failure or schema drift, `3`
pending/resumable/interrupted job **or an incomplete verification** (`verify`
whose scan budget ended without issues), `4` lease/fencing/concurrency/key-state
conflict, `5` unsafe destroy or live key references.

Examples:

```bash
ydb-orm encryption:init --dry-run
ydb-orm encryption:status --keyspace org --json
ydb-orm encryption:tek:create --keyspace org
ydb-orm encryption:tek:rotate --keyspace org \
  --tenant '{"name":"org","primaryKeyValue":"[\"pk:v1\",[[\"id\",\"Uuid\",\"550e8400-e29b-41d4-a716-446655440000\"]]]"}' \
  --strategy rewrap-eek
ydb-orm encryption:verify --entity Order --json
```

### Schema, migrations and upgrade

- `sync: true` creates key tables of discovered descriptors, the job/audit
  tables and synthetic columns of enrolled entities (idempotently, through
  describe/reconcile).
- `migration:generate` includes the same objects when the config has
  `encryption`; without `encryption` and `@YdbEncryption` the output is
  byte-identical to before.
- `encryption:init` is the explicit idempotent alternative for installations
  that manage internal tables separately; `--dry-run` prints the plan.
- CRUD and decryption never issue DDL; a missing schema fails with an actionable
  message naming `migration:generate` / `encryption:init`.
- `metadata:dump` is **version 3**: it adds `tenantDescriptors`, the entity
  `encryption` block (mode, lifetime, provider IDs, readFallback, binding,
  envelope columns), `synthetic`/`encryptionRole` on columns and `domain` on
  encrypted fields. The dump is deterministic and contains no instances,
  secrets or key material.
- Name collisions: `keysTable` cannot equal an entity table or another
  keyspace; job/audit tables cannot equal entity tables or each other
  (`ENCRYPTION_MODE_INVALID` at bootstrap).

#### Backup and restore

The consistent recovery set is: data tables + **every** key table + the job
table (keep the audit table as an operational journal). External MEK versions
and archival keys are retained independently for at least the longest required
recovery window.

- Restoring an older copy after rotations is valid: mixed key generations are a
  normal state.
- After a restore, stop old workers, then run `encryption:job:reset-leases` /
  `resetJobLeasesAfterRestore({ workersStopped: true })` (clears
  `lease_owner`/`lease_expires_at`, preserves fencing), check
  `status`/`verify`, and resume only jobs whose restored state matches their
  target. Lease reset **does not detect live workers** and does not fence them:
  stopping old processes is a mandatory operator precondition, otherwise a
  pre-restore worker may continue with its preserved fencing token.
- Restoring into another database with a different MEK requires the old MEK to
  remain available for unwrap until `rewrapMek` completes.
- Deleting live keys does not prove erasure from existing backups;
  backup-safe crypto-shredding is not claimed.

**Deployment-verified only (not provable in CI):** a complete S3 export/import of
the consistent recovery set; backup-collection restore at a saved restore point
(arbitrary PITR is not assumed); DDL races with multiple replicas. CI covers the
semantic table-level subset and the operator runbook.

#### Limitations and operations

- Rows written by raw SQL or stored in unregistered tables are outside
  rotation/verification control; `verify` explicitly reports this as a coverage
  limitation.
- Immediate cross-process cache revocation is not claimed: the window is the
  cache TTL (five minutes by default); incident response must account for
  running processes and external KMS caching.
- During a MEK-provider outage, reads may work from a cached TEK; operations
  that need a new unwrap/TEK/EEK fail. A provider failure never downgrades to
  Legacy or plaintext.
- `per-entity` and `eekLifetime: 'per-write'` may require one MEK call per EEK
  generation — a deliberate cost of the mode.
- `@ycforge/orm-security-providers` keeps raw keys in memory and prints a
  warning on construction: it is for local development/self-managed setups, not
  a KMS/HSM replacement.

#### Legacy removal plan for 3.0.0

Legacy mode, the Legacy read/write fallback and the old provider contracts will
be removed in `3.0.0`. Before upgrading: complete Legacy backfill (a `2.x` CLI
on the same job engine will be added), finish provider migrations, verify that
no required Legacy rows/references remain, and apply the backup-retention policy
explicitly. Legacy providers cannot be retired while required Legacy rows or
backups exist.

Runnable scenario: [`examples/15-envelope-encryption`](examples/15-envelope-encryption).

## JSON columns

Three variants are supported:

- `@YdbColumn('Json')` — native YDB `Json`.
- `@YdbColumn('JsonDocument')` — native YDB `JsonDocument`.
- `@YdbJson()` — a JSON object stored as a string in `Utf8` (the ORM itself does `JSON.stringify`/`JSON.parse`).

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

For JSON columns, operators are available in `query()`/QueryBuilder:

```ts
await EventEntity.query()
  .andWhereJsonExists('metadata', '$.settings.theme')
  .andWhereJsonValue('metadata', '$.role', 'admin')
  .getMany();
```

Multiple JSON predicates on one column do not overwrite each other, but are combined with `AND` (#201):

```ts
// metadata: $.settings.theme exists AND $.role = 'admin'
await EventEntity.query()
  .andWhereJsonExists('metadata', '$.settings.theme')
  .andWhereJsonValue('metadata', '$.role', 'admin')
  .getMany();
// WHERE (JSON_EXISTS(`metadata`, $metadata_0_jsonexists)
//    AND JSON_VALUE(`metadata`, $metadata_1_jsonvalue_path) = $metadata_1_jsonvalue_val)
```

## Schema sync

### Standalone

```ts
import { YdbSchemaSyncer } from '@ycforge/ydb-orm';

const syncer = new YdbSchemaSyncer(executor);

// verify — checks the schema, changes nothing
const issues = await syncer.verify([UserEntity, PostEntity]);

// sync — aligns the schema
await syncer.sync([UserEntity, PostEntity]);
```

- no table → `CREATE TABLE`;
- missing columns → `ALTER TABLE ADD COLUMN`;
- extra columns → only a warn in the log (data is not deleted);
- column type or PK mismatch → an error (not changed in YDB, a migration is needed).

### NestJS

In a NestJS application, schema sync runs automatically in `onApplicationBootstrap`:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: '...',
    auth: createAuth(authKeyFromFile('./authorized_key.json')),
    sync: true, // dev only! In production — migrations.
  }),
});
```

The `YDB_SCHEMA_SYNC` provider is exported from `YdbCoreModule` (`@ycforge/ydb-orm-nestjs`): `syncer.verify(entities)` checks the schema without changes. DDL generators (`generateCreateTableYql` etc.) are available in the core public API — they can be used for migrations.

#### Module lifecycle (#93)

- **Schema sync runs in `onApplicationBootstrap`**, not in a DI factory: by that time all entities of all modules are registered, the initialization order is deterministic, and a DDL error comes from `app.init()` as the original schema error. For tests this means: sync fires after `module.init()` / `app.init()`, not after `compile()`.
- **Protection against double `forRootAsync`**: re-initializing the core in one process while the previous application has not been closed (`app.close()`) fails with a clear error `Duplicate YDB module initialization`. Sequential bootstraps (tests, hot-restart) are allowed.
- **Entity registry isolation**: each `YdbCoreModule` instance (each Nest application) has its own entity scope — it is created on the static side of `forRootAsync` and is available to providers via the DI token `YDB_CORE_SCOPE`. When creating providers, `YdbOrmModule.forFeature([...])` binds the declared entities to the scope OF ITS OWN application: the `@YdbEntity` decorator runs once per process life (module cache), so forFeature itself restores visibility on a re-bootstrap. The provider resolution order does not matter — an application that failed with `Duplicate YDB module initialization` cannot pollute entities into a live one (#142). After `app.close()`, the application's set goes away with its state; the CLI/standalone sees the whole global registry.
- **Graceful shutdown**: the driver created by the module is closed in `onApplicationShutdown` (enable `app.enableShutdownHooks()`). Drivers passed in from outside via `overrideProvider` are not closed. The `driverFactory` option allows plugging in your own driver factory — such a driver is considered owned by the module and is also closed.

## Transactions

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

In NestJS, `YdbTransactionManager` is injected from DI (provided automatically by `YdbCoreModule`):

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

### Execution options (#98)

`runInTransaction(fn, options)` accepts options that are forwarded to the SDK transaction call (`client.transaction(options, ...)`):

```ts
await txManager.runInTransaction(
  async (trx, signal) => {
    await OrderEntity.save(order, { trx });
  },
  {
    isolation: 'snapshotReadWrite', // serializableReadWrite (by default) | snapshotReadOnly | snapshotReadWrite
    timeout: 5_000, // timeout PER ATTEMPT (see below)
    signal: controller.signal, // GLOBAL cancellation: the whole operation, all attempts
    idempotent: true, // see «Retry semantics» below
  },
);
```

**Cancellation semantics with `idempotent: true`** — `signal` and `timeout` have different scopes:

- `signal` — **global**: forwarded to the SDK as is and cancels the whole operation, including all retry attempts;
- `timeout` — **per attempt**: the SDK can re-run the callback (`idempotent: true`), and each attempt gets a fresh timeout window — a retry never starts with the already-expired deadline of the first attempt. The signal the callback receives (`fn(trx, signal)`) combines the attempt signal from the SDK and `AbortSignal.timeout(timeout)` of that attempt.

A full deadline for the whole operation is set explicitly via a user signal:

```ts
await txManager.runInTransaction(fn, {
  idempotent: true,
  signal: AbortSignal.timeout(30_000), // a common limit for all attempts
});
```

Options are validated fail-fast: an unknown key (a typo), an invalid isolation level, a non-positive `timeout`, a non-`AbortSignal` — an error immediately.

### Nested transactions

A nested `runInTransaction()` is **forbidden** by default: a second call will open an independent transaction on another session, which is almost always a mistake. To join the active transaction (commit/rollback stays with the outer call), pass `{ reuse: true }`:

```ts
await txManager.runInTransaction(async () => {
  await txManager.runInTransaction(async (trx2) => {
    // Error: Nested runInTransaction() detected ...
  });
});

await txManager.runInTransaction(async () => {
  await txManager.runInTransaction(
    async (sameTrx) => {
      // the same transaction as the outer one
    },
    { reuse: true },
  );
});
```

Nesting is detected via the AsyncLocalStorage chain and only for the same DB executor; nested transactions on another driver/database are considered independent.

### Ambient context (opt-in)

One missed `{ trx }` — and the query silently runs outside the transaction. Ambient mode solves this: repository operations without an explicit `{ trx }` automatically execute in the active transaction.

```ts
// NestJS: globally at module initialization
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    // ...
    transactions: { ambient: true },
  }),
});

// Standalone: via module options (YdbModuleOptions)
// or pointwise, for a single call:
await txManager.runInTransaction(
  async () => {
    await OrderEntity.save(order); // will join the transaction automatically
    await OrderEntity.save(other, { trx }); // an explicit trx also works
  },
  { ambient: true },
);
```

Safety rules:

- if a **different** `{ trx }` is explicitly passed while an ambient transaction is active — a mixing error, not a silent data inconsistency;
- the context is cleared after commit/rollback;
- parallel transactions do not leak into each other;
- ambient is off by default: an explicit `{ trx }` works as before.

### Queries outside a transaction

For debugging, you can enable a warning about every query that runs outside any transaction:

```ts
transactions: {
  warnOutsideTransaction: true;
} // a warning for every such query
```

Off by default — warnings do not add noise.

Warnings are routed through the same logger as queries (#206): they go to the logger configured via `logQueries`, through the optional hook `QueryLogger.warn(message)`. Without a custom logger, the established fallback `ConsoleQueryLogger` is used (output to `console.warn`) — the behavior does not change. If your own logger wants to see transaction warnings, add a `warn`:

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

The logger is scoped by configuration: each configuration (#199) passes its own logger to its executors, so a warning of one configuration does not get into the logger of another. The utilities `getExecutorLogger(executor)` / `resolveExecutorLogger(executor)` pull the logger out of a (wrapped) executor — the second one returns a console fallback if logging is not configured.

### Retry semantics (important!)

The SDK (`@ydbjs/query`) re-runs **the entire transaction callback** on retryable errors (network failure, session death) with `idempotent: true`. This means:

- the callback's side effects are executed again;
- lifecycle hooks (`@BeforeInsert`, `@AfterInsert`, ...) fire more than once;
- each attempt gets a new session/transaction (a new `trx`).

The callback must be resilient to a replay. Without `idempotent: true` there are no replays. A configurable ORM policy with an attempt limit — the `retry` option: see «Retry policy by error type (#27)» below.

### Retry policy by error type (#27)

The SDK (`@ydbjs/query`) retries single queries and the transaction body **inside itself** (unlimited budget by default, not configurable). The ORM plugs in its own policy with **wrappers** on the executor and transactions so that the retry layers do not multiply. The layer priority is deterministic:

| Configuration                            | Who retries                                                                                                             | Attempts                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Policy off (by default)                  | only the SDK (as in #98)                                                                                                | unchanged                                        |
| `retry` on executor / `YdbModuleOptions` | the ORM policy for EXPLICITLY marked idempotent queries; the SDK inner loop is suppressed via the query's `retry` event | exactly `maxAttempts` accesses to the DB         |
| `retry` in `runInTransaction()`          | the ORM policy: one attempt of the body per policy attempt (the SDK inner loop is suppressed with a protective limit)   | exactly `maxAttempts` executions of the callback |

#### Idempotency rule (#27, fail-safe)

The policy retries **only explicitly marked idempotent** queries:

```ts
// ❌ Not marked (INSERT/UPSERT/UPDATE/DELETE by default):
// will run EXACTLY ONCE even with retry: true.
await UserEntity.save(user);

// ❌ A transient error on an unfamiliar record → a retry is unsafe:
await OrderEntity.findBy({ status: 'new' }); // also once

// ✅ Marked idempotent: the policy may retry on
// ABORTED / UNAVAILABLE / OVERLOADED.
const users = await UserEntity.findAll({}, { idempotent: true });
await UserEntity.save(user, { idempotent: true }); // the operation is replay-safe
await executor`SELECT ...`.idempotent(true); // direct executor
```

Why: after an ambiguous transport failure (`UNAVAILABLE` etc.) it is impossible to know whether the record was applied on the server. Retrying an unfamiliar record can duplicate side effects, so by default any unmarked query runs exactly once (its SDK inner loop is also suppressed). Mark only operations that are replay-safe with `{ idempotent: true }`. The mark is forwarded to the SDK as `.idempotent(true)`.

Transactions are a separate contract: the `retry` option in `runInTransaction()` governs the body as a whole and requires CALLBACK idempotency (#98); marks of individual queries inside the body do not affect it (the SDK ignores them there).

#### Attaching to the executor

```ts
import { createAuth } from '@ycforge/auth';
import { createExecutor, createDriver } from '@ycforge/ydb-orm';

const driver = createDriver({
  endpoint: '...',
  auth: createAuth({ type: 'anonymous' }),
});

// standalone:
const executor = createExecutor(driver, { retry: { maxAttempts: 5 } });

// Manually on top of a ready executor (wrap ONCE):
import { withRetryPolicy } from '@ycforge/ydb-orm';
const resilient = withRetryPolicy(executor, { maxAttempts: 5 });
```

NestJS:

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: '...',
    auth: createAuth({ type: 'anonymous' }),
    retry: true, // or a YdbRetryPolicyOptions object; false/undefined — off
  }),
});
```

#### Attaching to transactions

```ts
await txManager.runInTransaction(
  async (trx) => {
    await OrderEntity.save(order, { trx });
  },
  {
    idempotent: true, // #98 semantics: the callback must be replay-safe
    retry: true, // or a policy object; cannot be combined with reuse
    maxAttempts: 5,
  },
);
```

With a policy set, the ORM owns the body retries: bounded backoff with jitter between attempts, only transient statuses are retried, `timeout` still applies per attempt (a fresh window), the global `signal` and `idempotent` are forwarded to the SDK as before. Without the `retry` option, the behavior is the previous one (#98): only the SDK retries the body.

#### Error classification

Structural — by YDB status codes (`@ydbjs/error`), the message text is not analyzed:

- **only** `ABORTED`, `UNAVAILABLE`, `OVERLOADED` are retried (and a `CommitError` whose cause carries such a status);
- everything else is thrown immediately: deterministic application/validation/schema errors, including the statuses the SDK retries itself (`BAD_SESSION`, `SESSION_BUSY`, `SESSION_EXPIRED`, `UNDETERMINED`, `TIMEOUT`);
- on attempt exhaustion, the **last original error** surfaces as is.

**Delay** before attempt N: `min(baseDelayMs * 2^(N-1), maxDelayMs)`, then jitter compresses it into the corridor `[(1 - jitterRatio) * raw, raw]`. Defaults: `maxAttempts: 3`, `baseDelayMs: 100`, `maxDelayMs: 5000`, `jitterRatio: 0.25`. For tests, `sleep(ms, signal)` and `rng()` are injected.

**Idempotency requirements** — the same as for `idempotent` transactions (#98): on a retry the whole operation (callback/query) re-executes, side effects and lifecycle hooks may fire more than once. Cancellation (`signal.reason`) is not turned into a retry — the operation finishes with the cancellation reason. For queries through the executor, the idempotency rule above applies: without an explicit mark, a query is not retried at all.

For composite flows outside a transaction, an explicit wrapper is also available:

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

Do not nest `runWithRetry()` inside an already policy-covered executor/`runInTransaction()` — this is exactly the layer multiplication that the built-in integrations rule out. The extension point for non-standard error wrappers is `shouldRetry(error)`; the utilities `classifyYdbError()` / `isTransientYdbError()` are available separately.

## YDB Topics

`YdbTopics` works with **existing** topics and consumers: creating, configuring
and dropping them is not part of the API. Provision them beforehand, for
example with the ydb CLI:

```bash
ydb -e grpc://localhost:2136/local topic create /local/news \
  --consumers name=search-indexer
```

The `@ydbjs/*` SDK versions are pinned in
[`packages/ydb-orm/package.json`](package.json); Node.js ≥ 22.18.
Transactional scenarios require a YDB server that supports topic transactions
through Query Service and `UpdateOffsetsInTransaction`. Without that support
the server error is propagated: the shared transaction is never silently
replaced with independent operations.

There are several API levels:

| Level | What it gives you | Transactions |
| --- | --- | --- |
| `defineTopic`, `publish`, `publishMany` | typed payloads (codec + schema), producer ownership; with `{ trx }` or in an ambient transaction — a **staged** publish: commit delivers the message, rollback discards it | **yes** — `{ trx }` or ambient |
| `writer`, `consume` | a long-lived writer with buffering/flush and a plain consumer: read loop, offset commits, graceful shutdown | **no** — the plain resource owns its lifecycle |
| `consumeTransactional` | transactional consumer: the batch is read by a transaction reader, the handler and the offset commit live in one transaction | **yes** — one transaction per delivery |
| `topics.raw.*` | the SDK surface: `createWriter`/`createReader`, `commit`, transactional writers/readers via `{ trx }` | **yes** |
| `getNativeTransaction(trx)` | the native `@ydbjs/query` transaction for `createTxWriter`/`createTxReader` from `@ydbjs/topic` | **yes** |

The rule: **outside a transaction** use the high-level typed API; **inside a
transaction** use `publish`/`publishMany` with `{ trx }` (staged),
`consumeTransactional` for message processing, and `topics.raw` (or the native
SDK) when you need the SDK resources directly. Only `writer()` and `consume()`
keep the transaction ban: a long-lived writer cannot be attached to somebody
else's commit, and a plain consumer owns its offsets.

### Defining a topic

```ts
import { defineTopic } from '@ycforge/ydb-orm';

interface NewsEvent {
  id: string;
  title: string;
}

const newsTopic = defineTopic<NewsEvent>({
  // The path is absolute: from the database root, not the current directory.
  path: `${dbPath}/news`,
  // The default codec is jsonCodec; textCodec() and bytesCodec() are available.
  // Any synchronous Standard Schema (zod, valibot, arktype, ...):
  // schema: NewsEventSchema,
});
```

- `path` must start with `/`, otherwise `defineTopic` throws.
- `codec` maps `Uint8Array` to a value and back and sets the `content-type`
  metadata (`application/json`, `text/plain; charset=utf-8`,
  `application/octet-stream`).
- `schema` validates the value **before** encoding and **before** any SDK
  resource is created. Asynchronous validation is not supported
  (`AsynchronousSchemaError`); a validation failure is a
  `SchemaValidationError` carrying `issues`.

### Publishing

A single publish owns a one-shot writer that flushes and closes itself:

```ts
import { YdbTopics } from '@ycforge/ydb-orm';

const topics = new YdbTopics(driver);

const ack = await topics.publish(newsTopic, {
  id: 'a1',
  title: 'The ORM supports topics',
});
// { status: 'aggregate', acknowledged: 1, skipped: 0, indeterminate: 0 }
```

- `acknowledged` — messages confirmed by the server (`written` or `staged`);
  `skipped` — deduplicated by YDB on `producer` + `seqNo`; `indeterminate` — no
  acknowledgement was received. The literal `status: 'aggregate'` distinguishes
  an aggregate from a staged result.
- If anything is `indeterminate`, `publish()` throws
  `PublishAcknowledgementError`: the message **may** have been written.
  Retrying an auto-sequenced publish can duplicate it; use `producer` +
  `seqNo` for replay-safe flows.
- The `producer` passed to the `YdbTopics` constructor is the default for
  publishes and writers; `options.producer` overrides it. One producer per
  connection belongs to one active writer (see "Writer: buffering, flushing
  and closing").
- Inside a transaction `publish` becomes a staged publish: see "Transactions:
  a table and a topic in one commit".
- Extra metadata and creation time:

```ts
await topics.publish(newsTopic, payload, {
  metadata: { 'trace-id': requestId },
  createdAt: new Date(),
});
```

`content-type` is taken from the codec unless set explicitly.

Batching:

```ts
const batchAck = await topics.publishMany(
  newsTopic,
  events.map((value) => ({ value })),
);
```

`publishMany` accepts either **all** entries with `seqNo` and
`{ sequencing: 'manual' }`, or **all** entries without `seqNo` (automatic
sequencing). Mixing them is a `MixedSequencingError`.

**Outside a transaction a batch is not atomic.** Entries are handed to the SDK
one by one and the writer flushes on close: when a later entry fails, earlier
accepted entries may still be published. A rejected batch does not mean nothing
was written, and retrying an auto-sequenced batch can duplicate messages.

#### messageGroupId: affinity and ordering

`messageGroupId` binds a write to a YDB message group (`message_group_id`): the
group gives **partition affinity** — messages of one group land in one
partition.

**Ordering is guaranteed only within one writer** for the
`(producer, messageGroupId)` pair, in write order. Therefore:

- `writer({ messageGroupId })` is an ordered stream of one group: while the
  writer lives, its messages keep their write order;
- `publishMany(..., { messageGroupId })` hands the whole batch to one writer in
  entry order, so it is ordered too;
- a one-shot `publish(..., { messageGroupId })` creates its own writer per
  call: that gives affinity only, **not** ordering between calls.

```ts
await using writer = topics.writer(eventsTopic, {
  producer: 'ledger-writer',
  messageGroupId: 'account-42',
});
writer.write({ id: 'a1', amount: 10 });
writer.write({ id: 'a2', amount: -3 });
await writer.flush(); // order a1 -> a2

await topics.publishMany(
  eventsTopic,
  [{ value: { id: 'b1' } }, { value: { id: 'b2' } }],
  { messageGroupId: 'account-42' },
);
```

A staged publish (`{ trx }` or an ambient transaction) passes the group to the
transaction writer. Ordering still holds only within one writer or one
`publishMany` call: every single `publish` with `{ trx }` creates its own
tx-writer and can order only its own message.

YDB requires `producer` and `messageGroupId` in the writer init request to be
equal (a temporary restriction YDB will lift later). So when `messageGroupId` is
set and `producer` is omitted, the ORM defaults `producer = messageGroupId`;
when both are set and differ, the write fails deterministically with
`TopicMessageGroupError` code `TOPIC_MESSAGE_GROUP_CONFLICT` before any SDK
resource or producer claim is created. `topics.raw.createWriter` behaves the
same way.

Validation runs before any SDK resource is created: a non-empty string of at
most 2048 characters without control characters (`U+0000-U+001F`, `U+007F`).
Otherwise `TopicMessageGroupError` with code `TOPIC_MESSAGE_GROUP_INVALID`. In
`topics.raw` `messageGroupId` and `partitionId` are mutually exclusive:
`TOPIC_MESSAGE_GROUP_CONFLICT` replaces the raw SDK error. The high-level API
has no partition targeting: a `partitionId` passed to
`publish`/`publishMany`/`writer` is rejected instead of being dropped silently
(`TOPIC_MESSAGE_GROUP_CONFLICT` with a group, `TOPIC_MESSAGE_GROUP_INVALID` on
its own).

#### producer and seqNo

YDB deduplicates messages by the `producer` + `seqNo` pair, and the same pair
makes a repeated publish replay-safe.

Auto-sequencing works correctly: the SDK assigns the real `seqNo` at send time,
and the ORM matches acknowledgements in write order. A series of one-shot
`publish`/`publishMany` calls with the same `producer` therefore no longer
produces a false `indeterminate`, and the result carries the real `seqNo`. The
old behavior (a preliminary `seqNo` and a false `indeterminate`) was a defect,
fixed in #301 (closes #296).

For **replay-safe / exactly-once** delivery still use explicit
`producer` + `seqNo`:

- `publish(topic, value, { producer, seqNo })`;
- `publishMany(topic, entries, { sequencing: 'manual' })` with a `seqNo` on
  every entry;
- in a transaction `publishMany(..., { trx, sequencing: 'manual' })` returns
  staged results with an explicit `seqNo`; a single `publish` with `{ trx }` is
  always auto-sequenced, so its staged result has no `seqNo`.

YDB deduplicates the `producer` + `seqNo` pair within the retention window: a
repeat with the same `seqNo` returns `skipped`, while an auto-sequenced repeat
may duplicate the message.

For a stream of messages one long-lived `writer()` with that producer is still
the better fit: it keeps the buffer, flushes on an interval and does not create
an SDK writer per message.

### Writer: buffering, flushing and closing

Keep one writer for a stream of messages:

```ts
await using writer = topics.writer(newsTopic, {
  producer: 'news-batcher',
  maxBufferBytes: 1_048_576n,
  flushIntervalMs: 1_000,
});

const { seqNo } = writer.write({ id: 'a2', title: 'Second event' });
const flushAck = await writer.flush(); // aggregate; throws on indeterminate
```

- `write()` validates and encodes synchronously and returns a ticket with
  `seqNo`. An encoding/validation failure creates no SDK writer.
- `flush()` waits for the SDK and returns the result, clearing the buffer; it
  is an array in manual mode and an aggregate in auto mode.
- `writer.outstanding` is the number of results not yet collected by `flush()`.
- `maxBufferBytes` and `flushIntervalMs` are forwarded to the SDK.
- `close()` flushes and closes the writer; `[Symbol.asyncDispose]` calls
  `close()`, so `await using` works.
- `drain()` flushes **without collecting** results, so a concurrent `flush()`
  of the publication still sees its own entries. Shutdown therefore never
  steals the result of an in-flight operation.
- `abort()` destroys the writer without flushing and releases the producer
  immediately.
- A `producer` may be owned by only one active writer per connection: the
  second one gets `ProducerOwnershipError`. Use distinct producer IDs for
  parallel streams.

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

A `YdbConsumedMessage` carries `value` (the codec + schema result),
`topicPath`, `partitionId`, `offset`, `producer`, `seqNo`, `createdAt`,
`metadata` and a stable `messageId` of the form
`${topicPath}:${partitionId}:${offset}`.

- **The commit happens after the handler.** The handler runs for the whole
  batch, then `reader.commit(batch)` is called. This is at-least-once: a crash
  between the handler and the commit redelivers the batch.
- **Deduplication is per batch only**, by `partitionId:offset`. There is none
  across batches or restarts; make processing idempotent via
  `messageId`/`producer`+`seqNo` in your own table.
- `batchSize` (default `1`, integer ≥ 1) and `waitMs` (default `1000`, range
  `0`..`300_000`) bound a single read; invalid values throw `RangeError`
  before the reader is created.
- `onInvalidMessage: 'throw'` (default) fails the consumer on a poison
  message; `'skip'` skips it, but its offset is still committed with the batch.
- `readerOptions.from` sets the initial position; if the consumer already has
  a committed offset, reading continues from it. `maxLag` and `partitionIds`
  are forwarded to the SDK.
- `onError` receives a `YdbConsumerFailure` with `phase` (`read`, `decode`,
  `validate`, `handler`, `offset-staging`, `commit`, `cleanup`), `attempt`,
  and for commit failures `commitCertainty`/`offsets`. Without `onError` a
  failure is visible only in `handle.stats.lastFailure`, and `handle.done`
  rejects.
- `handle.stats` exposes `state`, `batches`, `messages`, `deduplicated`,
  `skipped`, `failures`, `lastSuccessAt`, `lastFailure`.
- `stop({ mode })`: `'drain'` (default) waits for the current batch, `'abort'`
  cancels the read with a signal when no handler is busy. `timeoutMs` defaults
  to `30_000`; on timeout `stop()` rejects and a later call can finish the
  stop. **Do not call or await `stop()` inside the handler** — the handler must
  return so the loop can reach the commit, otherwise you deadlock.
- **Backpressure.** One handle runs one handler at a time: the next batch is
  not read until the current one is handled and committed. A slow handler
  means slow reads; raise `batchSize`, scale across partitions/processes, but
  do not run several handlers on one reader.

#### Offsets and watermarks

- An offset commit is a **per-partition watermark**: committing offset N
  confirms every offset ≤ N of that partition. There is no per-message ack, so
  "commit only this message" in the middle of a partition is not possible.
- Partitions are independent: a commit of one does not move the offsets of
  another.
- `partialFailure: 'per-partition'` (batch handlers only) is the only honest
  partial form: a commit failure of one partition is not terminal for the
  others, and the failed partition is redelivered (at-least-once). Inside one
  partition there is no partial confirmation.
- `onIdle` fires once per empty read window. It is an observer, not a commit
  trigger.

### Transactional consumer (`consumeTransactional`)

`topics.consumeTransactional(topic, options, handler)` processes every delivery
in its own transaction: the batch is read by a transaction reader, the handler
runs in the same transaction, and the transaction commit advances the offsets.
A handler or commit failure rolls back both the table rows and the offset
progress.

```ts
const handle = topics.consumeTransactional(
  newsTopic,
  {
    consumer: 'search-indexer',
    transactions, // YdbTransactionManager of the same connection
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

- `transactions` is required: the transaction manager of the **same**
  connection.
- `batchSize` defaults to `1`, maximum `100`: YDB bounds transaction size and
  time, so this is not a throughput mode (for throughput use a plain consumer
  or several consumers on different partitions).
- `waitMs` must be `0`: reading inside a transaction holds the session. The
  pause after an empty window is `transactionalIdleBackoffMs` (default `250`
  ms).
- `timeout` is the per-attempt deadline, default `5000` ms.
- `retry` is the ORM retry policy (default `{ maxAttempts: 3 }`),
  `idempotent` defaults to `true` (the SDK may replay the transaction body). A
  retry **re-reads the batch** and calls the handler again, so the handler must
  be idempotent.
- `onError`/`onIdle`, `onInvalidMessage` and `readerOptions` work as in the
  plain consumer. `partialFailure` is not supported: a transaction has a single
  commit unit.
- `stop({ mode, timeoutMs })` — the same contract as the plain consumer
  (default `'drain'`, `timeoutMs` `30_000`).
- Start the consumer **outside** a transaction: it opens its own transaction
  per delivery, and starting it inside an active transaction is an error.
- `ctx` carries `trx`: pass it to every repository operation
  (`{ trx: ctx.trx }`), otherwise the write escapes the transaction.

### Declarative consumers in NestJS

In a NestJS application consumers are declared declaratively — that is a
separate package,
[`@ycforge/ydb-orm-nestjs`](https://www.npmjs.com/package/@ycforge/ydb-orm-nestjs):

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

- `YdbTopicsModule.forFeature([...])` registers consumers: they start on
  bootstrap and drain on shutdown before `YdbTopics`/`Driver` close. The class
  must be a provider of its module.
- `@OnTopicMessage(topic)` is a single delivery (`batchSize: 1`),
  `@OnTopicBatch(topic, { batchSize, waitMs })` is a batch. `@InjectTopics()`
  provides the configuration's `YdbTopics`; `YdbTopicConsumerHost` is the
  `WorkerHost` analogue.
- `transactional: true` on `@YdbTopicConsumer` enables the transactional
  consumer: the handler receives `ctx.trx`, and the commit persists the offset
  too. The same limits as `consumeTransactional` apply: `batchSize ≤ 100`,
  `waitMs: 0`, no `partialFailure`.
- **Beware of "one message, one transaction":** `@OnTopicMessage` always reads
  a single message, so each delivery is a separate transaction (more overhead,
  smaller rollback unit). For a batch in one transaction use `@OnTopicBatch`
  with `batchSize ≤ 100`.
- The full reference (events, dead letter, manual escape hatch, error
  semantics) is in the
  [NestJS package README](../ydb-orm-nestjs/README_EN.md#topics-consumers).

### Transactions: a table and a topic in one commit

The high-level `publish`/`publishMany` accepts `{ trx }` and performs a
**staged** publish: the message is handed to a transactional SDK writer and is
committed with the transaction. Commit delivers the message, rollback discards
it.

```ts
await txManager.runInTransaction(
  async (trx) => {
    const row = new NewsEntity();
    row.title = 'A row and an event, atomically';
    await NewsEntity.save(row, { trx });

    const staged = await topics.publish(
      newsTopic,
      { id: row.uuid, title: row.title },
      { trx },
    );
    // { status: 'staged' } — the transaction commit delivers the message.
    console.log(staged);
  },
  { idempotent: false },
);
```

Without explicit options the result is a union: `publish` may join an ambient
transaction and return `YdbPublishAggregate | YdbStagedPublishResult` (narrow
by the literal `status`: `'aggregate'` or `'staged'`). For `publishMany` it is
`YdbPublishAggregate | readonly YdbStagedPublishResult[]`; discriminate with
`Array.isArray`. An explicit `{ trx }` returns `YdbStagedPublishResult`
(`publishMany` — an array of staged results).

A staged batch supports manual sequencing:

```ts
await topics.publishMany(
  newsTopic,
  events.map((event) => ({ value: event, seqNo: event.version })),
  { trx, sequencing: 'manual' },
);
```

A staged batch goes into one transaction: commit delivers all of its messages,
rollback discards all of them — there is no partial batch publication.

If the callback throws, **both the table row and the message** roll back; the
input offsets of a transactional reader do not advance either. After a commit
failure the outcome may be unknown — do not blindly replay external effects.

Binding rules:

- `trx` must come from a `YdbTransactionManager` over a `createExecutor()` of
  the **same** `Driver`. A foreign driver, a finished transaction or an
  unsupported one is rejected before any resource is created.
- Only `serializableReadWrite` is supported. Other isolation levels are an
  error.
- Inside an active non-ambient transaction a resource **without** `{ trx }`
  throws: otherwise a writer would publish even when the table changes roll
  back. An explicit `{ trx }` is allowed; mixing it with another active
  transaction of the same driver is rejected.
- With `transactions.ambient` (or `{ ambient: true }` per call) `{ trx }` may
  be omitted — the resource joins the active transaction:

```ts
await txManager.runInTransaction(
  async () => {
    await NewsEntity.save(row); // ambient: no { trx }
    // publish joins the ambient transaction: the result is staged.
    await topics.publish(newsTopic, { id: row.uuid, title: row.title });
  },
  { ambient: true, idempotent: false },
);
```

- Create transactional readers/writers **inside every attempt** of the
  callback: a retry is a new transaction, and the resources of the previous
  attempt are already finished. Never cache them across calls.
- A transactional writer has no `close()` and a transactional reader has no
  `commit()`: the SDK owns their lifecycle. Closing the reader early would
  discard offsets accumulated before the commit.
- A transactional reader accounts for **every message in each yielded batch**.
  Process the whole batch or throw to roll back; "process half a batch and
  commit successfully" is not possible.
- Nested transactions are disabled by default. `{ reuse: true }` returns the
  same transaction; topic resources must use exactly that one.

When you need the SDK resource itself (for example, a custom read loop), use
`topics.raw` with an explicit `{ trx }`:

```ts
await txManager.runInTransaction(
  async (trx) => {
    const writer = topics.raw.createWriter(
      { topic: newsTopic.path, producer: 'news-writer' },
      { trx },
    );
    writer.write(newsTopic.codec.encode({ id: 'a1', title: 'Event' }));
    // No writer.close()/commit() is needed: the SDK flushes before commit and
    // the ORM/SDK owns the transaction lifecycle.
  },
  { idempotent: false },
);
```

Transactional reading: input offset + table + output topic in one transaction:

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

Here the shared commit persists the table rows, the output messages and the
input offsets. A rollback persists nothing.

### Native SDK transaction

If the application already uses `@ydbjs/topic` directly, take the native
transaction via `getNativeTransaction(trx)` and pass it to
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

`getNativeTransaction()` outside a transaction or after it finished throws a
clear error. Executor wrappers and `reuse: true` see the same native
transaction. YQL `INSERT INTO topic` is **not** a replacement for a
transactional writer.

Without touching the SDK directly: `topics.publish(..., { trx })` performs a
staged publish, `topics.consumeTransactional(...)` reads and processes in one
transaction, and `topics.raw` exposes transactional readers/writers via
`{ trx }`. `getNativeTransaction` is for applications that already use
`@ydbjs/topic` directly.

### Outbox or a shared transaction?

When the table and the topic live in the same YDB, a shared transaction
replaces the outbox: no outbox table, no poller, no deduplication while
delivering to the topic. This is atomicity of **YDB changes**, not
"exactly once" for the outside world: an HTTP call, an email or an external
search-index update is not part of the transaction and is not undone by a
rollback. For external systems keep an outbox + worker or your own
idempotency.

### Retries, errors and idempotency

- `retry`/`idempotent` on `runInTransaction()` replay **the whole callback**;
  lifecycle hooks and the topic write run again. The callback must be
  replay-safe.
- For replay-safe publishing use a stable `producer` and a manual `seqNo`:
  YDB deduplicates messages by that pair within the retention window. An
  automatic sequence may duplicate on replay.
- `PublishAcknowledgementError` means "the fate of the message is unknown".
  Inspect `aggregate`/`results` and retry only idempotently.
- A plain consumer is at-least-once. A handler or commit failure redelivers
  the batch; in-memory deduplication only helps within one batch.
- `consumeTransactional` is also at-least-once: a transaction retry re-reads
  the batch and calls the handler again, and a commit failure may redeliver the
  batch. The handler must be idempotent (key on `messageId`).

### Shutdown, retention and security

- Shutdown order: finish active transactions → stop consumers → drain/close
  writers → close `YdbTopics` → close the `Driver`. `topics.close()` does this
  itself: consumers are stopped with a separate bound (at most 5 s),
  user-held writers are drained first, and when `shutdownTimeoutMs` (default
  `30_000`, maximum `2^31 - 1`) expires they are aborted with a warning and the
  number of uncollected results. Writers of one-shot `publish`/`publishMany`
  are aborted so they do not steal the result of an in-flight publication.
- `close()` is idempotent and collects close failures into an
  `AggregateError`. `YdbTopics` does **not** close the supplied `Driver` — its
  owner does.
- `messageId`, `producer`, `seqNo` and `metadata` are not secrets, and are no
  place for passwords: topic content is stored in YDB and visible to anyone
  with read access. ORM field encryption does not cover topics; encrypt the
  payload in the application if needed.
- Retention and quotas are configured on the topic; consumer offsets are
  stored by YDB for a specific consumer. Recreating the consumer resets its
  position. Ordering is guaranteed within a partition, not across partitions.
- Topics and consumers are provisioned outside the ORM (CLI/API/IaC) and
  require YDB permissions. A single-node local YDB may need
  `YDB_DISABLE_DISCOVERY=1` (see the examples).

A complete runnable scenario lives in
[`examples/12-topics`](examples/12-topics/main.ts): typed publish/consume, a
staged table + topic write in one transaction and a rollback check.

Integration tests against a prepared YDB:

```bash
YDB_ENDPOINT=grpc://localhost:2136/local YDB_AUTH_TYPE=anonymous \
  YDB_DISABLE_DISCOVERY=1 \
  yarn test:e2e --runInBand --runTestsByPath test/e2e/topics.e2e.spec.ts
```

The tests create temporary topics, consumers and a table and drop them
afterwards; use a test database and an account with the required permissions.

## Query logging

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
  logQueries: true, // ConsoleQueryLogger by default
});
```

### NestJS

```ts
YdbCoreModule.forRootAsync({
  useFactory: () => ({
    endpoint: '...',
    auth: createAuth(authKeyFromFile('./authorized_key.json')),
    logQueries: true,
    // logQueries: myLogger, // or your own QueryLogger instance
  }),
});
```

- `logQueries: true` — uses `ConsoleQueryLogger` (output `[YDB] QUERY <ms>` with SQL and masked parameters).
- `logQueries: <QueryLogger>` — a custom logger: the interface `QueryLogger { log(entry: QueryLogEntry): void; warn?(message: string): void }`. `QueryLogEntry` contains `sql`, `paramNames`, `maskedParams`, `durationMs`, and an optional `error`. The optional `warn` receives ORM warnings (see `warnOutsideTransaction`).
- The utility `wrapExecutorWithLogging(executor, logger, options?)` allows wrapping an executor with logging manually — it also logs every query inside `runInTransaction`.
- **Parameter values are hidden by default (#168)**: raw values do not get into the logs at all — only the type and a coarse size class (`<string:1-31>`, `<json:512-2047>`, `<bytes:128-511>`). The exact length is hidden (so values cannot be distinguished from logs). This is an intentional behavior change: previously only a finite denylist of names was masked (`password`, `token`, `email`, ...), and values with arbitrary names (`salary`, `medical_record`, blind-index hashes outside the denylist) leaked into the log.
- **Binary values are always masked, even with an explicit opt-in**: ciphertext of encrypted columns is logged only as `<bytes:<size class>>`.
- **Optional raw disclosure** — `logParamValues` in `YdbModuleOptions` (standalone and NestJS) or `options.values` of `wrapExecutorWithLogging`:
  - `true` — all values (except binary);
  - `string[]` — only the listed parameter names;
  - `RegExp` — only names matching the pattern;
  - `(name) => boolean` — an application predicate.
    On opt-in, long strings are truncated to 64 characters. Blind-index hashes are ordinary strings: masked by default, disclosed only with an explicit opt-in on their name.

## Authentication

Authentication is delegated to the [`@ycforge/auth`](https://github.com/ycforge/auth) package: `ydb-orm` no longer implements its own strategies and does not parse env variables like `YDB_AUTH_TYPE`. All sign-in methods are described through the `AuthManager`, which is passed to the `auth` option:

```ts
import { createAuth, authKeyFromFile } from '@ycforge/auth';

// service account authorized key
const auth = createAuth(authKeyFromFile('./authorized_key.json'));

// or other strategies:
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

`AuthManager` is adapted into a `CredentialsProvider` via `createYdbCredentialsProvider(auth, YDB_AUTH_USAGE, options)` from `@ycforge/auth/ydb` (the ORM does this automatically). For the `static` strategy, the adapter needs the module's `endpoint`.

### Together with `@ycforge/auth/nestjs`

If your project already uses `@ycforge/auth/nestjs`, you can create an `AuthManager` in DI and pass it to the ORM (NestJS):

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
      inject: [YcAuthModule], // or the YCFORGE_AUTH token
    }),
  ],
})
export class AppModule {}
```

### Custom CredentialsProvider

A ready-made provider can be passed directly — the `credentialsProvider` option (type `CredentialsProvider` from `@ydbjs/auth`, re-exported from the package):

```ts
import { CredentialsProvider } from '@ycforge/ydb-orm';
import { createDriver } from '@ycforge/ydb-orm';

class OAuthTokenProvider extends CredentialsProvider {
  getToken(): Promise<string> {
    return fetchOAuthToken(); // your token-fetching implementation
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

The provider is also available for injection via the DI token `YDB_CREDENTIALS_PROVIDER` (exported from `@ycforge/ydb-orm-nestjs`). The priority of provider sources is deterministic:

1. `credentialsProvider` — an explicit module option;
2. `auth` — the `AuthManager` from `@ycforge/auth`;
3. the DI provider `YDB_CREDENTIALS_PROVIDER`;
4. `driverOptions.credentialsProvider`.

Setting both `driverOptions.credentialsProvider` and a top-level source (`credentialsProvider` or `auth`) at the same time is a configuration error (`Conflicting YDB credentials configuration`): a silent choice of one of them is not made. If neither `auth`, nor `credentialsProvider`, nor an injected provider is set — `ydb-orm` throws `YDB auth is required: pass "auth" (AuthManager) or a CredentialsProvider`.

---

## Migrations

By analogy with TypeORM: a migration is a class with `up`/`down` that receives a `YdbExecutor`. Applied migrations are stored in the `ydb_migrations` table (created automatically). Migration files are `<timestamp>-<Name>.ts` in the `./migrations` directory; the execution order is by file name. Node ≥ 22.18 imports `.ts` directly; no separate ts-node is needed. Because of native type stripping, import the types (`YdbMigration`, `YdbExecutor`) via `import type` — a regular named type import will fail at runtime.

Execution reliability (#101):

- **Stable identity**: each migration gets a SHA-256 of the file contents (`migration.hash`). Matching against `ydb_migrations` is by hash, so renaming a file does not cause a re-application; changing the contents of an already-applied migration is an error (an explicit reconcile is needed). Duplicates of names/contents in the input list end with a clear error.
- **Identity from content only (#169)**: a migration file cannot declare its own `hash` — the loader strips it and always recomputes it from the file contents. A declared hash that differs from the content one is a load error (a sign of tampering or an outdated template). This behavior is intentional; see «Upgrading from versions before content-based identity» below.
- **Partial application**: DDL in YDB is not transactional, so before `up()`/`down()` a marker `state='started'` is written, which is replaced by `'applied'` only after success. A crash in the middle of a migration leaves the marker: a repeated `run()` will not start it blindly again, and `revert()` will refuse to roll back such a record until its state is explicitly resolved — `runner.markMigrationApplied(name)` (changes manually marked/reconciled) or `runner.removeMigrationRecord(name)` (changes manually reverted). The same in the CLI: `ydb-orm migration:repair <name> --as-applied|--as-reverted`.
- **Parallel runs**: the claim to apply is an INSERT of a row with an id deterministically derived from the migration hash. Two processes that started one migration collide on the PRIMARY KEY: the second fails with a clear error before executing `up()` — double application is impossible without in-process locks.
- **`migration:show`** shows orphan records (`[!]` — applied, but the migration file no longer exists), interrupted (`[~]`), failed (`[F]`), and modified after application (`[#]`) ones.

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

### Micro-step migrations (#313)

Besides a legacy migration, you can declare **paired steps**: every operation has its own `up`/`down`, durable per-step progress and deterministic compensation:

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
      // Several DML statements — one logical serializable transaction.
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

Rules:

- `steps` is a non-empty array; step names are non-empty and unique within the migration; each step has exactly one `up` and one `down` action.
- `ddl(sql)` validates SQL synchronously before the migration is created: exactly one top-level statement (respecting `'…'`/`"…"` strings, `@@…@@` literals, backticks and comments) and a leading keyword phrase from the YDB DDL whitelist. Error codes: `MIGRATION_DDL_EMPTY`, `MIGRATION_DDL_SCAN_ERROR`, `MIGRATION_DDL_MULTIPLE_STATEMENTS`, `MIGRATION_DDL_NOT_DDL`; errors carry a position (`offset`/`line`/`column`) and, for multiple statements, each statement span. The `--!ansi_lexer` directive is unsupported and produces `MIGRATION_DDL_SCAN_ERROR`. `ddl(sql, { force: true })` is an emergency bypass of both checks (empty SQL is still rejected); in that case there is no "exactly one statement" guarantee and no per-statement compensation.
- `tx(fn)` runs the callback in one logical `serializableReadWrite` transaction with `idempotent: false`. The SDK may physically replay the callback on retryable errors: callbacks SHOULD be deterministic and MUST NOT have unsafe-to-repeat side effects. All statements must go through `ctx.executor`; a nested `.transaction()` throws the domain error `MIGRATION_NESTED_TRANSACTION`. Closing over an outer executor escapes the step transaction.
- A DDL step runs outside a transaction; a DML step and its step-success row are committed atomically. A `started` row is written before the action, `applied` after success.
- Progress is stored in `ydb_migration_steps` (`migration_id` — the full SHA-256 of the file content, one-based `step_index`, `direction`, `state`, `updated_at`; PK `(migration_id, step_index)`). The table is created lazily, only immediately before the first step/revert/repair that mutates step rows; legacy operations and read-only commands never create it.
- The main `ydb_migrations` table has a `kind` column (`legacy` or `step`) written at claim time. Older tables are upgraded via DescribeTable (`ALTER TABLE ADD COLUMN kind`, like `hash`/`state`); rows without `kind` are read fail-safe: repair determines the kind from the migration file when available, else from `ydb_migration_steps` rows, else treats it as legacy. An unknown `kind` value is a bookkeeping error. This lets repair recognise a step migration that crashed between claim and the first step row and never mark it `applied` without step rows. The `migration:check/status/show --json` report additively exposes `migrations[].kind` when the column is populated.
- A proven not-applied `up(k)` failure (explicitly recognized YDB statuses, a rejected commit, or an ordinary callback error after rollback) compensates already applied steps `k-1 … 1` in reverse order; `down(k)` is never executed. After full compensation the main record becomes `failed`.
- An indeterminate outcome (raw transport/socket/session errors, `AbortError`/`TimeoutError`, `UNDETERMINED` and unknown statuses) is **never** compensated: the main record and the step stay `started`. A compensation failure stops it immediately, marks the main record `failed` and requires an explicit repair.
- A successful explicit revert runs `down` steps in descending index order, retains terminal `down/applied` rows and deletes only the main record. A failed `down` step is not compensated forward: the main record stays `started`, the step row is `down/failed` or `down/started`.

#### The `failed` state and recovery

`MigrationRecordState` is widened with `failed` (2.0.0; additive for types, but an exhaustive switch in application code may need an update). A `failed` record is **never** read as applied: `applied=false`, `YdbMigrationStatus.failed=true`, `migration:run` and `migration:revert` are blocked until repair, and later migrations never run over it. The `failed` readiness state is blocking and reuses exit code **2** (like `interrupted`); text output uses the `[F] failed` marker and a repair hint section; `--json` adds `migrations[].failed` (when present) and a top-level `failed[]`. An unknown `state` value in the bookkeeping table is a fail-closed bookkeeping error.

> **Breaking note:** older CLI/library versions read `failed` as `applied`. Do not run an old CLI against bookkeeping updated by the new version.

`migration:repair <name>` for a step migration requires the file to be present and valid (so declared steps can be listed). `--as-applied` runs no callbacks: the main record becomes `applied`, and every declared step is upserted as `up/applied` — all in one `serializableReadWrite` transaction. `--as-reverted`: only the main record is deleted and every step is upserted as `down/applied` (step rows are never deleted), also in one transaction. The transaction guarantees no partial rows, but not unconditional retry idempotency: on a proven not-applied failure nothing was committed and retry is safe; on an indeterminate outcome (for example a raw transport error at commit) the transaction may already have committed — inspect the bookkeeping record and step rows before retrying `migration:repair` (re-running `--as-reverted` after the record was actually deleted fails with "No migration record found"). Passing both flags is a deterministic usage error before connecting to the DB. Repair must not run while another migration process may be active; no fencing/lease is added.

#### Automatic migration generation and YQL formatting

`ydb-orm migration:generate <Name>` compares the expected entity schemas (including `prefix`, relations and `encryption`) with the live DB state via `DescribeTable` and creates a migration from `planMigration` operations. By default the migrations directory contains **only executable migration files** — no `.schema.json` or other schema snapshots are created or required for generating the next migration or for `migration:run`/`migration:revert`/`migration:show`/`migration:check`: history lives in `ydb_migrations`/`ydb_migration_steps`, and every subsequent `migration:generate` diffs the current models against the DB again. Explicit entity metadata export remains available via the separate `metadata:dump` command (not needed by migrations).

The migrations directory looks like this:

```text
migrations/
├── 1755000000000-CreateUsers.ts
├── 1755000000001-AddPhotos.ts
└── 1755000000002-AddSessions.ts
```

`migration:generate` plans operations pairwise and renders step migrations; the legacy renderer and `renderMigrationFile` output stay byte-identical, and previously created migrations execute unchanged. Generated YQL is formatted deterministically: two-space indentation nested relative to the JavaScript construct (`ddl(\`…\`)`), real line breaks, blank lines between columns, indexes, `PRIMARY KEY` and `WITH`/TTL sections, and no trailing spaces. Identifiers are quoted minimally: safe ASCII names are emitted unquoted, YQL keywords and names with special characters/spaces/paths are backtick-quoted with C escaping; safe JavaScript template-literal serialization of backticks, backslashes and `${...}` happens when the JS module is rendered.

Example of a generated file:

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

Programmatic migration module generation (public API):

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

`renderMigrationModule` selects step or legacy format automatically; `planMigration`, `renderStepMigrationFile`, `renderMigrationFile`, `createMigrationFile`, `escapeTemplateLiteral`, `formatDdlStatement`, `formatYqlIdentifier` and `quoteYqlIdentifier` are exported as well. Structured migration operations (`YqlDdlStatement`) are separated from YQL formatting and JavaScript module serialization. Projects using the ORM need no changes: newly generated migration files are already formatted, while existing files keep loading and executing under the previous contract.

### Upgrading from versions before content-based identity

Before content-based identity (#101), migrations were matched by name, and in one more intermediate version the loader allowed a file to declare its own `hash` that overrode the content one (#169). When upgrading a project from such versions:

- **Check that the migration files do not declare a `hash`** (for example, `readonly hash = '...'` on a class or `hash: '...'` in an object). If there is one — delete that property.
- If a migration with a declared hash **was already applied** under the old version, its row in `ydb_migrations` has an id derived from the **declared** hash. After deleting the property, the content hash will not match the record, and the runner will **refuse** to execute such a migration again (the error «was modified after it was applied», in `migration:show` — `[#]`). This is protection against silent re-applications: silent corruption is impossible.
- To move to content identity safely: make sure the schema changes of this migration are actually in the DB, then manually bring the record to the new state — `ydb-orm migration:repair <name> --as-applied` (or programmatically `runner.markMigrationApplied(<migration object>)`). After that, the record will be matched against the new (content) hash.
- Old records **without a hash** (the very first version, matched by name) are still supported now: they are matched by name until overwritten by a reconcile. Changing the contents of such a migration after application — the same `modified` error.

### CLI

The package installs the `ydb-orm` binary:

```bash
ydb-orm migration:create CreateUsers      # an empty migration ./migrations/<ts>-CreateUsers.ts
ydb-orm migration:generate AddPhotos      # a migration by the diff of entities and the DB
ydb-orm migration:run                     # apply all new migrations
ydb-orm migration:revert                  # roll back the last one
ydb-orm migration:show                    # migration status (alias — migration:status)
ydb-orm migration:check                   # readiness check for CI (exit != 0 if not ready)
ydb-orm migration:repair 1755000000000-CreateUsers --as-applied   # an interrupted migration manually marked as applied
ydb-orm entity:create UserProfile         # an entity ./src/user-profile.entity.ts
ydb-orm metadata:dump                     # entity metadata as JSON (stdout, without DB)
ydb-orm entity:diagram                    # a Mermaid ER diagram by metadata (stdout/--output, without DB)
ydb-orm completion bash                   # a shell completion script (bash|zsh|fish)
```

Options: `--dir <path>` (the migrations directory, default `./migrations`; for `entity:create` — `./src`), `--config <path>`, `--output <file>` (for `entity:diagram`; an existing file is not overwritten), `--json` (for `migration:show`/`migration:status`/`migration:check`), `--verbose` (full error stack and the cause chain on failure). Unknown flags and empty option values are treated as an error.

#### Readiness check (#152)

`migration:check`, `migration:status`, and `migration:show` use a single **read-only** workflow: the commands only read the state (`DescribeTable` for `ydb_migrations` + a bare `SELECT` of records; for entities — `DescribeTable`) and change nothing — in particular, the bookkeeping table is **not created and not modified** (no `CREATE TABLE`/`ALTER TABLE`). Distinguishable states:

| State          | Exit code | Meaning                                                                                                                                              |
| -------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| ready          | 0         | all migrations are applied; the schema matches, if it was checked                                                                                    |
| `pending`      | 1         | there are unapplied migrations                                                                                                                       |
| `failed`       | 2         | there are failed migrations (`state='failed'`, #313): a step migration requires `migration:repair`                                                   |
| `interrupted`  | 2         | there are interrupted migrations (`state='started'`, #101): a previous run was cut off in the middle of a migration, the DB may be partially changed |
| `schema-drift` | 3         | the DB schema diverges from the entity metadata (only checked if an `entities` array is set in the config)                                           |
| `modified`     | 4         | the contents of an applied migration changed after application (#101)                                                                                |
| command error  | 5         | failed to connect/read the state/an unexpected failure                                                                                               |

Failed, interrupted and modified migrations are explicitly NOT considered successfully applied; orphan records (a file deleted after application) are shown in the report, but on their own they do not break readiness (except orphan records in `started`/`failed`). With several states at once, the exit code is chosen by priority: `failed` → `interrupted` → `modified` → `pending` → `schema-drift`.

If the `ydb_migrations` bookkeeping table does not exist yet (a fresh database), it is not created: it is considered that nothing is applied — with migration files present this is pending (exit 1), without them — ready (exit 0). In `--json` such a state is distinguished by the field `bookkeeping: {exists: false}`; legacy tables without the `hash`/`state` columns are read as is, without ALTER.

Text mode: the summary/list to stdout, problems and the schema diff to stderr, the final line starts with `Up to date:` or `Not ready:`. The diff color is determined by the real output stream and is disabled outside a TTY and with `NO_COLOR`. For machine parsing use `--json`: the whole report is on stdout with a stable schema (`ready`, `state`, `states`, `exitCode`, `pending`/`failed`/`interrupted`/`modified`/`orphaned`, a detailed `migrations` array with optional `failed` and `kind`, a `schema` block with the issues list, and an optional additive `steps.records` section present only when the `ydb_migration_steps` table exists); do not rely on the colors and wording of the text output.

#### Interactive `entity:create` (#24)

In a TTY the command launches an entity-generation wizard: table name → columns (name → YDB type → PK / `@YdbEncrypted` + blind index / `@YdbEnum` with values and storage / `@YdbCreateDateColumn`/`@YdbUpdateDateColumn`) → optional TTL (`@YdbTtl`, ISO 8601 duration, for date-like columns) → preview and confirmation of the write.

Guarantees:

- all entered definitions are validated **before** the file is written (table name, property names, PK presence, enum values, date-column types, TTL interval);
- an existing file is never overwritten — a collision ends with an error before the questions start;
- cancellation (Ctrl+C) and EOF (Ctrl+D) — a clean exit (exit code 130), the file is not created;
- no DB access and no DDL — only local file generation;
- outside a TTY (CI, scripts, closed stdin) input is not read at all: a default template (`uuid` PK + `name`) is deterministically created, the command does not hang.

Programmatic generation (for scripts and tools) — through the public API:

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

Also exported are `validateEntitySpec`, `renderEntityFile`, `buildDefaultEntitySpec`, `runEntityCreateCommand`/`runEntityCreateWizard` (an interactive wizard over arbitrary input/output streams).

`migration:generate` and `schema:verify` print a colored diff of the «entities vs DB» mismatches, grouped by table; the color is determined by the stream the output goes to (for `schema:verify` it is stderr), disabled when output is not a TTY or with the `NO_COLOR` variable.

#### Metadata export: `metadata:dump` (#37)

A read-only command dumps the entity metadata from the config (`entities`, as in `migration:generate`) into a deterministic JSON — **without connecting to the DB**: neither the driver, nor the executor, nor DDL are involved. The command is JSON-only by nature (the whole dump is on stdout); there is no separate text mode.

```bash
ydb-orm metadata:dump
```

The format is versioned (`format`/`version`); in 2.0.0 it is **version 3**:
it adds `tenantDescriptors` (name, source, keysTable, PK) and the entity
`encryption` block (mode, `eekLifetime`, provider IDs, `legacy.readFallback`,
tenant binding, envelope columns), plus `domain` on encrypted fields.
For each entity the following is dumped:

- class and table names; columns with YDB types (including the synthetic `{field}_bi` blind-index columns, `_ydb_enc_scheme`/`_ydb_envelope` and their `synthetic`/`encryptionRole`) and the PK in effective column order; with an explicit `@YdbEntity({ primaryKeyOrder })` an additional `primaryKeyExplicit: true` is emitted (without the option the field is absent, so the format version stays **3** and the output for entities without the option is byte-identical);
- relations of all types: type, target entity/table, join column, inverse property (`inverseProperty`), for many-to-many — a reference to the join table; physical descriptions of the join tables are in a separate `joinTables` list (columns, types from the actual PKs, owner);
- indexes (name, columns with order, unique) and TTL (column, ISO 8601 interval, unit);
- encryption without secrets: mode, `eekLifetime`, provider IDs (strings only), tenant binding, envelope columns and declarative field flags (blind index + the `_bi` column name, lazy, aadOverride) with AAD PK fields; provider instances, secrets, key and runtime material are never exported;
- enum metadata (values in semantic order, storage), JSON columns, and eager relations.

Determinism: a stable order of entities (by table name), columns, indexes, relations, and JSON keys — a repeated run gives byte-identical output. Inheritance follows the rules of #92/#107: own `@YdbIndex`/`@YdbTtl` are not inherited, columns/PK/encryption/eager are inherited. Invalid metadata (a class without `@YdbEntity`, a duplicate table, a missing PK, conflicting join tables #139, an invalid join-column selector #87, an incompatible TTL) makes the command fail with a clear error before any output.

Programmatic API for external tools: `buildMetadataDump(entities)` (+ the types `MetadataDump` etc.) is exported from the package.

#### Mermaid ER diagram: `entity:diagram` (#36)

A read-only command renders the same canonical metadata (the same source as `metadata:dump` — `buildMetadataDump`) into a Mermaid ER diagram — **without connecting to the DB**. Valid metadata is required: any configuration error makes the command fail before the first byte of output.

```bash
ydb-orm entity:diagram                          # Mermaid text to stdout
ydb-orm entity:diagram --output docs/schema.mmd # to a file (overwrite is forbidden)
```

What is on the diagram:

- all entities from the config's `entities` — as blocks with columns and YDB types; PK columns come first **in effective order** (explicit `primaryKeyOrder` or declaration order; the composite PK order is significant, #89) with the `PK` marker;
- one-to-many / many-to-one relations over a single join column give one `||--o{` line; a unidirectional one-to-many is drawn from the parent; one-to-one — `||--o|`; FK columns are marked `FK`;
- many-to-many — through the physical join table (#90/#139): a separate block with both columns (`PK, FK`) and two owner → join → inverse lines;
- determinism: the order of blocks/lines is stable and independent of the input list order — a repeated run gives byte-identical output;
- safe names: table names and relation labels are always quoted, column names that are invalid for Mermaid attributes are sanitized, and the original is preserved as a comment.

Programmatic API: `buildEntityDiagram(entities)` and `writeDiagramFile(path, diagram)` are exported from the package.

Shell completion for commands and flags:

```bash
# bash
ydb-orm completion bash | sudo tee /etc/bash_completion.d/ydb-orm
# zsh (path from $fpath)
ydb-orm completion zsh > ~/.zsh/completions/_ydb-orm
# fish
ydb-orm completion fish > ~/.config/fish/completions/ydb-orm.fish
```

The connection config is `./ydb-orm.config.ts` (or `.mts`/`.mjs`/`.js`; searched in the current directory and above, up to the filesystem root; both default and named exports are supported):

```ts
import { createAuth, authKeyFromFile } from '@ycforge/auth';
import { UserEntity } from './src/user.entity.js';

export default {
  endpoint: process.env.YDB_ENDPOINT!,
  auth: createAuth(authKeyFromFile('./authorized_key.json')),
  entities: [UserEntity], // needed for migration:generate
  migrationsDir: './migrations', // optional
};
```

Without a config, the CLI reads `YDB_ENDPOINT` (or `YDB_CONNECTION_STRING`), but setting `auth` still requires a `ydb-orm.config.ts`. An optional top-level `prefix` (same contract as `YdbModuleOptions.prefix`, #315) is validated while the config is loaded, including offline commands (`metadata:dump`, `entity:diagram`).

`migration:generate` builds a diff across all `entities` from the config: no table → `CREATE TABLE` (+ `DROP TABLE` in `down`), missing columns → `ADD COLUMN` (+ `DROP COLUMN` in `down`). Type/PK mismatches and extra columns are not changed automatically — they get into the migration as `WARNING` comments.

If a mismatch looks like a rename (exactly one extra DB column and one new entity column with the same type, without PK/indexes/TTL/blind-index involvement), the generator does not silently emit ADD/DROP: a hint comment of the form `ALTER TABLE ... RENAME COLUMN ... TO ...` is added to `up()`/`down()`, and the application remains manual — YQL does not support `RENAME COLUMN` yet. On ambiguity (several candidates, key columns, encryption metadata) the previous behavior applies: `ADD COLUMN` + `WARNING`. Metadata-built tables without shadow columns keep rename hints. The remaining limitation: when the last shadow source was removed and `previousShadowColumns` is not supplied, the removed shadow column may look like a rename candidate, so the hint can be ambiguous and must be reviewed manually.

### Programmatic API

`YdbMigrationRunner` (run/revert/status, recovery after failures — `markMigrationApplied`/`removeMigrationRecord`), `loadMigrationsFromDir`, `planMigration`, `executeSql` are exported from the package — you can embed migrations into your own pipeline.

In `YdbMigrationStatus` the `applied` field equals `true` **only** for a healthily applied migration: a migration modified after application (`contentChanged`) and an interrupted one (`interrupted`) are not `applied` (the flag carries the true reason); orphan records are informational. Do not rely on `applied` as «there is a bookkeeping record» — check readiness via `evaluateMigrationCheck`/`migration:check`.

---

## Development

Monorepo (Yarn 4 workspaces): core — `packages/ydb-orm`, NestJS integration — `packages/ydb-orm-nestjs`.

```bash
yarn install
yarn build             # both packages: tsc → dist/ (ESM + .d.ts)
yarn test              # jest (ESM), unit + NestJS integration tests of both packages
yarn test:e2e          # e2e against a real YDB (YDB_ENDPOINT required)
yarn test:package      # CJS bridges, pack manifests, consumer type-check
yarn lint              # eslint --fix
yarn format            # prettier --write
```

The tests do not touch the network: the NestJS integration tests (`packages/ydb-orm-nestjs/test/`) replace `YDB_DRIVER` / `YDB_QUERY` via `overrideProvider`.

## Notes

- The `@bufbuild/protobuf` version is pinned to `2.12.0`: on `^`, the `anyUnpack` typings break due to a branded-type mismatch with `@ydbjs/*`.
- Queries to YDB are parameterized (`query.parameter(...)`) — values are never concatenated into SQL.

## Serverless and migration notes

See the updated [serverless guide and behavior changes](README.md#serverless-безопасные-настройки-и-сборка) and [NestJS packaging example](https://github.com/ycforge/ydb-orm/tree/main/packages/ydb-orm-nestjs/examples/serverless-nest). This change adds an async CommonJS bridge (`@ycforge/ydb-orm/cjs`), JSON string values and rawJson, and self-declaring timestamp decorators. `findAll()` without an explicit `limit` returns all matching rows; `findAllPaged()` is deprecated — use `findAll()` instead. Existing callers passing serialized JSON strings must use rawJson.
