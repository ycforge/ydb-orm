import { describe, expect, it } from '@jest/globals';
import type { ExpectedTableSchema } from './schema-sync.js';
import {
  formatAddColumnsYql,
  formatAddIndexYql,
  formatCreateTableYql,
  formatDdlStatement,
  formatDropColumnsYql,
  formatDropIndexYql,
  formatDropTableYql,
  formatRenameColumnYql,
  formatResetTtlYql,
  formatSetTtlYql,
  formatTtlWithClause,
} from './yql-ddl.js';

describe('formatted YQL DDL', () => {
  const schema: ExpectedTableSchema = {
    tableName: 'pref_id_users',
    columns: {
      uuid: 'Uuid',
      email: 'Utf8',
      first_name: 'Utf8',
      last_name: 'Utf8',
      created_at: 'Timestamp',
    },
    optionalColumns: ['last_name'],
    primaryKey: ['uuid', 'email'],
    indexes: [
      { name: 'by_email', columns: ['email'], unique: true },
      {
        name: 'by_name_created',
        columns: ['last_name', 'created_at'],
        unique: false,
        cover: ['email', 'uuid'],
      },
    ],
    ttl: { interval: 'PT0S', column: 'created_at' },
  };

  it('formats CREATE TABLE with sections, composite PK, indexes, COVER and WITH TTL', () => {
    expect(formatCreateTableYql(schema)).toBe(
      'CREATE TABLE pref_id_users (\n' +
        '  uuid Uuid,\n' +
        '  email Utf8,\n' +
        '  first_name Utf8,\n' +
        '  last_name Utf8?,\n' +
        '  created_at Timestamp,\n' +
        '\n' +
        '  INDEX by_email GLOBAL UNIQUE SYNC ON (email),\n' +
        '  INDEX by_name_created GLOBAL SYNC ON (last_name, created_at) COVER (email, uuid),\n' +
        '\n' +
        '  PRIMARY KEY (uuid, email)\n' +
        ')\n' +
        'WITH (\n' +
        '  TTL = Interval("PT0S") ON created_at\n' +
        ')',
    );
  });

  it('quotes reserved words and escapes special identifiers minimally', () => {
    const special: ExpectedTableSchema = {
      tableName: 'select',
      columns: {
        id: 'Uuid',
        order: 'Utf8',
        secret: 'Bytes',
        'user name': 'Utf8',
        'a`b': 'Utf8',
        'line\nbreak': 'Utf8',
      },
      primaryKey: ['id'],
      indexes: [
        {
          name: 'index',
          columns: ['order'],
          unique: true,
          cover: ['secret'],
        },
      ],
    };

    expect(formatCreateTableYql(special)).toBe(
      [
        'CREATE TABLE `select` (',
        '  id Uuid,',
        '  `order` Utf8,',
        '  `secret` Bytes,',
        '  `user name` Utf8,',
        '  `a\\`b` Utf8,',
        '  `line\\nbreak` Utf8,',
        '',
        '  INDEX `index` GLOBAL UNIQUE SYNC ON (`order`) COVER (`secret`),',
        '',
        '  PRIMARY KEY (id)',
        ')',
      ].join('\n'),
    );
  });

  it('has no trailing spaces, no extra blank lines and is deterministic', () => {
    const first = formatCreateTableYql(schema);
    const second = formatCreateTableYql(schema);
    expect(first).toBe(second);
    expect(first.endsWith('\n')).toBe(false);
    expect(first).not.toMatch(/\n{3,}/);
    for (const line of first.split('\n')) {
      expect(line).toBe(line.trimEnd());
    }
  });

  it('formats single and composite ALTER TABLE actions', () => {
    expect(
      formatAddColumnsYql('users', [
        { name: 'display_name', type: 'Utf8' },
        { name: 'age', type: 'Int32' },
      ]),
    ).toBe(
      'ALTER TABLE users\n' +
        '  ADD COLUMN display_name Utf8,\n' +
        '  ADD COLUMN age Int32',
    );
    expect(
      formatAddColumnsYql(
        'users',
        [
          { name: 'display_name', type: 'Utf8' },
          { name: 'scheme', type: 'Utf8' },
        ],
        ['scheme'],
      ),
    ).toBe(
      'ALTER TABLE users\n' +
        '  ADD COLUMN display_name Utf8,\n' +
        '  ADD COLUMN scheme Utf8?',
    );
    expect(formatAddColumnsYql('users', [{ name: 'id', type: 'Uuid' }])).toBe(
      'ALTER TABLE users ADD COLUMN id Uuid',
    );
    expect(formatDropColumnsYql('users', ['width', 'title'])).toBe(
      'ALTER TABLE users\n' + '  DROP COLUMN width,\n' + '  DROP COLUMN title',
    );
    expect(formatDropColumnsYql('users', ['title'])).toBe(
      'ALTER TABLE users DROP COLUMN title',
    );
  });

  it('formats index, TTL and table-level DDL', () => {
    expect(
      formatAddIndexYql('users', {
        name: 'by_email',
        columns: ['email'],
        unique: true,
        cover: ['name'],
      }),
    ).toBe(
      'ALTER TABLE users ADD INDEX by_email GLOBAL UNIQUE SYNC ON (email) COVER (name)',
    );
    expect(
      formatAddIndexYql('users', {
        name: 'by_email',
        columns: ['email'],
        unique: false,
      }),
    ).toBe('ALTER TABLE users ADD INDEX by_email GLOBAL SYNC ON (email)');
    expect(formatDropIndexYql('users', 'by_email')).toBe(
      'ALTER TABLE users DROP INDEX by_email',
    );
    expect(
      formatSetTtlYql('sessions', {
        interval: 'P30D',
        column: 'expires_at',
        unit: 'seconds',
      }),
    ).toBe(
      'ALTER TABLE sessions SET (TTL = Interval("P30D") ON expires_at AS SECONDS)',
    );
    expect(formatResetTtlYql('sessions')).toBe(
      'ALTER TABLE sessions RESET (TTL)',
    );
    expect(formatDropTableYql('sessions')).toBe('DROP TABLE sessions');
    expect(formatRenameColumnYql('photos', 'label', 'title')).toBe(
      'ALTER TABLE photos RENAME COLUMN label TO title',
    );
    expect(
      formatTtlWithClause({ interval: 'PT2H', column: 'expires_at' }),
    ).toBe('WITH (\n' + '  TTL = Interval("PT2H") ON expires_at\n' + ')');
  });

  it('quotes reserved and special identifiers in ALTER TABLE', () => {
    expect(
      formatAddIndexYql('select', {
        name: 'order',
        columns: ['table'],
        unique: true,
        cover: ['secret', 'user name'],
      }),
    ).toBe(
      'ALTER TABLE `select` ADD INDEX `order` GLOBAL UNIQUE SYNC ON (`table`) COVER (`secret`, `user name`)',
    );
  });

  it('dispatches structured statements through formatDdlStatement', () => {
    expect(formatDdlStatement({ kind: 'create-table', schema })).toBe(
      formatCreateTableYql(schema),
    );
    expect(
      formatDdlStatement({
        kind: 'drop-table',
        tableName: 'photos',
      }),
    ).toBe('DROP TABLE photos');
    expect(
      formatDdlStatement({
        kind: 'add-columns',
        tableName: 'photos',
        columns: [{ name: 'title', type: 'Utf8' }],
      }),
    ).toBe('ALTER TABLE photos ADD COLUMN title Utf8');
    expect(
      formatDdlStatement({
        kind: 'drop-columns',
        tableName: 'photos',
        columns: ['title'],
      }),
    ).toBe('ALTER TABLE photos DROP COLUMN title');
    expect(
      formatDdlStatement({
        kind: 'add-index',
        tableName: 'photos',
        index: { name: 'by_title', columns: ['title'], unique: false },
      }),
    ).toBe('ALTER TABLE photos ADD INDEX by_title GLOBAL SYNC ON (title)');
    expect(
      formatDdlStatement({
        kind: 'drop-index',
        tableName: 'photos',
        indexName: 'by_title',
      }),
    ).toBe('ALTER TABLE photos DROP INDEX by_title');
    expect(
      formatDdlStatement({
        kind: 'set-ttl',
        tableName: 'photos',
        ttl: { interval: 'PT1H', column: 'created_at' },
      }),
    ).toBe('ALTER TABLE photos SET (TTL = Interval("PT1H") ON created_at)');
    expect(formatDdlStatement({ kind: 'reset-ttl', tableName: 'photos' })).toBe(
      'ALTER TABLE photos RESET (TTL)',
    );
    expect(
      formatDdlStatement({
        kind: 'rename-column',
        tableName: 'photos',
        from: 'label',
        to: 'title',
      }),
    ).toBe('ALTER TABLE photos RENAME COLUMN label TO title');
  });
});
