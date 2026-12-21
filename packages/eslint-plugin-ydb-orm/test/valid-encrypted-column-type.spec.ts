import { rule } from '../src/rules/valid-encrypted-column-type.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('valid-encrypted-column-type', rule, {
  valid: [
    {
      code: `import { YdbEntity, YdbEncrypted } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {
  @YdbEncrypted()
  secret!: string;
}`,
    },
    {
      code: `import { YdbEntity, YdbColumn, YdbEncrypted } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  @YdbEncrypted()
  secret!: string;
}`,
    },
    {
      code: `import { YdbEntity, YdbColumn, YdbEncrypted } from '@ycforge/ydb-orm';
@YdbEntity('docs')
class Doc {
  @YdbColumn('Json')
  @YdbEncrypted()
  payload!: unknown;
  @YdbColumn('JsonDocument')
  @YdbEncrypted()
  document!: unknown;
  @YdbColumn('Bytes')
  @YdbEncrypted()
  raw!: Uint8Array;
}`,
    },
    {
      code: `import { YdbColumn, YdbEncrypted } from '@ycforge/ydb-orm';
import { ExternalBase } from './base.js';
class Child extends ExternalBase {
  @YdbEncrypted()
  id!: string;
}`,
    },
    {
      code: `import { YdbEncrypted as Secret } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
class A {
  @orm.YdbColumn('Utf8')
  @Secret()
  value!: string;
}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbPrimaryColumn, YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbPrimaryColumn('Uuid')
  @YdbEncrypted()
  id!: string;
}`,
      errors: [
        {
          messageId: 'encryptedPrimaryKey',
          data: { property: 'id' },
        },
      ],
    },
    {
      code: `import { YdbPrimaryColumn, YdbEncrypted } from '@ycforge/ydb-orm';
class Base {
  @YdbPrimaryColumn('Uuid')
  id!: string;
}
class Child extends Base {
  @YdbEncrypted()
  id!: string;
}`,
      errors: [
        {
          messageId: 'encryptedPrimaryKey',
          data: { property: 'id' },
        },
      ],
    },
    {
      code: `import { YdbColumn, YdbEncrypted, YdbSecurityAAD } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8')
  @YdbEncrypted()
  @YdbSecurityAAD()
  secret!: string;
}`,
      errors: [
        {
          messageId: 'encryptedAadConflict',
          data: { property: 'secret' },
        },
      ],
    },
    {
      code: `import { YdbColumn, YdbEncrypted, YdbJson } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8')
  @YdbEncrypted()
  @YdbJson()
  payload!: unknown;
}`,
      errors: [
        {
          messageId: 'encryptedJsonConflict',
          data: { property: 'payload' },
        },
      ],
    },
    {
      code: `import { YdbEncrypted as Secret } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
class A {
  @orm.YdbPrimaryColumn('Uuid')
  @Secret()
  id!: string;
}`,
      errors: [
        {
          messageId: 'encryptedPrimaryKey',
          data: { property: 'id' },
        },
      ],
    },
  ],
});
