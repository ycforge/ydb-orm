import { rule } from '../src/rules/valid-join-table-pairing.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('valid-join-table-pairing', rule, {
  valid: [
    {
      code: `import { ManyToMany, JoinTable } from '@ycforge/ydb-orm';
class Photo {
  @ManyToMany(() => Tag)
  @JoinTable({ name: 'photo_tags' })
  tags!: unknown[];
}`,
    },
    {
      code: `import { ManyToMany } from '@ycforge/ydb-orm';
class Tag {
  @ManyToMany(() => Photo)
  photos!: unknown[];
}`,
    },
    {
      code: `import { ManyToOne } from '@ycforge/ydb-orm';
class Photo {
  @ManyToOne(() => User)
  user!: unknown;
}`,
    },
    {
      code: `import { JoinTable } from '@ycforge/ydb-orm';
import { ExternalBase } from './base.js';
class Child extends ExternalBase {
  @JoinTable()
  tags!: unknown[];
}`,
    },
    {
      code: `import { ManyToMany as M2M, JoinTable as Join } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
class Photo {
  @M2M(() => Tag)
  @Join()
  tags!: unknown[];
  @orm.ManyToMany(() => Tag)
  @orm.JoinTable()
  tags2!: unknown[];
}`,
    },
  ],
  invalid: [
    {
      code: `import { JoinTable } from '@ycforge/ydb-orm';
class Photo {
  @JoinTable()
  tags!: unknown[];
}`,
      errors: [
        {
          messageId: 'joinTableWithoutManyToMany',
          data: { property: 'tags' },
        },
      ],
    },
    {
      code: `import { ManyToOne, JoinTable } from '@ycforge/ydb-orm';
class Photo {
  @ManyToOne(() => User)
  @JoinTable()
  user!: unknown;
}`,
      errors: [
        {
          messageId: 'joinTableWithoutManyToMany',
          data: { property: 'user' },
        },
      ],
    },
    {
      code: `import { ManyToMany, JoinTable } from '@ycforge/ydb-orm';
class Photo {
  @ManyToMany(() => Tag)
  @JoinTable()
  @JoinTable()
  tags!: unknown[];
}`,
      errors: [
        {
          messageId: 'duplicateJoinTable',
          data: { property: 'tags' },
        },
      ],
    },
    {
      code: `import { ManyToMany, OneToMany, JoinTable } from '@ycforge/ydb-orm';
class Photo {
  @ManyToMany(() => Tag)
  @OneToMany(() => Comment)
  @JoinTable()
  tags!: unknown[];
}`,
      errors: [
        {
          messageId: 'conflictingRelationDecorators',
          data: {
            property: 'tags',
            relations: 'ManyToMany, OneToMany',
          },
        },
      ],
    },
    {
      code: `import { JoinTable } from '@ycforge/ydb-orm';
import { ExternalBase } from './base.js';
class Child extends ExternalBase {
  @JoinTable()
  @JoinTable()
  tags!: unknown[];
}`,
      errors: [
        {
          messageId: 'duplicateJoinTable',
          data: { property: 'tags' },
        },
      ],
    },
    {
      code: `import { JoinTable as Join } from '@ycforge/ydb-orm';
class Photo {
  @Join()
  tags!: unknown[];
}`,
      errors: [
        {
          messageId: 'joinTableWithoutManyToMany',
          data: { property: 'tags' },
        },
      ],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
class Photo {
  @orm.JoinTable()
  tags!: unknown[];
}`,
      errors: [
        {
          messageId: 'joinTableWithoutManyToMany',
          data: { property: 'tags' },
        },
      ],
    },
  ],
});
