/**
 * Shell-completion generation for the `ydb-orm` binary.
 * Scripts are assembled from strings, without external dependencies.
 *
 * Command and flag lists live in `command-catalog.ts`, so `--help` and
 * `completion <shell>` cannot drift from the dispatch table (contract L.6).
 */

import {
  COMPLETION_FLAG_NAMES,
  ENCRYPTION_COMMANDS,
  LEGACY_COMMAND_FLAGS,
  encryptionCommandFlags,
  getCliFlag,
  isEncryptionOnlyFlag,
} from './command-catalog.js';
import type { CliFlagDescriptor } from './command-catalog.js';

/** CLI command with a description (used in completion scripts). */
interface CliCommand {
  name: string;
  description: string;
}

/** Non-encryption CLI commands participating in completion. */
const BASE_COMMANDS: readonly CliCommand[] = [
  { name: 'migration:create', description: 'Create an empty migration' },
  {
    name: 'migration:generate',
    description: 'Generate migration from entity/DB diff',
  },
  { name: 'migration:run', description: 'Apply all pending migrations' },
  { name: 'migration:revert', description: 'Revert the last migration' },
  { name: 'migration:show', description: 'Show migration status' },
  { name: 'migration:status', description: 'Alias of migration:show' },
  {
    name: 'migration:check',
    description: 'CI readiness check (non-zero exit if not ready)',
  },
  {
    name: 'migration:repair',
    description:
      'Resolve an interrupted migration (--as-applied/--as-reverted)',
  },
  { name: 'schema:verify', description: 'Verify DB schema against entities' },
  {
    name: 'metadata:dump',
    description: 'Dump entity metadata as deterministic JSON (no DB)',
  },
  {
    name: 'entity:diagram',
    description: 'Render Mermaid ER diagram from entity metadata (no DB)',
  },
  { name: 'entity:create', description: 'Create an entity' },
  { name: 'completion', description: 'Print shell completion script' },
];

/** All CLI commands participating in completion (base + encryption). */
export const CLI_COMMANDS: readonly CliCommand[] = [
  ...BASE_COMMANDS,
  ...ENCRYPTION_COMMANDS.map((command) => ({
    name: command.name,
    description: command.summary,
  })),
];

/** Flags the CLI parses (see CLI_FLAG_SPECS in command-catalog.ts). */
export const CLI_FLAGS: readonly string[] = COMPLETION_FLAG_NAMES;

/** Legacy command names, used to condition fish flag registrations. */
const LEGACY_COMMAND_NAMES: readonly string[] = BASE_COMMANDS.map(
  (command) => command.name,
);

/**
 * Flags accepted by legacy commands but not by encryption commands
 * (`--config`/`--output`/`--json`/help are shared and stay unconditional).
 */
const SHARED_FLAG_NAMES = new Set([
  '--config',
  '--output',
  '--json',
  '--verbose',
  '--help',
  '-h',
]);
const LEGACY_ONLY_FLAGS = LEGACY_COMMAND_FLAGS.filter(
  (flag) => !SHARED_FLAG_NAMES.has(flag),
);
const LEGACY_ONLY_FLAG_SET = new Set<string>(LEGACY_ONLY_FLAGS);

/** Flags offered after an encryption command (no legacy-only flags). */
const ENCRYPTION_FLAG_WORDS = CLI_FLAGS.filter(
  (flag) => !LEGACY_ONLY_FLAG_SET.has(flag),
).join(' ');

/** Value flags consume the next token when resolving the command position. */
const VALUE_FLAG_NAMES: readonly string[] = CLI_FLAGS.filter(
  (name) => getCliFlag(name)?.kind === 'value',
);

/** fish condition: the resolved command is an encryption command. */
const FISH_ENCRYPTION_CONDITION = '__fish_ydb_orm_uses_encryption_command';

/** fish condition: the resolved command is a legacy command. */
const FISH_LEGACY_CONDITION = '__fish_ydb_orm_uses_legacy_command';

/** Supported shells. */
export const COMPLETION_SHELLS = ['bash', 'zsh', 'fish'] as const;

export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

/** Narrowing guard: whether the string names a supported completion shell. */
export function isCompletionShell(shell: string): shell is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(shell);
}

function commandNames(): string {
  return CLI_COMMANDS.map((c) => c.name).join(' ');
}

/** Shell-safe single-quoted token. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Escapes a command name for a zsh `_describe` candidate (`name:description`).
 * Without escaping, `encryption:init` is split at its first colon and the
 * completion offers only `encryption`.
 */
function zshDescribeName(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

/** Path flag names completed from the filesystem. */
const FILE_FLAGS = new Set(['--config', '--output', '--tenants-file']);
const DIRECTORY_FLAGS = new Set(['--dir']);

/** Bash completion script. */
function renderBash(): string {
  return `# bash completion for ydb-orm
# Splits a raw command line into words respecting quotes and backslash
# escapes. The line is never evaluated or expanded; quotes are removed and
# "a b" / a\\ b stay one word.
__ydb_orm_line_words() {
  local line="$1"
  local word="" quote="" char i len
  len=\${#line}
  i=0
  while [[ $i -lt $len ]]; do
    char="\${line:i:1}"
    if [[ -n "$quote" ]]; then
      if [[ "$quote" == "'" ]]; then
        if [[ "$char" == "'" ]]; then
          quote=""
        else
          word+="$char"
        fi
      else
        if [[ "$char" == '"' ]]; then
          quote=""
        elif [[ "$char" == '\\' ]]; then
          i=$((i + 1))
          word+="\${line:i:1}"
        else
          word+="$char"
        fi
      fi
    else
      if [[ "$char" == "'" || "$char" == '"' ]]; then
        quote="$char"
      elif [[ "$char" == '\\' ]]; then
        i=$((i + 1))
        word+="\${line:i:1}"
      elif [[ "$char" == [[:space:]] ]]; then
        if [[ -n "$word" ]]; then
          printf '%s\\n' "$word"
          word=""
        fi
      else
        word+="$char"
      fi
    fi
    i=$((i + 1))
  done
  if [[ -n "$word" ]]; then
    printf '%s\\n' "$word"
  fi
}
_ydb_orm() {
  local cur prev cmd i word line count
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${commandNames()}" -- "\${cur}") )
    return 0
  fi

  # Resolve the command from the raw line, not COMP_WORDS: Bash splits the
  # latter on COMP_WORDBREAKS, so encryption:init and --config=x arrive
  # as multiple tokens. Skip leading options and their values.
  cmd=""
  line="\${COMP_LINE:0:\${COMP_POINT}}"
  if [[ -n "\${line}" ]]; then
    local -a line_words=()
    local token
    while IFS= read -r token; do
      line_words+=("\${token}")
    done < <(__ydb_orm_line_words "\${line}")
    count=\${#line_words[@]}
    if [[ "\${line}" != *[[:space:]] && \${count} -gt 0 ]]; then
      count=$((count - 1))
    fi
    i=1
    while [[ \${i} -lt \${count} ]]; do
      word="\${line_words[i]}"
      if [[ "\${word}" != -* ]]; then
        cmd="\${word}"
        break
      fi
      case "\${word}" in
        --*=*)
          i=$((i + 1))
          ;;
        ${VALUE_FLAG_NAMES.join('|')})
          i=$((i + 2))
          ;;
        *)
          i=$((i + 1))
          ;;
      esac
    done
  fi

  case "\${prev}" in
    ${[...FILE_FLAGS].join('|')})
      COMPREPLY=( $(compgen -f -- "\${cur}") )
      return 0
      ;;
    ${[...DIRECTORY_FLAGS].join('|')})
      COMPREPLY=( $(compgen -d -- "\${cur}") )
      return 0
      ;;
    completion)
      COMPREPLY=( $(compgen -W "${COMPLETION_SHELLS.join(' ')}" -- "\${cur}") )
      return 0
      ;;
  esac

  if [[ "\${cur}" == -* ]]; then
    # Encryption-only flags are parse errors on legacy commands (args.ts).
    if [[ "\${cmd}" == encryption:* ]]; then
      COMPREPLY=( $(compgen -W "${ENCRYPTION_FLAG_WORDS}" -- "\${cur}") )
    else
      COMPREPLY=( $(compgen -W "${LEGACY_COMMAND_FLAGS.join(' ')}" -- "\${cur}") )
    fi
  fi
  return 0
}
complete -F _ydb_orm ydb-orm
`;
}

/** One zsh `_arguments` entry for a flag. */
function zshFlagArg(flag: CliFlagDescriptor): string {
  const description = flag.description.replace(/'/g, `'\\''`);
  if (flag.kind === 'boolean') {
    return `'${flag.name}[${description}]'`;
  }
  let action = `:${flag.valueName ?? 'value'}:`;
  if (flag.pathKind === 'file') action = ':file:_files';
  if (flag.pathKind === 'directory') action = ':directory:_files -/';
  return `'${flag.name}[${description}]${action}'`;
}

/** `_arguments` block for one command. */
function zshCommandArgs(flagNames: readonly string[]): string {
  const entries = flagNames
    .map((name) => getCliFlag(name))
    .filter((flag): flag is CliFlagDescriptor => flag !== undefined)
    .map((flag) => `            ${zshFlagArg(flag)}`);
  return entries.join(' \\\n');
}

/** Zsh completion script. */
function renderZsh(): string {
  const commands = CLI_COMMANDS.map(
    (c) => `    ${shellQuote(`${zshDescribeName(c.name)}:${c.description}`)}`,
  ).join('\n');
  const commandCases = ENCRYPTION_COMMANDS.map(
    (command) => `        ${shellQuote(command.name)})
          _arguments \\
${zshCommandArgs(encryptionCommandFlags(command))}
          ;;`,
  ).join('\n');
  return `#compdef ydb-orm
# zsh completion for ydb-orm

_ydb_orm() {
  local -a commands
  commands=(
${commands}
  )

  _arguments -C \\
    '1:command:->command' \\
    '*::arg:->args'

  case $state in
    command)
      _describe 'ydb-orm command' commands
      ;;
    args)
      case $line[1] in
        completion)
          _values 'shell' ${COMPLETION_SHELLS.join(' ')}
          ;;
${commandCases}
        *)
          _arguments \\
${zshCommandArgs(['--config', '--dir', '--output', '--json', '--as-applied', '--as-reverted', '--verbose', '--help', '-h'])}
          ;;
      esac
      ;;
  esac
}

_ydb_orm "$@"
`;
}

/** Fish completion script. */
function renderFish(): string {
  const lines: string[] = ['# fish completion for ydb-orm', ''];
  lines.push(
    'function __fish_ydb_orm_needs_command',
    '  set -l cmd (commandline -opc)',
    '  if test (count $cmd) -eq 1',
    '    return 0',
    '  end',
    '  return 1',
    'end',
    '',
    '# The command position, skipping leading options and their values.',
    'function __fish_ydb_orm_command',
    '  set -l tokens (commandline -opc)',
    '  set -l i 2',
    '  while test $i -le (count $tokens)',
    '    set -l word $tokens[$i]',
    "    if not string match -q -- '-*' $word",
    '      echo $word',
    '      return 0',
    '    end',
    `    if contains -- $word ${VALUE_FLAG_NAMES.join(' ')}`,
    '      set i (math $i + 2)',
    '    else',
    '      set i (math $i + 1)',
    '    end',
    '  end',
    '  return 1',
    'end',
    '',
    'function __fish_ydb_orm_uses_encryption_command',
    '  set -l cmd (__fish_ydb_orm_command)',
    '  test (count $cmd) -gt 0; and contains -- $cmd ' +
      ENCRYPTION_COMMANDS.map((command) => command.name).join(' '),
    'end',
    '',
    'function __fish_ydb_orm_uses_legacy_command',
    '  set -l cmd (__fish_ydb_orm_command)',
    `  test (count $cmd) -gt 0; and contains -- $cmd ${LEGACY_COMMAND_NAMES.join(' ')}`,
    'end',
    '',
  );
  for (const c of CLI_COMMANDS) {
    lines.push(
      `complete -c ydb-orm -n '__fish_ydb_orm_needs_command' -a ${shellQuote(c.name)} -d ${shellQuote(c.description)}`,
    );
  }
  lines.push('');
  lines.push(
    `complete -c ydb-orm -n '__fish_seen_subcommand_from completion' -a '${COMPLETION_SHELLS.join(' ')}'`,
  );
  lines.push('');
  for (const name of CLI_FLAGS) {
    const flag = getCliFlag(name);
    if (!flag) continue;
    const takesValue = flag.kind === 'value' ? ' -r' : '';
    const fileHint =
      flag.pathKind === 'file' || flag.pathKind === 'directory' ? ' -F' : '';
    const option = name.startsWith('--')
      ? `-l ${name.slice(2)}`
      : `-s ${name.slice(1)}`;
    // Encryption-only candidates are parse errors after a legacy command;
    // legacy-only ones are errors on encryption commands. Shared flags stay
    // unconditional.
    const condition = isEncryptionOnlyFlag(name)
      ? ` -n '${FISH_ENCRYPTION_CONDITION}'`
      : LEGACY_ONLY_FLAG_SET.has(name)
        ? ` -n '${FISH_LEGACY_CONDITION}'`
        : '';
    lines.push(
      `complete -c ydb-orm ${option}${takesValue}${fileHint}${condition} -d ${shellQuote(flag.description)}`,
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * Returns the completion script for the given shell.
 * Throws an Error with a clear message for an unknown shell.
 */
export function renderCompletionScript(shell: string): string {
  switch (shell) {
    case 'bash':
      return renderBash();
    case 'zsh':
      return renderZsh();
    case 'fish':
      return renderFish();
    default:
      throw new Error(
        `Unknown shell: ${shell || '(none)'}. ` +
          `Supported shells: ${COMPLETION_SHELLS.join(', ')}`,
      );
  }
}
