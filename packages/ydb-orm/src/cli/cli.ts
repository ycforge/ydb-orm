#!/usr/bin/env node
import { YdbMigrationRunner } from '../migrations/migration-runner.js';
import { loadMigrationsFromDir } from '../migrations/migration-loader.js';
import { resolveRepairTarget } from './migration-repair.js';
import { planMigration } from '../migrations/migration-generator.js';
import {
  YdbSchemaSyncer,
  buildExpectedSchemas,
  diffSchemas,
} from '../schema/schema-sync.js';
import { getReferencedTenantDescriptors } from '../encryption/metadata/tenant-metadata.js';
import type { YdbEncryptionSchemaOptions } from '../encryption/schema/encryption-schema.js';
import type { YdbCliConfig } from './config.js';
import { migrationStateExitCode } from '../migrations/migration-check.js';
import {
  runMigrationVerification,
  requireEntityMeta,
} from './migration-verify.js';
import { formatError, parseArgs, CliArgs } from './args.js';
import { connectCli, loadCliConfig } from './config.js';
import { createMigrationFile } from './generators.js';
import { runEntityCreateCommand } from './entity-wizard.js';
import { renderCompletionScript } from './completion.js';
import { renderSchemaDiff } from './diff.js';
import { buildMetadataDump } from './metadata-dump.js';
import { buildEntityDiagram, writeDiagramFile } from './entity-diagram.js';
import type { YdbBaseEntity } from '../entity/base-entity.js';
import {
  isEncryptionCommand,
  renderEncryptionCommandHelp,
  renderEncryptionHelp,
} from './command-catalog.js';
import { runEncryptionCommand } from './encryption-commands.js';
import { consoleEncryptionIo } from './encryption-output.js';
import { cliFailure } from './failure.js';
import { configureEntities } from '../core/standalone.js';
import {
  createOrmScope,
  getDefaultOrmScope,
  type YdbOrmScope,
} from '../core/orm-scope.js';
import { getEncryptionManager } from '../encryption/runtime/ydb-encryption-manager.js';
import { getAttachedEncryptionRuntime } from '../encryption/runtime/encryption-runtime.js';
import { resolveEncryptionTableNames } from '../encryption/resolved-table-names.js';
import { validateEncryptionNamespaces } from '../encryption/config/bootstrap.js';

/** Encryption schema options from a CLI config, when `encryption` is present. */
function encryptionSchemaOptions(
  config: YdbCliConfig,
): YdbEncryptionSchemaOptions | undefined {
  if (!config.encryption || !config.entities?.length) return undefined;
  return {
    mode: config.encryption.mode,
    tenantDescriptors: getReferencedTenantDescriptors(config.entities),
    ...(config.encryption.jobs?.tableName !== undefined
      ? { jobTableName: config.encryption.jobs.tableName }
      : {}),
    ...(config.encryption.audit?.tableName !== undefined
      ? { auditTableName: config.encryption.audit.tableName }
      : {}),
  };
}

function tableOptions(config: YdbCliConfig): { prefix?: string } | undefined {
  return config.prefix !== undefined ? { prefix: config.prefix } : undefined;
}

/**
 * Validates the prefixed table namespace of configured entities before any
 * connection is opened (#315).
 */
function validatePrefixedConfigTables(config: YdbCliConfig): void {
  if (config.prefix === undefined || !config.entities?.length) return;
  for (const entity of config.entities) {
    requireEntityMeta(entity);
  }
  validateEncryptionNamespaces(
    config.entities as unknown as (typeof YdbBaseEntity)[],
    config.encryption,
    config.prefix,
  );
  const encryption = encryptionSchemaOptions(config);
  buildExpectedSchemas(config.entities, {
    ...(encryption ? { encryption } : {}),
    prefix: config.prefix,
  });
}

const HELP = `ydb-orm — CLI для миграций и генерации кода

Использование:
  ydb-orm migration:create <name>     Создать пустую миграцию
  ydb-orm migration:generate <name>   Сгенерировать миграцию по diff сущностей и БД
  ydb-orm migration:run               Применить все новые миграции
  ydb-orm migration:revert            Откатить последнюю миграцию
  ydb-orm migration:show              Показать статус миграций (алиас migration:status)
  ydb-orm migration:status            То же, что migration:show (#152)
  ydb-orm migration:check             Проверка готовности схемы для CI (exit != 0, если не готово)
  ydb-orm migration:repair <name>     Разрешить прерванную/упавшую миграцию вручную (ровно один из
                                      --as-applied | --as-reverted; для step-миграций нужен файл)
  ydb-orm schema:verify               Проверить схему БД против метаданных сущностей
  ydb-orm metadata:dump               Экспортировать метаданные сущностей в JSON (stdout;
                                      без БД: детерминированный, версионированный формат)
  ydb-orm entity:diagram              Mermaid ER-диаграмма по метаданным сущностей
                                      (stdout или --output <file>; без БД; существующие
                                      файлы не перезаписываются)
  ydb-orm entity:create <name>        Создать сущность (в TTY — интерактивный мастер колонок:
                                      имя → тип YDB → PK/encrypted/enum/date/TTL; вне TTY — шаблон
                                      по умолчанию без чтения stdin; существующие файлы не перезаписываются)
  ydb-orm completion <bash|zsh|fish>  Скрипт shell-автодополнения (в stdout)

Опции:
  --config <path>   Путь к конфигу (ищется в CWD и выше:
                    ydb-orm.config.ts|mts|mjs|js, иначе env: YDB_ENDPOINT);
                    необязательный prefix в конфиге префиксирует таблицы (#315)
  --dir <path>      Директория миграций (по умолчанию ./migrations)
                    или сущностей для entity:create (по умолчанию ./src)
  --output <file>   Файл вывода для entity:diagram (существующий файл —
                    ошибка, перезапись запрещена); без флага — stdout
  --json            JSON-вывод (для migration:show/status/check) — весь отчёт в stdout
  --verbose         Полный стек ошибки и цепочка cause при сбое
  -h, --help        Эта справка

Exit-коды migration:check / migration:status / migration:show (#152):
  0  готово: все миграции применены; схема совпадает, если проверялась
     (проверяется, когда в конфиге задан массив entities)
  1  есть неприменённые миграции (pending)
  2  есть прерванные (state='started', #101) или упавшие (state='failed', #313)
     миграции — нужен migration:repair
  3  схема БД расходится с метаданными сущностей
  4  содержимое применённой миграции изменилось (#101)
  5  ошибка выполнения команды (подключение, конфиг, неожиданный сбой)
Команда только читает состояние БД — миграции и схему она не меняет:
никакого CREATE/ALTER таблицы учёта. Если ydb_migrations ещё нет,
считается, что не применено ничего (файлы есть → pending/1, файлов нет → 0);
в --json это различается полем bookkeeping.exists.
Для машинного разбора используйте --json (поля ready/state/states/exitCode),
а не цвет или формулировки текстового вывода.

Остальные команды: 0 — успех/help, 1 — ошибка.
Неизвестные флаги и пустые значения опций считаются ошибкой (#103).

${renderEncryptionHelp()}
`;

async function main(): Promise<void> {
  let args: CliArgs = {};
  try {
    args = parseArgs(process.argv.slice(2));
    await runCommand(args);
  } catch (error) {
    const failure = cliFailure(args, error);
    process.exitCode = failure.exitCode;
    console.error(failure.diagnostic);
    if (failure.hint !== undefined) console.error(failure.hint);
  }
}

async function runCommand(args: CliArgs): Promise<void> {
  const command = args.command;

  if (!command) {
    console.log(HELP);
    return;
  }

  if (args.help) {
    // Per-command encryption help comes from the same catalog as completion
    // (contract L.6); legacy commands keep the global help.
    console.log(
      isEncryptionCommand(command)
        ? renderEncryptionCommandHelp(command)
        : HELP,
    );
    return;
  }

  if (command === 'completion') {
    try {
      console.log(renderCompletionScript(args.positional ?? ''));
    } catch (error) {
      console.error(formatError(error));
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'entity:create') {
    requireName(command, args.positional);
    const dir = args.dir ?? './src';
    try {
      await runEntityCreateCommand(args.positional as string, { dir });
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === 'PromptCancelledError' &&
        process.exitCode === 130
      ) {
        // Input cancelled (EOF/Ctrl+C/Ctrl+D) — clean exit without writing a
        // file: the message is already printed, no stack trace needed.
        return;
      }
      throw error;
    }
    return;
  }

  if (command === 'migration:create') {
    requireName(command, args.positional);
    const dir = args.dir ?? './migrations';
    const created = createMigrationFile(dir, args.positional as string);
    console.log(`Migration created: ${created.filePath}`);
    return;
  }

  if (isEncryptionCommand(command)) {
    await runEncryptionCli(args, command);
    return;
  }

  const config = await loadCliConfig(args.config);
  validatePrefixedConfigTables(config);
  const migrationsDir = args.dir ?? config.migrationsDir ?? './migrations';

  if (command === 'migration:generate') {
    requireName(command, args.positional);
    if (!config.entities?.length) {
      throw new Error(
        'migration:generate requires "entities" in the CLI config ' +
          '(ydb-orm.config.ts).',
      );
    }
    const { driver, executor, close } = await connectCli(config);
    try {
      for (const entity of config.entities) {
        requireEntityMeta(entity);
      }
      const prefixOptions = tableOptions(config);
      const syncer = new YdbSchemaSyncer(driver, executor, prefixOptions);
      const encryption = encryptionSchemaOptions(config);
      const expected = buildExpectedSchemas(config.entities, {
        ...(encryption ? { encryption } : {}),
        ...(prefixOptions ?? {}),
      });
      const existing = await Promise.all(
        expected.map((schema) => syncer.describeTable(schema.tableName)),
      );
      const plan = planMigration(expected, existing);
      if (!plan.up.length && !plan.warnings.length) {
        console.log('No schema changes detected');
        return;
      }
      const created = createMigrationFile(
        migrationsDir,
        args.positional as string,
        plan,
      );
      // Summary of the discrepancies that landed in the migration (plus the
      // remaining warnings).
      const issues = diffSchemas(expected, existing);
      if (issues.length) {
        console.log('Schema diff (entity vs database):');
        console.log(renderSchemaDiff(issues));
      }
      for (const warning of plan.warnings) {
        console.warn(`WARNING: ${warning}`);
      }
      console.log(`Migration generated: ${created.filePath}`);
    } finally {
      close();
    }
    return;
  }

  if (command === 'schema:verify') {
    if (!config.entities?.length) {
      throw new Error(
        'schema:verify requires "entities" in the CLI config (ydb-orm.config.ts).',
      );
    }
    const { driver, executor, close } = await connectCli(config);
    try {
      // Check decorators up front: syncer.verify silently skips
      // undecorated classes
      for (const entity of config.entities) {
        requireEntityMeta(entity);
      }
      const syncer = new YdbSchemaSyncer(
        driver,
        executor,
        tableOptions(config),
      );
      const encryption = encryptionSchemaOptions(config);
      const issues = await syncer.verify(
        config.entities,
        encryption ? { encryption } : undefined,
      );
      if (issues.length === 0) {
        console.log('Schema OK — no issues found');
      } else {
        console.error(`Found ${issues.length} schema issue(s):`);
        // Discrepancies are written to stderr — color is decided by stderr,
        // not by stdout (#103): with `ydb-orm schema:verify 2>issues.txt`
        // ANSI codes must not leak into the redirected file, and with
        // `... | cat` they must not be lost if stderr stays a TTY.
        console.error(renderSchemaDiff(issues, { stream: process.stderr }));
        process.exitCode = 1;
      }
    } finally {
      close();
    }
    return;
  }

  if (command === 'metadata:dump') {
    // Read-only metadata export (#37): the DB is not touched at all — no
    // driver, no executor; the config is needed only for the entities list.
    if (!config.entities?.length) {
      throw new Error(
        'metadata:dump requires "entities" in the CLI config ' +
          '(ydb-orm.config.ts).',
      );
    }
    const encryption = encryptionSchemaOptions(config);
    const dump = buildMetadataDump(config.entities, {
      ...(encryption ? { encryption } : {}),
      ...(tableOptions(config) ?? {}),
    });
    // The command is JSON-only by nature: the single output mode is the whole
    // dump to stdout, deterministic (stable order and structure).
    console.log(JSON.stringify(dump, null, 2));
    return;
  }

  if (command === 'entity:diagram') {
    // Read-only Mermaid ER diagram (#36): the same canonical source as
    // metadata:dump (#37); the DB is not touched at all. All validation
    // and building happen before the first byte of output/file write.
    if (!config.entities?.length) {
      throw new Error(
        'entity:diagram requires "entities" in the CLI config ' +
          '(ydb-orm.config.ts).',
      );
    }
    const encryption = encryptionSchemaOptions(config);
    const diagram = buildEntityDiagram(config.entities, {
      ...(encryption ? { encryption } : {}),
      ...(tableOptions(config) ?? {}),
    });
    if (args.output !== undefined) {
      writeDiagramFile(args.output, diagram);
      console.log(`Diagram written: ${args.output}`);
    } else {
      console.log(diagram);
    }
    return;
  }

  if (command === 'migration:repair') {
    // Recovery after an interrupted/failed migration (#101, #313): the
    // ydb_migrations record is stuck in "started"/"failed" state and blocks
    // migration:run/revert.
    requireName(command, args.positional);
    if (args.asApplied && args.asReverted) {
      throw new Error(
        'migration:repair accepts exactly one of --as-applied or --as-reverted, not both.',
      );
    }
    if (!args.asApplied && !args.asReverted) {
      throw new Error(
        'migration:repair requires --as-applied ' +
          '(schema changes were completed manually) or --as-reverted ' +
          '(schema changes were rolled back manually).',
      );
    }
    const targetName = args.positional as string;
    const { driver, executor, close } = await connectCli(config);
    try {
      const runner = new YdbMigrationRunner(
        executor,
        driver,
        undefined,
        tableOptions(config),
      );
      // Resolve the record first; the migrations directory is loaded only
      // when the record actually has durable step rows and therefore needs
      // its declared steps (#313). A step file renamed after apply (#101) is
      // still found by the record's full content hash.
      const target = await resolveRepairTarget(
        runner,
        migrationsDir,
        targetName,
      );
      if (args.asApplied) {
        await runner.markMigrationApplied(target);
        console.log(`Marked as applied: ${targetName}`);
      } else {
        await runner.removeMigrationRecord(target);
        console.log(`Removed bookkeeping record: ${targetName}`);
      }
    } finally {
      close();
    }
    return;
  }

  if (command === 'migration:run' || command === 'migration:revert') {
    const { driver, executor, close } = await connectCli(config);
    try {
      const runner = new YdbMigrationRunner(
        executor,
        driver,
        undefined,
        tableOptions(config),
      );
      const migrations = await loadMigrationsFromDir(migrationsDir);

      if (command === 'migration:run') {
        const executed = await runner.run(migrations);
        if (!executed.length) {
          console.log('No pending migrations');
        }
        for (const name of executed) {
          console.log(`Applied: ${name}`);
        }
      } else {
        const reverted = await runner.revert(migrations);
        console.log(reverted ? `Reverted: ${reverted}` : 'Nothing to revert');
      }
    } finally {
      close();
    }
    return;
  }

  if (
    command === 'migration:check' ||
    command === 'migration:show' ||
    command === 'migration:status'
  ) {
    // A single read-only verification workflow (#152): states and exit codes
    // are documented in migrations/migration-check.ts. Migrations and the
    // schema are never modified.
    const verdict = await runMigrationVerification({
      command,
      migrationsDir,
      entities: config.entities,
      json: args.json === true,
      ...(config.prefix !== undefined ? { prefix: config.prefix } : {}),
      ...(config.prefix !== undefined
        ? (() => {
            const encryption = encryptionSchemaOptions(config);
            return encryption ? { encryption } : {};
          })()
        : {}),
      io: { stdout: console.log, stderr: console.error },
      connect: () => connectCli(config),
    });
    process.exitCode = migrationStateExitCode(verdict.state);
    return;
  }

  console.error(`Unknown command: ${command}\n`);
  console.log(HELP);
  process.exitCode = 1;
}

function requireName(command: string, name?: string): void {
  if (!name) {
    throw new Error(`${command} requires a name argument`);
  }
}

/**
 * Encryption command dispatch (spec §20, contract L.1): the config supplies the
 * entity set and the envelope configuration; the manager is the scope-owned
 * instance created by `configureEntities`. Read-only commands never issue
 * DML/DDL — that guarantee lives in the manager methods the handlers call.
 */
async function runEncryptionCli(args: CliArgs, command: string): Promise<void> {
  const config = await loadCliConfig(args.config);
  validatePrefixedConfigTables(config);
  const encryption = config.encryption;
  if (encryption === undefined || encryption.mode === undefined) {
    throw new Error(
      `${command} requires an "encryption" configuration with an envelope mode ` +
        '(full, per-tenant or per-entity) in ydb-orm.config.ts.',
    );
  }
  if (encryption.mode === 'legacy') {
    throw new Error(
      `${command} requires an envelope mode (full, per-tenant or per-entity); ` +
        'the configured mode is "legacy" and has no key hierarchy to manage.',
    );
  }

  const entities = (config.entities ??
    []) as unknown as (typeof YdbBaseEntity)[];
  const { driver, executor, close } = await connectCli(config);
  try {
    const prefixOptions = tableOptions(config);
    const scope: YdbOrmScope =
      config.prefix !== undefined
        ? createOrmScope('cli', { prefix: config.prefix })
        : getDefaultOrmScope();
    const syncer = new YdbSchemaSyncer(driver, executor, prefixOptions);
    configureEntities(entities, {
      executor,
      encryption,
      encryptionSchemaInspector: syncer,
      scope,
    });
    const manager = getEncryptionManager(scope);
    const runtime = getAttachedEncryptionRuntime(scope);
    const { jobTableName } = resolveEncryptionTableNames(
      config.encryption,
      config.prefix,
    );
    process.exitCode = await runEncryptionCommand(args, {
      manager,
      io: consoleEncryptionIo,
      runtime,
      executor,
      entities,
      jobTableName,
    });
  } finally {
    close();
  }
}

main();
