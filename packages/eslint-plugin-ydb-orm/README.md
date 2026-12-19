# @ycforge/eslint-plugin-ydb-orm

ESLint 9 flat-config правила для [`@ycforge/ydb-orm`](https://github.com/ycforge/ydb-orm/tree/main/packages/ydb-orm/README.md) и [`@ycforge/ydb-orm-nestjs`](https://github.com/ycforge/ydb-orm/tree/main/packages/ydb-orm-nestjs/README.md). Английская версия: [README_EN.md](README_EN.md).

## Установка

```bash
yarn add -D @ycforge/eslint-plugin-ydb-orm eslint @typescript-eslint/parser
```

Требования:

- Node.js ≥ 22.18.0;
- ESLint ≥ 9 (flat config, `.eslintrc` не поддерживается);
- `@typescript-eslint/parser` для TypeScript-файлов подключается самостоятельно.

Пакет ESM-only (`type: module`), не имеет runtime-зависимостей от `@ycforge/ydb-orm` и не предоставляет CJS-мост `./cjs` или `./internal`. Анализ чисто AST-овый, без type-aware данных и без разрешения импортов между файлами.

## Подключение

```js
// eslint.config.mjs
import ydbOrm from '@ycforge/eslint-plugin-ydb-orm';

export default [
  {
    files: ['src/**/*.ts'],
    ...ydbOrm.configs.recommended,
  },
];
```

`configs.recommended` — один flat-config объект с плагином в namespace `@ycforge/ydb-orm` и 12 правилами severity `error`. Namespace можно переопределить вручную (`plugins: { 'ydb-orm': ydbOrm }`), тогда id правил будут `ydb-orm/<rule>`.

Opt-in правило `no-raw-sql-outside-repository` не входит в `configs.recommended` (в recommended остаётся 12 правил); его нужно включить явно:

```js
// eslint.config.mjs
import ydbOrm from '@ycforge/eslint-plugin-ydb-orm';

export default [
  {
    files: ['src/**/*.ts'],
    ...ydbOrm.configs.recommended,
    rules: {
      ...ydbOrm.configs.recommended.rules,
      '@ycforge/ydb-orm/no-raw-sql-outside-repository': 'error',
    },
  },
];
```

Пакет экспортирует default-объект плагина и именованные `meta`, `rules`, `configs`:

```js
import plugin, { meta, rules, configs } from '@ycforge/eslint-plugin-ydb-orm';
```

`meta.name` — `@ycforge/eslint-plugin-ydb-orm`, `meta.version` читается из `package.json` в runtime.

## Правила

| Правило | Recommended | Опции |
| --- | --- | --- |
| `no-decorator-call-outside-model` | да | нет |
| `no-internal-subpath-import` | да | `{ allow?: string[] }` |
| `require-entity-primary-key` | да | нет |
| `no-sql-value-interpolation` | да | `{ executorNames?: string[] }` |
| `valid-entity-table-name` | да | нет |
| `valid-column-type-literal` | да | нет |
| `valid-encryption-aad-placement` | да | нет |
| `valid-encrypted-column-type` | да | нет |
| `require-entity-decorator-for-column` | да | нет |
| `require-topic-handler` | да | нет |
| `valid-join-table-pairing` | да | нет |
| `valid-encrypted-options` | да | нет |
| `no-raw-sql-outside-repository` | нет (opt-in) | `{ include?: string[]; executorNames?: string[]; allow?: { files?: string[]; tags?: string[] } }` |

Autofix отсутствует у всех правил. Все сообщения детерминированы, `meta.type` — `problem`.

### `no-decorator-call-outside-model`

Запрещает вызов экспортируемого декоратора ydb-orm как обычной функции вне позиции декоратора. Распознаются все 29 декораторов ядра и 9 декораторов Nest-пакета, import-aware (alias и namespace).

```ts
// плохо
import { YdbEntity, YdbColumn } from '@ycforge/ydb-orm';
YdbEntity('users');
const column = YdbColumn('Utf8');

// хорошо
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}
```

### `no-internal-subpath-import`

Запрещает импорт внутренних и непубличных подпутей пакетов `@ycforge/ydb-orm`, `@ycforge/ydb-orm-nestjs` и `@ycforge/orm-security-providers`. Разрешены только `.`, `/cjs` и `/package.json`. `/internal` (включая `/internal/...`) запрещён всегда; опция `allow` не может его разрешить.

```js
// плохо
import { something } from '@ycforge/ydb-orm/internal';
import { something } from '@ycforge/ydb-orm/src/index.js';

// хорошо
import { YdbEntity } from '@ycforge/ydb-orm';
import { load } from '@ycforge/ydb-orm/cjs';
import pkg from '@ycforge/ydb-orm/package.json';
```

Опция `allow: string[]` добавляет точные разрешённые specifier'ы (например, корпоративный re-export) после проверки запрета `/internal`. Проверяются `import`, `export ... from`, динамический `import('...')` с литералом, `require('...')` с литералом и `import x = require('...')`. Нестатический `import(expr)` / `require(expr)` пропускаются.

### `require-entity-primary-key`

У класса с `@YdbEntity` должен статически определяться первичный ключ:

- свойство с `@YdbPrimaryColumn` в этом классе или в same-file базовом классе;
- либо свойство с `@ManyToOne(target, { primary: true })` / `@YdbTenant(target, { primary: true })` (буквальное `true`);
- либо PK унаследован от same-file базового класса.

Неявного `uuid`-PK нет; `YdbBaseEntity` PK не задаёт. Если base импортирован из другого файла (неизвестен), правило не сообщает.

```ts
// плохо
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}

// хорошо
@YdbEntity('users')
class User {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('children')
class Child {
  @ManyToOne(() => Parent, { primary: true })
  parent!: Parent;
}
```

### `no-sql-value-interpolation`

Запрещает подстановку значений в SQL-строки, передаваемые в `executeSql(executor, sql)` (аргумент 1) и `ddl(sql)` (аргумент 0), а также в обычный (не tagged) вызов callable-executor'а с именем из `executorNames` (по умолчанию `['executor', 'trx']`).

`quoteIdentifier(...)` в шаблоне считается безопасной подстановкой идентификатора. Tagged-template `executor\`...\${x}\`` — безопасная параметризация (`@ydbjs/query` превращает выражения в bind-параметры) и не проверяется. `Entity.query()` / `YdbQueryBuilder` сырой SQL не принимают и не проверяются.

```ts
// плохо
executeSql(executor, `SELECT * FROM t WHERE id = ${id}`);
ddl('DROP TABLE ' + name);
executor(`SELECT * FROM t WHERE id = ${id}`);
const sql = `SELECT * FROM t WHERE id = ${id}`;
executor(sql);

// хорошо
executeSql(executor, 'SELECT * FROM t WHERE id = $id');
ddl(`DROP TABLE ${quoteIdentifier(name)}`);
executor`SELECT * FROM t WHERE id = ${id}`;
```

Опция `executorNames: string[]` (уникальные непустые строки) расширяет список имён callable-executor'ов, например `{ executorNames: ['executor', 'trx', 'db'] }`. Сопоставление идёт по имени `Identifier` или по имени свойства `MemberExpression` (`ctx.executor(...)`). Если параметр переименован, без добавления имени в опцию обычный вызов не проверяется. Same-file `const` с шаблоном/конкатенацией разворачивается; `let`/переприсваиваемые переменные пропускаются.

### `valid-entity-table-name`

Первый аргумент `@YdbEntity(...)` должен быть строковым литералом (или шаблоном без выражений), соответствующим `/^[a-zA-Z_][a-zA-Z0-9_]*$/` и длиной не более 255 символов (лимит имени объекта YDB; сам декоратор проверяет только regex).

```ts
// плохо
@YdbEntity('bad-name')
class A {}
@YdbEntity(TABLE)
class B {}
@YdbEntity()
class C {}

// хорошо
@YdbEntity('users')
class User {}
@YdbEntity(`orders`)
class Order {}
@YdbEntity('_private')
class Private {}
```

### `valid-column-type-literal`

Тип колонки в первом аргументе `@YdbColumn`/`@YdbPrimaryColumn` (16 значений `COLUMN_TYPES`) и `@YdbExtendedTenantPK` (13 значений `VALID_PRIMITIVES`, без `Uint32`/`Uint64`/`DyNumber`) должен быть строковым литералом из whitelist. `as const` и шаблон без выражений допускаются.

```ts
// плохо
@YdbColumn('String')
@YdbExtendedTenantPK('Uint64')
@YdbColumn(type)
@YdbColumn(`Utf${x}`)

// хорошо
@YdbColumn('Uint64')
@YdbPrimaryColumn('Uuid')
@YdbExtendedTenantPK('Json')
@YdbColumn('Utf8' as const)
```

### `valid-encryption-aad-placement`

`@YdbSecurityAAD()` допустим только на PK-колонке с AAD-совместимым типом. PK — локальный `@YdbPrimaryColumn` или одноимённое свойство с `@YdbPrimaryColumn` в same-file базовом классе. Типы `Json` и `JsonDocument` запрещены; `Bytes`, `Date`/`Datetime`/`Timestamp`, числа, `Utf8`, `Uuid`, `Bool` допустимы. При неизвестном base проверка PK пропускается, но локальный литерал `Json`/`JsonDocument` всё равно сообщается.

```ts
// плохо
@YdbColumn('Utf8')
@YdbSecurityAAD()
name!: string;

@YdbPrimaryColumn('Json')
@YdbSecurityAAD()
payload!: unknown;

// хорошо
@YdbPrimaryColumn('Uuid')
@YdbSecurityAAD()
id!: string;
```

### `valid-encrypted-column-type`

Статически проверяемые ограничения `@YdbEncrypted`: свойство не может быть PK (`@YdbPrimaryColumn` локально или в same-file базе), не может одновременно иметь `@YdbSecurityAAD()` и не может комбинироваться с `@YdbJson()`.

Осознанное отличие от первоначальной формулировки issue: `@YdbColumn` для зашифрованного поля **не обязателен**, а тип из `@YdbColumn` игнорируется — шифротекст всегда хранится как `Bytes`. Поэтому любой литерал `@YdbColumn`, включая `Json`, `JsonDocument`, `Bytes`, `Utf8`, допустим; нелитеральный тип ловит `valid-column-type-literal`.

```ts
// плохо
@YdbPrimaryColumn('Uuid')
@YdbEncrypted()
id!: string;

@YdbEncrypted()
@YdbSecurityAAD()
secret!: string;

@YdbEncrypted()
@YdbJson()
payload!: unknown;

// хорошо
@YdbEncrypted()
secret!: string;

@YdbColumn('Utf8')
@YdbEncrypted({ lazy: true })
lazySecret!: string;
```

### `require-entity-decorator-for-column`

Декораторы сущности/колонок/связей/lifecycle (`EagerLoad`, `YdbCache`, `YdbIndex`, `YdbTtl`, `YdbEncryption`, `YdbTenantEntity`, `YdbColumn`, `YdbPrimaryColumn`, `YdbEncrypted`, `YdbSecurityAAD`, `YdbJson`, `YdbEnum`, `YdbCreateDateColumn`, `YdbUpdateDateColumn`, `OneToMany`, `ManyToOne`, `OneToOne`, `ManyToMany`, `JoinTable`, `YdbTenant`, `YdbTenantKey`, `BeforeInsert`, `AfterInsert`, `BeforeUpdate`, `AfterFind`, `BeforeRemove`) нельзя применять к классу без `@YdbEntity` (собственного или у same-file базового класса). При неизвестном импортированном base правило не сообщает.

Исключения: `YdbExtendedTenant` и `YdbExtendedTenantPK` (descriptor-класс без `@YdbEntity`), все Nest-декораторы (`YdbTopicConsumer`, `OnTopicMessage`, `OnTopicBatch`, `OnTopicEvent`, `YdbTopicEventsListener`, `Inject*`) и `YdbEntity` на классе.

```ts
// плохо
class Broken {
  @YdbColumn('Utf8')
  name!: string;
}

// хорошо
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}
```

### `require-topic-handler`

Проверяет контракт handler'ов `@YdbTopicConsumer` из `@ycforge/ydb-orm-nestjs`:

- у consumer'а должен быть handler `@OnTopicMessage`/`@OnTopicBatch` (или он наследует `YdbTopicConsumerHost`); `@OnTopicEvent` handler'ом не считается;
- single-topic: ровно один handler; в typed-режиме его топик должен совпадать с топиком consumer'а (включая обязательный аргумент), в raw-режиме аргумент handler'а запрещён;
- multi-topic: каждый handler обязан указать топик; аргумент должен входить в список топиков consumer'а, дубли топиков запрещены, и для каждого объявленного топика должен быть handler;
- `YdbTopicConsumerHost` не может иметь декорированные handler'ы; `@YdbTopicEventsListener` не может иметь `@OnTopicMessage`/`@OnTopicBatch`;
- handler вне consumer'а/listener'а запрещён.

Same-file `const` с `defineTopic({ path })`, строкой или массивом топиков разрешается. Импортированный/динамический топик даёт false negative по membership/duplicate (проверки, которым нужен путь, пропускаются). Runtime-валидации списка топиков (пустой список, mixed/duplicate) в правило не входят; пустой список пропускается целиком.

```ts
// плохо
@YdbTopicConsumer(orders)
class EventsOnly {
  @OnTopicEvent('started')
  onStarted() {}
} // нет handler'а

@YdbTopicConsumer(orders)
class Mismatch {
  @OnTopicMessage(other)
  onMessage() {}
} // топик не совпадает

// хорошо
const orders = defineTopic({ path: '/local/orders' });
@YdbTopicConsumer(orders)
class Orders {
  @OnTopicMessage(orders)
  onMessage() {}
}

@YdbTopicConsumer(['/a', '/b'], { raw: true })
class RawMulti {
  @OnTopicMessage('/a')
  onA() {}
  @OnTopicMessage('/b')
  onB() {}
}
```

### `valid-join-table-pairing`

`@JoinTable` применяется только к свойству с `@ManyToMany`; `@ManyToMany` без `@JoinTable` допустим (inverse side). Повторный `@JoinTable` сообщается на каждом декораторе начиная со второго. Если свойство содержит `@JoinTable`, правило также сообщает, когда на нём совмещено несколько relation-декораторов (`OneToMany`, `ManyToOne`, `OneToOne`, `ManyToMany`); свойства без `@JoinTable` на такое сочетание этим правилом не проверяются. При неизвестном base отсутствие локального `@ManyToMany` не считается ошибкой (связь может наследоваться), но дубль `@JoinTable` сообщается всегда.

```ts
// плохо
@JoinTable()
tags!: Tag[];

@ManyToMany(() => Tag)
@JoinTable()
@JoinTable()
tags!: Tag[];

@ManyToMany(() => Tag)
@OneToMany(() => Comment)
@JoinTable()
tags!: Tag[];

// хорошо
@ManyToMany(() => Tag)
@JoinTable({ name: 'photo_tags' })
tags!: Tag[];

@ManyToMany(() => Photo)
photos!: Photo[];
```

### `valid-encrypted-options`

Проверяет статически доказуемые нарушения опций `@YdbEncrypted(options?)`:

- без аргумента, `null`, пустой объект и динамические выражения допустимы;
- разрешены только ключи `blindIndex`, `aadOverride`, `lazy`; неизвестный невычисляемый ключ — `unknownOption` (runtime бросает `ENCRYPTION_MODE_INVALID`);
- литералы неверного типа: `blindIndex`/`lazy` ожидают boolean, `aadOverride` — string (пустая строка допустима); динамические значения пропускаются;
- примитивный литерал в качестве аргумента (`'x'`, `1`, `true`) — `invalidOptionsArg`;
- spread и computed-ключи пропускаются;
- `blindIndex: true` (явный литерал) на свойстве с литеральным `@YdbColumn` типом `Json`, `JsonDocument` или `Bytes` — `blindIndexUnsupportedType` (blind index хеширует скалярный plaintext; объекты/массивы/`Uint8Array` не подходят). Голый `@YdbEncrypted()` и `blindIndex: false` на таких колонках не сообщаются; `Date`/числовые типы не считаются ошибкой.

```ts
// плохо
@YdbEncrypted({ unknown: true })
secret!: string;

@YdbEncrypted({ blindIndex: 'yes' })
secret!: string;

@YdbEncrypted('x')
secret!: string;

@YdbColumn('Json')
@YdbEncrypted({ blindIndex: true })
payload!: unknown;

// хорошо
@YdbEncrypted()
secret!: string;
@YdbEncrypted({ blindIndex: true, aadOverride: '', lazy: false })
secret!: string;
@YdbEncrypted({ blindIndex: flag, lazy: config.lazy })
secret!: string;
@YdbColumn('Utf8')
@YdbEncrypted({ blindIndex: true })
text!: string;
```

### `no-raw-sql-outside-repository`

Opt-in правило (не входит в `configs.recommended`), запрещающее сырой SQL в коде приложения вне repository/persistence-модулей. Отмечаются:

- tagged-шаблоны, тег которых — вызов `tableQuery(...)` (прямой тег `tableQuery` тоже отмечается);
- tagged-шаблоны, тег которых — имя executor'а: по умолчанию `executor`, `trx`, `db` (локальный дефолт правила, не общий с `no-sql-value-interpolation`; `executorNames` заменяет список). Импортированные из `@ycforge/ydb-orm` ссылки разрешаются через alias и namespace-импорты; member-теги вроде `ctx.executor\`...\`` сопоставляются по имени свойства;
- вызовы `executeSql(...)`, включая alias и namespace-импорты из `@ycforge/ydb-orm`, а также неразрешённые прямые вызовы `executeSql(...)` (локальные/shadowed привязки и импорты из других модулей игнорируются).

Область файлов: правило работает только в файлах, подходящих под `include` (по умолчанию `['**/src/**']`), кроме файлов под `allow.files` (по умолчанию `['**/*repository.ts', '**/*-repo.ts', '**/*persistence*.ts']`). Опции заменяют соответствующие дефолты. Glob-паттерны поддерживают `**`, `*` и `?`; относительные паттерны сопоставляются с суффиксом пути, абсолютные (с `/`) — с начала пути.

```ts
// плохо (в src/service.ts)
await executor`SELECT * FROM users`;
await db`DELETE FROM users`;
await tableQuery('users')`SELECT * FROM users`;
await executeSql(executor, 'SELECT 1');

// хорошо (в src/user.repository.ts или с явной причиной)
// ydb-orm-raw-sql: bootstrap health probe
await executor`SELECT 1`;

// хорошо: исключение для server time, предпочтительно trx.serverTime()
await trx`SELECT CurrentUtcTimestamp() AS ts;`;
```

Исключения:

- строчный комментарий на строке непосредственно выше отмеченного выражения: `// ydb-orm-raw-sql: <reason>`. Непустая причина разрешает сырой SQL. Пустая причина (`// ydb-orm-raw-sql:` или только пробелы) даёт `missingReason`;
- tagged-шаблон без подстановок, статический текст которого ровно `SELECT CurrentUtcTimestamp()` с опциональным alias (`AS alias` или `alias`) и опциональной `;` в конце (пробелы по краям допустимы), разрешён; вместо него используйте `trx.serverTime()`;
- `allow.tags: string[]` перечисляет имена тегов/API (`tableQuery`, `executor`, `trx`, `db`, `executeSql`), разрешённых без комментария-причины;
- `allow.files: string[]` исключает файлы по glob-паттернам.

Опции: `{ include?: string[]; executorNames?: string[]; allow?: { files?: string[]; tags?: string[] } }`.

## Поддерживаемое распознавание импортов

Правила, работающие с декораторами и API, распознают символы только через статические ESM-импорты из `@ycforge/ydb-orm` (и подпутей — для декораторов) и `@ycforge/ydb-orm-nestjs` (и подпутей):

- `import { X } from '...'`;
- `import { X as Y } from '...'` — alias;
- `import * as ns from '...'` + `ns.X(...)`;
- `import type` — не мешает (использование в позиции значения всё равно будет отмечено);
- затенение импорта параметром/локальной переменной через scope manager ESLint корректно исключает ложные срабатывания; одноимённые локальные функции и импорты из других модулей не считаются.

Не поддерживаются (осознанные false negatives): CommonJS `const { YdbEntity } = require(...)`, динамический `import()`, присваивание декоратора переменной (`const d = YdbEntity; d('t')`), реэкспорт через промежуточный модуль, TS path aliases.

## Ограничения

- ESM-only; legacy `.eslintrc`, ESLint < 9 и CJS-мост `./cjs` не поддерживаются (`require('@ycforge/eslint-plugin-ydb-orm')` может работать только через встроенный в Node ≥ 22.18 `require(esm)`).
- Нет type-aware правил и runtime-зависимости от `typescript`/`@ycforge/ydb-orm`; все списки имён и whitelist типов статически продублированы в плагине.
- Нет межфайлового резолва: учитываются только локальные литералы, same-file `const` и same-file цепочки наследования. При неизвестном импортированном базовом классе правила, зависящие от наследования, не сообщают (false negative предпочтительнее false positive).
- Нет autofix.
- `query()` у сущности/репозитория возвращает `YdbQueryBuilder`, а не принимает raw SQL; tagged-шаблон `executor\`...\`` безопасен и не запрещается.
- `@YdbClass`/`@YdbEncrypted` runtime-валидации, не сводимые к статически надёжным инвариантам (mixed/duplicate списки топиков, произвольные выражения в аргументах, существование файлов), остаются во время выполнения.

## Лицензия

MIT — см. [LICENSE](LICENSE).
