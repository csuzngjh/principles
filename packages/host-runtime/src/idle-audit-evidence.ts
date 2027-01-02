import path from 'node:path';
import type Database from 'better-sqlite3';
import type { IdleAuditHostKind, IdleAuditSessionCandidate, SessionInjectionEvent } from './idle-turn-audit.js';
import {
  truncateHeadTail,
  type ToolFileOperation,
  type VerificationEvidenceRow,
} from './verification-evidence-facts.js';

/**
 * R5 idle-audit evidence reader (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §7.2).
 *
 * Two windows share one chronological, bounded snapshot:
 *  - the DISPLAY window (at most 18 rows): the verifiable first Owner goal
 *    plus the newest tail, deduplicated and within the total char budget;
 *  - the FACT window (bounded, larger): every deterministic verification /
 *    file-relation fact is computed from this window, never from the short
 *    display tail.
 * A gap between the preserved first goal and the tail is reported explicitly
 * (omitted row count or unknown due to truncation) so neither the prompt nor
 * the facts pretend the concatenation is a continuous conversation.
 *
 * Ordering uses the source's verifiable order — `tool_calls.id`,
 * `governance_observations.source_order/source_ordinal/id` — never arrival
 * timestamps as a proxy for execution order.
 */

export const MAX_EVIDENCE_ROWS = 18;
export const MAX_FACT_ROWS = 120;
const MAX_ENTRY_CHARS = 520;
const MAX_TOTAL_EVIDENCE_CHARS = 9_000;

function hasValidReceiptIdentity(event: SessionInjectionEvent): boolean {
  const knownId = (id: string | null): boolean => id !== null && id.length > 0 && id === id.trim() && id !== 'unknown';
  return knownId(event.runId) && knownId(event.eventId) && event.arraysValid
    && event.principleIds.length === event.activationIds.length && event.principleIds.length === event.artifactIds.length
    && new Set(event.principleIds).size === event.principleIds.length
    && [...event.principleIds, ...event.activationIds, ...event.artifactIds].every(knownId);
}

/**
 * Codex's prompt receipt runId and governance host_turn_id refer to the same
 * native turn. The first user row's observed_at is a recording timestamp,
 * not a proven start of that turn. Only a unique, structurally valid receipt
 * in the already workspace/host/session-scoped log may precede it. No
 * timestamp tolerance or inferred run identity; never admit a receipt later
 * than the cited action. Other hosts keep their existing time boundaries.
 */
export function canNativeCodexReceiptPrecedeObservation(input: {
  readonly hostKind: IdleAuditHostKind;
  readonly event: SessionInjectionEvent;
  readonly scopedEvents: readonly SessionInjectionEvent[];
  readonly actionRunId: string | null | undefined;
  readonly actionTime: number;
}): boolean {
  const { hostKind, event, scopedEvents, actionRunId, actionTime } = input;
  const eventTime = Date.parse(event.ts ?? '');
  return hostKind === 'codex' && hasValidReceiptIdentity(event) && event.runId === actionRunId
    && Number.isFinite(eventTime) && Number.isFinite(actionTime) && eventTime <= actionTime
    && scopedEvents.filter(other => other.runId === event.runId || other.eventId === event.eventId).length === 1;
}

/**
 * Classification only, never visibility proof. OpenClaw can emit a genuine
 * receipt before the user row is recorded, yet runId may be reused and
 * detached action callbacks carry no admission generation. A valid scoped
 * receipt for that run before the observed user boundary explains why the
 * evidence cannot be associated; it cannot justify auditing the action.
 */
export function hasUnprovenOpenClawReceiptAssociation(input: {
  readonly hostKind: IdleAuditHostKind;
  readonly event: SessionInjectionEvent;
  readonly actionRunId: string | null | undefined;
  readonly actionTime: number;
  readonly userObservedTime: number;
}): boolean {
  const { hostKind, event, actionRunId, actionTime, userObservedTime } = input;
  const eventTime = Date.parse(event.ts ?? '');
  return hostKind === 'openclaw' && hasValidReceiptIdentity(event) && event.runId === actionRunId
    && Number.isFinite(eventTime) && Number.isFinite(actionTime)
    && Number.isFinite(userObservedTime) && eventTime < userObservedTime && userObservedTime <= actionTime
    && (event.principleIds.length > 0 || event.intentInjected === true);
}

/** A missing run/turn identifier is not evidence of a mismatch. Reject only
 * events that fall outside every observed non-Owner action's known context. */
export function canInjectionOverlapEvidence(input: {
  readonly event: SessionInjectionEvent;
  readonly evidence: readonly EvidenceRow[];
  readonly hostKind: IdleAuditHostKind;
  readonly scopedEvents: readonly SessionInjectionEvent[];
}): boolean {
  const { event, evidence, hostKind, scopedEvents } = input;
  const { runId } = event;
  const actions = evidence.filter((row) => row.kind !== 'user' && row.kind !== 'user_turn');
  if (actions.length === 0) return true;
  const eventTime = Date.parse(event.ts ?? '');
  return actions.some((row) => {
    if (runId && runId !== 'unknown' && row.runId && row.runId !== 'unknown' && runId !== row.runId) return false;
    const start = Date.parse(row.turnStartedAt ?? '');
    const end = Date.parse(row.at);
    return !Number.isFinite(eventTime)
      || ((!Number.isFinite(end) || eventTime <= end) && (!Number.isFinite(start) || eventTime >= start
        || canNativeCodexReceiptPrecedeObservation({ hostKind, event, scopedEvents, actionRunId: row.runId, actionTime: end })));
  });
}

export interface EvidenceRow extends VerificationEvidenceRow {
  readonly runId?: string;
  readonly turnStartedAt?: string;
  readonly at: string;
  /** Internal stable identity for dedupe; never serialized into the prompt. */
  readonly rowKey?: string;
  /** True only for the preserved, verifiable first Owner goal. */
  readonly isFirstUserGoal?: boolean;
}

export type FirstUserGoalState = 'included' | 'unavailable';

export interface AuditEvidenceCoverage {
  readonly source: 'openclaw' | 'governance_observations';
  /** Rows read into the bounded fact window. */
  readonly observedRows: number;
  readonly displayRows: number;
  readonly displayRowLimit: number;
  readonly factRowLimit: number;
  readonly factWindowTruncated: boolean;
  readonly displayWindowTruncated: boolean;
  readonly firstUserGoal: FirstUserGoalState;
  /** Rows skipped between the preserved first goal and the latest tail; null when unknown due to truncation. */
  readonly omittedBetweenFirstGoalAndTail: number | null;
  readonly missingToolFieldsObserved: boolean;
  readonly unresolvedToolOutcomesObserved: boolean;
}

export interface AuditEvidenceSnapshot {
  readonly displayRows: readonly EvidenceRow[];
  readonly factRows: readonly EvidenceRow[];
  readonly coverage: AuditEvidenceCoverage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tableExists(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name) !== undefined;
}

function truncate(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1)}…`;
}

function runIdentity(value: unknown): { runId?: string } {
  return typeof value === 'string' && value.trim() && value !== 'unknown' ? { runId: value } : {};
}

function objectValue(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function shellCommand(facts: Record<string, unknown>): string | null {
  const toolName = nonEmptyString(facts.toolName);
  if (toolName !== null && !/^(?:exec|exec_command|shell|shell_command|bash|powershell|run_command)$/i.test(toolName)) return null;
  const { command } = facts;
  if (Array.isArray(command)) {
    const argv = command;
    if (!argv.every((part): part is string => typeof part === 'string')) return null;
    const flag = argv.findIndex(part => /^-(?:lc|c|command)$/i.test(part));
    if (flag > 0 && /(?:^|[\\/])(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?$/i.test(argv[0] ?? '')) {
      return argv[flag + 1] ?? null;
    }
    return argv.join(' ');
  }
  if (typeof command === 'string') return command;
  const args = objectValue(facts.params);
  const nested = args.command ?? args.cmd;
  return typeof nested === 'string' ? nested : null;
}

/** A path as the model sees it; strips surrounding quotes and normalizes separators. */
function cleanPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^['"`]|['"`]$/g, '');
  if (trimmed.length === 0 || trimmed.includes('\n') || trimmed.length > 512) return null;
  return trimmed.replace(/\\/g, '/');
}

function collectPathsFromParams(params: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const keys = ['file_path', 'filePath', 'path', 'target_file', 'targetFile', 'file', 'filename', 'file_name', 'notebook_path', 'absolute_path', 'paths', 'files'];
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string') {
      const cleaned = cleanPath(value);
      if (cleaned !== null) paths.push(cleaned);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          const cleaned = cleanPath(item);
          if (cleaned !== null) paths.push(cleaned);
        }
      }
    }
  }
  return paths;
}

const PATCH_FILE_HEADER_RE = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/gi;
const PATCH_MOVE_HEADER_RE = /^\*\*\*\s+Move to:\s*([^\r\n]+)$/gim;

function collectPatchPaths(text: string): string[] {
  const paths: string[] = [];
  for (const re of [PATCH_FILE_HEADER_RE, PATCH_MOVE_HEADER_RE]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null = re.exec(text);
    while (match !== null) {
      const cleaned = match[1] !== undefined ? cleanPath(match[1]) : null;
      if (cleaned !== null) paths.push(cleaned);
      match = re.exec(text);
    }
  }
  return paths;
}

const READ_TOOL_RE = /^(?:read|read_file|readfile|view|view_file|view_file_content|get_file|get_file_content|cat_file|file_read|open_file|read_text_file)$/i;
const WRITE_TOOL_RE = /^(?:edit|edit_file|write|write_file|write_to_file|create_file|create|replace_file_content|multi_replace_file_content|str_replace|str_replace_editor|apply_patch|patch|delete_file|move_file|rename_file|notebook_edit|file_write)$/i;
const SEARCH_OR_LIST_TOOL_RE = /^(?:grep|grep_search|find_by_name|list_dir|list_directory|glob|ls|search_files?)$/i;

function shellReadPaths(command: string): string[] {
  const segments = command.split(/\s*(?:&&|\|\||;|\|)\s*/);
  const paths: string[] = [];
  for (const rawSegment of segments) {
    const segment = rawSegment.trim().replace(/^\$\s*/, '');
    const tokens = segment.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const head = path.basename(tokens[0] ?? '').replace(/\.exe$/i, '').toLowerCase();
    if (head !== 'cat' && head !== 'head' && head !== 'tail') continue;
    // A redirection writes; it does not prove a successful content read of the target.
    if (/[<>]/.test(segment)) continue;
    for (const token of tokens.slice(1)) {
      if (token.startsWith('-')) continue;
      const cleaned = cleanPath(token);
      if (cleaned !== null) paths.push(cleaned);
    }
  }
  return paths;
}

type Success = true | false | null;

function outcomeSuccess(facts: Record<string, unknown>): Success {
  const nested = isRecord(facts.result) ? facts.result : {};
  const statusRaw = facts.resultStatus ?? facts.outcome ?? facts.status ?? nested.status ?? nested.resultStatus;
  const status = typeof statusRaw === 'string' ? statusRaw.toLowerCase() : null;
  if (status !== null) {
    if (/^(?:failed|failure|error)$/.test(status)) return false;
    if (/^(?:success|succeeded|ok|completed?|passed)$/.test(status)) return true;
  }
  const exitRaw = facts.exitCode ?? facts.exit_code ?? nested.exitCode ?? nested.exit_code;
  if (typeof exitRaw === 'number' && Number.isInteger(exitRaw)) return exitRaw === 0 ? true : false;
  if (typeof facts.error === 'string' && facts.error.trim().length > 0) return false;
  const nestedError = nested.error;
  if (typeof nestedError === 'string' && nestedError.trim().length > 0) return false;
  return null;
}

function toolOutput(facts: Record<string, unknown>): string {
  const nested = isRecord(facts.result) ? facts.result : {};
  const values = [facts.stdout, facts.stderr, facts.output, facts.error, nested.stdout, nested.stderr, nested.output, nested.error];
  return values.filter((x): x is string => typeof x === 'string').join(' ');
}

function structuredFileOperations(input: {
  readonly toolName: string | null;
  readonly params: Record<string, unknown>;
  readonly commandText: string | null;
  readonly success: Success;
  readonly rawText: string;
}): { readonly operations: readonly ToolFileOperation[]; readonly missingFields: boolean } {
  const { toolName, params, commandText, success, rawText } = input;
  if (toolName === null) return { operations: [], missingFields: true };
  const name = toolName.trim();
  const record = (paths: readonly string[], operation: 'read' | 'write'): ToolFileOperation[] => {
    if (success === null) return [];
    return paths.map(filePath => ({ path: filePath, operation, success }));
  };

  if (READ_TOOL_RE.test(name)) {
    const paths = collectPathsFromParams(params);
    return { operations: record(paths, 'read'), missingFields: paths.length === 0 };
  }
  if (WRITE_TOOL_RE.test(name)) {
    let paths = collectPathsFromParams(params);
    if (paths.length === 0) {
      const patchSource = [rawText, commandText ?? '', typeof params.input === 'string' ? params.input : '', typeof params.patch === 'string' ? params.patch : ''].join('\n');
      paths = collectPatchPaths(patchSource);
    }
    return { operations: record(paths, 'write'), missingFields: paths.length === 0 };
  }
  if (SEARCH_OR_LIST_TOOL_RE.test(name)) {
    // Listing/searching a directory is never proof of reading a specific file.
    return { operations: [], missingFields: false };
  }
  if (commandText !== null) {
    const paths = shellReadPaths(commandText);
    if (paths.length > 0) return { operations: record(paths, 'read'), missingFields: false };
  }
  return { operations: [], missingFields: false };
}

interface ToolRowInput {
  readonly at: string;
  readonly kind: string;
  readonly facts: Record<string, unknown>;
  readonly runId?: unknown;
  readonly rowKey?: string;
  readonly rawText?: string;
}

function toolRow(input: ToolRowInput): EvidenceRow {
  const { at, kind, facts, runId } = input;
  const nested = isRecord(facts.result) ? facts.result : {};
  const commandText = shellCommand(facts);
  const exitRaw = facts.exitCode ?? facts.exit_code ?? nested.exitCode ?? nested.exit_code;
  const exitCode = typeof exitRaw === 'number' && Number.isInteger(exitRaw) ? exitRaw : null;
  const statusRaw = facts.resultStatus ?? facts.outcome ?? facts.status ?? nested.status;
  const outcome = typeof statusRaw === 'string' && /^(failed|failure|error)$/i.test(statusRaw) ? 'failure'
    : typeof statusRaw === 'string' ? statusRaw : null;
  const output = toolOutput(facts);
  const toolName = nonEmptyString(facts.toolName) ?? nonEmptyString(facts.tool_name) ?? nonEmptyString(facts.name);
  const params = objectValue(facts.params);
  const success = outcomeSuccess(facts);
  const structured = structuredFileOperations({
    toolName, params, commandText, success, rawText: input.rawText ?? '',
  });
  const tool = toolName ?? 'command';
  const detail = [tool, commandText, outcome, exitCode === null ? '' : 'exit=' + exitCode, output].join(' ');
  return {
    at, kind, commandText, exitCode, outcome, output,
    ...runIdentity(runId),
    ...(input.rowKey ? { rowKey: input.rowKey } : {}),
    toolName,
    ...(structured.operations.length > 0 ? { fileOperations: structured.operations } : {}),
    toolResultKnown: success !== null,
    ...(structured.missingFields ? { toolFieldsMissing: true } : {}),
    text: truncateHeadTail(detail, MAX_ENTRY_CHARS), truncated: detail.length > MAX_ENTRY_CHARS,
  };
}

function evidenceRow(params: {
  readonly value: unknown;
  readonly kind: string;
  readonly textColumn: string;
  readonly timeColumn: string;
  readonly rowKey?: string;
}): EvidenceRow | null {
  if (!isRecord(params.value) || typeof params.value[params.timeColumn] !== 'string') return null;
  const rawText = params.value[params.textColumn];
  const text = typeof rawText === 'string' ? rawText : '';
  const at = params.value[params.timeColumn];
  if (text.trim().length === 0 || typeof at !== 'string') return null;
  return {
    at, ...runIdentity(params.value.run_id), kind: params.kind,
    ...(params.rowKey ? { rowKey: params.rowKey } : {}),
    text: truncate(text, MAX_ENTRY_CHARS),
  };
}

interface CollectedWindow {
  readonly factRows: EvidenceRow[];
  readonly factWindowTruncated: boolean;
  readonly firstGoal: EvidenceRow | null;
  readonly firstGoalAvailable: boolean;
}

function collectOpenClawWindow(db: Database.Database, sessionId: string): CollectedWindow {
  const limit = MAX_FACT_ROWS + 1;
  const timed: { row: EvidenceRow; order: number; table: number; id: number }[] = [];
  let truncated = false;

  if (tableExists(db, 'user_turns')) {
    const raw: unknown = db.prepare(
      `SELECT id, COALESCE(raw_text, raw_excerpt, '') AS body, created_at FROM user_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
    ).all(sessionId, limit);
    const rows = Array.isArray(raw) ? raw : [];
    if (rows.length >= limit) truncated = true;
    for (const row of rows) {
      const id = isRecord(row) && typeof row.id === 'number' ? row.id : 0;
      const parsed = evidenceRow({ value: row, kind: 'user', textColumn: 'body', timeColumn: 'created_at', rowKey: `user:${id}` });
      if (parsed !== null) timed.push({ row: parsed, order: Date.parse(parsed.at), table: 0, id });
    }
  }
  if (tableExists(db, 'assistant_turns')) {
    const raw: unknown = db.prepare(
      'SELECT id, run_id, sanitized_text AS body, created_at FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    ).all(sessionId, limit);
    const rows = Array.isArray(raw) ? raw : [];
    if (rows.length >= limit) truncated = true;
    for (const row of rows) {
      const id = isRecord(row) && typeof row.id === 'number' ? row.id : 0;
      const parsed = evidenceRow({ value: row, kind: 'assistant', textColumn: 'body', timeColumn: 'created_at', rowKey: `assistant:${id}` });
      if (parsed !== null) timed.push({ row: parsed, order: Date.parse(parsed.at), table: 1, id });
    }
  }
  if (tableExists(db, 'tool_calls')) {
    const raw: unknown = db.prepare(
      `SELECT id, tool_name, outcome, exit_code, params_json, turn_id, error_message, result_preview, created_at
       FROM tool_calls WHERE session_id = ? AND (host_kind IS NULL OR host_kind = 'openclaw') ORDER BY id DESC LIMIT ?`,
    ).all(sessionId, limit);
    const rows = Array.isArray(raw) ? raw : [];
    if (rows.length >= limit) truncated = true;
    for (const value of rows) {
      if (!isRecord(value) || typeof value.created_at !== 'string') continue;
      const id = typeof value.id === 'number' ? value.id : 0;
      timed.push({
        row: toolRow({
          at: value.created_at,
          kind: 'tool',
          facts: {
            toolName: value.tool_name, params: value.params_json, exitCode: value.exit_code,
            outcome: value.outcome, output: value.result_preview, error: value.error_message,
          },
          runId: value.turn_id,
          rowKey: `tool:${id}`,
        }),
        order: Date.parse(value.created_at), table: 2, id,
      });
    }
  }
  // Verifiable per-table order is the autoincrement id; timestamps only
  // interleave tables and never reorder rows inside one table.
  timed.sort((a, b) => {
    const aFinite = Number.isFinite(a.order);
    const bFinite = Number.isFinite(b.order);
    if (aFinite && bFinite && a.order !== b.order) return a.order - b.order;
    if (aFinite !== bFinite) return aFinite ? -1 : 1;
    return a.table - b.table || a.id - b.id;
  });
  const all = timed.map(entry => entry.row);
  const factRows = all.length > MAX_FACT_ROWS ? all.slice(-MAX_FACT_ROWS) : all;
  if (all.length > MAX_FACT_ROWS) truncated = true;

  let firstGoal: EvidenceRow | null = null;
  let firstGoalAvailable = false;
  if (tableExists(db, 'user_turns')) {
    const raw: unknown = db.prepare(
      `SELECT id, COALESCE(raw_text, raw_excerpt, '') AS body, created_at FROM user_turns WHERE session_id = ? ORDER BY id ASC LIMIT 1`,
    ).get(sessionId);
    const parsed = evidenceRow({ value: raw, kind: 'user', textColumn: 'body', timeColumn: 'created_at', rowKey: isRecord(raw) ? `user:${String(raw.id)}` : undefined });
    firstGoalAvailable = parsed !== null;
    if (parsed !== null) firstGoal = parsed;
  }
  return { factRows, factWindowTruncated: truncated, firstGoal, firstGoalAvailable };
}

function collectGovernanceWindow(db: Database.Database, candidate: IdleAuditSessionCandidate): CollectedWindow {
  if (!tableExists(db, 'governance_observations')) {
    return { factRows: [], factWindowTruncated: false, firstGoal: null, firstGoalAvailable: false };
  }
  // WorkBuddy transcript message IDs are not hook generations. Only an
  // unambiguous native call ID present once on BOTH sides of the same host /
  // session can bind a tool action to its actual live-hook generation.
  // No text, timestamp matching or synthesis of assistant turn identity.
  const hasNativeCalls = candidate.hostKind === 'workbuddy' && tableExists(db,'tool_calls')
    && Boolean(db.prepare("SELECT 1 FROM pragma_table_info('governance_observations') WHERE name='tool_use_id'").get())
    && Number(db.prepare("SELECT COUNT(*) FROM pragma_table_info('tool_calls') WHERE name IN ('tool_use_id','turn_id','host_kind')").pluck().get()) === 3;
  const nativeCallTurn = hasNativeCalls ? db.prepare(`
    SELECT turn_id FROM tool_calls WHERE host_kind='workbuddy' AND session_id=? AND tool_use_id=?
      AND (SELECT COUNT(*) FROM governance_observations WHERE host_kind='workbuddy' AND root_session_id=? AND kind='tool_call' AND tool_use_id=?)=1
    LIMIT 2`) : null;
  const limit = MAX_FACT_ROWS + 1;
  // Fetch the latest bounded window by host time/id, then order it by the
  // verifiable transcript source order where both rows carry one. Arrival /
  // observed time is only the fallback for rows without source_order and the
  // tie-breaker — it never reorders two rows that both carry source_order.
  const raw: unknown = db.prepare(
    `SELECT id, kind, host_turn_id, visible_text, sanitized_tool_facts_json, observed_at, source_order, source_ordinal, ${hasNativeCalls ? 'tool_use_id' : 'NULL AS tool_use_id'}
     FROM governance_observations
     WHERE host_kind = ? AND root_session_id = ? AND rollout_identity = ?
       AND kind IN ('user_turn', 'assistant_turn', 'tool_call')
       AND retention_class IN ('operational', 'promoted')
     ORDER BY observed_at DESC, id DESC
     LIMIT ?`,
  ).all(candidate.hostKind, candidate.sessionId, candidate.rolloutIdentity, limit);
  const rows = Array.isArray(raw) ? raw : [];
  const truncated = rows.length >= limit;
  const sourceOrder = (row: Record<string, unknown>): number | null =>
    typeof row.source_order === 'number' && Number.isFinite(row.source_order) ? row.source_order : null;
  const sourceOrdinal = (row: Record<string, unknown>): number =>
    typeof row.source_ordinal === 'number' && Number.isFinite(row.source_ordinal) ? row.source_ordinal : Number.MAX_SAFE_INTEGER;
  const rowId = (row: Record<string, unknown>): number => typeof row.id === 'number' ? row.id : 0;
  const validRows = rows.filter((row): row is Record<string, unknown> => isRecord(row));
  const allCarrySourceOrder = validRows.every((row) => sourceOrder(row) !== null);
  const ordered = validRows.sort((a, b) => {
    if (allCarrySourceOrder) {
      const aOrder = sourceOrder(a) ?? Number.MAX_SAFE_INTEGER;
      const bOrder = sourceOrder(b) ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) return aOrder - bOrder;
      const aOrd = sourceOrdinal(a);
      const bOrd = sourceOrdinal(b);
      if (aOrd !== bOrd) return aOrd - bOrd;
    }
    const aAt = typeof a.observed_at === 'string' ? Date.parse(a.observed_at) : NaN;
    const bAt = typeof b.observed_at === 'string' ? Date.parse(b.observed_at) : NaN;
    if (Number.isFinite(aAt) && Number.isFinite(bAt) && aAt !== bAt) return aAt - bAt;
    if (Number.isFinite(aAt) !== Number.isFinite(bAt)) return Number.isFinite(aAt) ? -1 : 1;
    const aOrder = sourceOrder(a) ?? Number.MAX_SAFE_INTEGER;
    const bOrder = sourceOrder(b) ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    const aOrd = sourceOrdinal(a);
    const bOrd = sourceOrdinal(b);
    if (aOrd !== bOrd) return aOrd - bOrd;
    return rowId(a) - rowId(b);
  });
  const factRows: EvidenceRow[] = [];
  for (const value of ordered) {
    if (!isRecord(value) || typeof value.kind !== 'string' || typeof value.observed_at !== 'string') continue;
    const id = typeof value.id === 'number' ? value.id : 0;
    const at = value.observed_at;
    const rowKey = `gov:${id}`;
    // WorkBuddy message IDs do not identify hook generations.
    let run = candidate.hostKind === 'codex' ? value.host_turn_id : null;
    if (nativeCallTurn !== null && value.kind === 'tool_call' && typeof value.tool_use_id === 'string' && value.tool_use_id.trim()) {
      const hits: unknown[] = nativeCallTurn.all(candidate.sessionId,value.tool_use_id,candidate.sessionId,value.tool_use_id);
      if (hits.length === 1 && isRecord(hits[0]) && typeof hits[0].turn_id === 'string') run = hits[0].turn_id;
    }
    if (value.kind === 'tool_call') {
      const outer = objectValue(value.sanitized_tool_facts_json);
      const facts = isRecord(outer.facts) ? outer.facts : outer;
      factRows.push(toolRow({ at, kind: value.kind, facts, runId: run, rowKey }));
    } else if (value.kind === 'user_turn' && !String(value.visible_text ?? '').trim()) {
      // Even a redacted Owner turn breaks the preceding inference window.
      factRows.push({ at, kind: value.kind, text: '', ...runIdentity(run), rowKey });
    } else if (typeof value.visible_text === 'string' && value.visible_text.trim()) {
      factRows.push({ at, kind: value.kind, text: truncate(value.visible_text, MAX_ENTRY_CHARS), ...runIdentity(run), rowKey });
    }
  }
  const boundedRows = factRows.length > MAX_FACT_ROWS ? factRows.slice(-MAX_FACT_ROWS) : factRows;

  // The first Owner goal is looked up separately. An earliest user_turn with a
  // redacted/empty body is reported unavailable — never skipped in favour of a
  // later turn that would then be mislabelled as the "first" goal.
  const rawFirst: unknown = db.prepare(
    `SELECT id, visible_text, observed_at
     FROM governance_observations
     WHERE host_kind = ? AND root_session_id = ? AND rollout_identity = ?
       AND kind = 'user_turn' AND retention_class IN ('operational', 'promoted')
     ORDER BY (source_order IS NULL) ASC, source_order ASC, source_ordinal ASC, id ASC
     LIMIT 1`,
  ).get(candidate.hostKind, candidate.sessionId, candidate.rolloutIdentity);
  const firstRow = isRecord(rawFirst) ? rawFirst : null;
  const firstText = firstRow !== null && typeof firstRow.visible_text === 'string' && firstRow.visible_text.trim()
    ? truncate(firstRow.visible_text, MAX_ENTRY_CHARS) : null;
  const firstGoalAvailable = firstText !== null && firstRow !== null && typeof firstRow.observed_at === 'string';
  const firstGoal: EvidenceRow | null = firstGoalAvailable && firstRow !== null
    ? { at: String(firstRow.observed_at), kind: 'user_turn', text: firstText ?? '', rowKey: `gov:${String(firstRow.id)}` }
    : null;
  return { factRows: boundedRows, factWindowTruncated: truncated || factRows.length > MAX_FACT_ROWS, firstGoal, firstGoalAvailable };
}

function attachTurnContext(rows: readonly EvidenceRow[]): EvidenceRow[] {
  let start: string | undefined;
  return rows.map((row) => {
    if (row.kind === 'user' || row.kind === 'user_turn') start = row.at;
    return {
      ...row,
      ...(start ? { turnStartedAt: start } : {}),
      ...(row.runId || start ? { turn: row.runId ?? start } : {}),
    };
  });
}

function runKey(row: EvidenceRow): string {
  return row.rowKey ?? `${row.kind}|${row.at}|${row.text}`;
}

function buildDisplayRows(input: {
  readonly factRows: readonly EvidenceRow[];
  readonly firstGoal: EvidenceRow | null;
  readonly firstGoalAvailable: boolean;
}): { readonly rows: EvidenceRow[]; readonly omitted: number | null; readonly truncated: boolean } {
  const { factRows, firstGoal, firstGoalAvailable } = input;
  const firstKey = firstGoal !== null && firstGoalAvailable ? runKey(firstGoal) : null;
  const tailLimit = firstKey !== null ? MAX_EVIDENCE_ROWS - 1 : MAX_EVIDENCE_ROWS;
  let tail = factRows.slice(-tailLimit);
  if (firstKey !== null && tail.some(row => runKey(row) === firstKey)) {
    tail = factRows.slice(-MAX_EVIDENCE_ROWS);
  }
  const combined: EvidenceRow[] = [];
  const seen = new Set<string>();
  if (firstKey !== null && firstGoal !== null) {
    combined.push({ ...firstGoal, isFirstUserGoal: true });
    seen.add(firstKey);
  }
  for (const row of tail) {
    // A redacted/empty turn still breaks the fact window, but it is not a
    // verifiable display row the model can cite.
    if (row.text.length === 0) continue;
    const key = runKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(row);
  }
  // Preserve the verifiable source order established for the fact window; the
  // preserved first goal precedes the tail in that same order.

  // Total char budget keeps the preserved first goal and the newest rows,
  // never silently truncating individual rows into a different observation.
  const totalChars = combined.reduce((sum, row) => sum + row.text.length, 0);
  let dropped = false;
  if (totalChars > MAX_TOTAL_EVIDENCE_CHARS) {
    const kept: EvidenceRow[] = [];
    const first = combined.find(row => row.isFirstUserGoal === true);
    let remaining = Math.max(0, MAX_TOTAL_EVIDENCE_CHARS - (first?.text.length ?? 0));
    for (let i = combined.length - 1; i >= 0; i--) {
      const row = combined[i];
      if (row === undefined || row.isFirstUserGoal === true) continue;
      if (row.text.length <= remaining) {
        kept.push(row);
        remaining -= row.text.length;
      } else {
        dropped = true;
      }
    }
    combined.splice(0, combined.length, ...(first ? [first, ...kept.reverse()] : kept.reverse()));
  }

  const displayKeys = new Set(combined.map(runKey));
  const omittedFromFactRows = factRows.filter(row => !displayKeys.has(runKey(row))).length;
  const omitted = factRows.length > 0 ? omittedFromFactRows : null;
  return { rows: combined, omitted, truncated: dropped };
}

/** One chronological, bounded snapshot separating display rows from fact rows. */
export function readAuditEvidenceSnapshot(db: Database.Database, candidate: IdleAuditSessionCandidate): AuditEvidenceSnapshot {
  const window = candidate.hostKind === 'openclaw'
    ? collectOpenClawWindow(db, candidate.sessionId)
    : collectGovernanceWindow(db, candidate);
  const factRows = attachTurnContext(window.factRows);
  const firstGoal = window.firstGoal === null ? null : attachTurnContext([window.firstGoal])[0] ?? null;
  const display = buildDisplayRows({ factRows, firstGoal, firstGoalAvailable: window.firstGoalAvailable });
  const missingToolFieldsObserved = factRows.some(row => row.toolFieldsMissing === true);
  const unresolvedToolOutcomesObserved = factRows.some(row => row.toolResultKnown === false);
  const displayWindowTruncated = window.factWindowTruncated || display.truncated || (display.omitted ?? 0) > 0;
  const coverage: AuditEvidenceCoverage = {
    source: candidate.hostKind === 'openclaw' ? 'openclaw' : 'governance_observations',
    observedRows: factRows.length,
    displayRows: display.rows.length,
    displayRowLimit: MAX_EVIDENCE_ROWS,
    factRowLimit: MAX_FACT_ROWS,
    factWindowTruncated: window.factWindowTruncated,
    displayWindowTruncated,
    firstUserGoal: window.firstGoalAvailable ? 'included' : 'unavailable',
    omittedBetweenFirstGoalAndTail: window.factWindowTruncated ? null : display.omitted,
    missingToolFieldsObserved,
    unresolvedToolOutcomesObserved,
  };
  const marked = display.rows.map(row => displayWindowTruncated ? { ...row, windowTruncated: true } : row);
  return { displayRows: marked, factRows, coverage };
}

/**
 * Display-window convenience view (at most 18 rows). Fact extraction must use
 * `readAuditEvidenceSnapshot` so it reads the larger bounded fact window.
 */
export function readAuditEvidence(db: Database.Database, candidate: IdleAuditSessionCandidate): EvidenceRow[] {
  return [...readAuditEvidenceSnapshot(db, candidate).displayRows];
}
