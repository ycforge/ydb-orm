import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const distCli = path.join(packageRoot, 'dist', 'cli', 'cli.js');
const distErrors = path.join(packageRoot, 'dist', 'encryption', 'errors.js');

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ydb-orm-bin-err-'));
  tempDirs.push(dir);
  return dir;
}

/** Writes a config module that throws while being imported. */
function failingConfig(dir: string, body: string): void {
  writeFileSync(
    path.join(dir, 'ydb-orm.config.mjs'),
    `import { YdbEncryptionError } from ${JSON.stringify(
      pathToFileURL(distErrors).href,
    )};\n${body}\nexport default { endpoint: 'grpc://localhost:1' };\n`,
  );
}

function runCli(
  cwd: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [distCli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('binary encryption error rendering', () => {
  beforeAll(() => {
    // Build the real binary once: these tests exercise the actual process
    // entrypoint and its stderr, not just an internal helper.
    const tsc = path.join(
      packageRoot,
      '..',
      '..',
      'node_modules',
      'typescript',
      'bin',
      'tsc',
    );
    execFileSync(
      process.execPath,
      [tsc, '-p', path.join(packageRoot, 'tsconfig.build.json')],
      { stdio: 'pipe', timeout: 180_000 },
    );
  }, 180_000);

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('renders a fixed label for a structured error, not its detail', () => {
    const dir = tempDir();
    failingConfig(
      dir,
      `throw new YdbEncryptionError(
        'ENCRYPTION_KEY_NOT_FOUND',
        'SENTINEL-STRUCTURED-DETAIL ["pk:v1",[["id","Uuid","SENTINEL-PK"]]]',
      );`,
    );

    const result = runCli(dir, ['encryption:status']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'ENCRYPTION_KEY_NOT_FOUND: the referenced key or key version was not found',
    );
    expect(result.stderr).not.toContain('SENTINEL-STRUCTURED-DETAIL');
    expect(result.stderr).not.toContain('SENTINEL-PK');
    expect(result.stderr).not.toContain('at ');
  });

  it('stays fixed and stack-free with --verbose', () => {
    const dir = tempDir();
    failingConfig(
      dir,
      `throw new Error('SENTINEL-OUTER', {
        cause: new YdbEncryptionError(
          'ENCRYPTION_KEY_REFERENCED',
          'SENTINEL-CAUSE row ["pk:v1",[["id","Uuid","SENTINEL-PK"]]]',
        ),
      });`,
    );

    const result = runCli(dir, ['encryption:status', '--verbose']);

    expect(result.status).toBe(5);
    expect(result.stderr).toContain(
      'ENCRYPTION_KEY_REFERENCED: the key is still referenced or an unfinished dependent job exists',
    );
    expect(result.stderr).toContain('[ydb-orm] cwd:');
    expect(result.stderr).not.toContain('SENTINEL-OUTER');
    expect(result.stderr).not.toContain('SENTINEL-CAUSE');
    expect(result.stderr).not.toContain('SENTINEL-PK');
    expect(result.stderr).not.toContain('at ');
  });

  it('withholds an arbitrary non-encryption error in verbose mode', () => {
    const dir = tempDir();
    failingConfig(dir, `throw new Error('SENTINEL-PLAIN-SECRET');`);

    const result = runCli(dir, ['encryption:status', '--verbose']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('details withheld');
    expect(result.stderr).not.toContain('SENTINEL-PLAIN-SECRET');
    expect(result.stderr).not.toContain('at ');
  });
});
