import { rule } from '../src/rules/valid-entity-table-name.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('valid-entity-table-name', rule, {
  valid: [
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {}`,
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity(\`users\`)
class User {}`,
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity('_private')
class Private {}
@YdbEntity('a')
class Single {}`,
    },
    {
      code: `import { YdbEntity as Entity } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
@Entity('users')
class A {}
@orm.YdbEntity('orders')
class B {}`,
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
YdbEntity('bad-name');`,
    },
    {
      code: `import { YdbEntity } from './local.js';
@YdbEntity('bad-name')
class Local {}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
const TABLE = 'users';
@YdbEntity(TABLE)
class User {}`,
      errors: [{ messageId: 'nonLiteralName' }],
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
declare const id: string;
@YdbEntity(\`t_\${id}\`)
class User {}`,
      errors: [{ messageId: 'nonLiteralName' }],
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity()
class User {}`,
      errors: [{ messageId: 'nonLiteralName' }],
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity
class User {}`,
      errors: [{ messageId: 'nonLiteralName' }],
    },
    ...[
      'bad-name',
      '',
      'dir/table',
      'schema.table',
      '1users',
      'пользователи',
      '`users`; DROP TABLE users',
    ].map((name) => ({
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity(${JSON.stringify(name)})
class User {}`,
      errors: [{ messageId: 'invalidName', data: { name } }],
    })),
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
@YdbEntity('${'a'.repeat(256)}')
class User {}`,
      errors: [{ messageId: 'invalidName', data: { name: 'a'.repeat(256) } }],
    },
    {
      code: `import { YdbEntity as Entity } from '@ycforge/ydb-orm';
@Entity('bad name')
class User {}`,
      errors: [{ messageId: 'invalidName', data: { name: 'bad name' } }],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
@orm.YdbEntity('bad/name')
class User {}`,
      errors: [{ messageId: 'invalidName', data: { name: 'bad/name' } }],
    },
  ],
});
