import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const core = read('packages/ydb-orm/package.json');
const nest = read('packages/ydb-orm-nestjs/package.json');
const errors = [];

if (core.version !== nest.version) {
  errors.push(
    `Package versions must match: ${core.name}@${core.version} vs ${nest.name}@${nest.version}`,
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

if (nest.peerDependencies?.[core.name] !== 'workspace:^') {
  errors.push(`Nest peer ${core.name} must be workspace:^`);
}
if (nest.devDependencies?.[core.name] !== 'workspace:^') {
  errors.push(`Nest devDependency ${core.name} must be workspace:^`);
}

for (const manifest of [core, nest]) {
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
if (nest.bin) {
  errors.push('Nest package must not declare bin');
}

if (errors.length) {
  console.error('Workspace version check failed:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exitCode = 1;
} else {
  console.log(
    `Workspace version check passed (${core.name}@${version}, ${nest.name}@${nest.version}${isTag ? `, tag ${process.env.GITHUB_REF_NAME}` : ', branch build'}).`,
  );
}
