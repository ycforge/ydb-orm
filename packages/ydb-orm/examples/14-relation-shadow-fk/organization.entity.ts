import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  OneToMany,
} from '../../src/index.js';
import { ExampleShadowOrder } from './order.entity.js';

/**
 * Целевая сущность с составным первичным ключом: `(id, region_id)`.
 * Обратная связь объявлена через новый селектор `{ inverse }` — отдельного
 * списка FK-колонок у one-to-many нет, он берётся из дочернего many-to-one.
 */
@YdbEntity('example_shadow_organizations')
export class ExampleShadowOrganization extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbPrimaryColumn('Utf8')
  region_id!: string;

  @YdbColumn('Utf8')
  name!: string;

  @OneToMany(() => ExampleShadowOrder, {
    inverse: (order) => order.organization,
  })
  orders?: ExampleShadowOrder[];
}
