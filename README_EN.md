# ycforge YDB ORM

A monorepo with four packages for [YDB (Yandex Database)](https://ydb.tech/):

| Package                                                                          | Purpose                                                                                                                                             |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@ycforge/ydb-orm`](packages/ydb-orm/README_EN.md)                              | TypeORM-like ORM: Active Record, relations, field encryption, three-level envelope encryption (MEK → TEK → EEK), schema sync, transactions, migrations and CLI. Framework-neutral. |
| [`@ycforge/orm-security-providers`](packages/orm-security-providers/README_EN.md) | Local envelope-encryption providers: raw MEK, AES-256-GCM, HMAC-SHA256. Not a KMS/HSM replacement.                                                 |
| [`@ycforge/ydb-orm-nestjs`](packages/ydb-orm-nestjs/README_EN.md)                | NestJS integration: `YdbOrmModule`, `YdbCoreModule`, DI tokens, `InjectRepository` and a scoped `YdbEncryptionManager`.                             |
| [`@ycforge/eslint-plugin-ydb-orm`](packages/eslint-plugin-ydb-orm/README_EN.md)  | ESLint 9 flat-config rules for decorators, SQL API, encryption and topics (`configs.recommended`, 12 rules).                                        |

## Installation

```bash
# core only
yarn add @ycforge/ydb-orm

# core + NestJS integration
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs
# envelope encryption: local providers (dev/self-managed)
yarn add @ycforge/ydb-orm @ycforge/orm-security-providers
# optional:
yarn add class-validator
```

Envelope encryption is enabled by the explicit `encryption` option and does not
change existing applications: without it the previous Legacy mode applies.

The NestJS package **does not re-export** the core: entities, decorators,
repositories, transactions and topics come from `@ycforge/ydb-orm`, while
modules and DI come from `@ycforge/ydb-orm-nestjs`.

> **2.0.0 migration.** The `@ycforge/ydb-orm/nest` sub-path has been removed
> without a shim. Step-by-step guide:
> [MIGRATION.md](packages/ydb-orm-nestjs/MIGRATION.md).

## Documentation

- [Core guide](packages/ydb-orm/README_EN.md) and [RU](packages/ydb-orm/README.md)
- [Security providers](packages/orm-security-providers/README_EN.md) and [RU](packages/orm-security-providers/README.md)
- [NestJS integration](packages/ydb-orm-nestjs/README_EN.md) and [RU](packages/ydb-orm-nestjs/README.md)
- [ESLint plugin](packages/eslint-plugin-ydb-orm/README_EN.md) and [RU](packages/eslint-plugin-ydb-orm/README.md)
- [2.0.0 migration](packages/ydb-orm-nestjs/MIGRATION.md)
- [Core examples](packages/ydb-orm/examples/README.md)
- [NestJS examples](packages/ydb-orm-nestjs/examples/README.md)

## Development

Node.js ≥ 22.18 and Corepack are required.

```bash
corepack enable
yarn install --immutable
yarn build
yarn test
yarn test:e2e          # requires a real YDB (YDB_ENDPOINT)
yarn test:package      # CJS bridges, pack manifests, consumer type-check, ESLint plugin smoke
yarn examples:build
yarn lint
yarn format
```

Package manager: Yarn 4.19.0 (`nodeLinker: node-modules`), committed via
`packageManager`. All four packages are published from one `vX.Y.Z` tag in
dependency order: core → `@ycforge/orm-security-providers` → NestJS integration → ESLint plugin.

## License

MIT — see [LICENSE](LICENSE).
