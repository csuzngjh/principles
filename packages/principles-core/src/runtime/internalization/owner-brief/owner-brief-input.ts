/**
 * Owner-brief input assembly: rows that are already read from storage ->
 * the `OwnerBriefPrinciple` and `BrieferContext` that `buildBrieferInput` takes.
 *
 * Pure: no I/O, no model call. The caller (the runner now, the Console read path
 * later) reads the rows and passes them in; sharing this one function is what
 * keeps the source-field hashes (`derivedFrom`) computed the same way on both
 * sides. A row that cannot be turned into a trustworthy input yields a
 * structured "cannot generate" result; nothing here guesses.
 *
 * Where each field comes from (rule artifacts, i.e. RulePolicy approvals, carry
 * NONE of the principle-draft fields; `validateRulePolicyArtifactContent`
 * rejects unknown keys):
 *   statement   scribe `principleDraft.statement`; for non-rule channels also the
 *               approval artifact's own draft. NEVER the rule card title.
 *   expected    `intentContract.targetBehavior` (scribe, then approval artifact)
 *   risks       approval artifact `risks`, else scribe `risks`
 *   gaps        scribe `ownerRequirementGaps`
 *   mismatches  evaluator decision `evaluation.mismatchFindings` (rule channel only)
 *   evaluatorDecision  evaluator decision `evaluation.decision` (rule channel only)
 *   rulePolicy  the approval artifact's `rulePolicy.suggestedEnforcement` (rule channel only)
 *   failedChecks       no per-subject source exists yet: always empty
 *   nonApplicability   no authoritative source (scribe antiPatterns are not exceptions): null
 */
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import type { BrieferContext, CompiledGlossary, OwnerBriefPrinciple, RulePolicyInput } from './ownerbrief.js';

export type BriefSubjectChannel = 'prompt' | 'code_tool_hook' | 'defer_archive';

/** One other principle, as read from the ledger plus its approval state. */
export interface BriefContextRow {
  readonly id: string;
  /** Ledger status: candidate | active | probation | archived | deprecated | ... */
  readonly ledgerStatus: string;
  /** True when the principle has at least one pending approval subject. */
  readonly hasPendingSubject: boolean;
  readonly statement: string;
  readonly risks?: readonly string[];
}

export interface BriefSubjectRows {
  /** Subject identity: the brief binds to approvalId + artifactId + channel, not to the principle. */
  readonly approvalId: string;
  readonly artifactId: string;
  readonly principleId: string;
  readonly channel: BriefSubjectChannel;
  /** The approval subject's durable state; only 'pending' subjects get a brief. */
  readonly subjectState: string;
  /** `content_json` of the approval's artifact. */
  readonly approvalArtifactContentJson: string | null;
  /** `content_json` of the scribe artifact in the subject's lineage (same JSON as the approval artifact for prompt/defer_archive). */
  readonly scribeContentJson: string | null;
  /** `content_json` of the evaluator decision artifact; only meaningful on the code_tool_hook chain. */
  readonly evaluatorDecisionContentJson: string | null;
  readonly evidenceSourceRefs?: readonly string[];
  readonly diagnosisSummary: string | null;
  /** Unsatisfied required items of the subject's approve gate. */
  readonly openMaterialGates: number | null;
  readonly otherPrinciples: readonly BriefContextRow[];
}

export interface BriefInputNote {
  readonly code: string;
  readonly detail: string;
}

export interface BriefSubjectIdentity {
  readonly approvalId: string;
  readonly artifactId: string;
  readonly channel: BriefSubjectChannel;
  readonly principleId: string;
}

export type BriefInputResult =
  | { readonly ok: true; readonly subject: BriefSubjectIdentity; readonly principle: OwnerBriefPrinciple; readonly context: BrieferContext; readonly notes: readonly BriefInputNote[] }
  | { readonly ok: false; readonly reason: 'subject_not_pending' | 'artifact_unreadable' | 'statement_unavailable'; readonly detail: string };

type UnknownRecord = Record<string, unknown>;

const EVALUATOR_DECISIONS: readonly string[] = ['approved', 'needs_revision', 'rejected'];

const isRecord = (value: unknown): value is UnknownRecord => value !== null && typeof value === 'object' && !Array.isArray(value);
const ownValue = (record: UnknownRecord, key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);
const ownRecord = (record: UnknownRecord, key: string): UnknownRecord | undefined => {
  const value = ownValue(record, key);
  return isRecord(value) ? value : undefined;
};
const nonBlank = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

function parseObject(json: string): UnknownRecord | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Non-blank strings of an array field. Absent or entirely unusable -> undefined. Dropped entries are reported. */
function readStringList(source: UnknownRecord | undefined, key: string, notes: BriefInputNote[]): string[] | undefined {
  if (source === undefined) return undefined;
  const value = ownValue(source, key);
  if (!Array.isArray(value)) return undefined;
  const kept = value.filter((entry): entry is string => nonBlank(entry) !== undefined);
  if (kept.length !== value.length) notes.push({ code: 'list_entries_dropped', detail: `${key}: ${value.length - kept.length} blank or non-string entries dropped` });
  return kept.length > 0 ? kept : undefined;
}

function draftStatement(root: UnknownRecord | undefined, allowTopLevel: boolean): string | undefined {
  if (root === undefined) return undefined;
  const draft = ownRecord(root, 'principleDraft');
  if (draft !== undefined) return nonBlank(ownValue(draft, 'statement'));
  return allowTopLevel ? nonBlank(ownValue(root, 'statement')) : undefined;
}

function targetBehavior(root: UnknownRecord | undefined): string | undefined {
  if (root === undefined) return undefined;
  const contract = ownRecord(root, 'intentContract');
  return contract === undefined ? undefined : nonBlank(ownValue(contract, 'targetBehavior'));
}

function readRulePolicy(approval: UnknownRecord, notes: BriefInputNote[]): RulePolicyInput | undefined {
  if (!Object.hasOwn(approval, 'rulePolicy')) return undefined; // legacy rule code, not a policy
  const validated = validateRulePolicyArtifactContent(approval);
  if (!validated.ok) {
    notes.push({ code: 'rule_policy_unreadable', detail: validated.errors.slice(0, 3).join('; ') });
    return { suggested: null };
  }
  const { start, escalateAfterReminders, waiverQuota } = validated.content.rulePolicy.suggestedEnforcement;
  return { suggested: { start, escalateAfterReminders, waiverQuota } };
}

function readEvaluator(evaluator: UnknownRecord, notes: BriefInputNote[]): { decision: string | null; mismatches: string[] | undefined } {
  const evaluation = ownRecord(evaluator, 'evaluation');
  const raw = evaluation === undefined ? undefined : ownValue(evaluation, 'decision');
  let decision: string | null = null;
  if (typeof raw === 'string' && EVALUATOR_DECISIONS.includes(raw)) decision = raw;
  else if (raw !== undefined) notes.push({ code: 'evaluator_decision_unrecognised', detail: 'evaluation.decision is not one of approved / needs_revision / rejected' });
  return { decision, mismatches: readStringList(evaluation, 'mismatchFindings', notes) };
}

function buildContextPrinciples(self: OwnerBriefPrinciple, others: readonly BriefContextRow[], notes: BriefInputNote[]): OwnerBriefPrinciple[] {
  const principles: OwnerBriefPrinciple[] = [self];
  const seen = new Set<string>([self.id]);
  for (const row of others) {
    if (seen.has(row.id)) continue;
    const status = row.hasPendingSubject ? 'candidate' : row.ledgerStatus === 'active' ? 'active' : null;
    if (status === null) continue;
    if (nonBlank(row.statement) === undefined) {
      notes.push({ code: 'context_principle_dropped', detail: `${row.id}: blank statement` });
      continue;
    }
    seen.add(row.id);
    principles.push({
      id: row.id,
      status,
      statement: row.statement,
      incident: '',
      expected: '',
      ...(row.risks === undefined ? {} : { risks: [...row.risks] }),
    });
  }
  return principles;
}

export function assembleOwnerBriefInput(rows: BriefSubjectRows, G?: CompiledGlossary): BriefInputResult {
  if (rows.subjectState !== 'pending') return { ok: false, reason: 'subject_not_pending', detail: `subject state is ${rows.subjectState}` };

  const approval = rows.approvalArtifactContentJson === null ? null : parseObject(rows.approvalArtifactContentJson);
  if (approval === null) return { ok: false, reason: 'artifact_unreadable', detail: 'approval artifact is missing or not a JSON object' };
  const scribe = rows.scribeContentJson === null ? undefined : parseObject(rows.scribeContentJson);
  if (scribe === null) return { ok: false, reason: 'artifact_unreadable', detail: 'scribe artifact is not a JSON object' };
  const isRule = rows.channel === 'code_tool_hook';
  const evaluator = !isRule || rows.evaluatorDecisionContentJson === null ? undefined : parseObject(rows.evaluatorDecisionContentJson);
  if (evaluator === null) return { ok: false, reason: 'artifact_unreadable', detail: 'evaluator decision artifact is not a JSON object' };

  const statement = draftStatement(scribe, true) ?? draftStatement(approval, !isRule);
  if (statement === undefined) return { ok: false, reason: 'statement_unavailable', detail: 'no principle statement in the scribe or approval artifact' };

  const notes: BriefInputNote[] = [];
  const incident = nonBlank(rows.diagnosisSummary) ?? '';
  if (incident === '') notes.push({ code: 'incident_unavailable', detail: 'no diagnosis summary' });
  const expected = targetBehavior(scribe) ?? targetBehavior(approval) ?? '';
  if (expected === '') notes.push({ code: 'expected_unavailable', detail: 'no intentContract.targetBehavior' });

  const evaluated = evaluator === undefined ? { decision: null, mismatches: undefined } : readEvaluator(evaluator, notes);
  const rulePolicy = isRule ? readRulePolicy(approval, notes) : undefined;
  const risks = readStringList(approval, 'risks', notes) ?? readStringList(scribe, 'risks', notes);
  const gaps = readStringList(scribe, 'ownerRequirementGaps', notes);

  const principle: OwnerBriefPrinciple = {
    id: rows.principleId,
    status: 'candidate',
    statement,
    incident,
    expected,
    ...(risks === undefined ? {} : { risks }),
    channels: [rows.channel],
    ...(gaps === undefined ? {} : { gaps }),
    ...(evaluated.mismatches === undefined ? {} : { mismatches: evaluated.mismatches }),
    nonApplicability: null,
    ...(rulePolicy === undefined ? {} : { rulePolicy }),
  };

  const context: BrieferContext = {
    principles: buildContextPrinciples(principle, rows.otherPrinciples, notes),
    evaluatorDecision: evaluated.decision,
    failedChecks: [],
    openMaterialGates: rows.openMaterialGates === null ? null : Math.max(0, Math.floor(rows.openMaterialGates)),
    ...(G === undefined ? {} : { G }),
  };
  const subject: BriefSubjectIdentity = { approvalId: rows.approvalId, artifactId: rows.artifactId, channel: rows.channel, principleId: rows.principleId };
  return { ok: true, subject, principle, context, notes };
}