# ycforge YDB ORM

Монорепозиторий четырёх пакетов для [YDB (Yandex Database)](https://ydb.tech/):

| Пакет                                                                    | Назначение                                                                                                                                                          |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@ycforge/ydb-orm`](packages/ydb-orm/README.md)                         | TypeORM-like ORM: Active Record, relations, шифрование полей, трёхуровневое envelope-шифрование (MEK → TEK → EEK), schema sync, транзакции, миграции и CLI. Не зависит от NestJS. |
| [`@ycforge/orm-security-providers`](packages/orm-security-providers/README.md) | Локальные провайдеры envelope-шифрования: raw-MEK, AES-256-GCM, HMAC-SHA256. Не замена KMS/HSM.                                                              |
| [`@ycforge/ydb-orm-nestjs`](packages/ydb-orm-nestjs/README.md)           | NestJS-интеграция: `YdbOrmModule`, `YdbCoreModule`, DI-токены, `InjectRepository` и scoped `YdbEncryptionManager`.                                                  |
| [`@ycforge/eslint-plugin-ydb-orm`](packages/eslint-plugin-ydb-orm/README.md) | ESLint 9 flat-config правила для декораторов, SQL-API, шифрования и topics (`configs.recommended`, 12 правил).                                                   |

## Установка

```bash
# только ядро
yarn add @ycforge/ydb-orm

# ядро + NestJS-интеграция
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn add @nestjs/common @nestjs/core reflect-metadata rxjs
# envelope-шифрование: локальные провайдеры (dev/self-managed)
yarn add @ycforge/ydb-orm @ycforge/orm-security-providers
# опционально:
yarn add class-validator
```

Envelope-шифрование включается явной опцией `encryption` и не меняет поведение
существующих приложений: без неё работает прежний Legacy-режим.

NestJS-пакет **не реэкспортирует** ядро: сущности, декораторы, репозитории,
транзакции и топики импортируются из `@ycforge/ydb-orm`, а модули и DI — из
`@ycforge/ydb-orm-nestjs`.

> **Переход на 2.0.0.** Подпуть `@ycforge/ydb-orm/nest` удалён без shim.
> Пошаговая инструкция: [MIGRATION.md](packages/ydb-orm-nestjs/MIGRATION.md).

## Документация

- [Ядро: полное руководство](packages/ydb-orm/README.md) и [EN](packages/ydb-orm/README_EN.md)
- [Провайдеры безопасности](packages/orm-security-providers/README.md) и [EN](packages/orm-security-providers/README_EN.md)
- [NestJS-интеграция](packages/ydb-orm-nestjs/README.md) и [EN](packages/ydb-orm-nestjs/README_EN.md)
- [ESLint-плагин](packages/eslint-plugin-ydb-orm/README.md) и [EN](packages/eslint-plugin-ydb-orm/README_EN.md)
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
yarn test:package      # CJS-мосты, pack-манифесты, consumer type-check, smoke ESLint-плагина
yarn examples:build
yarn lint
yarn format
```

Пакетный менеджер — Yarn 4.19.0 (`nodeLinker: node-modules`), коммитится через
`packageManager`. Все четыре пакета публикуются с одним тегом `vX.Y.Z` в порядке
зависимостей: ядро → `@ycforge/orm-security-providers` → NestJS-интеграция → ESLint-плагин.

## Лицензия

MIT — см. [LICENSE](LICENSE).
