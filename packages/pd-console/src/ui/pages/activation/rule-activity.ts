/**
 * Rule activity view model (pure, no React, no i18n runtime, no I/O).
 *
 * Parses the `GET /api/rule-policy/activity` payload from `unknown` into UI
 * types and derives everything the Rule_Glance and Rule_Overview components
 * need to render, so the components carry no counting or branching logic.
 *
 * The UI never imports server code: the types below mirror the response shape
 * and are the only thing the components trust. Anything that fails a guard is
 * dropped (entries, moments, unavailable items) or reported as unavailable
 * (counts); a missing count is never defaulted to zero.
 */
import { truncateByCodePoints } from '../../utils/reading-layout.js';

// ─── UI types ───────────────────────────────────────────────────────────────

export type UiOutcomeCategory =
  | 'followed'
  | 'reminded'
  | 'reminder_undelivered'
  | 'blocked'
  | 'recorded_only'
  | 'waived'
  | 'undecidable';

export interface UiOutcomeCounts {
  readonly followed: number;
  readonly reminded: number;
  readonly reminder_undelivered: number;
  readonly blocked: number;
  readonly recorded_only: number;
  readonly waived: number;
  readonly undecidable: number;
}

export interface UiRuleActivityMoment {
  readonly decidedAt: string;
  readonly category: UiOutcomeCategory;
  readonly actionLabel: string | null;
  readonly targetName: string | null;
  readonly missingSteps: readonly { readonly name: string; readonly recognized: boolean }[];
}

export type UiEnforcementStart = 'observe' | 'remind' | 'block';

export interface UiEnforcement {
  readonly start: UiEnforcementStart;
  readonly escalateAfterReminders: number | null;
  readonly waiverQuota: number;
}

export type UiRunningState =
  | { readonly state: 'running' }
  | { readonly state: 'not_running'; readonly reason: string }
  | { readonly state: 'unknown'; readonly reason: string };

export type UiRuleActivity =
  | {
      readonly status: 'ok';
      readonly checkedCount: number;
      readonly counts: UiOutcomeCounts;
      readonly latestAt: string | null;
      readonly moments: readonly UiRuleActivityMoment[];
    }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface UiRuleActivityEntry {
  readonly activationId: string;
  readonly ruleId: string;
  readonly ruleLineageId: string;
  readonly mode: 'live' | 'shadow';
  readonly title: string;
  readonly summary: string;
  readonly enforcement: UiEnforcement;
  readonly runningState: UiRunningState;
  readonly activity: UiRuleActivity;
}

export interface UiUnavailableItem {
  readonly area: string;
  readonly reason: string;
  readonly nextAction: string;
  readonly activationId?: string;
  readonly notRunning?: boolean;
}

export interface UiRuleActivitySummary {
  readonly generatedAt: string;
  readonly windowDays: number;
  readonly entries: readonly UiRuleActivityEntry[];
  readonly unavailable: readonly UiUnavailableItem[];
}

/** i18n key plus interpolation params. Params that are themselves text must be translated by the caller first. */
export interface I18nRef {
  readonly key: string;
  readonly params: Readonly<Record<string, string | number>>;
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

// ─── Guards ─────────────────────────────────────────────────────────────────

const OUTCOME_CATEGORIES: readonly UiOutcomeCategory[] = [
  'followed',
  'reminded',
  'reminder_undelivered',
  'blocked',
  'recorded_only',
  'waived',
  'undecidable',
];

const MAX_MOMENTS = 3;
/** The server caps target names at 60 code points; the card shows fewer. */
const TARGET_NAME_DISPLAY_MAX = 40;
const MALFORMED_ACTIVITY_REASON = 'malformed_activity';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** rc-5: own keys only, so an inherited or `__proto__` value can never satisfy a required field. */
function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function ownString(record: Record<string, unknown>, key: string): string | null {
  const value = readOwn(record, key);
  return typeof value === 'string' ? value : null;
}

function ownNonEmptyString(record: Record<string, unknown>, key: string): string | null {
  const value = ownString(record, key);
  return value !== null && value.length > 0 ? value : null;
}

function ownCount(record: Record<string, unknown>, key: string): number | null {
  const value = readOwn(record, key);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isOutcomeCategory(value: unknown): value is UiOutcomeCategory {
  return OUTCOME_CATEGORIES.some((category) => category === value);
}

// ─── Parsing ────────────────────────────────────────────────────────────────

function parseEnforcement(raw: unknown): UiEnforcement | null {
  if (!isRecord(raw)) return null;
  const start = readOwn(raw, 'start');
  const escalate = readOwn(raw, 'escalateAfterReminders');
  const quota = readOwn(raw, 'waiverQuota');
  if (start !== 'observe' && start !== 'remind' && start !== 'block') return null;
  if (typeof quota !== 'number' || !Number.isInteger(quota) || quota < 0 || quota > 3) return null;
  if (escalate === null) return { start, escalateAfterReminders: null, waiverQuota: quota };
  if (typeof escalate !== 'number' || !Number.isInteger(escalate) || escalate < 1 || escalate > 5) return null;
  // A count only makes sense for a reminder start; anything else is an inconsistent payload.
  if (start !== 'remind') return null;
  return { start, escalateAfterReminders: escalate, waiverQuota: quota };
}

function parseRunningState(raw: unknown): UiRunningState | null {
  if (!isRecord(raw)) return null;
  const state = readOwn(raw, 'state');
  if (state === 'running') return { state: 'running' };
  if (state !== 'not_running' && state !== 'unknown') return null;
  const reason = ownString(raw, 'reason');
  if (reason === null) return null;
  return state === 'not_running' ? { state: 'not_running', reason } : { state: 'unknown', reason };
}

function parseCounts(raw: unknown): UiOutcomeCounts | null {
  if (!isRecord(raw)) return null;
  const followed = ownCount(raw, 'followed');
  const reminded = ownCount(raw, 'reminded');
  const reminderUndelivered = ownCount(raw, 'reminder_undelivered');
  const blocked = ownCount(raw, 'blocked');
  const recordedOnly = ownCount(raw, 'recorded_only');
  const waived = ownCount(raw, 'waived');
  const undecidable = ownCount(raw, 'undecidable');
  if (
    followed === null || reminded === null || reminderUndelivered === null || blocked === null
    || recordedOnly === null || waived === null || undecidable === null
  ) {
    return null;
  }
  return {
    followed,
    reminded,
    reminder_undelivered: reminderUndelivered,
    blocked,
    recorded_only: recordedOnly,
    waived,
    undecidable,
  };
}

function parseMoment(raw: unknown): UiRuleActivityMoment | null {
  if (!isRecord(raw)) return null;
  const decidedAt = ownNonEmptyString(raw, 'decidedAt');
  const category = readOwn(raw, 'category');
  const actionLabel = readOwn(raw, 'actionLabel');
  const targetName = readOwn(raw, 'targetName');
  const steps = readOwn(raw, 'missingSteps');
  if (decidedAt === null || !isOutcomeCategory(category)) return null;
  if (actionLabel !== null && typeof actionLabel !== 'string') return null;
  if (targetName !== null && typeof targetName !== 'string') return null;
  if (!Array.isArray(steps)) return null;
  const missingSteps: { name: string; recognized: boolean }[] = [];
  for (const step of steps) {
    if (!isRecord(step)) return null;
    const name = ownString(step, 'name');
    const recognized = readOwn(step, 'recognized');
    if (name === null || typeof recognized !== 'boolean') return null;
    missingSteps.push({ name, recognized });
  }
  return { decidedAt, category, actionLabel, targetName, missingSteps };
}

function malformedActivity(): UiRuleActivity {
  return { status: 'unavailable', reason: MALFORMED_ACTIVITY_REASON };
}

function parseActivity(raw: unknown): UiRuleActivity {
  if (!isRecord(raw)) return malformedActivity();
  const status = readOwn(raw, 'status');
  if (status === 'unavailable') {
    const reason = ownString(raw, 'reason');
    return reason === null ? malformedActivity() : { status: 'unavailable', reason };
  }
  if (status !== 'ok') return malformedActivity();
  const checkedCount = ownCount(raw, 'checkedCount');
  const digest = readOwn(raw, 'digest');
  if (checkedCount === null || !isRecord(digest)) return malformedActivity();
  const counts = parseCounts(readOwn(digest, 'counts'));
  const latestAt = readOwn(digest, 'latestAt');
  const rawMoments = readOwn(digest, 'moments');
  if (counts === null || !Array.isArray(rawMoments)) return malformedActivity();
  if (latestAt !== null && typeof latestAt !== 'string') return malformedActivity();
  const moments: UiRuleActivityMoment[] = [];
  for (const rawMoment of rawMoments) {
    const moment = parseMoment(rawMoment);
    if (moment !== null) moments.push(moment);
  }
  return { status: 'ok', checkedCount, counts, latestAt, moments: moments.slice(0, MAX_MOMENTS) };
}

function parseEntry(raw: unknown): UiRuleActivityEntry | null {
  if (!isRecord(raw)) return null;
  const activationId = ownNonEmptyString(raw, 'activationId');
  const ruleId = ownNonEmptyString(raw, 'ruleId');
  const ruleLineageId = ownNonEmptyString(raw, 'ruleLineageId');
  const mode = readOwn(raw, 'mode');
  const title = ownString(raw, 'title');
  const summary = ownString(raw, 'summary');
  const enforcement = parseEnforcement(readOwn(raw, 'enforcement'));
  const runningState = parseRunningState(readOwn(raw, 'runningState'));
  if (activationId === null || ruleId === null || ruleLineageId === null) return null;
  if (mode !== 'live' && mode !== 'shadow') return null;
  if (title === null || summary === null || enforcement === null || runningState === null) return null;
  return {
    activationId,
    ruleId,
    ruleLineageId,
    mode,
    title,
    summary,
    enforcement,
    runningState,
    activity: parseActivity(readOwn(raw, 'activity')),
  };
}

function parseUnavailableItem(raw: unknown): UiUnavailableItem | null {
  if (!isRecord(raw)) return null;
  const area = ownString(raw, 'area');
  const reason = ownString(raw, 'reason');
  const nextAction = ownString(raw, 'nextAction');
  if (area === null || reason === null || nextAction === null) return null;
  const activationId = readOwn(raw, 'activationId');
  const notRunning = readOwn(raw, 'notRunning');
  if (activationId !== undefined && typeof activationId !== 'string') return null;
  if (notRunning !== undefined && typeof notRunning !== 'boolean') return null;
  return {
    area,
    reason,
    nextAction,
    ...(activationId !== undefined ? { activationId } : {}),
    ...(notRunning !== undefined ? { notRunning } : {}),
  };
}

/**
 * Parse an activity-summary response. Returns null when the overall shape is
 * wrong (the caller treats that as a failed request); drops individual
 * malformed entries and unavailable items; downgrades malformed counts to an
 * unavailable activity instead of zero.
 */
export function parseRuleActivitySummary(raw: unknown): UiRuleActivitySummary | null {
  if (!isRecord(raw)) return null;
  const generatedAt = ownNonEmptyString(raw, 'generatedAt');
  const windowDays = readOwn(raw, 'windowDays');
  const rawEntries = readOwn(raw, 'entries');
  const rawUnavailable = readOwn(raw, 'unavailable');
  if (generatedAt === null || typeof windowDays !== 'number' || !Number.isInteger(windowDays) || windowDays < 1) return null;
  if (!Array.isArray(rawEntries) || !Array.isArray(rawUnavailable)) return null;
  const entries: UiRuleActivityEntry[] = [];
  for (const rawEntry of rawEntries) {
    const entry = parseEntry(rawEntry);
    if (entry !== null) entries.push(entry);
  }
  const unavailable: UiUnavailableItem[] = [];
  for (const rawItem of rawUnavailable) {
    const item = parseUnavailableItem(rawItem);
    if (item !== null) unavailable.push(item);
  }
  return { generatedAt, windowDays, entries, unavailable };
}

// ─── Glance ─────────────────────────────────────────────────────────────────

export interface GlanceTotals {
  /** Entries plus unavailable items marked not running. Not a count of rules that checked anything. */
  readonly ruleCount: number;
  /**
   * Entries that are running AND whose counts could be read: the rules the
   * "N rules are running / checked ..." sentence speaks about. A rule that is not
   * running, or whose running state is unknown, is never part of this number.
   */
  readonly runningRuleCount: number;
  /** Entries whose counts could be read. */
  readonly availableRuleCount: number;
  readonly checked: number;
  readonly followed: number;
  /** Delivered reminders from live entries only. */
  readonly reminded: number;
  /** Blocks from live entries only. */
  readonly blocked: number;
  /** Shadow entries: reminders that would have been sent (reminded + undelivered). */
  readonly wouldRemind: number;
  /** Shadow entries: blocks that would have happened. */
  readonly wouldBlock: number;
  /** `not_running` entries plus unavailable items marked `notRunning`. */
  readonly notRunning: number;
  readonly unknownCount: number;
  /** There is something to count but no entry has readable counts. */
  readonly allUnreadable: boolean;
}

/**
 * Totals for the Rule_Glance sentence.
 *
 * `checked`, `followed`, `reminded`, `blocked`, `wouldRemind` and `wouldBlock`
 * sum only entries that are running AND whose counts could be read: the same
 * set as `runningRuleCount`. A `not_running` or `unknown` entry contributes
 * nothing to them, even when it has readable earlier counts.
 *
 * `reminded` and `blocked` count live entries only. A shadow rule never
 * interrupts the agent, so its reminders and blocks are reported separately as
 * `wouldRemind` and `wouldBlock`; adding them to the live totals would tell the
 * Owner something was delivered or stopped when it was not. `followed` and
 * `checked` count every such entry, live or shadow.
 *
 * `availableRuleCount` is wider: every entry with readable counts regardless of
 * running state. It only feeds `allUnreadable`.
 */
export function glanceTotals(summary: UiRuleActivitySummary): GlanceTotals {
  let availableRuleCount = 0;
  let runningRuleCount = 0;
  let checked = 0;
  let followed = 0;
  let reminded = 0;
  let blocked = 0;
  let wouldRemind = 0;
  let wouldBlock = 0;
  let notRunningEntries = 0;
  let unknownCount = 0;
  for (const entry of summary.entries) {
    if (entry.runningState.state === 'not_running') notRunningEntries += 1;
    if (entry.runningState.state === 'unknown') unknownCount += 1;
    if (entry.activity.status !== 'ok') continue;
    const { counts } = entry.activity;
    availableRuleCount += 1;
    // Earlier counts of a rule that is not running (or whose state is unknown) stay
    // readable on its card but must not join the sums, so "N rules checked X times"
    // has N and X over the same rules.
    if (entry.runningState.state !== 'running') continue;
    runningRuleCount += 1;
    checked += entry.activity.checkedCount;
    followed += counts.followed;
    if (entry.mode === 'shadow') {
      wouldRemind += counts.reminded + counts.reminder_undelivered;
      wouldBlock += counts.blocked;
    } else {
      reminded += counts.reminded;
      blocked += counts.blocked;
    }
  }
  const notRunningItems = summary.unavailable.filter((item) => item.notRunning === true).length;
  return {
    ruleCount: summary.entries.length + notRunningItems,
    runningRuleCount,
    availableRuleCount,
    checked,
    followed,
    reminded,
    blocked,
    wouldRemind,
    wouldBlock,
    notRunning: notRunningEntries + notRunningItems,
    unknownCount,
    allUnreadable: (summary.entries.length > 0 || notRunningItems > 0) && availableRuleCount === 0,
  };
}

export type GlanceKind = 'hidden' | 'unreadable' | 'allZero' | 'normal';

/**
 * Which counts sentence of the Rule_Glance applies (Req 3.1-3.5). The
 * not-running count is shown by the component in addition to `normal` and
 * `allZero`, and on its own when the kind is `hidden` for a non-empty summary.
 *
 * - `normal` / `allZero`: at least one rule is running with readable counts
 *   (`runningRuleCount > 0`); the sentence speaks only about those rules.
 * - `unreadable`: no running rule has readable counts, yet something may be
 *   running: a running entry whose counts failed, an entry whose running state
 *   is unknown, an unavailable item that is not a not-running rule, or a failed
 *   request. Never a number.
 * - `hidden`: nothing to say (empty summary), or every rule is not running, so
 *   no rule checked anything and only the not-running sentence applies.
 */
export function glanceKind(summary: UiRuleActivitySummary | null): GlanceKind {
  if (summary === null) return 'unreadable';
  if (summary.entries.length === 0 && summary.unavailable.length === 0) return 'hidden';
  const totals = glanceTotals(summary);
  if (totals.runningRuleCount > 0) return totals.checked === 0 ? 'allZero' : 'normal';
  const maybeRunningEntries = summary.entries.filter((entry) => entry.runningState.state !== 'not_running').length;
  const otherUnavailableItems = summary.unavailable.filter((item) => item.notRunning !== true).length;
  return maybeRunningEntries > 0 || otherUnavailableItems > 0 ? 'unreadable' : 'hidden';
}

// ─── Badge and enforcement ──────────────────────────────────────────────────

export type BadgeKind = 'live_observe' | 'live_remind' | 'live_block' | 'shadow' | 'not_running' | 'unknown';

/** Running state decides first, so `unknown` can never read as a running badge. */
export function badgeKind(entry: UiRuleActivityEntry): BadgeKind {
  if (entry.runningState.state === 'not_running') return 'not_running';
  if (entry.runningState.state === 'unknown') return 'unknown';
  if (entry.mode === 'shadow') return 'shadow';
  switch (entry.enforcement.start) {
    case 'observe':
      return 'live_observe';
    case 'remind':
      return 'live_remind';
    case 'block':
      return 'live_block';
  }
}

const OVERVIEW = 'pages.rulePolicy.overview';
const SENTENCE = 'pages.rulePolicy.enforcementSentence';

const BADGE_LABEL_KEYS: Readonly<Record<BadgeKind, string>> = {
  live_observe: `${OVERVIEW}.badge.liveObserve`,
  live_remind: `${OVERVIEW}.badge.liveRemind`,
  live_block: `${OVERVIEW}.badge.liveBlock`,
  shadow: `${OVERVIEW}.badge.shadow`,
  not_running: `${OVERVIEW}.badge.notRunning`,
  unknown: `${OVERVIEW}.badge.unknown`,
};

export function badgeLabelKey(kind: BadgeKind): string {
  return BADGE_LABEL_KEYS[kind];
}

export interface EnforcementSentence {
  /** `withEscalation` for a remind start, `withoutEscalation` otherwise. */
  readonly key: string;
  /** Translate each ref, then pass the results as `start`, `escalation` (when present) and `waiver`. */
  readonly parts: {
    readonly start: I18nRef;
    readonly escalation: I18nRef | null;
    readonly waiver: I18nRef;
  };
}

export function enforcementSentenceKey(enforcement: UiEnforcement): EnforcementSentence {
  const start: I18nRef = { key: `${SENTENCE}.start.${enforcement.start}`, params: {} };
  const waiver: I18nRef = enforcement.waiverQuota === 0
    ? { key: `${SENTENCE}.waiver.none`, params: {} }
    : { key: `${SENTENCE}.waiver.count`, params: { count: enforcement.waiverQuota } };
  if (enforcement.start !== 'remind') {
    return { key: `${SENTENCE}.withoutEscalation`, parts: { start, escalation: null, waiver } };
  }
  const escalation: I18nRef = enforcement.escalateAfterReminders === null
    ? { key: `${SENTENCE}.escalation.never`, params: {} }
    : { key: `${SENTENCE}.escalation.count`, params: { count: enforcement.escalateAfterReminders } };
  return { key: `${SENTENCE}.withEscalation`, parts: { start, escalation, waiver } };
}

/** Compose the plain-language enforcement sentence with the caller's translate function. */
export function renderEnforcementSentence(enforcement: UiEnforcement, translate: TranslateFn): string {
  const { key, parts } = enforcementSentenceKey(enforcement);
  const params: Record<string, string | number> = {
    start: translate(parts.start.key, { ...parts.start.params }),
    waiver: translate(parts.waiver.key, { ...parts.waiver.params }),
  };
  if (parts.escalation !== null) params.escalation = translate(parts.escalation.key, { ...parts.escalation.params });
  return translate(key, params);
}

// ─── Not-running reason ─────────────────────────────────────────────────────

const KNOWN_NOT_RUNNING_REASONS: readonly string[] = [
  'activation_artifact_missing',
  'activation_action_not_evaluable',
  'activation_artifact_invalid',
  'artifact_digest_mismatch',
  'policy_digest_unbound',
  'enforcement_missing',
  'enforcement_invalid',
  'policy_artifact_invalid',
  'activation_not_eligible',
  'catalog_version_unsupported',
];

/** The loader's digest faults are `policy_digest_<outcome>`; every outcome shares one sentence. */
const POLICY_DIGEST_FAMILY_PREFIX = 'policy_digest_';

/** A short machine identifier; anything else (prose, paths, huge strings) is never shown to the Owner. */
const REASON_CODE_PATTERN = /^[a-z][a-z0-9_]{0,60}$/;

/** The code a loader reason starts with: the text before the first ':' (or all of it), when it looks like a code. */
function leadingReasonCode(reason: string): string | null {
  const head = (reason.split(':', 1)[0] ?? '').trim();
  return REASON_CODE_PATTERN.test(head) ? head : null;
}

/**
 * Plain-language ref for a not-running reason. The loader reports free text that starts with a code
 * (e.g. `enforcement_missing: the activation has no ...`), so only the leading code is looked at. The
 * returned params never carry the raw reason: an unrecognised but code-shaped head is shown as the
 * code, anything else gets a sentence with no code at all.
 */
export function notRunningReasonRef(reason: string): I18nRef {
  const code = leadingReasonCode(reason);
  if (code === null) return { key: `${OVERVIEW}.notRunningReason.genericNoCode`, params: {} };
  if (KNOWN_NOT_RUNNING_REASONS.includes(code)) return { key: `${OVERVIEW}.notRunningReason.${code}`, params: {} };
  if (code.startsWith(POLICY_DIGEST_FAMILY_PREFIX)) return { key: `${OVERVIEW}.notRunningReason.policy_digest`, params: {} };
  return { key: `${OVERVIEW}.notRunningReason.generic`, params: { code } };
}

// ─── 7-day outcome line ─────────────────────────────────────────────────────

export interface OutcomeNumbers {
  readonly checked: number;
  readonly followed: number;
  /** Reminders that were delivered (live). */
  readonly reminded: number;
  readonly undeliveredReminders: number;
  readonly blocked: number;
  readonly recordedOnly: number;
  readonly waived: number;
  readonly undecidable: number;
  /** Shadow only: reminded + undelivered, because a shadow reminder is never sent. */
  readonly wouldRemind: number;
  /** Shadow only: blocked. */
  readonly wouldBlock: number;
}

export type OutcomeLineParts =
  | { readonly kind: 'unavailable'; readonly message: I18nRef }
  /** One finished sentence (translate `message` directly), optionally followed by `extras` as separate short phrases. */
  | { readonly kind: 'sentence'; readonly message: I18nRef; readonly extras: readonly I18nRef[]; readonly numbers: OutcomeNumbers }
  /** `t(line.key, { parts: translatedParts.join(t(separatorKey)) })`. */
  | {
      readonly kind: 'joined';
      readonly line: { readonly key: string };
      readonly separatorKey: string;
      readonly parts: readonly I18nRef[];
      readonly numbers: OutcomeNumbers;
    };

function pushCount(parts: I18nRef[], key: string, count: number): void {
  if (count > 0) parts.push({ key, params: { count } });
}

export function outcomeLineParts(entry: UiRuleActivityEntry): OutcomeLineParts {
  const outcome = `${OVERVIEW}.outcome`;
  if (entry.activity.status !== 'ok') {
    if (entry.activity.reason === 'policy_metrics_history_incomplete') {
      return { kind: 'unavailable', message: { key: `${outcome}.historyIncomplete`, params: {} } };
    }
    return { kind: 'unavailable', message: { key: `${outcome}.countsUnavailable`, params: { reason: entry.activity.reason } } };
  }
  const { counts, checkedCount } = entry.activity;
  const numbers: OutcomeNumbers = {
    checked: checkedCount,
    followed: counts.followed,
    reminded: counts.reminded,
    undeliveredReminders: counts.reminder_undelivered,
    blocked: counts.blocked,
    recordedOnly: counts.recorded_only,
    waived: counts.waived,
    undecidable: counts.undecidable,
    wouldRemind: counts.reminded + counts.reminder_undelivered,
    wouldBlock: counts.blocked,
  };
  const sumOfCounts = counts.followed + counts.reminded + counts.reminder_undelivered + counts.blocked
    + counts.recorded_only + counts.waived + counts.undecidable;
  if (checkedCount === 0 && sumOfCounts === 0) {
    return { kind: 'sentence', message: { key: `${outcome}.noChecks`, params: {} }, extras: [], numbers };
  }

  if (entry.mode === 'shadow') {
    const message: I18nRef = numbers.wouldRemind + numbers.wouldBlock > 0
      ? { key: `${outcome}.shadow.line`, params: { reminded: numbers.wouldRemind, blocked: numbers.wouldBlock } }
      : { key: `${outcome}.shadow.none`, params: {} };
    const extras: I18nRef[] = [];
    pushCount(extras, `${outcome}.shadow.followed`, counts.followed);
    pushCount(extras, `${outcome}.live.recordedOnly`, counts.recorded_only);
    pushCount(extras, `${outcome}.live.waived`, counts.waived);
    pushCount(extras, `${outcome}.live.undecidable`, counts.undecidable);
    return { kind: 'sentence', message, extras, numbers };
  }

  const parts: I18nRef[] = [];
  pushCount(parts, `${outcome}.checked`, checkedCount);
  pushCount(parts, `${outcome}.live.followed`, counts.followed);
  if (counts.reminder_undelivered > 0) {
    parts.push({
      key: `${outcome}.live.remindedWithUndelivered`,
      params: { count: counts.reminded + counts.reminder_undelivered, undelivered: counts.reminder_undelivered },
    });
  } else {
    pushCount(parts, `${outcome}.live.reminded`, counts.reminded);
  }
  pushCount(parts, `${outcome}.live.blocked`, counts.blocked);
  pushCount(parts, `${outcome}.live.recordedOnly`, counts.recorded_only);
  pushCount(parts, `${outcome}.live.waived`, counts.waived);
  pushCount(parts, `${outcome}.live.undecidable`, counts.undecidable);
  return { kind: 'joined', line: { key: `${outcome}.line` }, separatorKey: `${outcome}.separator`, parts, numbers };
}

// ─── Moments ────────────────────────────────────────────────────────────────

export interface MomentView {
  readonly timeIso: string;
  /** `pages.rulePolicy.overview.moments.outcome.{live|shadow}.<category>` */
  readonly outcomeKey: string;
  readonly actionLabel: string | null;
  /** Shortened for display by code points. */
  readonly targetName: string | null;
  /** What the action was: translate `what.key` with `what.params`. */
  readonly what: I18nRef;
  readonly steps: readonly { readonly name: string; readonly recognized: boolean }[];
}

export function momentView(moment: UiRuleActivityMoment, mode: 'live' | 'shadow'): MomentView {
  const moments = `${OVERVIEW}.moments`;
  const targetName = moment.targetName === null ? null : truncateByCodePoints(moment.targetName, TARGET_NAME_DISPLAY_MAX);
  const action = moment.actionLabel;
  let what: I18nRef;
  if (action !== null && targetName !== null) what = { key: `${moments}.what.withFile`, params: { action, file: targetName } };
  else if (action !== null) what = { key: `${moments}.what.actionOnly`, params: { action } };
  else if (targetName !== null) what = { key: `${moments}.what.fileOnly`, params: { file: targetName } };
  else what = { key: `${moments}.what.none`, params: {} };
  return {
    timeIso: moment.decidedAt,
    outcomeKey: `${moments}.outcome.${mode}.${moment.category}`,
    actionLabel: action,
    targetName,
    what,
    steps: moment.missingSteps.map((step) => ({ name: step.name, recognized: step.recognized })),
  };
}
