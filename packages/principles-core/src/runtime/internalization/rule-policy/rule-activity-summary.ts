/**
 * Rule activity summary: turns one rule's recent decision-ledger rows into the
 * Owner-facing digest (outcome counts + the newest few plain-language moments).
 *
 * Pure module, no I/O. Ledger conclusions and fact values are treated as
 * `unknown` and read through guards; anything not recognised degrades to the
 * `undecidable` category or to a null label instead of throwing. A Moment is a
 * closed projection: it structurally cannot carry session ids, tool-call ids,
 * full paths or message bodies.
 *
 * A category says what a row can prove, never more (SPEC-PD-RULE-POLICY-IMPACT-001 R2).
 * `blocked` is a verdict reached before a tool call; whether the host then stopped
 * the call is not recorded anywhere, so the Console must not call it "intercepted".
 * A `block` or `remind` verdict reached after the turn had already ended is
 * `unexecutable`: nothing could be intercepted, so it is never counted as blocked.
 */
import { COGNITIVE_ACTS, type CognitiveActDefinition, type PdLocale } from './cognitive-acts.js';
import { FACT_CATALOG } from './fact-catalog.js';

export type RuleOutcomeCategory =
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

export interface RuleActivityDecisionInput {
  /** ISO time of the decision. An unparsable value counts as outside the window. */
  readonly decidedAt: string;
  /** Ledger conclusion, untrusted: any unrecognised string is `undecidable`. */
  readonly conclusion: string;
  readonly advisoryDelivered: boolean;
  readonly missingActs: readonly string[];
  readonly facts: Readonly<Record<string, unknown>>;
  /**
   * Ledger `expr_result` (`'true' | 'false' | 'unknown'`), when the caller has it.
   * `'false'` under an observe conclusion is a rule that did not trigger.
   */
  readonly exprResult?: string;
  /**
   * Ledger trace notes, when the caller has them. Read to classify a row only:
   * they carry session keys, so they are never copied into a digest or a Moment.
   */
  readonly notes?: readonly string[];
}

export interface RuleActivityMoment {
  readonly decidedAt: string;
  readonly category: RuleOutcomeCategory;
  /** `action.kind` catalog label in the requested locale; null when the fact is absent or not a catalog value. */
  readonly actionLabel: string | null;
  /** File name (last path segment) of the first `action.targets` entry, at most 60 code points; else null. */
  readonly targetName: string | null;
  readonly missingSteps: readonly { readonly name: string; readonly recognized: boolean }[];
}

export interface RuleActivityDigest {
  readonly counts: Readonly<Record<RuleOutcomeCategory, number>>;
  readonly latestAt: string | null;
  /** At most 3 moments, newest first. */
  readonly moments: readonly RuleActivityMoment[];
}

const MAX_MOMENTS = 3;
const TARGET_NAME_MAX_CODE_POINTS = 60;
const REPLACEMENT_CHARACTER = '\uFFFD';

/** Trace notes written by the turn-end hook (packages/host-runtime/src/turn-end-policy.ts). */
const TURN_END_NOTE = 'evaluation_point:turn_end';
const PUSHBACK_WOULD_SEND_NOTE = 'pushback_shadow_would_send';
const PUSHBACK_SENT_NOTE = 'pushback_sent';
const PUSHBACK_DECIDED_NOTE = 'policy_conclusion:pushback';
/** `enforcement_incompatible:<start>`: the configured level could not act; the row kept observing instead. */
const ENFORCEMENT_INCOMPATIBLE_NOTE_PREFIX = 'enforcement_incompatible:';

function notesOf(decision: RuleActivityDecisionInput): readonly string[] {
  const { notes } = decision;
  return Array.isArray(notes) ? notes.filter((note): note is string => typeof note === 'string') : [];
}

function categoryOf(decision: RuleActivityDecisionInput): RuleOutcomeCategory {
  const { conclusion } = decision;
  const notes = notesOf(decision);
  // Written before the runtime refused to act on these levels: the verdict says block or remind,
  // but the hook ran after the reply was out.
  if (notes.includes(TURN_END_NOTE) && (conclusion === 'block' || conclusion === 'remind')) return 'unexecutable';
  if (conclusion === 'observe') {
    if (notes.some((note) => note.startsWith(ENFORCEMENT_INCOMPATIBLE_NOTE_PREFIX))) {
      if (decision.exprResult === 'true') return 'unexecutable';
    }
    if (notes.includes(PUSHBACK_WOULD_SEND_NOTE)) return 'pushback_would_send';
    if (notes.includes(PUSHBACK_SENT_NOTE)) return 'pushback_requested';
    // The rule asked for a follow-up turn and no send is recorded: not sent, or the send is unknown.
    if (notes.includes(PUSHBACK_DECIDED_NOTE)) return 'pushback_undelivered';
    if (notes.includes('policy_reason:scope_drift')) return 'recorded_only';
    return decision.exprResult === 'false' ? 'not_triggered' : 'recorded_only';
  }
  switch (conclusion) {
    case 'satisfied':
      return 'followed';
    case 'remind':
      return decision.advisoryDelivered ? 'reminded' : 'reminder_undelivered';
    case 'block':
      return 'blocked';
    case 'waived':
      return 'waived';
    default:
      return 'undecidable';
  }
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string');
}

function isCognitiveActId(id: string): id is keyof typeof COGNITIVE_ACTS {
  return Object.hasOwn(COGNITIVE_ACTS, id);
}

function actionLabelOf(facts: Readonly<Record<string, unknown>>, locale: PdLocale): string | null {
  if (!Object.hasOwn(facts, 'action.kind')) return null;
  const kind = facts['action.kind'];
  if (typeof kind !== 'string') return null;
  const labels = FACT_CATALOG['action.kind'].enumLabels;
  if (labels === undefined || !Object.hasOwn(labels, kind)) return null;
  return labels[kind]?.[locale] ?? null;
}

function isLoneSurrogate(codePoint: string): boolean {
  const code = codePoint.codePointAt(0) ?? 0;
  return codePoint.length === 1 && code >= 0xd800 && code <= 0xdfff;
}

function targetNameOf(facts: Readonly<Record<string, unknown>>): string | null {
  if (!Object.hasOwn(facts, 'action.targets')) return null;
  const targets = facts['action.targets'];
  if (!isStringList(targets) || targets.length === 0) return null;
  const segments = (targets[0] ?? '').split(/[\\/]/);
  const lastSegment = segments[segments.length - 1] ?? '';
  // Code points, never UTF-16 units: a slice could split a surrogate pair.
  const codePoints = Array.from(lastSegment).slice(0, TARGET_NAME_MAX_CODE_POINTS);
  const name = codePoints.map((cp) => (isLoneSurrogate(cp) ? REPLACEMENT_CHARACTER : cp)).join('');
  return name.length > 0 ? name : null;
}

function missingStepsOf(ids: readonly string[], locale: PdLocale): RuleActivityMoment['missingSteps'] {
  return ids.map((id) => {
    if (!isCognitiveActId(id)) return { name: id, recognized: false };
    const definition: CognitiveActDefinition = COGNITIVE_ACTS[id];
    return { name: definition.text[locale].name, recognized: true };
  });
}

interface InWindowRow {
  readonly time: number;
  readonly input: RuleActivityDecisionInput;
  readonly category: RuleOutcomeCategory;
}

export function summarizeRuleActivity(input: {
  readonly decisions: readonly RuleActivityDecisionInput[];
  readonly since: Date;
  readonly now: Date;
  readonly locale: PdLocale;
}): RuleActivityDigest {
  const sinceMs = input.since.getTime();
  const nowMs = input.now.getTime();
  const counts: Record<RuleOutcomeCategory, number> = {
    followed: 0,
    not_triggered: 0,
    recorded_only: 0,
    reminded: 0,
    reminder_undelivered: 0,
    blocked: 0,
    unexecutable: 0,
    pushback_requested: 0,
    pushback_undelivered: 0,
    pushback_would_send: 0,
    waived: 0,
    undecidable: 0,
  };

  const inWindow: InWindowRow[] = [];
  for (const decision of input.decisions) {
    const time = Date.parse(decision.decidedAt);
    if (Number.isNaN(time) || time < sinceMs || time > nowMs) continue;
    const category = categoryOf(decision);
    counts[category] += 1;
    inWindow.push({ time, input: decision, category });
  }

  // Array.prototype.sort is stable: rows with equal times keep their input order.
  const newestFirst = [...inWindow].sort((a, b) => b.time - a.time);
  const moments = newestFirst.slice(0, MAX_MOMENTS).map((row): RuleActivityMoment => ({
    decidedAt: row.input.decidedAt,
    category: row.category,
    actionLabel: actionLabelOf(row.input.facts, input.locale),
    targetName: targetNameOf(row.input.facts),
    missingSteps: missingStepsOf(row.input.missingActs, input.locale),
  }));

  return {
    counts,
    latestAt: newestFirst[0]?.input.decidedAt ?? null,
    moments,
  };
}
