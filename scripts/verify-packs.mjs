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
const nestTgz = pack('ydb-orm-nestjs', 'ydb-orm-nestjs');

const core = readPackageJsonFromTarball(coreTgz);
const nest = readPackageJsonFromTarball(nestTgz);
assertNoWorkspaceProtocol(core, 'core');
assertNoWorkspaceProtocol(nest, 'nestjs');

if (nest.peerDependencies?.['@ycforge/ydb-orm'] !== `^${core.version}`) {
  throw new Error(
    `Nest peer must be rewritten to ^${core.version}, got ${nest.peerDependencies?.['@ycforge/ydb-orm']}`,
  );
}
if (core.version !== nest.version) {
  throw new Error(`Versions must match: ${core.version} vs ${nest.version}`);
}
for (const manifest of [core, nest]) {
  if (Object.keys(manifest.exports ?? {}).includes('./nest')) {
    throw new Error(`${manifest.name} must not export ./nest`);
  }
  if (manifest.publishConfig?.access !== 'public') {
    throw new Error(`${manifest.name} must publish as public`);
  }
}
const coreBin = typeof core.bin === 'string' ? core.bin : core.bin?.['ydb-orm'];
if (coreBin !== './dist/cli/cli.js') {
  throw new Error('Core bin.ydb-orm is wrong');
}
if (nest.bin) {
  throw new Error('Nest package must not declare bin');
}
if (!nest.files?.includes('dist') || !nest.files?.includes('MIGRATION.md')) {
  throw new Error('Nest files must include dist and MIGRATION.md');
}
for (const [tgz, label] of [
  [coreTgz, 'core'],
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

console.log('Pack manifest verification passed.');
