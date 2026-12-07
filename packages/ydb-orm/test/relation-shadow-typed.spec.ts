import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  YdbEnum,
  InMemoryQueryCache,
  ManyToOne,
  OneToOne,
  runWithRetry,
  configureEntities,
  createOrmScope,
  releaseOrmScope,
} from '../src/index.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { createScriptedExecutor } from './helpers/ydb-mock.js';
import { unavailableError } from './helpers/ydb-responses.js';

enum State {
  ACTIVE = 'active',
  BANNED = 'banned',
}

@YdbEntity('rs_enum_states')
class EnumState extends YdbBaseEntity {
  @YdbPrimaryColumn('Int32')
  @YdbEnum({ values: Object.values(State), storage: 'Int32' })
  state!: string;
}

@YdbEntity('rs_enum_owners')
class EnumOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => EnumState, { primary: true })
  stateRef?: EnumState;
}

@YdbEntity('rs_mixed_owners')
class MixedOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  organizationId!: string;

  @ManyToOne(() => Organization)
  organization?: Organization;
}

@YdbEntity('rs_fidelity_targets')
class FidelityTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Bytes')
  fingerprint!: Uint8Array;

  @YdbPrimaryColumn('Timestamp')
  created_at!: Date;
}

@YdbEntity('rs_fidelity_owners')
class FidelityOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => FidelityTarget)
  target?: FidelityTarget;
}

@YdbEntity('rs_legacy_oo_targets')
class LegacyOneToOneTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('rs_legacy_oo_owners')
class LegacyOneToOneOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  profileId?: string;

  @OneToOne(() => LegacyOneToOneTarget, 'profileId')
  profile?: LegacyOneToOneTarget;
}

@YdbEntity('rs_scope_orgs')
class ScopeShadowOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('rs_scope_owners')
class ScopeShadowOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => ScopeShadowOrg)
  organization?: ScopeShadowOrg;
}

const OWNER = '11111111-1111-4111-8111-111111111111';
const STATE = '22222222-2222-4222-8222-222222222222';

describe('typed shadow relation writes and cache fidelity', () => {
  afterEach(() => {
    for (const entity of [
      EnumState,
      EnumOwner,
      MixedOwner,
      FidelityTarget,
      FidelityOwner,
      LegacyOneToOneTarget,
      LegacyOneToOneOwner,
      ScopeShadowOrg,
      ScopeShadowOwner,
      Order,
      Organization,
    ]) {
      entity.setExecutor(undefined);
      entity.setCacheProvider(undefined);
    }
  });

  it('binds an Int32 enum-backed shadow PK and resolves it for delete', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_enum_owners`/).returns([[]]);
    db.expect(/DELETE FROM `rs_enum_owners`/).returns([[]]);
    EnumOwner.setExecutor(db.executor);

    const owner = new EnumOwner();
    owner.id = OWNER;
    owner.stateRef = { state: State.ACTIVE } as EnumState;
    await EnumOwner.insertMany([owner]);

    expect(db.calls[0].sql).toContain('`stateRefState`');
    expect((db.calls[0].params.stateRefState_0 as any).value).toBe(0);

    await EnumOwner.delete({
      id: OWNER,
      stateRef: { state: State.ACTIVE } as EnumState,
    });

    expect(db.calls[1].sql).toContain('`id` = $pk_id');
    expect(db.calls[1].sql).toContain('`stateRefState` = $pk_stateRefState');
    expect((db.calls[1].params.pk_stateRefState as any).value).toBe(0);
    db.assertComplete();
  });

  it('reconstructs an enum shadow key from cache and loads the target', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_enum_owners`/).returnsRows({
      id: OWNER,
      stateRefState: 0,
    });
    db.expect(/SELECT .* FROM `rs_enum_states`/).returnsRows({ state: 0 });
    EnumOwner.setCacheProvider(new InMemoryQueryCache());
    EnumOwner.setExecutor(db.executor);
    EnumState.setExecutor(db.executor);

    await EnumOwner.findAll({}, { cache: { ttlMs: 1_000 } });
    const cached = (
      await EnumOwner.findAll({}, { cache: { ttlMs: 1_000 } })
    )[0];
    await cached.loadRelations(['stateRef']);

    expect(cached.stateRef?.state).toBe(State.ACTIVE);
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });

  it('keeps Bytes and Date shadow components value-equal across a cache hit', async () => {
    const fingerprint = new Uint8Array([1, 2, 3, 4]);
    const createdAt = new Date('2026-01-02T03:04:05.000Z');
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_fidelity_owners`/).returnsRows({
      id: OWNER,
      targetFingerprint: fingerprint,
      targetCreatedAt: createdAt,
    });
    db.expect(/SELECT .* FROM `rs_fidelity_targets`/).returnsRows({
      fingerprint,
      created_at: createdAt,
    });
    FidelityOwner.setCacheProvider(new InMemoryQueryCache());
    FidelityOwner.setExecutor(db.executor);
    FidelityTarget.setExecutor(db.executor);

    await FidelityOwner.findAll({}, { cache: { ttlMs: 1_000 } });
    const cached = (
      await FidelityOwner.findAll({}, { cache: { ttlMs: 1_000 } })
    )[0];
    await cached.loadRelations(['target']);

    expect(cached.target?.fingerprint).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(cached.target?.created_at.getTime()).toBe(createdAt.getTime());
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });

  it('rejects a scalar-only partial composite FK before SQL (B10)', async () => {
    const db = createScriptedExecutor();
    MixedOwner.setExecutor(db.executor);
    const owner = new MixedOwner();
    owner.id = OWNER;
    owner.organizationId = STATE;

    await expect(MixedOwner.insertMany([owner])).rejects.toThrow(
      /RELATION_VALUE_INCOMPLETE: many-to-one "organization" on MixedOwner/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('keeps the legacy one-to-one write behavior: navigation does not write the FK', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_legacy_oo_owners`/).returns([[]]);
    LegacyOneToOneOwner.setExecutor(db.executor);
    const owner = new LegacyOneToOneOwner();
    owner.id = OWNER;
    owner.profile = { id: STATE } as LegacyOneToOneTarget;

    await LegacyOneToOneOwner.insertMany([owner]);

    expect(db.calls[0].sql).not.toContain('`profileId`');
    db.assertComplete();
  });

  it('retries with identical prepared relation parameters', async () => {
    const org = new Organization();
    org.id = STATE;
    org.region_id = 'eu';
    org.name = 'Acme';
    const order = new Order();
    order.id = OWNER;
    order.title = 'retry';
    order.organization = org;

    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `shadow_orders`/).throws(unavailableError());
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await runWithRetry(() => Order.insertMany([order]), {
      maxAttempts: 2,
      sleep: () => Promise.resolve(),
    });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toBe(db.calls[1].sql);
    expect(Object.keys(db.calls[0].params).sort()).toEqual(
      Object.keys(db.calls[1].params).sort(),
    );
    expect(String((db.calls[0].params.organizationId_0 as any).value)).toBe(
      String((db.calls[1].params.organizationId_0 as any).value),
    );
    db.assertComplete();
  });

  it('writes and reads shadow values inside a named ORM scope', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_scope_owners`/).returns([[]]);
    db.expect(/SELECT .* FROM `rs_scope_owners`/).returnsRows({
      id: OWNER,
      organizationId: STATE,
    });
    const scope = createOrmScope('shadow-named-scope');
    configureEntities([ScopeShadowOrg, ScopeShadowOwner], {
      executor: db.executor,
      scope,
    });

    const owner = new ScopeShadowOwner();
    owner.id = OWNER;
    owner.organization = { id: STATE } as ScopeShadowOrg;
    await ScopeShadowOwner.insertMany([owner]);

    const found = (await ScopeShadowOwner.findAll({}))[0];
    expect(db.calls[0].sql).toContain('`organizationId`');
    expect(Object.keys(found)).not.toContain('organizationId');

    releaseOrmScope(scope);
    db.assertComplete();
  });
});
