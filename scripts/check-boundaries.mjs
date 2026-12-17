import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const errors = [];

function walk(dir, visit) {
  if (!existsSync(dir)) return;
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
 * Every module specifier referenced by a file, extracted from the TypeScript
 * syntax tree: static imports/exports (`import x from`, `export * from`),
 * side-effect imports, dynamic `import()` (string or no-substitution template,
 * with or without an options argument) and CommonJS `require()`.
 *
 * Parsing (instead of regular expressions) avoids matching import-like text in
 * comments, string literals and templates.
 */
function importSpecifiers(fileName, source) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const specifiers = [];

  const add = (node) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const requireCall = ts.isIdentifier(callee) && callee.text === 'require';
      if (dynamicImport || requireCall) {
        // The first argument is the specifier; any further arguments (for
        // example dynamic-import attributes) do not change it.
        add(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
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
  for (const specifier of importSpecifiers(file, source)) {
    if (specifier.startsWith('@nestjs/')) {
      fail(`${relative(root, file)} must not import NestJS from core`);
    }
    if (
      specifier === '@ycforge/ydb-orm-nestjs' ||
      specifier.startsWith('@ycforge/ydb-orm-nestjs/')
    ) {
      fail(
        `${relative(root, file)} must not import the Nest package from core`,
      );
    }
    if (
      specifier === '@ycforge/orm-security-providers' ||
      specifier.startsWith('@ycforge/orm-security-providers/')
    ) {
      fail(
        `${relative(root, file)} must not import the security providers package from core`,
      );
    }
  }
}
for (const file of codeFiles(join(coreDir, 'test'), ['.ts', '.mts', '.cts'])) {
  const source = readFileSync(file, 'utf8');
  for (const specifier of importSpecifiers(file, source)) {
    if (specifier.startsWith('@nestjs/')) {
      fail(`${relative(root, file)} must not import NestJS from core tests`);
    }
    if (
      specifier === '@ycforge/ydb-orm-nestjs' ||
      specifier.startsWith('@ycforge/ydb-orm-nestjs/')
    ) {
      fail(
        `${relative(root, file)} must not import the Nest package from core tests`,
      );
    }
    if (
      specifier === '@ycforge/orm-security-providers' ||
      specifier.startsWith('@ycforge/orm-security-providers/')
    ) {
      fail(
        `${relative(root, file)} must not import the security providers package from core tests`,
      );
    }
  }
}

// Examples are documentation, not part of the published core: they may
// demonstrate the separate provider package. Core sources and tests still must
// not depend on it (checked above and in the src loop).
for (const file of codeFiles(join(coreDir, 'examples'), [
  '.ts',
  '.mts',
  '.cts',
])) {
  const source = readFileSync(file, 'utf8');
  for (const specifier of importSpecifiers(file, source)) {
    if (specifier.startsWith('@nestjs/')) {
      fail(
        `${relative(root, file)} must not import NestJS from core examples`,
      );
    }
    if (
      specifier === '@ycforge/ydb-orm-nestjs' ||
      specifier.startsWith('@ycforge/ydb-orm-nestjs/')
    ) {
      fail(
        `${relative(root, file)} must not import the Nest package from core examples`,
      );
    }
  }
}

for (const file of codeFiles(join(nestDir, 'src'), ['.ts', '.mts', '.cts'])) {
  const source = readFileSync(file, 'utf8');
  for (const specifier of importSpecifiers(file, source)) {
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
if (
  /export\s+.*\b(YdbEncryptionManager|YdbEncryptionRuntime|YdbEncryptionError|YdbEncryptionOptions|YdbTekStore|YdbKeyService|YdbMasterKeyProvider|YdbDataCryptoProvider|YdbEnvelopeBlindIndexProvider)\b/.test(
    nestIndexSource,
  )
) {
  fail('Nest src/index.ts must not re-export core encryption symbols');
}

const PROVIDER_ALLOWED_SPECIFIERS = new Set(['@ycforge/ydb-orm']);

const isProviderTestFile = (file) =>
  relative(providersDir, file).startsWith(`test${sep}`);

for (const dir of ['src', 'test', 'examples']) {
  const base = join(providersDir, dir);
  if (!existsSync(base)) continue;
  for (const file of codeFiles(base, ['.ts', '.mts', '.cts'])) {
    const source = readFileSync(file, 'utf8');
    for (const specifier of importSpecifiers(file, source)) {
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

const eslintPluginDir = join(root, 'packages', 'eslint-plugin-ydb-orm');

function hasEslintValueImport(fileName, source) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === 'eslint'
    ) {
      const clause = node.importClause;
      const typeOnly =
        Boolean(clause?.isTypeOnly) ||
        (clause?.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((element) => element.isTypeOnly));
      if (!typeOnly) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

for (const part of ['src', 'test']) {
  const base = join(eslintPluginDir, part);
  if (!existsSync(base)) continue;
  const isTest = part === 'test';
  for (const file of codeFiles(base, ['.ts', '.mts', '.cts'])) {
    const source = readFileSync(file, 'utf8');
    for (const specifier of importSpecifiers(file, source)) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = resolve(dirname(file), specifier);
        if (!target.startsWith(eslintPluginDir + sep)) {
          fail(
            `${relative(root, file)} must not import outside the ESLint plugin package: ${specifier}`,
          );
        }
        continue;
      }
      if (isTest) {
        if (
          specifier === '@jest/globals' ||
          specifier === 'eslint' ||
          specifier === '@typescript-eslint/parser'
        ) {
          continue;
        }
        fail(
          `${relative(root, file)} imports unsupported module ${specifier} (ESLint plugin tests may use only relative imports, @jest/globals, eslint and @typescript-eslint/parser)`,
        );
        continue;
      }
      if (specifier === 'node:module' || specifier === 'node:url') continue;
      if (specifier === 'eslint') continue;
      fail(
        `${relative(root, file)} imports unsupported module ${specifier} (ESLint plugin sources may use only relative imports, node:module, node:url and type-only eslint imports)`,
      );
    }
    if (!isTest && hasEslintValueImport(file, source)) {
      fail(
        `${relative(root, file)} must import eslint types with import type only`,
      );
    }
  }
}

if (existsSync(eslintPluginDir)) {
  const eslintPluginManifest = JSON.parse(
    readFileSync(join(eslintPluginDir, 'package.json'), 'utf8'),
  );
  const eslintPluginExports = Object.keys(eslintPluginManifest.exports ?? {});
  if (
    eslintPluginExports.length !== 2 ||
    !eslintPluginExports.includes('.') ||
    !eslintPluginExports.includes('./package.json')
  ) {
    fail(
      `ESLint plugin package.json exports must contain only . and ./package.json, got ${eslintPluginExports.join(', ')}`,
    );
  }
  for (const forbidden of ['./internal', './cjs']) {
    if (eslintPluginExports.includes(forbidden)) {
      fail(`ESLint plugin package.json must not export ${forbidden}`);
    }
  }
  if (eslintPluginManifest.peerDependencies?.eslint !== '>=9') {
    fail('ESLint plugin package.json peerDependencies.eslint must be >=9');
  }
  for (const group of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const name of Object.keys(eslintPluginManifest[group] ?? {})) {
      if (name === '@ycforge/ydb-orm' || name === '@ycforge/ydb-orm-nestjs') {
        fail(`ESLint plugin package.json ${group} must not contain ${name}`);
      }
    }
  }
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
  join(eslintPluginDir, 'src'),
  join(eslintPluginDir, 'test'),
  join(eslintPluginDir, 'scripts'),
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
