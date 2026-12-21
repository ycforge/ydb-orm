import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Behavioral tests for the workspace boundary gate.
 *
 * The gate runs against a temporary monorepo fixture so each case can assert a
 * real exit code and message for a specific import form: side-effect imports,
 * dynamic imports (template literal and options argument) and import-like text
 * in comments or strings.
 */
const scriptPath = fileURLToPath(
  new URL('../../../scripts/check-boundaries.mjs', import.meta.url),
);

let root: string;
const PROBE_PATH = 'packages/orm-security-providers/src/__probe.ts';

function write(relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function writeManifest(relativePath: string, manifest: unknown): void {
  write(relativePath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function runGate(): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: 'utf8',
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function providerProbe(source: string): {
  status: number | null;
  output: string;
} {
  write(PROBE_PATH, source);
  try {
    return runGate();
  } finally {
    rmSync(join(root, PROBE_PATH), { force: true });
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ydb-orm-boundaries-'));

  writeManifest('packages/ydb-orm/package.json', {
    name: '@ycforge/ydb-orm',
    version: '2.0.0',
    bin: './dist/cli/cli.js',
    exports: { '.': './dist/index.js' },
    dependencies: {},
  });
  write('packages/ydb-orm/src/index.ts', 'export const core = true;\n');
  write('packages/ydb-orm/test/keep.ts', 'export {};\n');
  write('packages/ydb-orm/examples/keep.ts', 'export {};\n');

  writeManifest('packages/ydb-orm-nestjs/package.json', {
    name: '@ycforge/ydb-orm-nestjs',
    version: '2.0.0',
    peerDependencies: { '@ycforge/ydb-orm': 'workspace:^' },
    devDependencies: { '@ycforge/ydb-orm': 'workspace:^' },
  });
  write('packages/ydb-orm-nestjs/src/index.ts', 'export const nest = true;\n');
  write('packages/ydb-orm-nestjs/test/keep.ts', 'export {};\n');
  write('packages/ydb-orm-nestjs/examples/keep.ts', 'export {};\n');

  writeManifest('packages/orm-security-providers/package.json', {
    name: '@ycforge/orm-security-providers',
    version: '2.0.0',
    peerDependencies: { '@ycforge/ydb-orm': 'workspace:^' },
    devDependencies: { '@ycforge/ydb-orm': 'workspace:^' },
    exports: { '.': './dist/index.js' },
  });
  write('packages/orm-security-providers/src/index.ts', 'export {};\n');
  write('packages/orm-security-providers/test/keep.ts', 'export {};\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('workspace boundary gate import detection', () => {
  it('accepts a clean provider source tree', () => {
    expect(runGate()).toMatchObject({ status: 0 });
  });

  it('rejects a dynamic import with a template literal', () => {
    const result = providerProbe('void import(`@jest/globals`);\n');

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'may import @jest/globals only from test files',
    );
  });

  it('rejects a dynamic import with an options argument', () => {
    const result = providerProbe(
      "void import('@nestjs/common', { with: { type: 'json' } });\n",
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'imports unsupported module @nestjs/common',
    );
  });

  it('rejects CommonJS require of a forbidden module', () => {
    const result = providerProbe(
      "const nest = require('@nestjs/core');\nvoid nest;\n",
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain('imports unsupported module @nestjs/core');
  });

  it('ignores import-like text in comments and string literals', () => {
    const result = providerProbe(
      [
        "// import '@nestjs/common';",
        "/* import('@nestjs/common'); */",
        'const text = "import \'@nestjs/common\'";',
        "void import('node:fs');",
        'void text;',
        '',
      ].join('\n'),
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain('Workspace boundary check passed.');
  });

  it('allows side-effect node builtins from provider sources', () => {
    const result = providerProbe("import 'node:crypto';\n");

    expect(result.status).toBe(0);
  });
});
