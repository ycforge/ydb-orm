/**
 * Миграция 03: декларативные парные шаги (микрики).
 *
 * Демонстрирует тот же контракт, что доступен через CLI: каждый шаг имеет
 * собственные up/down, DDL-шаг исполняется вне транзакции, DML-шаг — в одной
 * логической serializable-транзакции. Прогресс хранится в таблице
 * `ydb_migration_steps`; при доказанно не-применённом сбое up(k) runner
 * компенсирует уже применённые шаги k-1…1, а при неопределённом исходе —
 * никогда (нужен явный migration:repair).
 */
import { ddl, step, tx } from '@ycforge/ydb-orm';
import type { YdbStepMigrationDefinition } from '@ycforge/ydb-orm';

const migration: YdbStepMigrationDefinition = {
  name: '1755000000002-StepDemoItems',
  steps: [
    step('create-step-demo-items', {
      // Свободный DDL: без force() разрешён ровно один стейтмент из whitelist.
      up: ddl(`
        CREATE TABLE \`step_demo_items\` (
          \`id\` Int64,
          PRIMARY KEY (\`id\`)
        )
      `),
      down: ddl('DROP TABLE `step_demo_items`'),
    }),
    step('seed-step-demo-item', {
      up: tx(async ({ executor }) => {
        await executor`
          INSERT INTO step_demo_items (\`id\`, \`note\`)
          VALUES ($id, $note)
        `
          .parameter('id', 1n)
          .parameter('note', 'создано step-миграцией');
      }),
      down: tx(async ({ executor }) => {
        await executor`DELETE FROM step_demo_items WHERE \`id\` = 1`;
      }),
    }),
  ],
};

export default migration;
