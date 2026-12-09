/**
 * recovery-command.ts — the one owner of the text form of a `pd` recovery command
 * (RulePolicy audit R1, 2026-12).
 *
 * A rule's block message tells the agent to run `pd mode declare|waive`, and the RuleHost
 * gate must then let exactly that text through while refusing everything that only looks
 * like it. Both ends are written here: `renderPdRecoveryCommand` prints a command and
 * `identifyRecoveryControl` reads one back, and the renderer prints only what the
 * recogniser accepts. Before R1 the writer lived in host-runtime and the reader in core:
 * on Windows the gate printed a backslash path its own reader refused (following the
 * instruction was blocked again), and `--reason "\"; <statement>; \""` read as one quoted
 * word although the shells that run it see two statements.
 *
 * The quoting rules follow the KIND of the shim path, never `process.platform`, so a
 * Windows shim is read the same way on every CI runner:
 *
 *   posix    `/opt/pd`      POSIX shells. A backslash escapes a quote inside double quotes;
 *                           `$` and a backtick expand there; a single quote is literal.
 *   windows  `C:\pd.cmd`, `D:/pd.cmd`, `\\server\pd.cmd`
 *                           PowerShell, which hands the line to cmd.exe because the installer
 *                           ships a `.cmd` shim (`node "<entry>" %*`). Measured on PowerShell
 *                           5.1 and 7.6:
 *                           - a backslash is not an escape, so `"` always closes the string;
 *                           - PowerShell drops the quotes of an argument that has no ASCII
 *                             space, and cmd.exe then acts on `& | < > ^ ( ) @` — a second
 *                             command ran; whether an argument is re-quoted is not something
 *                             to lean on (5.1 does not re-quote around U+00A0);
 *                           - cmd.exe expands `%VAR%` inside quotes; PowerShell expands `$`.
 *                           Quotes are therefore no safety boundary on Windows: shell
 *                           operators are refused everywhere, bare words are plain text only,
 *                           and a quoted value may add spaces and inert punctuation.
 *
 * Trust: only an absolute path that the host lists in `trustedPdBinaries` — the shim the
 * installer resolved — is the pd executable. Bare `pd` is found by the shell and may be a
 * same-named script in the working directory.
 *
 * Internal to `runtime/internalization`; the `bash-risk` subpath re-exports the two ends.
 */
import { RECOVERY_CONTROL_SURFACES } from '../activation/recovery-control-surfaces.js';
import { splitSegments, tokenize } from './bash-shell-structure.js';

/** Which shells run a shim, judged by the shape of its absolute path. */
export type PdBinaryKind = 'posix' | 'windows';

export type RecoveryControlCapability = 'pd_status' | 'rulecode_deactivate' | 'mode_declare' | 'mode_waive';

/** `null` when the path is not absolute: the shell would resolve it, exactly as it resolves bare `pd`. */
export function pdBinaryKind(pdBin: string): PdBinaryKind | null {
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(pdBin)) return 'windows';
  return pdBin.startsWith('/') ? 'posix' : null;
}

// ── characters ─────────────────────────────────────────────────────────────
//
// What a command behind a WINDOWS shim may be made of, so that PowerShell, the `.cmd`
// shim and cmd.exe all hand pd exactly these words:
//
//   a bare word        letters, digits  _ . \ / : = + -
//   a value in "…"     the same, plus spaces, plus inert punctuation  , ; ' [ ] { } ~ * ? #
//                      plus text in any script (中文，。、（）！？ are plain text there)
//
//   never, anywhere    ` $ % "          PowerShell's escape and expansion; cmd.exe expands %VAR% in quotes
//                      & | < > ^ ( ) @  cmd.exe operators. PowerShell drops the quotes of an
//                                      argument without a space and cmd.exe then acts on them
//                      !                cmd.exe, when delayed expansion is on
//                      “ ” ‘ ’          the curly quotes PowerShell reads as quotes (U+2018–U+201F)
//                      separators and format characters (NBSP, U+3000, zero-width, bidi)
//                      control characters, and a value ending in a backslash
//
// A value with such a character is not refused to be awkward: it travels in a file
// instead (`pd mode waive --reason-file`, under .principles/modes/). A POSIX shim keeps
// POSIX rules, where all of these are literal inside double quotes except ` $ " and `.

/** ASCII that every shell involved passes through untouched, quoted or not. */
const PLAIN_ASCII = /^[A-Za-z0-9_.\\/:=+-]$/;
/** Text in any script: a CJK path or reason is plain text too. Separators, controls and format characters are not. */
const PLAIN_OTHER = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
/** The curly quotes PowerShell reads as quote characters; a POSIX shell sees ordinary text. */
const POWERSHELL_QUOTES = /[\u2018-\u201F]/;

function isPlainCharacter(character: string): boolean {
  if (PLAIN_ASCII.test(character)) return true;
  const code = character.codePointAt(0) ?? 0;
  return code >= 0x80 && PLAIN_OTHER.test(character) && !POWERSHELL_QUOTES.test(character);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

// ── reading one command ────────────────────────────────────────────────────

/** One word of a command as its shell passes it to pd, and how it was written. */
interface Word {
  readonly text: string;
  /** `bare`; `double` = written inside `"…"`; `any` = a POSIX shim, where quotes only group characters. */
  readonly quoting: 'bare' | 'double' | 'any';
}

interface ReadCommand {
  readonly executable: string;
  readonly args: readonly Word[];
}

/**
 * True when a POSIX shell would do anything to the command text beyond splitting it into the
 * words the tokenizer sees: expansion (`$`, backtick, glob, brace, tilde), escapes, comments,
 * history, control characters. Quoted text is literal for the shell, so operators and
 * punctuation inside quotes are fine; `$` and backtick are not (double quotes expand them).
 */
function hasPosixShellExpansionOrControl(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] as string;
    const code = character.charCodeAt(0);
    if (code === 127 || (code < 32 && !(code === 9 && quote === null))) return true;
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (character === '\\' && index + 1 < command.length && '"\\$`'.includes(command[index + 1] as string)) {
        index += 1;
        continue;
      }
      if (character === '"') quote = null;
      else if (character === '$' || character === '`') return true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if ('\\$`*?~{}[]#!'.includes(character)) return true;
  }
  return false;
}

/** The one simple command a POSIX shell runs, or null for anything it would expand, chain or redirect. */
function readPosixCommand(command: string): ReadCommand | null {
  if (hasPosixShellExpansionOrControl(command)) return null;
  const tokens = tokenize(command);
  if (tokens === null) return null;
  const segments = splitSegments(tokens);
  const [segment, ...otherSegments] = segments ?? [];
  if (segment === undefined || otherSegments.length > 0 || segment.unsupported
    || segment.hasOutputRedirect || segment.hasInputRedirect || segment.substitutions.length > 0
    || segment.command === null) return null;
  return { executable: segment.command, args: segment.args.map((text) => ({ text, quoting: 'any' as const })) };
}

/**
 * ASCII that PowerShell and cmd.exe both leave alone wherever it stands — also when it
 * reaches the shim without quotes (measured). Kept out of bare words, where PowerShell
 * itself reads `,` `;` `'` `[` `]` `{` `}` as argument syntax; inside `"…"` it is text.
 */
const INERT_PUNCTUATION = /[,;=[\]{}'~*?#]/;

/** Text inside `"…"`: plain characters, spaces and inert punctuation. A backslash before the closing quote would move the argument boundary of the program behind the shim. */
function isWindowsQuotedText(text: string): boolean {
  if (text.endsWith('\\')) return false;
  for (const character of text) {
    if (character === ' ' || INERT_PUNCTUATION.test(character)) continue;
    if (!isPlainCharacter(character)) return false;
  }
  return true;
}

function isWindowsBareWord(word: string): boolean {
  if (word.length === 0) return false;
  for (const character of word) {
    if (!isPlainCharacter(character)) return false;
  }
  return true;
}

/**
 * The words PowerShell would hand to a `.cmd` shim. Accepted: a bare or `"…"`-quoted command
 * word (the latter only behind the `&` call operator), bare words and `"…"`-quoted arguments.
 * A quote is never an escape, single quotes, partial quoting (`--reason="x"`, `"x"mode`) and
 * every character outside the plain set are refused: each one is read differently by
 * PowerShell, by cmd.exe behind the shim, or by a POSIX reader of the same text.
 */
function readWindowsCommand(command: string): ReadCommand | null {
  const words: Word[] = [];
  let callOperator = false;
  let index = 0;
  while (index < command.length) {
    const character = command[index] as string;
    if (character === ' ') {
      index += 1;
    } else if (character === '&' && index === 0) {
      callOperator = true;
      index += 1;
    } else if (character === '"') {
      const end = command.indexOf('"', index + 1);
      if (end === -1) return null;
      const after = command[end + 1];
      if (after !== undefined && after !== ' ') return null;
      const text = command.slice(index + 1, end);
      if (!isWindowsQuotedText(text)) return null;
      words.push({ text, quoting: 'double' });
      index = end + 1;
    } else {
      let end = index;
      while (end < command.length && command[end] !== ' ' && command[end] !== '"') end += 1;
      const text = command.slice(index, end);
      if (command[end] === '"' || !isWindowsBareWord(text)) return null;
      words.push({ text, quoting: 'bare' });
      index = end;
    }
  }
  const [first, ...rest] = words;
  if (first === undefined) return null;
  if (callOperator ? first.quoting !== 'double' : first.quoting !== 'bare') return null;
  return { executable: first.text, args: rest };
}

// ── trust ──────────────────────────────────────────────────────────────────

/** Comparison key of an executable path: `/` separators and lower case on Windows, as the file system spells them. */
function executableKey(value: string, kind: PdBinaryKind): string {
  return kind === 'windows' ? value.replace(/\\/g, '/').toLowerCase() : value;
}

/** No `.`, `..` or empty segment: the path names exactly one file, not one reached by navigation. */
function hasPlainSegments(value: string, kind: PdBinaryKind): boolean {
  const parts = value.split(kind === 'windows' ? /[\\/]/ : /\//);
  // An absolute path starts with its separator, so its first segment is the (empty) root.
  const root = kind === 'windows' ? '\\\\' : '/';
  const named = value.startsWith(root) ? parts.slice(1) : parts;
  return named.every((part) => part !== '' && part !== '.' && part !== '..');
}

function isTrustedPdExecutable(executable: string, kind: PdBinaryKind, trustedPdBinaries: readonly string[] | undefined): boolean {
  if (trustedPdBinaries === undefined || pdBinaryKind(executable) !== kind || !hasPlainSegments(executable, kind)) return false;
  const key = executableKey(executable, kind);
  return trustedPdBinaries.some((trusted) => pdBinaryKind(trusted) === kind && hasPlainSegments(trusted, kind) && executableKey(trusted, kind) === key);
}

// ── grammar ────────────────────────────────────────────────────────────────

/** Options each `pd mode` subcommand registers in pd-cli (`mode.ts`); the value is the option's canonical key. */
const MODE_VALUE_OPTIONS: Readonly<Record<'declare' | 'waive', ReadonlyMap<string, string>>> = {
  declare: new Map([
    ['--workspace', 'workspace'], ['-w', 'workspace'], ['--project', 'project'], ['--session', 'session'],
    ['--file', 'file'], ['--host', 'host'],
  ]),
  waive: new Map([
    ['--workspace', 'workspace'], ['-w', 'workspace'], ['--project', 'project'], ['--session', 'session'],
    ['--rule', 'rule'], ['--reason', 'reason'], ['--reason-file', 'reasonFile'], ['--host', 'host'], ['--lang', 'lang'],
  ]),
};

const ACTIVATION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/;

/**
 * The registered `pd activation` surfaces, a deliberately narrow literal grammar: exact
 * registered words, an optional trailing `-w|--workspace <path>`, and any literal
 * non-option activation id in the slot where the registry shows its probe id.
 */
function identifyActivation(args: readonly Word[]): 'pd_status' | 'rulecode_deactivate' | undefined {
  const words = args.map((word) => word.text);
  const workspaceIndex = words.findIndex((word) => word === '-w' || word === '--workspace');
  if (workspaceIndex !== -1) {
    const workspace = words[workspaceIndex + 1];
    if (workspaceIndex !== words.length - 2 || workspace === undefined || workspace === '' || workspace.startsWith('-')) return undefined;
    words.splice(workspaceIndex, 2);
  }
  for (const surface of RECOVERY_CONTROL_SURFACES) {
    if (surface.channel !== 'cli' || !surface.cliCommand) continue;
    if (surface.capabilityId !== 'pd_status' && surface.capabilityId !== 'rulecode_deactivate') continue;
    const registered = tokenize(surface.cliCommand);
    if (!registered || registered.length !== words.length + 1) continue;
    const matches = registered.slice(1).every((token, position) => {
      const word = words[position] ?? '';
      // The registry's recovery-probe value occupies the activation-id slot;
      // only a literal, non-option ID may replace it.
      if (surface.capabilityId === 'rulecode_deactivate' && registered[position] === '--activation-id') return ACTIVATION_ID.test(word);
      return token === word;
    });
    if (matches) return surface.capabilityId;
  }
  return undefined;
}

/**
 * `mode declare|waive` followed by that subcommand's own options (any order, `--opt value`
 * or `--opt=value`). Chaining, redirection, substitution, expansion, unknown options,
 * positional arguments, repeated options and options without a value all leave the marker unset.
 */
function identifyMode(args: readonly Word[], bareOptionsOnly: boolean): 'mode_declare' | 'mode_waive' | undefined {
  const [mode, subcommand, ...rest] = args;
  if (mode === undefined || mode.text !== 'mode') return undefined;
  if (subcommand === undefined || (subcommand.text !== 'declare' && subcommand.text !== 'waive')) return undefined;
  // PowerShell passes `"--json"` as `--json`; only the bare spelling is read, the one the renderer prints.
  if (bareOptionsOnly && (mode.quoting !== 'bare' || subcommand.quoting !== 'bare')) return undefined;
  const valueOptions = MODE_VALUE_OPTIONS[subcommand.text];
  const seen = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index] as Word;
    if (bareOptionsOnly && word.quoting !== 'bare') return undefined;
    const option = word.text;
    let key: string | undefined;
    if (option === '--json') {
      key = 'json';
    } else if (option.startsWith('--') && option.includes('=')) {
      const equals = option.indexOf('=');
      key = valueOptions.get(option.slice(0, equals));
      if (key === undefined || equals === option.length - 1) return undefined;
    } else {
      key = valueOptions.get(option);
      const value = rest[index + 1];
      if (key === undefined || value === undefined || value.text.length === 0 || value.text.startsWith('-')) return undefined;
      index += 1;
    }
    if (seen.has(key)) return undefined;
    seen.add(key);
  }
  return subcommand.text === 'declare' ? 'mode_declare' : 'mode_waive';
}

/** Characters a POSIX shell could act on even inside quotes; the activation surfaces accept none of them. */
const POSIX_NARROW_LITERAL = /[\\$`|;&<>()*?~{}]/;
/** The activation surfaces on a Windows shim accept letters, digits, path punctuation and — inside quotes — spaces. */
function isWindowsActivationWord(word: Word): boolean {
  for (const character of word.text) {
    if (character === ' ') {
      if (word.quoting !== 'double') return false;
    } else if (!/[A-Za-z0-9_.\\/:=-]/.test(character)) {
      return false;
    }
  }
  return true;
}

interface ReadInvocation {
  readonly kind: PdBinaryKind;
  readonly read: ReadCommand;
  readonly rawCommand: string;
  readonly trustedPdBinaries: readonly string[] | undefined;
}

function identifyReadCommand(invocation: ReadInvocation): RecoveryControlCapability | undefined {
  const { kind, read, rawCommand, trustedPdBinaries } = invocation;
  if (!isTrustedPdExecutable(read.executable, kind, trustedPdBinaries)) return undefined;
  const [noun] = read.args;
  if (noun === undefined) return undefined;
  if (noun.text === 'mode') return identifyMode(read.args, kind === 'windows');
  if (noun.text !== 'activation') return undefined;
  if (kind === 'posix') {
    // Reject shell structure and expansion even inside quotes. A narrower literal
    // subset is preferable to granting control authority to ambiguous shell input.
    if (POSIX_NARROW_LITERAL.test(rawCommand) || hasControlCharacter(rawCommand)) return undefined;
  } else if (!read.args.every(isWindowsActivationWord)) {
    return undefined;
  }
  return identifyActivation(read.args);
}

/**
 * Host-owned recognition of one registered `pd` recovery command: the installer-owned
 * absolute shim (which the caller must list as trusted), `mode` or `activation`, and that
 * command's own options. The whole command must be that one invocation.
 *
 * This is not a read-only classification or a general PD command exemption. A POSIX shim
 * is read with POSIX quoting and a Windows shim with PowerShell/cmd.exe quoting; a path of
 * one kind is never read with the other's rules.
 */
export function identifyRecoveryControl(
  command: string,
  trustedPdBinaries?: readonly string[],
): RecoveryControlCapability | undefined {
  const posix = readPosixCommand(command);
  if (posix !== null && pdBinaryKind(posix.executable) === 'posix') {
    return identifyReadCommand({ kind: 'posix', read: posix, rawCommand: command, trustedPdBinaries });
  }
  const windows = readWindowsCommand(command);
  if (windows !== null && pdBinaryKind(windows.executable) === 'windows') {
    return identifyReadCommand({ kind: 'windows', read: windows, rawCommand: command, trustedPdBinaries });
  }
  return undefined;
}

// ── writing one command ────────────────────────────────────────────────────

export interface PdRecoveryCommandInput {
  /** The installer-owned absolute shim path, exactly as the host resolved it and never pre-quoted. */
  readonly pdBin: string;
  /** The registered command after the executable, e.g. `['mode', 'declare']`. */
  readonly command: readonly string[];
  /** Options in the order they are printed, each as `[name, value]`. */
  readonly options: readonly (readonly [name: string, value: string])[];
}

export type RenderedPdRecoveryCommand =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly reason: 'pd_binary_unrenderable' | 'argument_unrenderable'; readonly argument: string };

/** A value printed inside `"…"`: it must not be able to end the quote, expand, or be re-split by a shell behind the shim. */
function isRenderableValue(value: string, kind: PdBinaryKind): boolean {
  if (value.length === 0 || value.startsWith('-') || hasControlCharacter(value)) return false;
  if (kind === 'windows') return isWindowsQuotedText(value);
  if (value.endsWith('\\')) return false;
  for (const character of value) {
    if (character === '"' || character === '`' || character === '$') return false;
  }
  return true;
}

/** A word printed without quotes: the command words and the option names. */
function isRenderableBareWord(word: string, kind: PdBinaryKind): boolean {
  if (word.length === 0 || word.includes(' ')) return false;
  if (kind === 'windows') return isWindowsBareWord(word);
  return /^[A-Za-z0-9_./:=-]+$/.test(word);
}

/**
 * Print one `pd` recovery command for the agent to run: the trusted shim (quoted, and on
 * PowerShell behind the call operator, when its path has a space), then the command words,
 * then every option as `name "value"`. Whatever the recogniser of the same module would not
 * accept is not printed at all, so a hint is always a recovery control for its own gate.
 */
export function renderPdRecoveryCommand(input: PdRecoveryCommandInput): RenderedPdRecoveryCommand {
  const kind = pdBinaryKind(input.pdBin);
  if (kind === null || !isRenderableValue(input.pdBin, kind)) return { ok: false, reason: 'pd_binary_unrenderable', argument: input.pdBin };
  const bareWords = [...input.command, ...input.options.map(([name]) => name)];
  for (const word of bareWords) {
    if (!isRenderableBareWord(word, kind)) return { ok: false, reason: 'argument_unrenderable', argument: word };
  }
  for (const [, value] of input.options) {
    if (!isRenderableValue(value, kind)) return { ok: false, reason: 'argument_unrenderable', argument: value };
  }
  const quoted = `"${input.pdBin}"`;
  const executable = kind === 'windows'
    ? (isWindowsBareWord(input.pdBin) ? input.pdBin : `& ${quoted}`)
    : (isRenderableBareWord(input.pdBin, kind) ? input.pdBin : quoted);
  const command = [executable, ...input.command, ...input.options.map(([name, value]) => `${name} "${value}"`)].join(' ');
  if (identifyRecoveryControl(command, [input.pdBin]) === undefined) {
    return { ok: false, reason: 'argument_unrenderable', argument: input.command.join(' ') };
  }
  return { ok: true, command };
}
