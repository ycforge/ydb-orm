import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const root = process.cwd();
const errors = [];

function walk(dir, visit) {
  for (const entry of readdirSync(dir)) {
    if (
      [
        'node_modules',
        'dist',
        'dist-examples',
        'coverage',
        '.git',
        '.yarn',
        '.tmp',
        '.idea',
      ].includes(entry)
    ) {
      continue;
    }
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, visit);
    else visit(full);
  }
}

function codeFiles(dir, extensions) {
  const files = [];
  walk(dir, (file) => {
    if (extensions.some((extension) => file.endsWith(extension)))
      files.push(file);
  });
  return files;
}

/**
 * Every module specifier referenced by a file: static `from` clauses,
 * side-effect imports, dynamic `import()` and CommonJS `require()`.
 */
function importSpecifiers(source) {
  const specifiers = [];
  for (const match of source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  )) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

function fail(message) {
  errors.push(message);
}

const coreDir = join(root, 'packages', 'ydb-orm');
const providersDir = join(root, 'packages', 'orm-security-providers');
const nestDir = join(root, 'packages', 'ydb-orm-nestjs');

for (const file of codeFiles(join(coreDir, 'src'), ['.ts', '.mts', '.cts'])) {
  const source = readFileSync(file, 'utf8');
  if (/from\s+['"]@nestjs\//.test(source)) {
    fail(`${relative(root, file)} must not import NestJS from core`);
  }
  if (/from\s+['"]@ycforge\/ydb-orm-nestjs/.test(source)) {
    fail(`${relative(root, file)} must not import the Nest package from core`);
  }
  if (/from\s+['"]@ycforge\/orm-security-providers/.test(source)) {
    fail(
      `${relative(root, file)} must not import the security providers package from core`,
    );
  }
}
for (const file of [
  ...codeFiles(join(coreDir, 'test'), ['.ts', '.mts', '.cts']),
  ...codeFiles(join(coreDir, 'examples'), ['.ts', '.mts', '.cts']),
]) {
  const source = readFileSync(file, 'utf8');
  if (/from\s+['"]@nestjs\//.test(source)) {
    fail(
      `${relative(root, file)} must not import NestJS from core tests/examples`,
    );
  }
  if (/from\s+['"]@ycforge\/ydb-orm-nestjs/.test(source)) {
    fail(
      `${relative(root, file)} must not import the Nest package from core tests/examples`,
    );
  }
  if (/from\s+['"]@ycforge\/orm-security-providers/.test(source)) {
    fail(
      `${relative(root, file)} must not import the security providers package from core tests/examples`,
    );
  }
}

for (const file of codeFiles(join(nestDir, 'src'), ['.ts', '.mts', '.cts'])) {
  const source = readFileSync(file, 'utf8');
  for (const specifier of importSpecifiers(source)) {
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      // A relative import must stay inside the Nest package sources; the
      // health/ subdirectory uses ../constants.js legitimately.
      const target = resolve(dirname(file), specifier);
      if (!target.startsWith(join(nestDir, 'src') + sep)) {
        fail(
          `${relative(root, file)} must not import outside the Nest package: ${specifier}`,
        );
      }
      continue;
    }
    if (
      specifier === '@ycforge/ydb-orm' ||
      specifier === '@ycforge/ydb-orm/internal' ||
      specifier === '@nestjs/common' ||
      specifier === '@nestjs/core' ||
      specifier === '@jest/globals' ||
      specifier === 'uuid'
    ) {
      continue;
    }
    if (specifier.startsWith('@ycforge/orm-security-providers')) {
      fail(
        `${relative(root, file)} must not import the security providers package from Nest`,
      );
      continue;
    }
    if (specifier === '@nestjs/terminus') {
      fail(
        `${relative(root, file)} must not import @nestjs/terminus in published sources`,
      );
      continue;
    }
    fail(`${relative(root, file)} imports unsupported module ${specifier}`);
  }
}

const nestIndex = join(nestDir, 'src', 'index.ts');
const nestIndexSource = readFileSync(nestIndex, 'utf8');
if (/export\s+\*\s+from\s+['"]@ycforge\/ydb-orm['"]/.test(nestIndexSource)) {
  fail('Nest src/index.ts must not use export * from @ycforge/ydb-orm');
}
if (
  /export\s+.*\b(YdbBaseEntity|YdbRepository|YdbTransactionManager|YDB_CACHE_PROVIDER)\b/.test(
    nestIndexSource,
  )
) {
  fail('Nest src/index.ts must not re-export core symbols');
}

const PROVIDER_ALLOWED_SPECIFIERS = new Set(['@ycforge/ydb-orm']);

const isProviderTestFile = (file) =>
  relative(providersDir, file).startsWith(`test${sep}`);

for (const dir of ['src', 'test', 'examples']) {
  const base = join(providersDir, dir);
  if (!existsSync(base)) continue;
  for (const file of codeFiles(base, ['.ts', '.mts', '.cts'])) {
    const source = readFileSync(file, 'utf8');
    for (const specifier of importSpecifiers(source)) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = resolve(dirname(file), specifier);
        if (!target.startsWith(providersDir + sep)) {
          fail(
            `${relative(root, file)} must not import outside the security providers package: ${specifier}`,
          );
        }
        continue;
      }
      if (specifier.startsWith('node:')) continue;
      if (specifier === '@jest/globals') {
        if (!isProviderTestFile(file)) {
          fail(
            `${relative(root, file)} may import @jest/globals only from test files`,
          );
        }
        continue;
      }
      if (PROVIDER_ALLOWED_SPECIFIERS.has(specifier)) continue;
      if (specifier.startsWith('@ycforge/ydb-orm/')) {
        fail(
          `${relative(root, file)} may only import the public @ycforge/ydb-orm API, not ${specifier}`,
        );
        continue;
      }
      fail(
        `${relative(root, file)} imports unsupported module ${specifier} (security providers may use only node: builtins and the public @ycforge/ydb-orm API)`,
      );
    }
  }
}

const providersManifest = JSON.parse(
  readFileSync(join(providersDir, 'package.json'), 'utf8'),
);
if (Object.keys(providersManifest.exports ?? {}).includes('./internal')) {
  fail('Security providers package.json must not export ./internal');
}
for (const group of ['peerDependencies', 'devDependencies']) {
  if (providersManifest[group]?.['@ycforge/ydb-orm'] !== 'workspace:^') {
    fail(
      `Security providers package.json ${group} must use workspace:^ for @ycforge/ydb-orm`,
    );
  }
}
for (const group of ['dependencies', 'devDependencies', 'peerDependencies']) {
  for (const name of Object.keys(providersManifest[group] ?? {})) {
    if (name.startsWith('@nestjs/') || name === 'rxjs') {
      fail(`Security providers package.json ${group} must not contain ${name}`);
    }
  }
}
if (providersManifest.dependencies?.['@ycforge/ydb-orm']) {
  fail(
    'Security providers package.json must declare @ycforge/ydb-orm as peer and dev only',
  );
}

const codeExtensions = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
for (const dir of [
  join(root, 'scripts'),
  join(coreDir, 'src'),
  join(coreDir, 'test'),
  join(coreDir, 'examples'),
  join(coreDir, 'scripts'),
  join(providersDir, 'src'),
  join(providersDir, 'test'),
  join(providersDir, 'examples'),
  join(providersDir, 'scripts'),
  join(nestDir, 'src'),
  join(nestDir, 'test'),
  join(nestDir, 'examples'),
  join(nestDir, 'scripts'),
]) {
  if (!existsSync(dir)) continue;
  for (const file of codeFiles(dir, codeExtensions)) {
    const allowed =
      file.endsWith('package-smoke.mjs') ||
      file.endsWith('check-boundaries.mjs') ||
      file.includes(`${join('packages', 'ydb-orm-nestjs', 'MIGRATION')}`);
    if (!allowed) {
      const source = readFileSync(file, 'utf8');
      if (
        source.includes('@ycforge/ydb-orm/nest') ||
        source.includes('loadNest')
      ) {
        fail(
          `${relative(root, file)} still references the removed /nest subpath or loadNest`,
        );
      }
    }
  }
}

for (const file of codeFiles(join(nestDir, 'examples'), [
  '.ts',
  '.mts',
  '.cts',
])) {
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    const specifier = match[1];
    if (
      specifier.includes('ydb-orm/examples') ||
      specifier.includes('../../../src') ||
      specifier.includes('packages/ydb-orm/examples')
    ) {
      fail(
        `${relative(root, file)} must not import core examples/source: ${specifier}`,
      );
    }
  }
}

const coreManifest = JSON.parse(
  readFileSync(join(coreDir, 'package.json'), 'utf8'),
);
if (Object.keys(coreManifest.exports ?? {}).includes('./nest')) {
  fail('Core package.json must not export ./nest');
}
for (const group of ['dependencies', 'devDependencies', 'peerDependencies']) {
  for (const name of Object.keys(coreManifest[group] ?? {})) {
    if (name.startsWith('@nestjs/') || name === 'rxjs') {
      fail(`Core package.json ${group} must not contain ${name}`);
    }
    if (name === '@ycforge/orm-security-providers') {
      fail(
        `Core package.json ${group} must not depend on the security providers package`,
      );
    }
  }
}

const nestManifest = JSON.parse(
  readFileSync(join(nestDir, 'package.json'), 'utf8'),
);
for (const group of ['peerDependencies', 'devDependencies']) {
  if (nestManifest[group]?.['@ycforge/ydb-orm'] !== 'workspace:^') {
    fail(
      `Nest package.json ${group} must use workspace:^ for @ycforge/ydb-orm`,
    );
  }
}

if (errors.length) {
  console.error('Workspace boundary check failed:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exitCode = 1;
} else {
  console.log('Workspace boundary check passed.');
}
