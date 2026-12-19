import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
  YdbTenant,
  YdbTenantEntity,
} from '@ycforge/ydb-orm';

/**
 * Envelope-encryption fixtures of the NestJS suites. Plain entities (no
 * `@YdbEncryption` decorator): the enrollment mode of the fixture follows the
 * connection configuration, so the same shape is reused by the named
 * configurations without pinning a mode.
 */

@YdbEntity('nest_env_documents')
export class NestEnvelopeDocument extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbColumn('Utf8')
  declare title: string;

  @YdbEncrypted()
  declare secret: string;
}

@YdbEntity('nest_env_reports')
export class NestEnvelopeReport extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbEncrypted()
  declare body: string;
}

@YdbEntity('nest_env_beta_notes')
export class NestEnvelopeBetaNote extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbColumn('Utf8')
  declare label: string;

  @YdbEncrypted()
  declare secret: string;
}

/** Metadata-invalid entity (no primary key) for failed-bootstrap coverage. */
@YdbEntity('nest_env_invalid')
// eslint-disable-next-line @ycforge/ydb-orm/require-entity-primary-key -- intentional invalid fixture
export class NestEnvelopeInvalidEntity extends YdbBaseEntity {
  @YdbColumn('Utf8')
  declare name: string;
}

/**
 * Tenant-backed pair (`per-tenant` mode) of the two named configurations in
 * the isolation suite: each keyspace has its own TEK table and audit/job
 * tables.
 */
@YdbTenantEntity({
  name: 'nest-alpha-tenant',
  keysTable: 'nest_alpha_tenant_keys',
})
@YdbEntity('nest_alpha_tenants')
export class NestAlphaTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;
}

@YdbEntity('nest_alpha_secrets')
export class NestAlphaSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbTenant(() => NestAlphaTenant)
  declare tenant: NestAlphaTenant;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}

@YdbTenantEntity({
  name: 'nest-beta-tenant',
  keysTable: 'nest_beta_tenant_keys',
})
@YdbEntity('nest_beta_tenants')
export class NestBetaTenant extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;
}

@YdbEntity('nest_beta_secrets')
export class NestBetaSecret extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  declare id: string;

  @YdbTenant(() => NestBetaTenant)
  declare tenant: NestBetaTenant;

  @YdbEncrypted({ blindIndex: false })
  declare secret: string;
}
