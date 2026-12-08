/**
 * Declaration evidence cross-check (Requirement 18.1/18.2; design.md §18).
 *
 * Pure, deterministic scoring. The caller supplies the current session's
 * declaration-time history in oldest-first order, already limited to rows before
 * the declaration. Scores compare the declaration's self-reported evidence with
 * what the host trajectory proves happened:
 *
 * - reference: distinct project-relative paths cited by investigate evidence
 *   that a non-blocked read/search call accessed (an access path equal to the
 *   cited file, or a search/read directory containing it);
 * - command: first shell fragments claimed by pass/fail verify checks that
 *   appear in a non-blocked execute call after the last substantive write.
 *
 * `.principles/modes/` writes are not substantive writes for this score: the
 * declaration file is normally written after verification, and counting it
 * would make the command score structurally impossible. Writes with unknown
 * targets remain substantive (fail closed).
 */
import { splitSegments, tokenize } from '../bash-shell-structure.js';
import type { CanonicalKind } from '../rule-context-v2.js';
import type { CognitiveActId } from './cognitive-acts.js';
import type { ModeDeclarationV1 } from './mode-declaration.js';

export interface CredibilityToolCall {
  readonly kind: CanonicalKind;
  readonly outcome: string;
  /** Shell command text for execute rows. */
  readonly command?: string | undefined;
  /**
   * Project-relative access path(s): read target or search root for read/search;
   * write target(s) for write. Absolute/unproven paths are ignored by the pure
   * matcher, except that a write with no usable target still counts as a write.
   */
  readonly accessPaths?: readonly string[] | undefined;
}

export interface DeclarationCrossCheckInput {
  readonly declaration: ModeDeclarationV1;
  /** Oldest-first session history before the declaration write. */
  readonly calls: readonly CredibilityToolCall[];
  readonly platform: string;
}

export type DeclarationCrossCheck = Partial<Record<CognitiveActId, {
  readonly kind: 'reference' | 'command';
  readonly score: number | null;
}>>;

const MODE_DECLARATION_WRITE_PREFIX = '.principles/modes/';
const WINDOWS_INVALID_PATH_CHARS = /[<>:"|?*]/;

function hasControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) < 32) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function casefold(path: string, platform: string): string {
  return platform === 'win32' ? path.toLowerCase() : path;
}

function stripEvidenceDecoration(token: string): string {
  let text = token.trim();
  text = text.replace(/#L\d+(?:-L?\d+)?$/i, '');
  text = text.replace(/:\d+(?::\d+)?$/, '');
  text = text.replace(/[.,;:]+$/, '');
  return text;
}

/** Canonicalize a syntactically project-relative path; reject absolute, escaping and invalid forms. */
function canonicalProjectRelativePath(token: string, platform: string): string | null {
  const stripped = stripEvidenceDecoration(token);
  if (stripped.length === 0 || stripped.includes('://') || stripped.startsWith('~/')) return null;
  let text = stripped.replace(/\\/g, '/');
  if (text.startsWith('/') || /^[A-Za-z]:\//.test(text) || /^[A-Za-z]:$/.test(text)) return null;
  while (text.startsWith('./')) text = text.slice(2);
  while (text.endsWith('/') && text.length > 1) text = text.slice(0, -1);
  if (text.length === 0 || WINDOWS_INVALID_PATH_CHARS.test(text) || hasControlChars(text)) return null;
  const segments = text.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '..' || WINDOWS_INVALID_PATH_CHARS.test(segment))) return null;
  const normalized = segments.filter((segment) => segment !== '.').join('/');
  return normalized.length === 0 ? null : casefold(normalized, platform);
}

/**
 * Conservative lexical parse of one free-text token as a cited file path. Free
 * text cannot prove that an extensionless bare word is a file, so bare words
 * need a file extension; slash-containing relative paths are accepted without one.
 */
function parseProjectRelativePath(token: string, platform: string): string | null {
  const normalized = canonicalProjectRelativePath(token, platform);
  if (normalized === null) return null;
  if (!normalized.includes('/') && !/\.[A-Za-z0-9]{1,16}$/.test(normalized)) return null;
  return normalized;
}

/**
 * Structured trajectory access paths are already paths, not free text. A bare
 * directory such as `src` is therefore valid evidence even though the same bare
 * word is not parseable as a file citation inside prose.
 */
function parseAccessPath(token: string, platform: string): string | null {
  if (token === '.') return '.';
  return canonicalProjectRelativePath(token, platform);
}

function parseEvidencePaths(evidence: string, platform: string): readonly string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const rawToken of evidence.split(/[\s`"'()[\]{}<>;,!?]+/)) {
    const parsed = parseProjectRelativePath(rawToken, platform);
    if (parsed !== null && !seen.has(parsed)) {
      seen.add(parsed);
      paths.push(parsed);
    }
  }
  return paths;
}

function accessContains(accessPath: string, citedPath: string): boolean {
  if (accessPath === '.') return true;
  return accessPath === citedPath || citedPath.startsWith(`${accessPath}/`);
}

function usableAccessPaths(call: CredibilityToolCall, platform: string): readonly string[] {
  if (call.accessPaths === undefined) return [];
  const parsed: string[] = [];
  for (const raw of call.accessPaths) {
    const access = parseAccessPath(raw, platform);
    if (access !== null && !parsed.includes(access)) parsed.push(access);
  }
  return parsed;
}

function happened(call: CredibilityToolCall): boolean {
  return call.outcome !== 'blocked';
}

function referenceScore(input: DeclarationCrossCheckInput): number | null {
  const investigate: unknown = input.declaration.acts.investigate;
  if (!isRecord(investigate) || !Array.isArray(investigate.findings)) return null;
  const cited = new Set<string>();
  for (const finding of investigate.findings) {
    if (!isRecord(finding) || typeof finding.evidence !== 'string') continue;
    for (const path of parseEvidencePaths(finding.evidence, input.platform)) cited.add(path);
  }
  if (cited.size === 0) return null;

  const accessPaths = input.calls
    .filter((call) => happened(call) && (call.kind === 'read' || call.kind === 'search'))
    .flatMap((call) => usableAccessPaths(call, input.platform));
  let accessed = 0;
  for (const path of cited) {
    if (accessPaths.some((access) => accessContains(access, path))) accessed += 1;
  }
  return accessed / cited.size;
}

function firstCommandKey(commandText: string): string | null {
  const tokens = tokenize(commandText);
  if (tokens === null) return null;
  const segments = splitSegments(tokens);
  const first = segments?.[0];
  if (first === undefined || first.unsupported || first.command === null) return null;
  const subcommand = first.args.find((arg) => !arg.startsWith('-'));
  return subcommand === undefined ? first.command : `${first.command} ${subcommand}`;
}

function isModeDeclarationWrite(call: CredibilityToolCall, platform: string): boolean {
  const paths = usableAccessPaths(call, platform);
  return paths.length > 0 && paths.every((path) => path.startsWith(MODE_DECLARATION_WRITE_PREFIX));
}

function commandScore(input: DeclarationCrossCheckInput): number | null {
  const verify: unknown = input.declaration.acts.verify;
  if (!isRecord(verify) || !Array.isArray(verify.checks)) return null;
  const claimed = new Set<string>();
  for (const check of verify.checks) {
    if (!isRecord(check) || typeof check.how !== 'string') continue;
    if (check.result === 'not_run') continue;
    const key = firstCommandKey(check.how);
    if (key !== null) claimed.add(key);
  }
  if (claimed.size === 0) return null;

  let lastWriteIndex = -1;
  input.calls.forEach((call, index) => {
    if (call.kind !== 'write' || !happened(call) || isModeDeclarationWrite(call, input.platform)) return;
    lastWriteIndex = index;
  });

  const executed = new Set<string>();
  for (const call of input.calls.slice(lastWriteIndex + 1)) {
    if (!happened(call) || call.kind !== 'execute' || typeof call.command !== 'string') continue;
    const key = firstCommandKey(call.command);
    if (key !== null) executed.add(key);
  }
  let matched = 0;
  for (const key of claimed) {
    if (executed.has(key)) matched += 1;
  }
  return matched / claimed.size;
}

/** Compute only the cross-check entries for acts present in the declaration. */
export function computeDeclarationCrossCheck(input: DeclarationCrossCheckInput): DeclarationCrossCheck {
  const out: DeclarationCrossCheck = {};
  if (Object.hasOwn(input.declaration.acts, 'investigate')) {
    out.investigate = { kind: 'reference', score: referenceScore(input) };
  }
  if (Object.hasOwn(input.declaration.acts, 'verify')) {
    out.verify = { kind: 'command', score: commandScore(input) };
  }
  return out;
}
