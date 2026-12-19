/**
 * Static copies of the @ycforge/ydb-orm runtime contract. The plugin must not
 * depend on the core package at runtime, so every public name and whitelist is
 * duplicated here.
 */

export const CORE_PACKAGE = '@ycforge/ydb-orm';
export const NEST_PACKAGE = '@ycforge/ydb-orm-nestjs';
export const PROVIDERS_PACKAGE = '@ycforge/orm-security-providers';

export const KNOWN_PACKAGES = [CORE_PACKAGE, NEST_PACKAGE, PROVIDERS_PACKAGE];

/** Decorators exported by the core package (29 names). */
export const CORE_DECORATORS = [
  'YdbEntity',
  'EagerLoad',
  'YdbCache',
  'YdbIndex',
  'YdbTtl',
  'YdbEncryption',
  'YdbTenantEntity',
  'YdbExtendedTenant',
  'YdbColumn',
  'YdbPrimaryColumn',
  'YdbEncrypted',
  'YdbSecurityAAD',
  'YdbJson',
  'YdbEnum',
  'YdbCreateDateColumn',
  'YdbUpdateDateColumn',
  'OneToMany',
  'ManyToOne',
  'OneToOne',
  'ManyToMany',
  'JoinTable',
  'YdbExtendedTenantPK',
  'YdbTenant',
  'YdbTenantKey',
  'BeforeInsert',
  'AfterInsert',
  'BeforeUpdate',
  'AfterFind',
  'BeforeRemove',
] as const;

/** Decorators exported by the Nest integration package (9 names). */
export const NEST_DECORATORS = [
  'YdbTopicConsumer',
  'OnTopicMessage',
  'OnTopicBatch',
  'OnTopicEvent',
  'YdbTopicEventsListener',
  'InjectRepository',
  'InjectEncryptionManager',
  'InjectTopics',
  'InjectTopicsConsumerManager',
] as const;

/**
 * Core decorators that require an @YdbEntity class (26 names). YdbEntity is
 * the marker itself; YdbExtendedTenant and YdbExtendedTenantPK belong to a
 * descriptor class that must not carry @YdbEntity.
 */
export const ENTITY_REQUIRED_DECORATORS = [
  'EagerLoad',
  'YdbCache',
  'YdbIndex',
  'YdbTtl',
  'YdbEncryption',
  'YdbTenantEntity',
  'YdbColumn',
  'YdbPrimaryColumn',
  'YdbEncrypted',
  'YdbSecurityAAD',
  'YdbJson',
  'YdbEnum',
  'YdbCreateDateColumn',
  'YdbUpdateDateColumn',
  'OneToMany',
  'ManyToOne',
  'OneToOne',
  'ManyToMany',
  'JoinTable',
  'YdbTenant',
  'YdbTenantKey',
  'BeforeInsert',
  'AfterInsert',
  'BeforeUpdate',
  'AfterFind',
  'BeforeRemove',
] as const;

export const RELATION_DECORATORS = [
  'OneToMany',
  'ManyToOne',
  'OneToOne',
  'ManyToMany',
] as const;

/** COLUMN_TYPES from packages/ydb-orm/src/core/sql-utils.ts (16 values). */
export const COLUMN_TYPES = [
  'Uuid',
  'Utf8',
  'Bytes',
  'Int32',
  'Int64',
  'Bool',
  'Double',
  'Float',
  'Date',
  'Datetime',
  'Timestamp',
  'Json',
  'JsonDocument',
  'Uint32',
  'Uint64',
  'DyNumber',
] as const;

/**
 * VALID_PRIMITIVES from
 * packages/ydb-orm/src/encryption/metadata/tenant-decorators.ts (13 values;
 * COLUMN_TYPES without Uint32/Uint64/DyNumber).
 */
export const TENANT_PK_TYPES = [
  'Uuid',
  'Utf8',
  'Bytes',
  'Int32',
  'Int64',
  'Bool',
  'Double',
  'Float',
  'Date',
  'Datetime',
  'Timestamp',
  'Json',
  'JsonDocument',
] as const;

/** AAD_UNSAFE_TYPES from packages/ydb-orm/src/metadata/validate-entity.ts. */
export const AAD_UNSAFE_TYPES = ['Json', 'JsonDocument'] as const;

/**
 * Column types unsuitable for @YdbEncrypted({ blindIndex: true }) because
 * blind index hashes scalar plaintext only.
 */
export const BLIND_INDEX_UNSUPPORTED_COLUMN_TYPES = [
  'Json',
  'JsonDocument',
  'Bytes',
] as const;

export const ENCRYPTED_OPTION_NAMES = [
  'blindIndex',
  'aadOverride',
  'lazy',
] as const;

export const DEFAULT_EXECUTOR_NAMES = ['executor', 'trx'] as const;

export const TABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const MAX_TABLE_NAME_LENGTH = 255;

export const PACKAGE_ALLOWED_SUBPATHS: Record<string, readonly string[]> = {
  [CORE_PACKAGE]: ['', '/cjs', '/package.json'],
  [NEST_PACKAGE]: ['', '/cjs', '/package.json'],
  [PROVIDERS_PACKAGE]: ['', '/cjs', '/package.json'],
};
