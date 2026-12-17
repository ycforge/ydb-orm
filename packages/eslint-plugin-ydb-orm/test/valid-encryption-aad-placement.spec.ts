import { rule } from '../src/rules/valid-encryption-aad-placement.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('valid-encryption-aad-placement', rule, {
  valid: [
    {
      code: `import { YdbEntity, YdbPrimaryColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {
  @YdbPrimaryColumn('Uuid')
  @YdbSecurityAAD()
  id!: string;
}`,
    },
    {
      code: `import { YdbEntity, YdbPrimaryColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
@YdbEntity('keys')
class Key {
  @YdbPrimaryColumn('Bytes')
  @YdbSecurityAAD()
  id!: Uint8Array;
  @YdbPrimaryColumn('Date')
  @YdbSecurityAAD()
  createdAt!: Date;
  @YdbPrimaryColumn('Int64')
  @YdbSecurityAAD()
  tenantId!: string;
}`,
    },
    {
      code: `import { YdbPrimaryColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
class Base {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}
class Child extends Base {
  @YdbSecurityAAD()
  id!: string;
}`,
    },
    {
      code: `import { YdbSecurityAAD } from '@ycforge/ydb-orm';
import { ExternalBase } from './base.js';
class Child extends ExternalBase {
  @YdbSecurityAAD()
  id!: string;
}`,
    },
    {
      code: `import { YdbPrimaryColumn, YdbSecurityAAD as AAD } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
class A {
  @orm.YdbPrimaryColumn('Utf8')
  @AAD()
  id!: string;
}`,
    },
    {
      code: `import { YdbPrimaryColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
class A {
  @YdbPrimaryColumn('Uuid')
  @YdbSecurityAAD()
  @YdbSecurityAAD()
  id!: string;
}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8')
  @YdbSecurityAAD()
  name!: string;
}`,
      errors: [
        {
          messageId: 'mustBePrimaryKey',
          data: { property: 'name' },
        },
      ],
    },
    {
      code: `import { YdbPrimaryColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
class A {
  @YdbPrimaryColumn('Json')
  @YdbSecurityAAD()
  payload!: unknown;
}`,
      errors: [
        {
          messageId: 'unsafeType',
          data: { property: 'payload', type: 'Json' },
        },
      ],
    },
    {
      code: `import { YdbPrimaryColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
class A {
  @YdbPrimaryColumn('JsonDocument')
  @YdbSecurityAAD()
  payload!: unknown;
}`,
      errors: [
        {
          messageId: 'unsafeType',
          data: { property: 'payload', type: 'JsonDocument' },
        },
      ],
    },
    {
      code: `import { YdbColumn, YdbSecurityAAD } from '@ycforge/ydb-orm';
import { ExternalBase } from './base.js';
class Child extends ExternalBase {
  @YdbColumn('Json')
  @YdbSecurityAAD()
  payload!: unknown;
}`,
      errors: [
        {
          messageId: 'unsafeType',
          data: { property: 'payload', type: 'Json' },
        },
      ],
    },
    {
      code: `import { YdbSecurityAAD as AAD } from '@ycforge/ydb-orm';
class A {
  @AAD()
  name!: string;
}`,
      errors: [
        {
          messageId: 'mustBePrimaryKey',
          data: { property: 'name' },
        },
      ],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
class A {
  @orm.YdbColumn('JsonDocument')
  @orm.YdbSecurityAAD()
  data!: unknown;
}`,
      errors: [
        {
          messageId: 'mustBePrimaryKey',
          data: { property: 'data' },
        },
        {
          messageId: 'unsafeType',
          data: { property: 'data', type: 'JsonDocument' },
        },
      ],
    },
  ],
});
