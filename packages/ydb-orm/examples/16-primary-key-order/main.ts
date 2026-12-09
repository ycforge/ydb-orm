/**
 * Пример 16: явный порядок primary key и интроспекция PK (#300).
 *
 * Показано:
 *  - `@YdbEntity('table', { primaryKeyOrder })`: ведущая колонка PK определяет
 *    локальность и шардирование в YDB;
 *  - all-or-nothing: порядок обязан перечислить все физические PK-колонки,
 *    включая relation-owned shadow-компоненты;
 *  - программная интроспекция эффективного порядка без обращения к БД.
 *
 * Пример не подключается к БД и не создаёт таблиц: только метаданные.
 */
import {
  YdbEntity,
  YdbColumn,
  YdbPrimaryColumn,
  YdbBaseEntity,
  ManyToOne,
  describeEntityPrimaryKey,
  getEntityPrimaryKeyColumns,
} from '../../src/index.js';

@YdbEntity('example_pk_owners')
class ExamplePkOwner extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}

/**
 * Без `primaryKeyOrder` порядок был бы ['id', 'ownerId'] (сначала объявленные
 * PK, затем shadow-компоненты связи). Явно ставим владельца первым.
 */
@YdbEntity('example_pk_attachments', {
  primaryKeyOrder: ['ownerId', 'id'],
})
class ExamplePkAttachment extends YdbBaseEntity {
  @YdbPrimaryColumn('Uuid')
  id!: string;

  @YdbColumn('Utf8')
  name!: string;

  @ManyToOne(() => ExamplePkOwner, { primary: true })
  owner?: ExamplePkOwner;
}

console.log('Эффективный PK:', getEntityPrimaryKeyColumns(ExamplePkAttachment));
console.dir(describeEntityPrimaryKey(ExamplePkAttachment), { depth: null });
