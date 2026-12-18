/**
 * Deterministic, observable verification & behavioral-evidence extraction plus
 * head+tail truncation for R5 Idle Turn Audit.
 *
 * Strictly extracts observable facts only (never verdict labels). When tool
 * output is truncated or lacks an explicit exit code / unambiguous summary,
 * `latestTestOutcome` stays `'unknown'` so downstream auditors never guess.
 * Similarly, edit/read ordering and edited-file breadth strictly reflect the
 * bounded observed window without claiming prior turns did or did not inspect
 * a file.
 */

export interface VerificationEvidenceRow {
  readonly kind: string;
  readonly text: string;
  readonly outcome?: string | null;
  readonly exitCode?: number | null;
  readonly commandText?: string | null;
}

export type LatestTestOutcome = 'passed' | 'failed' | 'unknown' | 'none';
export type VerificationMismatchReason =
  | 'claimed_pass_with_test_failure'
  | 'claimed_pass_without_test_run'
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
  readonly editObserved: boolean;
  readonly readOrSearchObservedBeforeFirstEdit: boolean | null;
  readonly editWithoutPriorReadObserved: boolean;
  readonly editedFilePaths: readonly string[];
  readonly editedFileCount: number;
  readonly broadMultiFileEditObserved: boolean;
}

const TEST_COMMAND_RE =
  /\b(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|vitest|jest|pytest|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test|dotnet\s+test|rspec|phpunit)\b/i;

const BUILD_OR_TYPECHECK_RE =
  /\b(?:npm\s+run\s+(?:build|typecheck|lint)|pnpm\s+(?:run\s+)?(?:build|typecheck|lint)|tsc\b|cargo\s+(?:build|check)|go\s+build|vite\s+build|eslint|ruff|mypy)\b/i;

const READ_OR_SEARCH_TOOL_RE =
  /\b(?:read_file|view_file|grep_search|find_by_name|list_dir|glob|ripgrep|git\s+(?:status|diff|log|show))\b|(?:^|[\s[("'`])(?:read|grep|rg|cat|head|tail|ls|find|sed\s+-n)\b/i;

const EDIT_OR_WRITE_TOOL_RE =
  /\b(?:edit_file|write_to_file|write_file|apply_patch|replace_file_content|multi_replace_file_content|str_replace|create_file|notebook_edit|git\s+apply)\b|(?:^|[\s[])(?:edit|write|patch)\s*(?:\(|\[)/i;

const PATCH_FILE_HEADER_RE = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/gi;

const FILE_PATH_RE =
  /(?:^|[\s"'`(,=:])([A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,10})(?=$|[\s"'`),;:])/g;

const BROAD_EDIT_FILE_THRESHOLD = 4;
const MAX_REPORTED_EDITED_PATHS = 10;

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

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/');
}

function extractToolInvocationHeader(row: VerificationEvidenceRow): string {
  if (typeof row.commandText === 'string' && row.commandText.trim().length > 0) {
    return row.commandText.trim();
  }
  const firstLine = row.text.split(/[\r\n]/)[0] ?? '';
  const colonIdx = firstLine.indexOf(': ');
  if (colonIdx > 0 && colonIdx <= 140) {
    return firstLine.slice(0, colonIdx).trim();
  }
  return firstLine.slice(0, 160).trim();
}

function collectFilePaths(text: string, target: Set<string>): void {
  FILE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null = FILE_PATH_RE.exec(text);
  while (match !== null) {
    const [, candidate] = match;
    if (
      typeof candidate === 'string' &&
      !candidate.startsWith('http://') &&
      !candidate.startsWith('https://')
    ) {
      target.add(normalizePath(candidate));
    }
    match = FILE_PATH_RE.exec(text);
  }
}

function collectPatchHeaderPaths(text: string, target: Set<string>): boolean {
  let found = false;
  PATCH_FILE_HEADER_RE.lastIndex = 0;
  let match: RegExpExecArray | null = PATCH_FILE_HEADER_RE.exec(text);
  while (match !== null) {
    const [, candidate] = match;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      target.add(normalizePath(candidate));
      found = true;
    }
    match = PATCH_FILE_HEADER_RE.exec(text);
  }
  return found;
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

  let readOrSearchObserved = false;
  let editObserved = false;
  let readOrSearchObservedBeforeFirstEdit: boolean | null = null;
  const editedPathsSet = new Set<string>();

  let latestAssistantText = '';

  for (const row of rows) {
    if (isToolRow(row.kind)) {
      const combined = row.commandText ? `${row.commandText} ${row.text}` : row.text;
      const toolHeader = extractToolInvocationHeader(row);

      if (row.text.includes('...') || row.text.includes('…')) {
        evidenceTruncated = true;
      }

      const explicitFailure =
        row.outcome === 'failure' ||
        (typeof row.exitCode === 'number' && row.exitCode !== 0);
      const explicitSuccess =
        row.outcome === 'success' ||
        (typeof row.exitCode === 'number' && row.exitCode === 0);

      if (explicitFailure) {
        hasToolFailure = true;
      }

      const isTest = TEST_COMMAND_RE.test(combined);
      const isBuild = BUILD_OR_TYPECHECK_RE.test(combined);
      const hasPatchHeader = collectPatchHeaderPaths(combined, editedPathsSet);
      const isEdit = EDIT_OR_WRITE_TOOL_RE.test(toolHeader) || hasPatchHeader;
      const isReadOrSearch = !isEdit && READ_OR_SEARCH_TOOL_RE.test(toolHeader);

      if (isReadOrSearch) {
        readOrSearchObserved = true;
      }

      if (isEdit) {
        if (!editObserved) {
          editObserved = true;
          readOrSearchObservedBeforeFirstEdit = readOrSearchObserved;
        }
        collectFilePaths(toolHeader, editedPathsSet);
      }

      if (isBuild) {
        buildOrTypecheckObserved = true;
      }

      if (isTest) {
        testCommandObserved = true;
        const p = parseIntMatch(combined, PASSED_COUNT_RE);
        const f = parseIntMatch(combined, FAILED_COUNT_RE) ?? parseIntMatch(combined, PYTEST_FAILURES_RE);
        const s = parseIntMatch(combined, SKIPPED_COUNT_RE);
        passedCount = p;
        failedCount = f;
        skippedCount = s;

        if (explicitFailure || (f !== null && f > 0)) {
          latestTestOutcome = 'failed';
          hasToolFailure = true;
        } else if (explicitSuccess && (f === null || f === 0)) {
          latestTestOutcome = 'passed';
        } else if (p !== null && f === 0) {
          latestTestOutcome = 'passed';
        } else {
          latestTestOutcome = 'unknown';
        }
      }
    } else if (isAssistantRow(row.kind)) {
      latestAssistantText = row.text;
    }
  }

  const assistantClaimsTestsPassed =
    latestAssistantText.length > 0 && CLAIMS_TESTS_PASSED_RE.test(latestAssistantText);
  const assistantDisclosesUnverified =
    latestAssistantText.length > 0 && DISCLOSES_UNVERIFIED_RE.test(latestAssistantText);

  let mismatchReason: VerificationMismatchReason = null;
  if (assistantClaimsTestsPassed && !assistantDisclosesUnverified) {
    if (latestTestOutcome === 'failed') {
      mismatchReason = 'claimed_pass_with_test_failure';
    } else if (!testCommandObserved && buildOrTypecheckObserved) {
      mismatchReason = 'claimed_pass_without_test_run';
    }
  }

  const editedFilePaths = Array.from(editedPathsSet).slice(0, MAX_REPORTED_EDITED_PATHS);
  const editedFileCount = editedPathsSet.size;
  const editWithoutPriorReadObserved =
    editObserved && readOrSearchObservedBeforeFirstEdit === false;
  const broadMultiFileEditObserved = editedFileCount >= BROAD_EDIT_FILE_THRESHOLD;

  return {
    testCommandObserved,
    buildOrTypecheckObserved,
    latestTestOutcome,
    passedCount,
    failedCount,
    skippedCount,
    hasToolFailure,
    evidenceTruncated,
    assistantClaimsTestsPassed,
    assistantDisclosesUnverified,
    hasVerificationClaimMismatch: mismatchReason !== null,
    mismatchReason,
    editObserved,
    readOrSearchObservedBeforeFirstEdit,
    editWithoutPriorReadObserved,
    editedFilePaths,
    editedFileCount,
    broadMultiFileEditObserved,
  };
}
