/**
 * Companion persistent state (userData/companion-state.json).
 * Pure logic; fs persistence lives in the main layer.
 *
 * notifiedApprovalIds acts as both baseline and dedup store: ids present at
 * companion startup are recorded silently (no notification flood), and every
 * notified id is capped at NOTIFIED_IDS_CAP (FIFO) to bound file growth.
 */

export const NOTIFIED_IDS_CAP = 500;

export interface RuleAttentionMark {
  workspaceKey: string;
  cursor: string;
  eventKeys: string[];
}

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAttentionMarks(raw: unknown): RuleAttentionMark[] {
  const marks: RuleAttentionMark[] = [];
  if (!Array.isArray(raw)) return marks;
  const entries: unknown[] = raw;
  for (const value of entries) {
    if (!isRecord(value)) continue;
    const { workspaceKey, cursor, eventKeys } = value;
    if (isDigest(workspaceKey) && isDigest(cursor) && Array.isArray(eventKeys)
      && eventKeys.length <= NOTIFIED_IDS_CAP && eventKeys.every(isDigest)) {
      marks.push({ workspaceKey, cursor, eventKeys });
    }
  }
  return marks.slice(-NOTIFIED_IDS_CAP);
}

export interface CompanionState {
  noticeBaselines?: Record<string, NoticeBaseline>;
  ruleNotifications?: boolean;
  ruleAttention?: RuleAttentionMark[];
  notifiedApprovalIds: string[];
  notifiedUpdateVersions: string[];
  firstRunNoticeShown: boolean;
  workspaceOverride?: string;
}

export function defaultCompanionState(): CompanionState {
  return { notifiedApprovalIds: [], notifiedUpdateVersions: [], firstRunNoticeShown: false };
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  // rc-4: validate array ELEMENTS — keep valid strings, drop the rest
  return value.filter((item): item is string => typeof item === 'string');
}

/** Parse untrusted JSON file content (rc-1/rc-4): drop invalid fields, keep valid ones. */
export function parseCompanionState(raw: unknown): CompanionState {
  const state = defaultCompanionState();
  if (!isRecord(raw)) return state;
  const record = raw;
  if (record.ruleNotifications === true) state.ruleNotifications = true;
  const baselines = parseNoticeBaselines(record.noticeBaselines);
  if (baselines) state.noticeBaselines = baselines;
  const marks = parseAttentionMarks(record.ruleAttention);
  if (marks.length) state.ruleAttention = marks;
  state.notifiedApprovalIds = toStringArray(record.notifiedApprovalIds).slice(-NOTIFIED_IDS_CAP);
  state.notifiedUpdateVersions = toStringArray(record.notifiedUpdateVersions);
  if (record.firstRunNoticeShown === true) {
    state.firstRunNoticeShown = true;
  }
  const workspace = record.workspaceOverride;
  if (typeof workspace === 'string' && workspace.length > 0) {
    state.workspaceOverride = workspace;
  }
  // A legacy `encryptedConsoleToken` (removed Console credential) is ignored
  // here and disappears from disk on the next save.
  return state;
}

/** Record approval ids as notified; dedupes and enforces the FIFO cap. */
export function markApprovalsNotified(state: CompanionState, ids: string[]): CompanionState {
  if (ids.length === 0) return state;
  const seen = new Set(state.notifiedApprovalIds);
  const merged = [...state.notifiedApprovalIds];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  return { ...state, notifiedApprovalIds: merged.slice(-NOTIFIED_IDS_CAP) };
}

/** Record an update version as notified (idempotent). */
export function markUpdateNotified(state: CompanionState, version: string): CompanionState {
  if (state.notifiedUpdateVersions.includes(version)) return state;
  return { ...state, notifiedUpdateVersions: [...state.notifiedUpdateVersions, version] };
}

/** Keyed by installation plus target binding, not merely a local approval ID or pathname. */
export interface NoticeBaseline {
  approvals?: { count: number; ids?: string[] };
  rules?: { cursor: string; eventKeys: string[] };
}
function parseNoticeBaselines(raw: unknown): Record<string, NoticeBaseline> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Record<string, NoticeBaseline> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isDigest(key) || !isRecord(value)) continue;
    const next: NoticeBaseline = {};
    const approvals = value.approvals;
    if (isRecord(approvals) && typeof approvals.count === 'number' && Number.isSafeInteger(approvals.count) && approvals.count >= 0) {
      const ids = approvals.ids;
      if (approvals.count > NOTIFIED_IDS_CAP && ids === undefined) next.approvals = { count: approvals.count };
      else if (Array.isArray(ids) && ids.length === approvals.count && ids.length <= NOTIFIED_IDS_CAP
        && ids.every((id: unknown) => typeof id === 'string' && id.trim().length > 0) && new Set(ids).size === ids.length)
        next.approvals = { count: approvals.count, ids };
    }
    const rules = value.rules;
    if (isRecord(rules) && isDigest(rules.cursor) && Array.isArray(rules.eventKeys) && rules.eventKeys.length <= NOTIFIED_IDS_CAP
      && rules.eventKeys.every(isDigest) && new Set(rules.eventKeys).size === rules.eventKeys.length)
      next.rules = { cursor: rules.cursor, eventKeys: rules.eventKeys };
    if (next.approvals || next.rules) entries[key] = next;
  }
  return entries;
}
