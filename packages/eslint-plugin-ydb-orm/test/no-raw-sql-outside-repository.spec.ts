import { rule } from '../src/rules/no-raw-sql-outside-repository.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

const SRC_FILE = 'src/service.ts';

ruleTester.run('no-raw-sql-outside-repository', rule, {
  valid: [
    {
      filename: 'test/service.ts',
      code: 'await executor`SELECT 1`;',
    },
    {
      filename: 'scripts/tool.ts',
      code: 'await db`SELECT 1`;',
    },
    {
      filename: 'src/user.repository.ts',
      code: "import { executeSql } from '@ycforge/ydb-orm';\nawait executeSql(executor, 'SELECT 1');\nawait executor`SELECT 1`;\nawait tableQuery('users')`SELECT * FROM users`;",
    },
    {
      filename: 'src/user-repo.ts',
      code: 'await trx`SELECT 1`;',
    },
    {
      filename: 'src/user.persistence.ts',
      code: 'await db`SELECT 1`;',
    },
    {
      filename: 'src/order.persistence.helper.ts',
      code: 'await executor`SELECT 1`;',
    },
    {
      filename: 'packages/app/src/order/order-repo.ts',
      code: 'await executor`SELECT 1`;',
    },
    {
      filename: SRC_FILE,
      code: '// ydb-orm-raw-sql: bootstrap health probe\nconst rows = await executor`SELECT 1`;',
    },
    {
      filename: SRC_FILE,
      code: "import { executeSql } from '@ycforge/ydb-orm';\n// ydb-orm-raw-sql: copy legacy table\nexecuteSql(executor, 'DROP TABLE old');",
    },
    {
      filename: SRC_FILE,
      code: '// ydb-orm-raw-sql: table metadata inspection\nconst rows = await tableQuery(`users`)`SELECT 1`;',
    },
    {
      filename: SRC_FILE,
      code: 'const now = await executor`SELECT CurrentUtcTimestamp()`;',
    },
    {
      filename: SRC_FILE,
      code: 'const now = await trx`SELECT CurrentUtcTimestamp() AS ts;`;',
    },
    {
      filename: SRC_FILE,
      code: 'const now = await db`  SELECT CurrentUtcTimestamp() now  `;',
    },
    {
      filename: SRC_FILE,
      code: "const now = await tableQuery('users')`SELECT CurrentUtcTimestamp() AS ts;`;",
    },
    {
      filename: SRC_FILE,
      code: 'await tableQuery(`users`)`SELECT * FROM users`;',
      options: [{ allow: { tags: ['tableQuery'] } }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT * FROM users`;',
      options: [{ allow: { tags: ['executor'] } }],
    },
    {
      filename: SRC_FILE,
      code: "import { executeSql } from '@ycforge/ydb-orm';\nawait executeSql(executor, 'SELECT 1');",
      options: [{ allow: { tags: ['executeSql'] } }],
    },
    {
      filename: 'src/allowed.ts',
      code: 'await executor`SELECT 1`;',
      options: [{ allow: { files: ['**/allowed.ts'] } }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT 1`;',
      options: [{ include: ['lib/**'] }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT 1`;',
      options: [{ executorNames: ['db'] }],
    },
    {
      filename: SRC_FILE,
      code: 'await customExecutor`SELECT 1`;',
    },
    {
      filename: SRC_FILE,
      code: 'function executeSql() {}\nexecuteSql();',
    },
    {
      filename: SRC_FILE,
      code: "import { executeSql } from 'other-package';\nexecuteSql();",
    },
    {
      filename: SRC_FILE,
      code: 'await client.executeSql();',
    },
    {
      filename: SRC_FILE,
      code: "import { queryBuilder } from '@ycforge/ydb-orm';\nawait queryBuilder.select();",
    },
  ],
  invalid: [
    {
      filename: SRC_FILE,
      code: "await tableQuery('users')`SELECT * FROM users`;",
      errors: [{ messageId: 'rawSql', data: { api: 'tableQuery' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await tableQuery`SELECT * FROM users`;',
      errors: [{ messageId: 'rawSql', data: { api: 'tableQuery' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await db`SELECT * FROM users`;',
      errors: [{ messageId: 'rawSql', data: { api: 'db' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await trx`DELETE FROM users`;',
      errors: [{ messageId: 'rawSql', data: { api: 'trx' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT 1`;',
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await ctx.executor`SELECT 1`;',
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: "import { executor as ex } from '@ycforge/ydb-orm';\nawait ex`SELECT 1`;",
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: "import { trx as tx } from '@ycforge/ydb-orm';\nawait tx`DELETE FROM t`;",
      errors: [{ messageId: 'rawSql', data: { api: 'trx' } }],
    },
    {
      filename: SRC_FILE,
      code: "import { executeSql } from '@ycforge/ydb-orm';\nawait executeSql(executor, 'SELECT 1');",
      errors: [{ messageId: 'rawSql', data: { api: 'executeSql' } }],
    },
    {
      filename: SRC_FILE,
      code: "import { executeSql as run } from '@ycforge/ydb-orm';\nawait run(executor, 'SELECT 1');",
      errors: [{ messageId: 'rawSql', data: { api: 'executeSql' } }],
    },
    {
      filename: SRC_FILE,
      code: "import * as orm from '@ycforge/ydb-orm';\nawait orm.executeSql(executor, 'SELECT 1');",
      errors: [{ messageId: 'rawSql', data: { api: 'executeSql' } }],
    },
    {
      filename: SRC_FILE,
      code: "await executeSql(executor, 'SELECT 1');",
      errors: [{ messageId: 'rawSql', data: { api: 'executeSql' } }],
    },
    {
      filename: SRC_FILE,
      code: '// ydb-orm-raw-sql:\nawait executor`SELECT 1`;',
      errors: [{ messageId: 'missingReason' }],
    },
    {
      filename: SRC_FILE,
      code: '// ydb-orm-raw-sql:   \nawait executor`SELECT 1`;',
      errors: [{ messageId: 'missingReason' }],
    },
    {
      filename: SRC_FILE,
      code: '// ydb-orm-raw-sql: reason\n\nawait executor`SELECT 1`;',
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT CurrentUtcTimestamp() FROM users`;',
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT CurrentUtcTimestamp(), ${value}`;',
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await executor`SELECT CurrentUtcTimestamp(); DROP TABLE users`;',
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await trx`SELECT 1`;',
      options: [{ allow: { tags: ['executor'] } }],
      errors: [{ messageId: 'rawSql', data: { api: 'trx' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await db`SELECT 1`;',
      options: [{ executorNames: ['db'] }],
      errors: [{ messageId: 'rawSql', data: { api: 'db' } }],
    },
    {
      filename: SRC_FILE,
      code: 'await customExecutor`SELECT 1`;',
      options: [{ executorNames: ['customExecutor'] }],
      errors: [{ messageId: 'rawSql', data: { api: 'customExecutor' } }],
    },
    {
      filename: 'src/user.repository.ts',
      code: 'await executor`SELECT 1`;',
      options: [{ allow: { files: ['**/allowed.ts'] } }],
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
    {
      filename: 'lib/service.ts',
      code: 'await executor`SELECT 1`;',
      options: [{ include: ['lib/**'] }],
      errors: [{ messageId: 'rawSql', data: { api: 'executor' } }],
    },
  ],
});
