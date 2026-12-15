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

Terminus health checks (`@nestjs/terminus`) are installed separately — the
package does not depend on Terminus and does not list it in
`dependencies`/`peerDependencies`:

```bash
yarn add @nestjs/terminus@^11   # Terminus 11: Nest 10/11
# or
yarn add @nestjs/terminus@^12   # Terminus 12: Nest 11+
```

Terminus 11 supports Nest 10 and 11; Terminus 12 requires Nest 11+ and Node
`^22.12`/`>=24`. Terminus 10 is **not supported**: it ignores the `status` of a
fulfilled result and would report a down check as healthy. The repository
example and type test are pinned to `12.2.0`.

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

## Table prefix

Set `prefix` in the `YdbModuleOptions` object returned by
`useFactory`/`useClass`/`useExisting` (it is not a field of
`YdbModuleAsyncOptions`): every entity table (unless it declares
`@YdbEntity(..., { ignoreGlobalPrefix: true })`), M:N join tables, migration
bookkeeping and envelope internal tables are addressed as `prefix + logicalName`.
Allowed characters are ASCII letters, digits and underscores; `undefined`
disables prefixing and an explicit empty string fails bootstrap with
`INVALID_TABLE_PREFIX`. Entity/table namespace collisions are validated at
bootstrap even with `sync: false`, and two active configurations with different
names sharing the same non-empty prefix log a warning. Named and prefixed
default configurations get isolated ORM scopes released on shutdown.

## Envelope encryption

The Nest package contains no cryptography: it registers the scoped
`YdbEncryptionManager`, DI tokens and lifecycle. Provider contracts, modes and
key storage are described in the
[core guide](../ydb-orm/README_EN.md#envelope-encryption-mek--tek--eek); local
providers live in
[`@ycforge/orm-security-providers`](../orm-security-providers/README_EN.md).

```ts
import { Module } from '@nestjs/common';
import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';
import type { YdbEncryptionOptions } from '@ycforge/ydb-orm';
import { YdbCoreModule, YdbOrmModule } from '@ycforge/ydb-orm-nestjs';

// 32 bytes each; in a real application load them from a secret store.
const stack = createLocalEnvelopeStack({
  masterKey,
  hmacKey,
  providerPrefix: 'acme.local',
});

const encryption: YdbEncryptionOptions = {
  mode: 'per-tenant',
  master: { readProviders: [stack.master], writeProvider: stack.master },
  data: { readProviders: [stack.data], writeProvider: stack.data },
  blindIndex: {
    readProviders: [stack.blindIndex],
    writeProvider: stack.blindIndex,
  },
};

@Module({
  imports: [
    YdbCoreModule.forRootAsync({
      useFactory: () => ({
        endpoint: process.env.YDB_ENDPOINT!,
        auth,
        sync: true, // dev only
        encryption,
      }),
    }),
    YdbOrmModule.forFeature([Organization, Order]),
  ],
})
export class AppModule {}
```

Validation happens in two phases:

- **Before the driver is created** the connection options are validated: `mode`
  presence, Legacy-provider coexistence (`encryptionProvider` vs
  `encryption.legacy`), `readFallback` without a provider, and registry
  construction (stable IDs, `keyFormatId`, write ∈ read).
- **During `YdbOrmModule.forFeature([...])`** each entity's effective
  configuration is resolved: mode, exactly one tenant binding and the
  provider-ID subset. This runs after the driver exists but before the
  repository becomes usable; a failure rolls back the entity binding and
  triggers cleanup (runtime → driver).
- **Physical name collisions within one configuration** are checked by the
  expected-schema builder — during `sync`, `encryption:init`,
  `migration:generate` and `schema:verify`. A `keysTable` collision between two
  keyspaces fails with `ENCRYPTION_MODE_INVALID` naming both owners, while a
  job/audit table matching an entity table names only the table. The check is
  **not cross-configuration**: two named configurations sharing the default
  `ydb_encryption_jobs`/`ydb_encryption_audit` are not rejected by the builder,
  and `ensureTable` silently accepts the existing table — so configure distinct
  names (see “Multiple configurations”).

### Injecting the manager

The manager type comes from the core; the decorator comes from the Nest package:

```ts
import { Injectable } from '@nestjs/common';
import type { YdbEncryptionManager } from '@ycforge/ydb-orm';
import { InjectEncryptionManager } from '@ycforge/ydb-orm-nestjs';

@Injectable()
export class EncryptionAdminService {
  constructor(
    @InjectEncryptionManager()
    private readonly manager: YdbEncryptionManager | undefined,
  ) {}

  async report() {
    if (!this.manager) return { mode: 'legacy' as const };
    await this.manager.init({ dryRun: true });
    return this.manager.status();
  }
}
```

- A Legacy configuration (no `encryption` or `mode: 'legacy'`) resolves the
  token to `undefined`: there is no key hierarchy, and bootstrap does not fail.
- The manager is also available through `getEncryptionManagerToken(name)`; the
  core additionally exposes `getEncryptionManager(scope)`.
- `init()`, `status()` and `verify()` are idempotent; `status`/`verify` only
  read the database.

### Rotation and strategies

`rotateTek`, `rewrapMek`, `rotateEek` and `moveTenant` only register a job and
return a `YdbEncryptionJobHandle`; execution starts with `handle.run()`. Row
rewriting is performed by the stock `YdbEncryptionRotationStrategies` shipped
with the release and used by the manager (and CLI) by default.

`YDB_ENCRYPTION_STRATEGIES` (or `getEncryptionStrategiesToken(name)`) is the
replacement point for a custom implementation, for example a wrapper over a
corporate job runner:

```ts
import { Module } from '@nestjs/common';
import type { YdbEncryptionRotationStrategies } from '@ycforge/ydb-orm';
import { getEncryptionStrategiesToken } from '@ycforge/ydb-orm-nestjs';

@Module({
  providers: [
    {
      provide: getEncryptionStrategiesToken(),
      useValue: strategies satisfies YdbEncryptionRotationStrategies,
    },
  ],
  exports: [getEncryptionStrategiesToken()],
})
export class EncryptionStrategiesModule {}
```

Import the module in `YdbCoreModule.forRootAsync({ imports: [...] })` only when
you actually need a custom implementation. `YDB_ENCRYPTION_STRATEGIES` is a thin
DI slot; it does not re-export the core cryptographic API.

### Multiple configurations

Named configurations isolate **runtime state**: their own provider instances,
registry, key cache, ORM scope and manager. Physical table names are **shared by
default** — `ydb_encryption_jobs`, `ydb_encryption_audit` and
`${tenantName}_tenant_keys` — so two configurations in one database must set
different `jobs.tableName`, `audit.tableName` and `keysTable` (or use different
tenant names). Otherwise they read and lock the same key/job rows even though
their registries and caches are independent.

```ts
YdbCoreModule.forRootAsync({ useFactory: () => defaultOptions });
YdbCoreModule.forRootAsync({
  name: 'reporting',
  useFactory: () => reportingOptions,
});

@Injectable()
class ReportingAdmin {
  constructor(
    @InjectEncryptionManager('reporting')
    readonly manager: YdbEncryptionManager,
  ) {}
}
```

```ts
YdbCoreModule.forRootAsync({
  name: 'reporting',
  useFactory: () => ({
    ...reportingOptions,
    encryption: {
      ...reportingEncryption,
      jobs: { tableName: 'reporting_encryption_jobs' },
      audit: { tableName: 'reporting_encryption_audit' },
    },
  }),
});
```

Keyspace tables are declared on the tenant descriptor
(`@YdbTenantEntity({ keysTable })` or
`@YdbExtendedTenant(name, { keysTable })`).

An entity belongs to exactly one active configuration; registering it in a
second one fails bootstrap. The manager is bound to its `YdbOrmScope`: after the
scope is reconfigured, an old instance becomes stale and fails instead of using
a foreign executor.

### Lifecycle

On shutdown (and on a bootstrap failure after the driver was created) cleanup
runs in this order: `encryptionRuntime.dispose()` (key-cache zeroization,
registry/config cache clearing) → topics close → owned driver close → ORM scope
release → configuration name claim release. No job scheduler is started: a job
runs only through an explicit `run()`.

## Health checks (Terminus)

`YdbHealthIndicator` executes `SELECT 1;` through the configuration's
`YdbExecutor` and returns a plain object structurally compatible with the
Terminus `HealthIndicatorResult`. There is no runtime dependency on
`@nestjs/terminus`: the indicator works with Terminus **11+** directly.

Terminus 11+ is required (Terminus 11 also supports Nest 10). Terminus 10 is
not supported: it ignores the `status` of a fulfilled result and would report
a down database as `ok`.

```ts
import { Controller, Get } from '@nestjs/common';
import { HealthCheck, HealthCheckService } from '@nestjs/terminus';
import { YdbHealthIndicator } from '@ycforge/ydb-orm-nestjs';

@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly ydb: YdbHealthIndicator,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    // Pass a function, not a ready Promise.
    return this.health.check([() => this.ydb.pingCheck('ydb')]);
  }
}
```

`HealthCheckService.check()` throws `ServiceUnavailableException` on an `error`
aggregate (`@HealthCheck()` maps it to 503) — that is Terminus behavior, not
the indicator's. `pingCheck()` itself always resolves
`{ ydb: { status: 'down', message, code? } }` on a database problem and never
throws: only argument validation errors are thrown (empty `key`, non-numeric or
non-positive `timeout`, empty `connection`).

- The default configuration's indicator is available under the
  `YdbHealthIndicator` class token; named configurations (#199) use
  `getHealthIndicatorToken(name)`.
- `pingCheck(key, { connection, timeout })`: `connection` pings another
  configuration through `ModuleRef`; `timeout` is a hard deadline (default
  1000 ms) and aborts the query via `AbortSignal`.
- The result contains `responseTime` (ms) and, on an SDK error, a numeric
  `code`.
- For Nest-free unit tests construct the indicator directly:
  `new YdbHealthIndicator(executor)`.

## Topics consumers

Declarative topic consumers: a provider class is decorated with
`@YdbTopicConsumer`, a method with `@OnTopicMessage` / `@OnTopicBatch`. Pass the
classes to `YdbTopicsModule.forFeature([...])`; each class MUST also be a
provider of its module (the feature module does not create duplicate instances).

```ts
import { Injectable, Module } from '@nestjs/common';
import {
  OnTopicMessage,
  YdbTopicConsumer,
  YdbTopicsModule,
} from '@ycforge/ydb-orm-nestjs';
import type { YdbConsumedMessage } from '@ycforge/ydb-orm';
import {
  notificationTopic,
  type NotificationPayload,
} from './notification.topic.js';

@Injectable()
@YdbTopicConsumer(notificationTopic, { consumer: 'notifications-worker' })
export class NotificationsConsumer {
  @OnTopicMessage(notificationTopic)
  async onMessage(
    msg: YdbConsumedMessage<NotificationPayload>,
  ): Promise<void> {}
}

@Module({
  imports: [YdbTopicsModule.forFeature([NotificationsConsumer])],
  providers: [NotificationsConsumer],
})
export class TopicsModule {}
```

- `@YdbTopicConsumer(topicOrTopics, options)` — one topic or an array
  (`YdbTopicDefinition`/raw path; definitions and strings cannot be mixed):
  `raw: true` — raw mode (`Uint8Array`); `consumer` defaults to the class name;
  `connection` selects another configuration (#199); `manualRegistration`
  disables auto-start; `batchSize`/`waitMs` define the read window; `critical`
  marks the consumer as readiness-critical; `restart` configures the restart
  policy (below).
- `@OnTopicMessage(topic)` — single delivery (always `batchSize: 1`);
  `@OnTopicBatch(topic, { batchSize, waitMs })` — batch delivery. In
  multi-topic mode the argument is required and selects the topic (a raw path
  string is allowed in raw mode). Every topic has exactly one handler;
  a duplicate, a foreign topic or a topic without a handler is a deterministic
  bootstrap error. `idle` (`@OnTopicEvent('idle')`) fires once per empty read
  window.
- `YdbTopicConsumerHost` — the `WorkerHost` analogue: implement `process()`
  instead of `@OnTopicMessage`; in multi-topic mode `process()` serves every
  topic of the consumer. Hooks `onStarted`/`onIdle`/`onError`/`onStop` are
  optional.
- `@YdbTopicEventsListener()` + `@OnTopicEvent('consumer-started' |
'consumer-stopped' | 'consumer-failed')` — connection-level events of all
  consumers of the configuration. A consumer class may listen to
  `started`/`idle`/`error`/`stop`.

### Several topics per consumer (#303)

One logical consumer (connection + `consumer`) may read N topics. Offsets stay
per topic/partition and the consumer name is shared. Each topic has its own
reader, so handlers are selected by topic:

```ts
@YdbTopicConsumer([ordersTopic, refundsTopic], { consumer: 'billing-worker' })
export class BillingConsumer {
  @OnTopicMessage(ordersTopic)
  async onOrder(msg: YdbConsumedMessage<OrderEvent>): Promise<void> {}

  @OnTopicMessage(refundsTopic)
  async onRefund(msg: YdbConsumedMessage<RefundEvent>): Promise<void> {}
}
```

The manager aggregates by logical consumer: `stats()` returns one entry with
counters summed across topics and per-topic `topics[]` details; `healthSummary()`
counts the consumer once; `start(name)`/`stop(name)` start/stop every topic.
`handles()` returns a `YdbConsumerGroupHandle` — structurally compatible with the
old `YdbConsumerHandle` (`started`/`done`/`stop`/`stats`) — and the per-topic
handles are exposed in `group.handles` (topic path → `YdbConsumerHandle`).
Single-topic consumers keep the previous shape and behaviour.

`stats()` returns one entry per **logical** consumer, including consumers that
have not started yet (among them `manualRegistration` ones), which report
`state: 'idle'`. Each entry carries `topicPaths`, `topics[]` (per-topic state and
counters), `state`, `critical`, `attempts`, `nextRetryAt`, `lastFailure` and the
aggregated counters in `stats`.

### Restart policy (#303)

By default a consumer is restarted after a terminal failure with exponential
backoff and jitter:

```ts
@YdbTopicConsumer(eventsTopic, {
  consumer: 'events-worker',
  critical: true,
  restart: {
    maxAttempts: 10,      // default 5; 0 disables restarts
    backoffMs: 250,       // default 500
    maxBackoffMs: 20_000, // default 30_000
    resetAfterMs: 30_000, // default 60_000
  },
})
export class EventsConsumer {}
```

Formula: `base = min(maxBackoffMs, backoffMs * 2^(attempts-1))`,
`delay = round(base/2 + random * base/2)` — between 50% and 100% of the base.
With the defaults that is 250–500, 500–1000, 1000–2000, 2000–4000, 4000–8000 ms.
`restart: false` equals `maxAttempts: 0`.

States: `idle → starting → running`; on failure `restarting` (a retry timer is
armed) or `failed` once `maxAttempts` is exhausted (circuit breaker);
`stop`/shutdown → `stopping → stopped`. `stats()` and `healthSummary()` expose
`attempts`, `nextRetryAt` and `lastFailure`; `restarting` is transient and never
flaps readiness. `resetAfterMs` of a stable run resets the attempt counter. An
open circuit breaker is closed only by a manual `manager.start(name)` (which
resets the counter). Timers are cancelled by `stop()` and on shutdown — nothing
restarts after a stop. Only the failed topic is restarted; the others keep
reading. The policy covers plain, batch and transactional consumers, and a
#304 DLQ fail-closed failure is an ordinary terminal failure for it.

### Readiness (#303)

`healthSummary()` is the single readiness source: `running`, `starting`,
`restarting`, `failed`, `stopped`, `criticalDown` and `details` (name, state,
`attempts`, `nextRetryAt`, `lastFailure`). `criticalDown` counts **critical**
consumers (`critical: true`) in the `failed` state; transient `restarting` is
not included. There is no runtime `@nestjs/terminus` dependency — wire the
indicator in the application:

```ts
@Injectable()
export class TopicConsumersHealthIndicator {
  constructor(
    private readonly health: HealthIndicatorService,
    private readonly manager: YdbTopicsConsumerManager,
  ) {}

  check(key = 'topic-consumers') {
    const indicator = this.health.check(key);
    const summary = this.manager.healthSummary();
    return summary.criticalDown > 0
      ? indicator.down({
          criticalDown: summary.criticalDown,
          details: summary.details,
        })
      : indicator.up({ ...summary });
  }
}
```

DI: `@InjectTopics()` for the configuration's `YdbTopics`,
`@InjectTopicsConsumerManager()` for `YdbTopicsConsumerManager`
(`start`/`stop`/`handles`/`stats`/`healthSummary`); the token is
`getTopicsConsumerManagerToken(connectionName)`. Consumer names are unique per
connection: `handles()` is keyed by `${connectionName}\0${consumerName}`,
`start(name)` requires an explicit connection when the name exists on several
configurations, and `stop(name)` without one stops every match. Consumers start on bootstrap in
`forFeature` order; shutdown drains them before `YdbTopics`/the driver closes. A
start failure does not crash the application: the consumer enters the restart
policy (`restarting`/`failed`) and is logged; restart it manually with
`manager.start(...)`.

### Commit/offset semantics

A topic offset commit is a **per-partition watermark**: committing offset N
acknowledges all offsets ≤ N of that partition; commits within a partition are
ordered and there is no per-message ack. Partitions are independent, so a
partial ack inside one partition's batch is impossible;
`partialFailure: 'per-partition'` (batch handlers only) is the only honest
partial form — one partition's commit failure is not terminal for the others.

Error policy (`onError`): `'log'` (default), `'stop'` (abort the handle), or
`fn(failure)`. A delivery failure is terminal for the current handle
(`restarting` with the restart policy enabled, otherwise `failed`); `onError`
does not retry on its own. `deadLetter(messages, failure)` is called only for a
`handler`-phase failure and neither swallows the failure nor commits offsets.

### Poison messages

`onInvalidMessage` decides the fate of a message the codec cannot decode or the
schema rejects:

- `'throw'` (default) — the current delivery fails and the offset never moves;
  the message is re-read on the next start. By default the consumer is restarted
  by the #303 policy (`restarting`), then `failed` once attempts are exhausted.
  Fail-fast for streams where stopping beats losing data.
- `'skip'` — the message is lost and the offset advances. Acceptable for
  optional streams (telemetry).
- `'dead-letter'` — requires `deadLetterInvalid(invalid, failure)`: valid
  messages of the batch go to the handler, invalid ones go to the hook, and the
  batch commits only after **both** succeed (fail-closed). A hook failure means
  no commit, the failure enters the restart policy (`restarting` / `failed`), and
  `onError` receives the message phase (`decode`/`validate`), its `offsets` and
  `commitCertainty: 'not-applied'`.

A hook failure surfaces as a `TopicConsumerError` whose `phase` is the message
phase; the deterministic
`Topic consumer "<name>" deadLetterInvalid failed for
<topicPath>:<partitionId>:<offset>.` text and the original hook error live in
the `cause` chain (`failure.error.cause.cause`). This is deliberate: the
failure stays fail-closed while `phase`/`offsets` describe the message.

`deadLetter(messages, failure)` remains a `handler`-phase-only hook and is never
called for invalid messages. `deadLetterInvalid` receives a `YdbInvalidMessage`
with `topicPath`, `partitionId`, `offset`, `producer`, `seqNo`, `createdAt?`,
`metadata`, `error`, `phase` and `payload` — **the raw bytes exactly as read**;
the ORM never re-encodes them. Make the DLQ write idempotent (key it by
`partitionId:offset`): delivery is at-least-once.

Automatic restart after a failure is governed by the `restart` policy (see
"Restart policy"); it is enabled by default. An uncommitted batch is re-read on
the next delivery either way.

```ts
@YdbTopicConsumer(eventsTopic, {
  consumer: 'events-worker',
  onInvalidMessage: 'dead-letter',
  async deadLetterInvalid(invalid, failure) {
    await DlqEntity.save({
      id: `${invalid.partitionId}:${invalid.offset}`,
      topic: invalid.topicPath,
      phase: invalid.phase,
      payload: invalid.payload, // the Uint8Array as-is
      reason: String(invalid.error),
      commitCertainty: failure.commitCertainty,
    });
  },
})
export class EventsConsumer {
  @OnTopicMessage(eventsTopic)
  async onMessage(message: YdbConsumedMessage<Event>): Promise<void> {
    await this.service.apply(message.value);
  }
}
```

### Transactional consumer and publishing

`@YdbTopicConsumer(topic, { transactional: true })` reads a batch and runs the
handler inside one transaction: `ctx.trx` is **required** for repository calls
(`save(entity, { trx: ctx.trx })`), and the transaction commit also commits the
offsets. Limits: `batchSize ≤ 100`, public `waitMs` must be 0, `partialFailure`
is not supported; `timeout` (per attempt, default 5000 ms),
`transactionalIdleBackoffMs` (pause after an empty window, default 250 ms) and
`retry` (ORM policy, default `{ maxAttempts: 3 }`) are available. Transaction
retries may repeat handler side effects — make the handler idempotent.

With `onInvalidMessage: 'dead-letter'` the `deadLetterInvalid` hook runs
**inside the delivery transaction** after the handler. A DLQ write through an
entity/repository joins that transaction only with ambient transactions enabled
(`transactions: { ambient: true }`); otherwise it is a separate best-effort call
(at-least-once, possibly duplicated when the transaction body is retried — key
it by `partitionId:offset`).

The reverse direction is a staged publish inside a transaction:

```ts
await this.tx.runInTransaction(async (trx) => {
  await this.notifications.save(entity, { trx });
  await this.topics.publish(
    notificationTopic,
    { id: entity.uuid, text },
    { trx },
  );
  // Commit publishes both the row and the message; rollback discards the message.
});
```

Without explicit options a publish can join an ambient transaction and then
resolves a staged result. For `publish` narrow the union on the literal
`status` (`'staged'` or `'aggregate'`); for `publishMany` use
`Array.isArray(result)` to tell the staged array from the aggregate object.

The manual API (`topics.consume`, `topics.writer`, `topics.raw.*`) remains
available as an escape hatch — see
[`examples/07-topics/manual-consumer.service.ts`](examples/07-topics/manual-consumer.service.ts).

## Public API

- Modules: `YdbOrmModule`, `YdbCoreModule`
- Provider helper: `createActiveRecordEntityProvider`
- Repositories: `getRepositoryToken`, `getActiveRecordInitToken`, `InjectRepository`
- Tokens: `YDB_DRIVER`, `YDB_QUERY`, `YDB_OPTIONS`, `YDB_CREDENTIALS_PROVIDER`,
  `YDB_ENCRYPTION_PROVIDER`, `YDB_BLIND_INDEX_PROVIDER`, `YDB_VALIDATION_PROVIDER`,
  `YDB_SCHEMA_SYNC`, `YDB_CORE_SCOPE`, `YDB_CORE_LIFECYCLE`, `YDB_ORM_SCOPE`,
  `YDB_CONNECTION_NAME`, `DEFAULT_CONNECTION_NAME`
- Token helpers: `getScopedToken`, `getTransactionManagerToken`,
  `getTopicsToken`, `getTopicsConsumerManagerToken`, `getCoreCleanupToken`,
  `getHealthIndicatorToken`, `getEncryptionManagerToken`,
  `getEncryptionStrategiesToken`
- Topics consumers: `YdbTopicsModule`, `YdbTopicConsumer`, `OnTopicMessage`,
  `OnTopicBatch`, `OnTopicEvent`, `YdbTopicEventsListener`,
  `YdbTopicConsumerHost`, `YdbTopicsConsumerManager`, `InjectTopics`,
  `InjectTopicsConsumerManager`, `DEFAULT_RESTART_POLICY`, `backoffDelay`,
  `resolveRestartPolicy`
- Topics types: `YdbConsumerGroupHandle`, `YdbConsumerManagedState`,
  `YdbManagedConsumerSnapshot`, `YdbManagedConsumerStats`,
  `YdbManagedTopicSnapshot`, `YdbConsumerHealthSummary`,
  `YdbConsumerHealthDetail`, `YdbConsumerRestartOptions`, `YdbConsumerTopic`
- Envelope encryption: `YDB_ENCRYPTION_MANAGER`, `YDB_ENCRYPTION_STRATEGIES`,
  `InjectEncryptionManager`
- Health checks: `YdbHealthIndicator`, `DEFAULT_YDB_HEALTH_TIMEOUT_MS`
- Types: `YdbOptionsFactory`, `YdbModuleAsyncOptions`, `YdbPingCheckSettings`,
  `YdbHealthIndicatorOptions`, `YdbHealthIndicatorResult`,
  `YdbHealthIndicatorData`, `YdbHealthIndicatorStatus`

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
- [`examples/05-health`](examples/05-health)
- [`examples/06-envelope-encryption`](examples/06-envelope-encryption)
- [`examples/07-topics`](examples/07-topics) — declarative consumers,
  transactional consumer, events listener and the manual escape hatch
- [`examples/serverless-nest`](examples/serverless-nest)

## Migrating from 1.x

The `@ycforge/ydb-orm/nest` sub-path was removed in 2.0.0. See
[MIGRATION.md](https://github.com/ycforge/ydb-orm/blob/main/packages/ydb-orm-nestjs/MIGRATION.md).
