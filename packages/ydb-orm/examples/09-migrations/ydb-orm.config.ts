/**
 * Конфиг CLI ydb-orm (пример 09).
 *
 * Используется интерактивным CLI: `yarn ydb-orm migration:run --config ...`
 * или автоматически находит ydb-orm.config.ts в CWD и выше. Примеры ниже
 * показывают и программный, и конфиг-подход.
 *
 * ВАЖНО: конфиг загружается нативным `import()` (Node ≥ 22.18 импортирует
 * .ts), поэтому здесь нельзя импортировать модули проекта, компилируемые
 * отдельно (src/). Только npm-пакеты (@ycforge/auth и т.п.).
 */
import { fileURLToPath } from 'node:url';
import { createAuth } from '@ycforge/auth';

export default {
  endpoint: process.env.YDB_ENDPOINT ?? 'grpc://localhost:2136/local',
  auth: createAuth({ type: 'anonymous' }),
  // Single-node local YDB advertises an internal hostname; disable discovery
  // for it (the e2e setup does the same). Cloud endpoints keep discovery on.
  ...(process.env.YDB_DISABLE_DISCOVERY
    ? { driverOptions: { 'ydb.sdk.enable_discovery': false } }
    : {}),
  // Resolved from this config file, so CLI commands work from any CWD.
  migrationsDir: fileURLToPath(new URL('./migrations', import.meta.url)),
};
