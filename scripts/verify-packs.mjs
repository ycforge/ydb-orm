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

const core = readPackageJsonFromTarball(coreTgz);
const providers = readPackageJsonFromTarball(providersTgz);
const nest = readPackageJsonFromTarball(nestTgz);
assertNoWorkspaceProtocol(core, 'core');
assertNoWorkspaceProtocol(providers, 'security-providers');
assertNoWorkspaceProtocol(nest, 'nestjs');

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
for (const manifest of [core, providers, nest]) {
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
]) {
  const entries = listTarEntries(tgz);
  if (entries.some((entry) => entry.startsWith('package/src/'))) {
    throw new Error(`${label} tarball must not contain src/`);
  }
  if (!hasTarEntry(tgz, 'package/dist/index.js')) {
    throw new Error(`${label} tarball must contain dist/index.js`);
  }
  if (!hasTarEntry(tgz, 'package/dist/cjs/index.cjs')) {
    throw new Error(`${label} tarball must contain dist/cjs/index.cjs`);
  }
}
if (!hasTarEntry(nestTgz, 'package/MIGRATION.md')) {
  throw new Error('Nest tarball must contain MIGRATION.md');
}
if (!hasTarEntry(providersTgz, 'package/README_EN.md')) {
  throw new Error('Security providers tarball must contain README_EN.md');
}

console.log('Pack manifest verification passed.');
