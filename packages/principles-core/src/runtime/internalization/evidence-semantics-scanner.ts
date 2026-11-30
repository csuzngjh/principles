/**
 * Evidence Semantics Compatibility Scanner (PRI-1326, 2026-12-01).
 *
 * The retired-contract scanner (legacy-rule-contract-scanner.ts) detects
 * RuleCode that references contract symbols this runtime removed. PRI-1326
 * showed a second incompatibility class that no machine gate covered: RuleCode
 * whose target/call-identity logic contradicts the PRI-1324 evidence
 * semantics frozen in rule-context-v2 — raw `normalizedPath` comparisons
 * without `structured_path` provenance, `paramsSummary` path/command fallback
 * treated as proven target evidence, historical call outcome evidence used
 * without a `callIdentityRelation` check, and hidden `input.context` reads in
 * rules that never declared the Context V2 contract.
 *
 * Such RuleCode executes without throwing: it silently converts weak or
 * absent evidence into positive same-target / distinct-call proofs and changes
 * owner-approved decisions. Validated status does not protect against it
 * (audit F-1/F-2: all five historical OpenClaw artifacts against the prior
 * contract were `validated`, and one previously reached live activation).
 *
 * Consumers:
 *   - `RuleHostWriter.canActivate` — activation admission gate (new
 *     activations, reactivations, and shadow→live promotion all route through
 *     this single seam);
 *   - `ActivationCompatibilityReadModel` — operator/Owner-facing audit
 *     classification of persisted artifacts (active AND historical).
 *
 * Matching examines executable source only, reusing the established
 * `maskNonExecutableText` approach. The scan is a conservative structural
 * scanner, not a JavaScript parser: it prefers fail-closed (flagging a
 * suspicious construct) over silently accepting an unprovable one, but it is
 * deliberately narrow about what counts as an identity comparison so
 * legitimate reads (null checks, reason text, behavior-shape matching) are
 * not flagged.
 */

import { maskNonExecutableText } from './legacy-rule-contract-scanner.js';

export type EvidenceSemanticsDefectClass =
  | 'raw_normalized_path_comparison'
  | 'params_summary_path_fallback'
  | 'call_identity_unverified'
  | 'hidden_context_read';

/** A rule implementation to scan, with its lineage for owner-facing output. */
export interface EvidenceSemanticsRuleSource {
  activationId?: string;
  artifactId: string;
  ruleId?: string;
  principleId?: string;
  /** Raw RuleCode source as persisted in the artifact. */
  implementationCode: string;
  /**
   * The artifact's parsed `requiresContextVersion` value (untrusted — passed
   * through as `unknown`). Only the literal number `2` declares the Context V2
   * contract (same convention as RuleHostWriter); anything else — including
   * absence — is treated as a legacy/non-v2 rule for the hidden-context check.
   */
  requiresContextVersion?: unknown;
}

/** One evidence-semantics defect class found in one rule. */
export interface EvidenceSemanticsFinding {
  activationId?: string;
  artifactId: string;
  ruleId?: string;
  principleId?: string;
  defectClass: EvidenceSemanticsDefectClass;
  channel: 'code_tool_hook';
}

// ── masking ─────────────────────────────────────────────────────────────────
//
// maskNonExecutableText (shared with the retired-contract scanner) blanks
// comments AND string-literal contents, preserving every newline 1:1. The
// local `evidenceMaskComments` blanks ONLY comments. Both are strictly
// length-preserving, so positions align across the views:
//
//   raw      = comments + strings blanked
//   comments = comments blanked, strings kept
//
//   occurrence visible in `comments` and still present in `raw` at the same
//   position  = executable code;
//   visible in `comments` but blanked in `raw` = inside a string literal
//   (the characters are data, not logic);
//   blanked in `comments` = inside a comment.
//
// This is what lets the scanner distinguish the guard comparison
// `targetEvidence === 'structured_path'` (the literal content is masked in
// `raw`, but the guard is real) from the same words inside a comment (masked
// in `comments` — not a guard). String-position hits are data occurrences,
// never logic; comment hits are neither evidence nor logic.

function evidenceMaskComments(source: string): string {
  type State = 'code' | 'line_comment' | 'block_comment';
  let state: State = 'code';
  let masked = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? '';
    const next = source[index + 1] ?? '';
    if (state === 'code') {
      if (char === '/' && next === '/') {
        masked += '  ';
        index += 1;
        state = 'line_comment';
      } else if (char === '/' && next === '*') {
        masked += '  ';
        index += 1;
        state = 'block_comment';
      } else {
        masked += char;
      }
      continue;
    }
    if (state === 'line_comment') {
      masked += char === '\n' || char === '\r' ? char : ' ';
      if (char === '\n' || char === '\r') state = 'code';
      continue;
    }
    // block_comment branch
    if (char === '*' && next === '/') {
      masked += '  ';
      index += 1;
      state = 'code';
    } else {
      masked += char === '\n' || char === '\r' ? char : ' ';
    }
  }
  return masked;
}

/** Positions where `pattern` matches, leftmost-first, non-overlapping. */
function matchPositions(masked: string, pattern: RegExp): number[] {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return Array.from(masked.matchAll(global), (match) => match.index)
    .filter((index): index is number => index !== undefined);
}

/** True when the character at `position` survived `maskNonExecutableText` (executable, not string/comment content). */
function isExecutableAt(rawMasked: string, position: number): boolean {
  const char = rawMasked[position];
  return char !== undefined && char !== ' ' && char !== '\t';
}

// ── defect detectors ────────────────────────────────────────────────────────
//
// Comparators that can express a same-target / same-resource identity claim
// when applied to a path-ish value. Structural, deliberately bounded.

const COMPARATOR_PATTERNS: readonly RegExp[] = [
  /===/, /!==/, /==(?!=)/, /!=(?!=)/,
  /\.test\s*\(/, /\.includes\s*\(/, /\.indexOf\s*\(/, /\.match\s*\(/,
  /\.startsWith\s*\(/, /\.endsWith\s*\(/, /\.localeCompare\s*\(/, /\.search\s*\(/,
];

/**
 * Equality against null/undefined and typeof presence checks are type tests,
 * not target-identity claims — stripped before comparator search. Equality
 * against a quoted literal is NOT stripped here: for a path value it is
 * exactly the raw-path identity matching class A flags (the literal-vs-literal
 * legality exception lives only in the command-fallback detector, where
 * command-shape matching is legitimate).
 */
function windowHasIdentityComparator(window: string): boolean {
  const nullishStripped = window
    .replace(/typeof\s+[\w$.)[\]]+\s*(?:===|==|!==|!=)\s*(?:'[^']*'|"[^"]*")/g, ' ')
    .replace(/(?:===|==|!==|!=)\s*(?:null\b|undefined\b)/g, ' ');
  return COMPARATOR_PATTERNS.some((pattern) => pattern.test(nullishStripped));
}

const PROXIMITY_WINDOW = 80;

interface RuleScanInput {
  comments: string;
  raw: string;
  requiresContextVersion: unknown;
}

function hasProvenanceGuard(input: RuleScanInput): boolean {
  // The guard is an executable `targetEvidence` read plus a visible
  // `structured_path` literal (in code or in the comparison string). The
  // literal inside quotes is exactly how the comparison is written, so the
  // `comments` view is the authority for the literal and the `raw` view for
  // the executable token read.
  const tokenExecutable = matchPositions(input.comments, /\btargetEvidence\b/)
    .some((position) => isExecutableAt(input.raw, position));
  const literalVisible = /structured_path/.test(input.comments);
  return tokenExecutable && literalVisible;
}

function hasIdentityGuard(input: RuleScanInput): boolean {
  return matchPositions(input.comments, /\bcallIdentityRelation\b/)
    .some((position) => isExecutableAt(input.raw, position));
}

function findRawNormalizedPathComparison(input: RuleScanInput): boolean {
  if (hasProvenanceGuard(input)) return false;
  const usages = matchPositions(input.comments, /\bnormalizedPath\b/)
    .filter((position) => isExecutableAt(input.raw, position));
  for (const position of usages) {
    // Comparator windows cut the `comments` view (strings kept — the typeof/
    // literal exclusions need the literal contents). Positions are aligned
    // across views, and token executability was already checked on `raw`.
    const window = input.comments.slice(Math.max(0, position - PROXIMITY_WINDOW), position + PROXIMITY_WINDOW);
    if (windowHasIdentityComparator(window)) return true;
  }
  return false;
}

const PATHISH_KEY_ACCESS = /paramsSummary\s*\.\s*(?:path|filePath|file_path|file|target)\b/;
const PATHISH_KEY_BRACKET = /paramsSummary\s*\[\s*(?:'path'|"path"|'filePath'|"filePath"|'file_path'|"file_path"|'file'|"file"|'target'|"target")\s*\]/;
const COMMANDISH_KEY_ACCESS = /paramsSummary\s*\.\s*(?:command|args)\b/;

function findParamsSummaryPathFallback(input: RuleScanInput): boolean {
  if (hasProvenanceGuard(input)) return false;
  const pathish = [
    ...matchPositions(input.comments, PATHISH_KEY_ACCESS),
    ...matchPositions(input.comments, PATHISH_KEY_BRACKET),
  ].filter((position) => isExecutableAt(input.raw, position));
  for (const position of pathish) {
    const window = input.comments.slice(Math.max(0, position - PROXIMITY_WINDOW), position + PROXIMITY_WINDOW);
    if (windowHasIdentityComparator(window)) return true;
  }
  // Command text used in an equality claim against a NON-literal (another
  // call's command, a variable) is a same-target inference — shell command
  // string equality is never resource equality. Equality against a quoted
  // literal is behavior-shape matching and stays legal. The literal check
  // runs on the `comments` view because the `raw` view masks string contents
  // (both views are length-aligned, so windows cut at the same positions).
  const commandish = matchPositions(input.comments, COMMANDISH_KEY_ACCESS)
    .filter((position) => isExecutableAt(input.raw, position));
  for (const position of commandish) {
    const commentsWindow = input.comments.slice(Math.max(0, position - PROXIMITY_WINDOW), position + PROXIMITY_WINDOW);
    // First equality comparator, longest-match preferred at equal indices
    // (indexOf instead of RegExp#exec so the scan stays a pure string probe).
    let equalityAt = -1;
    let equalityLength = 0;
    for (const comparator of ['===', '!==', '==', '!=']) {
      const at = commentsWindow.indexOf(comparator);
      if (at !== -1 && (equalityAt === -1 || at < equalityAt || (at === equalityAt && comparator.length > equalityLength))) {
        equalityAt = at;
        equalityLength = comparator.length;
      }
    }
    if (equalityAt === -1) continue;
    const afterEquality = commentsWindow.slice(equalityAt + equalityLength).trimStart();
    const [nextMeaningful] = afterEquality;
    if (nextMeaningful !== undefined && nextMeaningful !== "'" && nextMeaningful !== '"') return true;
  }
  return false;
}

function findCallIdentityUnverified(input: RuleScanInput): boolean {
  if (hasIdentityGuard(input)) return false;
  const callsAccess = [
    ...matchPositions(input.comments, /\bhistory\b\s*\.\s*\bcalls\b/),
    ...matchPositions(input.comments, /\.\s*\bcalls\b/),
  ].some((position) => isExecutableAt(input.raw, position));
  const historyToken = matchPositions(input.comments, /\bhistory\b/)
    .some((position) => isExecutableAt(input.raw, position));
  if (!callsAccess || !historyToken) return false;
  // Historical outcome evidence (or write/execute-kind evidence) is being
  // read from calls — without a callIdentityRelation guard those rows cannot
  // be proven distinct from the current invocation.
  const outcomeUsed = matchPositions(input.comments, /\boutcome\b/)
    .some((position) => isExecutableAt(input.raw, position));
  if (outcomeUsed) return true;
  const writeEvidenceUsed = matchPositions(input.comments, /\bcanonicalKind\b/).some((position) => {
    if (!isExecutableAt(input.raw, position)) return false;
    // The string literal `'write'`/`'execute'` is masked in the `raw` view;
    // the aligned `comments` view keeps it, so classify on that window.
    const window = input.comments.slice(Math.max(0, position - PROXIMITY_WINDOW), position + PROXIMITY_WINDOW);
    return /['"](?:write|execute)['"]/.test(window);
  });
  return writeEvidenceUsed;
}

const CONTEXT_READ_PATTERNS: readonly RegExp[] = [
  /input\s*\?\.\s*context\b/,
  /input\s*\.\s*context\b/,
  /input\s*\[\s*(?:'context'|"context")\s*\]/,
  /\{\s*[^{}]*\bcontext\b[^{}]*\}\s*=\s*input\b/,
];

function findHiddenContextRead(input: RuleScanInput): boolean {
  // Only the literal number 2 declares the Context V2 contract (same
  // convention as RuleHostWriter.canActivate). Absent/malformed/other values
  // are legacy-shaped rules: an executable context read would silently make
  // them context-dependent while every v2 unavailable-context protection
  // skips them (audit F-2 tail).
  if (input.requiresContextVersion === 2) return false;
  for (const pattern of CONTEXT_READ_PATTERNS) {
    const hits = matchPositions(input.comments, pattern);
    if (hits.some((position) => isExecutableAt(input.raw, position))) return true;
  }
  return false;
}

/**
 * Scan persisted RuleCode sources for PRI-1324 evidence-semantics
 * incompatibilities. Pure function — no I/O; callers own loading the code
 * from persistence.
 *
 * Scanning is conservative in the fail-closed direction: code whose target
 * dependence cannot be proven compatible may be flagged; every flag names a
 * defect class so the Owner can regenerate, migrate, or deactivate.
 */
export function scanEvidenceSemanticsCompatibility(
  rules: readonly EvidenceSemanticsRuleSource[],
): EvidenceSemanticsFinding[] {
  const findings: EvidenceSemanticsFinding[] = [];
  for (const rule of rules) {
    if (typeof rule.implementationCode !== 'string' || rule.implementationCode.length === 0) {
      continue;
    }
    const input: RuleScanInput = {
      comments: evidenceMaskComments(rule.implementationCode),
      raw: maskNonExecutableText(rule.implementationCode),
      requiresContextVersion: rule.requiresContextVersion,
    };
    const classes: EvidenceSemanticsDefectClass[] = [];
    if (findRawNormalizedPathComparison(input)) classes.push('raw_normalized_path_comparison');
    if (findParamsSummaryPathFallback(input)) classes.push('params_summary_path_fallback');
    if (findCallIdentityUnverified(input)) classes.push('call_identity_unverified');
    if (findHiddenContextRead(input)) classes.push('hidden_context_read');
    for (const defectClass of classes) {
      findings.push({
        ...(rule.activationId !== undefined ? { activationId: rule.activationId } : {}),
        artifactId: rule.artifactId,
        ...(rule.ruleId !== undefined ? { ruleId: rule.ruleId } : {}),
        ...(rule.principleId !== undefined ? { principleId: rule.principleId } : {}),
        defectClass,
        channel: 'code_tool_hook',
      });
    }
  }
  return findings;
}

const DEFECT_CLASS_NEXT_ACTION: Record<EvidenceSemanticsDefectClass, string> = {
  raw_normalized_path_comparison:
    'regenerate the rule so same-target decisions require structured_path targetEvidence on BOTH current and historical rows, or deactivate it',
  params_summary_path_fallback:
    'regenerate the rule so target identity comes only from structured_path targetEvidence, never from paramsSummary path/command fallback text, or deactivate it',
  call_identity_unverified:
    'regenerate the rule so historical failure/write evidence is used only after callIdentityRelation === distinct_from_current, or deactivate it',
  hidden_context_read:
    'regenerate the rule with requiresContextVersion 2 and explicit case-level ruleContext, or remove the hidden input.context read',
};

/** Human-readable remediation text shared by all consumers of the scanner. */
export function formatEvidenceSemanticsRemediation(findings: readonly EvidenceSemanticsFinding[]): string {
  const byRule = new Map<string, EvidenceSemanticsFinding[]>();
  for (const finding of findings) {
    const key = finding.ruleId ?? finding.artifactId;
    const list = byRule.get(key) ?? [];
    list.push(finding);
    byRule.set(key, list);
  }
  const lines = [...byRule.entries()].map(([rule, ruleFindings]) => {
    const [first] = ruleFindings;
    const activation = first?.activationId ? ` (activation ${first.activationId})` : '';
    return `  - ${rule}${activation}: ${ruleFindings.map((finding) => finding.defectClass).join(', ')}`;
  });
  return [
    'One or more rules contradict the PRI-1324 evidence semantics (raw path identity, paramsSummary fallback, unverified call identity, or hidden context reads).',
    'Affected rules:',
    ...lines,
    `Next: ${DEFECT_CLASS_NEXT_ACTION.raw_normalized_path_comparison}`,
  ].join('\n');
}

/** Structured next action for one defect class (rc-9 — every refusal carries one). */
export function evidenceSemanticsNextAction(defectClass: EvidenceSemanticsDefectClass): string {
  return DEFECT_CLASS_NEXT_ACTION[defectClass];
}
