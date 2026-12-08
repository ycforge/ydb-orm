import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
} from '../../../src/index.js';

@YdbEntity('compat_orgs')
export class CompatOrg extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  name!: string;
}
