import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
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
for (const key of ['.', './cjs']) {
  if (!exportKeys.includes(key)) {
    throw new Error(
      `Nest exports must contain ${key}: ${exportKeys.join(', ')}`,
    );
  }
}

mkdirSync('.tmp', { recursive: true });
const tgz = '.tmp/ydb-orm-nestjs.tgz';
execFileSync('yarn', ['pack', '--out', tgz], { stdio: 'inherit' });

// Always pack the current core workspace: a stale tarball must never satisfy
// the peer range check or the consumer install.
const coreTgz = join(process.cwd(), '.tmp', 'ydb-orm-core-under-test.tgz');
rmSync(coreTgz, { force: true });
execFileSync('yarn', ['pack', '--out', coreTgz], {
  cwd: join(process.cwd(), '..', 'ydb-orm'),
  stdio: 'inherit',
});
const corePacked = readPackageJsonFromTarball(coreTgz);
const nestTgz = join(process.cwd(), tgz);

// Derive the expected range instead of hard-coding the stable version, so a
// beta tag (2.0.0-beta.N) passes before the stable release.
const expectedCorePeer = (version) => `^${version}`;
if (expectedCorePeer('2.0.0-beta.1') !== '^2.0.0-beta.1') {
  throw new Error('Core peer range derivation is broken for prereleases');
}

const packed = readPackageJsonFromTarball(tgz);
assertNoWorkspaceProtocol(packed, 'nestjs');

if (
  packed.peerDependencies?.['@ycforge/ydb-orm'] !==
  expectedCorePeer(corePacked.version)
) {
  throw new Error(
    `Nest core peer must be rewritten to ${expectedCorePeer(corePacked.version)}, got ${packed.peerDependencies?.['@ycforge/ydb-orm']}`,
  );
}
for (const peer of [
  '@nestjs/common',
  '@nestjs/core',
  'reflect-metadata',
  'rxjs',
]) {
  if (!packed.peerDependencies?.[peer]) {
    throw new Error(`Nest package must declare peer ${peer}`);
  }
}
if (!packed.peerDependenciesMeta?.['class-validator']?.optional) {
  throw new Error('class-validator must be an optional peer');
}
if (packed.bin) {
  throw new Error('Nest package must not declare bin');
}
if (
  !packed.files?.includes('dist') ||
  !packed.files?.includes('MIGRATION.md')
) {
  throw new Error('Nest files must include dist and MIGRATION.md');
}
if (packed.repository?.directory !== 'packages/ydb-orm-nestjs') {
  throw new Error('Nest repository.directory is wrong');
}
const entries = listTarEntries(tgz);
for (const required of [
  'package/dist/index.js',
  'package/dist/cjs/index.cjs',
  'package/MIGRATION.md',
]) {
  if (!hasTarEntry(tgz, required)) {
    throw new Error(`Packed Nest tarball is missing ${required}`);
  }
}
if (entries.some((entry) => entry.startsWith('package/src/'))) {
  throw new Error('Packed Nest tarball must not contain src/');
}

const nest = await import('@ycforge/ydb-orm-nestjs');
for (const name of [
  'YdbOrmModule',
  'YdbCoreModule',
  'createActiveRecordEntityProvider',
  'InjectRepository',
  'getRepositoryToken',
  'getActiveRecordInitToken',
  'YDB_DRIVER',
  'YDB_QUERY',
  'getScopedToken',
  'getTopicsToken',
  'getTransactionManagerToken',
  'getCoreCleanupToken',
  'YdbHealthIndicator',
  'getHealthIndicatorToken',
  'DEFAULT_YDB_HEALTH_TIMEOUT_MS',
]) {
  if (typeof nest[name] === 'undefined') {
    throw new Error(`Nest entry point is missing ${name}`);
  }
}
for (const name of [
  'YdbBaseEntity',
  'YdbRepository',
  'YdbTransactionManager',
  'YdbSchemaSyncer',
  'YdbTopics',
  'YDB_CACHE_PROVIDER',
  'rawJson',
]) {
  if (name in nest) {
    throw new Error(`Nest entry point must not re-export core symbol ${name}`);
  }
}

writeFileSync(
  '.tmp/commonjs-smoke.cjs',
  `
(async () => {
  const { load } = require('@ycforge/ydb-orm-nestjs/cjs');
  const nest = await load();
  if (nest !== await import('@ycforge/ydb-orm-nestjs')) throw new Error('Duplicate ESM runtime');
  if (typeof nest.YdbCoreModule !== 'function') throw new Error('CJS interop failed');
  if (typeof load.loadNest !== 'undefined' || typeof nest.loadNest !== 'undefined') {
    throw new Error('loadNest must not exist');
  }
  console.log('Nest CJS bridge smoke passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
`,
);
execFileSync(process.execPath, ['.tmp/commonjs-smoke.cjs'], {
  stdio: 'inherit',
});

// Serverless example: tsc output carries design:paramtypes, then esbuild keeps
// dependencies external and the resulting bundle runs a real Nest context.
execFileSync(
  process.execPath,
  [tscBin, '-p', 'examples/serverless-nest/tsconfig.json'],
  { stdio: 'inherit' },
);
await build({
  entryPoints: ['.tmp/serverless-nest/main.js'],
  outfile: '.tmp/serverless-nest/bundle.mjs',
  bundle: true,
  packages: 'external',
  platform: 'node',
  target: 'node22',
  format: 'esm',
});
await (
  await import(
    pathToFileURL(`${process.cwd()}/.tmp/serverless-nest/bundle.mjs`)
  )
).smoke();

// Published declarations must not leak SDK types or source paths.
const declarationFiles = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (full.endsWith('.d.ts') || full.endsWith('.d.cts')) {
      declarationFiles.push(full);
    }
  }
};
walk('dist');
for (const file of declarationFiles) {
  const source = readFileSync(file, 'utf8');
  for (const forbidden of [
    '@ydbjs/',
    '@nestjs/terminus',
    '../ydb-orm/src',
    'packages/ydb-orm/src',
  ]) {
    if (source.includes(forbidden)) {
      throw new Error(`${file} must not reference ${forbidden}`);
    }
  }
}

// Packed-consumer type-check with skipLibCheck: false. This is the gate that
// proves the published Nest declarations resolve without @ydbjs/* peers and
// without the monorepo source layout.
const consumerDir = '.tmp/consumer';
rmSync(consumerDir, { recursive: true, force: true });
mkdirSync(consumerDir, { recursive: true });
writeFileSync(
  `${consumerDir}/package.json`,
  JSON.stringify(
    { name: 'ydb-orm-consumer', version: '0.0.0', private: true },
    null,
    2,
  ),
);
execFileSync(
  'npm',
  [
    'install',
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    coreTgz,
    nestTgz,
    '@nestjs/common',
    '@nestjs/core',
    'reflect-metadata',
    'rxjs',
  ],
  { cwd: consumerDir, stdio: 'inherit' },
);
execFileSync(
  'npm',
  [
    'install',
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    '--save-dev',
    'typescript',
  ],
  { cwd: consumerDir, stdio: 'inherit' },
);
writeFileSync(
  `${consumerDir}/consumer.ts`,
  `import type { YdbRepository } from '@ycforge/ydb-orm';
import {
  YdbOrmModule,
  InjectRepository,
  YdbHealthIndicator,
  getHealthIndicatorToken,
} from '@ycforge/ydb-orm-nestjs';

declare const repo: YdbRepository<never>;
declare const health: YdbHealthIndicator;
void repo;
void YdbOrmModule;
void InjectRepository;
void health;
void getHealthIndicatorToken;
`,
);
writeFileSync(
  `${consumerDir}/tsconfig.json`,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2023',
        module: 'nodenext',
        moduleResolution: 'nodenext',
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      include: ['consumer.ts'],
    },
    null,
    2,
  ),
);
execFileSync('./node_modules/.bin/tsc', ['-p', 'tsconfig.json'], {
  cwd: consumerDir,
  stdio: 'inherit',
});

console.log('Nest package smoke tests passed.');
