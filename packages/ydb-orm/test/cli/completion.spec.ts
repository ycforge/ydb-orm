import { execFileSync } from 'node:child_process';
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

/** Runs the generated bash completion function for a simulated command line. */
function bashCompletions(script: string, words: string[]): string[] {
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
        `COMP_WORDS=(${array})`,
        `COMP_CWORD=${cword}`,
        '_ydb_orm',
        `printf '%s\\n' "\${COMPREPLY[@]}"`,
      ].join('\n'),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, YDB_ORM_COMPLETION_SCRIPT: script },
    },
  );
  return output.split('\n').filter(Boolean);
}

/** Evaluates a fish `-n` condition against the simulated command line. */
function fishConditionAllows(
  condition: string | undefined,
  words: string[],
): boolean {
  if (!condition) return true;
  const seen = /__fish_seen_subcommand_from\s+(.*)$/.exec(condition);
  if (!seen) return true;
  return seen[1]
    .trim()
    .split(/\s+/)
    .some((name) => words.includes(name));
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
