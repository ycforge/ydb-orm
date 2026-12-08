import 'reflect-metadata';
import { describe, it, expect } from '@jest/globals';
import { YdbEntity } from '../decorators/entity.decorator.js';
import { YdbColumn, YdbPrimaryColumn } from '../decorators/column.decorator.js';
import { ManyToOne } from '../decorators/relation.decorators.js';
import { YdbBaseEntity } from '../entity/base-entity.js';
import { getYdbEntityMetadata } from '../metadata/entity-metadata.js';
import { Type_PrimitiveTypeId } from '@ydbjs/api/value';
import {
  buildExpectedTableSchema,
  checkTableSchema,
  generateCreateTableYql,
  type ExpectedTableSchema,
  type YdbTableDescription,
} from './schema-sync.js';
import { planMigration } from '../migrations/migration-generator.js';

@YdbEntity('rs_organizations')
class RsOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;
}

@YdbEntity('rs_orders')
class RsOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => RsOrganization)
  organization?: RsOrganization;
}

@YdbEntity('rs_lines')
class RsLine extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  line_id!: string;

  @ManyToOne(() => RsOrganization, { primary: true })
  organization?: RsOrganization;
}

@YdbEntity('rs_dup_owners')
class RsDupOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => RsOrganization)
  acctRecord?: RsOrganization;

  @ManyToOne(() => RsOrganization)
  acct_record?: RsOrganization;
}

@YdbEntity('rs_bad_carrier')
class RsBadCarrier extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => RsOrganization, 'missing_carrier')
  organization?: RsOrganization;
}

@YdbEntity('rs_plain')
class RsPlain extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;
}

function description(
  columns: Record<string, Type_PrimitiveTypeId>,
  primaryKey: string[],
): YdbTableDescription {
  return {
    columns: new Map(Object.entries(columns)),
    primaryKey,
    indexes: [],
  };
}

describe('schema sync: relation-owned shadow columns', () => {
  it('builds expected columns and physical PK in deterministic order', () => {
    const order = buildExpectedTableSchema(getYdbEntityMetadata(RsOrder)!);
    expect(Object.keys(order.columns)).toEqual([
      'id',
      'title',
      'organizationId',
      'organizationRegionId',
    ]);
    expect(order.primaryKey).toEqual(['id']);
    expect(order.shadowColumns).toEqual([
      'organizationId',
      'organizationRegionId',
    ]);

    const line = buildExpectedTableSchema(getYdbEntityMetadata(RsLine)!);
    expect(line.primaryKey).toEqual([
      'line_id',
      'organizationId',
      'organizationRegionId',
    ]);
  });

  it('emits shadow columns in CREATE TABLE', () => {
    const yql = generateCreateTableYql(
      buildExpectedTableSchema(getYdbEntityMetadata(RsLine)!),
    );
    expect(yql).toContain('`organizationId` Uuid');
    expect(yql).toContain('`organizationRegionId` Utf8');
    expect(yql).toContain(
      'PRIMARY KEY (`line_id`, `organizationId`, `organizationRegionId`)',
    );
  });

  it('reports a missing non-PK shadow column as an additive change', () => {
    const expected = buildExpectedTableSchema(getYdbEntityMetadata(RsOrder)!);
    const check = checkTableSchema(
      expected,
      description(
        {
          id: Type_PrimitiveTypeId.UUID,
          title: Type_PrimitiveTypeId.UTF8,
          organizationId: Type_PrimitiveTypeId.UUID,
        },
        ['id'],
      ),
    );
    expect(check.missingColumns).toEqual([['organizationRegionId', 'Utf8']]);
  });

  it('treats a shadow PK divergence as a primary key mismatch (manual migration)', () => {
    const expected = buildExpectedTableSchema(getYdbEntityMetadata(RsLine)!);
    const check = checkTableSchema(
      expected,
      description(
        {
          line_id: Type_PrimitiveTypeId.UUID,
          organizationId: Type_PrimitiveTypeId.UUID,
          organizationRegionId: Type_PrimitiveTypeId.UTF8,
        },
        ['line_id'],
      ),
    );
    expect(check.primaryKeyMatches).toBe(false);
    expect(check.missingPrimaryKeyColumns).toEqual([
      'organizationId',
      'organizationRegionId',
    ]);
  });

  it('never suggests a rename for a shadow column', () => {
    const expected = buildExpectedTableSchema(getYdbEntityMetadata(RsOrder)!);
    const check = checkTableSchema(
      expected,
      description(
        {
          id: Type_PrimitiveTypeId.UUID,
          title: Type_PrimitiveTypeId.UTF8,
          legacy_organization_id: Type_PrimitiveTypeId.UUID,
        },
        ['id'],
      ),
    );
    expect(check.missingColumns).toHaveLength(2);
    expect(check.extraColumns).toEqual(['legacy_organization_id']);
    expect(check.likelyRenames).toEqual([]);
  });

  it('suppresses a like-for-like rename when the table has generated columns', () => {
    const expected = buildExpectedTableSchema(getYdbEntityMetadata(RsOrder)!);
    const check = checkTableSchema(
      expected,
      description(
        {
          id: Type_PrimitiveTypeId.UUID,
          title: Type_PrimitiveTypeId.UTF8,
          organizationId: Type_PrimitiveTypeId.UUID,
          legacy_region: Type_PrimitiveTypeId.UTF8,
        },
        ['id'],
      ),
    );
    expect(check.missingColumns).toEqual([['organizationRegionId', 'Utf8']]);
    expect(check.extraColumns).toEqual(['legacy_region']);
    expect(check.likelyRenames).toEqual([]);
  });

  it('suppresses a removed shadow source via previous metadata', () => {
    const expected = {
      tableName: 'rs_removed_shadow',
      columns: { id: 'Uuid', title2: 'Utf8' } as Record<
        string,
        'Uuid' | 'Utf8'
      >,
      primaryKey: ['id'],
      indexes: [],
      previousShadowColumns: ['organizationId'],
    };
    const check = checkTableSchema(expected, {
      columns: new Map([
        ['id', Type_PrimitiveTypeId.UUID],
        ['organizationId', Type_PrimitiveTypeId.UTF8],
      ]),
      primaryKey: ['id'],
      indexes: [],
    });
    expect(check.missingColumns).toEqual([['title2', 'Utf8']]);
    expect(check.extraColumns).toEqual(['organizationId']);
    expect(check.likelyRenames).toEqual([]);
  });

  it('strict schema construction rejects a malformed shadow relation (B2)', () => {
    expect(() =>
      buildExpectedTableSchema(getYdbEntityMetadata(RsDupOwner)!),
    ).toThrow(/RELATION_SHADOW_COLUMN_COLLISION/);
  });

  it('strict schema rejects a missing explicit source carrier (S-B6)', () => {
    expect(() =>
      buildExpectedTableSchema(getYdbEntityMetadata(RsBadCarrier)!),
    ).toThrow(/RELATION_JOIN_COLUMN_NOT_ON_SOURCE/);
  });

  it('reports rename hints for metadata-built tables without generated columns', () => {
    const expected = buildExpectedTableSchema(getYdbEntityMetadata(RsPlain)!);
    const current = description(
      {
        id: Type_PrimitiveTypeId.UUID,
        legacy_title: Type_PrimitiveTypeId.UTF8,
      },
      ['id'],
    );
    const check = checkTableSchema(expected, current);
    expect(check.missingColumns).toEqual([['title', 'Utf8']]);
    expect(check.extraColumns).toEqual(['legacy_title']);
    expect(check.likelyRenames).toEqual([
      { from: 'legacy_title', to: 'title' },
    ]);

    const plan = planMigration([expected], [current]);
    expect((plan.suggestions ?? []).join('\n')).toContain(
      'RENAME COLUMN `legacy_title` TO `title`',
    );
    expect(plan.up.join('\n')).not.toContain('ADD COLUMN `title`');
  });

  it('suppresses rename hints for metadata tables with generated columns', () => {
    const expected = buildExpectedTableSchema(getYdbEntityMetadata(RsOrder)!);
    const current = description(
      {
        id: Type_PrimitiveTypeId.UUID,
        title: Type_PrimitiveTypeId.UTF8,
        organizationId: Type_PrimitiveTypeId.UUID,
        organizationRegionId: Type_PrimitiveTypeId.UTF8,
        legacy_title: Type_PrimitiveTypeId.UTF8,
      },
      ['id'],
    );
    const check = checkTableSchema(expected, current);
    expect(check.likelyRenames).toEqual([]);
  });

  it('honours an explicit allowRenameHints=false opt-out', () => {
    const expected: ExpectedTableSchema = {
      ...buildExpectedTableSchema(getYdbEntityMetadata(RsPlain)!),
      allowRenameHints: false,
    };
    const check = checkTableSchema(
      expected,
      description(
        {
          id: Type_PrimitiveTypeId.UUID,
          legacy_title: Type_PrimitiveTypeId.UTF8,
        },
        ['id'],
      ),
    );
    expect(check.likelyRenames).toEqual([]);
  });
});
