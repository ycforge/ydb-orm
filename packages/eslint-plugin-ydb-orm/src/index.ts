import { createRequire } from 'node:module';
import type { Linter, Rule } from 'eslint';

import { recommendedRules, rules } from './rules/index.js';

const require = createRequire(import.meta.url);
const manifest = require('../package.json') as {
  name: string;
  version: string;
};

export interface YdbOrmEslintPlugin {
  meta: { name: string; version: string };
  rules: Record<string, Rule.RuleModule>;
  configs: { recommended: Linter.Config };
}

const meta = {
  name: manifest.name,
  version: manifest.version,
};

const recommendedRuleConfig: Record<string, 'error'> = {};
for (const ruleName of recommendedRules) {
  recommendedRuleConfig[`@ycforge/ydb-orm/${ruleName}`] = 'error';
}

const plugin = {
  meta,
  rules,
  configs: {
    recommended: {
      plugins: {} as Record<string, unknown>,
      rules: recommendedRuleConfig,
    },
  },
} as unknown as YdbOrmEslintPlugin;

const recommendedConfig = plugin.configs.recommended;
recommendedConfig.plugins = {
  ...(recommendedConfig.plugins ?? {}),
  '@ycforge/ydb-orm': plugin,
};

const configs = plugin.configs;

export { meta, rules, configs };
export default plugin;
