/**
 * Rule activity view model (pure, no React, no i18n runtime, no I/O).
 *
 * Parses the `GET /api/rule-policy/activity` payload from `unknown` into UI
 * types and derives everything the Rule_Glance and Rule_Overview components
 * need to render, so the components carry no counting or branching logic.
 *
 * The UI never imports server code: the types below mirror the response shape
 * and are the only thing the components trust. A moment that fails a guard is
 * dropped; an entry or unavailable item that fails one becomes an "unreadable"
 * item instead of vanishing; unreadable counts make the activity unavailable.
 * A missing count is never defaulted to zero.
 *
 * What a verdict proves is the server's judgement (`impact`): this module picks
 * the sentence and fills in numbers, and never calls a verdict "intercepted".
 */
import { truncateByCodePoints } from '../../utils/reading-layout.js';

// ─── UI types ───────────────────────────────────────────────────────────────

export type UiOutcomeCategory =
  | 'followed'
  | 'not_triggered'
  | 'recorded_only'
  | 'reminded'
  | 'reminder_undelivered'
  | 'blocked'
  | 'unexecutable'
  | 'pushback_requested'
  | 'pushback_undelivered'
  | 'pushback_would_send'
  | 'waived'
  | 'undecidable';

export interface UiOutcomeCounts {
  readonly followed: number;
  readonly not_triggered: number;
  readonly recorded_only: number;
  readonly reminded: number;
  readonly reminder_undelivered: number;
  /** Verdicts of `block`. A verdict reached before a tool call; whether the host then stopped it is not recorded. */
  readonly blocked: number;
  /** Verdicts whose level could not act: reached after the turn had ended, or with no branch there. Never "blocked". */
  readonly unexecutable: number;
  readonly pushback_requested: number;
  readonly pushback_undelivered: number;
  readonly pushback_would_send: number;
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

export type UiEnforcementStart = 'observe' | 'remind' | 'block' | 'pushback';

export interface UiEnforcement {
  readonly start: UiEnforcementStart;
  readonly escalateAfterReminders: number | null;
  readonly waiverQuota: number;
}

export type UiEvaluationPoint = 'tool_call' | 'turn_end' | 'mixed' | 'unknown';

/** Why the configured level does not act as configured. The server's judgement; the UI only picks the sentence. */
export interface UiRestriction {
  /** A short machine code, e.g. `incompatible_enforcement` or `host_capability_unavailable`. */
  readonly reason: string;
  /** The levels the server accepts for this rule instead. */
  readonly allowedStarts: readonly UiEnforcementStart[];
}

/**
 * What the rule's verdicts prove about its effect (SPEC-PD-RULE-POLICY-IMPACT-001 R2).
 * Every number counts verdicts or recorded sends. None counts what the agent did
 * afterwards: `behaviorChange` says so instead of a number.
 */
export interface UiRuleActivityImpact {
  readonly hosts: readonly string[];
  readonly evaluationPoint: UiEvaluationPoint;
  readonly configuredStart: UiEnforcementStart;
  /** What the configured level does to the agent; null when it cannot act where this rule is judged. */
  readonly effectiveAction: UiEnforcementStart | null;
  readonly restriction: UiRestriction | null;
  /** What one verdict is about. */
  readonly unit: 'call' | 'turn' | 'unknown';
  readonly evaluated: number;
  readonly notTriggered: number;
  readonly undecidable: number;
  /** Verdicts that concluded the call or turn should be blocked. Not proof that anything was stopped. */
  readonly blockDecisions: number;
  /** 0 for a rule judged after the turn (a sent reply cannot be intercepted); null when that is not what the rule is. */
  readonly confirmedBlocks: 0 | null;
  /** `unavailable` for a rule judged before a tool call: nothing records whether the host stopped it; null otherwise. */
  readonly hostBlockConfirmation: 'unavailable' | null;
  /** Live requests for a follow-up turn that PD tried to send. */
  readonly pushbackAttempts: number;
  readonly behaviorChange: 'unknown';
  readonly nextAction: 'review_enforcement' | null;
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
      readonly impact: UiRuleActivityImpact;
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
  /** Set by the parser: an entry the response carried but could not be read. */
  readonly malformed?: true;
}

export interface UiHostSummary {
  readonly hostKind: string;
  readonly ruleCount: number;
  readonly restrictedCount: number;
}

export interface UiRuleActivitySummary {
  readonly operationCount?: number;
  readonly generatedAt: string;
  readonly windowDays: number;
  /** Start of the window; null when the server did not send it. */
  readonly windowSince: string | null;
  readonly entries: readonly UiRuleActivityEntry[];
  readonly hosts: readonly UiHostSummary[];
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
  'not_triggered',
  'recorded_only',
  'reminded',
  'reminder_undelivered',
  'blocked',
  'unexecutable',
  'pushback_requested',
  'pushback_undelivered',
  'pushback_would_send',
  'waived',
  'undecidable',
];

const ENFORCEMENT_STARTS: readonly UiEnforcementStart[] = ['observe', 'remind', 'block', 'pushback'];
const EVALUATION_POINTS: readonly UiEvaluationPoint[] = ['tool_call', 'turn_end', 'mixed', 'unknown'];
/** Host kinds are short machine names; anything else is not shown as a host. */
const HOST_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

const MAX_MOMENTS = 3;
/** The server caps target names at 60 code points; the card shows fewer. */
const TARGET_NAME_DISPLAY_MAX = 40;
const MALFORMED_ACTIVITY_REASON = 'malformed_activity';
const MALFORMED_ITEM: UiUnavailableItem = { area: 'rule activity', reason: 'malformed_rule_activity_entry', nextAction: '', malformed: true };
/** A short machine code; anything else (prose, paths, huge strings) is never shown to the Owner as a code. */
const REASON_CODE_PATTERN = /^[a-z][a-z0-9_]{0,60}$/;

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

export function isOutcomeCategory(value: unknown): value is UiOutcomeCategory {
  return OUTCOME_CATEGORIES.some((category) => category === value);
}

// ─── Parsing ────────────────────────────────────────────────────────────────

function isEnforcementStart(value: unknown): value is UiEnforcementStart {
  return ENFORCEMENT_STARTS.some((start) => start === value);
}

function isEvaluationPoint(value: unknown): value is UiEvaluationPoint {
  return EVALUATION_POINTS.some((point) => point === value);
}

function parseEnforcement(raw: unknown): UiEnforcement | null {
  if (!isRecord(raw)) return null;
  const start = readOwn(raw, 'start');
  const escalate = readOwn(raw, 'escalateAfterReminders');
  const quota = readOwn(raw, 'waiverQuota');
  if (!isEnforcementStart(start)) return null;
  if (typeof quota !== 'number' || !Number.isInteger(quota) || quota < 0 || quota > 3) return null;
  if (escalate === null) return { start, escalateAfterReminders: null, waiverQuota: quota };
  if (typeof escalate !== 'number' || !Number.isInteger(escalate) || escalate < 1 || escalate > 5) return null;
  // A count only makes sense for a reminder start; anything else is an inconsistent payload.
  if (start !== 'remind') return null;
  return { start, escalateAfterReminders: escalate, waiverQuota: quota };
}

function parseStartList(raw: unknown): UiEnforcementStart[] | null {
  if (!Array.isArray(raw)) return null;
  const starts: UiEnforcementStart[] = [];
  for (const item of raw) {
    if (!isEnforcementStart(item) || starts.includes(item)) return null;
    starts.push(item);
  }
  return starts;
}

function parseHosts(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const hosts: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !HOST_KIND_PATTERN.test(item) || hosts.includes(item)) return null;
    hosts.push(item);
  }
  return hosts.sort();
}

/** null = the level acts as configured; undefined = the restriction could not be read. */
function parseRestriction(raw: unknown): UiRestriction | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const reason = ownString(raw, 'reason');
  const allowedStarts = parseStartList(readOwn(raw, 'allowedStarts'));
  if (reason === null || !REASON_CODE_PATTERN.test(reason) || allowedStarts === null) return undefined;
  return { reason, allowedStarts };
}

function parseImpact(raw: unknown): UiRuleActivityImpact | null {
  if (!isRecord(raw)) return null;
  const hosts = parseHosts(readOwn(raw, 'hosts'));
  const evaluationPoint = readOwn(raw, 'evaluationPoint');
  const configuredStart = readOwn(raw, 'configuredStart');
  const effectiveAction = readOwn(raw, 'effectiveAction');
  const restriction = parseRestriction(readOwn(raw, 'restriction'));
  const unit = readOwn(raw, 'unit');
  const evaluated = ownCount(raw, 'evaluated');
  const notTriggered = ownCount(raw, 'notTriggered');
  const undecidable = ownCount(raw, 'undecidable');
  const blockDecisions = ownCount(raw, 'blockDecisions');
  const pushbackAttempts = ownCount(raw, 'pushbackAttempts');
  const behaviorChange = readOwn(raw, 'behaviorChange');
  const nextAction = readOwn(raw, 'nextAction');
  if (hosts === null || restriction === undefined || evaluated === null || notTriggered === null || undecidable === null || blockDecisions === null || pushbackAttempts === null) return null;
  if (!isEvaluationPoint(evaluationPoint) || !isEnforcementStart(configuredStart)) return null;
  if (effectiveAction !== null && !isEnforcementStart(effectiveAction)) return null;
  // A restricted level has no effect; an unrestricted one is the configured level. Anything else contradicts itself.
  if (restriction === null ? effectiveAction !== configuredStart : effectiveAction !== null) return null;
  if (unit !== 'call' && unit !== 'turn' && unit !== 'unknown') return null;
  if (behaviorChange !== 'unknown') return null;
  if (nextAction !== null && nextAction !== 'review_enforcement') return null;
  if ((restriction === null) !== (nextAction === null)) return null;
  // The server omits each field where it does not apply; null is accepted as the same thing, any other value is not.
  const confirmed = readOwn(raw, 'confirmedBlocks');
  const hostConfirmation = readOwn(raw, 'hostBlockConfirmation');
  if (confirmed !== undefined && confirmed !== null && confirmed !== 0) return null;
  if (hostConfirmation !== undefined && hostConfirmation !== null && hostConfirmation !== 'unavailable') return null;
  return {
    hosts,
    evaluationPoint,
    configuredStart,
    effectiveAction,
    restriction,
    unit,
    evaluated,
    notTriggered,
    undecidable,
    blockDecisions,
    confirmedBlocks: confirmed === 0 ? 0 : null,
    hostBlockConfirmation: hostConfirmation === 'unavailable' ? 'unavailable' : null,
    pushbackAttempts,
    behaviorChange: 'unknown',
    nextAction,
  };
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
  const counts = {
    followed: ownCount(raw, 'followed'),
    not_triggered: ownCount(raw, 'not_triggered'),
    recorded_only: ownCount(raw, 'recorded_only'),
    reminded: ownCount(raw, 'reminded'),
    reminder_undelivered: ownCount(raw, 'reminder_undelivered'),
    blocked: ownCount(raw, 'blocked'),
    unexecutable: ownCount(raw, 'unexecutable'),
    pushback_requested: ownCount(raw, 'pushback_requested'),
    pushback_undelivered: ownCount(raw, 'pushback_undelivered'),
    pushback_would_send: ownCount(raw, 'pushback_would_send'),
    waived: ownCount(raw, 'waived'),
    undecidable: ownCount(raw, 'undecidable'),
  };
  return OUTCOME_CATEGORIES.every((category) => counts[category] !== null)
    ? counts as UiOutcomeCounts
    : null;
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
  const impact = parseImpact(readOwn(raw, 'impact'));
  if (checkedCount === null || !isRecord(digest) || impact === null) return malformedActivity();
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
  // The verdict counts and what they prove come from the same rows; a digest that disagrees with its impact is not a reading.
  const verdicts = OUTCOME_CATEGORIES.reduce((sum, category) => sum + counts[category], 0);
  if (verdicts !== impact.evaluated) return malformedActivity();
  return { status: 'ok', checkedCount, counts, latestAt, moments: moments.slice(0, MAX_MOMENTS), impact };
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
  const activity = parseActivity(readOwn(raw, 'activity'));
  // The entry and its impact each state the configured level; when they disagree it is not a reading.
  const inconsistent = activity.status === 'ok' && activity.impact.configuredStart !== enforcement.start;
  return {
    activationId,
    ruleId,
    ruleLineageId,
    mode,
    title,
    summary,
    enforcement,
    runningState,
    activity: inconsistent ? malformedActivity() : activity,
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

function parseHostSummary(raw: unknown): UiHostSummary | null {
  if (!isRecord(raw)) return null;
  const hostKind = ownString(raw, 'hostKind');
  const ruleCount = ownCount(raw, 'ruleCount');
  const restrictedCount = ownCount(raw, 'restrictedCount');
  if (hostKind === null || !HOST_KIND_PATTERN.test(hostKind) || ruleCount === null || restrictedCount === null) return null;
  if (restrictedCount > ruleCount) return null;
  return { hostKind, ruleCount, restrictedCount };
}

/**
 * Parse an activity-summary response. Returns null when the overall shape is
 * wrong (the caller treats that as a failed request). An entry or unavailable
 * item that cannot be read is not dropped: the entry becomes an unavailable
 * item carrying its reason, so the Owner sees that something is missing.
 * Malformed counts downgrade an entry's activity to unavailable, never to zero.
 */
export function parseRuleActivitySummary(raw: unknown): UiRuleActivitySummary | null {
  if (!isRecord(raw)) return null;
  const generatedAt = ownNonEmptyString(raw, 'generatedAt');
  const windowDays = readOwn(raw, 'windowDays');
  const windowSince = readOwn(raw, 'windowSince');
  const rawEntries = readOwn(raw, 'entries');
  const rawUnavailable = readOwn(raw, 'unavailable');
  if (generatedAt === null || typeof windowDays !== 'number' || !Number.isInteger(windowDays) || windowDays < 1) return null;
  // The server always states the window; an absent or null value only means the date is not shown.
  if (windowSince !== undefined && windowSince !== null && (typeof windowSince !== 'string' || windowSince === '')) return null;
  if (!Array.isArray(rawEntries) || !Array.isArray(rawUnavailable)) return null;
  const entries: UiRuleActivityEntry[] = [];
  let unreadable = false;
  for (const rawEntry of rawEntries) {
    const entry = parseEntry(rawEntry);
    if (entry !== null) entries.push(entry);
    else unreadable = true;
  }
  const unavailable: UiUnavailableItem[] = [];
  for (const rawItem of rawUnavailable) {
    const item = parseUnavailableItem(rawItem);
    if (item !== null) unavailable.push(item);
    else unreadable = true;
  }
  // One line for everything that could not be read; it must not read as "no such rule".
  if (unreadable) unavailable.push(MALFORMED_ITEM);
  const hosts: UiHostSummary[] = [];
  const rawHosts = readOwn(raw, 'hosts');
  if (rawHosts !== undefined) {
    if (!Array.isArray(rawHosts)) return null;
    for (const rawHost of rawHosts) {
      const host = parseHostSummary(rawHost);
      if (host === null) return null;
      hosts.push(host);
    }
  }
  const operationCount = ownCount(raw, 'operationCount');
  const checked = entries.reduce((n, entry) => n + (entry.runningState.state === 'running' && entry.activity.status === 'ok'
    ? entry.activity.checkedCount : 0), 0);
  const usable = !unreadable && operationCount !== null && operationCount <= checked && (checked === 0 || operationCount > 0);
  return { ...(usable ? { operationCount } : {}), generatedAt, windowDays, windowSince: typeof windowSince === 'string' ? windowSince : null, entries, hosts, unavailable };
}

/** True when the response carried something that could not be read; the Owner is told so. */
export function hasUnreadableItems(summary: UiRuleActivitySummary): boolean {
  return summary.unavailable.some((item) => item.malformed === true);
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
  /** Blocks from live entries only: verdicts of `block`. Whether the host stopped the call is not recorded. */
  readonly blocked: number;
  /** Live verdicts whose level could not act (reached after the turn ended, or with no branch there). */
  readonly unexecutable: number;
  /** Live: requests for a follow-up turn that PD sent. */
  readonly pushbackRequested: number;
  /** Live: follow-up turns the rule asked for with no send recorded. */
  readonly pushbackUndelivered: number;
  /** Shadow entries: reminders that would have been sent (reminded + undelivered). */
  readonly wouldRemind: number;
  /** Shadow entries: blocks that would have happened. */
  readonly wouldBlock: number;
  /**
   * Running rules whose configured level cannot act as configured, with readable
   * verdicts. They come first on Today: a protection that does not run matters
   * more than any count.
   */
  readonly restrictedRuleCount: number;
  /** `not_running` entries plus unavailable items marked `notRunning`. */
  readonly notRunning: number;
  readonly unknownCount: number;
  /** There is something to count but no entry has readable counts. */
  readonly allUnreadable: boolean;
}

/**
 * Totals for the Rule_Glance sentence.
 *
 * `checked`, `followed`, `reminded`, `blocked`, `unexecutable`, `pushbackRequested`,
 * `pushbackUndelivered`, `wouldRemind` and `wouldBlock` sum only entries that are
 * running AND whose counts could be read: the same set as `runningRuleCount`. A
 * `not_running` or `unknown` entry contributes nothing to them, even when it has
 * readable earlier counts.
 *
 * `reminded`, `blocked`, `unexecutable`, `pushbackRequested` and `pushbackUndelivered`
 * count live entries only. A shadow rule never interrupts the agent, so its
 * reminders and blocks are reported separately as `wouldRemind` and `wouldBlock`;
 * adding them to the live totals would tell the Owner something was delivered or
 * stopped when it was not. `followed` and `checked` count every such entry, live
 * or shadow.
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
  let unexecutable = 0;
  let pushbackRequested = 0;
  let pushbackUndelivered = 0;
  let wouldRemind = 0;
  let wouldBlock = 0;
  let restrictedRuleCount = 0;
  let notRunningEntries = 0;
  let unknownCount = 0;
  for (const entry of summary.entries) {
    if (entry.runningState.state === 'not_running') notRunningEntries += 1;
    if (entry.runningState.state === 'unknown') unknownCount += 1;
    if (entry.activity.status !== 'ok') continue;
    const { counts, impact } = entry.activity;
    availableRuleCount += 1;
    // Earlier counts of a rule that is not running (or whose state is unknown) stay
    // readable on its card but must not join the sums, so "N rules checked X times"
    // has N and X over the same rules.
    if (entry.runningState.state !== 'running') continue;
    runningRuleCount += 1;
    // A shadow rule does not act by design, so only a live rule whose level cannot act is a protection gap.
    if (entry.mode === 'live' && impact.restriction !== null) restrictedRuleCount += 1;
    checked += entry.activity.checkedCount;
    followed += counts.followed;
    if (entry.mode === 'shadow') {
      wouldRemind += counts.reminded + counts.reminder_undelivered;
      wouldBlock += counts.blocked;
    } else {
      reminded += counts.reminded;
      blocked += counts.blocked;
      unexecutable += counts.unexecutable;
      pushbackRequested += counts.pushback_requested;
      pushbackUndelivered += counts.pushback_undelivered;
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
    unexecutable,
    pushbackRequested,
    pushbackUndelivered,
    wouldRemind,
    wouldBlock,
    restrictedRuleCount,
    notRunning: notRunningEntries + notRunningItems,
    unknownCount,
    allUnreadable: (summary.entries.length > 0 || notRunningItems > 0) && availableRuleCount === 0,
  };
}

/** The time of the newest verdict of a readable entry; the empty string for any other entry, so it sorts last. */
function latestVerdictAt(entry: UiRuleActivityEntry): string {
  return entry.activity.status === 'ok' ? entry.activity.latestAt ?? '' : '';
}

/**
 * The running live rules whose configured level cannot act as configured, verdicts
 * readable, newest activity first. Today shows these before any count.
 */
export function restrictedEntries(summary: UiRuleActivitySummary): readonly UiRuleActivityEntry[] {
  return summary.entries
    .filter((entry) => entry.mode === 'live' && entry.runningState.state === 'running' && entry.activity.status === 'ok' && entry.activity.impact.restriction !== null)
    .sort((left, right) => latestVerdictAt(right).localeCompare(latestVerdictAt(left)));
}

export type GlanceKind = 'hidden' | 'unreadable' | 'allZero' | 'attention' | 'normal';

/**
 * Which Rule_Glance block applies (Req 3.1-3.5, SPEC-PD-RULE-POLICY-IMPACT-001 §6.1).
 * The not-running count is shown by the component in addition to `normal`,
 * `allZero` and `attention`, and on its own when the kind is `hidden` for a
 * non-empty summary.
 *
 * - `attention`: at least one running rule cannot act as configured. First,
 *   whatever else the numbers say.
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
  if (totals.restrictedRuleCount > 0) return 'attention';
  if (totals.runningRuleCount > 0) return totals.checked === 0 ? 'allZero' : 'normal';
  const maybeRunningEntries = summary.entries.filter((entry) => entry.runningState.state !== 'not_running').length;
  const otherUnavailableItems = summary.unavailable.filter((item) => item.notRunning !== true).length;
  return maybeRunningEntries > 0 || otherUnavailableItems > 0 ? 'unreadable' : 'hidden';
}

// ─── What the verdicts prove ─────────────────────────────────────────────────

const IMPACT = 'pages.rulePolicy.impact';

export interface ImpactSentence {
  readonly key: string;
  readonly params: Readonly<Record<string, string | number>>;
}

/**
 * One sentence stating what this rule's verdicts prove, and no more. The
 * judgement is the server's (`impact`); this only picks the sentence and fills
 * its numbers. Verdicts are never called "intercepted" and a settled follow-up
 * turn is never called a correction.
 */
export function impactSentence(entry: UiRuleActivityEntry): ImpactSentence | null {
  if (entry.activity.status !== 'ok') return null;
  const { impact, counts } = entry.activity;
  // A shadow rule does not act by design; only a live rule's level "cannot act".
  if (entry.mode === 'live' && impact.restriction !== null) {
    if (impact.unit === 'turn' && impact.blockDecisions > 0) {
      return { key: `${IMPACT}.turnEndUnexecutable`, params: { count: impact.blockDecisions } };
    }
    const reason = impact.restriction.reason === 'incompatible_enforcement'
      || impact.restriction.reason === 'host_capability_unavailable'
      || impact.restriction.reason === 'policy_kind_not_evaluable'
      ? impact.restriction.reason
      : 'unknown';
    return { key: `${IMPACT}.restricted.${reason}`, params: {} };
  }
  if (impact.unit === 'turn') {
    if (entry.mode === 'shadow') return { key: `${IMPACT}.turnEndShadow`, params: { count: counts.pushback_would_send } };
    // Only a rule with a request that has no recorded send says so; the others do not add "and 0 more".
    return counts.pushback_undelivered > 0
      ? { key: `${IMPACT}.turnEndUndelivered`, params: { requested: counts.pushback_requested, undelivered: counts.pushback_undelivered } }
      : { key: `${IMPACT}.turnEnd`, params: { requested: counts.pushback_requested } };
  }
  return entry.mode === 'shadow'
    ? { key: `${IMPACT}.toolCallShadow`, params: { count: counts.blocked } }
    : { key: `${IMPACT}.toolCall`, params: { count: counts.blocked } };
}

/**
 * How the verdicts split, when these three numbers are the whole split: a rule whose verdicts are
 * block verdicts, non-triggers and undecidable ones. A rule that also reminded, asked for a
 * follow-up or was already satisfied has more kinds of verdict than this sentence names, and the
 * outcome line lists every one of them; there the sentence would not add up, so it is withheld.
 */
export function distributionRef(impact: UiRuleActivityImpact): I18nRef | null {
  if (impact.blockDecisions + impact.notTriggered + impact.undecidable !== impact.evaluated) return null;
  return {
    key: `${IMPACT}.distribution.${impact.unit}`,
    params: {
      evaluated: impact.evaluated,
      decisions: impact.blockDecisions,
      notTriggered: impact.notTriggered,
      undecidable: impact.undecidable,
    },
  };
}

// ─── Badge and enforcement ──────────────────────────────────────────────────

/**
 * `live_restricted`: running, but the configured level cannot act as configured.
 * It wins over the per-level badges so "will block" is never shown for a level that does nothing.
 */
export type BadgeKind = 'live_observe' | 'live_remind' | 'live_block' | 'live_pushback' | 'live_restricted' | 'shadow' | 'not_running' | 'unknown';

/** Running state decides first, so `unknown` can never read as a running badge. */
export function badgeKind(entry: UiRuleActivityEntry): BadgeKind {
  if (entry.runningState.state === 'not_running') return 'not_running';
  if (entry.runningState.state === 'unknown') return 'unknown';
  if (entry.mode === 'shadow') return 'shadow';
  if (entry.activity.status === 'ok' && entry.activity.impact.restriction !== null) return 'live_restricted';
  switch (entry.enforcement.start) {
    case 'observe':
      return 'live_observe';
    case 'remind':
      return 'live_remind';
    case 'block':
      return 'live_block';
    case 'pushback':
      return 'live_pushback';
  }
}

const OVERVIEW = 'pages.rulePolicy.overview';
const SENTENCE = 'pages.rulePolicy.enforcementSentence';

const BADGE_LABEL_KEYS: Readonly<Record<BadgeKind, string>> = {
  live_observe: `${OVERVIEW}.badge.liveObserve`,
  live_remind: `${OVERVIEW}.badge.liveRemind`,
  live_block: `${OVERVIEW}.badge.liveBlock`,
  live_pushback: `${OVERVIEW}.badge.livePushback`,
  live_restricted: `${OVERVIEW}.badge.liveRestricted`,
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
  /** Verdicts of `block`; not proof of a stopped call. */
  readonly blocked: number;
  /** Verdicts whose level could not act. */
  readonly unexecutable: number;
  readonly notTriggered: number;
  readonly pushbackRequested: number;
  readonly pushbackUndelivered: number;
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
    unexecutable: counts.unexecutable,
    notTriggered: counts.not_triggered,
    pushbackRequested: counts.pushback_requested,
    pushbackUndelivered: counts.pushback_undelivered,
    recordedOnly: counts.recorded_only,
    waived: counts.waived,
    undecidable: counts.undecidable,
    wouldRemind: counts.reminded + counts.reminder_undelivered,
    wouldBlock: counts.blocked,
  };
  const sumOfCounts = OUTCOME_CATEGORIES.reduce((sum, category) => sum + counts[category], 0);
  if (checkedCount === 0 && sumOfCounts === 0) {
    return { kind: 'sentence', message: { key: `${outcome}.noChecks`, params: {} }, extras: [], numbers };
  }

  if (entry.mode === 'shadow') {
    const message: I18nRef = numbers.wouldRemind + numbers.wouldBlock > 0
      ? { key: `${outcome}.shadow.line`, params: { reminded: numbers.wouldRemind, blocked: numbers.wouldBlock } }
      : { key: `${outcome}.shadow.none`, params: {} };
    const extras: I18nRef[] = [];
    pushCount(extras, `${outcome}.shadow.followed`, counts.followed);
    pushCount(extras, `${outcome}.live.notTriggered`, counts.not_triggered);
    pushCount(extras, `${outcome}.live.unexecutable`, counts.unexecutable);
    pushCount(extras, `${outcome}.live.pushbackWouldSend`, counts.pushback_would_send);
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
  // Order matters to the Owner: what could not act, then what was only a verdict, then what was asked for.
  pushCount(parts, `${outcome}.live.unexecutable`, counts.unexecutable);
  pushCount(parts, `${outcome}.live.blocked`, counts.blocked);
  pushCount(parts, `${outcome}.live.pushbackRequested`, counts.pushback_requested);
  pushCount(parts, `${outcome}.live.pushbackUndelivered`, counts.pushback_undelivered);
  pushCount(parts, `${outcome}.live.notTriggered`, counts.not_triggered);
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
