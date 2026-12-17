import { rule } from '../src/rules/no-sql-value-interpolation.js';
import { createRuleTester } from './helpers/rule-tester.js';

const ruleTester = createRuleTester();

ruleTester.run('no-sql-value-interpolation', rule, {
  valid: [
    {
      code: `import { executeSql, quoteIdentifier } from '@ycforge/ydb-orm';
executeSql(ex, 'SELECT 1');`,
    },
    {
      code: `import { executeSql, quoteIdentifier } from '@ycforge/ydb-orm';
executeSql(ex, \`SELECT * FROM t WHERE id = \${quoteIdentifier(col)}\`);`,
    },
    {
      code: `import { ddl, quoteIdentifier } from '@ycforge/ydb-orm';
ddl(\`DROP TABLE \${quoteIdentifier(name)}\`);`,
    },
    {
      code: `import { ddl } from '@ycforge/ydb-orm';
ddl('CREATE TABLE t (id Uuid)');
ddl('DROP TABLE ' + 't');`,
    },
    {
      code: `import { ddl, quoteIdentifier as quote } from '@ycforge/ydb-orm';
import * as orm from '@ycforge/ydb-orm';
ddl(\`ALTER TABLE \${quote(table)} DROP COLUMN \${orm.quoteIdentifier(col)}\`);`,
    },
    {
      code: `import { executeSql, quoteIdentifier } from '@ycforge/ydb-orm';
const sql = 'SELECT 1';
executeSql(ex, sql);
const safe = \`SELECT * FROM \${quoteIdentifier(t)}\`;
executeSql(ex, safe);`,
    },
    {
      code: `import { executeSql } from '@ycforge/ydb-orm';
let sql = \`SELECT * FROM t WHERE id = \${id}\`;
executeSql(ex, sql);`,
    },
    {
      code: `executor\`SELECT * FROM t WHERE id = \${x}\`;`,
    },
    {
      code: `executor\`SELECT * FROM t WHERE a = \${a} AND b = \${b}\`;`,
    },
    {
      code: `executor('SELECT 1');`,
    },
    {
      code: 'executor(`SELECT 1`);',
    },
    {
      code: `import { quoteIdentifier } from '@ycforge/ydb-orm';
executor(\`SELECT * FROM \${quoteIdentifier(name)}\`);`,
    },
    {
      code: `import { YdbBaseEntity } from '@ycforge/ydb-orm';
YdbBaseEntity.query().where('id', '=', id).retrieve();`,
    },
    {
      code: `db(\`SELECT * FROM t WHERE id = \${id}\`);`,
    },
    {
      code: `db(\`SELECT * FROM t WHERE id = \${id}\`);`,
      options: [{ executorNames: ['executor'] }],
    },
    {
      code: `executor(\`SELECT * FROM t WHERE id = \${id}\`);`,
      options: [{ executorNames: ['db'] }],
    },
  ],
  invalid: [
    {
      code: `import { executeSql } from '@ycforge/ydb-orm';
executeSql(ex, \`SELECT * FROM t WHERE id = \${id}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executeSql' } }],
    },
    {
      code: `import { executeSql as run } from '@ycforge/ydb-orm';
run(ex, \`SELECT * FROM t WHERE id = \${id}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executeSql' } }],
    },
    {
      code: `import * as orm from '@ycforge/ydb-orm';
orm.executeSql(ex, \`SELECT * FROM t WHERE id = \${id}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executeSql' } }],
    },
    {
      code: `import { ddl } from '@ycforge/ydb-orm';
ddl(\`DROP TABLE \${name}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'ddl' } }],
    },
    {
      code: `import { ddl as makeDdl } from '@ycforge/ydb-orm';
makeDdl(\`DROP TABLE \${name}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'ddl' } }],
    },
    {
      code: `import { ddl } from '@ycforge/ydb-orm';
ddl(\`DROP TABLE \\\`\${name}\\\`\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'ddl' } }],
    },
    {
      code: `import { ddl } from '@ycforge/ydb-orm';
ddl('DROP TABLE ' + name);`,
      errors: [{ messageId: 'sqlConcatenation', data: { api: 'ddl' } }],
    },
    {
      code: `import { executeSql } from '@ycforge/ydb-orm';
executeSql(ex, 'SELECT ' + name);`,
      errors: [{ messageId: 'sqlConcatenation', data: { api: 'executeSql' } }],
    },
    {
      code: `executor(\`SELECT * FROM t WHERE id = \${id}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executor' } }],
    },
    {
      code: `executor(\`SELECT \${a}, \${b}\`);`,
      errors: [
        { messageId: 'sqlInterpolation', data: { api: 'executor' } },
        { messageId: 'sqlInterpolation', data: { api: 'executor' } },
      ],
    },
    {
      code: `ctx.executor(\`SELECT * FROM t WHERE id = \${id}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executor' } }],
    },
    {
      code: `trx(\`SELECT * FROM t WHERE id = \${id}\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'trx' } }],
    },
    {
      code: `db(\`SELECT * FROM t WHERE id = \${id}\`);`,
      options: [{ executorNames: ['db'] }],
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'db' } }],
    },
    {
      code: `import { executeSql } from '@ycforge/ydb-orm';
const sql = \`SELECT * FROM t WHERE id = \${id}\`;
executeSql(ex, sql);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executeSql' } }],
    },
    {
      code: `import { ddl } from '@ycforge/ydb-orm';
const sql = 'DROP TABLE ' + name;
ddl(sql);`,
      errors: [{ messageId: 'sqlConcatenation', data: { api: 'ddl' } }],
    },
    {
      code: `import { executeSql } from '@ycforge/ydb-orm';
executeSql(ex, \`SELECT \${quote(name)} FROM t\`);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executeSql' } }],
    },
    {
      code: `import { executeSql } from '@ycforge/ydb-orm';
const args = { id: 1 };
executeSql(ex, \`SELECT * FROM t WHERE id = \${args.id}\` as string);`,
      errors: [{ messageId: 'sqlInterpolation', data: { api: 'executeSql' } }],
    },
  ],
});
