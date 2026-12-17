import { rule } from '../src/rules/valid-encrypted-options.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('valid-encrypted-options', rule, {
  valid: [
    {
      code: `import { YdbColumn, YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8')
  @YdbEncrypted()
  secret!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({})
  empty!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ blindIndex: true, aadOverride: '', lazy: false })
  all!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ blindIndex: false, aadOverride: 'tenant-aad', lazy: true })
  all!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted(null)
  nullOptions!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
declare const compute: () => boolean;
declare const config: { lazy: boolean };
declare const prefix: string;
class A {
  @YdbEncrypted({ blindIndex: compute(), lazy: config.lazy, aadOverride: prefix })
  dynamic!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
declare const opts: Record<string, unknown>;
declare const key: string;
class A {
  @YdbEncrypted({ ...opts })
  spread!: string;
  @YdbEncrypted({ [key]: 1 })
  computed!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
declare const opts: { blindIndex?: boolean };
class A {
  @YdbEncrypted(opts)
  identifier!: string;
}`,
    },
    {
      code: `import { YdbColumn, YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8')
  @YdbEncrypted({ blindIndex: true })
  text!: string;
  @YdbColumn('Json')
  @YdbEncrypted()
  bareJson!: unknown;
  @YdbColumn('JsonDocument')
  @YdbEncrypted({ blindIndex: false })
  disabledJson!: unknown;
  @YdbColumn('Bytes')
  @YdbEncrypted({ blindIndex: computeFlag() })
  dynamicBytes!: Uint8Array;
  @YdbColumn('Timestamp')
  @YdbEncrypted({ blindIndex: true })
  time!: Date;
  @YdbColumn(colType)
  @YdbEncrypted({ blindIndex: true })
  nonLiteral!: unknown;
}`,
    },
    {
      code: `import { YdbEncrypted as Secret } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
class A {
  @Secret({ blindIndex: false, lazy: true })
  a!: string;
  @orm.YdbEncrypted({ aadOverride: 'x' })
  b!: string;
}`,
    },
    {
      code: `import { YdbEncrypted } from './local.js';
class A {
  @YdbEncrypted('x')
  value!: string;
}`,
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Json')
  value!: unknown;
}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ unknown: true })
  secret!: string;
}`,
      errors: [{ messageId: 'unknownOption', data: { option: 'unknown' } }],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ blindIndex: true, extra: 1 })
  secret!: string;
}`,
      errors: [{ messageId: 'unknownOption', data: { option: 'extra' } }],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ blindIndex: 'yes' })
  secret!: string;
}`,
      errors: [
        {
          messageId: 'invalidOptionType',
          data: { option: 'blindIndex', expected: 'boolean' },
        },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ lazy: 1 })
  secret!: string;
}`,
      errors: [
        {
          messageId: 'invalidOptionType',
          data: { option: 'lazy', expected: 'boolean' },
        },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ aadOverride: 123 })
  secret!: string;
}`,
      errors: [
        {
          messageId: 'invalidOptionType',
          data: { option: 'aadOverride', expected: 'string' },
        },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ aadOverride: true })
  secret!: string;
}`,
      errors: [
        {
          messageId: 'invalidOptionType',
          data: { option: 'aadOverride', expected: 'string' },
        },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ blindIndex: null, lazy: null })
  secret!: string;
}`,
      errors: [
        {
          messageId: 'invalidOptionType',
          data: { option: 'blindIndex', expected: 'boolean' },
        },
        {
          messageId: 'invalidOptionType',
          data: { option: 'lazy', expected: 'boolean' },
        },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted('x')
  secret!: string;
}`,
      errors: [{ messageId: 'invalidOptionsArg' }],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted(1)
  secret!: string;
}`,
      errors: [{ messageId: 'invalidOptionsArg' }],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted(true)
  secret!: string;
}`,
      errors: [{ messageId: 'invalidOptionsArg' }],
    },
    ...['Json', 'JsonDocument', 'Bytes'].map((type) => ({
      code: `import { YdbColumn, YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('${type}')
  @YdbEncrypted({ blindIndex: true })
  value!: unknown;
}`,
      errors: [{ messageId: 'blindIndexUnsupportedType', data: { type } }],
    })),
    {
      code: `import { YdbColumn, YdbEncrypted as Secret } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Json')
  @Secret({ blindIndex: true })
  value!: unknown;
}`,
      errors: [
        { messageId: 'blindIndexUnsupportedType', data: { type: 'Json' } },
      ],
    },
    {
      code: `import { YdbEncrypted } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted({ blindIndex: true, unknown: 1 })
  value!: string;
}`,
      errors: [{ messageId: 'unknownOption', data: { option: 'unknown' } }],
    },
  ],
});
