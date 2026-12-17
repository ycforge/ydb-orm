import { describe, expect, it } from '@jest/globals';

import plugin, { configs, meta, rules } from '../src/index.js';
import {
  COLUMN_TYPES,
  CORE_DECORATORS,
  ENTITY_REQUIRED_DECORATORS,
  NEST_DECORATORS,
  TENANT_PK_TYPES,
} from '../src/constants.js';

describe('plugin surface and static tables', () => {
  it('matches the core/Nest decorator and column type tables', () => {
    expect(CORE_DECORATORS).toHaveLength(29);
    expect(NEST_DECORATORS).toHaveLength(9);
    expect(ENTITY_REQUIRED_DECORATORS).toHaveLength(26);
    expect(COLUMN_TYPES).toHaveLength(16);
    expect(TENANT_PK_TYPES).toHaveLength(13);
    for (const type of TENANT_PK_TYPES) {
      expect(COLUMN_TYPES).toContain(type);
    }
    for (const missing of ['Uint32', 'Uint64', 'DyNumber']) {
      expect(TENANT_PK_TYPES).not.toContain(missing);
    }
  });

  it('exports the plugin default and named views of the same objects', () => {
    expect(plugin.meta).toBe(meta);
    expect(plugin.meta.name).toBe('@ycforge/eslint-plugin-ydb-orm');
    expect(plugin.meta.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(plugin.rules).toBe(rules);
    expect(plugin.configs).toBe(configs);
    expect(rules['valid-encrypted-options']).toBeDefined();
    expect(rules['require-encrypted-blind-index']).toBeUndefined();
    expect(rules['decorators-only-in-entity-files']).toBeUndefined();
  });

  it('recommended config enables 12 rules with error severity', () => {
    const recommended = configs.recommended;
    expect(recommended.plugins?.['@ycforge/ydb-orm']).toBe(plugin);
    expect(Object.keys(recommended.rules ?? {})).toHaveLength(12);
    for (const [ruleId, severity] of Object.entries(recommended.rules ?? {})) {
      expect(ruleId.startsWith('@ycforge/ydb-orm/')).toBe(true);
      expect(rules[ruleId.slice('@ycforge/ydb-orm/'.length)]).toBeDefined();
      expect(severity).toBe('error');
    }
  });

  it('every rule has type/problem, messages and schema', () => {
    for (const [name, rule] of Object.entries(rules)) {
      expect(rule.meta?.type).toBe('problem');
      expect(rule.meta?.docs?.recommended).toBe(true);
      expect(
        rule.meta?.messages && Object.keys(rule.meta.messages).length > 0,
      ).toBe(true);
      expect(Array.isArray(rule.meta?.schema)).toBe(true);
      expect(name).not.toBe('');
    }
  });
});
