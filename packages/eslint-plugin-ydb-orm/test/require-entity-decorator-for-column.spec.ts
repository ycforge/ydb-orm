import { rule } from '../src/rules/require-entity-decorator-for-column.js';
import { ENTITY_REQUIRED_DECORATORS } from '../src/constants.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

const CLASS_DECORATORS = [
  'EagerLoad',
  'YdbCache',
  'YdbIndex',
  'YdbTtl',
  'YdbEncryption',
  'YdbTenantEntity',
];
const METHOD_DECORATORS = [
  'BeforeInsert',
  'AfterInsert',
  'BeforeUpdate',
  'AfterFind',
  'BeforeRemove',
];

function decoratorPlacement(name: string): string {
  if (CLASS_DECORATORS.includes(name)) {
    return `@${name}()\nclass A {}`;
  }
  if (METHOD_DECORATORS.includes(name)) {
    return `class A {\n  @${name}()\n  hook() {}\n}`;
  }
  return `class A {\n  @${name}()\n  value!: unknown;\n}`;
}

ruleTester.run('require-entity-decorator-for-column', rule, {
  valid: [
    {
      code: `import { YdbEntity, YdbColumn, YdbIndex, YdbCache, BeforeInsert } from '@ycforge/ydb-orm';
@YdbEntity('users')
@YdbCache({ ttl: 5 })
class User {
  @YdbColumn('Utf8')
  @YdbIndex({ columns: ['name'] })
  name!: string;
  @BeforeInsert()
  hook() {}
}`,
    },
    {
      code: `import { YdbEntity, YdbColumn } from '@ycforge/ydb-orm';
@YdbEntity('base')
class Base {}
class Child extends Base {
  @YdbColumn('Utf8')
  name!: string;
}`,
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
import { ExternalBase } from './base.js';
class Child extends ExternalBase {
  @YdbColumn('Utf8')
  name!: string;
}`,
    },
    {
      code: `import { YdbExtendedTenant, YdbExtendedTenantPK } from '@ycforge/ydb-orm';
@YdbExtendedTenant()
class Tenant {
  @YdbExtendedTenantPK('Uuid')
  id!: string;
}`,
    },
    {
      code: `import { YdbTopicConsumer, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
@YdbTopicConsumer('/local/topic')
class Consumer {
  @OnTopicMessage()
  onMessage() {}
}`,
    },
    {
      code: `import { YdbColumn as Column } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
@orm.YdbEntity('users')
class User {
  @Column('Utf8')
  a!: string;
  @orm.YdbPrimaryColumn('Uuid')
  id!: string;
}`,
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity('empty')
class Empty {}`,
    },
    {
      code: `import { YdbColumn } from './local.js';
class A {
  @YdbColumn('Utf8')
  name!: string;
}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8')
  name!: string;
}`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: 'YdbColumn' },
        },
      ],
    },
    {
      code: `import { YdbCache } from '@ycforge/ydb-orm';
@YdbCache({ ttl: 5 })
class A {}`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: 'YdbCache' },
        },
      ],
    },
    {
      code: `import { YdbBaseEntity, YdbColumn } from '@ycforge/ydb-orm';
class A extends YdbBaseEntity {
  @YdbColumn('Utf8')
  name!: string;
}`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: 'YdbColumn' },
        },
      ],
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
const A = class {
  @YdbColumn('Utf8')
  name!: string;
};`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: 'YdbColumn' },
        },
      ],
    },
    {
      code: `import { YdbColumn as Column } from '@ycforge/ydb-orm';
class A {
  @Column('Utf8')
  name!: string;
}`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: 'YdbColumn' },
        },
      ],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
class A {
  @orm.YdbColumn('Utf8')
  name!: string;
}`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: 'YdbColumn' },
        },
      ],
    },
    ...ENTITY_REQUIRED_DECORATORS.map((name) => ({
      code: `import { ${name} } from '@ycforge/ydb-orm';
${decoratorPlacement(name)}`,
      errors: [
        {
          messageId: 'missingEntityDecorator',
          data: { decorator: name },
        },
      ],
    })),
  ],
});
