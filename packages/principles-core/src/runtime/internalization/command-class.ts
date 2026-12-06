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
 */
import { findGitSubcommand, parseShellSegments, type ShellSegmentView } from './bash-shell-structure.js';

export type CommandClass = 'vcs_commit' | 'vcs_publish' | 'vcs_rewrite';

export type CommandClassification =
  | { readonly classes: readonly CommandClass[] }
  | { readonly unparsed: true };

const CLASS_ORDER: readonly CommandClass[] = ['vcs_commit', 'vcs_publish', 'vcs_rewrite'];

const PUSH_FORCE_LONG = ['--force', '--force-with-lease', '--force-if-includes'];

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

function classifySegment(segment: ShellSegmentView): SegmentResult {
  if (segment.unsupported) return 'unparsed';
  const { command, args } = segment;
  if (command === null || command === '') return 'none';
  // A variable or glob in the command word hides what actually runs.
  if (/[$*?[{]/.test(command)) return 'unparsed';
  if (command === 'git') return classifyGit(args);
  if (command === 'gh' && args[0] === 'pr' && (args[1] === 'create' || args[1] === 'merge')) return 'vcs_publish';
  return 'none';
}

export function classifyCommand(command: string): CommandClassification {
  if (command.trim() === '') return { classes: [] };
  try {
    const segments = parseShellSegments(command);
    if (segments === null) return { unparsed: true };
    const found = new Set<CommandClass>();
    for (const segment of segments) {
      const result = classifySegment(segment);
      if (result === 'unparsed') return { unparsed: true };
      if (result !== 'none') found.add(result);
    }
    return { classes: CLASS_ORDER.filter((c) => found.has(c)) };
  } catch {
    // The parser is total on strings; reaching this means an unforeseen shape.
    // Report it as unparsed so the fact is unknown rather than falsely empty.
    return { unparsed: true };
  }
}
