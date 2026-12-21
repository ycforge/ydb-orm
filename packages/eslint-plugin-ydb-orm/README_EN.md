# @ycforge/eslint-plugin-ydb-orm

ESLint 9 flat-config rules for [`@ycforge/ydb-orm`](https://github.com/ycforge/ydb-orm/tree/main/packages/ydb-orm/README_EN.md) and [`@ycforge/ydb-orm-nestjs`](https://github.com/ycforge/ydb-orm/tree/main/packages/ydb-orm-nestjs/README_EN.md). Russian version: [README.md](README.md).

## Installation

```bash
yarn add -D @ycforge/eslint-plugin-ydb-orm eslint @typescript-eslint/parser
```

Requirements:

- Node.js ≥ 22.18.0;
- ESLint ≥ 9 (flat config, `.eslintrc` is not supported);
- `@typescript-eslint/parser` for TypeScript files is configured by the user.

The package is ESM-only (`type: module`), has no runtime dependency on `@ycforge/ydb-orm` and provides no `./cjs` or `./internal` subpaths. Analysis is purely AST-based, without type-aware data and without cross-file module resolution.

## Usage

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

`configs.recommended` is a single flat-config object that registers the plugin under the `@ycforge/ydb-orm` namespace and enables 12 rules with severity `error`. The namespace can be changed manually (`plugins: { 'ydb-orm': ydbOrm }`); rule ids then become `ydb-orm/<rule>`.

The opt-in `no-raw-sql-outside-repository` rule is not part of `configs.recommended` (the recommended count stays 12); enable it explicitly:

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

The package exports the plugin default object and named `meta`, `rules`, `configs`:

```js
import plugin, { meta, rules, configs } from '@ycforge/eslint-plugin-ydb-orm';
```

`meta.name` is `@ycforge/eslint-plugin-ydb-orm`, and `meta.version` is read from `package.json` at runtime.

## Rules

| Rule | Recommended | Options |
| --- | --- | --- |
| `no-decorator-call-outside-model` | yes | none |
| `no-internal-subpath-import` | yes | `{ allow?: string[] }` |
| `require-entity-primary-key` | yes | none |
| `no-sql-value-interpolation` | yes | `{ executorNames?: string[] }` |
| `valid-entity-table-name` | yes | none |
| `valid-column-type-literal` | yes | none |
| `valid-encryption-aad-placement` | yes | none |
| `valid-encrypted-column-type` | yes | none |
| `require-entity-decorator-for-column` | yes | none |
| `require-topic-handler` | yes | none |
| `valid-join-table-pairing` | yes | none |
| `valid-encrypted-options` | yes | none |
| `no-raw-sql-outside-repository` | no (opt-in) | `{ include?: string[]; executorNames?: string[]; allow?: { files?: string[]; tags?: string[] } }` |

No rule provides autofix. All messages are deterministic and `meta.type` is `problem`.

### `no-decorator-call-outside-model`

Disallows calling an exported ydb-orm decorator as a plain function outside decorator position. All 29 core decorators and 9 Nest decorators are recognized in an import-aware way (aliases and namespace imports included).

```ts
// bad
import { YdbEntity, YdbColumn } from '@ycforge/ydb-orm';
YdbEntity('users');
const column = YdbColumn('Utf8');

// good
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}
```

### `no-internal-subpath-import`

Disallows importing internal and non-public subpaths of `@ycforge/ydb-orm`, `@ycforge/ydb-orm-nestjs` and `@ycforge/orm-security-providers`. Only `.`, `/cjs` and `/package.json` are public. `/internal` (including `/internal/...`) is always forbidden; the `allow` option cannot permit it.

```js
// bad
import { something } from '@ycforge/ydb-orm/internal';
import { something } from '@ycforge/ydb-orm/src/index.js';

// good
import { YdbEntity } from '@ycforge/ydb-orm';
import { load } from '@ycforge/ydb-orm/cjs';
import pkg from '@ycforge/ydb-orm/package.json';
```

`allow: string[]` adds exact additional specifiers (for example, a corporate re-export) after the `/internal` check. The rule checks `import`, `export ... from`, dynamic `import('...')` with a literal, `require('...')` with a literal and `import x = require('...')`. Non-static `import(expr)` / `require(expr)` are skipped.

### `require-entity-primary-key`

A class decorated with `@YdbEntity` must have a statically detectable primary key:

- a property with `@YdbPrimaryColumn` on this class or on a same-file base class;
- or a property with `@ManyToOne(target, { primary: true })` / `@YdbTenant(target, { primary: true })` (literal `true`);
- or a PK inherited from a same-file base class.

There is no implicit `uuid` PK; `YdbBaseEntity` defines no PK. When the base class is imported from another file (unknown), the rule does not report.

```ts
// bad
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}

// good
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

Disallows interpolating values into SQL strings passed to `executeSql(executor, sql)` (argument 1), `ddl(sql)` (argument 0), and a plain (non-tagged) call to a callable executor whose name is in `executorNames` (default `['executor', 'trx']`).

`quoteIdentifier(...)` inside a template is treated as a safe identifier substitution. Tagged-template `executor\`...\${x}\`` is safe parameterization (`@ydbjs/query` turns expressions into bound parameters) and is not checked. `Entity.query()` / `YdbQueryBuilder` do not accept raw SQL and are not checked.

```ts
// bad
executeSql(executor, `SELECT * FROM t WHERE id = ${id}`);
ddl('DROP TABLE ' + name);
executor(`SELECT * FROM t WHERE id = ${id}`);
const sql = `SELECT * FROM t WHERE id = ${id}`;
executor(sql);

// good
executeSql(executor, 'SELECT * FROM t WHERE id = $id');
ddl(`DROP TABLE ${quoteIdentifier(name)}`);
executor`SELECT * FROM t WHERE id = ${id}`;
```

`executorNames: string[]` (unique non-empty strings) extends the callable-executor name list, e.g. `{ executorNames: ['executor', 'trx', 'db'] }`. Matching uses the `Identifier` name or the `MemberExpression` property name (`ctx.executor(...)`). If a parameter is renamed, plain calls using the new name are not checked until it is added to the option. Same-file `const` bindings of templates/concatenations are resolved; `let`/reassigned variables are skipped.

### `valid-entity-table-name`

The first argument of `@YdbEntity(...)` must be a string literal (or a template without expressions) matching `/^[a-zA-Z_][a-zA-Z0-9_]*$/ and at most 255 characters long (the YDB object-name limit; the decorator itself validates only the regex).

```ts
// bad
@YdbEntity('bad-name')
class A {}
@YdbEntity(TABLE)
class B {}
@YdbEntity()
class C {}

// good
@YdbEntity('users')
class User {}
@YdbEntity(`orders`)
class Order {}
@YdbEntity('_private')
class Private {}
```

### `valid-column-type-literal`

The column type in the first argument of `@YdbColumn`/`@YdbPrimaryColumn` (16 `COLUMN_TYPES` values) and `@YdbExtendedTenantPK` (13 `VALID_PRIMITIVES` values, without `Uint32`/`Uint64`/`DyNumber`) must be a string literal from the whitelist. `as const` and templates without expressions are accepted.

```ts
// bad
@YdbColumn('String')
@YdbExtendedTenantPK('Uint64')
@YdbColumn(type)
@YdbColumn(`Utf${x}`)

// good
@YdbColumn('Uint64')
@YdbPrimaryColumn('Uuid')
@YdbExtendedTenantPK('Json')
@YdbColumn('Utf8' as const)
```

### `valid-encryption-aad-placement`

`@YdbSecurityAAD()` is allowed only on a primary-key column with an AAD-compatible type. A PK is a local `@YdbPrimaryColumn` or a same-named property with `@YdbPrimaryColumn` in a same-file base class. `Json` and `JsonDocument` are forbidden; `Bytes`, `Date`/`Datetime`/`Timestamp`, numeric types, `Utf8`, `Uuid`, `Bool` are allowed. When the base is unknown the PK check is skipped, but a local `Json`/`JsonDocument` literal is still reported.

```ts
// bad
@YdbColumn('Utf8')
@YdbSecurityAAD()
name!: string;

@YdbPrimaryColumn('Json')
@YdbSecurityAAD()
payload!: unknown;

// good
@YdbPrimaryColumn('Uuid')
@YdbSecurityAAD()
id!: string;
```

### `valid-encrypted-column-type`

Checks statically provable `@YdbEncrypted` constraints: the property cannot be a PK (`@YdbPrimaryColumn` locally or in a same-file base), cannot also have `@YdbSecurityAAD()`, and cannot be combined with `@YdbJson()`.

Deliberate difference from the original issue wording: `@YdbColumn` is **not required** on an encrypted field and its type is ignored — ciphertext is always stored as `Bytes`. Therefore any valid `@YdbColumn` literal, including `Json`, `JsonDocument`, `Bytes`, `Utf8`, is allowed; a non-literal type is reported by `valid-column-type-literal`.

```ts
// bad
@YdbPrimaryColumn('Uuid')
@YdbEncrypted()
id!: string;

@YdbEncrypted()
@YdbSecurityAAD()
secret!: string;

@YdbEncrypted()
@YdbJson()
payload!: unknown;

// good
@YdbEncrypted()
secret!: string;

@YdbColumn('Utf8')
@YdbEncrypted({ lazy: true })
lazySecret!: string;
```

### `require-entity-decorator-for-column`

Entity, column, relation and lifecycle decorators (`EagerLoad`, `YdbCache`, `YdbIndex`, `YdbTtl`, `YdbEncryption`, `YdbTenantEntity`, `YdbColumn`, `YdbPrimaryColumn`, `YdbEncrypted`, `YdbSecurityAAD`, `YdbJson`, `YdbEnum`, `YdbCreateDateColumn`, `YdbUpdateDateColumn`, `OneToMany`, `ManyToOne`, `OneToOne`, `ManyToMany`, `JoinTable`, `YdbTenant`, `YdbTenantKey`, `BeforeInsert`, `AfterInsert`, `BeforeUpdate`, `AfterFind`, `BeforeRemove`) must not be used on a class without `@YdbEntity` (own or on a same-file base class). When an imported base class is unknown, the rule does not report.

Exceptions: `YdbExtendedTenant` and `YdbExtendedTenantPK` (descriptor classes without `@YdbEntity`), all Nest decorators (`YdbTopicConsumer`, `OnTopicMessage`, `OnTopicBatch`, `OnTopicEvent`, `YdbTopicEventsListener`, `Inject*`) and `YdbEntity` itself.

```ts
// bad
class Broken {
  @YdbColumn('Utf8')
  name!: string;
}

// good
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}
```

### `require-topic-handler`

Validates `@YdbTopicConsumer` handler contracts from `@ycforge/ydb-orm-nestjs`:

- a consumer must declare an `@OnTopicMessage`/`@OnTopicBatch` handler (or extend `YdbTopicConsumerHost`); `@OnTopicEvent` is not a handler;
- single-topic mode: exactly one handler; in typed mode its topic must match the consumer topic (the argument is required), in raw mode the handler argument is forbidden;
- multi-topic mode: every handler must reference a topic; the topic must be in the consumer topic list, duplicate topics are rejected, and every declared topic must have a handler;
- `YdbTopicConsumerHost` must not declare decorated handlers; `@YdbTopicEventsListener` must not have `@OnTopicMessage`/`@OnTopicBatch`;
- handlers outside a consumer/listener are rejected.

Same-file `const` values with `defineTopic({ path })`, strings or topic arrays are resolved. Imported/dynamic topics produce false negatives for membership/duplicate checks (checks that require a path are skipped). Runtime topic-list validations (empty list, mixed/duplicate entries) are not part of this rule; an empty list skips all checks.

```ts
// bad
@YdbTopicConsumer(orders)
class EventsOnly {
  @OnTopicEvent('started')
  onStarted() {}
} // missing handler

@YdbTopicConsumer(orders)
class Mismatch {
  @OnTopicMessage(other)
  onMessage() {}
} // topic mismatch

// good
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

`@JoinTable` is allowed only on a property with `@ManyToMany`; `@ManyToMany` without `@JoinTable` is valid (inverse side). Duplicate `@JoinTable` is reported on every decorator starting from the second one. If a property carries `@JoinTable`, the rule also reports when it combines several relation decorators (`OneToMany`, `ManyToOne`, `OneToOne`, `ManyToMany`); properties without `@JoinTable` are not checked for that combination by this rule. When the base class is unknown, a missing local `@ManyToMany` is not reported (the relation may be inherited), but a duplicate `@JoinTable` is always reported.

```ts
// bad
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

// good
@ManyToMany(() => Tag)
@JoinTable({ name: 'photo_tags' })
tags!: Tag[];

@ManyToMany(() => Photo)
photos!: Photo[];
```

### `valid-encrypted-options`

Validates statically provable violations of `@YdbEncrypted(options?)` options:

- no argument, `null`, an empty object and dynamic expressions are valid;
- only `blindIndex`, `aadOverride` and `lazy` keys are allowed; any other non-computed key is `unknownOption` (runtime throws `ENCRYPTION_MODE_INVALID`);
- wrong literal types: `blindIndex`/`lazy` expect boolean, `aadOverride` expects string (an empty string is valid); dynamic values are skipped;
- a primitive literal as the argument (`'x'`, `1`, `true`) is `invalidOptionsArg`;
- spread and computed keys are skipped;
- explicit literal `blindIndex: true` on a property whose sibling `@YdbColumn` has the literal type `Json`, `JsonDocument` or `Bytes` is `blindIndexUnsupportedType` (blind index hashes scalar plaintext; objects/arrays/`Uint8Array` are unsuitable). Bare `@YdbEncrypted()` and `blindIndex: false` on such columns are not reported; `Date`/numeric types are not flagged.

```ts
// bad
@YdbEncrypted({ unknown: true })
secret!: string;

@YdbEncrypted({ blindIndex: 'yes' })
secret!: string;

@YdbEncrypted('x')
secret!: string;

@YdbColumn('Json')
@YdbEncrypted({ blindIndex: true })
payload!: unknown;

// good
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

Opt-in rule (not part of `configs.recommended`) that disallows raw SQL in application code outside repository and persistence modules. Flagged constructs:

- tagged templates whose tag is a `tableQuery(...)` call (a direct `tableQuery` tag is also flagged);
- tagged templates whose tag is an executor name — by default `executor`, `trx`, `db` (rule-local default, not shared with `no-sql-value-interpolation`; `executorNames` replaces the list). Imported references from `@ycforge/ydb-orm` are resolved through aliases and namespace imports; member tags such as `ctx.executor\`...\`` match by property name;
- `executeSql(...)` calls, including aliases and namespace imports from `@ycforge/ydb-orm`, and unresolved bare `executeSql(...)` calls (locally declared or shadowed bindings and imports from other modules are ignored).

File scope: the rule runs only on files matching `include` (default `['**/src/**']`), excluding files matching `allow.files` (default `['**/*repository.ts', '**/*-repo.ts', '**/*persistence*.ts']`). Options replace the corresponding defaults. Glob patterns support `**`, `*` and `?`; relative patterns match a path suffix, absolute patterns (leading `/`) match from the root.

```ts
// bad (in src/service.ts)
await executor`SELECT * FROM users`;
await db`DELETE FROM users`;
await tableQuery('users')`SELECT * FROM users`;
await executeSql(executor, 'SELECT 1');

// good (in src/user.repository.ts, or with an explicit reason)
// ydb-orm-raw-sql: bootstrap health probe
await executor`SELECT 1`;

// good: server time helper exemption, prefer trx.serverTime()
await trx`SELECT CurrentUtcTimestamp() AS ts;`;
```

Exemptions:

- a line comment on the line immediately above the flagged expression: `// ydb-orm-raw-sql: <reason>`. A non-empty reason allows the raw SQL. An empty reason (`// ydb-orm-raw-sql:` or whitespace only) reports `missingReason`;
- a tagged template without interpolations whose static text is exactly `SELECT CurrentUtcTimestamp()` with an optional alias (`AS alias` or `alias`) and optional trailing `;` (surrounding whitespace is allowed) is allowed; use `trx.serverTime()` instead;
- `allow.tags: string[]` lists tag/API names (`tableQuery`, `executor`, `trx`, `db`, `executeSql`) that are allowed without a reason comment;
- `allow.files: string[]` exempts files by glob pattern.

Options: `{ include?: string[]; executorNames?: string[]; allow?: { files?: string[]; tags?: string[] } }`.

## Import recognition

Rules that operate on decorators and APIs recognize symbols only through static ESM imports from `@ycforge/ydb-orm` (and its subpaths for decorator rules) and `@ycforge/ydb-orm-nestjs` (and its subpaths):

- `import { X } from '...'`;
- `import { X as Y } from '...'` — alias;
- `import * as ns from '...'` + `ns.X(...)`;
- `import type` — does not prevent recognition (using it as a value is still reported);
- import shadowing by a parameter/local variable is handled through the ESLint scope manager; same-named local functions and imports from other modules are ignored.

Not supported (deliberate false negatives): CommonJS `const { YdbEntity } = require(...)`, dynamic `import()`, assigning a decorator to a variable (`const d = YdbEntity; d('t')`), re-exports through an intermediate module, and TS path aliases.

## Limitations

- ESM-only; legacy `.eslintrc`, ESLint < 9 and a `./cjs` bridge are not supported (`require('@ycforge/eslint-plugin-ydb-orm')` may work only through Node ≥ 22.18 built-in `require(esm)`).
- No type-aware rules and no runtime dependency on `typescript`/`@ycforge/ydb-orm`; all name and type whitelists are duplicated statically in the plugin.
- No cross-file resolution: only local literals, same-file `const` and same-file inheritance chains are analyzed. When an imported base class is unknown, inheritance-dependent rules stay silent (false negative over false positive).
- No autofix.
- `query()` on an entity/repository returns `YdbQueryBuilder` rather than accepting raw SQL; tagged-template `executor\`...\`` is safe and not reported.
- Runtime `@YdbEncrypted`/topic validations that are not statically provable (mixed/duplicate topic lists, arbitrary decorator arguments, file existence) remain at runtime.

## License

MIT — see [LICENSE](LICENSE).
