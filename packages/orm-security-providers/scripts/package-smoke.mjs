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

const packageName = '@ycforge/orm-security-providers';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));

const exportKeys = Object.keys(manifest.exports ?? {});
for (const key of ['.', './package.json', './cjs']) {
  if (!exportKeys.includes(key)) {
    throw new Error(`${packageName} exports must contain ${key}: ${exportKeys.join(', ')}`);
  }
}
for (const forbidden of ['./internal', './ydb-orm']) {
  if (exportKeys.includes(forbidden)) {
    throw new Error(`${packageName} must not export ${forbidden}`);
  }
}

mkdirSync('.tmp', { recursive: true });
writeFileSync(
  '.tmp/commonjs-smoke.cts',
  `
import { load } from '${packageName}/cjs';
async function check() {
  const providers = await load();
  const master = new providers.LocalRawMasterKeyProvider({
    providerId: 'smoke.master:v1',
    mekId: 'smoke-mek',
    key: new Uint8Array(32),
    onWarning: () => {},
  });
  const data = new providers.LocalAesGcmDataCryptoProvider({
    providerId: 'smoke.data:v1',
  });
  const blindIndex = new providers.LocalHmacBlindIndexProvider({
    providerId: 'smoke.hmac:v1',
    secret: new Uint8Array(32),
  });
  const wrapped = await master.wrapKey({
    keyMaterial: new Uint8Array(32),
    purpose: 'tek',
    child: { purpose: 'tek', tekId: 'tek-1', tekVersion: '1' },
    dataProviderId: data.providerId,
    keyFormatId: data.keyFormatId,
    aad: 'smoke',
  });
  const index = await blindIndex.hash('value', {
    entityName: 'Smoke',
    tableName: 'smoke',
    fieldName: 'value',
    aadFields: {},
  });
  if (wrapped.mek.mekId !== 'smoke-mek') throw new Error('CJS bridge lost provider state');
  if (index.length === 0) throw new Error('CJS bridge lost blind index output');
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
  const { load } = require('${packageName}/cjs');
  const providers = await load();
  if (providers !== await import('${packageName}')) {
    throw new Error('Duplicate ESM runtime');
  }
  if (typeof providers.LocalRawMasterKeyProvider !== 'function') {
    throw new Error('CJS interop failed');
  }
  for (const name of [
    'LocalAesGcmDataCryptoProvider',
    'LocalHmacBlindIndexProvider',
    'createLocalEnvelopeStack',
  ]) {
    if (typeof providers[name] !== 'function') {
      throw new Error('CJS interop is missing ' + name);
    }
  }
  if (typeof providers.loadNest !== 'undefined') {
    throw new Error('loadNest must not exist');
  }
  console.log('Security providers runtime smoke passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
`,
);
execFileSync(process.execPath, ['.tmp/commonjs-smoke.cjs'], {
  stdio: 'inherit',
});

const tgz = '.tmp/orm-security-providers.tgz';
execFileSync('yarn', ['pack', '--out', tgz], { stdio: 'inherit' });
const packed = readPackageJsonFromTarball(tgz);
assertNoWorkspaceProtocol(packed, 'security-providers');

if (packed.name !== packageName) {
  throw new Error(`Packed name must be ${packageName}, got ${packed.name}`);
}
if (packed.version !== manifest.version) {
  throw new Error(`Packed version ${packed.version} must equal ${manifest.version}`);
}
const packedPeer = packed.peerDependencies?.['@ycforge/ydb-orm'];
if (packedPeer !== `^${manifest.version}`) {
  throw new Error(
    `Packed peer @ycforge/ydb-orm must be rewritten to ^${manifest.version}, got ${packedPeer}`,
  );
}
if (packed.bin) {
  throw new Error('Security providers package must not declare bin');
}
if (packed.publishConfig?.access !== 'public') {
  throw new Error('Security providers package must publish as public');
}
for (const required of ['dist', 'README_EN.md']) {
  if (!packed.files?.includes(required)) {
    throw new Error(`Packed files must include ${required}`);
  }
}
if (Object.keys(packed.exports ?? {}).includes('./internal')) {
  throw new Error('Packed exports must not contain ./internal');
}

const entries = listTarEntries(tgz);
for (const required of [
  'package/dist/index.js',
  'package/dist/index.d.ts',
  'package/dist/cjs/index.cjs',
  'package/README_EN.md',
]) {
  if (!hasTarEntry(tgz, required)) {
    throw new Error(`Packed tarball is missing ${required}`);
  }
}
if (entries.some((entry) => entry.startsWith('package/src/'))) {
  throw new Error('Packed tarball must not contain src/');
}

// The built package must be importable through its own export map too.
await import(pathToFileURL(`${process.cwd()}/dist/index.js`));
console.log('Security providers package smoke tests passed.');
