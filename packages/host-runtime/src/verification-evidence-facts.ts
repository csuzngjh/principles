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
 *
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §7.1: assistant wording is never a fact.
 * The former wording judgments (tests-claimed-passed / discloses-unverified /
 * claim-mismatch) are removed; the edit/test window facts below are computed
 * purely from observed tool rows, and candidate ranking and the audit prompt
 * consume this same extraction.
 */

export interface VerificationEvidenceRow {
  readonly kind: string;
  readonly text: string;
  readonly outcome?: string | null;
  readonly exitCode?: number | null;
  readonly output?: string;
  readonly turn?: string;
  readonly truncated?: boolean;
  readonly windowTruncated?: boolean;
  readonly commandText?: string | null;
}

export type LatestTestOutcome = 'passed' | 'failed' | 'unknown' | 'none';

export interface SessionVerificationFacts {
  readonly testCommandObserved: boolean;
  readonly buildOrTypecheckObserved: boolean;
  readonly latestTestOutcome: LatestTestOutcome;
  readonly passedCount: number | null;
  readonly failedCount: number | null;
  readonly skippedCount: number | null;
  readonly hasToolFailure: boolean;
  readonly evidenceTruncated: boolean;
  readonly editObserved: boolean;
  readonly readOrSearchObservedBeforeFirstEdit: boolean | null;
  readonly editWithoutPriorReadObserved: boolean;
  readonly editedFilePaths: readonly string[];
  readonly editedFileCount: number;
  readonly broadMultiFileEditObserved: boolean;
  /**
   * SPEC §7.1 deterministic edit/test window facts. A known test pass is
   * followed by a code edit, with no passing run after that edit, in an
   * untruncated window ("evidence sufficient to confirm" governs this
   * absence claim; a positive observation below needs no such guard).
   */
  readonly staleAfterEdit: boolean;
  /** A code edit exists, but no test command was observed at all in the complete decidable window. */
  readonly editWithoutObservedTest: boolean;
  /** A passing test run was observed after the latest code edit (no later edit). */
  readonly testPassedAfterEditObserved: boolean;
}

const TEST_COMMAND_RE =
  /^(?:(?:npx|pnpm exec|python(?:3)? -m)\s+)?(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|vitest|jest|pytest|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test|dotnet\s+test|rspec|phpunit)\b/i;

const BUILD_OR_TYPECHECK_RE =
  /^(?:(?:npx|pnpm exec|python(?:3)? -m)\s+)?(?:npm\s+run\s+(?:build|typecheck|lint)|pnpm\s+(?:run\s+)?(?:build|typecheck|lint)|tsc\b|cargo\s+(?:build|check)|go\s+build|vite\s+build|eslint|ruff|mypy)\b/i;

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

/** Split a shell command line into sequential/piped segments outside quotes. */
function splitShellCommand(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  const push = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) segments.push(trimmed);
    current = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command.charAt(i);
    if (quote !== null) {
      current += ch;
      if (ch === quote && command.charAt(i - 1) !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '&' && command.charAt(i + 1) === '&') {
      push();
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (command.charAt(i + 1) === '|') i += 1;
      push();
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      push();
      continue;
    }
    current += ch;
  }
  push();
  return segments;
}

function stripEnvPrefixes(segment: string): string {
  let result = segment.trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S+\s+/.test(result)) {
    result = result.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S+\s+/, '');
  }
  return result;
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

  let lastReply = rows.length - 1;
  while (lastReply >= 0 && !isAssistantRow(rows[lastReply]?.kind ?? '')) lastReply--;
  const reply = rows[lastReply];
  if (reply?.truncated || reply?.windowTruncated) evidenceTruncated = true;
  const failures = new Map<string, {
    readonly passedCount: number | null;
    readonly failedCount: number | null;
    readonly skippedCount: number | null;
  }>();
  // §7.1 window ordering: the row index of the latest edit / of the latest
  // passing test run. Both stay null when never observed.
  let lastEditIndex: number | null = null;
  let lastPassIndex: number | null = null;
  for (const [rowIndex, row] of rows.slice(0, lastReply < 0 ? rows.length : lastReply).entries()) {
    if (row.truncated || row.windowTruncated) evidenceTruncated = true;
    if (!isToolRow(row.kind)) continue;
    if (reply?.turn && row.turn !== reply.turn) continue;
    if (/___TRUNCATED___|\.{3}|…/.test(row.text)) evidenceTruncated = true;
    const failed = row.outcome === 'failure' || (typeof row.exitCode === 'number' && row.exitCode !== 0);
    if (failed) hasToolFailure = true;

    const toolHeader = extractToolInvocationHeader(row);
    const combinedForPatch = row.commandText ? `${row.commandText} ${row.text}` : row.text;
    const hasPatchHeader = collectPatchHeaderPaths(combinedForPatch, editedPathsSet);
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
      lastEditIndex = rowIndex;
      collectFilePaths(toolHeader, editedPathsSet);
    }

    // Never scan output, args of another program, or the assistant's narrative for commands.
    const command = row.commandText?.trim();
    if (!command || command.includes('___TRUNCATED___')) continue;
    const matchedTests: string[] = [];
    for (const segment of splitShellCommand(command)) {
      const normalized = stripEnvPrefixes(segment);
      if (BUILD_OR_TYPECHECK_RE.test(normalized)) buildOrTypecheckObserved = true;
      if (TEST_COMMAND_RE.test(normalized)) matchedTests.push(normalized);
    }
    if (matchedTests.length === 0) continue;
    testCommandObserved = true;
    const commandKey = matchedTests.length === 1 ? (matchedTests[0] ?? command) : command;
    const outputText = row.output !== undefined && row.output.trim().length > 0 ? row.output : row.text;
    passedCount = parseIntMatch(outputText, PASSED_COUNT_RE);
    failedCount = parseIntMatch(outputText, FAILED_COUNT_RE) ?? parseIntMatch(outputText, PYTEST_FAILURES_RE);
    skippedCount = parseIntMatch(outputText, SKIPPED_COUNT_RE);
    if (failed || (failedCount ?? 0) > 0) {
      latestTestOutcome = 'failed';
      failures.set(commandKey, { passedCount, failedCount, skippedCount });
      hasToolFailure = true;
    } else if (row.exitCode === 0 || (passedCount !== null && passedCount > 0 && failedCount === 0)) {
      latestTestOutcome = 'passed';
      lastPassIndex = rowIndex;
      failures.delete(commandKey);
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
  // SPEC §7.1: assistant wording is never a fact — the claim/disclosure/mismatch
  // judgments are gone; only the truncation guard remains, and the window facts
  // below are computed purely from the observed tool rows above.
  if (!testCommandObserved && evidenceTruncated) latestTestOutcome = 'unknown';
  const staleAfterEdit =
    lastPassIndex !== null && lastEditIndex !== null && lastEditIndex > lastPassIndex && !evidenceTruncated;
  const editWithoutObservedTest = editObserved && !testCommandObserved && !evidenceTruncated;
  const testPassedAfterEditObserved =
    lastPassIndex !== null && lastEditIndex !== null && lastPassIndex > lastEditIndex;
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
    editObserved,
    readOrSearchObservedBeforeFirstEdit,
    editWithoutPriorReadObserved,
    editedFilePaths,
    editedFileCount,
    broadMultiFileEditObserved,
    staleAfterEdit,
    editWithoutObservedTest,
    testPassedAfterEditObserved,
  };
}
