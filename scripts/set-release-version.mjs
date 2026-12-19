import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const version = process.argv[2]?.trim();

// Semver 2.0.0 (prerelease/build metadata allowed). Release candidates use
// `2.0.0-rc.N`; npm dist-tags are chosen by the release workflow.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

if (!version || !SEMVER.test(version)) {
  console.error(
    'Usage: node scripts/set-release-version.mjs <semver>\n' +
      'Example: node scripts/set-release-version.mjs 2.0.0-rc.1',
  );
  process.exit(1);
}

const packages = [
  'packages/ydb-orm/package.json',
  'packages/orm-security-providers/package.json',
  'packages/ydb-orm-nestjs/package.json',
  'packages/eslint-plugin-ydb-orm/package.json',
];

for (const path of packages) {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.version = version;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

console.log(`Set ${packages.length} package versions to ${version}.`);
