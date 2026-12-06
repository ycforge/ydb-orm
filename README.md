# ycforge YDB ORM

Монорепозиторий двух пакетов для [YDB (Yandex Database)](https://ydb.tech/):

| Пакет                                                          | Назначение                                                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@ycforge/ydb-orm`](packages/ydb-orm/README.md)               | TypeORM-like ORM: Active Record, relations, шифрование полей с blind index, schema sync, транзакции, миграции и CLI. Не зависит от NestJS. |
| [`@ycforge/ydb-orm-nestjs`](packages/ydb-orm-nestjs/README.md) | NestJS-интеграция: `YdbOrmModule`, `YdbCoreModule`, DI-токены и `InjectRepository`.                                                        |

## Установка

```bash
# только ядро
yarn add @ycforge/ydb-orm

# ядро + NestJS-интеграция
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs
# опционально:
yarn add class-validator
```

NestJS-пакет **не реэкспортирует** ядро: сущности, декораторы, репозитории,
транзакции и топики импортируются из `@ycforge/ydb-orm`, а модули и DI — из
`@ycforge/ydb-orm-nestjs`.

> **Переход на 2.0.0.** Подпуть `@ycforge/ydb-orm/nest` удалён без shim.
> Пошаговая инструкция: [MIGRATION.md](packages/ydb-orm-nestjs/MIGRATION.md).

## Документация

- [Ядро: полное руководство](packages/ydb-orm/README.md) и [EN](packages/ydb-orm/README_EN.md)
- [NestJS-интеграция](packages/ydb-orm-nestjs/README.md) и [EN](packages/ydb-orm-nestjs/README_EN.md)
- [Миграция на 2.0.0](packages/ydb-orm-nestjs/MIGRATION.md)
- [Примеры ядра](packages/ydb-orm/examples/README.md)
- [Примеры NestJS](packages/ydb-orm-nestjs/examples/README.md)

## Разработка

Требуется Node.js ≥ 22.18 и Corepack.

```bash
corepack enable
yarn install --immutable
yarn build
yarn test
yarn test:e2e          # нужна реальная YDB (YDB_ENDPOINT)
yarn test:package      # CJS-мосты, pack-манифесты, consumer type-check
yarn examples:build
yarn lint
yarn format
```

Пакетный менеджер — Yarn 4.19.0 (`nodeLinker: node-modules`), коммитится через
`packageManager`. Оба пакета публикуются с одним тегом `vX.Y.Z`: сначала ядро,
затем NestJS-интеграция.

## Лицензия

MIT — см. [LICENSE](LICENSE).
