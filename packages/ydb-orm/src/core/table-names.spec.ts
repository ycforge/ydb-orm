import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  INVALID_TABLE_PREFIX,
  PREFIX_UNSUPPORTED,
  TablePrefixError,
  TablePrefixUnsupportedError,
  resolveEffectiveTableName,
  resolveEntityTableMetadata,
  resolveOverriddenTableName,
  validateOwnTablePrefixOverride,
  validateTablePrefix,
} from './table-names.js';
import {
  MIGRATION_STEPS_TABLE,
  MIGRATIONS_TABLE,
  resolveMigrationTableNames,
} from '../migrations/migration-table-names.js';
import { YdbEntity } from '../decorators/entity.decorator.js';
import { YdbColumn, YdbPrimaryColumn } from '../decorators/column.decorator.js';
import { YdbBaseEntity } from '../entity/base-entity.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import { createOrmScope } from './orm-scope.js';

function expectPrefixError(fn: () => unknown, message: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TablePrefixError).code).toBe(INVALID_TABLE_PREFIX);
    expect((error as Error).message).toMatch(message);
    return;
  }
  throw new Error('expected prefix error');
}

describe('table prefix validation and resolution (#315)', () => {
  it('undefined (including explicit undefined) disables prefixing', () => {
    expect(validateTablePrefix(undefined)).toBeUndefined();
    expect(resolveEffectiveTableName('users', undefined)).toBe('users');
    expect(resolveEffectiveTableName('users', undefined, true)).toBe('users');
  });

  it('rejects empty, non-string and malformed prefixes without echoing the value', () => {
    for (const value of [
      '',
      null,
      0,
      1,
      true,
      [],
      {},
      ' ',
      ' billing_',
      'billing_ ',
      'billing_ ',
      'billing_\n',
      'billing_\r',
      'billing.\n',
      'billing.',
      'billing/',
      'billing`',
      'биллинг_',
    ]) {
      expectPrefixError(
        () => validateTablePrefix(value),
        /^Invalid table prefix: expected a non-empty string containing only ASCII letters, digits, or underscores$/,
      );
    }
  });

  it('accepts allowed ASCII letters, digits and underscores including leading underscore', () => {
    expect(validateTablePrefix('billing_')).toBe('billing_');
    expect(validateTablePrefix('_Billing_01')).toBe('_Billing_01');
    expect(validateTablePrefix('A')).toBe('A');
  });

  it('concatenates literally without a separator and without double-resolution shortcuts', () => {
    expect(resolveEffectiveTableName('users', 'billing_')).toBe(
      'billing_users',
    );
    expect(resolveEffectiveTableName('billing_users', 'billing_')).toBe(
      'billing_billing_users',
    );
    expect(resolveEffectiveTableName('countries', 'billing_', true)).toBe(
      'countries',
    );
    expect(resolveEffectiveTableName('countries', 'billing_', false)).toBe(
      'billing_countries',
    );
  });

  it('validates the logical name when a prefix is configured (including ignored tables)', () => {
    for (const logical of ['', '9tags', 'bad-name']) {
      for (const ignore of [undefined, false, true]) {
        try {
          resolveEffectiveTableName(logical, 'billing_', ignore);
          throw new Error('expected TablePrefixError');
        } catch (error) {
          expect(error).toBeInstanceOf(TablePrefixError);
          expect((error as TablePrefixError).code).toBe(INVALID_TABLE_PREFIX);
          expect((error as Error).message).toBe(
            `Invalid table prefix: effective table name for "${logical}" must be a valid SQL identifier of at most 255 characters`,
          );
        }
      }
    }
    // The 255-char limit applies to the prefixed result, not to an ignored
    // logical name (spec §3.3); no prefix keeps fully deferred validation.
    const longLogical = `a${'b'.repeat(299)}`;
    expect(resolveEffectiveTableName(longLogical, 'billing_', true)).toBe(
      longLogical,
    );
    expect(resolveEffectiveTableName('', undefined)).toBe('');
    expect(resolveEffectiveTableName('9tags', undefined)).toBe('9tags');
  });

  it('validates the effective name and rejects a leading digit / invalid logical name', () => {
    expect(validateTablePrefix('9_')).toBe('9_');
    expectPrefixError(
      () => resolveEffectiveTableName('ydb_migrations', '9_'),
      /^Invalid table prefix: effective table name for "ydb_migrations" must be a valid SQL identifier of at most 255 characters$/,
    );
    expectPrefixError(
      () => resolveEffectiveTableName('bad-name', 'billing_'),
      /^Invalid table prefix: effective table name for "bad-name" must be a valid SQL identifier of at most 255 characters$/,
    );
    // Without a prefix the old deferred behavior is preserved untouched.
    expect(resolveEffectiveTableName('bad-name', undefined)).toBe('bad-name');
  });

  it('enforces the 255-character limit on the effective name only', () => {
    const okPrefix = 'p'.repeat(255 - 'users'.length);
    expect(resolveEffectiveTableName('users', okPrefix)).toHaveLength(255);
    const tooLong = `${okPrefix}x`;
    expectPrefixError(
      () => resolveEffectiveTableName('users', tooLong),
      /effective table name for "users" must be a valid SQL identifier of at most 255 characters/,
    );
  });

  it('resolves migration table names and validates the reserved step name', () => {
    expect(resolveMigrationTableNames(undefined)).toEqual({
      migrationsTable: MIGRATIONS_TABLE,
      stepsTable: MIGRATION_STEPS_TABLE,
    });
    expect(resolveMigrationTableNames('billing_')).toEqual({
      migrationsTable: 'billing_ydb_migrations',
      stepsTable: 'billing_ydb_migration_steps',
    });
    expectPrefixError(
      () => resolveMigrationTableNames('9_'),
      /effective table name for "ydb_migrations"/,
    );
    // Prefix + `ydb_migration_steps` still obeys the 255 limit.
    const longPrefix = 'p'.repeat(255 - MIGRATION_STEPS_TABLE.length + 1);
    expectPrefixError(
      () => resolveMigrationTableNames(longPrefix),
      /effective table name for "ydb_migration_steps"/,
    );
  });

  it('createOrmScope validates the prefix and reserved names and freezes prefix', () => {
    expectPrefixError(
      () => createOrmScope('x', { prefix: '' }),
      /expected a non-empty string/,
    );
    expectPrefixError(
      () => createOrmScope('x', { prefix: '9_' }),
      /effective table name for "ydb_migrations"/,
    );
    const scope = createOrmScope('billing', { prefix: 'billing_' });
    expect(scope.prefix).toBe('billing_');
    expect(Object.getOwnPropertyDescriptor(scope, 'prefix')?.writable).toBe(
      false,
    );
  });
});

@YdbEntity('prefix_users')
class PrefixUsers extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('prefix_countries', { ignoreGlobalPrefix: true })
class PrefixCountries extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  code!: string;
}

@YdbEntity('prefix_parent')
class PrefixParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

@YdbEntity('prefix_child', { primaryKeyOrder: ['uuid'] })
class PrefixChild extends PrefixParent {}

class PrefixNotEntity extends PrefixParent {}

@YdbEntity('prefix_false', { ignoreGlobalPrefix: false })
class PrefixFlagFalse extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

describe('@YdbEntity ignoreGlobalPrefix metadata (#315)', () => {
  it('stores the own flag and exposes the logical table name via metadata', () => {
    const plain = getYdbEntityMetadata(PrefixUsers)!;
    expect(plain.tableName).toBe('prefix_users');
    expect(plain.ignoreGlobalPrefix).toBeUndefined();

    const ignored = getYdbEntityMetadata(PrefixCountries)!;
    expect(ignored.tableName).toBe('prefix_countries');
    expect(ignored.ignoreGlobalPrefix).toBe(true);

    const explicitFalse = getYdbEntityMetadata(PrefixFlagFalse)!;
    expect(explicitFalse.ignoreGlobalPrefix).toBe(false);
  });

  it('validates non-boolean ignoreGlobalPrefix at decoration time', () => {
    expect(() => {
      @YdbEntity('prefix_invalid_flag', { ignoreGlobalPrefix: 'yes' as any })
      class InvalidFlag extends YdbBaseEntity {
        @YdbPrimaryColumn('Uuid')
        uuid!: string;
      }
      return InvalidFlag;
    }).toThrow('@YdbEntity: "ignoreGlobalPrefix" must be a boolean');
  });

  it('keeps own metadata copy-on-write across inheritance and supports primaryKeyOrder', () => {
    expect(
      getYdbEntityMetadata(PrefixParent)!.ignoreGlobalPrefix,
    ).toBeUndefined();
    expect(getYdbEntityMetadata(PrefixChild)!.tableName).toBe('prefix_child');
    expect(
      getYdbEntityMetadata(PrefixChild)!.ignoreGlobalPrefix,
    ).toBeUndefined();
    expect(getYdbEntityMetadata(PrefixChild)!.primaryKeyOrder).toEqual([
      'uuid',
    ]);
    expect(getYdbEntityMetadata(PrefixNotEntity)).toBeUndefined();
  });

  it('resolves independent physical views without mutating metadata', () => {
    const meta = getYdbEntityMetadata(PrefixUsers)!;
    const a = resolveEntityTableMetadata(meta, 'a_');
    const b = resolveEntityTableMetadata(meta, 'b_');
    expect(a.tableName).toBe('a_prefix_users');
    expect(b.tableName).toBe('b_prefix_users');
    expect(meta.tableName).toBe('prefix_users');
    expect(resolveEntityTableMetadata(meta, undefined)).toBe(meta);

    const ignored = getYdbEntityMetadata(PrefixCountries)!;
    expect(resolveEntityTableMetadata(ignored, 'a_')).toBe(ignored);
    expect(resolveEntityTableMetadata(ignored, 'a_').tableName).toBe(
      'prefix_countries',
    );
  });

  it('resolves own-table overrides replacing the configured prefix and bypassing ignoreGlobalPrefix (#324)', () => {
    expect(resolveOverriddenTableName('outbox', 'svc_')).toBe('svc_outbox');
    expect(resolveOverriddenTableName('outbox', undefined)).toBe('outbox');
    expect(resolveEffectiveTableName('users', 'billing_', false, 'svc_')).toBe(
      'svc_users',
    );
    expect(resolveEffectiveTableName('users', undefined, true, 'svc_')).toBe(
      'svc_users',
    );

    const meta = getYdbEntityMetadata(PrefixUsers)!;
    const overridden = resolveEntityTableMetadata(meta, 'billing_', 'svc_');
    expect(overridden.tableName).toBe('svc_prefix_users');
    expect(meta.tableName).toBe('prefix_users');

    const ignored = getYdbEntityMetadata(PrefixCountries)!;
    expect(resolveEntityTableMetadata(ignored, 'billing_').tableName).toBe(
      'prefix_countries',
    );
    expect(
      resolveEntityTableMetadata(ignored, 'billing_', 'svc_').tableName,
    ).toBe('svc_prefix_countries');
    expect(
      resolveEntityTableMetadata(ignored, undefined, 'svc_').tableName,
    ).toBe('svc_prefix_countries');
    expect(ignored.tableName).toBe('prefix_countries');
  });

  it('validates explicit own-table overrides and names like configured prefixes', () => {
    expect(validateOwnTablePrefixOverride('svc_')).toBe('svc_');
    expectPrefixError(
      () => validateOwnTablePrefixOverride(undefined),
      /expected a non-empty string/,
    );
    expectPrefixError(
      () => resolveOverriddenTableName('users', ''),
      /expected a non-empty string/,
    );
    expectPrefixError(
      () => resolveOverriddenTableName('users', 'bad prefix'),
      /expected a non-empty string/,
    );
    expectPrefixError(
      () => resolveOverriddenTableName('users', '9_'),
      /effective table name for "users"/,
    );
    const longPrefix = 'p'.repeat(255 - 'users'.length + 1);
    expectPrefixError(
      () => resolveOverriddenTableName('users', longPrefix),
      /effective table name for "users"/,
    );
  });

  it('exposes a stable PREFIX_UNSUPPORTED error code', () => {
    const error = new TablePrefixUnsupportedError('entity X');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(PREFIX_UNSUPPORTED);
    expect(error.code).toBe('PREFIX_UNSUPPORTED');
    expect(error.message).toContain('PREFIX_UNSUPPORTED');
  });
});
