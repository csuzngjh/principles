/**
 * Shared evidence sanitizer for durable pain signal storage.
 *
 * Used by:
 * - pain-signal-observability.ts (core package)
 * - message-sanitize.ts (openclaw-plugin package)
 *
 * Design contract (EP-08 Security Boundary Placement):
 * - Sanitization happens at the PERSISTENCE boundary, not at evaluation boundary
 * - Enforcement input (raw params, error text) stays available for gate/score computation
 * - All strings are token-redacted and bounded before durable storage
 * - Unknown-first: never throws on malformed input; returns {} or bounded preview
 * - Recursive with depth/key/array limits to prevent infinite traversal
 *
 * ERR checklist:
 * - ERR-001: no `as` casts — input is `unknown`, narrowed with typeof guards
 * - ERR-055: ANY-segment sensitive field matching, not ALL-segment
 * - ERR-056: token redaction runs on ALL strings, not just truncation
 * - ERR-051: redaction is at persistence output path, not evaluation input path
 * - EP-08: platform-agnostic path basename — uses split on both `\\` and `/`,
 *   never relies on nodePath.basename which only splits on the host OS separator.
 */

// ── Limits ──

export const MAX_EVIDENCE_VALUE_CHARS = 200;
/**
 * PRI-825: bound for execute-command evidence (`command` / string `args`).
 *
 * RuleCode anchor semantics (e.g. baseline-anchor gates) scan durable command
 * history for evidence keywords; head-only truncation at the generic evidence
 * bound systematically hid anchors placed late in long one-liner commands.
 * A command-specific bound preserves head AND tail.
 *
 * Sizing: DEFAULT_HISTORY_LIMIT of 20 calls × 2KB ≤ 40KB worst-case evidence
 * window per evaluation — 1/8 of the trajectory blob inline threshold
 * (16KB) already accepted per result preview. Bounded, never unbounded.
 */
export const MAX_COMMAND_PREVIEW_CHARS = 2000;
const MAX_DEPTH = 4;
const MAX_KEYS = 50;
const MAX_ARRAY_ITEMS = 20;
const SENSITIVE_KEY_PARTS = new Set(['token', 'secret', 'password', 'authorization', 'apikey', 'accesstoken', 'refreshtoken']);

// ── Token patterns ──

const TOKEN_LIKE_PATTERNS: RegExp[] = [
  /[A-Za-z0-9+/=]{40,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /ghp_[A-Za-z0-9]{36,}/g,
  /gho_[A-Za-z0-9]{36,}/g,
  /xox[bpras]-[A-Za-z0-9-]{20,}/g,
  /eyJ[A-Za-z0-9_-]{20,}\./g,
];

// ── PD tag patterns ──

// NOTE: the empathy-tag pattern is NOT listed here. Its `<empathy[^>]*>…`
// shape is js/polynomial-redos flagged even without the ambiguous `\/?` —
// CodeQL models worst-case `[^>]*` unwind per restart position, which regex
// engines cannot bound without possessive quantifiers (unsupported in JS).
// stripEmpathyTags() below replaces it with a linear scan producing
// identical output.
const PD_TAG_PATTERNS: RegExp[] = [
  /\[EMOTIONAL_DAMAGE_DETECTED(?::(?:mild|moderate|severe))?\]/gi,
  /\[EMPATHY_ROLLBACK_REQUEST\]/gi,
];

/**
 * Linear, regex-free replacement for the empathy-tag pattern
 * `/<empathy[^>]*>(?:<\/empathy>)?/gi` (behavior-identical, ReDoS-free):
 *
 * - Case-insensitive `<empathy` prefix, optional whitespace-and-tag-remainder
 *   up to the first `>` (the old greedy `[^>]*` also stopped at the first
 *   `>`), optional immediately-following `</empathy>` close tag.
 * - The optional close-tag group only fired when `</empathy>` directly
 *   followed the open tag's `>`; absent that, the close tag (if any) stayed
 *   in the output — preserved verbatim.
 *
 * Case-insensitivity is implemented with a length-preserving ASCII fold
 * (`asciiCaseInsensitiveEquals` below), NOT `value.toLowerCase()` — full
 * Unicode case folding changes string length for some code points (e.g.
 * U+0130 `İ` lowercases to two code units), which would misalign every
 * later index and silently corrupt adjacent content.
 */
const EMPATHY_OPEN_TAG = '<empathy';
const EMPATHY_CLOSE_TAG = '</empathy>';

function asciiCaseInsensitiveEquals(value: string, start: number, literal: string): boolean {
  if (start + literal.length > value.length) return false;
  for (let i = 0; i < literal.length; i++) {
    let ch = value.charCodeAt(start + i);
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== literal.charCodeAt(i)) return false;
  }
  return true;
}

function asciiCaseInsensitiveIndexOf(value: string, literal: string, from: number): number {
  for (let i = from; i + literal.length <= value.length; i++) {
    if (asciiCaseInsensitiveEquals(value, i, literal)) return i;
  }
  return -1;
}

function stripEmpathyTags(value: string): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const open = asciiCaseInsensitiveIndexOf(value, EMPATHY_OPEN_TAG, i);
    if (open < 0) {
      out += value.slice(i);
      return out;
    }
    out += value.slice(i, open);
    i = open + EMPATHY_OPEN_TAG.length;
    // Optional self-closing/attribute run up to the first '>'.
    const close = value.indexOf('>', i);
    if (close < 0) {
      // No '>' anywhere after the prefix — the regex never matched either.
      out += value.slice(open);
      return out;
    }
    i = close + 1;
    // Regex-level greediness nuance: the old pattern's `(?:<\/empathy>)?`
    // consumed a close tag only when it directly followed the open tag's `>`.
    if (asciiCaseInsensitiveEquals(value, i, EMPATHY_CLOSE_TAG)) {
      i += EMPATHY_CLOSE_TAG.length;
    }
  }
  return out;
}

// ── Path detection ──

const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\\/;

/**
 * Matches absolute paths embedded anywhere inside a string.
 * Windows drive, POSIX root, UNC paths.
 */
const ABSOLUTE_PATH_IN_STRING_RE =
  /(?:^|[\s"'=])([A-Za-z]:\\[^\s"'&|<>]+|[A-Za-z]:\/[^\s"'&|<>]+|\\\\[^\s"'&|<>]+|(?:\/[\w.-]+){2,}(?:\/[^\s"'&|<>]*)?)/gm;

// ── Helpers ──

/**
 * Strips every trailing `\` / `/` via a linear end-scan.
 * Constraint: keep this regex-free — trailing-separator strip regexes are
 * js/polynomial-redos flagged (adversarial separator runs reach convergePath
 * through untrusted evidence strings).
 */
function stripTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === '/' || value[end - 1] === '\\')) end--;
  return end === value.length ? value : value.slice(0, end);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSensitiveKey(key: string): boolean {
  const parts = key.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // A sensitive word may span several camelCase/underscore segments, e.g.
  // `userApiKey` → ['user','api','key'] where 'apikey' is the sensitive word.
  // Check every contiguous subsequence join so `userApiKey`/`openaiApiKey`
  // match, while a plain `tokenizer` (single segment) does not.
  for (let i = 0; i < parts.length; i++) {
    for (let j = i; j < parts.length; j++) {
      const joined = parts.slice(i, j + 1).join('');
      if (SENSITIVE_KEY_PARTS.has(joined)) return true;
    }
  }
  return false;
}

/**
 * Platform-agnostic basename that handles both `\` and `/` separators.
 *
 * EP-08: nodePath.basename on Linux does not split on backslash.
 * This helper splits on both separator families so that Windows paths
 * like `D:\Code\principles` produce `principles` even when running on
 * a POSIX CI runner.
 */
function platformAgnosticBasename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/**
 * Converges a single absolute path to a safe representation.
 * - Under workspaceDir → repo-relative
 * - Other absolute → basename only (platform-agnostic)
 * - Relative paths → kept as-is
 */
export function convergePath(value: string, workspaceDir?: string): string {
  if (!ABSOLUTE_PATH_RE.test(value)) return value;

  // Try repo-relative
  if (workspaceDir) {
    const normalizedWorkspace = stripTrailingSeparators(workspaceDir);
    const normalizedValue = stripTrailingSeparators(value);
    // Case-insensitive comparison on Windows
    const compare = WINDOWS_DRIVE_RE.test(value)
      ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
      : (a: string, b: string) => a === b;
    // The root must end at a path boundary: `/a/proj-evil/x.ts` is NOT inside
    // `/a/proj` (a bare prefix match would leak "-evil/x.ts" as a relative path).
    const boundaryChar = normalizedValue[normalizedWorkspace.length];
    const atBoundary = boundaryChar === undefined || boundaryChar === '/' || boundaryChar === '\\';
    if (atBoundary && compare(normalizedValue.slice(0, normalizedWorkspace.length), normalizedWorkspace)) {
      const relative = normalizedValue.slice(normalizedWorkspace.length).replace(/^[/\\]/, '');
      return relative || platformAgnosticBasename(value);
    }
  }

  // Absolute, not under workspace → basename
  return platformAgnosticBasename(value);
}

/**
 * Replace absolute paths embedded inside a longer string.
 * e.g. "cd D:\Code\principles && git status" → "cd <path:principles> && git status"
 * e.g. "error in /home/user/project/src/file.ts" → "error in <path:file.ts>"
 */
function replacePathsInString(value: string, workspaceDir?: string): string {
  return value.replace(ABSOLUTE_PATH_IN_STRING_RE, (fullMatch, capturedPath: string) => {
    const leading = fullMatch.slice(0, fullMatch.length - capturedPath.length);
    const converged = convergePath(capturedPath, workspaceDir);
    // Wrap outside-workspace absolute paths in angle brackets
    if (ABSOLUTE_PATH_RE.test(capturedPath) && converged === platformAgnosticBasename(capturedPath)) {
      return `${leading}<path:${converged}>`;
    }
    return `${leading}${converged}`;
  });
}

// ── String sanitization ──

/**
 * Sanitize a single string value (PD tags, tokens, embedded paths) WITHOUT
 * applying any length bound. Bounds are applied by the callers so each
 * evidence face can pick its own bounded shape (head-only vs head+tail).
 */
export function sanitizeStringUnbounded(value: string, workspaceDir?: string): string {
  let result = value;

  // 1. Strip PD tags (empathy tags via the linear scanner — see NOTE above)
  for (const p of PD_TAG_PATTERNS) {
    result = result.replace(p, '');
  }
  result = stripEmpathyTags(result);

  // 2. Redact tokens
  for (const pattern of TOKEN_LIKE_PATTERNS) {
    result = result.replace(pattern, (match) => {
      const prefix = match.length > 50 ? match.slice(0, 8) : match.slice(0, 4);
      return `${prefix}___REDACTED___${match.length}`;
    });
  }

  // 3. Replace absolute paths embedded in the string
  result = replacePathsInString(result, workspaceDir);

  return result.trim();
}

/**
 * PRI-825: bounded head+tail preview for command evidence.
 * Within bound: verbatim sanitized command. Over bound: head + explicit
 * truncation marker + tail, so anchors near either end of a long one-liner
 * survive the durable round-trip. The marker itself is the machine-visible
 * truncation fact — no silent cuts.
 */
function boundCommandEvidence(sanitized: string): string {
  if (sanitized.length <= MAX_COMMAND_PREVIEW_CHARS) return sanitized;
  const headLength = Math.floor(MAX_COMMAND_PREVIEW_CHARS * 0.65);
  const tailLength = Math.floor(MAX_COMMAND_PREVIEW_CHARS * 0.3);
  return `${sanitized.slice(0, headLength)}___TRUNCATED___${sanitized.slice(sanitized.length - tailLength)}`;
}

/**
 * Sanitize a single string value:
 * 1. Strip internal PD tags
 * 2. Redact token-like patterns
 * 3. Replace absolute paths embedded in the string
 * 4. Bound length (head-only — generic evidence face)
 *
 * `maxChars` is the CONTENT bound, not the stored length: an over-bound value
 * is cut to `maxChars` and then carries the 15-char `___TRUNCATED___` marker,
 * exactly as the default bound has always behaved (200 → 215 stored). Callers
 * that own a different bound (PRI-1179: the consent-tiered conversation-
 * ingestion text policy — 200 bounded / 20,000 full) pass it here instead of
 * re-implementing truncation.
 */
export function sanitizeString(value: string, workspaceDir?: string, maxChars: number = MAX_EVIDENCE_VALUE_CHARS): string {
  const result = sanitizeStringUnbounded(value, workspaceDir);
  if (result.length > maxChars) {
    return (result.slice(0, maxChars) + '___TRUNCATED___').trim();
  }
  return result;
}

// ── Recursive value sanitization ──

/**
 * Recursively sanitize any value for durable evidence storage.
 * - Primitives: string → redact+bound; number/boolean → pass-through
 * - Objects: recurse with key limit
 * - Arrays: recurse with item limit
 * - Depth limit prevents infinite traversal
 *
 * ERR-001: input is `unknown`, narrowed with typeof guards (no `as` casts)
 */
type EvidencePreviewMode = 'head' | 'toolFacts' | 'output';

interface SanitizeWalkContext {
  readonly depth: number;
  readonly workspaceDir: string | undefined;
  readonly preview: EvidencePreviewMode;
}

function sanitizeStringForPreview(
  value: string,
  workspaceDir: string | undefined,
  preview: EvidencePreviewMode,
): string {
  if (preview !== 'output') return sanitizeString(value, workspaceDir);
  // Redact the entire value before selecting fragments. Keep the existing
  // storage and consent bound (200 content characters plus the marker).
  const clean = sanitizeStringUnbounded(value, workspaceDir);
  if (clean.length <= MAX_EVIDENCE_VALUE_CHARS) return clean;
  const head = Math.floor(MAX_EVIDENCE_VALUE_CHARS * 0.35);
  return clean.slice(0, head) + '___TRUNCATED___' + clean.slice(head - MAX_EVIDENCE_VALUE_CHARS);
}

function sanitizeValueWalk(value: unknown, context: SanitizeWalkContext): unknown {
  if (context.depth > MAX_DEPTH) return '<max-depth>';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return sanitizeStringForPreview(value, context.workspaceDir, context.preview);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS);
    const mapped = items.map((item) => sanitizeValueWalk(item, { ...context, depth: context.depth + 1 }));
    if (value.length > MAX_ARRAY_ITEMS) {
      mapped.push(`<${value.length - MAX_ARRAY_ITEMS} more items>`);
    }
    return mapped;
  }

  // ERR-001: runtime guard instead of `as Record`
  if (isPlainRecord(value)) {
    const result: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= MAX_KEYS) {
        result['<truncated>'] = `${Object.keys(value).length - count} more keys`;
        break;
      }
      const mode = context.preview === 'toolFacts'
        ? (['stdout', 'stderr', 'output', 'result'].includes(k) ? 'output' : 'head')
        : context.preview;
      result[k] = isSensitiveKey(k) ? '<sensitive___REDACTED___field>' : sanitizeValueWalk(v, { ...context, depth: context.depth + 1, preview: mode });
      count++;
    }
    return result;
  }

  return '<unsupported-type>';
}

export function sanitizeValue(
  value: unknown,
  depth = 0,
  workspaceDir?: string,
): unknown {
  return sanitizeValueWalk(value, { depth, workspaceDir, preview: 'head' });
}

/**
 * Sanitize tool output / tool facts while keeping both ends of a bounded
 * preview. Generic callers keep the head-only `sanitizeValue` contract.
 */
export function sanitizeValueWithPreview(
  value: unknown,
  preview: 'toolFacts' | 'output',
  workspaceDir?: string,
): unknown {
  return sanitizeValueWalk(value, { depth: 0, workspaceDir, preview });
}

/**
 * Execute-command-like param fields. Both OpenClaw (`command`) and the
 * generic bash extraction contract (`command || args`, see
 * extractFilePathFromParams) treat these as the durable shell-command face
 * that RuleCode anchor semantics scan. Only STRING values get the command
 * bound; array `args` (no producing host today) and non-string values keep
 * the generic sanitizeValue bounds.
 */
const COMMAND_PARAM_KEYS = ['command', 'args'] as const;

/**
 * Re-apply the command-specific head+tail bound to string command fields.
 * The generic sanitizeValue pass already redacted tokens/paths (identical
 * pipeline via sanitizeStringUnbounded); it bounded them head-only, which is
 * exactly the loss PRI-825 fixes, so string command fields are re-bounded
 * from the ORIGINAL raw value through the same unbounded sanitizer.
 */
function applyCommandEvidenceBounds(
  params: Record<string, unknown>,
  sanitized: Record<string, unknown>,
  workspaceDir?: string,
): Record<string, unknown> {
  for (const key of COMMAND_PARAM_KEYS) {
    if (!Object.hasOwn(sanitized, key)) continue;
    if (isSensitiveKey(key)) continue;
    const raw = params[key];
    if (typeof raw !== 'string') continue;
    const bounded = boundCommandEvidence(sanitizeStringUnbounded(raw, workspaceDir));
    if (typeof sanitized[key] === 'string') {
      sanitized[key] = bounded;
    }
  }
  return sanitized;
}

/**
 * Sanitize tool-call params for evidence/trajectory storage.
 *
 * ERR-001: accepts `unknown`, not `Record<string, unknown>`. Runtime guards only.
 * ERR-055: ANY-segment sensitive field matching.
 * ERR-056: token redaction runs on ALL strings via recursive sanitizeValue.
 * PRI-825: string `command`/`args` keep a larger head+tail bounded preview so
 * RuleCode anchor evidence survives the durable round-trip.
 */
export function sanitizeToolParams(
  params: unknown,
  workspaceDir?: string,
): Record<string, unknown> {
  if (params === null || params === undefined) {
    return {};
  }

  if (typeof params === 'string') {
    return { '<string-input>': sanitizeString(params.slice(0, MAX_EVIDENCE_VALUE_CHARS), workspaceDir) };
  }

  if (typeof params === 'number' || typeof params === 'boolean') {
    return {};
  }

  if (Array.isArray(params)) {
    const sanitized = sanitizeValue(params, 0, workspaceDir);
    if (Array.isArray(sanitized)) {
      return { '<array-input>': sanitized.join(', ').slice(0, MAX_EVIDENCE_VALUE_CHARS) };
    }
    return { '<array-input>': '<sanitization-error>' };
  }

  if (isPlainRecord(params)) {
    const sanitized = sanitizeValue(params, 0, workspaceDir);
    if (isPlainRecord(sanitized)) {
      return applyCommandEvidenceBounds(params, sanitized, workspaceDir);
    }
    return {};
  }

  return {};
}
