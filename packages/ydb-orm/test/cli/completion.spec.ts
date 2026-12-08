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
} from '../../src/cli/command-catalog.js';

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
        expect(script).toContain(command.name);
      }
      for (const flag of CLI_FLAGS) {
        // fish использует формат `-l config`, bash/zsh — полное имя флага
        const longName = flag.replace(/^--/, '');
        expect(script.includes(flag) || script.includes(`-l ${longName}`)).toBe(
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
        expect(script).toContain(command.name);
      }
    },
  );

  it.each([...COMPLETION_SHELLS])(
    '%s script contains every catalog flag',
    (shell) => {
      const script = renderCompletionScript(shell);
      for (const flag of COMPLETION_FLAG_NAMES) {
        const longName = flag.replace(/^--/, '');
        expect(script.includes(flag) || script.includes(`-l ${longName}`)).toBe(
          true,
        );
      }
    },
  );

  it('zsh script completes command-specific encryption flags', () => {
    const script = renderCompletionScript('zsh');
    const rotate = ENCRYPTION_COMMANDS.find(
      (command) => command.name === 'encryption:tek:rotate',
    );
    expect(rotate).toBeDefined();
    for (const flag of rotate!.flags) {
      expect(script).toContain(flag);
    }
    // Efficiency/read-only commands do not get flags they must reject.
    const verifyBlock = script.slice(
      script.indexOf("'encryption:verify')"),
      script.indexOf("'encryption:tek:create')"),
    );
    expect(verifyBlock).toContain('--batch-size');
    expect(verifyBlock).not.toContain('--force');
  });

  it.each([...COMPLETION_SHELLS])('%s output is deterministic', (shell) => {
    expect(renderCompletionScript(shell)).toBe(renderCompletionScript(shell));
  });

  it('exports a single flag list shared by all shells', () => {
    expect(CLI_FLAGS).toEqual(COMPLETION_FLAG_NAMES);
    expect(CLI_FLAGS).toContain('--keyspace');
    expect(CLI_FLAGS).toContain('--confirm');
    expect(CLI_FLAGS).not.toContain('--help');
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
