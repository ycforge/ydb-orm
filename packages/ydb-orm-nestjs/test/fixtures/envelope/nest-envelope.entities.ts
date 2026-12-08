import {
  YdbBaseEntity,
  YdbColumn,
  YdbEncrypted,
  YdbEntity,
  YdbPrimaryColumn,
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
export class NestEnvelopeInvalidEntity extends YdbBaseEntity {
  @YdbColumn('Utf8')
  declare name: string;
}
