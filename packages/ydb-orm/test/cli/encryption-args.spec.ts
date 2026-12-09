import { describe, expect, it } from '@jest/globals';
import {
  BATCH_SIZE_MAX,
  BATCH_SIZE_MIN,
  CLI_JOB_STATES,
  CliArgsError,
  ENCRYPTION_STRATEGIES,
  flagsOfArgs,
  parseArgs,
  validateParsedArgs,
} from '../../src/cli/args.js';
import {
  CLI_FLAG_NAMES,
  DESTROY_CONFIRMATION_FORMAT,
  ENCRYPTION_COMMANDS,
  ENCRYPTION_COMMAND_NAMES,
  ENCRYPTION_ONLY_FLAGS,
  EXAMPLE_PK_TUPLE,
  EXAMPLE_TENANT_IDENTITY_JSON,
  LEGACY_COMMAND_FLAGS,
  RESET_LEASES_CONFIRMATION_DEFAULT,
  buildDestroyConfirmationToken,
  buildResetLeasesConfirmationToken,
  confirmationTokenMatches,
  findEncryptionCommand,
  getCliFlag,
  renderEncryptionCommandHelp,
  renderEncryptionHelp,
  validateCommandFlags,
} from '../../src/cli/command-catalog.js';
import {
  EXIT_ENCRYPTION_CONFLICT,
  EXIT_ENCRYPTION_ERROR,
  EXIT_ENCRYPTION_PENDING_JOB,
  EXIT_ENCRYPTION_UNSAFE,
  EXIT_ENCRYPTION_VERIFICATION,
  encryptionExitCodeForErrorCode,
  encryptionExitCodeOf,
  exitCodeOf,
} from '../../src/cli/exit-codes.js';
import { YdbEncryptionError } from '../../src/encryption/errors.js';

const PK_TUPLE =
  '["pk:v1",[["id","Uuid","550e8400-e29b-41d4-a716-446655440000"]]]';
const PK_TUPLE_SPACED =
  '[ "pk:v1" , [ [ "id" , "Uuid" , "550e8400-e29b-41d4-a716-446655440000" ] ] ]';

const TENANT = `{"name":"acme","primaryKeyValue":${JSON.stringify(PK_TUPLE)}}`;
const TENANT_B = `{"name":"globex","primaryKeyValue":${JSON.stringify(PK_TUPLE)}}`;

describe('parseArgs — encryption flags (contract L.2)', () => {
  it('parses every value flag (space-separated form)', () => {
    const args = parseArgs([
      '--keyspace',
      'public',
      '--tenants-file',
      './tenants.jsonl',
      '--entity',
      'order',
      '--job',
      'job-1',
      '--strategy',
      'reencrypt-data',
      '--batch-size',
      '250',
      '--output',
      './eek.jsonl',
      '--rewrap-provider',
      'kms.local',
      '--confirm',
      'destroy:public:tek-1:2',
      '--config',
      'custom.config.ts',
      '--from-entity',
      'order',
      '--from-tenant',
      TENANT,
      '--to-tenant',
      TENANT_B,
      '--tenant',
      TENANT,
      '--pk',
      PK_TUPLE,
      '--tek-version',
      '2',
      '--tek-id',
      'tek-1',
      '--state',
      'running',
    ]);

    expect(args).toMatchObject({
      keyspace: 'public',
      tenantsFile: './tenants.jsonl',
      entity: 'order',
      job: 'job-1',
      strategy: 'reencrypt-data',
      batchSize: 250,
      output: './eek.jsonl',
      rewrapProvider: 'kms.local',
      confirm: 'destroy:public:tek-1:2',
      config: 'custom.config.ts',
      fromEntity: 'order',
      tekVersion: '2',
      tekId: 'tek-1',
      state: 'running',
    });
    expect(args.tenant).toEqual({
      name: 'acme',
      primaryKeyValue: PK_TUPLE,
    });
    expect(args.fromTenant?.name).toBe('acme');
    expect(args.toTenant?.name).toBe('globex');
    expect(args.pk).toBe(PK_TUPLE);
  });

  it.each([
    ['--keyspace=public', 'keyspace', 'public'],
    ['--tenants-file=./t.jsonl', 'tenantsFile', './t.jsonl'],
    ['--entity=order', 'entity', 'order'],
    ['--job=job-1', 'job', 'job-1'],
    ['--strategy=rewrap-eek', 'strategy', 'rewrap-eek'],
    ['--batch-size=10000', 'batchSize', 10000],
    ['--output=./out.jsonl', 'output', './out.jsonl'],
    ['--rewrap-provider=kms.local', 'rewrapProvider', 'kms.local'],
    [
      '--confirm=reset:ydb_encryption_jobs',
      'confirm',
      'reset:ydb_encryption_jobs',
    ],
    ['--config=custom.ts', 'config', 'custom.ts'],
    ['--from-entity=order', 'fromEntity', 'order'],
    ['--tek-version=3', 'tekVersion', '3'],
    ['--tek-id=tek-9', 'tekId', 'tek-9'],
    ['--state=completed', 'state', 'completed'],
  ])('supports inline syntax %s', (token, key, expected) => {
    const args = parseArgs([token]);
    expect(args[key as keyof typeof args]).toBe(expected);
  });

  it('parses canonical JSON flags inline and normalizes pk:v1', () => {
    const args = parseArgs([
      `--tenant=${TENANT}`,
      `--from-tenant=${TENANT}`,
      `--to-tenant=${TENANT_B}`,
      `--pk=${PK_TUPLE_SPACED}`,
    ]);

    expect(args.tenant?.name).toBe('acme');
    expect(args.fromTenant?.name).toBe('acme');
    expect(args.toTenant?.name).toBe('globex');
    // Canonical form is restored: no insignificant whitespace remains.
    expect(args.pk).toBe(PK_TUPLE);
  });

  it('parses boolean encryption flags with arity 0', () => {
    const args = parseArgs(['--dry-run', '--force', '--json', '--verbose']);

    expect(args.dryRun).toBe(true);
    expect(args.force).toBe(true);
    expect(args.json).toBe(true);
    expect(args.verbose).toBe(true);
  });

  it('keeps unknown flags as errors', () => {
    expect(() => parseArgs(['--nope', 'x'])).toThrow(/Unknown option: --nope/);
    expect(() => parseArgs(['encryption:status', '--nope'])).toThrow(
      /Unknown option: --nope/,
    );
  });

  it.each([
    '--keyspace',
    '--tenant',
    '--tenants-file',
    '--entity',
    '--pk',
    '--job',
    '--strategy',
    '--batch-size',
    '--rewrap-provider',
    '--confirm',
    '--from-entity',
    '--from-tenant',
    '--to-tenant',
    '--tek-version',
    '--tek-id',
    '--state',
  ])('rejects %s without a value', (flag) => {
    expect(() => parseArgs([flag])).toThrow(
      new RegExp(`Option ${flag} requires a non-empty value`),
    );
  });

  it('rejects empty inline values for every encryption value flag', () => {
    for (const flag of [
      '--keyspace',
      '--tenant',
      '--tenants-file',
      '--entity',
      '--pk',
      '--job',
      '--strategy',
      '--batch-size',
      '--rewrap-provider',
      '--confirm',
      '--from-entity',
      '--from-tenant',
      '--to-tenant',
      '--tek-version',
      '--tek-id',
      '--state',
    ]) {
      expect(() => parseArgs([`${flag}=`])).toThrow(CliArgsError);
    }
  });

  it('rejects a following flag in place of a value', () => {
    expect(() =>
      parseArgs(['encryption:verify', '--batch-size', '--json']),
    ).toThrow(/Option --batch-size requires a non-empty value/);
  });
});

describe('parseArgs — encryption value validation', () => {
  it.each(['1', '100', String(BATCH_SIZE_MAX)])(
    'accepts batch size %s',
    (value) => {
      expect(parseArgs([`--batch-size=${value}`]).batchSize).toBe(
        Number(value),
      );
    },
  );

  it.each(['0', String(BATCH_SIZE_MAX + 1), '1.5', 'abc', '1e2', '-1', ' 5x '])(
    'rejects batch size %s',
    (value) => {
      expect(() => parseArgs([`--batch-size=${value}`])).toThrow(
        new RegExp(
          `Option --batch-size must be an integer between ${BATCH_SIZE_MIN} and ${BATCH_SIZE_MAX}`,
        ),
      );
    },
  );

  it.each([...ENCRYPTION_STRATEGIES])('accepts strategy %s', (strategy) => {
    expect(parseArgs([`--strategy=${strategy}`]).strategy).toBe(strategy);
  });

  it('rejects an unknown strategy', () => {
    expect(() => parseArgs(['--strategy=full'])).toThrow(
      /Option --strategy must be one of: rewrap-eek, reencrypt-data/,
    );
  });

  it.each([...CLI_JOB_STATES])('accepts job state %s', (state) => {
    expect(parseArgs([`--state=${state}`]).state).toBe(state);
  });

  it('rejects an unknown job state', () => {
    expect(() => parseArgs(['--state=stuck'])).toThrow(
      /Option --state must be one of: pending, running, completed, failed/,
    );
  });

  it.each(['0', '-1', '1.5', 'abc', '01', '1e2'])(
    'rejects TEK version %s',
    (value) => {
      expect(() => parseArgs([`--tek-version=${value}`])).toThrow(
        /Option --tek-version must be a positive decimal Int64/,
      );
    },
  );

  it.each(['-bad', 'has space', 'x'.repeat(129)])(
    'rejects provider id %p',
    (value) => {
      expect(() => parseArgs([`--rewrap-provider=${value}`])).toThrow(
        /Option --rewrap-provider must be a provider id/,
      );
    },
  );

  it('accepts provider ids from the contract alphabet', () => {
    const args = parseArgs(['--rewrap-provider=A9._:-z']);
    expect(args.rewrapProvider).toBe('A9._:-z');
  });
});

describe('parseArgs — canonical identity JSON', () => {
  it('rejects malformed tenant JSON', () => {
    for (const value of ['not-json', '{', '{"name":"a"}', '[]', 'null']) {
      expect(() => parseArgs([`--tenant=${value}`])).toThrow(CliArgsError);
    }
  });

  it('rejects duplicate keys and trailing garbage', () => {
    const duplicate = `{"name":"a","name":"b","primaryKeyValue":${JSON.stringify(PK_TUPLE)}}`;
    const trailing = `${TENANT} extra`;

    expect(() => parseArgs([`--tenant=${duplicate}`])).toThrow(
      /requires valid canonical JSON/,
    );
    expect(() => parseArgs([`--tenant=${trailing}`])).toThrow(
      /requires valid canonical JSON/,
    );
  });

  it('rejects wrong tenant identity shape', () => {
    const cases = [
      `{"name":"","primaryKeyValue":${JSON.stringify(PK_TUPLE)}}`,
      `{"name":1,"primaryKeyValue":${JSON.stringify(PK_TUPLE)}}`,
      `{"name":"acme","primaryKeyValue":1}`,
      `{"name":"acme","primaryKeyValue":${JSON.stringify(PK_TUPLE)},"extra":true}`,
      '{"name":"acme","primaryKeyValue":"not-a-tuple"}',
      '{"name":"acme","primaryKeyValue":"[\\"pk:v2\\",[]]"}',
      '{"name":"acme","primaryKeyValue":"[\\"pk:v1\\",[]]"}',
    ];
    for (const value of cases) {
      expect(() => parseArgs([`--tenant=${value}`])).toThrow(CliArgsError);
    }
  });

  it('rejects malformed --pk tuples', () => {
    expect(() => parseArgs(['--pk=not-json'])).toThrow(
      /requires valid canonical JSON/,
    );

    for (const value of [
      '{}',
      '["pk:v2",[]]',
      '["pk:v1",[]]',
      '["pk:v1",[["id"]]]',
      '["pk:v1",[["","Uuid","x"]]]',
      '["pk:v1",[["id","Uuid",1]]]',
    ]) {
      expect(() => parseArgs([`--pk=${value}`])).toThrow(
        /must be a canonical pk:v1 JSON tuple/,
      );
    }
  });

  it('normalizes whitespace to the canonical pk:v1 tuple', () => {
    expect(parseArgs([`--pk=${PK_TUPLE_SPACED}`]).pk).toBe(PK_TUPLE);
  });

  it('does not echo identifiers in validation errors', () => {
    const secretName = 'secret-tenant-name';
    const malformed = `{"name":"${secretName}","primaryKeyValue":"bad"}`;

    let message = '';
    try {
      parseArgs([`--tenant=${malformed}`]);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).not.toContain(secretName);
  });

  it('preserves the exact confirmation token', () => {
    const token = 'destroy:public:tek-1:2';
    expect(parseArgs([`--confirm=${token}`]).confirm).toBe(token);
    expect(() => parseArgs(['--confirm='])).toThrow(
      /Option --confirm requires a non-empty value/,
    );
  });
});

describe('encryption-only flags on legacy commands (blocker 1)', () => {
  const flagValue: Record<string, string | undefined> = {
    '--keyspace': 'public',
    '--tenant': TENANT,
    '--tenants-file': './tenants.jsonl',
    '--entity': 'order',
    '--pk': PK_TUPLE,
    '--job': 'job-1',
    '--strategy': 'rewrap-eek',
    '--batch-size': '10',
    '--dry-run': undefined,
    '--rewrap-provider': 'kms.local',
    '--force': undefined,
    '--confirm': 'token',
    '--from-entity': 'order',
    '--from-tenant': TENANT,
    '--to-tenant': TENANT_B,
    '--tek-version': '2',
    '--tek-id': 'tek-1',
    '--state': 'pending',
  };

  it.each(ENCRYPTION_ONLY_FLAGS)(
    'rejects %s on migration:run before dispatch',
    (flag) => {
      const value = flagValue[flag];
      const argv = [
        'migration:run',
        flag,
        ...(value === undefined ? [] : [value]),
      ];
      expect(() => parseArgs(argv)).toThrow(
        /only supported by encryption commands/,
      );
    },
  );

  it.each([
    'migration:create',
    'migration:run',
    'migration:revert',
    'migration:repair',
    'migration:show',
    'schema:verify',
    'entity:create',
    'metadata:dump',
  ])('rejects --dry-run for legacy command %s', (command) => {
    expect(() => parseArgs([command, '--dry-run'])).toThrow(
      /only supported by encryption commands/,
    );
  });

  it('rejects programmatically assembled legacy args too', () => {
    expect(() =>
      validateParsedArgs({ command: 'migration:run', dryRun: true }),
    ).toThrow(/only supported by encryption commands/);
  });

  it('keeps legacy flags on legacy commands', () => {
    expect(() =>
      parseArgs([
        'migration:run',
        '--config',
        'config.ts',
        '--dir',
        './migrations',
        '--json',
        '--verbose',
      ]),
    ).not.toThrow();
    expect(() =>
      parseArgs(['migration:repair', 'name', '--as-reverted']),
    ).not.toThrow();
    expect(() =>
      parseArgs(['entity:diagram', '--output', './diagram.mmd']),
    ).not.toThrow();
  });

  it('uses only the registered legacy flag set', () => {
    expect(LEGACY_COMMAND_FLAGS).toEqual(
      expect.arrayContaining([
        '--config',
        '--dir',
        '--output',
        '--json',
        '--as-applied',
        '--as-reverted',
        '--verbose',
        '--help',
        '-h',
      ]),
    );
    expect(ENCRYPTION_ONLY_FLAGS).not.toContain('--json');
    expect(ENCRYPTION_ONLY_FLAGS).toContain('--dry-run');
    expect(ENCRYPTION_ONLY_FLAGS).toContain('--force');
  });

  it('still parses encryption flags when no command is given', () => {
    // `ydb-orm --dry-run` only prints help; nothing can be executed.
    expect(parseArgs(['--dry-run']).dryRun).toBe(true);
  });
});

describe('zero-arity encryption flags (blocker 2)', () => {
  it.each(['--force=false', '--force=', '--dry-run=false', '--dry-run='])(
    'rejects inline value %s',
    (token) => {
      expect(() => parseArgs([token])).toThrow(/does not take a value/);
    },
  );

  it('still accepts bare boolean flags', () => {
    expect(parseArgs(['--force']).force).toBe(true);
    expect(parseArgs(['--dry-run']).dryRun).toBe(true);
  });

  it('keeps legacy inline boolean behavior for --json', () => {
    expect(parseArgs(['--json=false']).json).toBe(true);
  });
});

describe('destroy guard exit code (major 1)', () => {
  const base = [
    'encryption:tek:destroy',
    '--keyspace',
    'public',
    '--tenant',
    TENANT,
    '--tek-version',
    '2',
  ];

  function exitCodeOfParse(argv: string[]): number {
    try {
      parseArgs(argv);
    } catch (error) {
      return exitCodeOf(error);
    }
    throw new Error('expected parseArgs to throw');
  }

  it('tags missing --force and --confirm with exit 5', () => {
    expect(exitCodeOfParse(base)).toBe(EXIT_ENCRYPTION_UNSAFE);
    expect(exitCodeOfParse([...base, '--force'])).toBe(EXIT_ENCRYPTION_UNSAFE);
    expect(
      exitCodeOfParse([...base, '--confirm', 'destroy:public:tek-1:2']),
    ).toBe(EXIT_ENCRYPTION_UNSAFE);
  });

  it('keeps ordinary usage errors at exit 1', () => {
    expect(
      exitCodeOfParse([
        'encryption:tek:destroy',
        '--tenant',
        TENANT,
        '--tek-version',
        '2',
        '--force',
        '--confirm',
        'destroy:public:tek-1:2',
      ]),
    ).toBe(EXIT_ENCRYPTION_ERROR);
  });

  it('does not tag reset-leases missing --confirm with exit 5', () => {
    expect(exitCodeOfParse(['encryption:job:reset-leases'])).toBe(
      EXIT_ENCRYPTION_ERROR,
    );
  });
});

describe('TEK version Int64 bounds (major 2)', () => {
  it('accepts Int64 max', () => {
    expect(parseArgs(['--tek-version=9223372036854775807']).tekVersion).toBe(
      '9223372036854775807',
    );
  });

  it('rejects Int64 max + 1 without Number rounding', () => {
    expect(() => parseArgs(['--tek-version=9223372036854775808'])).toThrow(
      /positive decimal Int64/,
    );
  });

  it('rejects clearly oversized values', () => {
    expect(() => parseArgs(['--tek-version=99999999999999999999'])).toThrow(
      /positive decimal Int64/,
    );
  });
});

describe('pk:v1 tuple strictness (major 3)', () => {
  it('rejects duplicate component names', () => {
    expect(() =>
      parseArgs(['--pk=["pk:v1",[["id","Uuid","a"],["id","Utf8","b"]]]']),
    ).toThrow(/must be a canonical pk:v1 JSON tuple/);
  });

  it('rejects unknown component type tags', () => {
    expect(() => parseArgs(['--pk=["pk:v1",[["id","Nope","a"]]]'])).toThrow(
      /must be a canonical pk:v1 JSON tuple/,
    );
  });

  it.each([
    'Uuid',
    'Utf8',
    'Bytes',
    'Int32',
    'Int64',
    'Bool',
    'Double',
    'Float',
    'Date',
    'Datetime',
    'Timestamp',
    'Json',
    'JsonDocument',
  ])('accepts YDB primitive type %s', (type) => {
    expect(() =>
      parseArgs([`--pk=["pk:v1",[["id","${type}","x"]]]`]),
    ).not.toThrow();
  });

  it('validates the nested tenant primaryKeyValue the same way', () => {
    const duplicate = JSON.stringify({
      name: 'acme',
      primaryKeyValue: '["pk:v1",[["id","Uuid","a"],["id","Utf8","b"]]]',
    });
    const unknownType = JSON.stringify({
      name: 'acme',
      primaryKeyValue: '["pk:v1",[["id","Nope","a"]]]',
    });

    expect(() => parseArgs([`--tenant=${duplicate}`])).toThrow(CliArgsError);
    expect(() => parseArgs([`--tenant=${unknownType}`])).toThrow(CliArgsError);
  });

  it('leaves component order and entity-specific columns to the runtime', () => {
    expect(() =>
      parseArgs(['--pk=["pk:v1",[["b","Int32","1"],["a","Uuid","x"]]]']),
    ).not.toThrow();
  });
});

describe('encryption positional arguments (major 4)', () => {
  it('rejects a positional without echoing it', () => {
    const secret = 'super-secret-positional-value';
    let message = '';
    try {
      parseArgs(['encryption:status', secret]);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      'encryption:status does not accept positional arguments.',
    );
    expect(message).not.toContain(secret);
  });

  it('rejects multiple positionals without echoing them', () => {
    let message = '';
    try {
      parseArgs(['encryption:init', 'first-secret', 'second-secret']);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      'encryption:init does not accept positional arguments.',
    );
    expect(message).not.toContain('first-secret');
    expect(message).not.toContain('second-secret');
  });

  it('keeps legacy positional arguments working', () => {
    expect(parseArgs(['migration:create', 'name']).positional).toBe('name');
    expect(parseArgs(['entity:create', 'user']).positional).toBe('user');
  });
});

describe('encryption command combination validation', () => {
  const valid: readonly (readonly [string, readonly string[]])[] = [
    ['encryption:init', []],
    ['encryption:init', ['--dry-run']],
    ['encryption:status', []],
    ['encryption:status', ['--keyspace', 'public', '--state', 'pending']],
    ['encryption:verify', ['--entity', 'order', '--json']],
    ['encryption:tek:create', ['--keyspace', 'public']],
    ['encryption:tek:create', ['--keyspace', 'public', '--tenant', TENANT]],
    [
      'encryption:tek:create',
      ['--keyspace', 'public', '--tenants-file', './t.jsonl'],
    ],
    [
      'encryption:tek:create',
      ['--keyspace', 'public', '--from-entity', 'order'],
    ],
    [
      'encryption:tek:rotate',
      ['--keyspace', 'public', '--tenant', TENANT, '--strategy', 'rewrap-eek'],
    ],
    ['encryption:job:run', ['--job', 'job-1']],
    ['encryption:job:run', ['--job', 'job-1', '--from-entity', 'order']],
    ['encryption:mek:rewrap', ['--keyspace', 'public']],
    ['encryption:eek:rotate', ['--entity', 'order', '--pk', PK_TUPLE]],
    [
      'encryption:tenant:move',
      ['--entity', 'order', '--from-tenant', TENANT, '--to-tenant', TENANT_B],
    ],
    [
      'encryption:tenant:move',
      ['--entity', 'order', '--tenants-file', './moves.jsonl'],
    ],
    [
      'encryption:tek:disable',
      ['--keyspace', 'public', '--tenant', TENANT, '--tek-version', '2'],
    ],
    [
      'encryption:tek:enable',
      [
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '2',
        '--tek-id',
        'tek-1',
      ],
    ],
    [
      'encryption:tek:destroy',
      [
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '2',
        '--force',
        '--confirm',
        'destroy:public:tek-1:2',
      ],
    ],
    [
      'encryption:job:reset-leases',
      ['--confirm', RESET_LEASES_CONFIRMATION_DEFAULT],
    ],
  ];

  it.each(valid)('accepts a valid %s invocation', (command, argv) => {
    const args = parseArgs([command, ...argv]);
    expect(args.command).toBe(command);
  });

  it.each([
    ['encryption:tek:create', ['--tenant', TENANT], '--keyspace'],
    ['encryption:tek:rotate', ['--keyspace', 'public'], '--tenant'],
    [
      'encryption:tek:rotate',
      ['--keyspace', 'public', '--tenant', TENANT],
      '--strategy',
    ],
    ['encryption:job:run', [], '--job'],
    ['encryption:eek:rotate', ['--entity', 'order'], '--pk'],
    ['encryption:tenant:move', ['--entity', 'order'], 'requires'],
    [
      'encryption:tek:disable',
      ['--keyspace', 'public', '--tenant', TENANT],
      '--tek-version',
    ],
    [
      'encryption:tek:destroy',
      ['--keyspace', 'public', '--tenant', TENANT, '--tek-version', '2'],
      '--force',
    ],
    ['encryption:job:reset-leases', [], '--confirm'],
  ])('rejects %s without required flags', (command, argv, expected) => {
    expect(() => parseArgs([command, ...argv])).toThrow(
      new RegExp(
        expected === 'requires'
          ? 'requires'
          : `Missing required option ${expected}`,
      ),
    );
  });

  it('reports every missing destroy flag in one error', () => {
    expect(() =>
      parseArgs([
        'encryption:tek:destroy',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tek-version',
        '2',
      ]),
    ).toThrow(
      /Missing required option --force.*Missing required option --confirm/,
    );
  });

  it('rejects flags unsupported by the command', () => {
    expect(() => parseArgs(['encryption:status', '--force'])).toThrow(
      /Option --force is not supported by encryption:status/,
    );
    expect(() => parseArgs(['encryption:verify', '--dry-run'])).toThrow(
      /Option --dry-run is not supported by encryption:verify/,
    );
    expect(() => parseArgs(['encryption:status', '--dir', './m'])).toThrow(
      /Option --dir is not supported by encryption:status/,
    );
    expect(() => parseArgs(['encryption:init', '--tenant', TENANT])).toThrow(
      /Option --tenant is not supported by encryption:init/,
    );
  });

  it('rejects mutually exclusive tenant inputs', () => {
    expect(() =>
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--tenants-file',
        './t.jsonl',
      ]),
    ).toThrow(/--tenant and --tenants-file cannot be used together/);

    expect(() =>
      parseArgs([
        'encryption:job:run',
        '--job',
        'job-1',
        '--tenants-file',
        './t.jsonl',
        '--from-entity',
        'order',
      ]),
    ).toThrow(/--tenants-file and --from-entity cannot be used together/);

    expect(() =>
      parseArgs([
        'encryption:tek:create',
        '--keyspace',
        'public',
        '--tenant',
        TENANT,
        '--from-entity',
        'order',
      ]),
    ).toThrow(/--tenant and --from-entity cannot be used together/);
  });

  it('requires explicit tenant-move inputs', () => {
    expect(() =>
      parseArgs(['encryption:tenant:move', '--entity', 'order']),
    ).toThrow(/requires --from-tenant and --to-tenant or --tenants-file/);

    // Half of the pair is not a complete group.
    expect(() =>
      parseArgs([
        'encryption:tenant:move',
        '--entity',
        'order',
        '--from-tenant',
        TENANT,
      ]),
    ).toThrow(/requires --from-tenant and --to-tenant or --tenants-file/);
  });

  it('does not validate combinations for non-encryption commands', () => {
    expect(() =>
      parseArgs(['migration:repair', 'name', '--as-applied']),
    ).not.toThrow();
    expect(() => parseArgs(['schema:verify', '--dir', './m'])).not.toThrow();
  });

  it('skips combination validation when --help is requested', () => {
    const args = parseArgs(['encryption:tek:rotate', '--help']);
    expect(args.help).toBe(true);
  });

  it('validateParsedArgs is reusable for programmatic args', () => {
    expect(() =>
      validateParsedArgs({ command: 'encryption:tek:rotate' }),
    ).toThrow(CliArgsError);
    expect(() =>
      validateParsedArgs({
        command: 'encryption:init',
        dryRun: true,
      }),
    ).not.toThrow();
  });

  it('flagsOfArgs reflects present flags only', () => {
    const args = parseArgs([
      'encryption:verify',
      '--entity',
      'order',
      '--json',
    ]);
    expect(flagsOfArgs(args)).toEqual(
      expect.arrayContaining(['--entity', '--json']),
    );
    expect(flagsOfArgs(args)).not.toContain('--force');
  });
});

describe('command catalog (spec §20.1, contract L.1)', () => {
  it('contains exactly the 13 encryption commands in table order', () => {
    expect(ENCRYPTION_COMMAND_NAMES).toEqual([
      'encryption:init',
      'encryption:status',
      'encryption:verify',
      'encryption:tek:create',
      'encryption:tek:rotate',
      'encryption:job:run',
      'encryption:mek:rewrap',
      'encryption:eek:rotate',
      'encryption:tenant:move',
      'encryption:tek:disable',
      'encryption:tek:enable',
      'encryption:tek:destroy',
      'encryption:job:reset-leases',
    ]);
  });

  it('has unique names and usage lines that start with the command name', () => {
    const names = ENCRYPTION_COMMANDS.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
    for (const command of ENCRYPTION_COMMANDS) {
      expect(command.usage.startsWith(command.name)).toBe(true);
      expect(command.summary.length).toBeGreaterThan(0);
      expect(command.help.length).toBeGreaterThan(0);
      expect(command.managerMethod.length).toBeGreaterThan(0);
    }
  });

  it('only references registered flags', () => {
    const known = new Set<string>(CLI_FLAG_NAMES);
    for (const command of ENCRYPTION_COMMANDS) {
      for (const flag of [
        ...command.flags,
        ...command.required,
        ...(command.requiredAnyOf?.flat() ?? []),
        ...(command.conflicts?.flat() ?? []),
      ]) {
        expect(known.has(flag)).toBe(true);
        expect(getCliFlag(flag)?.kind).toBeDefined();
      }
    }
  });

  it('marks read-only commands and disallows --dry-run there', () => {
    for (const command of ENCRYPTION_COMMANDS) {
      if (command.readOnly) {
        expect(command.writes).toBe('none');
        expect(command.flags).not.toContain('--dry-run');
      } else {
        expect(command.writes).not.toBe('none');
      }
    }
    expect(findEncryptionCommand('encryption:status')?.readOnly).toBe(true);
    expect(findEncryptionCommand('encryption:verify')?.readOnly).toBe(true);
  });

  it('declares confirmation tokens for destructive commands', () => {
    const destroy = findEncryptionCommand('encryption:tek:destroy');
    const reset = findEncryptionCommand('encryption:job:reset-leases');

    expect(destroy?.confirmation).toEqual({
      flag: '--confirm',
      kind: 'destroy',
      format: DESTROY_CONFIRMATION_FORMAT,
    });
    expect(reset?.confirmation?.defaultToken).toBe(
      RESET_LEASES_CONFIRMATION_DEFAULT,
    );
    expect(
      buildDestroyConfirmationToken({
        keyspace: 'public',
        tekId: 'tek-1',
        version: '2',
      }),
    ).toBe('destroy:public:tek-1:2');
    expect(buildResetLeasesConfirmationToken()).toBe(
      'reset:ydb_encryption_jobs',
    );
    expect(buildResetLeasesConfirmationToken('custom_jobs')).toBe(
      'reset:custom_jobs',
    );
    expect(
      confirmationTokenMatches(
        'reset:ydb_encryption_jobs',
        RESET_LEASES_CONFIRMATION_DEFAULT,
      ),
    ).toBe(true);
    expect(confirmationTokenMatches(undefined, 'x')).toBe(false);
    expect(confirmationTokenMatches('x ', 'x')).toBe(false);
  });

  it('validateCommandFlags reports deterministic catalog issues', () => {
    expect(validateCommandFlags('encryption:init', ['--keyspace'])).toEqual([
      {
        kind: 'unsupported-flag',
        flags: ['--keyspace'],
        message: 'Option --keyspace is not supported by encryption:init.',
      },
    ]);

    const issues = validateCommandFlags('encryption:tek:destroy', [
      '--keyspace',
    ]);
    expect(issues.map((issue) => issue.kind)).toEqual([
      'missing-flag',
      'missing-flag',
      'missing-flag',
      'missing-flag',
    ]);
    expect(issues.map((issue) => issue.flags[0])).toEqual([
      '--tenant',
      '--tek-version',
      '--force',
      '--confirm',
    ]);

    expect(validateCommandFlags('migration:run', ['--force'])).toEqual([]);
  });

  it('uses the contract manager method for job:run (nit 1)', () => {
    expect(findEncryptionCommand('encryption:job:run')?.managerMethod).toBe(
      'handle.run()',
    );
  });

  it('documents a canonical tenant identity and copyable examples (nit 2)', () => {
    const tenantFlag = getCliFlag('--tenant');
    expect(tenantFlag?.help).toContain(
      '{"name":string,"primaryKeyValue":"pk:v1-..."}',
    );
    expect(tenantFlag?.help).not.toContain('"pk:v1-...",}');

    // The exported example must pass the parser, not be a placeholder.
    expect(() =>
      parseArgs([`--tenant=${EXAMPLE_TENANT_IDENTITY_JSON}`]),
    ).not.toThrow();
    expect(() => parseArgs([`--pk=${EXAMPLE_PK_TUPLE}`])).not.toThrow();

    for (const command of ENCRYPTION_COMMANDS) {
      for (const example of command.examples ?? []) {
        if (example.includes('--tenant ')) {
          expect(example).toContain(EXAMPLE_TENANT_IDENTITY_JSON);
        }
        if (example.includes('--pk')) {
          expect(example).toContain(EXAMPLE_PK_TUPLE);
        }
        expect(example).not.toMatch(/"pk:v1-\.\.\."/);
      }
    }
  });

  it('renders deterministic Russian help for every command', () => {
    const help = renderEncryptionHelp();
    expect(renderEncryptionHelp()).toBe(help);
    for (const command of ENCRYPTION_COMMANDS) {
      expect(help).toContain(`ydb-orm ${command.usage}`);
      expect(help).toContain(command.help);
    }
    expect(help).toContain('Exit-коды команд шифрования');

    const rotateHelp = renderEncryptionCommandHelp('encryption:tek:rotate');
    expect(rotateHelp).toContain('ydb-orm encryption:tek:rotate');
    expect(rotateHelp).toContain('--strategy <strategy>');
    expect(rotateHelp).toContain('Опции:');

    const jobHelp = renderEncryptionCommandHelp('encryption:job:run');
    expect(jobHelp).toContain('--job <id>');
    expect(jobHelp).toContain('--tenants-file <path>');
    expect(jobHelp).toContain('--from-entity <name>');
    expect(jobHelp).toContain('reattach');

    expect(() => renderEncryptionCommandHelp('encryption:nope')).toThrow(
      /Unknown encryption command/,
    );
  });
});

describe('encryption exit codes (spec §20.5, contract L.5)', () => {
  it('defines distinct encryption codes reusing 2–5', () => {
    expect(EXIT_ENCRYPTION_ERROR).toBe(1);
    expect(EXIT_ENCRYPTION_VERIFICATION).toBe(2);
    expect(EXIT_ENCRYPTION_PENDING_JOB).toBe(3);
    expect(EXIT_ENCRYPTION_CONFLICT).toBe(4);
    expect(EXIT_ENCRYPTION_UNSAFE).toBe(5);
  });

  it.each([
    ['ENCRYPTION_ROTATION_CONFLICT', EXIT_ENCRYPTION_CONFLICT],
    ['ENCRYPTION_JOB_LEASE_LOST', EXIT_ENCRYPTION_CONFLICT],
    ['ENCRYPTION_PROVIDER_ID_DUPLICATE', EXIT_ENCRYPTION_CONFLICT],
    ['ENCRYPTION_ENVELOPE_INVALID', EXIT_ENCRYPTION_VERIFICATION],
    ['ENCRYPTION_KEY_REFERENCED', EXIT_ENCRYPTION_UNSAFE],
    ['ENCRYPTION_KEY_NOT_FOUND', EXIT_ENCRYPTION_ERROR],
    ['ENCRYPTION_MODE_INVALID', EXIT_ENCRYPTION_ERROR],
    ['SOMETHING_ELSE', EXIT_ENCRYPTION_ERROR],
  ])('maps %s to %i', (code, expected) => {
    expect(encryptionExitCodeForErrorCode(code)).toBe(expected);
  });

  it('derives the untagged exit code from the error code chain', () => {
    expect(
      encryptionExitCodeOf(
        new YdbEncryptionError('ENCRYPTION_JOB_LEASE_LOST', 'lease lost'),
      ),
    ).toBe(EXIT_ENCRYPTION_CONFLICT);
    expect(
      encryptionExitCodeOf(
        new Error('wrapped', {
          cause: new YdbEncryptionError(
            'ENCRYPTION_KEY_REFERENCED',
            'live reference',
          ),
        }),
      ),
    ).toBe(EXIT_ENCRYPTION_UNSAFE);
    expect(encryptionExitCodeOf(new Error('plain'))).toBe(
      EXIT_ENCRYPTION_ERROR,
    );
  });
});
