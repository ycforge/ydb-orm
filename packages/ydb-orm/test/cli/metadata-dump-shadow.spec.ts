import 'reflect-metadata';
import { describe, it, expect } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  YdbIndex,
  buildMetadataDump,
  buildEntityDiagram,
  METADATA_DUMP_VERSION,
} from '../../src/index.js';

@YdbEntity('mds_organizations')
class MdsOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;
}

@YdbEntity('mds_orders')
@YdbIndex({ columns: ['organizationId'] })
class MdsOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => MdsOrganization)
  organization?: MdsOrganization;
}

describe('metadata dump v2: shadow foreign keys', () => {
  it('marks shadow columns and exposes every composite component', () => {
    const dump = buildMetadataDump([MdsOrder, MdsOrganization]);
    expect(dump.version).toBe(2);
    expect(METADATA_DUMP_VERSION).toBe(2);

    const order = dump.entities.find(
      (entity) => entity.table === 'mds_orders',
    )!;
    expect(order.primaryKey).toEqual(['id']);
    expect(
      order.columns.find((column) => column.name === 'organizationId'),
    ).toEqual({
      name: 'organizationId',
      type: 'Uuid',
      primary: false,
      shadow: true,
      origin: 'many-to-one',
      relation: 'organization',
      referencedProperty: 'id',
    });
    expect(
      order.columns.find((column) => column.name === 'organizationRegionId'),
    ).toEqual({
      name: 'organizationRegionId',
      type: 'Utf8',
      primary: false,
      shadow: true,
      origin: 'many-to-one',
      relation: 'organization',
      referencedProperty: 'region_id',
    });

    const relation = order.relations.find(
      (entry) => entry.property === 'organization',
    )!;
    expect(relation.joinColumn).toBe('organizationId');
    expect(relation.joinColumns?.map((column) => column.name)).toEqual([
      'organizationId',
      'organizationRegionId',
    ]);
    expect(relation.joinColumns?.every((column) => column.shadow)).toBe(true);

    // Index over a physical shadow name is accepted and dumped.
    expect(order.indexes).toEqual([
      {
        name: 'mds_orders__organizationId',
        columns: ['organizationId'],
        unique: false,
      },
    ]);
  });

  it('is deterministic and contains no runtime values', () => {
    const first = JSON.stringify(
      buildMetadataDump([MdsOrder, MdsOrganization]),
    );
    const second = JSON.stringify(
      buildMetadataDump([MdsOrder, MdsOrganization]),
    );
    expect(second).toBe(first);
    expect(first).not.toContain('22222222-2222-4222-8222');
  });

  it('renders shadow columns as physical FK attributes and one composite edge', () => {
    const diagram = buildEntityDiagram([MdsOrder, MdsOrganization]);
    expect(diagram).toContain('Utf8 organizationRegionId FK "shadow"');
    expect(diagram).toContain('Uuid organizationId FK "shadow"');
    expect(
      diagram.match(
        /"mds_organizations" \|\|--o\{ "mds_orders" : "organization"/g,
      ),
    ).toHaveLength(1);
  });
});
