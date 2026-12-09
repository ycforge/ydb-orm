import 'reflect-metadata';
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  YdbEnum,
  YdbEncrypted,
  InMemoryQueryCache,
  ManyToOne,
  EagerLoad,
  ManyToMany,
  JoinTable,
  OneToOne,
  BeforeRemove,
  withRetryPolicy,
  mapToYdb,
  canonicalStoredValue,
  configureEntities,
  getOrCreateRepository,
  createOrmScope,
  releaseOrmScope,
  buildExpectedTableSchema,
  getYdbEntityMetadata,
  validateEntityMetadataIssues,
} from '../src/index.js';
import { Organization } from './fixtures/relation_shadow/organization.entity.js';
import { Account } from './fixtures/relation_shadow/single-target.entity.js';
import { Order } from './fixtures/relation_shadow/order.entity.js';
import { OrderLine } from './fixtures/relation_shadow/order-line.entity.js';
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

  @YdbColumn('Bool')
  flag?: boolean;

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

@YdbEntity('rs_projected_adopted_orders')
@EagerLoad(['target'])
class ProjectedAdoptedOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  note!: string;

  @YdbColumn('Uuid')
  targetId!: string;

  @ManyToOne(() => ScopeShadowOrg)
  target?: ScopeShadowOrg;
}

@YdbEntity('rs_bytes_keys')
class BytesKey extends YdbBaseEntity {
  @YdbPrimaryColumn('Bytes')
  id!: Uint8Array;

  @YdbColumn('Utf8')
  label!: string;
}

@YdbEntity('rs_enc_shadow_owners')
class EncShadowOwner extends YdbBaseEntity {
  @YdbColumn('Utf8')
  name!: string;

  @YdbEncrypted({ blindIndex: false })
  secret!: string;

  @ManyToOne(() => ScopeShadowOrg, { primary: true })
  key?: ScopeShadowOrg;
}

@YdbEntity('rs_mixed_adopted_owners')
class MixedAdoptedOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Uuid')
  organizationId!: string;

  @YdbColumn('Utf8')
  note!: string;

  @ManyToOne(() => Organization)
  organization?: Organization;
}

@YdbEntity('rs_shadow_only_targets')
class ShadowOnlyTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('rs_shadow_only_owners')
class ShadowOnlyOwner extends YdbBaseEntity {
  @ManyToOne(() => ShadowOnlyTarget, { primary: true })
  organization?: ShadowOnlyTarget;
}

@YdbEntity('rs_numeric_enum_targets')
class NumericEnumTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Int32')
  @YdbEnum({ values: ['1', '0'], storage: 'Int32' })
  id!: number;
}

@YdbEntity('rs_numeric_enum_owners')
class NumericEnumOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @ManyToOne(() => NumericEnumTarget)
  target?: NumericEnumTarget;
}

@YdbEntity('rs_numeric_enum_explicit')
class NumericEnumExplicitOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @YdbColumn('Int32')
  targetId!: number;

  @ManyToOne(() => NumericEnumTarget, 'targetId')
  target?: NumericEnumTarget;
}

@YdbEntity('rs_numeric_composite_targets')
class NumericCompositeTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Int32')
  @YdbEnum({ values: ['1', '0'], storage: 'Int32' })
  id!: number;

  @YdbPrimaryColumn('Utf8')
  region!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('rs_numeric_composite_owners')
class NumericCompositeOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  uuid!: string;

  @ManyToOne(() => NumericCompositeTarget)
  target?: NumericCompositeTarget;
}

@YdbEntity('rs_adopted_pk_owners')
class AdoptedPkNavOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  accountId!: string;

  @YdbColumn('Utf8')
  name!: string;

  @ManyToOne(() => ScopeShadowOrg, { primary: true })
  account?: ScopeShadowOrg;
}

@YdbEntity('rs_m2m_keys')
class M2mKeySource extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('rs_m2m_targets')
class M2mTarget extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  name!: string;
}

@YdbEntity('rs_m2m_shadow_owners')
class M2mShadowOwner extends YdbBaseEntity {
  @ManyToOne(() => M2mKeySource, { primary: true })
  key?: M2mKeySource;

  @ManyToMany(() => M2mTarget)
  @JoinTable('rs_m2m_links')
  targets?: M2mTarget[];
}

@YdbEntity('rs_adopted_enum_owners')
class AdoptedEnumOwner extends YdbBaseEntity {
  static lastHookValue: unknown;

  @YdbPrimaryColumn('Int32')
  accountId!: number;

  @YdbColumn('Utf8')
  name!: string;

  @ManyToOne(() => NumericEnumTarget, { primary: true })
  account?: NumericEnumTarget;

  @BeforeRemove
  onBeforeRemove(): void {
    AdoptedEnumOwner.lastHookValue = this.accountId;
  }
}

@YdbEntity('rs_adopted_enum_opposite_owners')
class AdoptedEnumOppositeOwner extends YdbBaseEntity {
  static lastHookValue: unknown;

  @YdbPrimaryColumn('Int32')
  @YdbEnum({ values: ['0', '1'], storage: 'Int32' })
  accountId!: number;

  @YdbColumn('Utf8')
  name!: string;

  @ManyToOne(() => NumericEnumTarget, { primary: true })
  account?: NumericEnumTarget;

  @BeforeRemove
  onBeforeRemove(): void {
    AdoptedEnumOppositeOwner.lastHookValue = this.accountId;
  }
}

@YdbEntity('rs_leaf_keys')
class LeafKey extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('rs_leaf_mids')
class LeafMid extends YdbBaseEntity {
  @YdbColumn('Utf8')
  name!: string;

  @ManyToOne(() => ScopeShadowOrg, { primary: true })
  key?: ScopeShadowOrg;
}

@YdbEntity('rs_leaves')
class LeafEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => LeafMid)
  mid?: LeafMid;
}

@YdbEntity('rs_nested_keys')
class NestedKey extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

@YdbEntity('rs_nested_mids')
class NestedMid extends YdbBaseEntity {
  @ManyToOne(() => NestedKey, { primary: true })
  key?: NestedKey;
}

@YdbEntity('rs_nested_leaves')
class NestedLeaf extends YdbBaseEntity {
  @ManyToOne(() => NestedMid, { primary: true })
  mid?: NestedMid;
}

const OWNER = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = OWNER;
const STATE = '22222222-2222-4222-8222-222222222222';
const ORG_B = '33333333-3333-4333-8333-333333333333';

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
      ProjectedAdoptedOrder,
      MixedAdoptedOwner,
      BytesKey,
      EncShadowOwner,
      OrderLine,
      ShadowOnlyTarget,
      ShadowOnlyOwner,
      NumericEnumTarget,
      NumericEnumOwner,
      NumericEnumExplicitOwner,
      NumericCompositeTarget,
      NumericCompositeOwner,
      AdoptedPkNavOwner,
      M2mKeySource,
      M2mTarget,
      M2mShadowOwner,
      AdoptedEnumOwner,
      AdoptedEnumOppositeOwner,
      LeafKey,
      LeafMid,
      LeafEntity,
      NestedKey,
      NestedMid,
      NestedLeaf,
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

  it('accepts a complete navigation object with a partial adopted declared tuple (B10)', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_mixed_owners`/).returns([[]]);
    MixedOwner.setExecutor(db.executor);
    const owner = new MixedOwner();
    owner.id = OWNER;
    owner.organizationId = STATE;
    owner.organization = { id: STATE, region_id: 'eu' } as Organization;

    await MixedOwner.insertMany([owner]);

    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId`');
    expect(sql).toContain('`organizationRegionId`');
    expect((db.calls[0].params.organizationRegionId_0 as any).value).toBe('eu');
    db.assertComplete();
  });

  it('rejects an adopted scalar conflicting with a complete navigation object (B10)', async () => {
    const db = createScriptedExecutor();
    MixedOwner.setExecutor(db.executor);
    const owner = new MixedOwner();
    owner.id = OWNER;
    owner.organizationId = ORG_B;
    owner.organization = { id: STATE, region_id: 'eu' } as Organization;

    await expect(MixedOwner.insertMany([owner])).rejects.toThrow(
      /RELATION_VALUE_CONFLICT: many-to-one "organization" on MixedOwner/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('rejects a null adopted scalar with a non-null navigation object (B10)', async () => {
    const db = createScriptedExecutor();
    MixedOwner.setExecutor(db.executor);
    const owner = new MixedOwner();
    owner.id = OWNER;
    owner.organizationId = null as any;
    owner.organization = { id: STATE, region_id: 'eu' } as Organization;

    await expect(MixedOwner.insertMany([owner])).rejects.toThrow(
      /RELATION_VALUE_CONFLICT: many-to-one "organization" on MixedOwner/,
    );
    expect(db.calls).toHaveLength(0);
  });

  it('loads explicit relations from the declared scalar, not a stale navigation (R5-B2)', async () => {
    const scalarId = '11111111-1111-4111-8111-111111111111';
    const navId = '22222222-2222-4222-8222-222222222222';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_legacy_oo_targets`/).returnsRows({
      id: scalarId,
    });
    LegacyOneToOneOwner.setExecutor(db.executor);
    LegacyOneToOneTarget.setExecutor(db.executor);

    const owner = Object.assign(new LegacyOneToOneOwner(), {
      id: OWNER,
      profileId: scalarId,
      profile: { id: navId } as LegacyOneToOneTarget,
    });
    await owner.loadRelations(['profile']);

    const targetCall = db.calls[0];
    const uuidParam = Object.values(targetCall.params)[0] as any;
    const expected = mapToYdb('Uuid', scalarId) as any;
    expect(uuidParam.low128).toBe(expected.low128);
    expect(uuidParam.high128).toBe(expected.high128);
    expect(owner.profile?.id).toBe(scalarId);
    db.assertComplete();
  });

  it('does not clear an explicit FK when a loaded target is missing (R6-B1)', async () => {
    const scalarId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_legacy_oo_targets`/).returns([[]]);
    db.expect(/UPDATE `rs_legacy_oo_owners`/).returnsRows({
      id: OWNER,
      profileId: scalarId,
      flag: true,
    });
    LegacyOneToOneOwner.setExecutor(db.executor);
    LegacyOneToOneTarget.setExecutor(db.executor);

    const owner = Object.assign(new LegacyOneToOneOwner(), {
      id: OWNER,
      profileId: scalarId,
      flag: false,
    });
    await owner.loadRelations(['profile']);
    expect(owner.profile).toBeNull();

    owner.flag = true;
    await LegacyOneToOneOwner.save(owner);

    const update = db.calls[1];
    expect(update.sql).toContain('`profileId` = $profileId');
    const bound = update.params.profileId as any;
    const expected = mapToYdb('Uuid', scalarId) as any;
    expect(bound.low128).toBe(expected.low128);
    expect(bound.high128).toBe(expected.high128);
    db.assertComplete();
  });

  it('explicit load hit then scalar-only change updates the scalar without conflict (R7-B1)', async () => {
    const oldId = '11111111-1111-4111-8111-111111111111';
    const newId = '22222222-2222-4222-8222-222222222222';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_legacy_oo_targets`/).returnsRows({
      id: oldId,
    });
    db.expect(/UPDATE `rs_legacy_oo_owners`/).returnsRows({
      id: OWNER,
      profileId: newId,
      flag: false,
    });
    LegacyOneToOneOwner.setExecutor(db.executor);
    LegacyOneToOneTarget.setExecutor(db.executor);

    const owner = Object.assign(new LegacyOneToOneOwner(), {
      id: OWNER,
      profileId: oldId,
      flag: false,
    });
    await owner.loadRelations(['profile']);
    expect(owner.profile?.id).toBe(oldId);

    owner.profileId = newId;
    await LegacyOneToOneOwner.save(owner);

    const update = db.calls[1];
    expect(update.sql).toContain('`profileId` = $profileId');
    const bound = update.params.profileId as any;
    const expected = mapToYdb('Uuid', newId) as any;
    expect(bound.low128).toBe(expected.low128);
    expect(bound.high128).toBe(expected.high128);
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });

  it('keeps an implicit stored tuple when a load target is missing (R7-B1/B3)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'new',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Recovered',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);
    expect(order.organization).toBeUndefined();
    expect('organization' in order).toBe(false);
    expect(Object.keys(order)).not.toContain('organization');
    expect(JSON.parse(JSON.stringify(order))).not.toHaveProperty(
      'organization',
    );

    order.title = 'new';
    await Order.save(order);

    const update = db.calls[2];
    expect(update.sql).toContain('`title` = $title');
    expect(update.sql).not.toContain('organizationId =');
    expect(update.sql).not.toContain('organizationRegionId =');

    await order.loadRelations(['organization']);
    expect(order.organization?.name).toBe('Recovered');
    db.assertComplete();
  });

  it('clears an implicit relation when the app assigns null after a load miss (R7-B2)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: null,
      organizationRegionId: null,
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);
    expect(order.organization).toBeUndefined();

    order.organization = null as any;
    await Order.save(order);

    const update = db.calls[2];
    expect(update.sql).toContain('`organizationId` = $organizationId');
    expect(update.sql).toContain(
      '`organizationRegionId` = $organizationRegionId',
    );
    db.assertComplete();
  });

  it('treats app assignments after a successful implicit load as authoritative', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Acme',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: null,
      organizationRegionId: null,
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: ORG_B,
      organizationRegionId: 'us',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);
    expect(order.organization?.name).toBe('Acme');

    order.organization = null as any;
    await Order.save(order);
    expect(db.calls[2].sql).toContain('`organizationId` = $organizationId');

    order.organization = {
      id: ORG_B,
      region_id: 'us',
    } as Organization;
    await Order.save(order);
    const update = db.calls[3];
    expect(update.sql).toContain(
      '`organizationRegionId` = $organizationRegionId',
    );
    const uuid = update.params.organizationId as any;
    const expected = mapToYdb('Uuid', ORG_B) as any;
    expect(uuid.low128).toBe(expected.low128);
    db.assertComplete();
  });

  it('binds the stored primary tuple on insertMany after a load miss (R7-B3)', async () => {
    const lineId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_order_lines`/).returnsRows({
      line_id: lineId,
      quantity: 1,
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/UPSERT INTO `shadow_order_lines`/).returns([[]]);
    OrderLine.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const line = (await OrderLine.findAll({}))[0];
    await line.loadRelations(['organization']);
    expect(line.organization).toBeUndefined();

    await OrderLine.insertMany([line]);

    const insert = db.calls[2];
    expect(insert.sql).toContain('`organizationId`');
    expect(insert.sql).toContain('`organizationRegionId`');
    const uuid = insert.params.organizationId_0 as any;
    const expected = mapToYdb('Uuid', STATE) as any;
    expect(uuid.low128).toBe(expected.low128);
    expect((insert.params.organizationRegionId_0 as any).value).toBe('eu');
    db.assertComplete();
  });

  it('does not synthesize a null adopted FK on a projected eager read (R8-B1)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_projected_adopted_orders`/).returnsRows({
      id: orderId,
      note: 'old',
    });
    db.expect(/UPDATE `rs_projected_adopted_orders`/).returnsRows({
      id: orderId,
      note: 'new',
    });
    ProjectedAdoptedOrder.setExecutor(db.executor);
    ScopeShadowOrg.setExecutor(db.executor);

    const entity = (
      await ProjectedAdoptedOrder.findAll({}, { select: ['id', 'note'] })
    )[0];
    expect(entity.target).toBeUndefined();

    entity.note = 'new';
    await ProjectedAdoptedOrder.save(entity);

    const update = db.calls[1];
    expect(update.sql).toContain('`note` = $note');
    expect(update.sql).not.toContain('targetId');
    expect(update.params.targetId).toBeUndefined();
    db.assertComplete();
  });

  it('omits non-primary FK columns on insertMany from a hydrated row (R8-B3)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/UPSERT INTO `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);
    expect(order.organization).toBeUndefined();

    await Order.insertMany([order]);

    const insert = db.calls[2];
    expect(insert.sql).not.toContain('organizationId');
    expect(insert.sql).not.toContain('organizationRegionId');
    db.assertComplete();
  });

  it('keeps an untouched implicit adopted relation while the scalar changes (R9)', async () => {
    const accountId = '22222222-2222-4222-8222-222222222222';
    const nextAccountId = '33333333-3333-4333-8333-333333333333';
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      accountId,
    });
    db.expect(/SELECT .* FROM `shadow_accounts`/).returnsRows({
      id: accountId,
      label: 'main',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'new',
      accountId,
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'new',
      accountId: nextAccountId,
    });
    Order.setExecutor(db.executor);
    Account.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['account']);
    expect(order.account?.label).toBe('main');

    order.title = 'new';
    await Order.save(order);
    expect(db.calls[2].sql).not.toContain('accountId = NULL');

    order.accountId = nextAccountId;
    await Order.save(order);
    const update = db.calls[3];
    const bound = update.params.accountId as any;
    const expected = mapToYdb('Uuid', nextAccountId) as any;
    expect(bound.low128).toBe(expected.low128);
    expect(bound.high128).toBe(expected.high128);

    db.expect(/SELECT .* FROM `shadow_accounts`/).returnsRows({
      id: nextAccountId,
      label: 'next',
    });
    await order.loadRelations(['account']);
    expect(order.account?.id).toBe(nextAccountId);
    const reloadParam = Object.values(db.calls[4].params)[0] as any;
    expect(reloadParam.low128).toBe(expected.low128);
    db.assertComplete();
  });

  it('writes a changed adopted scalar under a canonical-equal navigation (R9)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'old',
      accountId: STATE,
    });
    db.expect(/SELECT .* FROM `shadow_accounts`/).returnsRows({
      id: STATE,
      label: 'main',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'old',
      accountId: ORG_B,
    });
    Order.setExecutor(db.executor);
    Account.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['account']);
    order.accountId = ORG_B;
    await Order.save(order);

    expect(db.calls).toHaveLength(3);
    const update = db.calls[2];
    expect(update.sql).toContain('`accountId` = $accountId');
    const expected = mapToYdb('Uuid', ORG_B) as any;
    expect((update.params.accountId as any).low128).toBe(expected.low128);
    expect((update.params.accountId as any).high128).toBe(expected.high128);
    db.assertComplete();
  });

  it('writes the navigation tuple when the navigation is the only supplied identity (R9)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'old',
      accountId: STATE,
    });
    db.expect(/SELECT .* FROM `shadow_accounts`/).returnsRows({
      id: STATE,
      label: 'main',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'old',
      accountId: ORG_B,
    });
    Order.setExecutor(db.executor);
    Account.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['account']);
    delete (order as any).accountId;
    order.account = { id: ORG_B } as Account;
    await Order.save(order);

    expect(db.calls).toHaveLength(3);
    const update = db.calls[2];
    expect(update.sql).toContain('`accountId` = $accountId');
    const expected = mapToYdb('Uuid', ORG_B) as any;
    expect((update.params.accountId as any).low128).toBe(expected.low128);
    expect((update.params.accountId as any).high128).toBe(expected.high128);
    db.assertComplete();
  });

  it('rejects an application object conflicting with an adopted scalar (R9)', async () => {
    const accountId = '22222222-2222-4222-8222-222222222222';
    const otherId = '33333333-3333-4333-8333-333333333333';
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      accountId,
    });
    db.expect(/SELECT .* FROM `shadow_accounts`/).returnsRows({
      id: accountId,
      label: 'main',
    });
    Order.setExecutor(db.executor);
    Account.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['account']);
    order.account = { id: otherId } as Account;

    await expect(Order.save(order)).rejects.toThrow(/RELATION_VALUE_CONFLICT/);
    expect(db.calls).toHaveLength(2);
    db.assertComplete();
  });

  it('keeps a pending app assignment across loadRelations (R9)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_B,
      region_id: 'us',
      name: 'New',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: ORG_B,
      organizationRegionId: 'us',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);
    expect(order.organization).toBeUndefined();

    order.organization = { id: ORG_B, region_id: 'us' } as Organization;
    await order.loadRelations(['organization']);
    expect(order.organization?.name).toBe('New');

    await Order.save(order);
    const update = db.calls[3];
    const bound = update.params.organizationId as any;
    const expected = mapToYdb('Uuid', ORG_B) as any;
    expect(bound.low128).toBe(expected.low128);
    expect((update.params.organizationRegionId as any).value).toBe('us');
    db.assertComplete();
  });

  it('accepts a complete loader nav with a partial adopted declared tuple (R9)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_mixed_adopted_owners`/).returnsRows({
      id: orderId,
      organizationId: STATE,
      organizationRegionId: 'eu',
      note: 'old',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Acme',
    });
    db.expect(/UPDATE `rs_mixed_adopted_owners`/).returnsRows({
      id: orderId,
      organizationId: STATE,
      organizationRegionId: 'eu',
      note: 'old',
    });
    MixedAdoptedOwner.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const owner = (await MixedAdoptedOwner.findAll({}))[0];
    await owner.loadRelations(['organization']);
    expect(owner.organization?.name).toBe('Acme');

    await MixedAdoptedOwner.save(owner);

    const update = db.calls[2];
    expect(update.sql).toContain('`organizationId` = $organizationId');
    // The untouched loader nav is canonically equal to the stored tuple, so the
    // relation is a no-op and the shadow component is not rewritten.
    expect(update.sql).not.toContain('organizationRegionId');
    db.assertComplete();
  });

  it('survives freeze, Reflect.set, Object.assign and descriptor replacement (R9)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Acme',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: ORG_B,
      organizationRegionId: 'us',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: ORG_B,
      organizationRegionId: 'us',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const order = (await Order.findAll({}))[0];
    await order.loadRelations(['organization']);
    expect(
      Reflect.set(order, 'organization', {
        id: ORG_B,
        region_id: 'us',
      }),
    ).toBe(true);
    await Order.save(order);
    expect(db.calls[2].sql).toContain('`organizationId`');

    Object.assign(order, {
      organization: { id: ORG_B, region_id: 'us' } as Organization,
    });
    Object.defineProperty(order, 'organization', {
      value: { id: ORG_B, region_id: 'us' },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const clone = structuredClone(order);
    expect(clone.organization).toMatchObject({ id: ORG_B, region_id: 'us' });
    Object.freeze(order);
    expect(Object.isFrozen(order)).toBe(true);
    await Order.save(order);
    expect(db.calls[3].sql).toContain('`title` = $title');
    expect(db.calls[3].sql).not.toContain('organizationId =');
    db.assertComplete();
  });

  it('keeps an assigned object across load hits and misses (R10)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: ORG_B,
      region_id: 'us',
      name: 'Hit',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'a',
      organizationId: ORG_B,
      organizationRegionId: 'us',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returns([[]]);
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'b',
      organizationId: ORG_B,
      organizationRegionId: 'us',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const hit = new Order();
    hit.id = ORDER_ID;
    hit.title = 'a';
    hit.organization = { id: ORG_B, region_id: 'us' } as Organization;
    await hit.loadRelations(['organization']);
    expect(hit.organization?.name).toBe('Hit');
    await Order.save(hit);
    expect(db.calls[1].sql).toContain('`organizationId` = $organizationId');

    const miss = new Order();
    miss.id = ORDER_ID;
    miss.title = 'b';
    miss.organization = { id: ORG_B, region_id: 'us' } as Organization;
    await miss.loadRelations(['organization']);
    expect(miss.organization).toMatchObject({ id: ORG_B, region_id: 'us' });
    await Order.save(miss);
    expect(db.calls[3].sql).toContain('`organizationId` = $organizationId');
    db.assertComplete();
  });

  it('skips the query for a pending null and clears on save (R10)', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: orderId,
      title: 'old',
      organizationId: null,
      organizationRegionId: null,
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const [order] = await Order.findAll({});
    order.organization = null as any;
    await order.loadRelations(['organization']);

    expect(db.calls).toHaveLength(1);
    await Order.save(order);
    expect(db.calls[1].sql).toContain('`organizationId` = $organizationId');
    expect(db.calls[1].sql).toContain(
      '`organizationRegionId` = $organizationRegionId',
    );
    db.assertComplete();
  });

  it('rejects a primary rekey and deletes by the stored tuple (R10)', async () => {
    const lineId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_order_lines`/).returnsRows({
      line_id: lineId,
      quantity: 1,
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Acme',
    });
    db.expect(/DELETE FROM `shadow_order_lines`/).returnsRows({
      line_id: lineId,
      quantity: 1,
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    OrderLine.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const [line] = await OrderLine.findAll({});
    await line.loadRelations(['organization']);
    line.organization!.id = ORG_B;

    await expect(OrderLine.save(line)).rejects.toThrow(
      /primary key columns cannot be changed/,
    );
    expect(db.calls.some((call) => call.sql.startsWith('UPDATE'))).toBe(false);

    await OrderLine.delete(line);
    const del = db.calls[2];
    expect(del.sql).toContain('`organizationId` = $pk_organizationId');
    const bound = del.params.pk_organizationId as any;
    const expected = mapToYdb('Uuid', STATE) as any;
    expect(bound.low128).toBe(expected.low128);
    expect((del.params.pk_organizationRegionId as any).value).toBe('eu');
    db.assertComplete();
  });

  it('saves each owner with its own stored tuple for a shared target (R10)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows(
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'a',
        organizationId: STATE,
        organizationRegionId: 'eu',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'b',
        organizationId: STATE,
        organizationRegionId: 'eu',
      },
    );
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Shared',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: '11111111-1111-4111-8111-111111111111',
      title: 'a2',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: '22222222-2222-4222-8222-222222222222',
      title: 'b2',
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    Order.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const orders = await Order.findAll({});
    await getOrCreateRepository(Order).relations.loadRelations(orders, [
      'organization',
    ]);
    expect(orders[0].organization).toBe(orders[1].organization);

    orders[0].title = 'a2';
    orders[1].title = 'b2';
    await Order.save(orders[0]);
    await Order.save(orders[1]);

    expect(db.calls[2].sql).not.toContain('organizationId =');
    expect(db.calls[3].sql).not.toContain('organizationId =');
    db.assertComplete();
  });

  it('derives the insert PK and shadow tuple from one prepared tuple (R11-B1)', async () => {
    const lineId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_order_lines`/).returnsRows({
      line_id: lineId,
      quantity: 2,
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Acme',
    });
    db.expect(/UPSERT INTO `shadow_order_lines`/).returns([[]]);
    OrderLine.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const [line] = await OrderLine.findAll({});
    await line.loadRelations(['organization']);
    line.organization!.id = ORG_B;
    line.organization!.region_id = 'us';
    await OrderLine.insertMany([line]);

    const insert = db.calls[2];
    const uuid = mapToYdb('Uuid', ORG_B) as any;
    expect((insert.params.organizationId_0 as any).low128).toBe(uuid.low128);
    expect((insert.params.organizationId_0 as any).high128).toBe(uuid.high128);
    expect((insert.params.organizationRegionId_0 as any).value).toBe('us');
    db.assertComplete();
  });

  it('binds an unchanged populated primary relation on insertMany (R11-B1)', async () => {
    const lineId = '11111111-1111-4111-8111-111111111111';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_order_lines`/).returnsRows({
      line_id: lineId,
      quantity: 1,
      organizationId: STATE,
      organizationRegionId: 'eu',
    });
    db.expect(/SELECT .* FROM `shadow_organizations`/).returnsRows({
      id: STATE,
      region_id: 'eu',
      name: 'Acme',
    });
    db.expect(/UPSERT INTO `shadow_order_lines`/).returns([[]]);
    OrderLine.setExecutor(db.executor);
    Organization.setExecutor(db.executor);

    const [line] = await OrderLine.findAll({});
    await line.loadRelations(['organization']);
    await OrderLine.insertMany([line]);

    const insert = db.calls[2];
    expect(insert.sql).toBe(
      'UPSERT INTO `shadow_order_lines` ' +
        '(`line_id`, `quantity`, `organizationId`, `organizationRegionId`) ' +
        'VALUES ($line_id_0, $quantity_0, $organizationId_0, ' +
        '$organizationRegionId_0)',
    );
    const uuid = mapToYdb('Uuid', STATE) as any;
    expect((insert.params.organizationId_0 as any).low128).toBe(uuid.low128);
    expect((insert.params.organizationId_0 as any).high128).toBe(uuid.high128);
    expect((insert.params.organizationRegionId_0 as any).value).toBe('eu');
    expect((insert.params.quantity_0 as any).value).toBe(1);
    db.assertComplete();
  });

  it('compiles a stateless updateBy clear to typed NULL (R11-B2)', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPDATE `shadow_orders`/).returns([[]]);
    Order.setExecutor(db.executor);

    await Order.updateBy({ id: ORDER_ID }, { organization: null } as any);

    const sql = db.calls[0].sql;
    expect(sql).toContain('`organizationId` = $s0');
    expect(sql).toContain('`organizationRegionId` = $s1');
    expect(sql).toContain(
      'SET `organizationId` = $s0, `organizationRegionId` = $s1',
    );
    const s0 = db.calls[0].params.s0 as any;
    const s1 = db.calls[0].params.s1 as any;
    expect(s0.item).toBeNull();
    expect(s1.item).toBeNull();
    expect(s0.type).toEqual({ itemType: {} });
    db.assertComplete();

    const primary = createScriptedExecutor();
    OrderLine.setExecutor(primary.executor);
    await expect(
      OrderLine.updateBy({ line_id: ORDER_ID }, { organization: null } as any),
    ).rejects.toThrow(/RELATION_VALUE_REQUIRED/);
    expect(primary.calls).toHaveLength(0);
  });

  it('refreshes the input stored tuple and catches a stale navigation (R11-B3)', async () => {
    const oldId = '22222222-2222-4222-8222-222222222222';
    const newId = '33333333-3333-4333-8333-333333333333';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'old',
      accountId: oldId,
    });
    db.expect(/SELECT .* FROM `shadow_accounts`/).returnsRows({
      id: oldId,
      label: 'old',
    });
    db.expect(/UPDATE `shadow_orders`/).returnsRows({
      id: ORDER_ID,
      title: 'old',
      accountId: newId,
    });
    Order.setExecutor(db.executor);
    Account.setExecutor(db.executor);

    const [order] = await Order.findAll({});
    await order.loadRelations(['account']);
    order.accountId = newId;
    await Order.save(order);

    order.account = { id: oldId } as Account;
    await expect(Order.save(order)).rejects.toThrow(/RELATION_VALUE_CONFLICT/);
    expect(db.calls).toHaveLength(3);
    db.assertComplete();
  });

  it('binds the captured Bytes PK and the same encryption tuple (R11-B4/B5)', async () => {
    const key = new Uint8Array([1]);
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_bytes_keys`/).returnsRows({
      id: key,
      label: 'row',
    });
    db.expect(/DELETE FROM `rs_bytes_keys`/).returnsRows({
      id: new Uint8Array([1]),
      label: 'row',
    });
    BytesKey.setExecutor(db.executor);

    const [entity] = await BytesKey.findAll({});
    entity.id[0] = 2;
    await BytesKey.delete(entity);

    const bound = (db.calls[1].params.pk as any).value as Uint8Array;
    expect(Array.from(bound)).toEqual([1]);
    db.assertComplete();

    const contexts: any[] = [];
    const provider = {
      encrypt: (_plain: string, _aad: string, ctx: any) => {
        contexts.push(ctx);
        return Promise.resolve(new Uint8Array([9]));
      },
      decrypt: () => Promise.resolve('secret'),
    };
    const encDb = createScriptedExecutor();
    encDb.expect(/SELECT .* FROM `rs_enc_shadow_owners`/).returnsRows({
      keyId: STATE,
      name: 'enc',
      secret: new Uint8Array([1]),
    });
    encDb.expect(/UPDATE `rs_enc_shadow_owners`/).returnsRows({
      keyId: STATE,
      name: 'enc',
      secret: new Uint8Array([9]),
    });
    EncShadowOwner.setExecutor(encDb.executor);
    EncShadowOwner.setEncryptionProvider(provider);

    const [enc] = await EncShadowOwner.findAll({});
    enc.secret = 'changed';
    await EncShadowOwner.save(enc);

    const expectedPk = JSON.stringify([
      'pk:v1',
      [['keyId', 'Uuid', canonicalStoredValue('Uuid', STATE)]],
    ]);
    expect(contexts[0].primaryKeyValue).toBe(expectedPk);
    const whereSql = encDb.calls[1].sql;
    expect(whereSql).toContain('WHERE `keyId` = $keyId');
    const whereKey = encDb.calls[1].params.keyId as any;
    const uuid = mapToYdb('Uuid', STATE) as any;
    expect(whereKey.low128).toBe(uuid.low128);
    expect(whereKey.high128).toBe(uuid.high128);

    const copy = { ...enc };
    await expect(EncShadowOwner.save(copy as any)).rejects.toThrow(
      /RELATION_VALUE_REQUIRED/,
    );
    db.assertComplete();
    encDb.assertComplete();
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
    Order.setExecutor(
      withRetryPolicy(db.executor, {
        maxAttempts: 2,
        sleep: () => Promise.resolve(),
      }),
    );

    await Order.insertMany([order], { idempotent: true });

    expect(db.calls).toHaveLength(2);
    expect(db.calls[0].sql).toBe(db.calls[1].sql);
    expect(Object.keys(db.calls[0].params).sort()).toEqual(
      Object.keys(db.calls[1].params).sort(),
    );
    for (const key of ['organizationId_0', 'organizationRegionId_0']) {
      expect(String((db.calls[0].params[key] as any).value)).toBe(
        String((db.calls[1].params[key] as any).value),
      );
    }
    const expectedUuid = mapToYdb('Uuid', STATE) as any;
    for (const call of db.calls) {
      expect((call.params.organizationId_0 as any).low128).toBe(
        expectedUuid.low128,
      );
      expect((call.params.organizationId_0 as any).high128).toBe(
        expectedUuid.high128,
      );
      expect((call.params.organizationRegionId_0 as any).value).toBe('eu');
    }
    expect(db.calls[1].idempotent).toBe(true);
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

  it('supports an entity whose entire PK is a primary shadow relation (S-B7)', async () => {
    const meta = getYdbEntityMetadata(ShadowOnlyOwner)!;
    const expected = buildExpectedTableSchema(meta);
    expect(expected.primaryKey).toEqual(['organizationId']);
    expect(
      validateEntityMetadataIssues(ShadowOnlyOwner, {
        encryptionProviderConfigured: true,
        blindIndexProviderConfigured: true,
      }).some((issue) => issue.code === 'MISSING_PRIMARY_KEY'),
    ).toBe(false);

    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_shadow_only_owners`/).returns([[]]);
    db.expect(/DELETE FROM `rs_shadow_only_owners`/).returns([[]]);
    ShadowOnlyTarget.setExecutor(db.executor);
    ShadowOnlyOwner.setExecutor(db.executor);

    const owner = new ShadowOnlyOwner();
    owner.organization = { id: STATE } as ShadowOnlyTarget;
    await ShadowOnlyOwner.insertMany([owner]);

    expect(db.calls[0].sql).toContain('`organizationId`');
    await ShadowOnlyOwner.delete({
      organization: { id: STATE } as ShadowOnlyTarget,
    });

    expect(db.calls[1].sql).toContain('WHERE `organizationId` = $pk');
    db.assertComplete();
  });

  it('distinguishes numeric entity enum values from stored ordinals (S-B4)', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_numeric_enum_owners`/).returns([[]]);
    NumericEnumOwner.setExecutor(db.executor);

    const owner = new NumericEnumOwner();
    owner.uuid = OWNER;
    owner.target = { id: 1 } as NumericEnumTarget;
    await NumericEnumOwner.insertMany([owner]);

    // Entity value 1 maps to label "1" → ordinal 0, not to the ordinal 1.
    expect((db.calls[0].params.targetId_0 as any).value).toBe(0);
    db.assertComplete();
  });

  it('explicit enum loads canonicalize hydrated labels on both sides (S-B4)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_numeric_enum_targets`/).returnsRows({
      id: 0,
    });
    NumericEnumExplicitOwner.setExecutor(db.executor);
    NumericEnumTarget.setExecutor(db.executor);

    const owner = Object.assign(new NumericEnumExplicitOwner(), {
      uuid: OWNER,
      targetId: 0,
    });
    await owner.loadRelations(['target']);

    expect(owner.target).toBeInstanceOf(NumericEnumTarget);
    expect(owner.target?.id).toBe('1');
    db.assertComplete();
  });

  it('binds evaluated probe tuples as stored enum values (R3-B1)', async () => {
    const db = createScriptedExecutor();
    db.expect(
      /SELECT DISTINCT .* FROM `rs_numeric_composite_targets`/,
    ).returnsRows({ id: 0, region: 'eu' });
    db.expect(/SELECT .* FROM `rs_numeric_composite_owners`/).returns([[]]);
    NumericCompositeOwner.setExecutor(db.executor);
    NumericCompositeTarget.setExecutor(db.executor);

    await NumericCompositeOwner.findAll({
      target: { name: 'Acme' },
    });

    const sourceCall = db.calls[1];
    const intParams = Object.values(sourceCall.params).filter(
      (value) => (value as any)?.type?.constructor?.name === 'Int32Type',
    );
    expect(intParams).toHaveLength(1);
    expect((intParams[0] as any).value).toBe(0);
    const utf8Params = Object.values(sourceCall.params).filter(
      (value) => (value as any)?.type?.constructor?.name === 'Utf8Type',
    );
    expect(utf8Params.map((value) => (value as any).value)).toContain('eu');
    db.assertComplete();
  });

  it('accepts an adopted PK supplied through the navigation object (R3-B3)', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_adopted_pk_owners`/).returns([[]]);
    db.expect(/UPDATE `rs_adopted_pk_owners`/).returnsRows({
      accountId: STATE,
      name: 'updated',
    });
    AdoptedPkNavOwner.setExecutor(db.executor);

    const inserted = new AdoptedPkNavOwner();
    inserted.name = 'created';
    inserted.account = { id: STATE } as ScopeShadowOrg;
    await AdoptedPkNavOwner.insertMany([inserted]);

    expect(db.calls[0].sql).toContain('`accountId`');
    const insertedAccount = Object.values(db.calls[0].params).find(
      (value) => (value as any)?.type?.constructor?.name === 'UuidType',
    );
    expect(insertedAccount).toBeDefined();

    const updated = new AdoptedPkNavOwner();
    updated.name = 'updated';
    updated.account = { id: STATE } as ScopeShadowOrg;
    await AdoptedPkNavOwner.save(updated);

    expect(db.calls[1].sql).toContain('WHERE `accountId` = $accountId');
    db.assertComplete();
  });

  it('uses the physical shadow key for many-to-many filters and loading (R3-B4)', async () => {
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const targetId = '22222222-2222-4222-8222-222222222222';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_m2m_shadow_owners`/).returns([[]]);
    db.expect(/SELECT .* FROM `rs_m2m_links`/).returnsRows({
      rs_m2m_shadow_owners_keyId: ownerId,
      rs_m2m_targets_id: targetId,
    });
    db.expect(/SELECT .* FROM `rs_m2m_targets`/).returnsRows({
      id: targetId,
      name: 'target',
    });
    M2mShadowOwner.setExecutor(db.executor);
    M2mTarget.setExecutor(db.executor);

    await M2mShadowOwner.findAll({ targets: { id: targetId } });
    expect(db.calls[0].sql).toContain('`keyId` IN (SELECT');
    expect(db.calls[0].sql).not.toContain('undefined');

    const owner = new M2mShadowOwner();
    owner.key = { id: ownerId } as M2mKeySource;
    await owner.loadRelations(['targets']);
    expect(owner.targets?.map((target) => target.id)).toEqual([targetId]);
    expect(db.calls[1].sql).toContain('`rs_m2m_shadow_owners_keyId` IN ($p0)');
    db.assertComplete();
  });

  it('uses the stored physical key for beforeRemove lookups (R5-B1)', async () => {
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_adopted_enum_owners`/).returnsRows({
      accountId: 0,
      name: 'row',
    });
    db.expect(/DELETE FROM `rs_adopted_enum_owners`/).returnsRows({
      accountId: 0,
      name: 'row',
    });
    db.expect(/SELECT .* FROM `rs_adopted_enum_opposite_owners`/).returnsRows({
      accountId: 0,
      name: 'row',
    });
    db.expect(/DELETE FROM `rs_adopted_enum_opposite_owners`/).returnsRows({
      accountId: 0,
      name: 'row',
    });
    AdoptedEnumOwner.setExecutor(db.executor);
    AdoptedEnumOppositeOwner.setExecutor(db.executor);
    AdoptedEnumOwner.lastHookValue = undefined;
    AdoptedEnumOppositeOwner.lastHookValue = undefined;

    await AdoptedEnumOwner.delete({
      account: { id: 1 } as NumericEnumTarget,
    });
    expect((db.calls[0].params.pk0 as any).value).toBe(0);
    expect((db.calls[1].params.pk as any).value).toBe(0);
    expect(AdoptedEnumOwner.lastHookValue).toBe(0);

    await AdoptedEnumOppositeOwner.delete({
      account: { id: 1 } as NumericEnumTarget,
    });
    expect((db.calls[2].params.pk0 as any).value).toBe(0);
    expect((db.calls[3].params.pk as any).value).toBe(0);
    expect(AdoptedEnumOppositeOwner.lastHookValue).toBe('0');
    db.assertComplete();
  });

  it('binds a navigation-supplied adopted enum PK as the stored ordinal (R4-B2)', async () => {
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_adopted_enum_owners`/).returns([[]]);
    db.expect(/UPDATE `rs_adopted_enum_owners`/).returnsRows({
      accountId: 0,
      name: 'updated',
    });
    db.expect(/SELECT .* FROM `rs_adopted_enum_owners`/).returnsRows({
      accountId: 0,
      name: 'updated',
    });
    db.expect(/DELETE FROM `rs_adopted_enum_owners`/).returnsRows({
      accountId: 0,
      name: 'updated',
    });
    AdoptedEnumOwner.setExecutor(db.executor);

    const inserted = new AdoptedEnumOwner();
    inserted.name = 'created';
    inserted.account = { id: 1 } as NumericEnumTarget;
    await AdoptedEnumOwner.insertMany([inserted]);
    expect((db.calls[0].params.accountId_0 as any).value).toBe(0);

    const updated = new AdoptedEnumOwner();
    updated.name = 'updated';
    updated.account = { id: 1 } as NumericEnumTarget;
    await AdoptedEnumOwner.save(updated);
    expect((db.calls[1].params.accountId as any).value).toBe(0);

    await AdoptedEnumOwner.delete({
      account: { id: 1 } as NumericEnumTarget,
    });
    expect((db.calls[3].params.pk as any).value).toBe(0);
    db.assertComplete();
  });

  it('matches and writes targets whose PK is itself a shadow FK (R4-B3)', async () => {
    const keyId = '22222222-2222-4222-8222-222222222222';
    const db = createScriptedExecutor();
    db.expect(/SELECT .* FROM `rs_leaves`/).returnsRows({
      id: OWNER,
      midKeyId: keyId,
    });
    db.expect(/SELECT .* FROM `rs_leaf_mids`/).returnsRows({
      keyId,
      name: 'mid',
    });
    db.expect(/UPSERT INTO `rs_leaves`/).returns([[]]);
    LeafEntity.setExecutor(db.executor);
    LeafMid.setExecutor(db.executor);
    LeafKey.setExecutor(db.executor);

    const leaf = (await LeafEntity.find({ id: OWNER }))!;
    await leaf.loadRelations(['mid']);
    expect(leaf.mid?.name).toBe('mid');

    const next = new LeafEntity();
    next.id = '11111111-1111-4111-8111-111111111111';
    next.mid = leaf.mid;
    await LeafEntity.insertMany([next]);

    expect(db.calls[2].sql).toContain('`midKeyId`');
    const expectedKey = mapToYdb('Uuid', keyId) as any;
    expect((db.calls[2].params.midKeyId_0 as any).low128).toBe(
      expectedKey.low128,
    );
    expect((db.calls[2].params.midKeyId_0 as any).high128).toBe(
      expectedKey.high128,
    );
    db.assertComplete();
  });

  it('resolves fresh and hydrated multi-hop primary chains (R5-M1)', async () => {
    const keyId = '22222222-2222-4222-8222-222222222222';
    const db = createScriptedExecutor();
    db.expect(/UPSERT INTO `rs_nested_leaves`/).returns([[]]);
    db.expect(/SELECT .* FROM `rs_nested_mids`/).returnsRows({ keyId });
    db.expect(/UPSERT INTO `rs_nested_leaves`/).returns([[]]);
    NestedKey.setExecutor(db.executor);
    NestedMid.setExecutor(db.executor);
    NestedLeaf.setExecutor(db.executor);

    const fresh = new NestedLeaf();
    fresh.mid = { key: { id: keyId } } as NestedMid;
    await NestedLeaf.insertMany([fresh]);
    const expected = mapToYdb('Uuid', keyId) as any;
    expect((db.calls[0].params.midKeyId_0 as any).low128).toBe(expected.low128);
    expect((db.calls[0].params.midKeyId_0 as any).high128).toBe(
      expected.high128,
    );

    const [hydratedMid] = await NestedMid.findAll({});
    const hydrated = new NestedLeaf();
    hydrated.mid = hydratedMid;
    await NestedLeaf.insertMany([hydrated]);
    expect((db.calls[2].params.midKeyId_0 as any).low128).toBe(expected.low128);
    expect((db.calls[2].params.midKeyId_0 as any).high128).toBe(
      expected.high128,
    );
    db.assertComplete();
  });
});
