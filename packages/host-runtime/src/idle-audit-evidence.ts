import type Database from 'better-sqlite3';
import type { IdleAuditSessionCandidate } from './idle-turn-audit.js';
import { truncateHeadTail, type VerificationEvidenceRow } from './verification-evidence-facts.js';

const MAX_EVIDENCE_ROWS = 18;
const MAX_ENTRY_CHARS = 520;
const MAX_TOTAL_EVIDENCE_CHARS = 9_000;

export interface EvidenceRow extends VerificationEvidenceRow {
  readonly runId?: string;
  readonly turnStartedAt?: string;
  readonly at: string;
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

function shellCommand(facts: Record<string, unknown>): string | null {
  if (facts.toolName !== null && (typeof facts.toolName !== 'string'
    || !/^(?:exec|exec_command|shell|shell_command|bash|powershell|run_command)$/i.test(facts.toolName))) return null;
  if (Array.isArray(facts.command)) {
    const argv = facts.command;
    if (!argv.every((part): part is string => typeof part === 'string')) return null;
    const flag = argv.findIndex(part => /^-(?:lc|c|command)$/i.test(part));
    if (flag > 0 && /(?:^|[\\/])(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?$/i.test(argv[0] ?? '')) {
      return argv[flag + 1] ?? null;
    }
    return argv.join(' ');
  }
  if (typeof facts.command === 'string') return facts.command;
  const args = objectValue(facts.params);
  const command = args.command ?? args.cmd;
  return typeof command === 'string' ? command : null; // An opaque or truncated argument is not command evidence.
}

interface ToolRowInput {
  readonly at: string;
  readonly kind: string;
  readonly facts: Record<string, unknown>;
  readonly runId?: unknown;
}

function toolRow(input: ToolRowInput): EvidenceRow {
  const { at, kind, facts, runId } = input;
  const commandText = shellCommand(facts);
  const exitCode = typeof facts.exitCode === 'number' && Number.isInteger(facts.exitCode) ? facts.exitCode : null;
  const status = facts.resultStatus ?? facts.outcome;
  const outcome = typeof status === 'string' && /^(failed|failure|error)$/i.test(status) ? 'failure'
    : typeof status === 'string' ? status : null;
  const output = [facts.stdout, facts.stderr, facts.output, facts.error].filter(x => typeof x === 'string').join(' ');
  const tool = typeof facts.toolName === 'string' ? facts.toolName : 'command';
  const detail = [tool, commandText, outcome, exitCode === null ? '' : 'exit=' + exitCode, output].join(' ');
  return { at, kind, commandText, exitCode, outcome, output, ...runIdentity(runId),
    text: truncateHeadTail(detail, MAX_ENTRY_CHARS), truncated: detail.length > MAX_ENTRY_CHARS };
}

function evidenceRow(params: {
  readonly value: unknown;
  readonly kind: string;
  readonly textColumn: string;
  readonly timeColumn: string;
}): EvidenceRow | null {
  if (!isRecord(params.value) || typeof params.value[params.timeColumn] !== 'string') return null;
  const rawText = params.value[params.textColumn];
  const text = typeof rawText === 'string' ? rawText : '';
  const at = params.value[params.timeColumn];
  if (text.trim().length === 0 || typeof at !== 'string') return null;
  return { at, ...runIdentity(params.value.run_id), kind: params.kind, text: truncate(text, MAX_ENTRY_CHARS) };
}

function collectOpenClawEvidence(db: Database.Database, sessionId: string): EvidenceRow[] {
  const rows: EvidenceRow[] = [];
  if (tableExists(db, 'user_turns')) {
    const raw: unknown = db.prepare(
      `SELECT id, COALESCE(raw_text, raw_excerpt, '') AS body, created_at FROM user_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
    ).all(sessionId, MAX_EVIDENCE_ROWS + 1);
    if (Array.isArray(raw)) {
      for (const row of raw) {
        const parsed = evidenceRow({ value: row, kind: 'user', textColumn: 'body', timeColumn: 'created_at' });
        if (parsed !== null) rows.push(parsed);
      }
    }
  }
  if (tableExists(db, 'assistant_turns')) {
    const raw: unknown = db.prepare(
      'SELECT id, run_id, sanitized_text AS body, created_at FROM assistant_turns WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    ).all(sessionId, MAX_EVIDENCE_ROWS + 1);
    if (Array.isArray(raw)) {
      for (const row of raw) {
        const parsed = evidenceRow({ value: row, kind: 'assistant', textColumn: 'body', timeColumn: 'created_at' });
        if (parsed !== null) rows.push(parsed);
      }
    }
  }
  if (tableExists(db, 'tool_calls')) {
    const raw: unknown = db.prepare(
      `SELECT id, tool_name, outcome, exit_code, params_json, turn_id, error_message, result_preview, created_at
       FROM tool_calls WHERE session_id = ? AND (host_kind IS NULL OR host_kind = 'openclaw') ORDER BY id DESC LIMIT ?`,
    ).all(sessionId, MAX_EVIDENCE_ROWS + 1);
    if (Array.isArray(raw)) {
      for (const value of raw) {
        if (!isRecord(value) || typeof value.created_at !== 'string' || typeof value.tool_name !== 'string' || typeof value.outcome !== 'string') continue;
        rows.push(toolRow({
          at: value.created_at,
          kind: 'tool',
          facts: {
            toolName: value.tool_name, params: value.params_json, exitCode: value.exit_code,
            outcome: value.outcome, output: value.result_preview, error: value.error_message,
          },
          runId: value.turn_id,
        }));
      }
    }
  }
  return rows;
}

function collectGovernanceEvidence(db: Database.Database, candidate: IdleAuditSessionCandidate): EvidenceRow[] {
  if (!tableExists(db, 'governance_observations')) return [];
  const raw: unknown = db.prepare(
    `SELECT id, kind, host_turn_id, visible_text, sanitized_tool_facts_json, observed_at
     FROM governance_observations
     WHERE host_kind = ? AND root_session_id = ? AND rollout_identity = ?
       AND kind IN ('user_turn', 'assistant_turn', 'tool_call')
       AND retention_class IN ('operational', 'promoted')
     ORDER BY observed_at DESC, id DESC LIMIT ?`,
  ).all(candidate.hostKind, candidate.sessionId, candidate.rolloutIdentity, MAX_EVIDENCE_ROWS + 1);
  if (!Array.isArray(raw)) return [];
  const rows: EvidenceRow[] = [];
  for (const value of raw.reverse()) {
    if (!isRecord(value) || typeof value.kind !== 'string' || typeof value.observed_at !== 'string') continue;
    const at = value.observed_at;
    // WorkBuddy message IDs do not identify hook generations.
    const run = candidate.hostKind === 'codex' ? value.host_turn_id : null;
    if (value.kind === 'tool_call') {
      const { facts } = objectValue(value.sanitized_tool_facts_json);
      if (isRecord(facts)) rows.push(toolRow({ at, kind: value.kind, facts, runId: run }));
    } else if (value.kind === 'user_turn' && !String(value.visible_text ?? '').trim()) {
      // Even a redacted Owner turn breaks the preceding inference window.
      rows.push({ at, kind: value.kind, text: '', ...runIdentity(run) });
    } else if (typeof value.visible_text === 'string' && value.visible_text.trim()) {
      rows.push({ at, kind: value.kind, text: truncate(value.visible_text, MAX_ENTRY_CHARS), ...runIdentity(run) });
    }
  }
  return rows;
}

/** One chronological, bounded snapshot contract for both triage and model input. */
export function readAuditEvidence(db: Database.Database, candidate: IdleAuditSessionCandidate): EvidenceRow[] {
  const rows = candidate.hostKind === 'openclaw'
    ? collectOpenClawEvidence(db, candidate.sessionId)
    : collectGovernanceEvidence(db, candidate);
  rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const windowTruncated = rows.length > MAX_EVIDENCE_ROWS;
  let droppedByBudget = false;
  let start: string | undefined;
  const bounded: EvidenceRow[] = [];
  let remaining = MAX_TOTAL_EVIDENCE_CHARS;
  for (const row of rows.slice(-MAX_EVIDENCE_ROWS)) {
    if (row.kind === 'user' || row.kind === 'user_turn') start = row.at;
    bounded.push({ ...row, ...(start ? { turnStartedAt: start } : {}),
      ...(row.runId || start ? { turn: row.runId ?? start } : {}) });
    remaining -= row.text.length;
  }
  while (remaining < 0) {
    const removed = bounded.shift();
    if (removed === undefined) break;
    droppedByBudget = true;
    remaining += removed.text.length;
  }
  return windowTruncated || droppedByBudget
    ? bounded.map((row) => ({ ...row, windowTruncated: true }))
    : bounded;
}
