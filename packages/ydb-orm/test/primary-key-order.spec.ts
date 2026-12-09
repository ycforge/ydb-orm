import 'reflect-metadata';
import { describe, expect, it, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  getEntityPrimaryKeyColumns,
  describeEntityPrimaryKey,
  buildMetadataDump,
  buildEntityDiagram,
  METADATA_DUMP_VERSION,
  validateEntityMetadataIssues,
  resolvePhysicalPrimaryKey,
  getPhysicalPrimaryKeys,
  getYdbEntityMetadata,
  YdbPrimaryKeyError,
  getManyToManyJoinTables,
} from '../src/index.js';
import type { YdbPrimitive } from '../src/index.js';
import {
  buildExpectedJoinTableSchema,
  buildExpectedTableSchema,
} from '../src/schema/schema-sync.js';
import { getTenantDescriptor } from '../src/encryption/metadata/tenant-metadata.js';
import { entityPkTuple } from '../src/encryption/envelope/identity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import {
  PlainPkEntity,
  CompositePkEntity,
  ExplicitCompositePkEntity,
  PkoOwnerEntity,
  PkoAttachmentEntity,
  ExplicitPkoAttachmentEntity,
  PkoCompositeTenantEntity,
  ExplicitPkoTenantRecordEntity,
} from './fixtures/primary-key-order.js';
import { PhotoWithTagsEntity } from './fixtures/photo_with_tags/photo_with_tags.entity.js';
import { TagEntity } from './fixtures/tag/tag.entity.js';

// ─────────────────────────────────────────────────────────────────────────────
// #300: explicit physical primary-key order and PK introspection.
// ─────────────────────────────────────────────────────────────────────────────

interface RelationSpec {
  property: string;
  target: () => typeof YdbBaseEntity;
  primary?: boolean;
}

interface EntitySpec {
  table: string;
  columns?: [string, YdbPrimitive][];
  primaryKeys?: [string, YdbPrimitive][];
  /** Raw value: invalid shapes are tested through the decorator. */
  primaryKeyOrder?: unknown;
  relations?: RelationSpec[];
}

/** Builds a fully decorated entity class from a declarative spec. */
function makeEntity(spec: EntitySpec): typeof YdbBaseEntity {
  class Generated extends YdbBaseEntity {}
  for (const [name, type] of spec.columns ?? []) {
    YdbColumn(type)(Generated.prototype, name);
  }
  for (const [name, type] of spec.primaryKeys ?? []) {
    YdbPrimaryColumn(type)(Generated.prototype, name);
  }
  for (const relation of spec.relations ?? []) {
    ManyToOne(relation.target, {
      primary: relation.primary === true,
    })(Generated.prototype, relation.property);
  }
  if (spec.primaryKeyOrder === undefined) {
    YdbEntity(spec.table)(Generated);
  } else {
    YdbEntity(spec.table, {
      primaryKeyOrder: spec.primaryKeyOrder as readonly string[],
    })(Generated);
  }
  return Generated;
}

afterEach(() => {
  PlainPkEntity.setExecutor(undefined);
  CompositePkEntity.setExecutor(undefined);
  ExplicitCompositePkEntity.setExecutor(undefined);
});

describe('primary key order — default behaviour', () => {
  it('keeps the declaration order byte-for-byte when the option is absent', () => {
    expect(getEntityPrimaryKeyColumns(CompositePkEntity)).toEqual([
      'order_id',
      'tenant_id',
    ]);
    expect(describeEntityPrimaryKey(CompositePkEntity)).toMatchObject({
      entity: 'CompositePkEntity',
      tableName: 'pko_composite',
      order: ['order_id', 'tenant_id'],
      explicit: false,
    });
  });

  it('keeps declared components before relation-owned shadow components', () => {
    expect(getEntityPrimaryKeyColumns(PkoAttachmentEntity)).toEqual([
      'id',
      'ownerId',
    ]);
    expect(getEntityPrimaryKeyColumns(PlainPkEntity)).toEqual(['id']);
  });

  it('keeps the effective PK of entities without the option unchanged in schema sync', () => {
    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(CompositePkEntity)!,
    );
    expect(expected.primaryKey).toEqual(['order_id', 'tenant_id']);
  });

  it('M:N join tables keep joinColumn, inverseJoinColumn order', () => {
    const joinTables = getManyToManyJoinTables([
      PhotoWithTagsEntity,
      TagEntity,
    ]);
    expect(joinTables).toHaveLength(1);
    const schema = buildExpectedJoinTableSchema(joinTables[0]);
    expect(schema.primaryKey).toEqual([
      joinTables[0].joinColumn,
      joinTables[0].inverseJoinColumn,
    ]);
    expect(joinTables[0].joinColumn).not.toBe(joinTables[0].inverseJoinColumn);
  });
});

describe('primary key order — explicit order', () => {
  it('applies primaryKeyOrder to buildExpectedTableSchema.primaryKey', () => {
    const expected = buildExpectedTableSchema(
      getYdbEntityMetadata(ExplicitCompositePkEntity)!,
    );
    expect(expected.primaryKey).toEqual(['tenant_id', 'order_id']);
  });

  it('reorders relation-owned shadow PK components together with declared ones', () => {
    expect(getEntityPrimaryKeyColumns(ExplicitPkoAttachmentEntity)).toEqual([
      'ownerId',
      'id',
    ]);
    expect(
      buildExpectedTableSchema(
        getYdbEntityMetadata(ExplicitPkoAttachmentEntity)!,
      ).primaryKey,
    ).toEqual(['ownerId', 'id']);
  });

  it('resolvePhysicalPrimaryKey returns components in the effective order', () => {
    expect(
      resolvePhysicalPrimaryKey(ExplicitCompositePkEntity).map(
        (component) => component.property,
      ),
    ).toEqual(['tenant_id', 'order_id']);
    expect(
      resolvePhysicalPrimaryKey(ExplicitPkoAttachmentEntity).map(
        (component) => [component.property, component.shadow],
      ),
    ).toEqual([
      ['ownerId', true],
      ['id', false],
    ]);
  });

  it('getPhysicalPrimaryKeys follows the effective order', () => {
    expect(
      getPhysicalPrimaryKeys(
        getYdbEntityMetadata(ExplicitPkoAttachmentEntity)!,
      ),
    ).toEqual(['ownerId', 'id']);
  });

  it('runtime ORDER BY follows the effective order', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `pko_composite_explicit`/).returns([[]]);
    ExplicitCompositePkEntity.setExecutor(db.executor);

    await ExplicitCompositePkEntity.findAllPaged(
      {},
      { pageSize: 10, limit: 10 },
    );

    expect(db.calls[0].sql).toContain('ORDER BY `tenant_id`, `order_id`');
    db.assertComplete();
  });

  it('runtime ORDER BY keeps the automatic order without the option', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `pko_composite`/).returns([[]]);
    CompositePkEntity.setExecutor(db.executor);

    await CompositePkEntity.findAllPaged({}, { pageSize: 10, limit: 10 });

    expect(db.calls[0].sql).toContain('ORDER BY `order_id`, `tenant_id`');
    db.assertComplete();
  });

  it('pk:v1 tuples follow the effective order', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    expect(
      entityPkTuple(ExplicitCompositePkEntity, {
        tenant_id: 'tenant-1',
        order_id: uuid,
      }),
    ).toBe(
      `["pk:v1",[["tenant_id","Utf8","tenant-1"],["order_id","Uuid","${uuid}"]]]`,
    );
    expect(
      entityPkTuple(CompositePkEntity, {
        order_id: uuid,
        tenant_id: 'tenant-1',
      }),
    ).toBe(
      `["pk:v1",[["order_id","Uuid","${uuid}"],["tenant_id","Utf8","tenant-1"]]]`,
    );
  });

  it('tenant descriptor primaryKey follows the effective order', () => {
    expect(
      getTenantDescriptor(PkoCompositeTenantEntity).primaryKey.map(
        (component) => component.property,
      ),
    ).toEqual(['region', 'tenant_id']);
  });

  it('tenant shadow PK participation is visible and reorderable', () => {
    expect(getEntityPrimaryKeyColumns(ExplicitPkoTenantRecordEntity)).toEqual([
      'tenantId',
      'id',
    ]);
    expect(
      describeEntityPrimaryKey(ExplicitPkoTenantRecordEntity).columns.map(
        (column) => [column.name, column.source],
      ),
    ).toEqual([
      ['tenantId', 'relation-shadow'],
      ['id', 'declared'],
    ]);
  });
});

describe('primary key order — all-or-nothing validation', () => {
  it('rejects a primaryKeyOrder that omits a physical PK column', () => {
    const Entity = makeEntity({
      table: 'pko_invalid_missing',
      primaryKeys: [['id', 'Uuid']],
      relations: [
        { property: 'owner', target: () => PkoOwnerEntity, primary: true },
      ],
      primaryKeyOrder: ['id'],
    });

    expect(() => getEntityPrimaryKeyColumns(Entity)).toThrow(
      YdbPrimaryKeyError,
    );
    expect(() => getEntityPrimaryKeyColumns(Entity)).toThrow(
      'PRIMARY_KEY_ORDER_MISMATCH: entity "Generated": primaryKeyOrder must list every physical primary key column exactly once; ' +
        'missing [ownerId]; physical primary key is [id, ownerId] (declared and relation-owned columns).',
    );
  });

  it('rejects a primaryKeyOrder that names an unknown column', () => {
    const Entity = makeEntity({
      table: 'pko_invalid_unknown',
      primaryKeys: [['id', 'Uuid']],
      primaryKeyOrder: ['owner', 'id'],
    });

    expect(() => getEntityPrimaryKeyColumns(Entity)).toThrow(
      'PRIMARY_KEY_ORDER_MISMATCH: entity "Generated": primaryKeyOrder must list every physical primary key column exactly once; ' +
        'unknown [owner]; physical primary key is [id] (declared and relation-owned columns).',
    );
  });

  it('reports missing and unknown columns in one deterministic message', () => {
    const Entity = makeEntity({
      table: 'pko_invalid_both',
      primaryKeys: [['id', 'Uuid']],
      relations: [
        { property: 'owner', target: () => PkoOwnerEntity, primary: true },
      ],
      primaryKeyOrder: ['owner', 'tenant'],
    });

    let error: unknown;
    try {
      getEntityPrimaryKeyColumns(Entity);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(YdbPrimaryKeyError);
    expect((error as YdbPrimaryKeyError).code).toBe(
      'PRIMARY_KEY_ORDER_MISMATCH',
    );
    expect((error as Error).message).toBe(
      'PRIMARY_KEY_ORDER_MISMATCH: entity "Generated": primaryKeyOrder must list every physical primary key column exactly once; ' +
        'missing [id, ownerId], unknown [owner, tenant]; physical primary key is [id, ownerId] (declared and relation-owned columns).',
    );
  });

  it('accepts an explicit order that lists every shadow PK column', () => {
    const Entity = makeEntity({
      table: 'pko_valid_shadow',
      primaryKeys: [['id', 'Uuid']],
      relations: [
        { property: 'owner', target: () => PkoOwnerEntity, primary: true },
      ],
      primaryKeyOrder: ['ownerId', 'id'],
    });

    expect(getEntityPrimaryKeyColumns(Entity)).toEqual(['ownerId', 'id']);
  });

  it('rejects a duplicate entry at decoration time', () => {
    expect(() =>
      YdbEntity('pko_invalid_duplicate', {
        primaryKeyOrder: ['tenant_id', 'tenant_id'],
      })(class Duplicate extends YdbBaseEntity {}),
    ).toThrow(
      'PRIMARY_KEY_ORDER_INVALID: entity "Duplicate": primaryKeyOrder contains duplicate column "tenant_id".',
    );
  });

  it('rejects a non-array and an empty primaryKeyOrder', () => {
    expect(() =>
      YdbEntity('pko_invalid_non_array', {
        primaryKeyOrder: 'id' as unknown as string[],
      })(class NonArray extends YdbBaseEntity {}),
    ).toThrow(
      'PRIMARY_KEY_ORDER_INVALID: entity "NonArray": primaryKeyOrder must be a non-empty array of non-empty strings.',
    );
    expect(() =>
      YdbEntity('pko_invalid_empty', { primaryKeyOrder: [] })(
        class Empty extends YdbBaseEntity {},
      ),
    ).toThrow(
      'PRIMARY_KEY_ORDER_INVALID: entity "Empty": primaryKeyOrder must be a non-empty array of non-empty strings.',
    );
  });

  it('rejects non-string and whitespace-only entries at decoration time', () => {
    expect(() =>
      YdbEntity('pko_invalid_entry', {
        primaryKeyOrder: ['id', 42 as unknown as string],
      })(class NonString extends YdbBaseEntity {}),
    ).toThrow('PRIMARY_KEY_ORDER_INVALID');
    expect(() =>
      YdbEntity('pko_invalid_blank', { primaryKeyOrder: ['   '] })(
        class Blank extends YdbBaseEntity {},
      ),
    ).toThrow('PRIMARY_KEY_ORDER_INVALID');
  });

  it('reports PK-order problems as a validation issue with path entity.X.primaryKeyOrder', () => {
    const Entity = makeEntity({
      table: 'pko_invalid_validation',
      primaryKeys: [['id', 'Uuid']],
      relations: [
        { property: 'owner', target: () => PkoOwnerEntity, primary: true },
      ],
      primaryKeyOrder: ['id'],
    });

    const issues = validateEntityMetadataIssues(Entity, {
      encryptionProviderConfigured: false,
      blindIndexProviderConfigured: false,
    });

    expect(issues).toContainEqual({
      code: 'PRIMARY_KEY_ORDER_MISMATCH',
      path: 'entity.Generated.primaryKeyOrder',
      message: expect.stringContaining('missing [ownerId]'),
      severity: 'error',
    });
  });

  it('does not turn a PK-order problem into MISSING_PRIMARY_KEY', () => {
    const Entity = makeEntity({
      table: 'pko_invalid_not_missing',
      primaryKeys: [['id', 'Uuid']],
      relations: [
        { property: 'owner', target: () => PkoOwnerEntity, primary: true },
      ],
      primaryKeyOrder: ['id'],
    });

    const issues = validateEntityMetadataIssues(Entity, {
      encryptionProviderConfigured: false,
      blindIndexProviderConfigured: false,
    });

    expect(issues.some((issue) => issue.code === 'MISSING_PRIMARY_KEY')).toBe(
      false,
    );
  });

  it('an invalid primaryKeyOrder fails before any DB access', () => {
    const Entity = makeEntity({
      table: 'pko_invalid_no_db',
      primaryKeys: [['id', 'Uuid']],
      relations: [
        { property: 'owner', target: () => PkoOwnerEntity, primary: true },
      ],
      primaryKeyOrder: ['id'],
    });
    const db = createScriptedExecutor();
    Entity.setExecutor(db.executor);

    try {
      expect(() => getEntityPrimaryKeyColumns(Entity)).toThrow(
        YdbPrimaryKeyError,
      );
      expect(db.calls).toHaveLength(0);
    } finally {
      Entity.setExecutor(undefined);
    }
  });
});

describe('primary key introspection', () => {
  it('describes a plain entity', () => {
    expect(describeEntityPrimaryKey(PlainPkEntity)).toEqual({
      entity: 'PlainPkEntity',
      tableName: 'pko_plain',
      columns: [{ name: 'id', type: 'Uuid', source: 'declared' }],
      order: ['id'],
      explicit: false,
    });
  });

  it('describes a composite PK in declaration order', () => {
    expect(describeEntityPrimaryKey(CompositePkEntity)).toEqual({
      entity: 'CompositePkEntity',
      tableName: 'pko_composite',
      columns: [
        { name: 'order_id', type: 'Uuid', source: 'declared' },
        { name: 'tenant_id', type: 'Utf8', source: 'declared' },
      ],
      order: ['order_id', 'tenant_id'],
      explicit: false,
    });
  });

  it('marks shadow components with relation provenance and explicit flag', () => {
    expect(describeEntityPrimaryKey(ExplicitPkoAttachmentEntity)).toEqual({
      entity: 'ExplicitPkoAttachmentEntity',
      tableName: 'pko_attachments_explicit',
      columns: [
        {
          name: 'ownerId',
          type: 'Uuid',
          source: 'relation-shadow',
          relation: 'owner',
          referencedProperty: 'id',
        },
        { name: 'id', type: 'Uuid', source: 'declared' },
      ],
      order: ['ownerId', 'id'],
      explicit: true,
    });
  });

  it('columns.map((c) => c.name) always equals order', () => {
    for (const entity of [
      PlainPkEntity,
      CompositePkEntity,
      PkoAttachmentEntity,
      ExplicitPkoTenantRecordEntity,
    ]) {
      const described = describeEntityPrimaryKey(entity);
      expect(described.columns.map((column) => column.name)).toEqual([
        ...described.order,
      ]);
      expect(described.order).toEqual(getEntityPrimaryKeyColumns(entity));
    }
  });
});

describe('copy-on-write inheritance', () => {
  it('subclass with its own @YdbEntity does not inherit the parent order', () => {
    class InheritedOrder extends ExplicitCompositePkEntity {}
    YdbEntity('pko_inherited_no_order')(InheritedOrder);

    expect(getEntityPrimaryKeyColumns(InheritedOrder)).toEqual([
      'order_id',
      'tenant_id',
    ]);
    expect(describeEntityPrimaryKey(InheritedOrder).explicit).toBe(false);
    // The parent is not mutated.
    expect(getEntityPrimaryKeyColumns(ExplicitCompositePkEntity)).toEqual([
      'tenant_id',
      'order_id',
    ]);
  });

  it('subclass reorders inherited PK columns without mutating the parent metadata', () => {
    class ReorderedChild extends CompositePkEntity {}
    YdbEntity('pko_inherited_reordered', {
      primaryKeyOrder: ['tenant_id', 'order_id'],
    })(ReorderedChild);

    expect(getEntityPrimaryKeyColumns(ReorderedChild)).toEqual([
      'tenant_id',
      'order_id',
    ]);
    expect(getEntityPrimaryKeyColumns(CompositePkEntity)).toEqual([
      'order_id',
      'tenant_id',
    ]);
    expect(
      getYdbEntityMetadata(CompositePkEntity)!.primaryKeyOrder,
    ).toBeUndefined();
  });

  it('subclass that adds a PK column must list it in the explicit order', () => {
    class ChildWithExtraPk extends CompositePkEntity {}
    YdbPrimaryColumn('Uuid')(ChildWithExtraPk.prototype, 'extra_id');
    YdbEntity('pko_inherited_extra', {
      primaryKeyOrder: ['extra_id', 'tenant_id', 'order_id'],
    })(ChildWithExtraPk);

    expect(getEntityPrimaryKeyColumns(ChildWithExtraPk)).toEqual([
      'extra_id',
      'tenant_id',
      'order_id',
    ]);

    class BrokenChild extends CompositePkEntity {}
    YdbPrimaryColumn('Uuid')(BrokenChild.prototype, 'extra_id');
    YdbEntity('pko_inherited_extra_broken', {
      primaryKeyOrder: ['tenant_id', 'order_id'],
    })(BrokenChild);

    expect(() => getEntityPrimaryKeyColumns(BrokenChild)).toThrow(
      'missing [extra_id]',
    );
  });
});

describe('metadata dump and entity diagram', () => {
  it('metadata dump emits primaryKeyExplicit only for an explicit order', () => {
    const dump = buildMetadataDump([
      CompositePkEntity,
      ExplicitCompositePkEntity,
    ]);
    const automatic = dump.entities.find(
      (entity) => entity.table === 'pko_composite',
    )!;
    const explicit = dump.entities.find(
      (entity) => entity.table === 'pko_composite_explicit',
    )!;

    expect(automatic.primaryKey).toEqual(['order_id', 'tenant_id']);
    expect('primaryKeyExplicit' in automatic).toBe(false);
    expect(explicit.primaryKey).toEqual(['tenant_id', 'order_id']);
    expect(explicit.primaryKeyExplicit).toBe(true);
  });

  it('metadata dump stays at version 3 and byte-identical without the option', () => {
    const automaticSerialized = JSON.stringify(
      buildMetadataDump([CompositePkEntity]),
    );
    const dump = buildMetadataDump([CompositePkEntity]);

    expect(METADATA_DUMP_VERSION).toBe(3);
    expect(dump.version).toBe(3);
    expect(automaticSerialized).not.toContain('primaryKeyExplicit');

    // Golden baseline captured from the pre-#300 output shape: the automatic
    // path emits exactly these bytes (no additive `primaryKeyExplicit`).
    expect(automaticSerialized).toBe(
      '{"format":"ydb-orm/metadata-dump","version":3,"tenantDescriptors":[],"entities":[{"className":"CompositePkEntity","table":"pko_composite","primaryKey":["order_id","tenant_id"],"columns":[{"name":"order_id","type":"Uuid","primary":true},{"name":"status","type":"Utf8","primary":false},{"name":"tenant_id","type":"Utf8","primary":true}],"indexes":[],"ttl":null,"enums":[],"encryptedFields":[],"aadFields":[],"jsonColumns":[],"eagerLoad":[],"cache":null,"relations":[],"encryption":null}],"joinTables":[]}',
    );

    // Same entity dump with the optional field explicitly forced absent:
    // removing it changes nothing — the serialization is byte-for-byte equal.
    const forcedAbsent = structuredClone(dump);
    for (const entity of forcedAbsent.entities) {
      delete entity.primaryKeyExplicit;
    }
    expect(JSON.stringify(forcedAbsent)).toBe(automaticSerialized);

    // On an entity with an explicit order the additive field is present;
    // forcing it absent removes only that field, leaving the rest intact.
    const explicit = buildMetadataDump([ExplicitCompositePkEntity]);
    expect(JSON.stringify(explicit)).toContain('"primaryKeyExplicit":true');
    const explicitForcedAbsent = structuredClone(explicit);
    for (const entity of explicitForcedAbsent.entities) {
      delete entity.primaryKeyExplicit;
    }
    expect(JSON.stringify(explicitForcedAbsent)).not.toContain(
      'primaryKeyExplicit',
    );
  });

  it('entity:diagram renders PK-first blocks in the effective order', () => {
    const diagram = buildEntityDiagram([ExplicitCompositePkEntity]);
    const start = diagram.indexOf('"pko_composite_explicit" {');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = diagram.slice(start, diagram.indexOf('  }', start));

    expect(block.indexOf('tenant_id PK')).toBeGreaterThanOrEqual(0);
    expect(block.indexOf('order_id PK')).toBeGreaterThan(
      block.indexOf('tenant_id PK'),
    );
  });
});
