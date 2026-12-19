import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import {
  CLI_COMMANDS,
  CLI_FLAGS,
  COMPLETION_SHELLS,
  renderCompletionScript,
} from '../../src/cli/completion.js';
import {
  COMPLETION_FLAG_NAMES,
  ENCRYPTION_COMMANDS,
  ENCRYPTION_ONLY_FLAGS,
  getCliFlag,
  isEncryptionCommand,
} from '../../src/cli/command-catalog.js';

/** Shell form that lists a catalog flag (long flags vs the `-h` alias). */
function flagTokens(flag: string): string[] {
  return flag.startsWith('--')
    ? [flag, `-l ${flag.slice(2)}`]
    : [flag, `-s ${flag.slice(1)}`];
}

/**
 * Extracts the command-name portion of every `_describe` candidate from the
 * zsh `commands=(...)` array, unescaping `\:` and stopping at the first
 * unescaped separator colon.
 */
function zshCommandCandidates(script: string): string[] {
  const start = script.indexOf('commands=(');
  const end = script.indexOf('\n  )', start);
  const block = script.slice(start, end === -1 ? undefined : end);
  const names: string[] = [];
  for (const line of block.split('\n')) {
    const match = /^\s{4}'(.*)'$/.exec(line);
    if (!match) continue;
    const entry = match[1];
    let name = '';
    for (let i = 0; i < entry.length; i += 1) {
      if (entry[i] === '\\' && entry[i + 1] === ':') {
        name += ':';
        i += 1;
        continue;
      }
      if (entry[i] === ':') break;
      name += entry[i];
    }
    names.push(name);
  }
  return names;
}

/**
 * Whether a shell script offers a command. zsh escapes colons in `_describe`
 * candidates, so the raw `encryption:init` appears there as `encryption\:init`.
 */
function scriptOffersCommand(script: string, name: string): boolean {
  return script.includes(name) || script.includes(name.replace(/:/g, '\\:'));
}

/**
 * Runs the generated bash completion function. `line` is the raw `COMP_LINE`;
 * `words` may be intentionally pre-split the way Bash splits `COMP_WORDS`.
 */
function bashCompletions(
  script: string,
  words: string[],
  line: string = words.join(' '),
): string[] {
  const cword = words.length - 1;
  const array = words
    .map((word) => `'${word.replace(/'/g, `'\\''`)}'`)
    .join(' ');
  const output = execFileSync(
    'bash',
    [
      '-c',
      [
        'eval "$YDB_ORM_COMPLETION_SCRIPT"',
        'COMP_LINE="$YDB_ORM_COMP_LINE"',
        'COMP_POINT="$YDB_ORM_COMP_POINT"',
        `COMP_WORDS=(${array})`,
        `COMP_CWORD=${cword}`,
        '_ydb_orm',
        `printf '%s\\n' "\${COMPREPLY[@]}"`,
      ].join('\n'),
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        YDB_ORM_COMPLETION_SCRIPT: script,
        YDB_ORM_COMP_LINE: line,
        YDB_ORM_COMP_POINT: String(line.length),
      },
    },
  );
  return output.split('\n').filter(Boolean);
}

/**
 * Resolves the command position like the shell scripts: the first non-option
 * token after `ydb-orm`, where a value flag consumes its following token.
 */
function resolveCommandPosition(words: string[]): string | undefined {
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (!word.startsWith('-')) return word;
    if (getCliFlag(word)?.kind === 'value') i += 1;
  }
  return undefined;
}

/** Evaluates a fish `-n` condition against the resolved command position. */
function fishConditionAllows(
  condition: string | undefined,
  words: string[],
): boolean {
  if (!condition) return true;
  const usesEncryption = condition.includes(
    '__fish_ydb_orm_uses_encryption_command',
  );
  const usesLegacy = condition.includes('__fish_ydb_orm_uses_legacy_command');
  if (!usesEncryption && !usesLegacy) return true;

  const command = resolveCommandPosition(words);
  if (command === undefined) return false;
  return usesEncryption
    ? isEncryptionCommand(command)
    : !isEncryptionCommand(command);
}

/** Simulates fish flag candidates from the generated registrations. */
function fishCompletions(script: string, words: string[]): string[] {
  const current = words[words.length - 1] ?? '';
  const result = new Set<string>();
  for (const line of script.split('\n')) {
    if (!line.startsWith('complete -c ydb-orm ')) continue;
    const long = /(?:^|\s)-l\s+(\S+)/.exec(line);
    const short = /(?:^|\s)-s\s+(\S+)/.exec(line);
    if (!long && !short) continue;
    const condition = /(?:^|\s)-n\s+'([^']*)'/.exec(line)?.[1];
    if (!fishConditionAllows(condition, words)) continue;
    const option = long ? `--${long[1]}` : `-${short![1]}`;
    if (option.startsWith(current)) result.add(option);
  }
  return [...result];
}

/** Whether a real shell binary is available for runtime completion tests. */
function hasCommand(name: string): boolean {
  try {
    execFileSync(name, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const FISH_AVAILABLE = hasCommand('fish');
const ZSH_AVAILABLE = hasCommand('zsh');

/** Runs the generated fish registrations through `complete -C`. */
function fishActualCompletions(script: string, line: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'ydb-orm-fish-'));
  const file = join(dir, 'completion.fish');
  try {
    writeFileSync(file, script);
    const output = execFileSync(
      'fish',
      ['--no-config', '-c', `source '${file}'; complete -C '${line}'`],
      { encoding: 'utf8' },
    );
    return output
      .split('\n')
      .map((entry) => entry.split('\t')[0])
      .filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Executes the zsh fallback `_arguments` branch in a real zsh with stubbed
 * completion helpers; returns the flag specs passed to `_arguments`.
 */
function zshFallbackArguments(script: string, command: string): string[] {
  const probe = [
    '_arguments() {',
    '  if [[ " $* " == *" -C "* ]]; then',
    '    state=args',
    `    line=(${command})`,
    '    return 0',
    '  fi',
    '  print -l -- "$@"',
    '}',
    '_describe() { :; }',
    '_values() { :; }',
    '_files() { :; }',
    script,
  ].join('\n');
  const output = execFileSync('zsh', ['-f', '-c', probe], {
    encoding: 'utf8',
  });
  return output.split('\n').filter(Boolean);
}

/** The zsh fallback branch used for legacy/unknown commands. */
function zshDefaultBlock(script: string): string {
  const start = script.indexOf('\n        *)\n');
  const end = script.indexOf('\n      esac', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

/** Slice of one zsh command case block, up to the next command pattern. */
function zshCaseBlock(
  script: string,
  command: string,
  nextCommand: string,
): string {
  const start = script.indexOf(`'${command}')`);
  const end = script.indexOf(`'${nextCommand}')`);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

describe('completion command', () => {
  it('renders a script for every supported shell', () => {
    for (const shell of COMPLETION_SHELLS) {
      const script = renderCompletionScript(shell);
      expect(typeof script).toBe('string');
      expect(script.length).toBeGreaterThan(0);
    }
  });

  it.each([...COMPLETION_SHELLS])(
    '%s script contains all commands and flags',
    (shell) => {
      const script = renderCompletionScript(shell);
      for (const command of CLI_COMMANDS) {
        expect(scriptOffersCommand(script, command.name)).toBe(true);
      }
      for (const flag of CLI_FLAGS) {
        // fish uses `-l config` / `-s h`, bash/zsh use the flag itself.
        expect(flagTokens(flag).some((token) => script.includes(token))).toBe(
          true,
        );
      }
    },
  );

  it.each([...COMPLETION_SHELLS])(
    '%s script contains every encryption command',
    (shell) => {
      const script = renderCompletionScript(shell);
      for (const command of ENCRYPTION_COMMANDS) {
        expect(scriptOffersCommand(script, command.name)).toBe(true);
      }
    },
  );

  it.each([...COMPLETION_SHELLS])(
    '%s script contains every catalog flag',
    (shell) => {
      const script = renderCompletionScript(shell);
      for (const flag of COMPLETION_FLAG_NAMES) {
        expect(flagTokens(flag).some((token) => script.includes(token))).toBe(
          true,
        );
      }
    },
  );

  it('zsh rotation block completes rotation flags only (nit 3)', () => {
    const script = renderCompletionScript('zsh');
    const rotate = ENCRYPTION_COMMANDS.find(
      (command) => command.name === 'encryption:tek:rotate',
    );
    expect(rotate).toBeDefined();

    const rotateBlock = zshCaseBlock(
      script,
      'encryption:tek:rotate',
      'encryption:job:run',
    );
    for (const flag of rotate!.flags) {
      expect(rotateBlock).toContain(flag);
    }
    expect(rotateBlock).not.toContain('--force');
  });

  it('zsh verify block completes only verify flags', () => {
    const script = renderCompletionScript('zsh');
    const verifyBlock = zshCaseBlock(
      script,
      'encryption:verify',
      'encryption:tek:create',
    );
    expect(verifyBlock).toContain('--batch-size');
    expect(verifyBlock).not.toContain('--force');
  });

  it('zsh job:run block offers --tenants-file for streamed resume', () => {
    const script = renderCompletionScript('zsh');
    const jobBlock = zshCaseBlock(
      script,
      'encryption:job:run',
      'encryption:mek:rewrap',
    );
    expect(jobBlock).toContain('--job');
    expect(jobBlock).toContain('--tenants-file');
    expect(jobBlock).toContain('--from-entity');
    expect(jobBlock).not.toContain('--force');
  });

  it('zsh escapes colons in _describe candidates (major 5)', () => {
    const script = renderCompletionScript('zsh');

    // Names are escaped; the unescaped separator form must not appear.
    expect(script).toContain("'encryption\\:init:");
    expect(script).toContain("'migration\\:create:");
    expect(script).not.toContain("'encryption:init:");
    expect(script).not.toContain("'migration:create:");

    // Assert the real candidates, not a script substring.
    expect(zshCommandCandidates(script)).toEqual(
      CLI_COMMANDS.map((command) => command.name),
    );
  });

  it('bash hides encryption-only flags after a legacy command', () => {
    const script = renderCompletionScript('bash');

    const legacy = bashCompletions(script, ['ydb-orm', 'migration:run', '--']);
    expect(legacy).toEqual(expect.arrayContaining(['--config', '--json']));
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(legacy).not.toContain(flag);
    }

    const encryption = bashCompletions(script, [
      'ydb-orm',
      'encryption:init',
      '--',
    ]);
    expect(encryption).toContain('--dry-run');
    expect(encryption).not.toContain('--dir');
  });

  it('bash resolves the command after leading options and values', () => {
    const script = renderCompletionScript('bash');

    const encryption = bashCompletions(script, [
      'ydb-orm',
      '--config',
      'config.ts',
      'encryption:init',
      '--',
    ]);
    expect(encryption).toContain('--dry-run');

    const inline = bashCompletions(script, [
      'ydb-orm',
      '--config=config.ts',
      'encryption:init',
      '--dry',
    ]);
    expect(inline).toContain('--dry-run');

    const legacy = bashCompletions(script, [
      'ydb-orm',
      '--dir',
      './migrations',
      'migration:run',
      '--',
    ]);
    expect(legacy).toContain('--config');
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(legacy).not.toContain(flag);
    }
  });

  it('bash resolves the command with real Bash tokenization', () => {
    const script = renderCompletionScript('bash');

    // Bash splits COMP_WORDS on COMP_WORDBREAKS (`=`, `:`, ...), so the
    // resolver must use COMP_LINE instead.
    const encryptionLine = 'ydb-orm --config=config.ts encryption:init --dry';
    const encryption = bashCompletions(
      script,
      [
        'ydb-orm',
        '--config',
        '=',
        'config.ts',
        'encryption',
        ':',
        'init',
        '--dry',
      ],
      encryptionLine,
    );
    expect(encryption).toContain('--dry-run');

    const lowerLine = 'ydb-orm --dir ./migrations encryption:init --dry';
    const lower = bashCompletions(
      script,
      ['ydb-orm', '--dir', './migrations', 'encryption', ':', 'init', '--dry'],
      lowerLine,
    );
    expect(lower).toContain('--dry-run');

    const quotedLine = 'ydb-orm --config "my config.ts" encryption:init --dry';
    const quoted = bashCompletions(
      script,
      [
        'ydb-orm',
        '--config',
        '"',
        'my',
        'config.ts',
        '"',
        'encryption',
        ':',
        'init',
        '--dry',
      ],
      quotedLine,
    );
    expect(quoted).toContain('--dry-run');

    const escapedLine = 'ydb-orm --config my\\ config.ts encryption:init --dry';
    const escaped = bashCompletions(
      script,
      [
        'ydb-orm',
        '--config',
        'my\\',
        'config.ts',
        'encryption',
        ':',
        'init',
        '--dry',
      ],
      escapedLine,
    );
    expect(escaped).toContain('--dry-run');

    const legacyLine = 'ydb-orm --config config.ts migration:run --';
    const legacy = bashCompletions(
      script,
      ['ydb-orm', '--config', 'config.ts', 'migration', ':', 'run', '--'],
      legacyLine,
    );
    expect(legacy).toContain('--config');
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(legacy).not.toContain(flag);
    }
  });

  it('fish hides encryption-only flags after a legacy command', () => {
    const script = renderCompletionScript('fish');

    const legacy = fishCompletions(script, ['ydb-orm', 'migration:run', '--']);
    expect(legacy).toContain('--config');
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(legacy).not.toContain(flag);
    }

    const encryption = fishCompletions(script, [
      'ydb-orm',
      'encryption:init',
      '--dry',
    ]);
    expect(encryption).toContain('--dry-run');
    expect(
      fishCompletions(script, ['ydb-orm', 'encryption:init', '--']),
    ).not.toContain('--dir');
  });

  it('fish resolves the command position after leading options', () => {
    const script = renderCompletionScript('fish');

    const encryption = fishCompletions(script, [
      'ydb-orm',
      '--config',
      'config.ts',
      'encryption:init',
      '--dry',
    ]);
    expect(encryption).toContain('--dry-run');

    const legacy = fishCompletions(script, [
      'ydb-orm',
      '--config',
      'config.ts',
      'migration:run',
      '--',
    ]);
    expect(legacy).toContain('--config');
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(legacy).not.toContain(flag);
    }
  });

  it('fish ignores command-like positional values', () => {
    const script = renderCompletionScript('fish');
    const legacy = fishCompletions(script, [
      'ydb-orm',
      'migration:create',
      'encryption:init',
      '--',
    ]);
    expect(legacy).toContain('--config');
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(legacy).not.toContain(flag);
    }
  });

  it('zsh fallback branch hides encryption-only flags', () => {
    const block = zshDefaultBlock(renderCompletionScript('zsh'));
    expect(block).toContain('--config');
    for (const flag of ENCRYPTION_ONLY_FLAGS) {
      expect(block).not.toContain(flag);
    }
  });

  it.each([...COMPLETION_SHELLS])('%s output is deterministic', (shell) => {
    expect(renderCompletionScript(shell)).toBe(renderCompletionScript(shell));
  });

  it('completes --help and -h in every shell (major 6)', () => {
    const bash = renderCompletionScript('bash');
    const bashWords = new Set(
      [...bash.matchAll(/compgen -W "([^"]*)"/g)].flatMap((match) =>
        match[1].split(/\s+/),
      ),
    );
    expect(bashWords.has('--help')).toBe(true);
    expect(bashWords.has('-h')).toBe(true);

    const zsh = renderCompletionScript('zsh');
    expect(zsh).toContain("'--help[");
    expect(zsh).toContain("'-h[");

    const fish = renderCompletionScript('fish');
    expect(fish).toContain('-l help');
    expect(fish).toMatch(/-s h\b/);
  });

  it('exports a single flag list shared by all shells', () => {
    expect(CLI_FLAGS).toEqual(COMPLETION_FLAG_NAMES);
    // Independent expectation: the catalog list must include help aliases.
    expect(CLI_FLAGS).toEqual(
      expect.arrayContaining([
        '--keyspace',
        '--confirm',
        '--dry-run',
        '--help',
        '-h',
      ]),
    );
  });

  it('fish script lists shells for the completion command', () => {
    const script = renderCompletionScript('fish');
    expect(script).toContain("'bash zsh fish'");
  });

  it('throws a clear error for an unknown shell', () => {
    expect(() => renderCompletionScript('powershell')).toThrow(
      /Unknown shell: powershell.*bash, zsh, fish/,
    );
  });

  it('throws a clear error when shell is not given', () => {
    expect(() => renderCompletionScript('')).toThrow(/Unknown shell/);
  });
});

const describeFish = FISH_AVAILABLE ? describe : describe.skip;
describeFish(
  FISH_AVAILABLE
    ? 'fish runtime completion'
    : 'fish runtime completion (skipped: fish not installed)',
  () => {
    it('resolves the command after leading options', () => {
      const script = renderCompletionScript('fish');

      const encryption = fishActualCompletions(
        script,
        'ydb-orm --config config.ts encryption:init --dry',
      );
      expect(encryption).toContain('--dry-run');

      const legacy = fishActualCompletions(
        script,
        'ydb-orm --config config.ts migration:run -',
      );
      expect(legacy).toContain('--config');
      for (const flag of ENCRYPTION_ONLY_FLAGS) {
        expect(legacy).not.toContain(flag);
      }
    });

    it('ignores command-like positional values', () => {
      const legacy = fishActualCompletions(
        renderCompletionScript('fish'),
        'ydb-orm migration:create encryption:init -',
      );
      expect(legacy).toContain('--config');
      for (const flag of ENCRYPTION_ONLY_FLAGS) {
        expect(legacy).not.toContain(flag);
      }
    });
  },
);

const describeZsh = ZSH_AVAILABLE ? describe : describe.skip;
describeZsh(
  ZSH_AVAILABLE
    ? 'zsh runtime completion'
    : 'zsh runtime completion (skipped: zsh not installed)',
  () => {
    it('executes the fallback branch for a legacy command', () => {
      const args = zshFallbackArguments(
        renderCompletionScript('zsh'),
        'migration:run',
      );
      expect(args.some((arg) => arg.startsWith('--config['))).toBe(true);
      for (const flag of ENCRYPTION_ONLY_FLAGS) {
        expect(args.some((arg) => arg.startsWith(`${flag}[`))).toBe(false);
      }
    });

    it('executes the encryption command branch', () => {
      const args = zshFallbackArguments(
        renderCompletionScript('zsh'),
        'encryption:init',
      );
      expect(args.some((arg) => arg.startsWith('--dry-run['))).toBe(true);
      expect(args.some((arg) => arg.startsWith('--dir['))).toBe(false);
    });
  },
);
