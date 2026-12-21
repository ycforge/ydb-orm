import { rule } from '../src/rules/valid-column-type-literal.js';
import { COLUMN_TYPES, TENANT_PK_TYPES } from '../src/constants.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('valid-column-type-literal', rule, {
  valid: [
    ...COLUMN_TYPES.map((type) => ({
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('${type}')
  value!: unknown;
}`,
    })),
    ...COLUMN_TYPES.map((type) => ({
      code: `import { YdbPrimaryColumn } from '@ycforge/ydb-orm';
class A {
  @YdbPrimaryColumn('${type}')
  value!: unknown;
}`,
    })),
    ...TENANT_PK_TYPES.map((type) => ({
      code: `import { YdbExtendedTenantPK } from '@ycforge/ydb-orm';
class A {
  @YdbExtendedTenantPK('${type}')
  value!: unknown;
}`,
    })),
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('Utf8' as const)
  value!: string;
}`,
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn(\`Utf8\`)
  value!: string;
}`,
    },
    {
      code: `import { YdbColumn as Column } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
class A {
  @Column('Json')
  a!: unknown;
  @orm.YdbPrimaryColumn('DyNumber')
  b!: string;
}`,
    },
    {
      code: `import { YdbColumn } from './local.js';
class A {
  @YdbColumn('NotAType')
  value!: unknown;
}`,
    },
    {
      code: `import { YdbEncrypted, YdbTtl, YdbIndex } from '@ycforge/ydb-orm';
class A {
  @YdbEncrypted()
  @YdbTtl({ interval: 'PT1H', column: 'x' })
  @YdbIndex({ columns: ['x'] })
  value!: string;
}`,
    },
  ],
  invalid: [
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('String')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbColumn',
            type: 'String',
            allowed: COLUMN_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn('')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbColumn',
            type: '',
            allowed: COLUMN_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
declare const type: string;
class A {
  @YdbColumn(type)
  value!: string;
}`,
      errors: [
        { messageId: 'nonLiteralType', data: { decorator: 'YdbColumn' } },
      ],
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
declare const x: string;
class A {
  @YdbColumn(\`Utf\${x}\`)
  value!: string;
}`,
      errors: [
        { messageId: 'nonLiteralType', data: { decorator: 'YdbColumn' } },
      ],
    },
    {
      code: `import { YdbColumn } from '@ycforge/ydb-orm';
class A {
  @YdbColumn()
  value!: string;
}`,
      errors: [
        { messageId: 'nonLiteralType', data: { decorator: 'YdbColumn' } },
      ],
    },
    {
      code: `import { YdbPrimaryColumn } from '@ycforge/ydb-orm';
class A {
  @YdbPrimaryColumn('Int8')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbPrimaryColumn',
            type: 'Int8',
            allowed: COLUMN_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import { YdbExtendedTenantPK } from '@ycforge/ydb-orm';
class A {
  @YdbExtendedTenantPK('Uint32')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbExtendedTenantPK',
            type: 'Uint32',
            allowed: TENANT_PK_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import { YdbExtendedTenantPK } from '@ycforge/ydb-orm';
class A {
  @YdbExtendedTenantPK('Uint64')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbExtendedTenantPK',
            type: 'Uint64',
            allowed: TENANT_PK_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import { YdbExtendedTenantPK } from '@ycforge/ydb-orm';
class A {
  @YdbExtendedTenantPK('DyNumber')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbExtendedTenantPK',
            type: 'DyNumber',
            allowed: TENANT_PK_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import { YdbColumn as Column } from '@ycforge/ydb-orm';
class A {
  @Column('String')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbColumn',
            type: 'String',
            allowed: COLUMN_TYPES.join(', '),
          },
        },
      ],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
class A {
  @orm.YdbColumn('Unknown')
  value!: string;
}`,
      errors: [
        {
          messageId: 'invalidType',
          data: {
            decorator: 'YdbColumn',
            type: 'Unknown',
            allowed: COLUMN_TYPES.join(', '),
          },
        },
      ],
    },
  ],
});
