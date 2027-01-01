/**
 * command-class.ts: Command_Classifier (rule-policy Requirement 7; design.md §7).
 *
 * Pure function. Names the version-control effect of a shell command so rules can
 * say "before committing" without matching command text. Segmentation, quoting
 * and git global-option parsing are reused from `bash-risk.ts` (one parser).
 *
 * Contract:
 *   - Each simple command in the chain is classified on its own; the result is the
 *     union. Quoted text is data: `echo "git commit"` is not a commit.
 *   - Only a positively recognized shape yields a class. Anything else is
 *     "no class", never a guess. Structure that cannot be interpreted reliably
 *     (the cases `bash-risk` rates `unknown` structurally) yields `{ unparsed: true }`
 *     so the fact becomes unknown instead of silently empty.
 *   - A forced push counts as `vcs_rewrite` only, never also as `vcs_publish`.
 *   - The program is recognized by its name as the shell runs it: `git.exe`,
 *     `C:\Program Files\Git\cmd\git.exe` and `/usr/bin/git` are `git`; leading
 *     `NAME=value` assignments prefix it. A command wrapped in another program
 *     (`cmd /c git push`, `bash -c "…"`, `sudo git push`, `env git push`), one whose
 *     program is written with a backslash outside quotes, or one carrying a backtick
 *     is unknown, never "no class": the words that really run are not the words
 *     written (RulePolicy audit R1).
 */
import { COMMAND_WRAPPERS, findGitSubcommand, parseShellSegments, type ShellSegmentView } from './bash-shell-structure.js';

export type CommandClass = 'vcs_commit' | 'vcs_publish' | 'vcs_rewrite';

export type CommandUnparsedReason =
  | 'backtick_ambiguity'
  | 'wrapper_command'
  | 'unparseable_shell_syntax'
  | 'windows_path_command'
  | 'unsupported_segment';

export type CommandClassification =
  | { readonly classes: readonly CommandClass[] }
  | { readonly unparsed: true; readonly unparsedReason?: CommandUnparsedReason };

const CLASS_ORDER: readonly CommandClass[] = ['vcs_commit', 'vcs_publish', 'vcs_rewrite'];

const PUSH_FORCE_LONG = ['--force', '--force-with-lease', '--force-if-includes'];

/** A leading `NAME=value` word: an environment assignment for the command that follows it. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Redacted trajectory paths are data words, not shell redirection operators.
 * Only the exact placeholder spelling is normalized, and only for this classifier;
 * recovery-control and bash-risk parsing continue to read the original command text.
 */
const REDACTED_PATH_PLACEHOLDER = /<path:[^<>\s]*>/g;
const REDACTED_PATH_WORD = 'pd_redacted_path';

function normalizeRedactedPathPlaceholders(command: string): string {
  return command.replace(REDACTED_PATH_PLACEHOLDER, REDACTED_PATH_WORD);
}

/** Combined short options such as `-fd` / `-uf`; `--` long options never match. */
function hasShortFlag(args: readonly string[], flag: string): boolean {
  return args.some((a) => /^-[A-Za-z0-9]+$/.test(a) && a.includes(flag));
}

function hasLongOption(args: readonly string[], names: readonly string[]): boolean {
  return args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
}

function isForcePush(args: readonly string[]): boolean {
  // A `+refspec` also forces the update of that ref.
  return hasLongOption(args, PUSH_FORCE_LONG) || hasShortFlag(args, 'f') || args.some((a) => a.startsWith('+') && a.length > 1);
}

/** The program as the shell names it, whatever path or Windows suffix it was spelled with. */
function programName(commandWord: string): string {
  const basename = commandWord.slice(Math.max(commandWord.lastIndexOf('/'), commandWord.lastIndexOf('\\')) + 1);
  return basename.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

/**
 * PowerShell's escape character; a POSIX shell reads the same mark as command
 * substitution. The two shells run different commands, so the text is not read.
 * Inside single quotes it is literal in both.
 */
function hasBacktickOutsideSingleQuotes(command: string): boolean {
  let singleQuoted = false;
  for (const character of command) {
    if (character === "'") singleQuoted = !singleQuoted;
    else if (character === '`' && !singleQuoted) return true;
  }
  return false;
}

/**
 * A backslash in command position is a path separator to cmd.exe and PowerShell and an
 * escape to a POSIX shell: `C:\Windows\System32\cmd.exe` runs the command interpreter
 * there and a program named `C:WindowsSystem32cmd.exe` nowhere. Which program runs is not
 * known, so the text is not read. Both shells agree on a quoted word
 * (`"C:\Program Files\git.exe"`), and a backslash among the arguments is data.
 */
function hasBackslashInCommandPosition(command: string): boolean {
  let quote: '"' | "'" | null = null;
  // True while the word being read, or the next one, is the program.
  let commandPosition = true;
  let word = '';
  let started = false;
  const endWord = (): void => {
    // `NAME=value` in front of the program keeps the command position for the next word.
    commandPosition = commandPosition && ENV_ASSIGNMENT.test(word);
    word = '';
    started = false;
  };
  for (const character of command) {
    if (quote !== null) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (character === ' ' || character === '\t') {
      if (started) endWord();
    } else if (';|&()\n\r'.includes(character)) {
      endWord();
      commandPosition = true;
    } else {
      started = true;
      if (commandPosition) {
        if (character === '\\') return true;
        word += character;
      }
    }
  }
  return false;
}

type SegmentResult = CommandClass | 'none' | 'unparsed';

function classifyGit(args: readonly string[]): SegmentResult {
  if (args.length === 0) return 'none';
  const found = findGitSubcommand(args);
  // An option we cannot skip sits where the subcommand should be.
  if (found === undefined) return 'unparsed';
  switch (found.sub) {
    case 'commit':
      return 'vcs_commit';
    case 'push':
      return isForcePush(found.rest) ? 'vcs_rewrite' : 'vcs_publish';
    case 'reset':
      return found.rest.includes('--hard') ? 'vcs_rewrite' : 'none';
    case 'clean':
      return hasShortFlag(found.rest, 'f') || hasLongOption(found.rest, ['--force']) ? 'vcs_rewrite' : 'none';
    default:
      return 'none';
  }
}

function classifyGh(args: readonly string[]): SegmentResult {
  // A global option before `pr` (repository, host, repo) can only be skipped by reading
  // every gh option: not attempted, so the segment is unknown rather than "no class".
  if (args[0]?.startsWith('-') || (args[0] === 'pr' && (args[1] === undefined || args[1].startsWith('-')))) return 'unparsed';
  return args[0] === 'pr' && (args[1] === 'create' || args[1] === 'merge') ? 'vcs_publish' : 'none';
}

function classifySegment(segment: ShellSegmentView): SegmentResult {
  if (segment.unsupported) return 'unparsed';
  const { command, args } = segment;
  if (command === null || command === '') return 'none';
  // A variable or glob in the command word hides what actually runs.
  if (/[$*?[{]/.test(command)) return 'unparsed';
  const words = [command, ...args];
  let program = words[0] as string;
  let programArgs = words.slice(1);
  while (ENV_ASSIGNMENT.test(program) && programArgs.length > 0) {
    program = programArgs[0] as string;
    programArgs = programArgs.slice(1);
  }
  const name = programName(program);
  if (COMMAND_WRAPPERS.has(name)) return 'unparsed';
  if (name === 'git') return classifyGit(programArgs);
  if (name === 'gh') return classifyGh(programArgs);
  return 'none';
}

const QUOTED_TEXT_WORD = 'pd_quoted_text';

/**
 * Remove quoted data while preserving a word boundary where the quote appeared.
 * This is not a shell parser: it is only the input to the positive-only fallback,
 * so text inside quotes can never become a version-control class by accident.
 */
function stripQuotedText(command: string): string | null {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const character = command[i] as string;
    if (quote !== null) {
      if (quote === '"' && character === '\\') {
        i += 1;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      out += QUOTED_TEXT_WORD;
      continue;
    }
    out += character;
  }
  return quote === null ? out : null;
}

function hasBareAmpersand(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '&' && text[i - 1] !== '&' && text[i + 1] !== '&') return true;
  }
  return false;
}

function isFallbackGitProgram(word: string): boolean {
  const lower = word.toLowerCase();
  if (lower === 'git' || lower === 'git.exe') return true;
  // In the fallback a leading backslash may be a POSIX escape rather than a Windows
  // separator. Accept only spellings that positively identify a Windows path: a drive
  // or UNC prefix, with git as the final path component.
  const backslash = String.fromCharCode(92);
  const isDrivePath = /^[a-z]:/.test(lower) && (lower[2] === '/' || lower[2] === backslash);
  const isUncPath = lower.startsWith(backslash + backslash);
  if (!isDrivePath && !isUncPath) return false;
  const normalized = lower.replaceAll('/', backslash);
  return normalized.endsWith(`${backslash}git`) || normalized.endsWith(`${backslash}git.exe`);
}

function positiveGitClass(tokens: readonly string[]): CommandClass | 'none' {
  if (tokens.length === 0 || !isFallbackGitProgram(tokens[0] as string)) return 'none';
  const found = findGitSubcommand(tokens.slice(1));
  if (found === undefined) return 'none';
  if (found.sub === 'commit') return 'vcs_commit';
  if (found.sub === 'push') return isForcePush(found.rest) ? 'vcs_rewrite' : 'vcs_publish';
  return 'none';
}

/**
 * Last-resort recognition for Windows/PowerShell text the POSIX structural parser
 * rejects as a whole. This never converts an unrecognised command into "no class":
 * it only adds classes for a git invocation that starts a command segment. Wrapper
 * programs still do not qualify because the first word must be git itself.
 */
function positiveOnlyFallback(command: string, reason: CommandUnparsedReason = 'unparseable_shell_syntax'): CommandClassification {
  const found = new Set<CommandClass>();
  const stripped = stripQuotedText(command);
  if (stripped === null || hasBareAmpersand(stripped)) return { unparsed: true, unparsedReason: reason };
  const segments = stripped.split(/\r?\n|;|&&|\|\||\|/);
  const tokenized = segments.map((segment) => segment.trim().split(/\s+/).filter((token) => token.length > 0));
  if (tokenized.some((tokens) => tokens.length > 0 && COMMAND_WRAPPERS.has(programName(tokens[0] as string)))) {
    return { unparsed: true, unparsedReason: 'wrapper_command' };
  }
  for (const tokens of tokenized) {
    const result = positiveGitClass(tokens);
    if (result !== 'none') found.add(result);
  }
  const classes = CLASS_ORDER.filter((c) => found.has(c));
  return classes.length > 0 ? { classes } : { unparsed: true, unparsedReason: reason };
}

export function classifyCommand(command: string): CommandClassification {
  if (command.trim() === '') return { classes: [] };
  // A backtick has opposite meanings in POSIX shells and PowerShell. Even a visible
  // git-looking word is not a positive proof under that ambiguity, so this stays unknown.
  if (hasBacktickOutsideSingleQuotes(command)) return { unparsed: true, unparsedReason: 'backtick_ambiguity' };
  if (hasBackslashInCommandPosition(command)) return positiveOnlyFallback(command, 'windows_path_command');
  try {
    const segments = parseShellSegments(normalizeRedactedPathPlaceholders(command));
    if (segments === null) return positiveOnlyFallback(command, 'unparseable_shell_syntax');
    const found = new Set<CommandClass>();
    for (const segment of segments) {
      const result = classifySegment(segment);
      if (result === 'unparsed') return positiveOnlyFallback(command, 'unsupported_segment');
      if (result !== 'none') found.add(result);
    }
    return { classes: CLASS_ORDER.filter((c) => found.has(c)) };
  } catch {
    // The parser is total on strings; reaching this means an unforeseen shape.
    // Positive proof may still survive when the shape is a Windows command line;
    // otherwise report unknown rather than falsely empty.
    return positiveOnlyFallback(command, 'unparseable_shell_syntax');
  }
}
