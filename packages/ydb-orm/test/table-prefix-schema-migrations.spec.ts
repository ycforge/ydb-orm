import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import {
  JoinTable,
  ManyToMany,
  YdbBaseEntity,
  YdbColumn,
  YdbEntity,
  YdbIndex,
  YdbPrimaryColumn,
} from '../src/index.js';
import {
  buildExpectedJoinTableSchema,
  buildExpectedSchemas,
  buildExpectedTableSchema,
  YdbSchemaSyncer,
} from '../src/schema/schema-sync.js';
import { getYdbEntityMetadata } from '../src/metadata/entity-metadata.js';
import {
  MIGRATIONS_TABLE,
  YdbMigrationRunner,
} from '../src/migrations/migration-runner.js';
import { readBookkeepingSnapshot } from '../src/migrations/migration-bookkeeping.js';
import {
  MIGRATION_STEPS_TABLE,
  resolveMigrationTableNames,
} from '../src/migrations/migration-table-names.js';
import {
  planMigration,
  renderMigrationFile,
} from '../src/migrations/migration-generator.js';
import { buildMetadataDump } from '../src/cli/metadata-dump.js';
import { buildEntityDiagram } from '../src/cli/entity-diagram.js';
import { buildEncryptionExpectedSchemas } from '../src/encryption/schema/encryption-schema.js';
import { resolveTenantDescriptorTables } from '../src/encryption/resolved-table-names.js';
import {
  INVALID_TABLE_PREFIX,
  TablePrefixError,
} from '../src/core/table-names.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  describeTableResponse,
  tableNotFoundResponse,
  tableServiceDriver,
} from './helpers/ydb-responses.js';
import { createMockExecutor } from './helpers/mock-executor.js';
import { configureEntities, createOrmScope } from '../src/index.js';

@YdbEntity('tp_schema_users')
@YdbIndex({ columns: ['name'] })
class TpSchemaUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('tp_schema_countries', { ignoreGlobalPrefix: true })
class TpSchemaCountry extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @YdbColumn('Utf8')
  title!: string;
}

@YdbEntity('tp_schema_photos')
class TpSchemaPhoto extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @ManyToMany(() => TpSchemaTag, (tag) => tag.photos)
  @JoinTable('tp_schema_photo_tag')
  tags?: any[];
}

@YdbEntity('tp_schema_tags')
class TpSchemaTag extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
  @ManyToMany(() => TpSchemaPhoto, (photo) => photo.tags)
  photos?: any[];
}

@YdbEntity('billing_tp_schema_users', { ignoreGlobalPrefix: true })
class TpSchemaCollision extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

@YdbEntity('tp_schema_reserved', { ignoreGlobalPrefix: true })
class TpSchemaReserved extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;
}

describe('prefixed schema generation and migrations (#315)', () => {
  it('resolves physical entity/join names, keeps ignored tables and logical index names', () => {
    const schemas = buildExpectedSchemas(
      [TpSchemaUser, TpSchemaCountry, TpSchemaPhoto, TpSchemaTag],
      { prefix: 'billing_' },
    );
    const byName = new Map(schemas.map((schema) => [schema.tableName, schema]));
    expect(byName.has('billing_tp_schema_users')).toBe(true);
    expect(byName.has('tp_schema_countries')).toBe(true);
    expect(byName.has('billing_tp_schema_photo_tag')).toBe(true);
    expect(byName.has('billing_tp_schema_users__x')).toBe(false);
    expect(byName.get('billing_tp_schema_users')!.indexes).toEqual([
      {
        name: 'tp_schema_users__name',
        columns: ['name'],
        unique: false,
      },
    ]);
    const join = byName.get('billing_tp_schema_photo_tag')!;
    expect(join.primaryKey).toEqual([
      'tp_schema_photos_uuid',
      'tp_schema_tags_uuid',
    ]);
    // Leading underscore and mixed case are allowed.
    const mixed = buildExpectedTableSchema(
      getYdbEntityMetadata(TpSchemaUser)!,
      { prefix: '_Billing01_' },
    );
    expect(mixed.tableName).toBe('_Billing01_tp_schema_users');
    expect(
      buildExpectedJoinTableSchema(
        {
          tableName: 'tp_schema_photo_tag',
          joinColumn: 'tp_schema_photos_uuid',
          inverseJoinColumn: 'tp_schema_tags_uuid',
          joinColumnType: 'Uuid',
          inverseJoinColumnType: 'Uuid',
          ownerEntity: TpSchemaPhoto as any,
          ownerTableName: 'tp_schema_photos',
          ownerProperty: 'tags',
          inverseEntity: TpSchemaTag as any,
          inverseTableName: 'tp_schema_tags',
        },
        { prefix: 'p_' },
      ).tableName,
    ).toBe('p_tp_schema_photo_tag');
  });

  it('detects physical collisions with ignored entities and reserved migration tables', () => {
    expect(() =>
      buildExpectedSchemas([TpSchemaUser, TpSchemaCollision], {
        prefix: 'billing_',
      }),
    ).toThrow(/Duplicate table name "billing_tp_schema_users"/);
    @YdbEntity('billing_ydb_migrations', { ignoreGlobalPrefix: true })
    class TpSchemaReservedCollision extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
    }
    expect(() =>
      buildExpectedSchemas([TpSchemaUser, TpSchemaReservedCollision], {
        prefix: 'billing_',
      }),
    ).toThrow(/Duplicate table name "billing_ydb_migrations"/);
    expect(() =>
      buildExpectedSchemas([TpSchemaReserved], { prefix: '9_' }),
    ).toThrow(/effective table name for "ydb_migrations"/);
    let thrown: unknown;
    try {
      buildExpectedSchemas([], { prefix: '' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TablePrefixError);
    expect((thrown as TablePrefixError).code).toBe(INVALID_TABLE_PREFIX);
  });

  it('rejects invalid prefixed @JoinTable and tenant keysTable logical names', async () => {
    @YdbEntity('tp_bad_join_owner')
    class TpBadJoinOwner extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
      @ManyToMany(() => TpBadJoinTarget, (target) => target.owners)
      @JoinTable('')
      others?: any[];
    }
    @YdbEntity('tp_bad_join_target')
    class TpBadJoinTarget extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
      @ManyToMany(() => TpBadJoinOwner, (owner) => owner.others)
      owners?: any[];
    }
    expect(() =>
      buildExpectedSchemas([TpBadJoinOwner, TpBadJoinTarget], {
        prefix: 'billing_',
      }),
    ).toThrow(/effective table name for "" must be a valid SQL identifier/);
    expect(() =>
      buildExpectedSchemas([TpBadJoinOwner, TpBadJoinTarget]),
    ).not.toThrow();
    expect(() =>
      configureEntities([TpBadJoinOwner, TpBadJoinTarget], {
        executor: createMockExecutor().executor,
        scope: createOrmScope('bad-join-prefix', { prefix: 'billing_' }),
      }),
    ).toThrow(/effective table name for "" must be a valid SQL identifier/);
    const { YdbTenantEntity } = await import('../src/index.js');
    const { getLocalTenantDescriptor } =
      await import('../src/encryption/metadata/tenant-metadata.js');
    @YdbTenantEntity({ name: 'tp-bad-keys', keysTable: '9keys' })
    @YdbEntity('tp_bad_keys_tenant')
    class TpBadKeysTenant extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      uuid!: string;
    }
    const descriptor = getLocalTenantDescriptor(TpBadKeysTenant)!;
    expect(() => resolveTenantDescriptorTables(descriptor, 'billing_')).toThrow(
      /effective table name for "9keys" must be a valid SQL identifier/,
    );
    // Unprefixed deferred behavior remains: the descriptor keeps its value.
    expect(resolveTenantDescriptorTables(descriptor, undefined).keysTable).toBe(
      '9keys',
    );
  });

  it('resolves envelope internal tables and tenant descriptors with prefix', () => {
    const descriptor = {
      name: 'ks',
      source: 'local' as const,
      keysTable: 'ks_custom_keys',
      primaryKey: [{ property: 'uuid', type: 'Uuid' as const }],
      localEntity: TpSchemaCountry,
      localTableName: 'tp_schema_countries',
    };
    const resolved = resolveTenantDescriptorTables(descriptor, 'billing_');
    expect(resolved).toEqual({
      ...descriptor,
      keysTable: 'billing_ks_custom_keys',
      localTableName: 'tp_schema_countries',
    });
    expect(descriptor.keysTable).toBe('ks_custom_keys');
    const external = {
      name: 'ext',
      source: 'extended' as const,
      keysTable: 'ext_keys',
      primaryKey: [{ property: 'id', type: 'Utf8' as const }],
    };
    expect(resolveTenantDescriptorTables(external, 'billing_')).toEqual({
      ...external,
      keysTable: 'billing_ext_keys',
    });

    const internal = buildEncryptionExpectedSchemas(
      {
        mode: 'full',
        tenantDescriptors: [descriptor, external],
        jobTableName: 'jobs_custom',
        auditTableName: 'audit_custom',
      },
      'billing_',
    );
    expect(internal.map((s) => s.tableName)).toEqual([
      'billing_ks_custom_keys',
      'billing_ext_keys',
      'billing_jobs_custom',
      'billing_audit_custom',
    ]);
  });

  it('schema sync creates/describes physical paths and verify stays read-only', async () => {
    const db = createScriptedExecutor({ label: 'schema-prefix' });
    const { driver } = tableServiceDriver([
      tableNotFoundResponse('billing_tp_schema_users'),
      tableNotFoundResponse('tp_schema_countries'),
    ]);
    const syncer = new YdbSchemaSyncer(driver, db.executor, {
      prefix: 'billing_',
    });
    db.expect('CREATE TABLE billing_tp_schema_users').returns([]);
    db.expect('CREATE TABLE tp_schema_countries').returns([]);
    await syncer.sync([TpSchemaUser, TpSchemaCountry]);
    db.assertComplete();

    const verifyDb = createScriptedExecutor();
    const { driver: verifyDriver, client } = tableServiceDriver([
      tableNotFoundResponse('billing_tp_schema_users'),
      tableNotFoundResponse('tp_schema_countries'),
    ]);
    const verifier = new YdbSchemaSyncer(verifyDriver, verifyDb.executor, {
      prefix: 'billing_',
    });
    const issues = await verifier.verify([TpSchemaUser, TpSchemaCountry]);
    expect(issues.map((i) => i.tableName).sort()).toEqual([
      'billing_tp_schema_users',
      'tp_schema_countries',
    ]);
    expect(client.describeTable).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/local/billing_tp_schema_users' }),
    );
    expect(verifyDb.calls).toHaveLength(0);
  });

  it('migration generator embeds physical names in create/alter/drop DDL', () => {
    const expected = buildExpectedSchemas([TpSchemaUser, TpSchemaCountry], {
      prefix: 'billing_',
    });
    const plan = planMigration(expected, [null, null]);
    expect(plan.up[0]).toContain('CREATE TABLE billing_tp_schema_users');
    expect(plan.down).toContain('DROP TABLE billing_tp_schema_users');
    expect(
      plan.up.some((s) => s.includes('CREATE TABLE tp_schema_countries')),
    ).toBe(true);
    const file = renderMigrationFile('M1', 'M1', plan);
    expect(file).toContain('CREATE TABLE billing_tp_schema_users');
    expect(file).toContain('CREATE TABLE tp_schema_countries');
  });

  it('migration runner uses prefixed bookkeeping and runs migration SQL verbatim', async () => {
    const db = createScriptedExecutor({ label: 'mig-prefix' });
    const { driver } = tableServiceDriver([
      describeTableResponse({
        columns: [
          { name: 'id', type: 'Int64' },
          { name: 'timestamp', type: 'Int64' },
          { name: 'name', type: 'Utf8' },
          { name: 'hash', type: 'Utf8' },
          { name: 'state', type: 'Utf8' },
          { name: 'kind', type: 'Utf8' },
        ],
        primaryKey: ['id'],
      }),
    ]);
    const runner = new YdbMigrationRunner(db.executor, driver, undefined, {
      prefix: 'billing_',
    });
    db.expect('CREATE TABLE IF NOT EXISTS `billing_ydb_migrations`').returns(
      [],
    );
    db.expect(
      'SELECT `id`, `timestamp`, `name`, `hash`, `state`, `kind` FROM `billing_ydb_migrations`',
    ).returns([]);
    db.expect(/^INSERT INTO `billing_ydb_migrations`/).returns([]);
    db.expect('CREATE TABLE `hand_written`').returns([]);
    db.expect(/^UPDATE `billing_ydb_migrations`/).returns([]);

    const migration = {
      name: '1-test',
      async up(executor: any) {
        await executor(['CREATE TABLE `hand_written`'] as any);
      },
      async down() {},
    };
    const executed = await runner.run([migration]);
    expect(executed).toEqual(['1-test']);
    db.assertComplete();
    // No unprefixed bookkeeping SQL was issued.
    expect(
      db.calls.every(
        (call) =>
          !call.sql.includes('`ydb_migrations`') &&
          !call.sql.includes('`ydb_migration_steps`'),
      ),
    ).toBe(true);
  });

  it('read-only bookkeeping snapshot uses physical table and fails invalid prefixes', async () => {
    const describeTable = jest.fn((_name: string) => Promise.resolve(null));
    const mock = createMockExecutor();
    const snapshot = await readBookkeepingSnapshot(
      {
        driver: {} as any,
        executor: mock.executor,
        prefix: 'billing_',
      },
      { describeTable },
    );
    expect(snapshot).toEqual({ exists: false, legacy: false, records: [] });
    expect(describeTable).toHaveBeenCalledWith('billing_ydb_migrations');
    expect(describeTable).toHaveBeenCalledWith('billing_ydb_migration_steps');
    expect(mock.queries).toHaveLength(0);
    await expect(
      readBookkeepingSnapshot(
        {
          driver: {} as any,
          executor: mock.executor,
          prefix: '9_',
        },
        { describeTable },
      ),
    ).rejects.toMatchObject({ code: INVALID_TABLE_PREFIX });

    const rows = [
      { id: 1, timestamp: 1000, name: '1-a', hash: 'h', state: 'applied' },
    ];
    const selectMock = makeSelectExecutor(rows);
    const snap2DescribeTable = jest.fn((tableName: string) =>
      Promise.resolve(
        tableName === 'billing_ydb_migrations'
          ? ({
              columns: new Map([
                ['id', 3 as never],
                ['timestamp', 3 as never],
                ['name', 4 as never],
                ['hash', 4 as never],
                ['state', 4 as never],
              ]),
              primaryKey: ['id'],
              indexes: [],
            } as any)
          : null,
      ),
    );
    const snap2 = await readBookkeepingSnapshot(
      { driver: {} as any, executor: selectMock.executor, prefix: 'billing_' },
      {
        describeTable: snap2DescribeTable,
      },
    );
    expect(snap2.records.map((r) => r.name)).toEqual(['1-a']);
    expect(snap2.steps).toBeUndefined();
    expect(snap2DescribeTable).toHaveBeenCalledWith('billing_ydb_migrations');
    expect(snap2DescribeTable).toHaveBeenCalledWith(
      'billing_ydb_migration_steps',
    );
    expect(selectMock.sqls).toEqual([
      'SELECT `id`, `timestamp`, `name`, `hash`, `state` FROM `billing_ydb_migrations`',
    ]);
  });

  it('metadata dump and diagram show effective physical names while keeping version 3', () => {
    const options = { prefix: 'billing_' };
    const dump = buildMetadataDump(
      [TpSchemaUser, TpSchemaCountry, TpSchemaPhoto, TpSchemaTag],
      options,
    );
    expect(dump.version).toBe(3);
    const users = dump.entities.find((e) => e.className === 'TpSchemaUser')!;
    expect(users.table).toBe('billing_tp_schema_users');
    const country = dump.entities.find(
      (e) => e.className === 'TpSchemaCountry',
    )!;
    expect(country.table).toBe('tp_schema_countries');
    const photo = dump.entities.find((e) => e.className === 'TpSchemaPhoto')!;
    expect(photo.relations[0].joinTable).toMatchObject({
      table: 'billing_tp_schema_photo_tag',
    });
    const join = dump.joinTables[0];
    expect(join.table).toBe('billing_tp_schema_photo_tag');
    expect(join.owner.table).toBe('billing_tp_schema_photos');
    expect(join.inverse.table).toBe('billing_tp_schema_tags');

    const withDescriptor = buildMetadataDump([TpSchemaCountry], {
      prefix: 'billing_',
      encryption: {
        mode: 'full',
        tenantDescriptors: [
          {
            name: 'ks',
            source: 'local',
            keysTable: 'ks_keys',
            primaryKey: [{ property: 'uuid', type: 'Uuid' }],
            localEntity: TpSchemaCountry,
            localTableName: 'tp_schema_countries',
          },
        ],
      },
    });
    expect(withDescriptor.tenantDescriptors[0]).toMatchObject({
      name: 'ks',
      keysTable: 'billing_ks_keys',
      localTableName: 'tp_schema_countries',
    });

    const diagram = buildEntityDiagram(
      [TpSchemaUser, TpSchemaCountry, TpSchemaPhoto, TpSchemaTag],
      options,
    );
    expect(diagram).toContain('"billing_tp_schema_users"');
    expect(diagram).toContain('"tp_schema_countries"');
    expect(diagram).toContain('"billing_tp_schema_photo_tag"');
    expect(diagram).not.toContain('"tp_schema_user"');
    // Determinism and no DB touch.
    expect(
      buildEntityDiagram(
        [TpSchemaUser, TpSchemaCountry, TpSchemaPhoto, TpSchemaTag],
        options,
      ),
    ).toBe(diagram);
  });

  it('resolves every system migration name through the shared helper', () => {
    expect(MIGRATIONS_TABLE).toBe('ydb_migrations');
    expect(resolveMigrationTableNames('x_')).toEqual({
      migrationsTable: 'x_ydb_migrations',
      stepsTable: `x_${MIGRATION_STEPS_TABLE}`,
    });
  });
});

function makeSelectExecutor(rows: Record<string, unknown>[]) {
  const sqls: string[] = [];
  const executor: any = jest.fn((strings: TemplateStringsArray) => {
    const sql = strings[0];
    const query: any = {
      parameter() {
        return query;
      },
      timeout() {
        return query;
      },
      signal() {
        return query;
      },
      cancel() {
        return query;
      },
      then(
        onFulfilled?: ((value: unknown) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) {
        return Promise.resolve()
          .then(() => {
            sqls.push(sql);
            if (sql.startsWith('SELECT')) return [rows];
            throw new Error(`Unexpected SQL: ${sql}`);
          })
          .then(onFulfilled ?? undefined, onRejected ?? undefined);
      },
    };
    return query;
  });
  return { executor, sqls };
}
