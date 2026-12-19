import { describe, expect, it } from '@jest/globals';

import plugin, { configs, meta, rules } from '../src/index.js';
import {
  AAD_UNSAFE_TYPES,
  BLIND_INDEX_UNSUPPORTED_COLUMN_TYPES,
  COLUMN_TYPES,
  CORE_DECORATORS,
  ENTITY_REQUIRED_DECORATORS,
  NEST_DECORATORS,
  RELATION_DECORATORS,
  TENANT_PK_TYPES,
} from '../src/constants.js';

describe('plugin surface and static tables', () => {
  it('pins the exact core and Nest decorator lists', () => {
    expect([...CORE_DECORATORS].sort()).toEqual([
      'AfterFind',
      'AfterInsert',
      'BeforeInsert',
      'BeforeRemove',
      'BeforeUpdate',
      'EagerLoad',
      'JoinTable',
      'ManyToMany',
      'ManyToOne',
      'OneToMany',
      'OneToOne',
      'YdbCache',
      'YdbColumn',
      'YdbCreateDateColumn',
      'YdbEncrypted',
      'YdbEncryption',
      'YdbEntity',
      'YdbEnum',
      'YdbExtendedTenant',
      'YdbExtendedTenantPK',
      'YdbIndex',
      'YdbJson',
      'YdbPrimaryColumn',
      'YdbSecurityAAD',
      'YdbTenant',
      'YdbTenantEntity',
      'YdbTenantKey',
      'YdbTtl',
      'YdbUpdateDateColumn',
    ]);

    expect([...NEST_DECORATORS].sort()).toEqual([
      'InjectEncryptionManager',
      'InjectRepository',
      'InjectTopics',
      'InjectTopicsConsumerManager',
      'OnTopicBatch',
      'OnTopicEvent',
      'OnTopicMessage',
      'YdbTopicConsumer',
      'YdbTopicEventsListener',
    ]);
  });

  it('pins the exact @YdbEntity-required decorator list', () => {
    expect([...ENTITY_REQUIRED_DECORATORS].sort()).toEqual([
      'AfterFind',
      'AfterInsert',
      'BeforeInsert',
      'BeforeRemove',
      'BeforeUpdate',
      'EagerLoad',
      'JoinTable',
      'ManyToMany',
      'ManyToOne',
      'OneToMany',
      'OneToOne',
      'YdbCache',
      'YdbColumn',
      'YdbCreateDateColumn',
      'YdbEncrypted',
      'YdbEncryption',
      'YdbEnum',
      'YdbIndex',
      'YdbJson',
      'YdbPrimaryColumn',
      'YdbSecurityAAD',
      'YdbTenant',
      'YdbTenantEntity',
      'YdbTenantKey',
      'YdbTtl',
      'YdbUpdateDateColumn',
    ]);
    expect([...ENTITY_REQUIRED_DECORATORS]).not.toContain('YdbEntity');
    expect([...ENTITY_REQUIRED_DECORATORS]).not.toContain('YdbExtendedTenant');
    expect([...ENTITY_REQUIRED_DECORATORS]).not.toContain(
      'YdbExtendedTenantPK',
    );
  });

  it('pins the exact column type, tenant PK type and rule type tables', () => {
    expect([...COLUMN_TYPES].sort()).toEqual([
      'Bool',
      'Bytes',
      'Date',
      'Datetime',
      'Double',
      'DyNumber',
      'Float',
      'Int32',
      'Int64',
      'Json',
      'JsonDocument',
      'Timestamp',
      'Uint32',
      'Uint64',
      'Utf8',
      'Uuid',
    ]);
    expect([...TENANT_PK_TYPES].sort()).toEqual([
      'Bool',
      'Bytes',
      'Date',
      'Datetime',
      'Double',
      'Float',
      'Int32',
      'Int64',
      'Json',
      'JsonDocument',
      'Timestamp',
      'Utf8',
      'Uuid',
    ]);
    expect([...RELATION_DECORATORS].sort()).toEqual([
      'ManyToMany',
      'ManyToOne',
      'OneToMany',
      'OneToOne',
    ]);
    expect([...AAD_UNSAFE_TYPES].sort()).toEqual(['Json', 'JsonDocument']);
    expect([...BLIND_INDEX_UNSUPPORTED_COLUMN_TYPES].sort()).toEqual([
      'Bytes',
      'Json',
      'JsonDocument',
    ]);
  });

  it('exports the plugin default and named views of the same objects', () => {
    expect(plugin.meta).toBe(meta);
    expect(plugin.meta.name).toBe('@ycforge/eslint-plugin-ydb-orm');
    expect(plugin.meta.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(plugin.rules).toBe(rules);
    expect(plugin.configs).toBe(configs);
    expect(rules['valid-encrypted-options']).toBeDefined();
    expect(rules['no-raw-sql-outside-repository']).toBeDefined();
    expect(Object.keys(rules)).toHaveLength(13);
    expect(rules['require-encrypted-blind-index']).toBeUndefined();
    expect(rules['decorators-only-in-entity-files']).toBeUndefined();
  });

  it('recommended config enables 12 rules with error severity and excludes the opt-in raw SQL rule', () => {
    const recommended = configs.recommended;
    expect(recommended.plugins?.['@ycforge/ydb-orm']).toBe(plugin);
    expect(Object.keys(recommended.rules ?? {})).toHaveLength(12);
    expect(
      recommended.rules?.['@ycforge/ydb-orm/no-raw-sql-outside-repository'],
    ).toBeUndefined();
    for (const [ruleId, severity] of Object.entries(recommended.rules ?? {})) {
      expect(ruleId.startsWith('@ycforge/ydb-orm/')).toBe(true);
      expect(rules[ruleId.slice('@ycforge/ydb-orm/'.length)]).toBeDefined();
      expect(severity).toBe('error');
    }
  });

  it('every rule has type/problem, messages and schema', () => {
    const recommendedNames = new Set(
      Object.keys(configs.recommended.rules ?? {}).map((ruleId) =>
        ruleId.slice('@ycforge/ydb-orm/'.length),
      ),
    );
    for (const [name, rule] of Object.entries(rules)) {
      expect(rule.meta?.type).toBe('problem');
      expect(rule.meta?.docs?.recommended).toBe(recommendedNames.has(name));
      expect(
        rule.meta?.messages && Object.keys(rule.meta.messages).length > 0,
      ).toBe(true);
      expect(Array.isArray(rule.meta?.schema)).toBe(true);
      expect(name).not.toBe('');
    }
    expect(rules['no-raw-sql-outside-repository'].meta?.docs?.recommended).toBe(
      false,
    );
  });
});
