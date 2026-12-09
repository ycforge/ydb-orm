import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  YdbTenant,
  YdbTenantEntity,
} from '../../src/index.js';

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures for the explicit primary-key order and PK introspection (#300).
// Automatic order everywhere is: declared @YdbPrimaryColumn properties in
// declaration order, then relation-owned shadow PK components.
// ─────────────────────────────────────────────────────────────────────────────

/** Single declared PK; automatic order == effective order. */
@YdbEntity('pko_plain')
export class PlainPkEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  name!: string;
}

/** Composite declared PK, no explicit order: [order_id, tenant_id]. */
@YdbEntity('pko_composite')
export class CompositePkEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  order_id!: string;

  @YdbPrimaryColumn('Utf8')
  tenant_id!: string;

  @YdbColumn('Utf8')
  status!: string;
}

/** Same declaration, explicit tenant-first order. */
@YdbEntity('pko_composite_explicit', {
  primaryKeyOrder: ['tenant_id', 'order_id'],
})
export class ExplicitCompositePkEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  order_id!: string;

  @YdbPrimaryColumn('Utf8')
  tenant_id!: string;
}

/** Target of the relation-owned shadow PK. */
@YdbEntity('pko_owners')
export class PkoOwnerEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

/** Declared PK first, then the primary-relation shadow: [id, ownerId]. */
@YdbEntity('pko_attachments')
export class PkoAttachmentEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  name!: string;

  @ManyToOne(() => PkoOwnerEntity, { primary: true })
  owner?: PkoOwnerEntity;
}

/** Same shape, explicit shadow-first order. */
@YdbEntity('pko_attachments_explicit', {
  primaryKeyOrder: ['ownerId', 'id'],
})
export class ExplicitPkoAttachmentEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @ManyToOne(() => PkoOwnerEntity, { primary: true })
  owner?: PkoOwnerEntity;
}

/** Local tenant keyspace (descriptor) for the tenant binding. */
@YdbTenantEntity()
@YdbEntity('pko_tenants')
export class PkoTenantEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

/** Composite local tenant keyspace with an explicit tenant-first order. */
@YdbTenantEntity()
@YdbEntity('pko_tenant_keys', { primaryKeyOrder: ['region', 'tenant_id'] })
export class PkoCompositeTenantEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  tenant_id!: string;

  @YdbPrimaryColumn('Utf8')
  region!: string;
}

/** Tenant shadow PK component made primary and placed first explicitly. */
@YdbEntity('pko_tenant_records', {
  primaryKeyOrder: ['tenantId', 'id'],
})
export class ExplicitPkoTenantRecordEntity extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbTenant(() => PkoTenantEntity, { primary: true })
  tenant?: PkoTenantEntity;
}
