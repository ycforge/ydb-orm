import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  assertNoWorkspaceProtocol,
  hasTarEntry,
  listTarEntries,
  readPackageJsonFromTarball,
} from '../../../scripts/lib/read-tarball.mjs';

const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));

const exportKeys = Object.keys(manifest.exports ?? {});
for (const key of ['.', './internal', './cjs']) {
  if (!exportKeys.includes(key)) {
    throw new Error(
      `Core exports must contain ${key}: ${exportKeys.join(', ')}`,
    );
  }
}
if (exportKeys.includes('./nest')) {
  throw new Error('Core package must not export ./nest');
}

mkdirSync('.tmp', { recursive: true });
writeFileSync(
  '.tmp/commonjs-smoke.cts',
  `
import { load } from '@ycforge/ydb-orm/cjs';
async function check() {
  const orm = await load();
  orm.rawJson('{}');
}
void check;
`,
);
execFileSync(
  process.execPath,
  [
    tscBin,
    '--noEmit',
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--target',
    'ES2023',
    '--skipLibCheck',
    '--rootDir',
    '.',
    '.tmp/commonjs-smoke.cts',
  ],
  { stdio: 'inherit' },
);

writeFileSync(
  '.tmp/commonjs-smoke.cjs',
  `
(async () => {
  const { load } = require('@ycforge/ydb-orm/cjs');
  const orm = await load();
  if (orm !== await import('@ycforge/ydb-orm')) throw new Error('Duplicate ESM runtime');
  if (typeof orm.YdbSchemaSyncer !== 'function') throw new Error('CJS interop failed');
  if (typeof load.loadNest !== 'undefined') throw new Error('loadNest must not exist');
  if (typeof orm.loadNest !== 'undefined') throw new Error('loadNest must not exist');
  const internal = await import('@ycforge/ydb-orm/internal');
  for (const name of [
    'getEntityRuntime',
    'snapshotEntityRuntime',
    'restoreEntityRuntime',
    'createEntityScope',
    'requestEntitiesForApp',
    'claimEntitiesForScopeWithTracking',
  ]) {
    if (typeof internal[name] !== 'function') throw new Error('missing internal export: ' + name);
  }
  try {
    await import('@ycforge/ydb-orm/nest');
    throw new Error('@ycforge/ydb-orm/nest must not resolve');
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
  }
  console.log('Core runtime smoke passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
`,
);
execFileSync(process.execPath, ['.tmp/commonjs-smoke.cjs'], {
  stdio: 'inherit',
});

const tgz = '.tmp/ydb-orm.tgz';
execFileSync('yarn', ['pack', '--out', tgz], { stdio: 'inherit' });
const packed = readPackageJsonFromTarball(tgz);
assertNoWorkspaceProtocol(packed, 'core');

const packedExports = Object.keys(packed.exports ?? {});
if (packedExports.includes('./nest')) {
  throw new Error('Packed core manifest must not export ./nest');
}
if (
  packed.peerDependencies?.['@nestjs/common'] ||
  packed.peerDependencies?.['@nestjs/core']
) {
  throw new Error('Packed core manifest must not have NestJS peers');
}
const coreBin =
  typeof packed.bin === 'string' ? packed.bin : packed.bin?.['ydb-orm'];
if (coreBin !== './dist/cli/cli.js') {
  throw new Error('Packed core manifest bin.ydb-orm is wrong');
}

const entries = listTarEntries(tgz);
for (const required of [
  'package/dist/index.js',
  'package/dist/internal.js',
  'package/dist/cjs/index.cjs',
]) {
  if (!hasTarEntry(tgz, required)) {
    throw new Error(`Packed core tarball is missing ${required}`);
  }
}
if (entries.some((entry) => entry.startsWith('package/src/'))) {
  throw new Error('Packed core tarball must not contain src/');
}
if (entries.some((entry) => entry.startsWith('package/dist/nest/'))) {
  throw new Error('Packed core tarball must not contain dist/nest/');
}

// The packed package must be importable through its own export map too.
await import(pathToFileURL(`${process.cwd()}/dist/index.js`));
console.log('Core package smoke tests passed.');
