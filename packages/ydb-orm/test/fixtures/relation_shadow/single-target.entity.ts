import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
} from '../../../src/index.js';

/** Single-PK target. */
@YdbEntity('shadow_accounts')
export class Account extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  label!: string;
}
