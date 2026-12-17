import { readFileSync, writeFileSync } from 'node:fs';

// `npm publish` does not rewrite the Yarn workspace protocol. Replace every
// `workspace:` range with the concrete release version before publishing so the
// tarball is installable outside the monorepo. `yarn npm publish` used to do
// this implicitly; the OIDC flow must use `npm publish` instead.
const coreManifest = JSON.parse(
  readFileSync('packages/ydb-orm/package.json', 'utf8'),
);
const version = process.argv[2]?.trim() || coreManifest.version;

if (!version) {
  console.error('Usage: node scripts/prepare-npm-publish.mjs [version]');
  process.exit(1);
}

const packages = [
  'packages/ydb-orm/package.json',
  'packages/orm-security-providers/package.json',
  'packages/ydb-orm-nestjs/package.json',
  'packages/eslint-plugin-ydb-orm/package.json',
];

function rewrite(range) {
  if (typeof range !== 'string' || !range.startsWith('workspace:'))
    return range;
  const spec = range.slice('workspace:'.length);
  if (spec === '^' || spec === '*' || spec === '') return `^${version}`;
  if (spec === '~') return `~${version}`;
  // `workspace:<semver>` already pins a range; publish it as-is.
  return spec;
}

for (const path of packages) {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  for (const field of [
    'dependencies',
    'peerDependencies',
    'devDependencies',
    'optionalDependencies',
  ]) {
    const deps = manifest[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, range] of Object.entries(deps)) {
      deps[name] = rewrite(range);
    }
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

const leftovers = packages.filter((path) =>
  readFileSync(path, 'utf8').includes('workspace:'),
);
if (leftovers.length) {
  console.error(`workspace: protocol still present in ${leftovers.join(', ')}`);
  process.exit(1);
}

console.log(
  `Prepared ${packages.length} manifests for npm publish (${version}).`,
);
