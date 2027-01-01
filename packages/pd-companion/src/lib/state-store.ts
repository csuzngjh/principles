/**
 * Companion persistent state (userData/companion-state.json).
 * Pure logic; fs persistence lives in the main layer.
 *
 * Notification baselines belong to one verified installation and target binding.
 */

export const NOTIFIED_IDS_CAP = 500;

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface CompanionState {
  noticeBaselines?: Record<string, NoticeBaseline>;
  ruleNotifications?: boolean;
  notifiedUpdateVersions: string[];
  firstRunNoticeShown: boolean;
  workspaceOverride?: string;
}

export function defaultCompanionState(): CompanionState {
  return { notifiedUpdateVersions: [], firstRunNoticeShown: false };
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  // rc-4: validate array ELEMENTS — keep valid strings, drop the rest
  return value.filter((item): item is string => typeof item === 'string');
}

/** Keyed by installation plus target binding, not merely a local approval ID or pathname. */
export interface NoticeBaseline {
  approvals?: { count: number; ids?: string[] };
  rules?: { cursor: string; eventKeys: string[] };
  dispositions?: { subjects: string[] };
}

function parseNoticeBaselines(raw: unknown): Record<string, NoticeBaseline> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: Record<string, NoticeBaseline> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^inst_[a-f0-9]{24}\/(?:ws_[a-f0-9]{24}\/bind_[a-f0-9]{24}|single\/[a-f0-9]{64})$/.test(key) || !isRecord(value)) continue;
    const next: NoticeBaseline = {};
    const { approvals, rules, dispositions } = value;
    if (isRecord(approvals) && typeof approvals.count === 'number' && Number.isSafeInteger(approvals.count) && approvals.count >= 0) {
      const { ids } = approvals;
      if (approvals.count > NOTIFIED_IDS_CAP && ids === undefined) next.approvals = { count: approvals.count };
      else if (Array.isArray(ids) && ids.length === approvals.count && ids.length <= NOTIFIED_IDS_CAP
        && ids.every((id: unknown) => typeof id === 'string' && id.trim().length > 0) && new Set(ids).size === ids.length)
        next.approvals = { count: approvals.count, ids };
    }
    if (isRecord(rules) && isDigest(rules.cursor) && Array.isArray(rules.eventKeys) && rules.eventKeys.length <= NOTIFIED_IDS_CAP
      && rules.eventKeys.every(isDigest) && new Set(rules.eventKeys).size === rules.eventKeys.length)
      next.rules = { cursor: rules.cursor, eventKeys: rules.eventKeys };
    if (isRecord(dispositions) && Array.isArray(dispositions.subjects) && dispositions.subjects.length <= NOTIFIED_IDS_CAP
      && dispositions.subjects.every((s: unknown) => typeof s === 'string' && s.trim().length > 0)
      && new Set(dispositions.subjects).size === dispositions.subjects.length)
      next.dispositions = { subjects: dispositions.subjects };
    if (next.approvals || next.rules || next.dispositions) entries[key] = next;
  }
  return entries;
}

/** Parse untrusted JSON file content (rc-1/rc-4): drop invalid fields, keep valid ones. */
export function parseCompanionState(raw: unknown): CompanionState {
  const state = defaultCompanionState();
  if (!isRecord(raw)) return state;
  const record = raw;
  if (record.ruleNotifications === true) state.ruleNotifications = true;
  if (record.ruleNotifications === false) state.ruleNotifications = false;
  const baselines = parseNoticeBaselines(record.noticeBaselines);
  if (baselines) state.noticeBaselines = baselines;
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

/** Record an update version as notified (idempotent). */
export function markUpdateNotified(state: CompanionState, version: string): CompanionState {
  if (state.notifiedUpdateVersions.includes(version)) return state;
  return { ...state, notifiedUpdateVersions: [...state.notifiedUpdateVersions, version] };
}
