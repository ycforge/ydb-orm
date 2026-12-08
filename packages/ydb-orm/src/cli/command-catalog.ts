/**
 * Single source of truth for CLI commands and flags.
 *
 * The encryption command set (spec §20.1, contract L.1) is described here as
 * data: allowed flags, required combinations, confirmation tokens and help
 * text. `args.ts` uses the flag list for strict parsing, `completion.ts`
 * generates shell completion from the same descriptors, and `cli.ts` (WS5)
 * dispatches from the command names and reads the same safety metadata.
 *
 * Deliberately free of encryption runtime imports: only the public table-name
 * constant is used, so the catalog can be loaded by help/completion without
 * initializing a manager, providers or a driver.
 */

import { DEFAULT_ENCRYPTION_JOB_TABLE } from '../encryption/config/ydb-encryption-options.js';
import {
  EXIT_ENCRYPTION_CONFLICT,
  EXIT_ENCRYPTION_ERROR,
  EXIT_ENCRYPTION_PENDING_JOB,
  EXIT_ENCRYPTION_UNSAFE,
  EXIT_ENCRYPTION_VERIFICATION,
} from './exit-codes.js';

/** Every long (and the short `-h`) flag the CLI parser knows about. */
export type CliFlagName =
  | '--config'
  | '--dir'
  | '--output'
  | '--json'
  | '--as-applied'
  | '--as-reverted'
  | '--verbose'
  | '--help'
  | '-h'
  | '--keyspace'
  | '--tenant'
  | '--tenants-file'
  | '--entity'
  | '--pk'
  | '--job'
  | '--strategy'
  | '--batch-size'
  | '--dry-run'
  | '--rewrap-provider'
  | '--force'
  | '--confirm'
  | '--from-entity'
  | '--from-tenant'
  | '--to-tenant'
  | '--tek-version'
  | '--tek-id'
  | '--state';

/** Flag descriptor used by parsing, completion and help. */
export interface CliFlagDescriptor {
  name: CliFlagName;
  kind: 'value' | 'boolean';
  /** Placeholder shown in help (value flags only). */
  valueName?: string;
  /** Short description used by shell completion and the help option list. */
  description: string;
  /** Russian help line. */
  help: string;
  /** Completion hint: value names a file or a directory. */
  pathKind?: 'file' | 'directory';
}

/**
 * All known flags, in a deterministic order: existing migration/entity flags
 * first, then the encryption additions from contract L.2. `--tek-version`,
 * `--tek-id` and `--state` are required by command table L.1 but were omitted
 * from the L.2 list; they are registered here explicitly.
 */
export const CLI_FLAG_SPECS: readonly CliFlagDescriptor[] = [
  {
    name: '--config',
    kind: 'value',
    valueName: 'path',
    description: 'Path to CLI config',
    help: 'Путь к конфигу ydb-orm.config.{ts,mts,mjs,js}; ищется в CWD и выше',
    pathKind: 'file',
  },
  {
    name: '--dir',
    kind: 'value',
    valueName: 'path',
    description: 'Migrations/entities directory',
    help: 'Директория миграций (по умолчанию ./migrations) или сущностей',
    pathKind: 'directory',
  },
  {
    name: '--output',
    kind: 'value',
    valueName: 'file',
    description: 'Output file (diagram/escrow)',
    help: 'Файл вывода (ER-диаграмма или escrow-файл); не перезаписывается',
    pathKind: 'file',
  },
  {
    name: '--json',
    kind: 'boolean',
    description: 'JSON output',
    help: 'Машиночитаемый отчёт целиком в stdout (диагностика — в stderr)',
  },
  {
    name: '--as-applied',
    kind: 'boolean',
    description: 'Repair: mark migration as applied',
    help: 'migration:repair: пометить миграцию применённой вручную',
  },
  {
    name: '--as-reverted',
    kind: 'boolean',
    description: 'Repair: remove bookkeeping record',
    help: 'migration:repair: удалить запись учёта после ручного отката',
  },
  {
    name: '--verbose',
    kind: 'boolean',
    description: 'Full error stack and cause chain',
    help: 'Полный стек ошибки и цепочка cause при сбое',
  },
  {
    name: '--keyspace',
    kind: 'value',
    valueName: 'name',
    description: 'Keyspace name',
    help: 'Имя keyspace (tenant descriptor), например public',
  },
  {
    name: '--tenant',
    kind: 'value',
    valueName: 'json',
    description: 'Tenant identity JSON',
    help: 'Идентичность tenant-а: {"name":string,"primaryKeyValue":"pk:v1-..."}',
  },
  {
    name: '--tenants-file',
    kind: 'value',
    valueName: 'path',
    description: 'JSONL file with tenant identities',
    help:
      'UTF-8 JSON Lines: по одной идентичности tenant-а на строку ' +
      '(строка ≤ 64 КиБ, поток ≤ 100000 записей)',
    pathKind: 'file',
  },
  {
    name: '--entity',
    kind: 'value',
    valueName: 'name',
    description: 'Entity name',
    help: 'Имя сущности (entity name)',
  },
  {
    name: '--pk',
    kind: 'value',
    valueName: 'json',
    description: 'Canonical pk:v1 JSON tuple',
    help: 'Канонический полный PK: ["pk:v1",[["column","Type","value"],...]]',
  },
  {
    name: '--job',
    kind: 'value',
    valueName: 'id',
    description: 'Encryption job id',
    help: 'Идентификатор job-а шифрования',
  },
  {
    name: '--strategy',
    kind: 'value',
    valueName: 'strategy',
    description: 'rewrap-eek | reencrypt-data',
    help: 'Стратегия ротации: rewrap-eek (без перешифрования данных) или reencrypt-data',
  },
  {
    name: '--batch-size',
    kind: 'value',
    valueName: 'n',
    description: 'Batch size (1..10000)',
    help: 'Размер батча job-а, целое 1..10000',
  },
  {
    name: '--dry-run',
    kind: 'boolean',
    description: 'Print the plan without DML/DDL',
    help: 'Только чтение и проверки: напечатать план, ничего не менять',
  },
  {
    name: '--rewrap-provider',
    kind: 'value',
    valueName: 'provider-id',
    description: 'Archival rewrap provider id',
    help: 'Provider id для archival rewrap выведенных EEK',
  },
  {
    name: '--force',
    kind: 'boolean',
    description: 'Force an irreversible operation',
    help: 'Подтвердить принудительное необратимое действие',
  },
  {
    name: '--confirm',
    kind: 'value',
    valueName: 'token',
    description: 'Exact operation confirmation token',
    help: 'Точный токен подтверждения операции (см. help команды)',
  },
  {
    name: '--from-entity',
    kind: 'value',
    valueName: 'name',
    description: 'Discover tenants from one entity table',
    help: 'Best-effort перечисление tenant-ов по FK одной зависимой таблицы',
  },
  {
    name: '--from-tenant',
    kind: 'value',
    valueName: 'json',
    description: 'Source tenant identity JSON',
    help: 'Исходная идентичность tenant-а для tenant:move',
  },
  {
    name: '--to-tenant',
    kind: 'value',
    valueName: 'json',
    description: 'Target tenant identity JSON',
    help: 'Целевая идентичность tenant-а для tenant:move',
  },
  {
    name: '--tek-version',
    kind: 'value',
    valueName: 'n',
    description: 'TEK version (positive integer)',
    help: 'Версия TEK (положительное целое)',
  },
  {
    name: '--tek-id',
    kind: 'value',
    valueName: 'id',
    description: 'TEK family id (default: current)',
    help: 'Идентификатор семейства TEK (по умолчанию — текущее)',
  },
  {
    name: '--state',
    kind: 'value',
    valueName: 'state',
    description: 'Job state filter',
    help: 'Фильтр job-ов по состоянию: pending|running|completed|failed',
  },
  {
    name: '--help',
    kind: 'boolean',
    description: 'Show help',
    help: 'Показать справку',
  },
  {
    name: '-h',
    kind: 'boolean',
    description: 'Show help',
    help: 'Показать справку',
  },
];

/** Flag names in catalog order (completion excludes help aliases). */
export const CLI_FLAG_NAMES: readonly CliFlagName[] = CLI_FLAG_SPECS.map(
  (flag) => flag.name,
);

/** Flags available for shell completion, including both help aliases. */
export const COMPLETION_FLAG_NAMES: readonly CliFlagName[] = CLI_FLAG_NAMES;

/** Flags accepted by legacy (non-encryption) commands. */
export const LEGACY_COMMAND_FLAGS: readonly CliFlagName[] = [
  '--config',
  '--dir',
  '--output',
  '--json',
  '--as-applied',
  '--as-reverted',
  '--verbose',
  '--help',
  '-h',
];

const LEGACY_COMMAND_FLAG_SET = new Set<string>(LEGACY_COMMAND_FLAGS);

/** Flags that only encryption commands may use. */
export const ENCRYPTION_ONLY_FLAGS: readonly CliFlagName[] =
  CLI_FLAG_NAMES.filter((name) => !LEGACY_COMMAND_FLAG_SET.has(name));

const ENCRYPTION_ONLY_FLAG_SET = new Set<string>(ENCRYPTION_ONLY_FLAGS);

/** Whether the flag is restricted to encryption commands. */
export function isEncryptionOnlyFlag(name: string): boolean {
  return ENCRYPTION_ONLY_FLAG_SET.has(name);
}

/** Flags accepted by every command, regardless of its own table row. */
export const GLOBAL_COMMAND_FLAGS: readonly CliFlagName[] = [
  '--config',
  '--json',
  '--verbose',
  '--help',
  '-h',
];

/** Look up a flag descriptor by its exact name. */
export function getCliFlag(name: string): CliFlagDescriptor | undefined {
  return CLI_FLAG_SPECS.find((flag) => flag.name === name);
}

/** Exit codes documented for encryption commands (spec §20.5, contract L.5). */
export type EncryptionExitCode =
  | typeof EXIT_ENCRYPTION_ERROR
  | typeof EXIT_ENCRYPTION_VERIFICATION
  | typeof EXIT_ENCRYPTION_PENDING_JOB
  | typeof EXIT_ENCRYPTION_CONFLICT
  | typeof EXIT_ENCRYPTION_UNSAFE;

/** Side effects an encryption command may perform. */
export type EncryptionCommandWrites = 'none' | 'ddl' | 'data' | 'irreversible';

/** Confirmation-token contract of a destructive command (contract L.4). */
export interface CommandConfirmationDescriptor {
  flag: '--confirm';
  kind: 'destroy' | 'reset-leases';
  /** Exact token shape with `<placeholder>` parts. */
  format: string;
  /** Default token when the operation has no variable parts. */
  defaultToken?: string;
}

/** Descriptor of one encryption CLI command. */
export interface EncryptionCommandDescriptor {
  name: string;
  /** English one-liner for shell completion. */
  summary: string;
  /** Usage line without the `ydb-orm` prefix. */
  usage: string;
  /** Russian detailed help. */
  help: string;
  /** Flags specific to this command; global flags are added automatically. */
  flags: readonly CliFlagName[];
  /** Flags that must be present. */
  required: readonly CliFlagName[];
  /**
   * Groups of flags where at least one group must be fully present. A group
   * with two entries requires both flags; `tenant:move` uses this for
   * `--from-tenant --to-tenant` versus `--tenants-file`.
   */
  requiredAnyOf?: readonly (readonly CliFlagName[])[];
  /** Pairwise mutually exclusive flags. */
  conflicts?: readonly (readonly [CliFlagName, CliFlagName])[];
  confirmation?: CommandConfirmationDescriptor;
  /** True when the command issues no DML/DDL at all. */
  readOnly: boolean;
  writes: EncryptionCommandWrites;
  /** Documented exit codes (0 is implicit). */
  exitCodes: readonly EncryptionExitCode[];
  /** Manager method WS5 dispatch calls (informational handoff). */
  managerMethod: string;
  examples?: readonly string[];
}

/** Exact destroy confirmation token format (contract L.4). */
export const DESTROY_CONFIRMATION_FORMAT =
  'destroy:<keyspace>:<tekId>:<version>';

/** Default reset-leases confirmation token (contract L.4). */
export const RESET_LEASES_CONFIRMATION_DEFAULT = `reset:${DEFAULT_ENCRYPTION_JOB_TABLE}`;

/** Valid single-component `pk:v1` tuple used by copyable CLI examples. */
export const EXAMPLE_PK_TUPLE =
  '["pk:v1",[["id","Uuid","550e8400-e29b-41d4-a716-446655440000"]]]';

/** Valid canonical tenant identity accepted by `--tenant`. */
export const EXAMPLE_TENANT_IDENTITY_JSON = JSON.stringify({
  name: 'acme',
  primaryKeyValue: EXAMPLE_PK_TUPLE,
});

/**
 * The 13 encryption commands from spec §20.1 / contract L.1, in table order.
 */
export const ENCRYPTION_COMMANDS: readonly EncryptionCommandDescriptor[] = [
  {
    name: 'encryption:init',
    summary: 'Ensure key/job tables and required physical schema',
    usage: 'encryption:init [--dry-run]',
    help:
      'Создать недостающие служебные таблицы ключей, job-таблицу и audit-таблицу ' +
      'и проверить обязательные колонки зарегистрированных сущностей. ' +
      'С --dry-run печатает план DDL и ничего не выполняет.',
    flags: ['--dry-run'],
    required: [],
    readOnly: false,
    writes: 'ddl',
    exitCodes: [EXIT_ENCRYPTION_ERROR],
    managerMethod: 'init({ dryRun })',
    examples: ['ydb-orm encryption:init --dry-run'],
  },
  {
    name: 'encryption:status',
    summary: 'Report keys, pointers, providers and jobs (read-only)',
    usage:
      'encryption:status [--keyspace <name>] [--entity <name>] [--job <id>] [--state <state>] [--json]',
    help:
      'Показать версии TEK/EEK/MEK, текущие указатели, provider id, состояние ' +
      'job-ов и счётчики миграций. Команда только читает БД: ни DML, ни DDL; ' +
      'plaintext и ключевой материал не выводятся.',
    flags: ['--keyspace', '--entity', '--job', '--state', '--json'],
    required: [],
    readOnly: true,
    writes: 'none',
    exitCodes: [EXIT_ENCRYPTION_ERROR],
    managerMethod: 'status(...)',
    examples: ['ydb-orm encryption:status --keyspace public --json'],
  },
  {
    name: 'encryption:verify',
    summary: 'Unwrap/decrypt rows and report issues (read-only)',
    usage:
      'encryption:verify [--entity <name>] [--keyspace <name>] [--job <id>] [--batch-size <n>] [--json]',
    help:
      'Проверить распаковку и расшифровку всех или выбранных строк без вывода ' +
      'plaintext. Найденные проблемы (повреждённый envelope, отсутствующий или ' +
      'отключённый ключ, ошибка provider-а) дают exit 2.',
    flags: ['--entity', '--keyspace', '--job', '--batch-size', '--json'],
    required: [],
    readOnly: true,
    writes: 'none',
    exitCodes: [EXIT_ENCRYPTION_ERROR, EXIT_ENCRYPTION_VERIFICATION],
    managerMethod: 'verify(...)',
    examples: ['ydb-orm encryption:verify --entity order --json'],
  },
  {
    name: 'encryption:tek:create',
    summary: 'Create missing TEKs for explicit or discovered tenants',
    usage:
      'encryption:tek:create --keyspace <name> ' +
      '[--tenant <json> | --tenants-file <path> | --from-entity <name>] [--dry-run]',
    help:
      'Создать недостающие TEK для явных local/external tenant-ов или для ' +
      'local tenant-ов, обнаруженных по зарегистрированным таблицам (по ' +
      'умолчанию). Для local tenant-а бизнес-строка должна существовать: ' +
      'команда не создаёт её. --from-entity — best-effort перечисление ' +
      'tenant-ов по FK одной зависимой таблицы; набор заведомо неполный и ' +
      'пригоден только для external tenant-ов. С --dry-run команда только ' +
      'читает источники и печатает план, не создавая job.',
    flags: [
      '--keyspace',
      '--tenant',
      '--tenants-file',
      '--from-entity',
      '--dry-run',
    ],
    required: ['--keyspace'],
    conflicts: [
      ['--tenant', '--tenants-file'],
      ['--tenant', '--from-entity'],
      ['--tenants-file', '--from-entity'],
    ],
    readOnly: false,
    writes: 'data',
    exitCodes: [
      EXIT_ENCRYPTION_ERROR,
      EXIT_ENCRYPTION_PENDING_JOB,
      EXIT_ENCRYPTION_CONFLICT,
    ],
    managerMethod: 'createMissingTek',
    examples: [
      'ydb-orm encryption:tek:create --keyspace public',
      'ydb-orm encryption:tek:create --keyspace ext --tenants-file ./tenants.jsonl',
    ],
  },
  {
    name: 'encryption:tek:rotate',
    summary: 'Create/run a TEK rotation job',
    usage:
      'encryption:tek:rotate --keyspace <name> --tenant <json> ' +
      '--strategy <rewrap-eek|reencrypt-data> [--batch-size <n>] ' +
      '[--output <path>] [--rewrap-provider <id>] [--dry-run]',
    help:
      'Создать job ротации TEK для одного tenant-а и выполнить его (если не ' +
      'задан только план). rewrap-eek перевыпускает EEK без перешифрования ' +
      'данных, reencrypt-data перешифровывает данные. --output — escrow-файл ' +
      'для выведенных EEK, --rewrap-provider — archival provider.',
    flags: [
      '--keyspace',
      '--tenant',
      '--strategy',
      '--batch-size',
      '--output',
      '--rewrap-provider',
      '--dry-run',
    ],
    required: ['--keyspace', '--tenant', '--strategy'],
    readOnly: false,
    writes: 'data',
    exitCodes: [
      EXIT_ENCRYPTION_ERROR,
      EXIT_ENCRYPTION_VERIFICATION,
      EXIT_ENCRYPTION_PENDING_JOB,
      EXIT_ENCRYPTION_CONFLICT,
    ],
    managerMethod: 'rotateTek',
    examples: [
      `ydb-orm encryption:tek:rotate --keyspace public --tenant '${EXAMPLE_TENANT_IDENTITY_JSON}' --strategy rewrap-eek`,
    ],
  },
  {
    name: 'encryption:job:run',
    summary: 'Run or resume an encryption job by id',
    usage:
      'encryption:job:run --job <id> ' +
      '[--tenants-file <path> | --from-entity <name>] [--dry-run]',
    help:
      'Запустить или продолжить job по идентификатору. Повторный запуск ' +
      'возобновляет job с чекпоинта; завершённый job ничего не делает. ' +
      'Стриминговый job createMissingTek нельзя возобновить без источника ' +
      'tenant-ов: передайте тот же --tenants-file или --from-entity, что и ' +
      'при создании, — команда перепривяжется к job-у (reattach) по ' +
      'стабильному sourceId. Для остальных типов job-ов эти флаги отклоняются.',
    flags: ['--job', '--tenants-file', '--from-entity', '--dry-run'],
    required: ['--job'],
    conflicts: [['--tenants-file', '--from-entity']],
    readOnly: false,
    writes: 'data',
    exitCodes: [
      EXIT_ENCRYPTION_ERROR,
      EXIT_ENCRYPTION_VERIFICATION,
      EXIT_ENCRYPTION_PENDING_JOB,
      EXIT_ENCRYPTION_CONFLICT,
    ],
    managerMethod: 'handle.run()',
    examples: ['ydb-orm encryption:job:run --job 0f5c...'],
  },
  {
    name: 'encryption:mek:rewrap',
    summary: 'Create/run a MEK rewrap job',
    usage:
      'encryption:mek:rewrap [--keyspace <name>] [--entity <name>] [--batch-size <n>] [--dry-run]',
    help:
      'Перевыпустить TEK-строки и per-entity EEK под новый MEK. Старые MEK ' +
      'должны оставаться доступны до полного завершения job-а.',
    flags: ['--keyspace', '--entity', '--batch-size', '--dry-run'],
    required: [],
    readOnly: false,
    writes: 'data',
    exitCodes: [
      EXIT_ENCRYPTION_ERROR,
      EXIT_ENCRYPTION_VERIFICATION,
      EXIT_ENCRYPTION_PENDING_JOB,
      EXIT_ENCRYPTION_CONFLICT,
    ],
    managerMethod: 'rewrapMek',
    examples: ['ydb-orm encryption:mek:rewrap --keyspace public'],
  },
  {
    name: 'encryption:eek:rotate',
    summary: 'Rotate the EEK of one entity PK',
    usage:
      'encryption:eek:rotate --entity <name> --pk <canonical-json> [--output <path>] [--rewrap-provider <id>] [--dry-run]',
    help:
      'Ротировать EEK для одной строки (полный PK) с опциональным escrow-файлом. ' +
      'Полевой ciphertext не меняется при перевыпуске EEK.',
    flags: ['--entity', '--pk', '--output', '--rewrap-provider', '--dry-run'],
    required: ['--entity', '--pk'],
    readOnly: false,
    writes: 'data',
    exitCodes: [
      EXIT_ENCRYPTION_ERROR,
      EXIT_ENCRYPTION_VERIFICATION,
      EXIT_ENCRYPTION_PENDING_JOB,
      EXIT_ENCRYPTION_CONFLICT,
    ],
    managerMethod: 'rotateEek',
    examples: [
      `ydb-orm encryption:eek:rotate --entity order --pk '${EXAMPLE_PK_TUPLE}' --output ./eek.jsonl`,
    ],
  },
  {
    name: 'encryption:tenant:move',
    summary: 'Create/run an explicit bulk tenant-move job',
    usage:
      'encryption:tenant:move --entity <name> ' +
      '(--from-tenant <json> --to-tenant <json> | --tenants-file <path>) ' +
      '[--batch-size <n>] [--dry-run]',
    help:
      'Создать и выполнить явный bulk-перенос tenant-а для одной сущности. ' +
      'Пары задаются флагами --from-tenant/--to-tenant или JSONL-файлом ' +
      'вида {"from":{...},"to":{...}} (по одной паре на строку).',
    flags: [
      '--entity',
      '--from-tenant',
      '--to-tenant',
      '--tenants-file',
      '--batch-size',
      '--dry-run',
    ],
    required: ['--entity'],
    requiredAnyOf: [['--from-tenant', '--to-tenant'], ['--tenants-file']],
    conflicts: [
      ['--from-tenant', '--tenants-file'],
      ['--to-tenant', '--tenants-file'],
    ],
    readOnly: false,
    writes: 'data',
    exitCodes: [
      EXIT_ENCRYPTION_ERROR,
      EXIT_ENCRYPTION_VERIFICATION,
      EXIT_ENCRYPTION_PENDING_JOB,
      EXIT_ENCRYPTION_CONFLICT,
    ],
    managerMethod: 'moveTenant',
    examples: [
      'ydb-orm encryption:tenant:move --entity order --tenants-file ./moves.jsonl',
    ],
  },
  {
    name: 'encryption:tek:disable',
    summary: 'Disable one TEK version',
    usage:
      'encryption:tek:disable --keyspace <name> --tenant <json> --tek-version <n> [--tek-id <id>] [--dry-run]',
    help:
      'Отключить одну версию TEK. Отключение текущей версии не продвигает ' +
      'новую автоматически: для записи потребуется ротация.',
    flags: ['--keyspace', '--tenant', '--tek-version', '--tek-id', '--dry-run'],
    required: ['--keyspace', '--tenant', '--tek-version'],
    readOnly: false,
    writes: 'data',
    exitCodes: [EXIT_ENCRYPTION_ERROR],
    managerMethod: 'disableTek',
    examples: [
      `ydb-orm encryption:tek:disable --keyspace public --tenant '${EXAMPLE_TENANT_IDENTITY_JSON}' --tek-version 2`,
    ],
  },
  {
    name: 'encryption:tek:enable',
    summary: 'Re-enable one TEK version without promoting it',
    usage:
      'encryption:tek:enable --keyspace <name> --tenant <json> --tek-version <n> [--tek-id <id>] [--dry-run]',
    help:
      'Снова включить версию TEK. Версия не становится текущей: текущий ' +
      'указатель не меняется.',
    flags: ['--keyspace', '--tenant', '--tek-version', '--tek-id', '--dry-run'],
    required: ['--keyspace', '--tenant', '--tek-version'],
    readOnly: false,
    writes: 'data',
    exitCodes: [EXIT_ENCRYPTION_ERROR],
    managerMethod: 'enableTek',
    examples: [
      `ydb-orm encryption:tek:enable --keyspace public --tenant '${EXAMPLE_TENANT_IDENTITY_JSON}' --tek-version 2`,
    ],
  },
  {
    name: 'encryption:tek:destroy',
    summary: 'Guarded irreversible destruction of a TEK version',
    usage:
      'encryption:tek:destroy --keyspace <name> --tenant <json> ' +
      '--tek-version <n> [--tek-id <id>] --force ' +
      `--confirm ${DESTROY_CONFIRMATION_FORMAT}`,
    help:
      'Необратимо уничтожить отключённую нетекущую версию TEK. Требует ' +
      'полного bounded-сканирования зарегистрированных зависимых таблиц, ' +
      'отсутствия незавершённых job-ов, флага --force и точного токена ' +
      `--confirm ${DESTROY_CONFIRMATION_FORMAT}. Строки, записанные сырым SQL, ` +
      'и незарегистрированные таблицы вне доказательства. Нарушение условий — exit 5.',
    flags: [
      '--keyspace',
      '--tenant',
      '--tek-version',
      '--tek-id',
      '--force',
      '--confirm',
      '--dry-run',
    ],
    required: [
      '--keyspace',
      '--tenant',
      '--tek-version',
      '--force',
      '--confirm',
    ],
    confirmation: {
      flag: '--confirm',
      kind: 'destroy',
      format: DESTROY_CONFIRMATION_FORMAT,
    },
    readOnly: false,
    writes: 'irreversible',
    exitCodes: [EXIT_ENCRYPTION_ERROR, EXIT_ENCRYPTION_UNSAFE],
    managerMethod: 'destroyTek',
    examples: [
      `ydb-orm encryption:tek:destroy --keyspace public --tenant '${EXAMPLE_TENANT_IDENTITY_JSON}' --tek-version 2 --force --confirm destroy:public:tek-1:2`,
    ],
  },
  {
    name: 'encryption:job:reset-leases',
    summary: 'Clear restored job lease owners preserving fencing tokens',
    usage: `encryption:job:reset-leases --confirm ${RESET_LEASES_CONFIRMATION_DEFAULT}`,
    help:
      'Сбросить lease_owner и lease_expires_at у всех job-ов после восстановления ' +
      'из бэкапа, сохранив fencing_token. Требует подтверждения, что все ' +
      'worker-ы остановлены, и точного токена ' +
      `--confirm ${RESET_LEASES_CONFIRMATION_DEFAULT} ` +
      '(для нестандартной job-таблицы — reset:<job-table>).',
    flags: ['--confirm', '--dry-run'],
    required: ['--confirm'],
    confirmation: {
      flag: '--confirm',
      kind: 'reset-leases',
      format: 'reset:<jobTableName>',
      defaultToken: RESET_LEASES_CONFIRMATION_DEFAULT,
    },
    readOnly: false,
    writes: 'data',
    exitCodes: [EXIT_ENCRYPTION_ERROR, EXIT_ENCRYPTION_CONFLICT],
    managerMethod: 'resetJobLeasesAfterRestore({ workersStopped: true })',
    examples: [
      `ydb-orm encryption:job:reset-leases --confirm ${RESET_LEASES_CONFIRMATION_DEFAULT}`,
    ],
  },
];

/** Exact `--confirm` value expected by `encryption:tek:destroy` (L.4). */
export function buildDestroyConfirmationToken(input: {
  keyspace: string;
  tekId: string;
  version: string;
}): string {
  return `destroy:${input.keyspace}:${input.tekId}:${input.version}`;
}

/** Exact `--confirm` value expected by `encryption:job:reset-leases` (L.4). */
export function buildResetLeasesConfirmationToken(
  jobTable: string = DEFAULT_ENCRYPTION_JOB_TABLE,
): string {
  return `reset:${jobTable}`;
}

/** Constant-time-free exact comparison helper for confirmation tokens. */
export function confirmationTokenMatches(
  provided: string | undefined,
  expected: string,
): boolean {
  return provided !== undefined && provided === expected;
}

const ENCRYPTION_COMMAND_NAMES_SET = new Set(
  ENCRYPTION_COMMANDS.map((command) => command.name),
);

/** All encryption command names in table order. */
export const ENCRYPTION_COMMAND_NAMES: readonly string[] =
  ENCRYPTION_COMMANDS.map((command) => command.name);

/** Whether the name belongs to the encryption command set. */
export function isEncryptionCommand(name: string | undefined): boolean {
  return name !== undefined && ENCRYPTION_COMMAND_NAMES_SET.has(name);
}

/** Look up an encryption command descriptor by exact name. */
export function findEncryptionCommand(
  name: string | undefined,
): EncryptionCommandDescriptor | undefined {
  return name === undefined
    ? undefined
    : ENCRYPTION_COMMANDS.find((command) => command.name === name);
}

/** Issue kinds reported by catalog-based combination validation. */
export type CommandFlagIssueKind =
  | 'unsupported-flag'
  | 'missing-flag'
  | 'conflicting-flags'
  | 'missing-required-group';

/** One invalid flag combination (deterministic, catalog order). */
export interface CommandFlagIssue {
  kind: CommandFlagIssueKind;
  flags: readonly string[];
  message: string;
}

function describeGroup(group: readonly string[]): string {
  return group.length === 1
    ? group[0]
    : `${group.slice(0, -1).join(', ')} and ${group[group.length - 1]}`;
}

/**
 * Validates flag combinations against the catalog for an encryption command.
 *
 * Returns all issues in deterministic order: unsupported flags (input order),
 * conflicts and missing required flags (descriptor order). Non-encryption
 * commands are not validated here and yield an empty list.
 */
export function validateCommandFlags(
  commandName: string,
  presentFlags: readonly string[],
): CommandFlagIssue[] {
  const command = findEncryptionCommand(commandName);
  if (!command) return [];

  const issues: CommandFlagIssue[] = [];
  const present = new Set(presentFlags);
  const allowed = new Set<string>([...command.flags, ...GLOBAL_COMMAND_FLAGS]);

  for (const flag of presentFlags) {
    if (!allowed.has(flag)) {
      issues.push({
        kind: 'unsupported-flag',
        flags: [flag],
        message: `Option ${flag} is not supported by ${command.name}.`,
      });
    }
  }

  for (const [left, right] of command.conflicts ?? []) {
    if (present.has(left) && present.has(right)) {
      issues.push({
        kind: 'conflicting-flags',
        flags: [left, right],
        message:
          `Options ${left} and ${right} cannot be used together ` +
          `for ${command.name}.`,
      });
    }
  }

  for (const flag of command.required) {
    if (!present.has(flag)) {
      issues.push({
        kind: 'missing-flag',
        flags: [flag],
        message: `Missing required option ${flag} for ${command.name}.`,
      });
    }
  }

  if (command.requiredAnyOf?.length) {
    const satisfied = command.requiredAnyOf.some((group) =>
      group.every((flag) => present.has(flag)),
    );
    if (!satisfied) {
      const groups = command.requiredAnyOf
        .map((group) => describeGroup(group))
        .join(' or ');
      issues.push({
        kind: 'missing-required-group',
        flags: command.requiredAnyOf.flat(),
        message: `${command.name} requires ${groups}.`,
      });
    }
  }

  return issues;
}

/** Flags (including globals) accepted by one encryption command. */
export function encryptionCommandFlags(
  command: EncryptionCommandDescriptor,
): readonly string[] {
  return [...command.flags, ...GLOBAL_COMMAND_FLAGS];
}

/**
 * Russian help block for the main `ydb-orm --help` output.
 * Deterministic: table order, no dynamic values.
 */
export function renderEncryptionHelp(): string {
  const lines: string[] = ['Шифрование (envelope encryption, spec §20):'];
  for (const command of ENCRYPTION_COMMANDS) {
    lines.push(`  ydb-orm ${command.usage}`);
    lines.push(`      ${command.help}`);
    lines.push('');
  }
  lines.push(
    'Exit-коды команд шифрования:',
    '  0  успех; проверка чистая',
    '  1  ошибка использования, конфигурации, provider-а или неожиданный сбой',
    '  2  ошибка проверки/расшифровки или расхождение схемы',
    '  3  незавершённый/возобновляемый/прерванный job',
    '  4  конфликт lease/fencing/конкурентности/состояния ключа',
    '  5  небезопасное уничтожение, живые ссылки на ключ или сработавший guard',
  );
  return lines.join('\n');
}

/** Russian help for one encryption command. */
export function renderEncryptionCommandHelp(commandName: string): string {
  const command = findEncryptionCommand(commandName);
  if (!command) {
    throw new Error(`Unknown encryption command: ${commandName || '(none)'}`);
  }

  const lines: string[] = [
    `ydb-orm ${command.usage}`,
    '',
    command.help,
    '',
    'Опции:',
  ];
  for (const flagName of encryptionCommandFlags(command)) {
    const flag = getCliFlag(flagName);
    if (!flag) continue;
    const shown =
      flag.kind === 'value'
        ? `${flag.name} <${flag.valueName ?? 'value'}>`
        : flag.name;
    lines.push(`  ${shown.padEnd(30)} ${flag.help}`);
  }
  if (command.confirmation) {
    lines.push('', `Подтверждение: --confirm ${command.confirmation.format}`);
  }
  if (command.examples?.length) {
    lines.push('', 'Пример:');
    for (const example of command.examples) {
      lines.push(`  ${example}`);
    }
  }
  return lines.join('\n');
}
