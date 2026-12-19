import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import {
  assertNoWorkspaceProtocol,
  hasTarEntry,
  listTarEntries,
  readPackageJsonFromTarball,
} from '../../../scripts/lib/read-tarball.mjs';

const packageName = '@ycforge/eslint-plugin-ydb-orm';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));

const module = await import(
  pathToFileURL(join(process.cwd(), 'dist/index.js')).href
);
const plugin = module.default;
if (!plugin) throw new Error('Plugin default export is missing');
if (plugin.meta !== module.meta) {
  throw new Error('Named meta export must be the same object');
}
if (plugin.rules !== module.rules) {
  throw new Error('Named rules export must be the same object');
}
if (plugin.configs !== module.configs) {
  throw new Error('Named configs export must be the same object');
}
if (plugin.meta.name !== packageName) {
  throw new Error(`Plugin meta.name must be ${packageName}, got ${plugin.meta.name}`);
}
if (plugin.meta.version !== manifest.version) {
  throw new Error(
    `Plugin meta.version ${plugin.meta.version} must equal manifest version ${manifest.version}`,
  );
}
const expectedRules = 13;
if (Object.keys(plugin.rules ?? {}).length !== expectedRules) {
  throw new Error(
    `Plugin must export ${expectedRules} rules, got ${Object.keys(plugin.rules ?? {}).join(', ')}`,
  );
}
for (const [name, rule] of Object.entries(plugin.rules)) {
  if (rule.meta?.type !== 'problem') {
    throw new Error(`Rule ${name} meta.type must be problem`);
  }
  if (!Array.isArray(rule.meta?.schema)) {
    throw new Error(`Rule ${name} meta.schema must be an array`);
  }
  if (!rule.meta?.messages || Object.keys(rule.meta.messages).length === 0) {
    throw new Error(`Rule ${name} must declare messages`);
  }
}
if (!plugin.rules['no-raw-sql-outside-repository']) {
  throw new Error('Plugin must export the opt-in no-raw-sql-outside-repository rule');
}
const recommended = plugin.configs?.recommended;
if (!recommended) throw new Error('configs.recommended is missing');
if (recommended.plugins?.['@ycforge/ydb-orm'] !== plugin) {
  throw new Error('recommended config must register the plugin under @ycforge/ydb-orm');
}
if (Object.keys(recommended.rules ?? {}).length !== 12) {
  throw new Error('recommended config must enable 12 rules');
}
if (recommended.rules?.['@ycforge/ydb-orm/no-raw-sql-outside-repository']) {
  throw new Error(
    'recommended config must not enable opt-in no-raw-sql-outside-repository',
  );
}
for (const [ruleId, severity] of Object.entries(recommended.rules ?? {})) {
  const shortName = ruleId.slice('@ycforge/ydb-orm/'.length);
  if (!ruleId.startsWith('@ycforge/ydb-orm/') || !plugin.rules[shortName]) {
    throw new Error(`recommended config references unknown rule ${ruleId}`);
  }
  if (severity !== 'error') {
    throw new Error(`Rule ${ruleId} must use error severity`);
  }
}

const eslint = new ESLint({
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ['**/*.ts'],
      languageOptions: {
        parser: tsParser,
        parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
      },
      ...recommended,
    },
  ],
});
const [invalidResult] = await eslint.lintText(
  `import { YdbEntity } from '@ycforge/ydb-orm';\nYdbEntity('users');\n`,
  { filePath: 'smoke.ts' },
);
if (
  !invalidResult.messages.some(
    (message) =>
      message.ruleId === '@ycforge/ydb-orm/no-decorator-call-outside-model' &&
      message.severity === 2,
  )
) {
  throw new Error(
    `ESLint API smoke: expected no-decorator-call-outside-model error, got ${JSON.stringify(invalidResult.messages)}`,
  );
}
const [validResult] = await eslint.lintText(
  `import { YdbEntity, YdbPrimaryColumn } from '@ycforge/ydb-orm';\n@YdbEntity('users')\nclass User {\n  @YdbPrimaryColumn('Uuid')\n  id!: string;\n}\n`,
  { filePath: 'smoke-valid.ts' },
);
if (validResult.messages.length > 0) {
  throw new Error(
    `ESLint API smoke: expected a clean valid entity, got ${JSON.stringify(validResult.messages)}`,
  );
}

mkdirSync('.tmp', { recursive: true });
const tgz = '.tmp/eslint-plugin-ydb-orm.tgz';
execFileSync('yarn', ['pack', '--out', tgz], { stdio: 'inherit' });
const packed = readPackageJsonFromTarball(tgz);
assertNoWorkspaceProtocol(packed, 'eslint-plugin');

if (packed.name !== packageName) {
  throw new Error(`Packed name must be ${packageName}, got ${packed.name}`);
}
if (packed.version !== manifest.version) {
  throw new Error(`Packed version ${packed.version} must equal ${manifest.version}`);
}
if (packed.peerDependencies?.eslint !== '>=9') {
  throw new Error('Plugin peerDependencies.eslint must be >=9');
}
if (packed.publishConfig?.access !== 'public') {
  throw new Error('Plugin must publish as public');
}
if (packed.bin) {
  throw new Error('ESLint plugin must not declare bin');
}
if (packed.dependencies) {
  throw new Error('ESLint plugin must not declare runtime dependencies');
}
for (const group of ['peerDependencies', 'devDependencies', 'optionalDependencies']) {
  for (const forbidden of ['@ycforge/ydb-orm', '@ycforge/ydb-orm-nestjs']) {
    if (packed[group]?.[forbidden]) {
      throw new Error(`Plugin ${group} must not contain ${forbidden}`);
    }
  }
}
for (const required of ['dist', 'README_EN.md']) {
  if (!packed.files?.includes(required)) {
    throw new Error(`Packed files must include ${required}`);
  }
}
const exportKeys = Object.keys(packed.exports ?? {});
if (
  exportKeys.length !== 2 ||
  !exportKeys.includes('.') ||
  !exportKeys.includes('./package.json')
) {
  throw new Error(
    `Plugin exports must contain only . and ./package.json, got ${exportKeys.join(', ')}`,
  );
}
for (const forbidden of ['./cjs', './internal']) {
  if (exportKeys.includes(forbidden)) {
    throw new Error(`Plugin must not export ${forbidden}`);
  }
}

const entries = listTarEntries(tgz);
for (const required of [
  'package/dist/index.js',
  'package/dist/index.d.ts',
  'package/README_EN.md',
]) {
  if (!hasTarEntry(tgz, required)) {
    throw new Error(`Packed tarball is missing ${required}`);
  }
}
if (entries.some((entry) => entry.startsWith('package/src/'))) {
  throw new Error('Packed tarball must not contain src/');
}
if (hasTarEntry(tgz, 'package/dist/cjs/index.cjs')) {
  throw new Error('Packed tarball must not contain a CJS bridge');
}

console.log('ESLint plugin package smoke tests passed.');
