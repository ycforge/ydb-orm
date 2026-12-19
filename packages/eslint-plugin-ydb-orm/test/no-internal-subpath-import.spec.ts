import { rule } from '../src/rules/no-internal-subpath-import.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('no-internal-subpath-import', rule, {
  valid: [
    `import { YdbEntity } from '@ycforge/ydb-orm';`,
    `import { load } from '@ycforge/ydb-orm/cjs';`,
    `import pkg from '@ycforge/ydb-orm/package.json';`,
    `import { YdbOrmModule } from '@ycforge/ydb-orm-nestjs';`,
    `import { load } from '@ycforge/ydb-orm-nestjs/cjs';`,
    `import { createLocalEnvelopeStack } from '@ycforge/orm-security-providers';`,
    `import { load } from '@ycforge/orm-security-providers/cjs';`,
    `import pkg from '@ycforge/orm-security-providers/package.json';`,
    `export { YdbEntity } from '@ycforge/ydb-orm';`,
    `export * from '@ycforge/ydb-orm/cjs';`,
    `const m = await import('@ycforge/ydb-orm');`,
    `const m = await import('@ycforge/ydb-orm/cjs');`,
    `const m = require('@ycforge/ydb-orm');`,
    `const name = '@ycforge/ydb-orm/internal';
const m = await import(name);`,
    `const name = '@ycforge/ydb-orm/internal';
const m = require(name);`,
    `import { something } from '@ycforge/other/foo';`,
    `import fp from 'lodash/fp';`,
    `import pkg from '@ycforge/ydb-orm/package.json';
import { YdbEntity } from '@ycforge/ydb-orm';`,
    {
      code: `import { custom } from '@ycforge/ydb-orm/custom';`,
      options: [{ allow: ['@ycforge/ydb-orm/custom'] }],
    },
    {
      code: `import { custom } from '@ycforge/ydb-orm/custom';`,
      options: [{ allow: ['@ycforge/ydb-orm/custom', '@ycforge/other/x'] }],
    },
  ],
  invalid: [
    {
      code: `import { internal } from '@ycforge/ydb-orm/internal';`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/internal',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { internal } from '@ycforge/ydb-orm/internal/foo';`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/internal/foo',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm/src/index.js';`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/src/index.js',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm/dist/index.js';`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/dist/index.js',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm/topics';`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/topics',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm/encryption';`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/encryption',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm-nestjs/internal';`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/ydb-orm-nestjs/internal',
            packageName: '@ycforge/ydb-orm-nestjs',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm-nestjs/dist/index.js';`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm-nestjs/dist/index.js',
            packageName: '@ycforge/ydb-orm-nestjs',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/orm-security-providers/internal/foo';`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/orm-security-providers/internal/foo',
            packageName: '@ycforge/orm-security-providers',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/orm-security-providers/internal';`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/orm-security-providers/internal',
            packageName: '@ycforge/orm-security-providers',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/orm-security-providers/encryption';`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/orm-security-providers/encryption',
            packageName: '@ycforge/orm-security-providers',
          },
        },
      ],
    },
    {
      code: `export * from '@ycforge/ydb-orm/internal';`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/internal',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `const p = import('@ycforge/ydb-orm/src/foo');`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/src/foo',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `const r = require('@ycforge/ydb-orm/internal');`,
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/internal',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import x = require('@ycforge/ydb-orm/src/x');`,
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/src/x',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm/internal';`,
      options: [{ allow: ['@ycforge/ydb-orm/internal'] }],
      errors: [
        {
          messageId: 'internalSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/internal',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
    {
      code: `import { x } from '@ycforge/ydb-orm/custom';
import { y } from '@ycforge/ydb-orm/other';`,
      options: [{ allow: ['@ycforge/ydb-orm/custom'] }],
      errors: [
        {
          messageId: 'nonPublicSubpath',
          data: {
            specifier: '@ycforge/ydb-orm/other',
            packageName: '@ycforge/ydb-orm',
          },
        },
      ],
    },
  ],
});
