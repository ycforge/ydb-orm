/**
 * @ycforge/ydb-orm-nestjs — NestJS integration for @ycforge/ydb-orm.
 *
 * This package intentionally exports only NestJS-specific API. Core types,
 * decorators, repositories, transactions, topics and CLI are imported from
 * @ycforge/ydb-orm.
 */
export { YdbOrmModule } from './ydb-orm.module.js';
export { YdbCoreModule } from './ydb-core.module.js';
export { createActiveRecordEntityProvider } from './repository-factory.js';
export {
  getRepositoryToken,
  getActiveRecordInitToken,
  InjectRepository,
} from './repository-token.js';
export {
  YDB_DRIVER,
  YDB_QUERY,
  YDB_OPTIONS,
  YDB_CREDENTIALS_PROVIDER,
  YDB_ENCRYPTION_PROVIDER,
  YDB_BLIND_INDEX_PROVIDER,
  YDB_VALIDATION_PROVIDER,
  YDB_SCHEMA_SYNC,
  YDB_CORE_SCOPE,
  YDB_CORE_LIFECYCLE,
  YDB_ORM_SCOPE,
  YDB_CONNECTION_NAME,
  DEFAULT_CONNECTION_NAME,
  getScopedToken,
  getTransactionManagerToken,
  getTopicsToken,
  getTopicsConsumerManagerToken,
  getCoreCleanupToken,
} from './constants.js';
export type { YdbOptionsFactory, YdbModuleAsyncOptions } from './interfaces.js';
// Contract K.2 names the manager token/decorator. The strategy token pair is a
// deliberate, documented extension of the Nest barrel: WS4b2 supplies the
// rotation/move implementations through DI, and omitting the token would leave
// no supported wiring path without re-exporting core types. It carries no core
// encryption API surface.
export {
  YDB_ENCRYPTION_MANAGER,
  YDB_ENCRYPTION_STRATEGIES,
  getEncryptionManagerToken,
  getEncryptionStrategiesToken,
  InjectEncryptionManager,
} from './encryption/encryption.tokens.js';
export {
  YdbHealthIndicator,
  DEFAULT_YDB_HEALTH_TIMEOUT_MS,
  getHealthIndicatorToken,
} from './health/ydb-health-indicator.js';
export type {
  YdbHealthIndicatorStatus,
  YdbHealthIndicatorData,
  YdbHealthIndicatorResult,
  YdbPingCheckSettings,
  YdbHealthIndicatorOptions,
} from './health/ydb-health-indicator.js';
export {
  YdbTopicsModule,
  YdbTopicConsumer,
  OnTopicMessage,
  OnTopicBatch,
  OnTopicEvent,
  YdbTopicEventsListener,
  YdbTopicConsumerHost,
  YdbTopicsConsumerManager,
  InjectTopics,
  InjectTopicsConsumerManager,
  DEFAULT_RESTART_POLICY,
  backoffDelay,
  resolveRestartPolicy,
} from './topics/index.js';
export type {
  YdbConsumerGroupHandle,
  YdbConsumerHealthDetail,
  YdbConsumerHealthSummary,
  YdbConsumerManagedState,
  YdbConsumerRestartOptions,
  YdbConsumerTopic,
  YdbManagedConsumerSnapshot,
  YdbManagedConsumerStats,
  YdbManagedTopicSnapshot,
  ResolvedRestartPolicy,
  YdbTopicBatchHandler,
  YdbTopicConsumerEvent,
  YdbTopicConsumerEventName,
  YdbTopicConsumerOptions,
  YdbTopicListenerEventName,
  YdbTopicMessageHandler,
} from './topics/index.js';
