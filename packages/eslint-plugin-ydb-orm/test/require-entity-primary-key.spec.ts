import { rule } from '../src/rules/require-entity-primary-key.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('require-entity-primary-key', rule, {
  valid: [
    {
      code: `import { YdbEntity, YdbPrimaryColumn, YdbColumn } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {
  @YdbPrimaryColumn('Uuid')
  id!: string;
  @YdbColumn('Utf8')
  name!: string;
}`,
    },
    {
      code: `import { YdbEntity, ManyToOne } from '@ycforge/ydb-orm';
declare class Parent {}
@YdbEntity('children')
class Child {
  @ManyToOne(() => Parent, { primary: true })
  parent!: Parent;
}`,
    },
    {
      code: `import { YdbEntity, YdbTenant } from '@ycforge/ydb-orm';
declare class Tenant {}
@YdbEntity('items')
class Item {
  @YdbTenant(() => Tenant, { primary: true })
  tenant!: Tenant;
}`,
    },
    {
      code: `import { YdbEntity, YdbPrimaryColumn } from '@ycforge/ydb-orm';
class Base {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}
@YdbEntity('child')
class Child extends Base {}`,
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
import { ExternalBase } from './external-base.js';
@YdbEntity('external')
class External extends ExternalBase {}`,
    },
    {
      code: `import { YdbEntity as Entity } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
@Entity('users')
class User {
  @orm.YdbPrimaryColumn('Uuid')
  id!: string;
}`,
    },
    {
      code: `import { YdbEntity } from './local.js';
@YdbEntity('users')
class User {}`,
    },
    {
      code: `class Plain {
  id!: string;
}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {}`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'User' },
        },
      ],
    },
    {
      code: `import { YdbBaseEntity, YdbEntity, YdbColumn } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User extends YdbBaseEntity {
  @YdbColumn('Utf8')
  name!: string;
}`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'User' },
        },
      ],
    },
    {
      code: `import { YdbEntity, YdbColumn } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'User' },
        },
      ],
    },
    {
      code: `import { YdbEntity, ManyToOne } from '@ycforge/ydb-orm';
declare const someFlag: boolean;
declare class Parent {}
@YdbEntity('children')
class Child {
  @ManyToOne(() => Parent, { primary: someFlag })
  parent!: Parent;
}`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'Child' },
        },
      ],
    },
    {
      code: `import { YdbEntity, YdbPrimaryColumn } from '@ycforge/ydb-orm';
@YdbEntity('weird')
class Weird {
  @YdbPrimaryColumn('Uuid')
  get id() {
    return 'x';
  }
}`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'Weird' },
        },
      ],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
@orm.YdbEntity('empty')
class Empty {}`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'Empty' },
        },
      ],
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
const Missing = @YdbEntity('expr') class {
  name!: string;
};`,
      errors: [
        {
          messageId: 'missingPrimaryKey',
          data: { className: 'Missing' },
        },
      ],
    },
  ],
});
