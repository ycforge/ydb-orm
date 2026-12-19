import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type_PrimitiveTypeId } from '@ydbjs/api/value';
import ts from 'typescript';
import {
  ExpectedTableSchema,
  YdbTableDescription,
} from '../schema/schema-sync.js';
import { formatCreateTableYql } from '../schema/yql-ddl.js';
import {
  escapeTemplateLiteral,
  PlannedMigration,
  planMigration,
  renderMigrationFile,
  renderMigrationModule,
  renderStepMigrationFile,
} from './migration-generator.js';

const expected: ExpectedTableSchema = {
  tableName: 'photos',
  columns: { uuid: 'Uuid', title: 'Utf8', width: 'Int32' },
  primaryKey: ['uuid'],
  indexes: [],
};

const withIndexes: ExpectedTableSchema = {
  ...expected,
  indexes: [
    { name: 'photos__title', columns: ['title'], unique: false },
    {
      name: 'photos__title_width',
      columns: ['title', 'width'],
      unique: false,
    },
  ],
};

const description = (
  columns: [string, Type_PrimitiveTypeId][],
  primaryKey: string[] = ['uuid'],
  extra: Partial<YdbTableDescription> = {},
): YdbTableDescription => ({ columns: new Map(columns), primaryKey, ...extra });

describe('planMigration', () => {
  it('plans CREATE TABLE when the table is missing', () => {
    const plan = planMigration([expected], [null]);

    expect(plan.up).toHaveLength(1);
    expect(plan.up[0]).toContain('CREATE TABLE photos');
    expect(plan.up[0]).toContain('PRIMARY KEY (uuid)');
    expect(plan.down).toEqual(['DROP TABLE photos']);
    expect(plan.warnings).toEqual([]);
  });

  it('plans ADD COLUMN / DROP COLUMN for missing columns', () => {
    const plan = planMigration(
      [expected],
      [description([['uuid', Type_PrimitiveTypeId.UUID]])],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos\n' +
        '  ADD COLUMN title Utf8,\n' +
        '  ADD COLUMN width Int32',
    ]);
    expect(plan.down).toEqual([
      'ALTER TABLE photos DROP COLUMN width',
      'ALTER TABLE photos DROP COLUMN title',
    ]);
  });

  it('warns on type mismatch and extra columns instead of changing them', () => {
    const plan = planMigration(
      [expected],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.INT32],
          ['width', Type_PrimitiveTypeId.INT32],
          ['legacy', Type_PrimitiveTypeId.UTF8],
        ]),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings.some((w) => w.includes('type mismatch'))).toBe(true);
    expect(plan.warnings.some((w) => w.includes('extra column "legacy"'))).toBe(
      true,
    );
  });

  it('warns on primary key mismatch', () => {
    const plan = planMigration(
      [expected],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid', 'title'],
        ),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.warnings.some((w) => w.includes('primary key mismatch'))).toBe(
      true,
    );
  });

  it('plans nothing when schema matches', () => {
    const plan = planMigration(
      [expected],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it('plans CREATE INDEX in up and DROP INDEX in down for missing indexes (#88)', () => {
    const plan = planMigration(
      [withIndexes],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos ADD INDEX photos__title GLOBAL SYNC ON (title)',
      'ALTER TABLE photos ADD INDEX photos__title_width GLOBAL SYNC ON (title, width)',
    ]);
    // down in reverse order: indexes are dropped before other rollbacks
    expect(plan.down).toEqual([
      'ALTER TABLE photos DROP INDEX photos__title_width',
      'ALTER TABLE photos DROP INDEX photos__title',
    ]);
    expect(plan.warnings).toEqual([]);
  });

  it('plans UNIQUE index DDL for missing unique indexes (#88)', () => {
    const plan = planMigration(
      [
        {
          ...expected,
          indexes: [
            { name: 'photos__title_uq', columns: ['title'], unique: true },
          ],
        },
      ],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos ADD INDEX photos__title_uq GLOBAL UNIQUE SYNC ON (title)',
    ]);
    expect(plan.down).toEqual([
      'ALTER TABLE photos DROP INDEX photos__title_uq',
    ]);
  });

  it('plans ADD INDEX without UNIQUE when the missing index omits the flag', () => {
    const indexes = [
      { name: 'photos__title_width', columns: ['title', 'width'] },
    ] as unknown as ExpectedTableSchema['indexes'];
    const plan = planMigration(
      [{ ...expected, indexes }],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos ADD INDEX photos__title_width GLOBAL SYNC ON (title, width)',
    ]);
    expect(plan.down).toEqual([
      'ALTER TABLE photos DROP INDEX photos__title_width',
    ]);
    expect(plan.up[0]).not.toContain('UNIQUE');
  });

  it('plans CREATE TABLE with GLOBAL UNIQUE SYNC for unique indexes', () => {
    const indexes = [
      { name: 'photos__title_uq', columns: ['title'], unique: true },
      { name: 'photos__title', columns: ['title'], unique: false },
      { name: 'photos__width', columns: ['width'] },
    ] as unknown as ExpectedTableSchema['indexes'];
    const plan = planMigration([{ ...expected, indexes }], [null]);

    expect(plan.up).toEqual([
      'CREATE TABLE photos (\n' +
        '  uuid Uuid,\n' +
        '  title Utf8,\n' +
        '  width Int32,\n' +
        '\n' +
        '  INDEX photos__title_uq GLOBAL UNIQUE SYNC ON (title),\n' +
        '  INDEX photos__title GLOBAL SYNC ON (title),\n' +
        '  INDEX photos__width GLOBAL SYNC ON (width),\n' +
        '\n' +
        '  PRIMARY KEY (uuid)\n' +
        ')',
    ]);
    expect(plan.down).toEqual(['DROP TABLE photos']);
    expect(plan.warnings).toEqual([]);
    expect(plan.up[0]).not.toContain('UNIQUE INDEX');
  });

  it('never drops extra indexes and warns instead (#88)', () => {
    const plan = planMigration(
      [withIndexes],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          {
            indexes: [
              { name: 'legacy_index', columns: ['uuid'], unique: false },
              { name: 'photos__title', columns: ['title'], unique: false },
              {
                name: 'photos__title_width',
                columns: ['title', 'width'],
                unique: false,
              },
            ],
          },
        ),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings).toEqual([
      'Table "photos" has extra index "legacy_index" — not dropped automatically',
    ]);
  });

  it('only diagnoses mismatches of existing indexes (#88)', () => {
    const plan = planMigration(
      [withIndexes],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          {
            indexes: [
              { name: 'photos__title', columns: ['title'], unique: true },
              {
                name: 'photos__title_width',
                columns: ['width'],
                unique: false,
              },
            ],
          },
        ),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings.some((w) => w.includes('unique flag mismatch'))).toBe(
      true,
    );
    expect(
      plan.warnings.some(
        (w) =>
          w.includes('columns mismatch') &&
          w.includes('recreate the index manually'),
      ),
    ).toBe(true);
  });

  it('plans SET TTL in up and RESET TTL in down when DB has no TTL (#88)', () => {
    const ttlSchema: ExpectedTableSchema = {
      ...expected,
      ttl: { interval: 'PT2H', column: 'title' },
    };
    const plan = planMigration(
      [ttlSchema],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos SET (TTL = Interval("PT2H") ON title)',
    ]);
    expect(plan.down).toEqual(['ALTER TABLE photos RESET (TTL)']);
    expect(plan.warnings).toEqual([]);
  });

  it('plans TTL replacement and restores old settings in down (#88)', () => {
    const ttlSchema: ExpectedTableSchema = {
      ...expected,
      ttl: { interval: 'P1D', column: 'title' },
    };
    const plan = planMigration(
      [ttlSchema],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          {
            ttl: {
              column: 'width_col',
              expireAfterSeconds: 7200,
              unit: 'seconds',
            },
          },
        ),
      ],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos SET (TTL = Interval("P1D") ON title)',
    ]);
    // down restores the previous TTL settings from DescribeTable
    expect(plan.down).toEqual([
      'ALTER TABLE photos SET (TTL = Interval("PT2H") ON width_col AS SECONDS)',
    ]);
  });

  it('restores fractional TTL exactly in down without rounding (#88)', () => {
    const ttlSchema: ExpectedTableSchema = {
      ...expected,
      ttl: { interval: 'P1D', column: 'title' },
    };
    const plan = planMigration(
      [ttlSchema],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          { ttl: { column: 'width_col', expireAfterSeconds: 1.5 } },
        ),
      ],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE photos SET (TTL = Interval("P1D") ON title)',
    ]);
    // Regression of YDB Interval microsecond precision: the previous
    // conversion via secondsToIsoDuration rounded 1.5s to "PT2S" and broke
    // rollback. down must restore the fractional TTL exactly ("PT1.5S").
    expect(plan.down).toEqual([
      'ALTER TABLE photos SET (TTL = Interval("PT1.5S") ON width_col)',
    ]);
  });

  it('does not reset extra TTL without entity metadata and warns (#88)', () => {
    const plan = planMigration(
      [expected],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          { ttl: { column: 'title', expireAfterSeconds: 7200 } },
        ),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings).toEqual([
      'Table "photos" has extra TTL on column "title" — not reset automatically',
    ]);
  });
});

describe('planMigration composite primary key order (#89)', () => {
  const composite: ExpectedTableSchema = {
    tableName: 'tenant_objects',
    columns: { tenant_id: 'Utf8', id: 'Uuid' },
    primaryKey: ['tenant_id', 'id'],
    indexes: [],
  };

  const compositeDescription = (primaryKey: string[]) =>
    description(
      [
        ['tenant_id', Type_PrimitiveTypeId.UTF8],
        ['id', Type_PrimitiveTypeId.UUID],
      ],
      primaryKey,
    );

  it('plans nothing for identical composite PKs', () => {
    const plan = planMigration(
      [composite],
      [compositeDescription(['tenant_id', 'id'])],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it('warns on reordered composite PK without generating DDL (#89)', () => {
    const plan = planMigration(
      [composite],
      [compositeDescription(['id', 'tenant_id'])],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    // A manual migration instead of dangerous auto-generated DDL
    expect(plan.warnings).toEqual([
      'Table "tenant_objects": primary key column order mismatch: ' +
        'expected [tenant_id, id], actual [id, tenant_id] — ' +
        'YDB cannot alter or reorder a primary key, manual rebuild required ' +
        '(create/copy/rename); no DDL is generated',
    ]);
  });

  it('lists missing and extra PK columns in the warning (#89)', () => {
    const plan = planMigration(
      [composite],
      [compositeDescription(['id', 'legacy_id'])],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.warnings.some((w) => w.includes('missing [tenant_id]'))).toBe(
      true,
    );
    expect(
      plan.warnings.some((w) => w.includes('unexpected [legacy_id]')),
    ).toBe(true);
    expect(plan.warnings.every((w) => w.includes('manual rebuild'))).toBe(true);
  });
});

describe('planMigration input validation (#102)', () => {
  it('rejects non-array inputs with a clear error', () => {
    const wrongExpected = () =>
      planMigration(
        expected as unknown as ExpectedTableSchema[],
        undefined as unknown as (YdbTableDescription | null)[],
      );
    expect(wrongExpected).toThrow(TypeError);
    expect(wrongExpected).toThrow(/"expected" must be an array/);

    const wrongExisting = () =>
      planMigration(
        [expected],
        null as unknown as (YdbTableDescription | null)[],
      );
    expect(wrongExisting).toThrow(TypeError);
    expect(wrongExisting).toThrow(/"existing" must be an array/);
  });

  it('rejects mismatched array lengths instead of matching positionally', () => {
    expect(() => planMigration([expected], [])).toThrow(
      /"expected" \(1\) and "existing" \(0\) must have the same length/,
    );
    expect(() => planMigration([], [null])).toThrow(
      /"expected" \(0\) and "existing" \(1\) must have the same length/,
    );
  });

  it('mentions the involved tables in the length-mismatch error', () => {
    expect(() => planMigration([expected], [])).toThrow(/photos/);
  });
});

/**
 * #23: probable column renames in migration:generate.
 */
describe('planMigration: rename suggestions (#23)', () => {
  // The entity renamed label -> title (type preserved)
  const renameExpected: ExpectedTableSchema = {
    tableName: 'photos',
    columns: { uuid: 'Uuid', title: 'Utf8' },
    primaryKey: ['uuid'],
    indexes: [],
  };
  const dbWithLabel = description([
    ['uuid', Type_PrimitiveTypeId.UUID],
    ['label', Type_PrimitiveTypeId.UTF8],
  ]);

  it('emits a suggestion and suppresses ADD/DROP for a likely rename', () => {
    const plan = planMigration([renameExpected], [dbWithLabel]);

    expect(plan.suggestions).toEqual([
      'ALTER TABLE photos RENAME COLUMN label TO title',
    ]);
    // No ADD is generated for the renamed column
    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(
      plan.warnings.some((w) => w.includes('may have been renamed to "title"')),
    ).toBe(true);
    // The extra column is still honestly listed as extra and not dropped
    expect(plan.warnings.some((w) => w.includes('extra column "label"'))).toBe(
      true,
    );
  });

  it('does not guess with several candidates and keeps ADD/DROP', () => {
    const plan = planMigration(
      [
        {
          tableName: 'photos',
          columns: { uuid: 'Uuid', title: 'Utf8', flag: 'Bool' },
          primaryKey: ['uuid'],
          indexes: [],
        },
      ],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['label', Type_PrimitiveTypeId.UTF8],
          ['legacy_flag', Type_PrimitiveTypeId.BOOL],
        ]),
      ],
    );

    expect(plan.suggestions).toEqual([]);
    expect(plan.up).toEqual([
      'ALTER TABLE photos\n' +
        '  ADD COLUMN title Utf8,\n' +
        '  ADD COLUMN flag Bool',
    ]);
    expect(plan.down).toEqual([
      'ALTER TABLE photos DROP COLUMN flag',
      'ALTER TABLE photos DROP COLUMN title',
    ]);
    expect(plan.warnings.filter((w) => w.includes('renamed'))).toEqual([]);
  });

  it('keeps plain ADD/DROP behavior when types differ (unrelated add/drop)', () => {
    const plan = planMigration(
      [{ ...renameExpected, columns: { uuid: 'Uuid', title: 'Int32' } }],
      [dbWithLabel],
    );

    expect(plan.suggestions).toEqual([]);
    expect(plan.up).toEqual(['ALTER TABLE photos ADD COLUMN title Int32']);
    expect(plan.down).toEqual(['ALTER TABLE photos DROP COLUMN title']);
    expect(plan.warnings).toEqual([
      'Table "photos" has extra column "label" — not dropped automatically',
    ]);
  });

  it('does not treat PK changes as a rename (#23)', () => {
    const plan = planMigration(
      [{ ...renameExpected, primaryKey: ['uuid', 'title'] }],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['label', Type_PrimitiveTypeId.UTF8],
          ],
          ['uuid', 'label'],
        ),
      ],
    );

    expect(plan.suggestions).toEqual([]);
    // No hint — the PK mismatch is handled the previous way:
    // the column is added with a plain ADD, the PK requires a manual migration.
    expect(plan.up).toEqual(['ALTER TABLE photos ADD COLUMN title Utf8']);
    expect(plan.down).toEqual(['ALTER TABLE photos DROP COLUMN title']);
    expect(plan.warnings.some((w) => w.includes('primary key mismatch'))).toBe(
      true,
    );
    expect(plan.warnings.some((w) => w.includes('renamed'))).toBe(false);
  });

  it('does not treat TTL changes as a rename (#23)', () => {
    const plan = planMigration(
      [
        {
          ...renameExpected,
          ttl: { interval: 'PT1H', column: 'title' },
        },
      ],
      [dbWithLabel],
    );

    expect(plan.suggestions).toEqual([]);
    // The normal path: ADD column + set TTL from metadata
    expect(plan.up).toEqual([
      'ALTER TABLE photos ADD COLUMN title Utf8',
      'ALTER TABLE photos SET (TTL = Interval("PT1H") ON title)',
    ]);
    expect(plan.down).toEqual([
      'ALTER TABLE photos RESET (TTL)',
      'ALTER TABLE photos DROP COLUMN title',
    ]);
  });

  it('does not treat index changes as a rename (#23)', () => {
    const plan = planMigration(
      [
        {
          ...renameExpected,
          indexes: [
            { name: 'photos__title', columns: ['title'], unique: false },
          ],
        },
      ],
      [dbWithLabel],
    );

    expect(plan.suggestions).toEqual([]);
    expect(plan.up).toEqual([
      'ALTER TABLE photos ADD COLUMN title Utf8',
      'ALTER TABLE photos ADD INDEX photos__title GLOBAL SYNC ON (title)',
    ]);
  });
});

describe('renderMigrationFile', () => {
  it('renders a migration class with up/down statements', () => {
    const content = renderMigrationFile(
      'CreatePhotos1000',
      '1000-CreatePhotos',
      {
        up: ['CREATE TABLE `photos` (`uuid` Uuid, PRIMARY KEY (`uuid`))'],
        down: ['DROP TABLE `photos`'],
        warnings: ['Table "photos": something odd'],
      },
    );

    expect(content).toContain('export class CreatePhotos1000');
    expect(content).toContain(`readonly name = "1000-CreatePhotos";`);
    expect(content).toContain(
      'await executeSql(executor, "CREATE TABLE `photos` (`uuid` Uuid, PRIMARY KEY (`uuid`))");',
    );
    expect(content).toContain(
      'await executeSql(executor, "DROP TABLE `photos`");',
    );
    expect(content).toContain('WARNING: Table "photos": something odd');
  });

  it('renders placeholder comments for an empty plan', () => {
    const content = renderMigrationFile('Empty1000', '1000-Empty', {
      up: [],
      down: [],
      warnings: [],
    });

    expect(content.match(/no statements — fill in manually/g)).toHaveLength(2);
  });

  it('#23: renders rename as a comment suggestion only — never executable', () => {
    const content = renderMigrationFile('RenameLabel1000', '1000-RenameLabel', {
      up: [],
      down: [],
      warnings: [
        'Table "photos" column "label" may have been renamed to "title" — ' +
          'ADD/DROP suppressed for this pair, see SUGGESTION in the generated migration',
      ],
      suggestions: ['ALTER TABLE `photos` RENAME COLUMN `label` TO `title`'],
    });

    // The hint is visible in both directions and explicitly marked as not applied
    expect(content).toContain(
      '// SUGGESTION (not applied automatically): possible column rename detected.',
    );
    expect(
      content.match(
        /\/\/ {3}ALTER TABLE `photos` RENAME COLUMN `label` TO `title`;/g,
      ),
    ).toHaveLength(2);
    // RENAME is not executed automatically
    expect(content.match(/await executeSql/g) ?? []).toHaveLength(0);
    // The "no statements" placeholder is not needed — the body is taken by the hint
    expect(content).not.toContain('no statements');
  });

  it('#23: keeps executable statements alongside the suggestion block', () => {
    const content = renderMigrationFile('Mixed1000', '1000-Mixed', {
      up: [
        'ALTER TABLE `photos` ADD INDEX `photos__uuid` GLOBAL SYNC ON (`uuid`)',
      ],
      down: ['ALTER TABLE `photos` DROP INDEX `photos__uuid`'],
      warnings: [],
      suggestions: ['ALTER TABLE `photos` RENAME COLUMN `a` TO `b`'],
    });

    expect(content).toContain(
      'await executeSql(executor, "ALTER TABLE `photos` ADD INDEX',
    );
    expect(content).toContain(
      'await executeSql(executor, "ALTER TABLE `photos` DROP INDEX',
    );
    // No executeSql contains RENAME COLUMN
    for (const line of content.split('\n')) {
      if (line.includes('await executeSql')) {
        expect(line.includes('RENAME COLUMN')).toBe(false);
      }
    }
  });
});

describe('encryption schema migration generation (contract M.2)', () => {
  const expected: ExpectedTableSchema = {
    tableName: 'entity_with_envelope',
    columns: { id: 'Uuid', _ydb_enc_scheme: 'Utf8', _ydb_envelope: 'Bytes' },
    primaryKey: ['id'],
    indexes: [],
    optionalColumns: ['_ydb_enc_scheme', '_ydb_envelope'],
  };

  it('adds envelope columns as optional and keeps reserved names out of rename hints', () => {
    const plan = planMigration(
      [expected],
      [
        {
          columns: new Map([['id', Type_PrimitiveTypeId.UUID]]),
          primaryKey: ['id'],
          indexes: [],
        },
      ],
    );
    const up = plan.up.join('\n');
    expect(up).toContain('ADD COLUMN _ydb_enc_scheme Utf8?');
    expect(up).toContain('ADD COLUMN _ydb_envelope Bytes?');
    expect(plan.suggestions ?? []).toEqual([]);
    expect(plan.warnings.some((w) => w.includes('renamed'))).toBe(false);
  });
});

describe('operation-level plan (#313)', () => {
  it('emits one deterministic pair per planning branch and keeps flat arrays', () => {
    const createPlan = planMigration([expected], [null]);
    expect(createPlan.operations).toEqual([
      {
        name: 'create-table-photos',
        up: createPlan.up[0],
        down: 'DROP TABLE photos',
      },
    ]);
    expect(createPlan.up).toHaveLength(1);
    expect(createPlan.down).toEqual(['DROP TABLE photos']);

    const addColumnsPlan = planMigration(
      [expected],
      [description([['uuid', Type_PrimitiveTypeId.UUID]])],
    );
    expect(addColumnsPlan.operations).toEqual([
      {
        name: 'add-columns-photos',
        up:
          'ALTER TABLE photos\n' +
          '  ADD COLUMN title Utf8,\n' +
          '  ADD COLUMN width Int32',
        // reverse column order, one combined ALTER statement
        down:
          'ALTER TABLE photos\n' +
          '  DROP COLUMN width,\n' +
          '  DROP COLUMN title',
      },
    ]);
    // Legacy flat arrays unchanged (separate DROP statements, reverse order).
    expect(addColumnsPlan.down).toEqual([
      'ALTER TABLE photos DROP COLUMN width',
      'ALTER TABLE photos DROP COLUMN title',
    ]);

    const indexPlan = planMigration(
      [withIndexes],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );
    expect(indexPlan.operations).toEqual([
      {
        name: 'add-index-photos-photos__title',
        up: 'ALTER TABLE photos ADD INDEX photos__title GLOBAL SYNC ON (title)',
        down: 'ALTER TABLE photos DROP INDEX photos__title',
      },
      {
        name: 'add-index-photos-photos__title_width',
        up: 'ALTER TABLE photos ADD INDEX photos__title_width GLOBAL SYNC ON (title, width)',
        down: 'ALTER TABLE photos DROP INDEX photos__title_width',
      },
    ]);
  });

  it('emits set/change TTL pairs', () => {
    const ttlSchema: ExpectedTableSchema = {
      ...expected,
      ttl: { interval: 'PT2H', column: 'title' },
    };
    const missing = planMigration(
      [ttlSchema],
      [
        description([
          ['uuid', Type_PrimitiveTypeId.UUID],
          ['title', Type_PrimitiveTypeId.UTF8],
          ['width', Type_PrimitiveTypeId.INT32],
        ]),
      ],
    );
    expect(missing.operations).toEqual([
      {
        name: 'set-ttl-photos',
        up: 'ALTER TABLE photos SET (TTL = Interval("PT2H") ON title)',
        down: 'ALTER TABLE photos RESET (TTL)',
      },
    ]);

    const changed = planMigration(
      [{ ...expected, ttl: { interval: 'P1D', column: 'title' } }],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          {
            ttl: {
              column: 'width_col',
              expireAfterSeconds: 7200,
              unit: 'seconds',
            },
          },
        ),
      ],
    );
    expect(changed.operations).toEqual([
      {
        name: 'change-ttl-photos',
        up: 'ALTER TABLE photos SET (TTL = Interval("P1D") ON title)',
        down: 'ALTER TABLE photos SET (TTL = Interval("PT2H") ON width_col AS SECONDS)',
      },
    ]);
  });

  it('is deterministic across repeated plans', () => {
    const first = planMigration([expected], [null]);
    const second = planMigration([expected], [null]);
    expect(first.operations).toEqual(second.operations);
  });
});

describe('renderStepMigrationFile (#313)', () => {
  const planFor = (
    operations: Array<{ name: string; up: string; down: string }>,
  ) => ({
    up: operations.map((o) => o.up),
    down: operations.map((o) => o.down).reverse(),
    warnings: [] as string[],
    operations,
  });

  it('renders paired step()/ddl() declarations', () => {
    const content = renderStepMigrationFile(
      'AddColumns1000',
      '1000-AddColumns',
      planFor([
        {
          name: 'add-columns-users',
          up: 'ALTER TABLE `users` ADD COLUMN `display_name` Utf8',
          down: 'ALTER TABLE `users` DROP COLUMN `display_name`',
        },
      ]),
    );

    expect(content).toContain("import { ddl, step } from '@ycforge/ydb-orm';");
    expect(content).toContain('import type { YdbStepMigrationDefinition }');
    expect(content).toContain("name: '1000-AddColumns',");
    expect(content).toContain("step('add-columns-users', {");
    // Caller-supplied SQL is emitted verbatim: no re-indentation (#319).
    expect(content).toContain(
      '      up: ddl(`ALTER TABLE \\`users\\` ADD COLUMN \\`display_name\\` Utf8`),',
    );
    expect(content).toContain(
      '      down: ddl(`ALTER TABLE \\`users\\` DROP COLUMN \\`display_name\\``),',
    );
    expect(content).toContain('export default migration;');
    // Generated migrations never use force.
    expect(content).not.toContain('force');
  });

  it('escapes backslashes, backticks and ${ in TS template literals', () => {
    const content = renderStepMigrationFile(
      'Escaped1000',
      '1000-Escaped',
      planFor([
        {
          name: 'escaped',
          up: "CREATE TABLE `t` (`id` Int32); SELECT 'a\\\\b' WHERE x = `${y}`",
          down: 'DROP TABLE `t`',
        },
      ]),
    );

    expect(content).toContain('\\`t\\`');
    expect(content).toContain("'a\\\\\\\\b'");
    expect(content).toContain('\\${y}');
    expect(escapeTemplateLiteral('a\\b`c${d}')).toBe('a\\\\b\\`c\\${d}');
  });

  it('renders warnings and rename suggestions as comments only', () => {
    const plan = {
      up: ['ALTER TABLE `photos` ADD COLUMN `title` Utf8'],
      down: ['ALTER TABLE `photos` DROP COLUMN `title`'],
      warnings: ['Table "photos": something odd'],
      suggestions: ['ALTER TABLE `photos` RENAME COLUMN `label` TO `title`'],
      operations: [
        {
          name: 'add-columns-photos',
          up: 'ALTER TABLE `photos` ADD COLUMN `title` Utf8',
          down: 'ALTER TABLE `photos` DROP COLUMN `title`',
        },
      ],
    };
    const content = renderStepMigrationFile('Mixed1000', '1000-Mixed', plan);

    expect(content).toContain('WARNING: Table "photos": something odd');
    expect(content).toContain(
      '// SUGGESTION (not applied automatically): possible column rename detected.',
    );
    expect(content).toContain(
      '//   ALTER TABLE `photos` RENAME COLUMN `label` TO `title`;',
    );
    for (const line of content.split('\n')) {
      if (line.includes('ddl(`')) {
        expect(line).not.toContain('RENAME COLUMN');
      }
    }
  });

  it('requires a non-empty operations array', () => {
    expect(() =>
      renderStepMigrationFile('Empty1000', '1000-Empty', {
        up: [],
        down: [],
        warnings: [],
      }),
    ).toThrow(/non-empty plan.operations/);
  });

  it('legacy renderMigrationFile stays byte-identical', () => {
    const legacyPlan = {
      up: ['CREATE TABLE `photos` (`uuid` Uuid, PRIMARY KEY (`uuid`))'],
      down: ['DROP TABLE `photos`'],
      warnings: ['Table "photos": extra column "legacy"'],
    };
    const content = renderMigrationFile(
      'CreatePhotos1000',
      '1000-CreatePhotos',
      legacyPlan,
    );
    expect(content)
      .toBe(`import type { YdbMigration, YdbExecutor } from '@ycforge/ydb-orm';
import { executeSql } from '@ycforge/ydb-orm';

/**
 * Migration: 1000-CreatePhotos
 * WARNING: Table "photos": extra column "legacy"
 */
export class CreatePhotos1000 implements YdbMigration {
  readonly name = "1000-CreatePhotos";

  async up(executor: YdbExecutor): Promise<void> {
    await executeSql(executor, "CREATE TABLE \`photos\` (\`uuid\` Uuid, PRIMARY KEY (\`uuid\`))");
  }

  async down(executor: YdbExecutor): Promise<void> {
    await executeSql(executor, "DROP TABLE \`photos\`");
  }
}
`);
  });
});

describe('formatted migration module generation', () => {
  const usersSchema: ExpectedTableSchema = {
    tableName: 'id_users',
    columns: {
      uuid: 'Uuid',
      email: 'Utf8',
      first_name: 'Utf8',
      last_name: 'Utf8',
      created_at: 'Timestamp',
      updated_at: 'Timestamp',
    },
    primaryKey: ['uuid'],
    indexes: [
      { name: 'by_email', columns: ['email'], unique: true },
      {
        name: 'by_created_at',
        columns: ['created_at'],
        unique: false,
      },
    ],
  };

  const sessionsSchema: ExpectedTableSchema = {
    tableName: 'id_sessions',
    columns: {
      uuid: 'Uuid',
      user_uuid: 'Uuid',
      expires_at: 'Timestamp',
    },
    primaryKey: ['uuid'],
    indexes: [{ name: 'by_user', columns: ['user_uuid'], unique: false }],
    ttl: { interval: 'PT2H', column: 'expires_at' },
  };

  it('renders a readable golden module with nested multiline template literals', () => {
    const plan = planMigration([usersSchema, sessionsSchema], [null, null]);
    const content = renderMigrationModule(
      'Baseline0001',
      '0001-baseline',
      plan,
    );

    const expected = [
      "import { ddl, step } from '@ycforge/ydb-orm';",
      "import type { YdbStepMigrationDefinition } from '@ycforge/ydb-orm';",
      '',
      '/**',
      ' * Migration: 0001-baseline',
      ' */',
      'const migration: YdbStepMigrationDefinition = {',
      "  name: '0001-baseline',",
      '  steps: [',
      "    step('create-table-id_users', {",
      '      up: ddl(`',
      '        CREATE TABLE id_users (',
      '          uuid Uuid,',
      '          email Utf8,',
      '          first_name Utf8,',
      '          last_name Utf8,',
      '          created_at Timestamp,',
      '          updated_at Timestamp,',
      '',
      '          INDEX by_email GLOBAL UNIQUE SYNC ON (email),',
      '          INDEX by_created_at GLOBAL SYNC ON (created_at),',
      '',
      '          PRIMARY KEY (uuid)',
      '        )',
      '      `),',
      '      down: ddl(`',
      '        DROP TABLE id_users',
      '      `),',
      '    }),',
      "    step('create-table-id_sessions', {",
      '      up: ddl(`',
      '        CREATE TABLE id_sessions (',
      '          uuid Uuid,',
      '          user_uuid Uuid,',
      '          expires_at Timestamp,',
      '',
      '          INDEX by_user GLOBAL SYNC ON (user_uuid),',
      '',
      '          PRIMARY KEY (uuid)',
      '        )',
      '        WITH (',
      '          TTL = Interval("PT2H") ON expires_at',
      '        )',
      '      `),',
      '      down: ddl(`',
      '        DROP TABLE id_sessions',
      '      `),',
      '    }),',
      '  ],',
      '};',
      '',
      'export default migration;',
      '',
    ].join('\n');

    expect(content).toBe(expected);
    expect(renderStepMigrationFile('Baseline0001', '0001-baseline', plan)).toBe(
      expected,
    );
    for (const line of content.split('\n')) {
      expect(line).toBe(line.trimEnd());
    }
  });

  it('is deterministic across repeated plans and renders', () => {
    const first = renderMigrationModule(
      'Baseline0001',
      '0001-baseline',
      planMigration([usersSchema], [null]),
    );
    const second = renderMigrationModule(
      'Baseline0001',
      '0001-baseline',
      planMigration([usersSchema], [null]),
    );
    expect(first).toBe(second);
  });

  it('safely serializes identifiers with backticks, backslashes, ${...} and keywords', () => {
    const specialSchema: ExpectedTableSchema = {
      tableName: 'app${x}`\\',
      columns: {
        id: 'Uuid',
        'a`b': 'Utf8',
        'c\\d': 'Utf8',
        select: 'Utf8',
      },
      primaryKey: ['id'],
      indexes: [
        {
          name: 'idx${n}',
          columns: ['select'],
          unique: true,
          cover: ['a`b'],
        },
      ],
    };
    const plan = planMigration([specialSchema], [null]);
    const content = renderStepMigrationFile(
      'Special0001',
      '0001-special',
      plan,
    );
    const yql = formatCreateTableYql(specialSchema);

    expect(yql).toContain('  `select` Utf8,');
    expect(yql).toContain('  `a\\`b` Utf8,');
    expect(yql).toContain('  `c\\\\d` Utf8,');
    expect(content).toContain('\\${x}');
    expect(content).toContain('\\${n}');
    for (const line of yql.split('\n')) {
      expect(content).toContain(`        ${escapeTemplateLiteral(line)}`);
    }

    const tempFile = path.join(
      os.tmpdir(),
      `ydb-orm-migration-${process.pid}-${Date.now()}.mts`,
    );
    fs.writeFileSync(tempFile, content, 'utf-8');
    try {
      const check = spawnSync(process.execPath, ['--check', tempFile], {
        encoding: 'utf-8',
      });
      expect(check.status).toBe(0);
      expect(check.stderr).toBe('');
    } finally {
      fs.rmSync(tempFile, { force: true });
    }
  });
});

describe('planMigration COVER drift (#319)', () => {
  const coverSchema: ExpectedTableSchema = {
    tableName: 'covered',
    columns: { uuid: 'Uuid', title: 'Utf8', width: 'Int32' },
    primaryKey: ['uuid'],
    indexes: [
      {
        name: 'covered__title',
        columns: ['title'],
        unique: false,
        cover: ['width'],
      },
    ],
  };

  it('warns on COVER drift of an existing index and generates no DDL', () => {
    const plan = planMigration(
      [coverSchema],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          {
            indexes: [
              { name: 'covered__title', columns: ['title'], unique: false },
            ],
          },
        ),
      ],
    );

    expect(plan.up).toEqual([]);
    expect(plan.down).toEqual([]);
    expect(plan.operations).toEqual([]);
    expect(plan.warnings).toEqual([
      'Table "covered" index "covered__title": cover mismatch (expected [width], actual []) — recreate the index manually if needed',
    ]);
  });

  it('treats absent and empty COVER as equivalent', () => {
    const emptyCover: ExpectedTableSchema = {
      ...coverSchema,
      indexes: [
        {
          name: 'covered__title',
          columns: ['title'],
          unique: false,
          cover: [],
        },
      ],
    };
    const plan = planMigration(
      [emptyCover],
      [
        description(
          [
            ['uuid', Type_PrimitiveTypeId.UUID],
            ['title', Type_PrimitiveTypeId.UTF8],
            ['width', Type_PrimitiveTypeId.INT32],
          ],
          ['uuid'],
          {
            indexes: [
              { name: 'covered__title', columns: ['title'], unique: false },
            ],
          },
        ),
      ],
    );

    expect(plan.warnings).toEqual([]);
    expect(plan.operations).toEqual([]);
  });
});

const INJECTED_FLAG = '__ydbOrmMigrationInjected';
const INJECTED_CODE = `globalThis.${INJECTED_FLAG} = true;`;

const STUB_SOURCE = `
export const ddl = (sql, opts) => ({ kind: 'ddl', sql, force: opts?.force === true });
export const step = (name, actions) => ({ name, up: actions.up, down: actions.down });
export const executeSql = async (executor, sql) => { executor.calls.push(sql); };
`;

/** Transpiles a generated TS module to ESM JS, pointing its runtime import at the stub. */
function transpileGenerated(content: string): string {
  return ts
    .transpileModule(content, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    })
    .outputText.replace(/(['"])@ycforge\/ydb-orm\1/g, "'./stub.mjs'");
}

/** Loads a generated module for real: any injected code would execute here. */
async function loadGeneratedModule(
  content: string,
): Promise<Record<string, any>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-gen-'));
  try {
    fs.writeFileSync(path.join(dir, 'stub.mjs'), STUB_SOURCE);
    const file = path.join(dir, 'migration.mjs');
    fs.writeFileSync(file, transpileGenerated(content));
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertParsesAsModule(content: string): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ydb-orm-check-'));
  try {
    const file = path.join(dir, 'migration.mts');
    fs.writeFileSync(file, content, 'utf-8');
    const check = spawnSync(process.execPath, ['--check', file], {
      encoding: 'utf-8',
    });
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function stepSql(mod: Record<string, any>) {
  return (mod.default.steps as any[]).map((s) => ({
    name: s.name as string,
    up: s.up.sql as string,
    down: s.down.sql as string,
  }));
}

describe('generated module safety (#319)', () => {
  const hostileWarnings = [
    `Table "t" has extra column "x */ ${INJECTED_CODE} /*"`,
    `line one\n${INJECTED_CODE}\r\nline three\u2028${INJECTED_CODE}\u2029end`,
  ];
  const hostileName = `0001-hostile */ ${INJECTED_CODE} /*`;
  const hostilePlan = (): PlannedMigration => ({
    up: ['CREATE TABLE `t` (`id` Int32, PRIMARY KEY (`id`))'],
    down: ['DROP TABLE `t`'],
    warnings: hostileWarnings,
    suggestions: [
      `ALTER TABLE \`t\` RENAME COLUMN \`a\n*/ ${INJECTED_CODE} //\` TO \`b\``,
      `ALTER TABLE \`t\` RENAME COLUMN \`c\u2028${INJECTED_CODE}\` TO \`d\``,
    ],
    operations: [
      {
        name: `op\n${INJECTED_CODE}\u2028'quoted'`,
        up: 'CREATE TABLE `t` (`id` Int32, PRIMARY KEY (`id`))',
        down: 'DROP TABLE `t`',
      },
    ],
  });

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[INJECTED_FLAG];
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[INJECTED_FLAG];
  });

  it('keeps hostile warnings, suggestions and names inside comments (step module)', async () => {
    const content = renderStepMigrationFile(
      'Hostile0001',
      hostileName,
      hostilePlan(),
    );

    assertParsesAsModule(content);
    const mod = await loadGeneratedModule(content);
    expect(mod.default.name).toBe(hostileName);
    expect(stepSql(mod)).toEqual([
      {
        name: `op\n${INJECTED_CODE}\u2028'quoted'`,
        up: 'CREATE TABLE `t` (`id` Int32, PRIMARY KEY (`id`))',
        down: 'DROP TABLE `t`',
      },
    ]);
    expect(
      (globalThis as Record<string, unknown>)[INJECTED_FLAG],
    ).toBeUndefined();
  });

  it('keeps hostile warnings and suggestions inside comments (legacy module)', async () => {
    const content = renderMigrationFile(
      'HostileLegacy0001',
      hostileName,
      hostilePlan(),
    );

    assertParsesAsModule(content);
    const mod = await loadGeneratedModule(content);
    const instance = new mod.HostileLegacy0001();
    const executor = { calls: [] as string[] };
    await instance.up(executor);
    await instance.down(executor);
    expect(instance.name).toBe(hostileName);
    expect(executor.calls).toEqual([
      'CREATE TABLE `t` (`id` Int32, PRIMARY KEY (`id`))',
      'DROP TABLE `t`',
    ]);
    expect(
      (globalThis as Record<string, unknown>)[INJECTED_FLAG],
    ).toBeUndefined();
  });

  it('renders every physical line of hostile diagnostics as a comment', () => {
    const content = renderStepMigrationFile(
      'Hostile0001',
      hostileName,
      hostilePlan(),
    );
    const header = content.slice(
      content.indexOf('/**'),
      content.indexOf('const migration'),
    );
    const headerLines = header.split('\n');
    expect(headerLines.some((line) => line.includes(INJECTED_CODE))).toBe(true);
    for (const line of headerLines) {
      expect(/^(\s\*|\/\*\*|\/\/|$)/.test(line)).toBe(true);
    }
  });

  it('keeps the generated migration name a single escaped JS string', async () => {
    const name = "0002-it's \\ `quoted`";
    const content = renderStepMigrationFile(
      'Quoted0002',
      name,
      planFor([
        { name: "it's \\ `x`", up: 'DROP TABLE `a`', down: 'DROP TABLE `a`' },
      ]),
    );
    assertParsesAsModule(content);
    const mod = await loadGeneratedModule(content);
    expect(mod.default.name).toBe(name);
    expect(mod.default.steps[0].name).toBe("it's \\ `x`");
  });

  it('rejects class names that are not safe JavaScript identifiers (legacy)', () => {
    const legacy: PlannedMigration = { up: [], down: [], warnings: [] };
    for (const className of [
      '',
      'Bad Name',
      '1Leading',
      'class',
      'YdbMigration',
      'executeSql',
      `A${INJECTED_CODE}`,
      'A*/B',
      'A\nB',
      'A\u2028B',
      'A\u200BB',
    ]) {
      expect(() => renderMigrationFile(className, '0001-x', legacy)).toThrow(
        TypeError,
      );
    }
  });

  it('accepts valid Unicode ECMAScript identifiers in the legacy renderer', async () => {
    const legacy: PlannedMigration = {
      up: ['CREATE TABLE `t` (`id` Int32, PRIMARY KEY (`id`))'],
      down: ['DROP TABLE `t`'],
      warnings: [],
    };
    for (const className of [
      'Évolution',
      '$Evo',
      '_Evo',
      'Миграция1',
      'A\u200CB',
    ]) {
      const content = renderMigrationFile(className, '0001-unicode', legacy);
      assertParsesAsModule(content);
      const mod = await loadGeneratedModule(content);
      expect(typeof mod[className]).toBe('function');
      const instance = new mod[className]();
      const executor = { calls: [] as string[] };
      await instance.up(executor);
      expect(executor.calls).toEqual(legacy.up);
    }
  });

  it('ignores className in the step renderer, including renderMigrationModule', async () => {
    const plan = planFor([
      { name: 'x', up: 'DROP TABLE `a`', down: 'DROP TABLE `a`' },
    ]);
    const reference = renderStepMigrationFile('Ok0001', '0001-x', plan);
    for (const className of ['', 'Bad Name', 'class', 'A*/B', 'A\nB']) {
      expect(renderStepMigrationFile(className, '0001-x', plan)).toBe(
        reference,
      );
      expect(renderMigrationModule(className, '0001-x', plan)).toBe(reference);
    }
    const content = renderMigrationModule('Évolution', '0001-x', plan);
    assertParsesAsModule(content);
    const mod = await loadGeneratedModule(content);
    expect(mod.default.name).toBe('0001-x');
  });

  it('keeps safe legacy diagnostics byte-identical, including trailing spaces', () => {
    const plan: PlannedMigration = {
      up: ['DROP TABLE `a`'],
      down: ['DROP TABLE `a`'],
      warnings: ['Table "a": trailing space ', 'Table "a": empty  '],
    };
    const content = renderMigrationFile('Spaces0001', '0001-spaces ', plan);
    expect(content).toContain(
      '/**\n * Migration: 0001-spaces \n * WARNING: Table "a": trailing space \n * WARNING: Table "a": empty  \n */',
    );
  });

  it('still escapes hostile legacy diagnostics line by line', async () => {
    const plan: PlannedMigration = {
      up: ['DROP TABLE `a`'],
      down: ['DROP TABLE `a`'],
      warnings: [`keep  \n${INJECTED_CODE} */ ${INJECTED_CODE}`],
    };
    const content = renderMigrationFile('Hostile0002', '0002-x', plan);
    assertParsesAsModule(content);
    expect(content).toContain(
      ' * WARNING: keep  \n * globalThis.__ydbOrmMigrationInjected = true; *\\/ globalThis.__ydbOrmMigrationInjected = true;\n */',
    );
    const mod = await loadGeneratedModule(content);
    expect(mod.Hostile0002).toBeDefined();
    expect(
      (globalThis as Record<string, unknown>)[INJECTED_FLAG],
    ).toBeUndefined();
  });

  it('rejects migration names with line terminators or control characters', () => {
    const legacy: PlannedMigration = { up: [], down: [], warnings: [] };
    for (const name of [
      '',
      '   ',
      'a\nb',
      'a\rb',
      'a\u2028b',
      'a\u2029b',
      'a\u0000b',
      'a\tb',
    ]) {
      expect(() => renderMigrationFile('Name0001', name, legacy)).toThrow(
        TypeError,
      );
      expect(() =>
        renderStepMigrationFile(
          'Name0001',
          name,
          planFor([
            { name: 'x', up: 'DROP TABLE `a`', down: 'DROP TABLE `a`' },
          ]),
        ),
      ).toThrow(TypeError);
    }
  });
});

describe('caller-supplied SQL rendering (#319)', () => {
  it('passes raw operation SQL to ddl() byte-for-byte', async () => {
    const raw = {
      up: '  UPSERT INTO `t` (`id`, `v`)\r\nVALUES (@@\r\n  line \'one\'\n\tline \\"two\\" `q` ${y}\n@@);\n\n',
      down: '\tDELETE FROM `t` WHERE `id` = 1\\',
    };
    const content = renderStepMigrationFile(
      'Raw0001',
      '0001-raw',
      planFor([{ name: 'raw', up: raw.up, down: raw.down }]),
    );
    assertParsesAsModule(content);
    const mod = await loadGeneratedModule(content);
    expect(stepSql(mod)[0].up).toBe(raw.up);
    expect(stepSql(mod)[0].down).toBe(raw.down);
  });

  it('keeps multiline @@ literals of raw operations unindented', () => {
    const up = 'UPSERT INTO `t` (`v`) VALUES (@@\nfirst\n  second\n@@)';
    const content = renderStepMigrationFile(
      'Raw0002',
      '0002-raw',
      planFor([{ name: 'raw', up, down: 'SELECT 1' }]),
    );
    expect(content).toContain(
      `      up: ddl(\`${escapeTemplateLiteral(up)}\`),`,
    );
  });

  it('formats planner-generated SQL with multiline indentation', async () => {
    const schema: ExpectedTableSchema = {
      tableName: 'formatted',
      columns: { uuid: 'Uuid', title: 'Utf8' },
      primaryKey: ['uuid'],
      indexes: [],
    };
    const plan = planMigration([schema], [null]);
    const content = renderStepMigrationFile(
      'Formatted0001',
      '0001-formatted',
      plan,
    );
    assertParsesAsModule(content);
    const mod = await loadGeneratedModule(content);
    const received = stepSql(mod)[0].up;
    expect(received).toContain('\n        CREATE TABLE formatted (');
    const normalize = (sql: string) =>
      sql
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
    expect(normalize(received)).toBe(normalize(plan.operations![0].up));
  });
});

function planFor(
  operations: Array<{ name: string; up: string; down: string }>,
): PlannedMigration {
  return {
    up: operations.map((o) => o.up),
    down: operations.map((o) => o.down).reverse(),
    warnings: [],
    operations,
  };
}

describe('rendering matches the captured plan (#319)', () => {
  it('ignores mutations of the input schema made after planning', () => {
    const schema: ExpectedTableSchema = {
      tableName: 'snap',
      columns: { uuid: 'Uuid', title: 'Utf8' },
      primaryKey: ['uuid'],
      indexes: [{ name: 'snap__title', columns: ['title'], unique: false }],
    };
    const plan = planMigration([schema], [null]);
    const before = renderMigrationModule('Snap1000', '1000-snap', plan);
    const plannedUp = plan.operations!.map((o) => o.up);
    const plannedDown = plan.operations!.map((o) => o.down);

    schema.columns.extra = 'Int32';
    schema.columns.title = 'Int32';
    schema.primaryKey.push('title');
    schema.indexes[0].columns.push('uuid');
    schema.indexes[0].unique = true;

    expect(renderMigrationModule('Snap1000', '1000-snap', plan)).toBe(before);
    expect(plan.operations!.map((o) => o.up)).toEqual(plannedUp);
    expect(plan.operations!.map((o) => o.down)).toEqual(plannedDown);
    expect(before).not.toContain('extra');
  });

  it('keeps ALTER operations stable when optional/cover inputs are mutated later', () => {
    const schema: ExpectedTableSchema = {
      tableName: 'alter_snap',
      columns: { uuid: 'Uuid', title: 'Utf8', width: 'Int32' },
      primaryKey: ['uuid'],
      indexes: [
        {
          name: 'alter_snap__title',
          columns: ['title'],
          unique: false,
          cover: ['width'],
        },
      ],
      optionalColumns: ['title'],
    };
    const existing: YdbTableDescription = {
      columns: new Map([['uuid', Type_PrimitiveTypeId.UUID]]),
      primaryKey: ['uuid'],
      indexes: [],
    };
    const plan = planMigration([schema], [existing]);
    const before = renderMigrationModule('Alter1000', '1000-alter', plan);

    schema.optionalColumns!.push('width');
    schema.indexes[0].cover!.push('uuid');
    schema.indexes[0].columns.push('width');

    expect(renderMigrationModule('Alter1000', '1000-alter', plan)).toBe(before);
    expect(before).toContain('ADD COLUMN');
  });
});
