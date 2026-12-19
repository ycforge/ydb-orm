# Примеры @ycforge/orm-security-providers

Небольшие самодостаточные примеры локальных провайдеров envelope-шифрования.

## Запуск

Root-команда собирает пакеты и компилирует примеры:

```bash
yarn install
yarn examples:build
node packages/orm-security-providers/dist-examples/examples/01-local-stack/main.js
```

Если запускаете из каталога пакета, сначала соберите зависимости:

```bash
cd ../.. && yarn build
cd packages/orm-security-providers
yarn examples:build
node dist-examples/examples/01-local-stack/main.js
```

## 01-local-stack

Показывает:

- создание согласованного набора провайдеров `createLocalEnvelopeStack`;
- упаковку TEK в MEK и EEK в TEK с каноническими AAD-привязками
  (`encodeTekWrapBinding`, `encodeEekWrapBinding`);
- шифрование/дешифрование поля с привязкой `encodeFieldBinding`;
- вычисление blind index.

Ключи читаются из env (`YDB_ORM_MASTER_KEY`, `YDB_ORM_HMAC_KEY` — base64 от
32 байт). Если переменные не заданы, пример генерирует временные ключи и
предупреждает об этом.

Пример не подключается к YDB: он показывает только криптографический слой.
Полная интеграция с ORM (ключевые таблицы, schema sync, CLI) описана в
README пакета `@ycforge/ydb-orm`.
