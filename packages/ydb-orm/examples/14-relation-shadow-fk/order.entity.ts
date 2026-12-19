import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  EagerLoad,
  ManyToOne,
} from '../../src/index.js';
import { ExampleShadowOrganization } from './organization.entity.js';

/**
 * Связь без объявленной скалярной FK-колонки: ORM сама создаёт физические
 * колонки `organizationId` и `organizationRegionId` по PK целевой сущности.
 *
 * `@EagerLoad` показывает, что новые колонки автоматически попадают в
 * проекцию SELECT и не требуют отдельного запроса на каждую строку.
 */
@YdbEntity('example_shadow_orders')
@EagerLoad(['organization'])
export class ExampleShadowOrder extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  title!: string;

  @ManyToOne(() => ExampleShadowOrganization)
  organization?: ExampleShadowOrganization;
}
