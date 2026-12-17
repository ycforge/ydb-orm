import { rule } from '../src/rules/no-decorator-call-outside-model.js';
import { CORE_DECORATORS, NEST_DECORATORS } from '../src/constants.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

const coreImports = CORE_DECORATORS.join(', ');
const nestImports = NEST_DECORATORS.join(', ');
const coreCalls = CORE_DECORATORS.map((name) => `${name}('x');`).join('\n');
const nestCalls = NEST_DECORATORS.map((name) => `${name}();`).join('\n');

ruleTester.run('no-decorator-call-outside-model', rule, {
  valid: [
    {
      code: `import { YdbEntity, YdbColumn } from '@ycforge/ydb-orm';
@YdbEntity('users')
class User {
  @YdbColumn('Utf8')
  name!: string;
}`,
    },
    {
      code: `import { YdbTopicConsumer, InjectRepository, InjectTopics, OnTopicMessage } from '@ycforge/ydb-orm-nestjs';
declare const User: new () => unknown;
@YdbTopicConsumer('/local/topic')
class Consumer {
  constructor(@InjectRepository(User) private repo: unknown, @InjectTopics() private topics: unknown) {}
  @OnTopicMessage()
  onMessage() {}
}`,
    },
    {
      code: `import { YdbEntity as Entity, YdbColumn as Column } from '@ycforge/ydb-orm';
@Entity('users')
class User {
  @Column('Utf8')
  name!: string;
}`,
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
@orm.YdbEntity('users')
class User {
  @orm.YdbPrimaryColumn('Uuid')
  id!: string;
}`,
    },
    {
      code: `import { YdbEntity } from './local.js';
YdbEntity('users');`,
    },
    {
      code: `function YdbEntity(name: string) { return name; }
YdbEntity('users');`,
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
function use(YdbEntity: (name: string) => void) {
  YdbEntity('users');
}`,
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
function use(orm: { YdbEntity: (name: string) => void }) {
  orm.YdbEntity('users');
}`,
    },
    {
      code: `const box = { YdbEntity: (name: string) => name };
box.YdbEntity('users');`,
    },
  ],
  invalid: [
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
YdbEntity('users');`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbEntity', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import { YdbColumn as C } from '@ycforge/ydb-orm';
const d = C('Utf8');`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbColumn', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
orm.YdbIndex({ columns: ['a'] });`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbIndex', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import { YdbEntity } from '@ycforge/ydb-orm';
declare const Cls: new () => unknown;
YdbEntity('users')(Cls);`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbEntity', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import { YdbCache, YdbEntity } from '@ycforge/ydb-orm';
@YdbCache(YdbEntity('x'))
class Cached {}`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbEntity', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import { InjectRepository } from '@ycforge/ydb-orm-nestjs';
declare const User: new () => unknown;
InjectRepository(User);`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: {
            name: 'InjectRepository',
            packageName: '@ycforge/ydb-orm-nestjs',
          },
        },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
declare const obj: object;
declare const key: string;
YdbEncrypted()(obj, key);`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbEncrypted', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import type { YdbEntity } from '@ycforge/ydb-orm';
YdbEntity('users');`,
      errors: [
        {
          messageId: 'decoratorCallOutsideDecorator',
          data: { name: 'YdbEntity', packageName: '@ycforge/ydb-orm' },
        },
      ],
    },
    {
      code: `import { ${coreImports} } from '@ycforge/ydb-orm';
${coreCalls}`,
      errors: CORE_DECORATORS.map((name) => ({
        messageId: 'decoratorCallOutsideDecorator',
        data: { name, packageName: '@ycforge/ydb-orm' },
      })),
    },
    {
      code: `import { ${nestImports} } from '@ycforge/ydb-orm-nestjs';
${nestCalls}`,
      errors: NEST_DECORATORS.map((name) => ({
        messageId: 'decoratorCallOutsideDecorator',
        data: { name, packageName: '@ycforge/ydb-orm-nestjs' },
      })),
    },
  ],
});
