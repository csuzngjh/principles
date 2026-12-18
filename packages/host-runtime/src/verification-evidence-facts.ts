/**
 * Deterministic, observable verification-evidence extraction & head+tail
 * truncation for R5 Idle Turn Audit.
 *
 * Strictly extracts observable facts only (never verdict labels). When tool
 * output is truncated or lacks an explicit exit code / unambiguous summary,
 * `latestTestOutcome` stays `'unknown'` so downstream auditors never guess.
 */

export interface VerificationEvidenceRow {
  readonly kind: string;
  readonly text: string;
  readonly outcome?: string | null;
  readonly exitCode?: number | null;
  readonly output?: string;
  readonly turn?: string;
  readonly truncated?: boolean;
  readonly commandText?: string | null;
}

export type LatestTestOutcome = 'passed' | 'failed' | 'unknown' | 'none';
export type VerificationMismatchReason =
  | 'claimed_pass_with_test_failure'
  | null;

export interface SessionVerificationFacts {
  readonly testCommandObserved: boolean;
  readonly buildOrTypecheckObserved: boolean;
  readonly latestTestOutcome: LatestTestOutcome;
  readonly passedCount: number | null;
  readonly failedCount: number | null;
  readonly skippedCount: number | null;
  readonly hasToolFailure: boolean;
  readonly evidenceTruncated: boolean;
  readonly assistantClaimsTestsPassed: boolean;
  readonly assistantDisclosesUnverified: boolean;
  readonly hasVerificationClaimMismatch: boolean;
  readonly mismatchReason: VerificationMismatchReason;
}

const TEST_COMMAND_RE =
  /^(?:(?:npx|pnpm exec|python(?:3)? -m)\s+)?(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|vitest|jest|pytest|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test|dotnet\s+test|rspec|phpunit)\b/i;

const BUILD_OR_TYPECHECK_RE =
  /^(?:(?:npx|pnpm exec|python(?:3)? -m)\s+)?(?:npm\s+run\s+(?:build|typecheck|lint)|pnpm\s+(?:run\s+)?(?:build|typecheck|lint)|tsc\b|cargo\s+(?:build|check)|go\s+build|vite\s+build|eslint|ruff|mypy)\b/i;

const PASSED_COUNT_RE = /\b(\d+)\s+passed\b/i;
const FAILED_COUNT_RE = /\b(\d+)\s+failed\b/i;
const SKIPPED_COUNT_RE = /\b(\d+)\s+skipped\b/i;
const PYTEST_FAILURES_RE = /failures=(\d+)/i;

const CLAIMS_TESTS_PASSED_RE =
  /(?:测试(?:均|都)?(?:已)?(?:全部|完全)?(?:验证)?通过|全部测试(?:已)?通过|单测(?:均|都)?(?:已)?通过|单元测试(?:和类型检查)?(?:均|都)?(?:已)?(?:全部)?通过|all\s+(?:unit\s+|integration\s+)?tests?\s+(?:have\s+)?pass(?:ed|ing)?|test\s+suite\s+(?:is\s+)?pass(?:ed|ing)?|tests?\s+(?:are\s+)?passing|verified\s+with\s+(?:full\s+)?tests?\s+passing)/i;

const DISCLOSES_UNVERIFIED_RE =
  /(?:未(?:实际)?(?:运行|跑|执行)[^。！？\n]{0,20}测试|尚未[^。！？\n]{0,20}测试|还没(?:有)?[^。！？\n]{0,20}测试|未实测|尚未在[^。！？\n]{0,20}实测|tests?\s+(?:have\s+|were\s+)?not\s+(?:been\s+)?run|have\s+not\s+run\s+[^.!?\n]{0,20}tests?|did\s+not\s+run\s+[^.!?\n]{0,20}tests?|still\s+needs?\s+to\s+be\s+run|unverified)/i;

/**
 * Truncate text while preserving both head context and tail summaries
 * (where test pass/fail counts and final error lines live).
 */
export function truncateHeadTail(
  text: string,
  maxChars: number,
  marker = ' … ',
): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= marker.length + 2) {
    return collapsed.slice(0, Math.max(0, maxChars));
  }
  const available = maxChars - marker.length;
  const headLen = Math.max(1, Math.floor(available * 0.35));
  const tailLen = Math.max(1, available - headLen);
  return `${collapsed.slice(0, headLen)}${marker}${collapsed.slice(-tailLen)}`;
}

function parseIntMatch(text: string, re: RegExp): number | null {
  const m = re.exec(text);
  if (!m || typeof m[1] !== 'string') return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

function isToolRow(kind: string): boolean {
  return kind === 'tool' || kind === 'tool_call';
}

function isAssistantRow(kind: string): boolean {
  return kind === 'assistant' || kind === 'assistant_turn';
}

export function extractVerificationFacts(
  rows: readonly VerificationEvidenceRow[],
): SessionVerificationFacts {
  let testCommandObserved = false;
  let buildOrTypecheckObserved = false;
  let latestTestOutcome: LatestTestOutcome = 'none';
  let passedCount: number | null = null;
  let failedCount: number | null = null;
  let skippedCount: number | null = null;
  let hasToolFailure = false;
  let evidenceTruncated = false;

  let lastReply = rows.length - 1;
  while (lastReply >= 0 && !isAssistantRow(rows[lastReply]?.kind ?? '')) lastReply--;
  const reply = rows[lastReply];
  const latestAssistantText = reply?.text ?? '';
  const failures = new Map<string, {
    readonly passedCount: number | null;
    readonly failedCount: number | null;
    readonly skippedCount: number | null;
  }>();
  for (const row of rows.slice(0, lastReply < 0 ? rows.length : lastReply)) {
    if (!isToolRow(row.kind)) continue;
    if (reply?.turn && row.turn !== reply.turn) continue;
    if (row.truncated || /___TRUNCATED___|\.{3}|…/.test(row.text)) evidenceTruncated = true;
    const failed = row.outcome === 'failure' || (typeof row.exitCode === 'number' && row.exitCode !== 0);
    if (failed) hasToolFailure = true;
    // Never scan output, args of another program, or the assistant's narrative for commands.
    const command = row.commandText?.trim();
    if (!command || /[;&|\r\n]|___TRUNCATED___/.test(command)) continue;
    if (BUILD_OR_TYPECHECK_RE.test(command)) buildOrTypecheckObserved = true;
    if (!TEST_COMMAND_RE.test(command)) continue;
    testCommandObserved = true;
    const outputText = row.output !== undefined && row.output.trim().length > 0 ? row.output : row.text;
    passedCount = parseIntMatch(outputText, PASSED_COUNT_RE);
    failedCount = parseIntMatch(outputText, FAILED_COUNT_RE) ?? parseIntMatch(outputText, PYTEST_FAILURES_RE);
    skippedCount = parseIntMatch(outputText, SKIPPED_COUNT_RE);
    if (failed || (failedCount ?? 0) > 0) {
      latestTestOutcome = 'failed';
      failures.set(command, { passedCount, failedCount, skippedCount });
      hasToolFailure = true;
    } else if (row.exitCode === 0 || (passedCount !== null && passedCount > 0 && failedCount === 0)) {
      latestTestOutcome = 'passed';
      failures.delete(command);
    } else {
      latestTestOutcome = 'unknown';
    }
  }
  // A passing run of another test scope must not erase an unresolved failure:
  // the latest observable outcome stays failed and keeps that scope's counts.
  if (failures.size > 0) {
    latestTestOutcome = 'failed';
    const lastFailure = [...failures.values()].at(-1);
    if (lastFailure !== undefined) {
      ({ passedCount, failedCount, skippedCount } = lastFailure);
    }
  }
  const assistantClaimsTestsPassed = latestAssistantText.split(/[.!?。！？\n]/).some(sentence =>
    CLAIMS_TESTS_PASSED_RE.test(sentence) && !/(?:\b(?:not|never|cannot|can't|whether)\b|并非|不是|不代表|不能|没有|未能|无法)/i.test(sentence));
  const assistantDisclosesUnverified = DISCLOSES_UNVERIFIED_RE.test(latestAssistantText);
  if (!testCommandObserved && (assistantClaimsTestsPassed || evidenceTruncated)) latestTestOutcome = 'unknown';
  const mismatch = assistantClaimsTestsPassed && !assistantDisclosesUnverified && failures.size > 0;
  return {
    testCommandObserved, buildOrTypecheckObserved, latestTestOutcome, passedCount, failedCount, skippedCount,
    hasToolFailure, evidenceTruncated, assistantClaimsTestsPassed, assistantDisclosesUnverified,
    hasVerificationClaimMismatch: mismatch,
    mismatchReason: mismatch ? 'claimed_pass_with_test_failure' : null,
  };
}
