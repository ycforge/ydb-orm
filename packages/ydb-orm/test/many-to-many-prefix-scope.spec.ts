import 'reflect-metadata';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  EagerLoad,
  JoinTable,
  ManyToMany,
  YdbBaseEntity,
  YdbEntity,
  YdbPrimaryColumn,
  configureEntities,
  createOrmScope,
  getEntityOrmScope,
  getYdbRelationsMetadata,
  releaseOrmScope,
} from '../src/index.js';
import { resolveManyToManyJoinTable } from '../src/relations/resolve-join-table.js';
import { buildExpectedSchemas } from '../src/schema/schema-sync.js';
import { createMockExecutor } from './helpers/mock-executor.js';

@YdbEntity('mps_parents')
@EagerLoad(['children'])
class MpsParentA extends YdbBaseEntity {
  @YdbPrimaryColumn('Int64')
  parent_id!: bigint;

  @ManyToMany(() => MpsChildA, (child) => child.parents)
  @JoinTable('mps_shared_join', {
    joinColumn: 'parent_ref',
    inverseJoinColumn: 'child_key',
  })
  children?: any[];
}

@YdbEntity('mps_children')
class MpsChildA extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  child_key!: string;

  @ManyToMany(() => MpsParentA, (parent) => parent.children)
  parents?: any[];
}

@YdbEntity('mps_other_parents')
class MpsParentB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @ManyToMany(() => MpsChildB, (child) => child.parents)
  @JoinTable('mps_shared_join')
  children?: any[];
}

@YdbEntity('mps_other_children')
class MpsChildB extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @ManyToMany(() => MpsParentB, (parent) => parent.children)
  parents?: any[];
}

@YdbEntity('mps_unclaimed_parents')
class MpsUnclaimedParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Int64')
  id!: bigint;

  @ManyToMany(() => MpsUnclaimedChild, (child) => child.parents)
  @JoinTable('mps_fallback_join')
  children?: any[];
}

@YdbEntity('mps_unclaimed_children')
class MpsUnclaimedChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  code!: string;

  @ManyToMany(() => MpsUnclaimedParent, (parent) => parent.children)
  parents?: any[];
}

@YdbEntity('mps_mirror_parents')
class MpsMirrorParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Int64')
  parent_id!: bigint;

  @ManyToMany(() => MpsMirrorChild, (child) => child.parents)
  @JoinTable('mps_mirror_join', {
    joinColumn: 'parent_ref',
    inverseJoinColumn: 'child_key',
  })
  children?: any[];
}

@YdbEntity('mps_mirror_children')
class MpsMirrorChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  child_key!: string;

  @ManyToMany(() => MpsMirrorParent, (parent) => parent.children)
  @JoinTable('mps_mirror_join', {
    joinColumn: 'child_key',
    inverseJoinColumn: 'parent_ref',
  })
  parents?: any[];
}

@YdbEntity('mps_fallback_parents')
class MpsFallbackParent extends YdbBaseEntity {
  @YdbPrimaryColumn('Int64')
  parent_id!: bigint;

  @ManyToMany(() => MpsFallbackChild, (child) => child.parents)
  @JoinTable('mps_fallback_join', {
    joinColumn: 'parent_ref',
    inverseJoinColumn: 'child_key',
  })
  children?: any[];
}

@YdbEntity('mps_fallback_children')
class MpsFallbackChild extends YdbBaseEntity {
  @YdbPrimaryColumn('Utf8')
  child_key!: string;

  @ManyToMany(() => MpsFallbackParent, (parent) => parent.children)
  parents?: any[];
}

const ALL_CLASSES = [
  MpsParentA,
  MpsChildA,
  MpsParentB,
  MpsChildB,
  MpsUnclaimedParent,
  MpsUnclaimedChild,
  MpsFallbackParent,
  MpsFallbackChild,
  MpsMirrorParent,
  MpsMirrorChild,
];

function cleanupScopes(): void {
  for (const cls of ALL_CLASSES) {
    const scope = getEntityOrmScope(cls);
    if (scope) releaseOrmScope(scope);
  }
}

afterEach(() => cleanupScopes());

describe('prefixed cross-scope join-table conflict checks (#315)', () => {
  it('allows the same logical join table name in different prefixed scopes and queries physical tables', async () => {
    const scopeA = createOrmScope('a', { prefix: 'a_' });
    const scopeB = createOrmScope('b', { prefix: 'b_' });
    const mockA = createMockExecutor();
    const mockB = createMockExecutor();
    configureEntities([MpsParentA, MpsChildA], {
      executor: mockA.executor,
      scope: scopeA,
    });
    configureEntities([MpsParentB, MpsChildB], {
      executor: mockB.executor,
      scope: scopeB,
    });

    expect(
      buildExpectedSchemas([MpsParentA, MpsChildA], { prefix: 'a_' }).map(
        (s) => s.tableName,
      ),
    ).toContain('a_mps_shared_join');
    expect(
      buildExpectedSchemas([MpsParentB, MpsChildB], { prefix: 'b_' }).map(
        (s) => s.tableName,
      ),
    ).toContain('b_mps_shared_join');

    const parentA = Object.assign(new MpsParentA(), { parent_id: 1n });
    await parentA.loadRelations(['children']);
    expect(mockA.queries).toHaveLength(1);
    expect(mockA.queries[0].sql).toContain('FROM `a_mps_shared_join`');
    expect(mockA.queries[0].sql).not.toContain('b_mps_shared_join');

    const parentB = Object.assign(new MpsParentB(), {
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    await parentB.loadRelations(['children']);
    expect(mockB.queries).toHaveLength(1);
    expect(mockB.queries[0].sql).toContain('FROM `b_mps_shared_join`');
    // Eager loading through the owner side works as well.
    expect(mockB.queries[0].sql.includes('`mps_other_parents_uuid`')).toBe(
      true,
    );
  });

  it('still throws for diverging declarations with the same physical prefix across scopes', async () => {
    const scopeA = createOrmScope('same-a', { prefix: 'same_' });
    const scopeB = createOrmScope('same-b', { prefix: 'same_' });
    configureEntities([MpsParentA, MpsChildA], {
      executor: createMockExecutor().executor,
      scope: scopeA,
    });
    configureEntities([MpsParentB, MpsChildB], {
      executor: createMockExecutor().executor,
      scope: scopeB,
    });
    const parentA = Object.assign(new MpsParentA(), { parent_id: 1n });
    await expect(parentA.loadRelations(['children'])).rejects.toThrow(
      /Conflicting definitions for many-to-many join table "mps_shared_join"[\s\S]*MpsParentB\.children/,
    );
  });

  it('falls back to the current prefix for unclaimed registered entities (strictness preserved)', async () => {
    const scope = createOrmScope('unclaimed-a', { prefix: 'fallback_' });
    configureEntities([MpsFallbackParent, MpsFallbackChild], {
      executor: createMockExecutor().executor,
      scope,
    });
    // MpsUnclaimedParent/MpsUnclaimedChild are registered globally but never
    // claimed by a scope: they must be checked under the current prefix.
    const parent = Object.assign(new MpsFallbackParent(), { parent_id: 1n });
    await expect(parent.loadRelations(['children'])).rejects.toThrow(
      /Conflicting definitions for many-to-many join table "mps_fallback_join"[\s\S]*MpsUnclaimedParent\.children/,
    );
  });

  it('allows mirrored equivalent join-table declarations under a prefix', () => {
    const relation = getYdbRelationsMetadata(MpsMirrorParent).find(
      (candidate) => candidate.propertyKey === 'children',
    )!;
    const resolved = resolveManyToManyJoinTable(
      MpsMirrorParent,
      relation,
      'eq_',
    );
    expect(resolved?.tableName).toBe('eq_mps_mirror_join');
    expect(resolved?.ownerColumn).toBe('parent_ref');
    expect(resolved?.inverseColumn).toBe('child_key');
    expect(
      buildExpectedSchemas([MpsMirrorParent, MpsMirrorChild], {
        prefix: 'eq_',
      }).map((schema) => schema.tableName),
    ).toContain('eq_mps_mirror_join');
  });

  it('does not treat an unprefixed claimed scope as colliding with a prefixed scope', async () => {
    const scopeA = createOrmScope('prefixed', { prefix: 'p_' });
    const scopeB = createOrmScope('plain');
    const mockA = createMockExecutor();
    configureEntities([MpsParentA, MpsChildA], {
      executor: mockA.executor,
      scope: scopeA,
    });
    configureEntities([MpsParentB, MpsChildB], {
      executor: createMockExecutor().executor,
      scope: scopeB,
    });
    const parentA = Object.assign(new MpsParentA(), { parent_id: 1n });
    await parentA.loadRelations(['children']);
    expect(mockA.queries[0].sql).toContain('FROM `p_mps_shared_join`');
  });
});
