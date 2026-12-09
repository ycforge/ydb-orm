import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const core = read('packages/ydb-orm/package.json');
const providers = read('packages/orm-security-providers/package.json');
const nest = read('packages/ydb-orm-nestjs/package.json');
const errors = [];

const packages = [core, providers, nest];

if (new Set(packages.map((manifest) => manifest.version)).size !== 1) {
  errors.push(
    `Package versions must match: ${packages
      .map((manifest) => `${manifest.name}@${manifest.version}`)
      .join(' vs ')}`,
  );
}
const version = core.version;

const isTag =
  process.env.GITHUB_REF_TYPE === 'tag' ||
  process.env.GITHUB_REF?.startsWith('refs/tags/');
if (isTag && process.env.GITHUB_REF_NAME !== `v${version}`) {
  errors.push(
    `Tag ${process.env.GITHUB_REF_NAME} does not match version ${version}`,
  );
}

for (const dependent of [providers, nest]) {
  if (dependent.peerDependencies?.[core.name] !== 'workspace:^') {
    errors.push(`${dependent.name} peer ${core.name} must be workspace:^`);
  }
  if (dependent.devDependencies?.[core.name] !== 'workspace:^') {
    errors.push(`${dependent.name} devDependency ${core.name} must be workspace:^`);
  }
}

for (const manifest of packages) {
  if (manifest.publishConfig?.access !== 'public') {
    errors.push(`${manifest.name} must set publishConfig.access=public`);
  }
  if (manifest.publishConfig?.registry !== 'https://registry.npmjs.org') {
    errors.push(`${manifest.name} must publish to the public npm registry`);
  }
}

const coreBin = typeof core.bin === 'string' ? core.bin : core.bin?.['ydb-orm'];
if (coreBin !== './dist/cli/cli.js') {
  errors.push('Core package must declare the ydb-orm bin');
}
for (const manifest of [providers, nest]) {
  if (manifest.bin) {
    errors.push(`${manifest.name} must not declare bin`);
  }
}

if (errors.length) {
  console.error('Workspace version check failed:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exitCode = 1;
} else {
  console.log(
    `Workspace version check passed (${packages
      .map((manifest) => `${manifest.name}@${manifest.version}`)
      .join(', ')}${isTag ? `, tag ${process.env.GITHUB_REF_NAME}` : ', branch build'}).`,
  );
}
