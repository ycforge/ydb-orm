# @ycforge/orm-security-providers

[![npm (scoped)](https://img.shields.io/npm/v/@ycforge/orm-security-providers)](https://www.npmjs.com/package/@ycforge/orm-security-providers)
[![NPM](https://img.shields.io/npm/l/@ycforge/orm-security-providers)](./LICENSE)

Локальные реализации провайдеров envelope-шифрования для
[`@ycforge/ydb-orm`](https://www.npmjs.com/package/@ycforge/ydb-orm):
raw-MEK master-провайдер, AES-256-GCM data-провайдер и HMAC-SHA256
blind-index-провайдер.

Пакет реализует **алгоритм-независимые контракты** ядра
(`YdbMasterKeyProvider`, `YdbDataCryptoProvider`, `YdbEnvelopeBlindIndexProvider`)
на встроенном `node:crypto` и не добавляет внешних runtime-зависимостей.

> ## ⚠️ Это не KMS и не продакшен-крипто-граница
>
> Провайдеры держат сырой ключевой материал **в памяти процесса**. Нет HSM/KMS
> изоляции, удалённого аудита, политики доступа к ключам и автоматического
> жизненного цикла версий. Конструктор master-провайдера печатает заметное
> одноразовое предупреждение именно для того, чтобы такой сценарий нельзя было
> принять за продакшен-защиту.
>
> Используйте пакет для локальной разработки, тестов, CI и явно
> самоуправляемых инсталляций. Для продакшена реализуйте те же интерфейсы поверх
> Yandex KMS, Vault/OpenBao Transit или HSM — контракты ядра для этого и
> сделаны.

---

## Установка

```bash
yarn add @ycforge/ydb-orm @ycforge/orm-security-providers
```

`@ycforge/ydb-orm` — peer-зависимость: пакет использует только публичный API
ядра (`YdbEncryptionProviderError`, типы контрактов и провайдерские интерфейсы).

Требования: Node.js ≥ 22.18, ESM.

## Быстрый старт

```ts
import { randomBytes } from 'node:crypto';
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';

const stack = createLocalEnvelopeStack({
  // 32 байта каждый; в реальном приложении берите их из секрет-хранилища.
  masterKey: new Uint8Array(randomBytes(32)),
  hmacKey: new Uint8Array(randomBytes(32)),
  providerPrefix: 'acme.local',
});

console.log(stack.providerIds);
// {
//   master: 'acme.local.raw-master:v1',
//   data: 'acme.local.aes-gcm:v1',
//   blindIndex: 'acme.local.hmac:v1',
// }
```

Дальше набор подключается к конфигурации ORM как обычные провайдеры
(см. раздел «Конфигурация ORM» ниже):

```ts
import type { YdbEncryptionOptions } from '@ycforge/ydb-orm';

const encryption: YdbEncryptionOptions = {
  mode: 'full',
  master: { readProviders: [stack.master], writeProvider: stack.master },
  data: { readProviders: [stack.data], writeProvider: stack.data },
  blindIndex: {
    readProviders: [stack.blindIndex],
    writeProvider: stack.blindIndex,
  },
};
```

## Провайдеры и стабильные ID

| Класс                           | Роль        | `providerId` по умолчанию        | `keyFormatId`             |
| ------------------------------- | ----------- | -------------------------------- | ------------------------- |
| `LocalRawMasterKeyProvider`     | MEK         | `<prefix>.raw-master:v1`         | —                         |
| `LocalAesGcmDataCryptoProvider` | TEK/EEK/data | `<prefix>.aes-gcm:v1`           | `ycforge.raw-aes-256:v1`  |
| `LocalHmacBlindIndexProvider`   | blind index | `<prefix>.hmac:v1`               | —                         |

`<prefix>` по умолчанию — `ycforge.local` (`DEFAULT_LOCAL_PROVIDER_PREFIX`).
ID попадают в конверты и строки ключевых таблиц, поэтому они **стабильны**:
одинаковый префикс в разных процессах даёт одинаковые ссылки. Формат ID
соответствует требованию ядра `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`.

`providerPrefix` должен быть уникальным для конфигурации: два разных инстанса
с одинаковым ID в одном реестре ядро отвергнет при bootstrap.

## Форматы ключей

Все локальные ключи — **сырые 32 байта** (`Uint8Array`):

- `LocalRawMasterKeyProvider` — MEK;
- `LocalAesGcmDataCryptoProvider.generateKey()` — TEK/EEK;
- `LocalHmacBlindIndexProvider` — независимый HMAC-секрет.

Храните их в base64/hex в секрет-хранилище и декодируйте в `Uint8Array`
(ровно 32 байта — иначе конструктор бросает
`CRYPTO_INVALID_KEY_REFERENCE`). Провайдеры **копируют** ключ при
конструировании: исходный буфер можно занулить после создания провайдера.

`keyFormatId = 'ycforge.raw-aes-256:v1'` описывает интерпретацию байтов
ключевого материала. Провайдер отказывается упаковывать EEK другого формата
(`CRYPTO_INVALID_KEY_REFERENCE`); смена формата требует новой генерации ключей
(ротации TEK/EEK), а не переинтерпретации старых байтов. `keyFormatId` —
непрозрачные операторские метаданные, а не ID провайдера: допускается любой
непустой строковый формат (например, `acme/aes-256:v1`) длиной до 128 символов
без управляющих символов и не состоящий только из пробелов. Значение по
умолчанию применяется только если опция не задана; явные `null`/не-строки
отклоняются при конструировании.

## Шифрование и раскладка

`LocalAesGcmDataCryptoProvider` использует AES-256-GCM с 96-битным случайным IV
и 128-битным тегом. Любое запечатанное значение имеет вид:

```text
iv(12) || ciphertext || tag(16)
```

AAD — каноническая привязка ядра (`ydb-orm:enc:v1`, формат конверта, режим,
сущность/таблица, полный PK, поле, ссылка на ключ, tenant, дополнительный
пользовательский AAD). Она передаётся в GCM как associated data:

- расхождение AAD, повреждение шифротекста/тега, чужой ключ — всегда
  `CRYPTO_AUTHENTICATION_FAILED`, без частичного или «пустого» открытого текста;
- на каждое шифрование берётся новый случайный 96-битный IV, поэтому
  совпадение шифротекста для одинакового plaintext маловероятно (граница дней
  рождения по пространству IV), но не исключено;
- ill-formed строки (непарные UTF-16 суррогаты) отклоняются, а не заменяются
  на U+FFFD: иначе разные AAD/значения схлопнулись бы в одинаковые байты;
- ключ неверной длины — `CRYPTO_INVALID_KEY_REFERENCE` до любой криптографии.

`LocalRawMasterKeyProvider` использует ту же схему для wrap/unwrap TEK и
MEK-обёрнутых EEK: `wrapKey` возвращает **точную** ссылку
`{ providerId, mekId, mekVersion }`, `unwrapKey` принимает только её.
Неизвестный MEK/версия — `CRYPTO_KEY_NOT_FOUND`, чужой провайдер —
`CRYPTO_INVALID_KEY_REFERENCE`. Отката на «текущую» версию нет.

## Blind index

`LocalHmacBlindIndexProvider.hash(plaintext, context)` считает HMAC-SHA256 по
preimage с префиксами длин (`u32be`):

```text
"ycforge.hmac-blind-index:v1" || entityName || tableName || fieldName || plaintext
```

- детерминирован: одинаковые значение и контекст всегда дают одинаковый
  индекс;
- разделение доменов по сущности/таблице/полю: одно и то же значение в разных
  полях не коррелирует;
- **не** зависит от PK строки: поиск по равенству работает без знания PK;
- формат по умолчанию — unpadded base64url (43 символа), опционально `hex`;
- tenant-домен добавляет ядро ORM; секрет не должен выводиться из MEK/TEK/EEK.

## Конфигурация ORM

Провайдеры подключаются в `YdbEncryptionOptions` (standalone
`configureEntities`/NestJS `forRootAsync`) в роли `master`, `data` и
`blindIndex`. Режимы (`legacy`/`full`/`per-tenant`/`per-entity`), tenant-привязки,
ключевые таблицы, ротации и CLI полностью описаны в README
`@ycforge/ydb-orm`. Пакет не добавляет собственных режимов или обязательных
настроек.

Особенности локального стека:

- `full`: MEK → TEK → EEK → данные; TEK упаковывается MEK-провайдером, EEK —
  data-провайдером.
- `per-tenant`: MEK → TEK → данные (EEK нет).
- `per-entity`: MEK → EEK → данные (EEK упаковывается напрямую в MEK).
- Миграция провайдера требует регистрации старого и нового провайдера и
  ротации ключей/перевёртывания данных: формат и идентификаторы должны
  совпадать при чтении.

## Безопасность

- Ключи и открытый текст **никогда** не попадают в сообщения ошибок, `context`
  ошибок и логи: `context` содержит только публичные метаданные (ID
  провайдера, длины, версии).
- Провайдеры не пишут ключи/шифротекст в файлы и не кешируют их.
- Временные буферы (открытый текст поля, распакованный ключ) зануляются
  best-effort после использования.
- Одноразовое предупреждение при создании master-провайдера обязательно;
  тесты могут перехватить его через `onWarning`, чтобы не шуметь в выводе.
- Компрометация процесса = компрометация ключей: MEK и HMAC-секрет находятся в
  памяти. Ограничьте доступ к процессу, не пишите ключи в env-файлы,
  попадающие в git.

## Ограничения

- Нет KMS/HSM-изоляции, удалённого аудита и политики доступа к ключам.
- Нет автоматического жизненного цикла версий MEK: один инстанс держит ровно
  одну версию, а реестр ядра запрещает один `providerId` для двух разных
  инстансов. Поэтому версии публикуются под разными стабильными ID (например,
  `acme.local.raw-master:v1` и `acme.local.raw-master:v2`), и старый инстанс
  остаётся зарегистрированным, пока существуют обёрнутые им TEK/EEK.
- Нет ротации HMAC-секрета «на лету»: для смены секрета нужен новый
  `providerId` и переиндексация.
- `generateWrappedKey` (HSM-style) не реализован намеренно: ядро генерирует
  материал через data-провайдер и вызывает `wrapKey`.

## API

```ts
import {
  LocalRawMasterKeyProvider,
  LocalAesGcmDataCryptoProvider,
  LocalHmacBlindIndexProvider,
  createLocalEnvelopeStack,
  createLocalEncryptionStack, // алиас из плана реализации
  DEFAULT_LOCAL_KEY_FORMAT_ID,
  DEFAULT_LOCAL_PROVIDER_PREFIX,
  LOCAL_RAW_MASTER_ALGORITHM_ID,
  LOCAL_AES_GCM_ALGORITHM_ID,
  LOCAL_BLIND_INDEX_DOMAIN,
} from '@ycforge/orm-security-providers';
```

- `new LocalRawMasterKeyProvider({ providerId, mekId, mekVersion?, key, onWarning? })`
- `new LocalAesGcmDataCryptoProvider({ providerId, keyFormatId? })`
- `new LocalHmacBlindIndexProvider({ providerId, secret, encoding? })`
- `createLocalEnvelopeStack({ masterKey, hmacKey, providerPrefix?, mekId?, mekVersion?, dataKeyFormatId?, blindIndexEncoding?, onWarning? })`

## Примеры

`examples/01-local-stack` показывает полную цепочку MEK → TEK → EEK → данные с
каноническими привязками ядра и blind index. См.
[examples/README.md](./examples/README.md).

## Лицензия

MIT — см. [LICENSE](./LICENSE).
