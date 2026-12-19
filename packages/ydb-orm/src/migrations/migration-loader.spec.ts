import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createScriptedExecutor } from '../../test/helpers/ydb-mock.js';
import { loadMigrationsFromDir } from './migration-loader.js';
import { ddl, step, tx } from './migration-steps.js';
import { getStepMigrationSteps } from './migration-metadata.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-migrations-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const writeMigration = (fileName: string, body: string) =>
  fs.writeFileSync(path.join(dir, fileName), body, 'utf-8');

const upDownClass = (name: string) => `
  export class ${name} {
    async up() {}
    async down() {}
  }`;

describe('loadMigrationsFromDir', () => {
  it('loads migration classes sorted by file name', async () => {
    writeMigration(
      '2000-Second.mjs',
      `export default class Second {
        async up() {}
        async down() {}
      }`,
    );
    writeMigration(
      '1000-First.mjs',
      `export class First {
        async up() {}
        async down() {}
      }`,
    );

    const migrations = await loadMigrationsFromDir(dir);

    expect(migrations.map((m) => m.name)).toEqual([
      '1000-First',
      '2000-Second',
    ]);
    expect(typeof migrations[0].up).toBe('function');
    expect(typeof migrations[0].down).toBe('function');
  });

  it('keeps explicit name from the migration itself', async () => {
    writeMigration(
      '1000-First.mjs',
      `export default class First {
        name = 'custom-name';
        async up() {}
        async down() {}
      }`,
    );

    const migrations = await loadMigrationsFromDir(dir);

    expect(migrations[0].name).toBe('custom-name');
  });

  it('fails clearly for missing directory (#103)', async () => {
    // Previously [] was returned — a typo in --dir looked just like
    // "No pending migrations".
    await expect(
      loadMigrationsFromDir(path.join(dir, 'not-exists')),
    ).rejects.toThrow(/Migration directory does not exist/);
  });

  it('throws when a file exports no migration class', async () => {
    writeMigration('1000-Bad.mjs', `export const x = 1;`);

    await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
      /does not export a migration class/,
    );
  });

  describe('#100 regression: deterministic discovery', () => {
    it('ignores *.spec.* and *.test.* files even when they export no migration', async () => {
      // Previously such a file hard-crashed migration:run/show/check
      writeMigration(
        '1000-Ok.mjs',
        `export default class Ok {
        async up() {}
        async down() {}
      }`,
      );
      writeMigration('2000-Suite.spec.mjs', `export const x = 1;`);
      writeMigration('3000-Suite.test.mjs', `const broken = ;`);
      writeMigration('4000-Suite.spec.ts', `export const x: number = 1;`);

      const migrations = await loadMigrationsFromDir(dir);

      expect(migrations.map((m) => m.name)).toEqual(['1000-Ok']);
    });

    it('ignores declaration files and source maps', async () => {
      writeMigration(
        '1000-Ok.mjs',
        `export default class Ok {
        async up() {}
        async down() {}
      }`,
      );
      writeMigration('2000-Types.d.ts', `export type X = {};`);
      writeMigration('3000-Bundle.map', `{}`);

      const migrations = await loadMigrationsFromDir(dir);

      expect(migrations.map((m) => m.name)).toEqual(['1000-Ok']);
    });

    it('throws a clear error when a file exports several migration classes', async () => {
      // Previously only the first matching class was taken silently
      writeMigration(
        '1000-Multi.mjs',
        `${upDownClass('CreateUsers')}
         ${upDownClass('CreateRoles')}`,
      );

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /1000-Multi\.mjs exports multiple migration implementations \((CreateRoles, CreateUsers|CreateUsers, CreateRoles)\)/,
      );
    });

    it('treats default and named export of the same class as a single migration', async () => {
      writeMigration(
        '1000-Single.mjs',
        `${upDownClass('Single')}
         export default Single;`,
      );

      const migrations = await loadMigrationsFromDir(dir);

      expect(migrations.map((m) => m.name)).toEqual(['1000-Single']);
    });

    it('throws when a helper class with up/down sits next to a real migration', async () => {
      // Previously the heuristic could pick a helper instead of a migration or vice versa
      writeMigration(
        '1000-Mixed.mjs',
        `${upDownClass('SomeHelper')}
         ${upDownClass('RealMigration')}`,
      );

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /multiple migration implementations/,
      );
    });

    it('throws on duplicate names from a .ts source and its compiled .js copy', async () => {
      // Previously the second file with the same name was silently skipped in the runner
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ type: 'module' }),
      );
      const body = `export default class Dup {
        async up() {}
        async down() {}
      }`;
      writeMigration('5000-Dup.ts', body);
      writeMigration('5000-Dup.js', body);

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /5000-Dup\.(ts|js) and 5000-Dup\.(ts|js)/,
      );
    });

    it('throws on duplicate explicit migration names across files', async () => {
      writeMigration(
        '6000-A.mjs',
        `export default class A {
          name = 'shared';
          async up() {}
          async down() {}
        }`,
      );
      writeMigration(
        '6000-B.mjs',
        `export default class B {
          name = 'shared';
          async up() {}
          async down() {}
        }`,
      );

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /Duplicate migration name "shared" from files/,
      );
    });
  });

  describe('#101 regression: stable content identity', () => {
    it('assigns a sha256 content hash to every loaded migration', async () => {
      const body = `export default class Hashed {
        async up() {}
        async down() {}
      }`;
      writeMigration('1000-Hashed.mjs', body);

      const migrations = await loadMigrationsFromDir(dir);

      expect(migrations[0].hash).toBe(
        createHash('sha256').update(body).digest('hex'),
      );
    });

    it('keeps the hash stable across file renames', async () => {
      // Renaming the file must not change the migration identity
      const body = `export default class Stable {
        async up() {}
        async down() {}
      }`;
      writeMigration('1000-First.mjs', body);
      const before = await loadMigrationsFromDir(dir);

      fs.renameSync(
        path.join(dir, '1000-First.mjs'),
        path.join(dir, '2000-Renamed.mjs'),
      );
      const after = await loadMigrationsFromDir(dir);

      expect(after[0].hash).toBe(before[0].hash);
      expect(after[0].name).toBe('2000-Renamed');
    });

    it('throws when two files have identical content', async () => {
      // Both "migrations" would have applied, but the second would have failed
      // on already-executed DDL — previously this only surfaced at DB runtime
      const body = `export default class Dup2 {
        async up() {}
        async down() {}
      }`;
      writeMigration('1000-One.mjs', body);
      writeMigration('2000-Two.mjs', body);

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /identical content/,
      );
    });
  });

  describe('#169 regression: file-backed identity only', () => {
    it('assigns content hash to object exports, not just classes', async () => {
      const body = `export default {
        up: async () => {},
        down: async () => {},
      };`;
      writeMigration('1000-Obj.mjs', body);

      const migrations = await loadMigrationsFromDir(dir);

      expect(migrations[0].hash).toBe(
        createHash('sha256').update(body).digest('hex'),
      );
    });

    it('rejects a hash declared on a class export', async () => {
      writeMigration(
        '1000-ClassHash.mjs',
        `export default class ClassHash {
          hash = 'forged-hash';
          async up() {}
          async down() {}
        }`,
      );

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /1000-ClassHash\.mjs declares its own migration hash \("forged-hash"\)/,
      );
    });

    it('rejects a hash declared on an object export', async () => {
      writeMigration(
        '1000-ObjHash.mjs',
        `export default {
          hash: 'forged-hash',
          up: async () => {},
          down: async () => {},
        };`,
      );

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /1000-ObjHash\.mjs declares its own migration hash/,
      );
    });

    it('rejects a declared hash diverging from the file content (tamper/legacy path)', async () => {
      // #189 upgrade path: in a real file the declared hash is part of its own
      // content, so it cannot match the contentHash — any declaration means a
      // forgery or an outdated template with a hardcoded hash. The rejection is
      // an intentional breaking change: identity is always content-based, the
      // middle ground of "declared hash = file" is unreachable.
      const declared = 'b'.repeat(64);
      const body = `export default class EqualHash {
        hash = '${declared}';
        async up() {}
        async down() {}
      }`;
      writeMigration('1000-Equal.mjs', body);

      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /1000-Equal\.mjs declares its own migration hash \("b{64}"\) which differs/,
      );
    });

    it('always reassigns the content hash on modified file content', async () => {
      const body = `export default class Mutable {
        async up() {}
        async down() {}
      }`;
      writeMigration('1000-Mutable.mjs', body);
      const before = await loadMigrationsFromDir(dir);

      // A reload would already return the file from the Node import cache;
      // renaming + changing the content mimics a modification.
      fs.writeFileSync(
        path.join(dir, '2000-Mutable.mjs'),
        body.concat('\n// touched\n'),
        'utf-8',
      );
      const after = await loadMigrationsFromDir(dir);
      const changed = after.find((m) => m.name === '2000-Mutable')!;

      expect(changed.hash).not.toBe(before[0].hash);
    });
  });

  describe('#313 declarative step migrations', () => {
    // Migration files are executed in this same JS realm, so exposing the
    // actual module instance (private Symbol brands included) on globalThis
    // lets temp .mjs files create real step/action descriptors.
    const dslGlobal = globalThis as unknown as {
      __ydbStepDsl?: { step: typeof step; ddl: typeof ddl; tx: typeof tx };
    };
    const stepModule = (body: string) =>
      `const { step, ddl, tx } = globalThis.__ydbStepDsl;\n${body}`;

    beforeAll(() => {
      dslGlobal.__ydbStepDsl = { step, ddl, tx };
    });
    afterAll(() => {
      delete dslGlobal.__ydbStepDsl;
    });

    it('loads a declarative steps export, keeps content hash and synthesizes up/down', async () => {
      const body = stepModule(`
export const sharedStep = step('shared', {
  up: ddl('CREATE TABLE \`shared\` (\`id\` Int32)'),
  down: ddl('DROP TABLE \`shared\`'),
});

export default {
  name: '1000-Steps',
  steps: [
    step('create-users', {
      up: ddl('CREATE TABLE \`users\` (\`id\` Int32)'),
      down: ddl('DROP TABLE \`users\`'),
    }),
    step('backfill', {
      up: tx(async ({ executor }) => { await executor\`SELECT 1\`; }),
      down: tx(async () => {}),
    }),
  ],
};`);
      writeMigration('1000-Steps.mjs', body);

      const migrations = await loadMigrationsFromDir(dir);

      expect(migrations).toHaveLength(1);
      const migration = migrations[0];
      expect(migration.name).toBe('1000-Steps');
      expect(migration.hash).toBe(
        createHash('sha256').update(body).digest('hex'),
      );
      expect(migration.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(migration.steps).toHaveLength(2);
      expect(migration.steps?.map((s) => s.name)).toEqual([
        'create-users',
        'backfill',
      ]);
      expect(typeof migration.up).toBe('function');
      expect(typeof migration.down).toBe('function');

      // Synthesized up/down invoke the step engine.
      const upDb = createScriptedExecutor();
      upDb.expect('CREATE TABLE `users`').outsideTransaction();
      upDb.expect('SELECT 1').inTransaction();
      await migration.up(upDb.executor);
      upDb.assertComplete();
      expect(upDb.transactionOptions).toEqual([
        { isolation: 'serializableReadWrite', idempotent: false },
      ]);

      const downDb = createScriptedExecutor();
      downDb.expect('DROP TABLE `users`').outsideTransaction();
      await migration.down(downDb.executor);
      downDb.assertComplete();
    });

    it('accepts legacy and step forms in one directory, hash depends on content only', async () => {
      writeMigration(
        '1000-Legacy.mjs',
        `export default class Legacy { async up() {} async down() {} }`,
      );
      const stepBody = stepModule(`export default {
  steps: [
    step('s1', {
      up: ddl('CREATE TABLE \`t\` (\`id\` Int32)'),
      down: ddl('DROP TABLE \`t\`'),
    }),
  ],
};`);
      writeMigration('2000-Steps.mjs', stepBody);

      const migrations = await loadMigrationsFromDir(dir);
      expect(migrations.map((m) => m.name)).toEqual([
        '1000-Legacy',
        '2000-Steps',
      ]);
      expect(migrations[0].steps).toBeUndefined();
      expect(migrations[1].steps).toHaveLength(1);
      const stepHash = migrations[1].hash;
      expect(stepHash).toBe(
        createHash('sha256').update(stepBody).digest('hex'),
      );

      // Renaming the step migration file keeps the content hash.
      fs.renameSync(
        path.join(dir, '2000-Steps.mjs'),
        path.join(dir, '2500-Renamed.mjs'),
      );
      const renamed = await loadMigrationsFromDir(dir);
      const moved = renamed.find((m) => m.name === '2500-Renamed');
      expect(moved?.hash).toBe(stepHash);
    });

    it('excludes branded step exports from migration candidates', async () => {
      // A module exporting only a reusable step has no migration.
      writeMigration(
        '3000-Helper.mjs',
        stepModule(`export const reusable = step('x', {
  up: ddl('DROP TABLE \`x\`'),
  down: ddl('DROP TABLE \`x\`'),
});`),
      );
      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /3000-Helper\.mjs does not export a migration class/,
      );
      fs.rmSync(path.join(dir, '3000-Helper.mjs'));

      // With a real migration next to the shared step, only one candidate.
      writeMigration(
        '3000-Real.mjs',
        stepModule(`export const reusable = step('x', {
  up: ddl('DROP TABLE \`x\`'),
  down: ddl('DROP TABLE \`x\`'),
});
export default {
  steps: [reusable],
};`),
      );
      const migrations = await loadMigrationsFromDir(dir);
      expect(migrations.map((m) => m.name)).toEqual(['3000-Real']);
    });

    it('rejects invalid step definitions (empty/duplicate/non-branded)', async () => {
      const cases: Array<[string, string]> = [
        ['4000-Empty.mjs', stepModule(`export default { steps: [] };`)],
        [
          '4100-Dup.mjs',
          stepModule(
            `const s = step('dup', { up: ddl('DROP TABLE \`a\`'), down: ddl('DROP TABLE \`a\`') });
export default { steps: [s, s] };`,
          ),
        ],
        [
          '4200-Fake.mjs',
          `export default { steps: [{ name: 'x', up: () => {}, down: () => {} }] };`,
        ],
      ];
      for (const [file, body] of cases) {
        const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-step-'));
        try {
          fs.writeFileSync(path.join(isolated, file), body, 'utf-8');
          await expect(loadMigrationsFromDir(isolated)).rejects.toMatchObject({
            code: expect.stringMatching(/^MIGRATION_INVALID_STEP/),
          });
        } finally {
          fs.rmSync(isolated, { recursive: true, force: true });
        }
      }
    });

    it('rejects a declared hash on a step definition (same #169 rule)', async () => {
      writeMigration(
        '5000-Forged.mjs',
        stepModule(`export default {
  hash: 'forged-hash',
  steps: [
    step('s1', {
      up: ddl('DROP TABLE \`t\`'),
      down: ddl('DROP TABLE \`t\`'),
    }),
  ],
};`),
      );
      await expect(loadMigrationsFromDir(dir)).rejects.toThrow(
        /5000-Forged\.mjs declares its own migration hash \("forged-hash"\)/,
      );
    });

    it('keeps legacy migrations and their own steps property/method untouched', async () => {
      writeMigration(
        '6000-LegacySteps.mjs',
        `export default class LegacySteps {
  steps = ['not', 'step', 'descriptors'];
  upUsed = [];
  downUsed = [];
  async up() { this.upUsed = [...this.steps]; }
  async down() { this.downUsed = [...this.steps]; }
}`,
      );
      writeMigration(
        '6100-LegacyStepsMethod.mjs',
        `export default {
  calls: [],
  steps() { return ['from-method']; },
  async up() { this.calls.push(['up', ...this.steps()]); },
  async down() { this.calls.push(['down', ...this.steps()]); },
};`,
      );
      writeMigration(
        '6200-LegacyNonBrandedSteps.mjs',
        `export default {
  steps: [{ name: 'fake', up: () => {}, down: () => {} }],
  async up() { this.upCalled = this.steps.length; },
  async down() { this.downCalled = this.steps.length; },
};`,
      );

      const migrations = await loadMigrationsFromDir(dir);
      expect(migrations.map((m) => m.name)).toEqual([
        '6000-LegacySteps',
        '6100-LegacyStepsMethod',
        '6200-LegacyNonBrandedSteps',
      ]);
      const [classMigration, methodMigration, arrayMigration] = migrations;
      expect(getStepMigrationSteps(classMigration)).toBeUndefined();
      expect(getStepMigrationSteps(methodMigration)).toBeUndefined();
      expect(getStepMigrationSteps(arrayMigration)).toBeUndefined();

      // The user's own steps property/method is preserved and usable.
      expect(classMigration.steps).toEqual(['not', 'step', 'descriptors']);
      await classMigration.up({} as never);
      await classMigration.down({} as never);
      expect((classMigration as any).upUsed).toEqual([
        'not',
        'step',
        'descriptors',
      ]);
      expect((classMigration as any).downUsed).toEqual([
        'not',
        'step',
        'descriptors',
      ]);

      expect(typeof methodMigration.steps).toBe('function');
      await methodMigration.up({} as never);
      await methodMigration.down({} as never);
      expect((methodMigration as any).calls).toEqual([
        ['up', 'from-method'],
        ['down', 'from-method'],
      ]);

      expect(arrayMigration.steps).toEqual([
        { name: 'fake', up: expect.any(Function), down: expect.any(Function) },
      ]);
      await arrayMigration.up({} as never);
      await arrayMigration.down({} as never);
      expect((arrayMigration as any).upCalled).toBe(1);
      expect((arrayMigration as any).downCalled).toBe(1);
    });
  });

  describe('missing directory (#103)', () => {
    it('fails clearly instead of returning []', async () => {
      // Previously a nonexistent directory looked like "No pending
      // migrations" — a typo in --dir was indistinguishable from an empty
      // directory.
      const missing = path.join(dir, 'no-such-dir');

      await expect(loadMigrationsFromDir(missing)).rejects.toThrow(
        /Migration directory does not exist: .*no-such-dir/,
      );
    });

    it('fails when the path is a file, not a directory', async () => {
      const filePath = path.join(dir, 'not-a-dir.ts');
      fs.writeFileSync(filePath, '', 'utf-8');

      await expect(loadMigrationsFromDir(filePath)).rejects.toThrow(
        /is not a directory/,
      );
    });

    it('still accepts an existing empty directory', async () => {
      expect(await loadMigrationsFromDir(dir)).toEqual([]);
    });
  });
});
