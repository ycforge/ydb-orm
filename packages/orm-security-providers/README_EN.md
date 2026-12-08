# @ycforge/orm-security-providers

[![npm (scoped)](https://img.shields.io/npm/v/@ycforge/orm-security-providers)](https://www.npmjs.com/package/@ycforge/orm-security-providers)
[![NPM](https://img.shields.io/npm/l/@ycforge/orm-security-providers)](./LICENSE)

Local envelope-encryption providers for
[`@ycforge/ydb-orm`](https://www.npmjs.com/package/@ycforge/ydb-orm): a raw-MEK
master provider, an AES-256-GCM data crypto provider and an HMAC-SHA256
blind-index provider.

The package implements the core's **algorithm-agnostic contracts**
(`YdbMasterKeyProvider`, `YdbDataCryptoProvider`, `YdbEnvelopeBlindIndexProvider`)
on top of the built-in `node:crypto` and adds no external runtime dependencies.

> ## ⚠️ This is not a KMS and not a production crypto boundary
>
> The providers keep raw key material **in process memory**. There is no HSM/KMS
> isolation, remote audit trail, key-access policy or automatic key-version
> lifecycle. The master provider prints a loud one-time warning on construction
> exactly so that such a deployment cannot be mistaken for production-grade key
> protection.
>
> Use this package for local development, tests, CI and explicitly self-managed
> installations. For production, implement the same interfaces on top of Yandex
> KMS, Vault/OpenBao Transit or an HSM — the core contracts are designed for
> that.

---

## Installation

```bash
yarn add @ycforge/ydb-orm @ycforge/orm-security-providers
```

`@ycforge/ydb-orm` is a peer dependency: the package uses only the public core
API (contract types, provider interfaces and `YdbEncryptionProviderError`).

Requirements: Node.js ≥ 22.18, ESM.

## Quick start

```ts
import { randomBytes } from 'node:crypto';
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';

const stack = createLocalEnvelopeStack({
  // 32 bytes each; a real application reads them from a secret store.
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

Wire the stack into the ORM configuration like any other providers:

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

## Providers and stable IDs

| Class                           | Role         | Default `providerId`      | `keyFormatId`            |
| ------------------------------- | ------------ | ------------------------- | ------------------------ |
| `LocalRawMasterKeyProvider`     | MEK          | `<prefix>.raw-master:v1`  | —                        |
| `LocalAesGcmDataCryptoProvider` | TEK/EEK/data | `<prefix>.aes-gcm:v1`     | `ycforge.raw-aes-256:v1` |
| `LocalHmacBlindIndexProvider`   | blind index  | `<prefix>.hmac:v1`        | —                        |

`<prefix>` defaults to `ycforge.local` (`DEFAULT_LOCAL_PROVIDER_PREFIX`). IDs are
persisted in envelopes and key rows, so they are **stable**: the same prefix in
different processes yields the same references. The shape follows the core
requirement `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`.

`providerPrefix` must be unique per configuration: two different instances with
the same ID in one registry are rejected by the core at bootstrap.

## Key formats

Every local key is **32 raw bytes** (`Uint8Array`):

- `LocalRawMasterKeyProvider` — the MEK;
- `LocalAesGcmDataCryptoProvider.generateKey()` — TEK/EEK material;
- `LocalHmacBlindIndexProvider` — an independent HMAC secret.

Store them base64/hex-encoded in a secret store and decode to `Uint8Array`
(exactly 32 bytes — otherwise the constructor throws
`CRYPTO_INVALID_KEY_REFERENCE`). Providers **copy** the key at construction, so
the caller may zeroize its own buffer afterwards.

`keyFormatId = 'ycforge.raw-aes-256:v1'` describes the interpretation of the
plaintext key bytes. The provider refuses to wrap an EEK declared in another
format (`CRYPTO_INVALID_KEY_REFERENCE`); changing the format requires a new key
generation (TEK/EEK rotation), never a reinterpretation of old bytes.
`keyFormatId` is opaque operator metadata, not a provider ID: any non-empty
string format is accepted (for example `acme/aes-256:v1`), bounded to 128
characters, without control characters and not whitespace-only. The default
applies only when the option is omitted; explicit `null` or non-string values
are rejected at construction.

## Encryption and layout

`LocalAesGcmDataCryptoProvider` uses AES-256-GCM with a random 96-bit IV and a
128-bit tag. Every sealed value has the layout:

```text
iv(12) || ciphertext || tag(16)
```

The AAD is the core's canonical binding (`ydb-orm:enc:v1`, envelope format, mode,
entity/table, full PK, field, key reference, tenant, supplementary user AAD). It
is passed to GCM as associated data:

- AAD mismatch, ciphertext/tag corruption or a foreign key always fail with
  `CRYPTO_AUTHENTICATION_FAILED` — never partial or empty plaintext;
- a fresh random 96-bit IV per encryption makes a repeated ciphertext for the
  same plaintext improbable (birthday bound over the IV space), not impossible;
- ill-formed strings (unpaired UTF-16 surrogates) are rejected instead of being
  replaced by U+FFFD, which would collapse distinct AAD/values onto equal bytes;
- key material of the wrong length fails `CRYPTO_INVALID_KEY_REFERENCE` before
  any crypto runs.

`LocalRawMasterKeyProvider` seals TEK material (and `per-entity` EEKs) with the
same scheme: `wrapKey` returns the **exact** `{ providerId, mekId, mekVersion }`
reference and `unwrapKey` accepts only that reference. An unknown MEK/version is
`CRYPTO_KEY_NOT_FOUND`; a foreign provider is `CRYPTO_INVALID_KEY_REFERENCE`.
There is no fallback to a "current" version.

## Blind index

`LocalHmacBlindIndexProvider.hash(plaintext, context)` computes HMAC-SHA256 over
a length-prefixed (`u32be`) preimage:

```text
"ycforge.hmac-blind-index:v1" || entityName || tableName || fieldName || plaintext
```

- deterministic: the same value and context always produce the same index;
- domain-separated by entity/table/field, so one value in different fields does
  not correlate;
- **independent of the row PK**, so equality search works without knowing it;
- output defaults to unpadded base64url (43 chars), optionally `hex`;
- tenant domain separation is owned by the core ORM; the secret must not be
  derived from MEK/TEK/EEK material.

## ORM configuration

The providers are registered in `YdbEncryptionOptions` (standalone
`configureEntities` / NestJS `forRootAsync`) as `master`, `data` and
`blindIndex`. Modes (`legacy`/`full`/`per-tenant`/`per-entity`), tenant bindings,
key tables, rotation and CLI are fully documented in the `@ycforge/ydb-orm`
README. This package adds no modes or mandatory settings.

Local-stack specifics:

- `full`: MEK → TEK → EEK → data; the TEK is wrapped by the master provider and
  the EEK by the data provider.
- `per-tenant`: MEK → TEK → data (no EEK).
- `per-entity`: MEK → EEK → data (the EEK is wrapped directly by the MEK).
- A provider migration requires registering the old and new provider and
  rotating keys/re-wrapping data: formats and IDs must match on read.

## Security notes

- Keys and plaintext **never** appear in error messages, error `context` or logs:
  `context` carries only public metadata (provider ID, lengths, versions).
- Providers write no key material or ciphertext to disk and cache nothing.
- Transient buffers (field plaintext, unwrapped key) are zeroized on a
  best-effort basis after use.
- The one-time warning on master-provider construction is mandatory; tests can
  capture it through `onWarning` to keep the output quiet.
- A compromised process means compromised keys: the MEK and HMAC secret live in
  memory. Restrict process access and never commit key material or `.env` files.

## Limitations

- No KMS/HSM isolation, remote audit or key-access policy.
- No automatic MEK version lifecycle: one instance holds exactly one version, and
  the core registry rejects one `providerId` for two different instances.
  Publish versions under distinct stable IDs (for example
  `acme.local.raw-master:v1` and `acme.local.raw-master:v2`) and keep the old
  instance registered while TEK/EEK wrapped by it still exist.
- No online HMAC-secret rotation: changing the secret requires a new
  `providerId` and re-indexing.
- `generateWrappedKey` (HSM-style) is intentionally absent: the core generates
  material through the data provider and calls `wrapKey`.

## API

```ts
import {
  LocalRawMasterKeyProvider,
  LocalAesGcmDataCryptoProvider,
  LocalHmacBlindIndexProvider,
  createLocalEnvelopeStack,
  createLocalEncryptionStack, // plan-era alias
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

## Examples

`examples/01-local-stack` demonstrates the full MEK → TEK → EEK → data chain with
the core's canonical bindings plus a blind index. See
[examples/README.md](./examples/README.md) (Russian).

## License

MIT — see [LICENSE](./LICENSE).
