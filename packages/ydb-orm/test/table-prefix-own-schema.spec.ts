import 'reflect-metadata';
import { describe, expect, it } from '@jest/globals';
import {
  JoinTable,
  ManyToMany,
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEncryption,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenantEntity,
  YdbTenantKey,
  type Uuid,
} from '../src/index.js';
import {
  buildExpectedSchemas,
  buildExpectedTableSchema,
  YdbSchemaSyncer,
} from '../src/schema/schema-sync.js';
import { getYdbEntityMetadata } from '../src/metadata/entity-metadata.js';
import {
  INVALID_TABLE_PREFIX,
  PREFIX_UNSUPPORTED,
  TablePrefixError,
} from '../src/core/table-names.js';
import { validateEncryptionNamespaces } from '../src/encryption/config/bootstrap.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  tableNotFoundResponse,
  tableServiceDriver,
} from './helpers/ydb-responses.js';
import type { YdbBaseEntity as YdbBaseEntityType } from '../src/entity/base-entity.js';

@YdbEntity('schema_own_users')
class SchemaOwnUser extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Utf8')
  declare name: string;
}

@YdbEntity('schema_own_outbox', { ignoreGlobalPrefix: true })
class SchemaOwnOutbox extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
}

const LONG_LOGICAL_TABLE = `l_${'x'.repeat(250)}`;

@YdbEntity(LONG_LOGICAL_TABLE)
class SchemaOwnLong extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
}

@YdbEncryption({ mode: 'per-entity' })
@YdbEntity('schema_own_envelope')
class SchemaOwnEnvelope extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbTenantEntity({ name: 'schema-own-tenant' })
@YdbEntity('schema_own_tenants', { ignoreGlobalPrefix: true })
class SchemaOwnTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
}

@YdbEntity('schema_own_bound')
class SchemaOwnBound extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @YdbColumn('Uuid')
  @YdbTenantKey(() => SchemaOwnTenant, (tenant) => tenant.uuid)
  declare tenant_id: Uuid;
}

@YdbEntity('schema_own_photos')
class SchemaOwnPhoto extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @ManyToMany(() => SchemaOwnTag, (tag) => tag.photos)
  @JoinTable('schema_own_photo_tag')
  declare tags?: any[];
}

@YdbEntity('schema_own_tags')
class SchemaOwnTag extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
  @ManyToMany(() => SchemaOwnPhoto, (photo) => photo.tags)
  declare photos?: any[];
}

@YdbEntity('ydb_migrations')
class SchemaOwnMigrationCollision extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare uuid: Uuid;
}

function expectPrefixCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    if (code === INVALID_TABLE_PREFIX) {
      expect(error).toBeInstanceOf(TablePrefixError);
    }
    return;
  }
  throw new Error(`expected error code ${code}`);
}

describe('schema planning with own-table prefix override (#324)', () => {
  it('replaces the configured prefix for entity tables, bypasses ignoreGlobalPrefix, and keeps internal names configured', () => {
    const schemas = buildExpectedSchemas([SchemaOwnUser, SchemaOwnOutbox], {
      prefix: 'billing_',
      ownTablePrefixOverride: 'svc_',
    });
    const names = schemas.map((schema) => schema.tableName);
    expect(names).toContain('svc_schema_own_users');
    expect(names).toContain('svc_schema_own_outbox');
    expect(names).not.toContain('billing_schema_own_users');
    expect(names).not.toContain('billing_schema_own_outbox');

    expect(
      buildExpectedSchemas([SchemaOwnPhoto, SchemaOwnTag], {
        prefix: 'billing_',
      }).map((schema) => schema.tableName),
    ).toContain('billing_schema_own_photo_tag');

    const withInternal = buildExpectedSchemas([SchemaOwnUser], {
      prefix: 'billing_',
      ownTablePrefixOverride: 'svc_',
      encryption: {
        mode: 'legacy',
        tenantDescriptors: [
          {
            name: 'schema-ext',
            source: 'extended',
            keysTable: 'schema_keys',
            primaryKey: [{ property: 'id', type: 'Utf8' }],
          },
        ],
        jobTableName: 'schema_jobs',
        auditTableName: 'schema_audit',
      },
    });
    expect(withInternal.map((schema) => schema.tableName)).toEqual([
      'svc_schema_own_users',
      'billing_schema_keys',
      'billing_schema_jobs',
      'billing_schema_audit',
    ]);

    const longLogical = getYdbEntityMetadata(SchemaOwnLong)!;
    const direct = buildExpectedTableSchema(longLogical, {
      prefix: 'billing_',
      ownTablePrefixOverride: 's_',
    });
    expect(direct.tableName).toBe(`s_${LONG_LOGICAL_TABLE}`);
    expect(longLogical.tableName).toBe(LONG_LOGICAL_TABLE);
  });

  it('validates effective lengths and physical collisions with overridden entity names', () => {
    expectPrefixCode(
      () => buildExpectedSchemas([SchemaOwnLong], { prefix: 'billing_' }),
      INVALID_TABLE_PREFIX,
    );
    const ok = buildExpectedSchemas([SchemaOwnLong], {
      prefix: 'billing_',
      ownTablePrefixOverride: 's_',
    });
    expect(ok[0].tableName).toBe(`s_${LONG_LOGICAL_TABLE}`);
    expect(ok[0].tableName.length).toBeLessThanOrEqual(255);

    expectPrefixCode(
      () =>
        buildExpectedSchemas([SchemaOwnUser], {
          ownTablePrefixOverride: '',
        }),
      INVALID_TABLE_PREFIX,
    );
    expect(() =>
      buildExpectedSchemas([SchemaOwnMigrationCollision], {
        prefix: 'billing_',
        ownTablePrefixOverride: 'billing_',
      }),
    ).toThrow(/Duplicate table name "billing_ydb_migrations"/);
  });

  it('rejects ineligible entities in schema planning with PREFIX_UNSUPPORTED', () => {
    for (const entity of [
      SchemaOwnEnvelope,
      SchemaOwnTenant,
      SchemaOwnBound,
      SchemaOwnPhoto,
      SchemaOwnTag,
    ]) {
      expectPrefixCode(
        () =>
          buildExpectedSchemas([entity], {
            ownTablePrefixOverride: 'svc_',
          }),
        PREFIX_UNSUPPORTED,
      );
    }
    expectPrefixCode(
      () =>
        buildExpectedSchemas([SchemaOwnUser, SchemaOwnEnvelope], {
          ownTablePrefixOverride: 'svc_',
        }),
      PREFIX_UNSUPPORTED,
    );
    expectPrefixCode(
      () =>
        buildExpectedTableSchema(getYdbEntityMetadata(SchemaOwnEnvelope)!, {
          ownTablePrefixOverride: 'svc_',
        }),
      PREFIX_UNSUPPORTED,
    );
    // A configured prefix continues to support these entities.
    expect(() =>
      buildExpectedSchemas(
        [SchemaOwnEnvelope, SchemaOwnTenant, SchemaOwnPhoto, SchemaOwnTag],
        { prefix: 'billing_' },
      ),
    ).not.toThrow();
  });

  it('uses overridden entity names in namespace validation while internal tables keep the configured prefix', () => {
    validateEncryptionNamespaces(
      [SchemaOwnUser],
      undefined,
      'billing_',
      'svc_',
    );
    expectPrefixCode(
      () =>
        validateEncryptionNamespaces(
          [SchemaOwnUser],
          undefined,
          'billing_',
          '',
        ),
      INVALID_TABLE_PREFIX,
    );
    // Entity override collides with the configured internal keys table only
    // when the same effective name is produced.
    const options = {
      mode: 'legacy' as const,
      master: { readProviders: [], writeProvider: {} as any },
      data: { readProviders: [], writeProvider: {} as any },
      keyCache: { enabled: false },
    };
    expect(() =>
      validateEncryptionNamespaces(
        [SchemaOwnUser as unknown as typeof YdbBaseEntityType],
        options,
        'billing_',
        'svc_',
      ),
    ).not.toThrow();
  });

  it('passes the own-table override to schema sync verification', async () => {
    const db = createScriptedExecutor();
    const { driver, client } = tableServiceDriver([
      tableNotFoundResponse('svc_schema_own_users'),
    ]);
    const syncer = new YdbSchemaSyncer(driver, db.executor, {
      prefix: 'billing_',
      ownTablePrefixOverride: 'svc_',
    });
    const issues = await syncer.verify([SchemaOwnUser]);
    expect(issues.map((issue) => issue.tableName)).toEqual([
      'svc_schema_own_users',
    ]);
    expect(client.describeTable).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/local/svc_schema_own_users' }),
    );
    expect(db.calls).toHaveLength(0);
  });
});
