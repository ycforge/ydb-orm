import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertNoWorkspaceProtocol,
  hasTarEntry,
  listTarEntries,
  readPackageJsonFromTarball,
} from './lib/read-tarball.mjs';

const root = process.cwd();
const tmp = join(root, '.tmp');
mkdirSync(tmp, { recursive: true });

function pack(packageDir, name) {
  const out = join(tmp, `${name}.tgz`);
  execFileSync('yarn', ['pack', '--out', out], {
    cwd: join(root, 'packages', packageDir),
    stdio: 'inherit',
  });
  return out;
}

const coreTgz = pack('ydb-orm', 'ydb-orm');
const providersTgz = pack('orm-security-providers', 'orm-security-providers');
const nestTgz = pack('ydb-orm-nestjs', 'ydb-orm-nestjs');
const eslintPluginTgz = pack('eslint-plugin-ydb-orm', 'eslint-plugin-ydb-orm');

const core = readPackageJsonFromTarball(coreTgz);
const providers = readPackageJsonFromTarball(providersTgz);
const nest = readPackageJsonFromTarball(nestTgz);
const eslintPlugin = readPackageJsonFromTarball(eslintPluginTgz);
assertNoWorkspaceProtocol(core, 'core');
assertNoWorkspaceProtocol(providers, 'security-providers');
assertNoWorkspaceProtocol(nest, 'nestjs');
assertNoWorkspaceProtocol(eslintPlugin, 'eslint-plugin');

const peer = `^${core.version}`;
for (const manifest of [providers, nest]) {
  if (manifest.peerDependencies?.['@ycforge/ydb-orm'] !== peer) {
    throw new Error(
      `${manifest.name} peer must be rewritten to ${peer}, got ${manifest.peerDependencies?.['@ycforge/ydb-orm']}`,
    );
  }
  if (manifest.version !== core.version) {
    throw new Error(
      `Versions must match: ${core.version} vs ${manifest.name}@${manifest.version}`,
    );
  }
}
if (eslintPlugin.version !== core.version) {
  throw new Error(
    `Versions must match: ${core.version} vs ${eslintPlugin.name}@${eslintPlugin.version}`,
  );
}
if (eslintPlugin.peerDependencies?.eslint !== '>=9') {
  throw new Error('ESLint plugin peerDependencies.eslint must be >=9');
}
for (const group of [
  'dependencies',
  'peerDependencies',
  'devDependencies',
  'optionalDependencies',
]) {
  for (const forbidden of ['@ycforge/ydb-orm', '@ycforge/ydb-orm-nestjs']) {
    if (eslintPlugin[group]?.[forbidden]) {
      throw new Error(
        `ESLint plugin ${group} must not contain ${forbidden}`,
      );
    }
  }
}
if (eslintPlugin.dependencies) {
  throw new Error('ESLint plugin must not declare runtime dependencies');
}
const eslintPluginExports = Object.keys(eslintPlugin.exports ?? {});
if (
  eslintPluginExports.length !== 2 ||
  !eslintPluginExports.includes('.') ||
  !eslintPluginExports.includes('./package.json')
) {
  throw new Error(
    `ESLint plugin exports must contain only . and ./package.json, got ${eslintPluginExports.join(', ')}`,
  );
}
for (const forbidden of ['./internal', './cjs']) {
  if (eslintPluginExports.includes(forbidden)) {
    throw new Error(`ESLint plugin must not export ${forbidden}`);
  }
}
if (eslintPlugin.bin) {
  throw new Error('ESLint plugin must not declare bin');
}
if (
  !eslintPlugin.files?.includes('dist') ||
  !eslintPlugin.files?.includes('README_EN.md')
) {
  throw new Error('ESLint plugin files must include dist and README_EN.md');
}
for (const manifest of [core, providers, nest, eslintPlugin]) {
  if (Object.keys(manifest.exports ?? {}).includes('./nest')) {
    throw new Error(`${manifest.name} must not export ./nest`);
  }
  if (manifest.publishConfig?.access !== 'public') {
    throw new Error(`${manifest.name} must publish as public`);
  }
}
if (Object.keys(providers.exports ?? {}).includes('./internal')) {
  throw new Error('Security providers package must not export ./internal');
}
const coreBin = typeof core.bin === 'string' ? core.bin : core.bin?.['ydb-orm'];
if (coreBin !== './dist/cli/cli.js') {
  throw new Error('Core bin.ydb-orm is wrong');
}
if (nest.bin) {
  throw new Error('Nest package must not declare bin');
}
if (providers.bin) {
  throw new Error('Security providers package must not declare bin');
}
if (!nest.files?.includes('dist') || !nest.files?.includes('MIGRATION.md')) {
  throw new Error('Nest files must include dist and MIGRATION.md');
}
if (
  !providers.files?.includes('dist') ||
  !providers.files?.includes('README_EN.md')
) {
  throw new Error('Security providers files must include dist and README_EN.md');
}
for (const [tgz, label] of [
  [coreTgz, 'core'],
  [providersTgz, 'security-providers'],
  [nestTgz, 'nestjs'],
  [eslintPluginTgz, 'eslint-plugin'],
]) {
  const entries = listTarEntries(tgz);
  if (entries.some((entry) => entry.startsWith('package/src/'))) {
    throw new Error(`${label} tarball must not contain src/`);
  }
  if (!hasTarEntry(tgz, 'package/dist/index.js')) {
    throw new Error(`${label} tarball must contain dist/index.js`);
  }
  if (label !== 'eslint-plugin' && !hasTarEntry(tgz, 'package/dist/cjs/index.cjs')) {
    throw new Error(`${label} tarball must contain dist/cjs/index.cjs`);
  }
  if (label === 'eslint-plugin' && hasTarEntry(tgz, 'package/dist/cjs/index.cjs')) {
    throw new Error('eslint-plugin tarball must not contain dist/cjs/index.cjs');
  }
}
for (const required of ['package/dist/index.d.ts', 'package/README_EN.md']) {
  if (!hasTarEntry(eslintPluginTgz, required)) {
    throw new Error(`ESLint plugin tarball must contain ${required}`);
  }
}
if (!hasTarEntry(nestTgz, 'package/MIGRATION.md')) {
  throw new Error('Nest tarball must contain MIGRATION.md');
}
if (!hasTarEntry(providersTgz, 'package/README_EN.md')) {
  throw new Error('Security providers tarball must contain README_EN.md');
}

console.log('Pack manifest verification passed.');
