/**
 * Rule activity summary: turns one rule's recent decision-ledger rows into the
 * Owner-facing digest (outcome counts + the newest few plain-language moments).
 *
 * Pure module, no I/O. Ledger conclusions and fact values are treated as
 * `unknown` and read through guards; anything not recognised degrades to the
 * `undecidable` category or to a null label instead of throwing. A Moment is a
 * closed projection: it structurally cannot carry session ids, tool-call ids,
 * full paths or message bodies.
 */
import { COGNITIVE_ACTS, type CognitiveActDefinition, type PdLocale } from './cognitive-acts.js';
import { FACT_CATALOG } from './fact-catalog.js';

export type RuleOutcomeCategory =
  | 'followed'
  | 'reminded'
  | 'reminder_undelivered'
  | 'blocked'
  | 'recorded_only'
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

function categoryOf(conclusion: string, advisoryDelivered: boolean): RuleOutcomeCategory {
  switch (conclusion) {
    case 'satisfied':
      return 'followed';
    case 'remind':
      return advisoryDelivered ? 'reminded' : 'reminder_undelivered';
    case 'block':
      return 'blocked';
    case 'observe':
      return 'recorded_only';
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
    reminded: 0,
    reminder_undelivered: 0,
    blocked: 0,
    recorded_only: 0,
    waived: 0,
    undecidable: 0,
  };

  const inWindow: InWindowRow[] = [];
  for (const decision of input.decisions) {
    const time = Date.parse(decision.decidedAt);
    if (Number.isNaN(time) || time < sinceMs || time > nowMs) continue;
    const category = categoryOf(decision.conclusion, decision.advisoryDelivered);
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
