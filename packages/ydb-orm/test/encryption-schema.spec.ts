import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import { Type_PrimitiveTypeId } from '@ydbjs/api/value';
import {
  ENVELOPE_COLUMN,
  ENVELOPE_SCHEME_COLUMN,
  YdbBaseEntity,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbSchemaSyncer,
  buildEncryptionExpectedSchemas,
  buildEntityEnvelopeColumns,
  buildExpectedSchemas,
  buildExpectedTableSchema,
  buildJobExpectedTableSchema,
  ensureTable,
  generateCreateTableYql,
  getYdbEntityMetadata,
  planMigration,
} from '../src/index.js';
import type {
  ExpectedTableSchema,
  YdbEncryptionSchemaOptions,
  YdbTenantDescriptor,
} from '../src/index.js';
import {
  checkTableSchema,
  generateAddColumnsYql,
} from '../src/schema/schema-sync.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  describeTableResponse,
  schemeError,
  tableNotFoundResponse,
  tableServiceDriver,
} from './helpers/ydb-responses.js';

const ORG: YdbTenantDescriptor = {
  name: 'org',
  source: 'extended',
  keysTable: 'org_tenant_keys',
  primaryKey: [{ property: 'id', type: 'Uuid' }],
};

const REGION: YdbTenantDescriptor = {
  name: 'region',
  source: 'extended',
  keysTable: 'region_tenant_keys',
  primaryKey: [
    { property: 'id', type: 'Uuid' },
    { property: 'zone', type: 'Utf8' },
  ],
};

function schemaOptions(
  overrides: Partial<YdbEncryptionSchemaOptions> = {},
): YdbEncryptionSchemaOptions {
  return {
    mode: 'full',
    tenantDescriptors: [ORG, REGION],
    ...overrides,
  };
}

@YdbEntity('enc_schema_plain')
class PlainEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbEncrypted({ blindIndex: true })
  declare secret: string;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('enc_schema_enrolled')
class EnrolledEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbEntity('enc_schema_legacy_decorated')
@YdbEncryption({ mode: 'legacy' })
class LegacyDecoratedEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;
}

describe('buildEncryptionExpectedSchemas (contract E)', () => {
  it('builds the exact TEK table schema for simple and composite tenants', () => {
    const [org, region] = buildEncryptionExpectedSchemas(schemaOptions());
    expect(org.tableName).toBe('org_tenant_keys');
    expect(org.primaryKey).toEqual(['id', 'key_version']);
    expect(org.columns).toMatchObject({
      id: 'Uuid',
      key_version: 'Int64',
      tek_id: 'Utf8',
      status: 'Utf8',
      wrapped_key: 'Bytes',
      mek_provider_id: 'Utf8',
      mek_id: 'Utf8',
      mek_version: 'Utf8',
      data_provider_id: 'Utf8',
      key_format_id: 'Utf8',
      wrap_algorithm_id: 'Utf8',
      current_version: 'Int64',
      latest_version: 'Int64',
      created_at: 'Timestamp',
      updated_at: 'Timestamp',
      disabled_at: 'Timestamp',
    });
    expect(org.optionalColumns).toEqual(
      expect.arrayContaining([
        'wrapped_key',
        'status',
        'current_version',
        'latest_version',
        'disabled_at',
      ]),
    );
    const ddl = generateCreateTableYql(org);
    expect(ddl).toContain('`wrapped_key` Bytes?');
    expect(ddl).toContain('`current_version` Int64?');
    expect(ddl).toContain('PRIMARY KEY (`id`, `key_version`)');

    expect(region.tableName).toBe('region_tenant_keys');
    expect(region.primaryKey).toEqual(['id', 'zone', 'key_version']);
    expect(region.columns.zone).toBe('Utf8');
  });

  it('includes the job and audit tables exactly once', () => {
    const schemas = buildEncryptionExpectedSchemas(schemaOptions());
    const job = schemas.find((s) => s.tableName === 'ydb_encryption_jobs')!;
    const audit = schemas.find((s) => s.tableName === 'ydb_encryption_audit')!;
    expect(job.primaryKey).toEqual(['job_id']);
    expect(job.columns).toMatchObject({
      job_id: 'Utf8',
      kind: 'Utf8',
      state: 'Utf8',
      fencing_token: 'Int64',
      lease_expires_at: 'Timestamp',
      dedupe_key: 'Utf8',
      checkpoint: 'Utf8',
      manifest: 'Utf8',
      verification_state: 'Utf8',
    });
    expect(audit.primaryKey).toEqual(['audit_id']);
    expect(audit.columns).toMatchObject({
      audit_id: 'Utf8',
      operation: 'Utf8',
      actor: 'Utf8',
      at: 'Timestamp',
      details: 'Utf8',
    });
    expect(schemas).toHaveLength(4);
  });

  it('upgrades a prior job table with only the two nullable counter columns', () => {
    const expected = buildJobExpectedTableSchema();
    const typeIds: Record<string, Type_PrimitiveTypeId> = {
      Utf8: Type_PrimitiveTypeId.UTF8,
      Int64: Type_PrimitiveTypeId.INT64,
      Timestamp: Type_PrimitiveTypeId.TIMESTAMP,
    };
    const prior = {
      columns: new Map(
        Object.entries(expected.columns)
          .filter(
            ([name]) =>
              name !== 'rows_processed' && name !== 'batches_processed',
          )
          .map(([name, type]) => [name, typeIds[type as string]]),
      ),
      primaryKey: ['job_id'],
      indexes: [],
    };

    const check = checkTableSchema(expected, prior);

    expect(check.typeMismatches).toEqual([]);
    expect(check.primaryKeyMatches).toBe(true);
    expect(check.missingColumns).toEqual([
      ['rows_processed', 'Int64'],
      ['batches_processed', 'Int64'],
    ]);
    const ddl = generateAddColumnsYql(
      expected.tableName,
      check.missingColumns,
      expected.optionalColumns ?? [],
    );
    expect(ddl).toBe(
      'ALTER TABLE `ydb_encryption_jobs` ADD COLUMN `rows_processed` Int64?, ' +
        'ADD COLUMN `batches_processed` Int64?',
    );
  });

  it('honours custom job/audit table names', () => {
    const schemas = buildEncryptionExpectedSchemas(
      schemaOptions({ jobTableName: 'jobs_x', auditTableName: 'audit_x' }),
    );
    expect(schemas.map((s) => s.tableName)).toEqual([
      'org_tenant_keys',
      'region_tenant_keys',
      'jobs_x',
      'audit_x',
    ]);
  });

  it('rejects internal table collisions', () => {
    expect(() =>
      buildEncryptionExpectedSchemas(
        schemaOptions({
          tenantDescriptors: [ORG, { ...REGION, keysTable: ORG.keysTable }],
        }),
      ),
    ).toThrow(/ENCRYPTION_MODE_INVALID.*both use keys table/);

    expect(() =>
      buildEncryptionExpectedSchemas(
        schemaOptions({ jobTableName: ORG.keysTable }),
      ),
    ).toThrow(/collides with an internal encryption table/);

    expect(() =>
      buildEncryptionExpectedSchemas(
        schemaOptions({
          jobTableName: 'same_table',
          auditTableName: 'same_table',
        }),
      ),
    ).toThrow(/job table and audit table must differ/);
  });
});

describe('entity enrollment (contract E.4 / AD-4)', () => {
  it('adds nullable envelope columns only for enrolled entities', () => {
    const plainMeta = getYdbEntityMetadata(PlainEntity)!;
    const legacy = buildExpectedSchemas([PlainEntity]);
    expect(legacy[0].columns).not.toHaveProperty(ENVELOPE_SCHEME_COLUMN);
    expect(legacy[0].columns).not.toHaveProperty(ENVELOPE_COLUMN);
    expect(legacy[0]).toEqual(buildExpectedTableSchema(plainMeta));

    const enrolled = buildExpectedSchemas([PlainEntity, EnrolledEntity], {
      encryption: schemaOptions(),
    });
    const connectionEnrolled = enrolled.find(
      (s) => s.tableName === 'enc_schema_plain',
    )!;
    expect(connectionEnrolled.columns[ENVELOPE_SCHEME_COLUMN]).toBe('Utf8');
    expect(connectionEnrolled.columns[ENVELOPE_COLUMN]).toBe('Bytes');
    expect(connectionEnrolled.optionalColumns).toEqual(
      expect.arrayContaining([ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN]),
    );
    const ddl = generateCreateTableYql(connectionEnrolled);
    expect(ddl).toContain('`_ydb_enc_scheme` Utf8?');
    expect(ddl).toContain('`_ydb_envelope` Bytes?');

    const decorated = enrolled.find(
      (s) => s.tableName === 'enc_schema_enrolled',
    )!;
    expect(decorated.columns[ENVELOPE_SCHEME_COLUMN]).toBe('Utf8');

    expect(buildEntityEnvelopeColumns(plainMeta, false)).toEqual({});
    expect(buildEntityEnvelopeColumns(plainMeta, true)).toEqual({
      [ENVELOPE_SCHEME_COLUMN]: 'Utf8',
      [ENVELOPE_COLUMN]: 'Bytes',
    });
  });

  it('enrolls an explicit legacy decorator under a non-legacy connection', () => {
    const schemas = buildExpectedSchemas([LegacyDecoratedEntity], {
      encryption: schemaOptions(),
    });
    // Contract E.4: presence of @YdbEncryption enrolls even for mode 'legacy'.
    expect(schemas[0].columns).toHaveProperty(ENVELOPE_SCHEME_COLUMN);
    expect(schemas[0].columns).toHaveProperty(ENVELOPE_COLUMN);
    expect(schemas[0].optionalColumns).toEqual(
      expect.arrayContaining([ENVELOPE_SCHEME_COLUMN, ENVELOPE_COLUMN]),
    );
  });

  it('deduplicates identical tenant descriptors and rejects conflicting ones', () => {
    const duplicated = buildEncryptionExpectedSchemas(
      schemaOptions({ tenantDescriptors: [ORG, { ...ORG }] }),
    );
    expect(duplicated.map((schema) => schema.tableName)).toEqual([
      'org_tenant_keys',
      'ydb_encryption_jobs',
      'ydb_encryption_audit',
    ]);

    expect(() =>
      buildEncryptionExpectedSchemas(
        schemaOptions({
          tenantDescriptors: [
            ORG,
            {
              ...ORG,
              primaryKey: [{ property: 'otherId', type: 'Uuid' }],
            },
          ],
        }),
      ),
    ).toThrow(/conflicting schemas/);
  });

  it('rejects internal table names that collide with entity tables', () => {
    @YdbEntity('org_tenant_keys')
    class CollidingEntity extends YdbBaseEntity {
      @YdbPrimaryColumn('Uuid')
      declare id: string;
    }
    expect(() =>
      buildExpectedSchemas([CollidingEntity], {
        encryption: schemaOptions(),
      }),
    ).toThrow(/internal encryption table "org_tenant_keys" collides/);
  });
});

describe('ensureTable (describe → create → re-describe)', () => {
  const expected: ExpectedTableSchema = {
    tableName: 'created_table',
    columns: { id: 'Uuid' },
    primaryKey: ['id'],
    indexes: [],
  };

  it('creates a missing table once', async () => {
    const db = createScriptedExecutor();
    const { driver } = tableServiceDriver([tableNotFoundResponse('t')]);
    db.expect(/CREATE TABLE `created_table`/).returns([]);
    await ensureTable(new YdbSchemaSyncer(driver, db.executor), expected);
    db.assertComplete();
    expect(db.calls).toHaveLength(1);
  });

  it('treats a creation race (already exists) as success after re-describe', async () => {
    const db = createScriptedExecutor();
    const { driver, client } = tableServiceDriver([
      tableNotFoundResponse('t'),
      describeTableResponse({
        columns: [{ name: 'id', type: 'Uuid' }],
        primaryKey: ['id'],
      }),
    ]);
    db.expect(/CREATE TABLE `created_table`/).throws(
      schemeError('path already exists'),
    );
    await ensureTable(new YdbSchemaSyncer(driver, db.executor), expected);
    db.assertComplete();
    expect(client.describeTable).toHaveBeenCalledTimes(2);
  });

  it('reuses an existing table without DDL', async () => {
    const db = createScriptedExecutor();
    const { driver } = tableServiceDriver([
      describeTableResponse({
        columns: [{ name: 'id', type: 'Uuid' }],
        primaryKey: ['id'],
      }),
    ]);
    await ensureTable(new YdbSchemaSyncer(driver, db.executor), expected);
    expect(db.calls).toHaveLength(0);
  });
});

describe('migration plan for encryption schema (contract M.2)', () => {
  it('creates internal tables and adds optional envelope columns', () => {
    const expected = buildExpectedSchemas([PlainEntity, EnrolledEntity], {
      encryption: schemaOptions(),
    });
    const existing = [
      // Plain entity already exists without envelope columns.
      {
        columns: new Map([
          ['id', 15],
          ['secret', 16],
          ['secret_bi', 13],
        ]),
        primaryKey: ['id'],
        indexes: [],
      },
      null,
      null,
      null,
      null,
      null,
    ];
    const plan = planMigration(expected, existing);
    const statement = plan.up.join('\n');
    expect(statement).toContain('ALTER TABLE `enc_schema_plain`');
    expect(statement).toContain('ADD COLUMN `_ydb_enc_scheme` Utf8?');
    expect(statement).toContain('ADD COLUMN `_ydb_envelope` Bytes?');
    expect(statement).toContain('CREATE TABLE `enc_schema_enrolled`');
    expect(statement).toContain('CREATE TABLE `org_tenant_keys`');
    expect(statement).toContain('CREATE TABLE `region_tenant_keys`');
    expect(statement).toContain('CREATE TABLE `ydb_encryption_jobs`');
    expect(statement).toContain('CREATE TABLE `ydb_encryption_audit`');
  });

  it('upgrades an existing job table with a nullable verification_state column', () => {
    const expected = buildJobExpectedTableSchema();
    const typeIds: Record<string, Type_PrimitiveTypeId> = {
      Utf8: Type_PrimitiveTypeId.UTF8,
      Timestamp: Type_PrimitiveTypeId.TIMESTAMP,
      Int64: Type_PrimitiveTypeId.INT64,
    };
    // An existing job table created before verification progress existed.
    const columns = new Map<string, Type_PrimitiveTypeId>();
    for (const [column, type] of Object.entries(expected.columns)) {
      if (column !== 'verification_state') {
        columns.set(column, typeIds[type]);
      }
    }
    expect(columns.has('verification_state')).toBe(false);

    const plan = planMigration(
      [expected],
      [{ columns, primaryKey: ['job_id'], indexes: [] }],
    );

    expect(plan.up).toEqual([
      'ALTER TABLE `ydb_encryption_jobs` ADD COLUMN `verification_state` Utf8?',
    ]);
    expect(plan.down).toEqual([
      'ALTER TABLE `ydb_encryption_jobs` DROP COLUMN `verification_state`',
    ]);
    expect(plan.warnings).toEqual([]);
  });
});
