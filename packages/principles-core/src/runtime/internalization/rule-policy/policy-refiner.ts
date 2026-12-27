/**
 * RulePolicy Refiner contract, P-11 prompt rendering, and the deterministic
 * no-regression gate (Requirement 17.3/17.7; Property 27). Pure: no I/O.
 */
import { Type } from '@sinclair/typebox';
import { RulePolicyModelOutputSchema } from './policy-model-output-schema.js';
import { previousPolicyReport } from './previous-policy-report.js';
import { TRIGGER_SYNTAX_CHEAT_SHEET } from './trigger-syntax-cheatsheet.js';
import { FACT_CATALOG, type FactId } from './fact-catalog.js';
import { COGNITIVE_ACTS } from './cognitive-acts.js';
import {
  validateRulePolicyV2,
  validatePolicyEnforcement,
  type PolicyEnforcement,
  type PolicyTestCase,
  type RulePolicyV2,
} from './rule-policy.js';
import type { Expr } from './rule-expression.js';
import { runPolicyTests, buildPolicyCaseMatrix, runPolicyCaseMatrix, type HostPolicyDefaults, type PolicyTestReport } from './policy-testing.js';
import { assessJudgementTriggerBudget, simulatePolicyReplay, type ReplayReport, type SessionTimeline } from './policy-replay.js';
import type { PolicyEnv } from './policy-evaluator.js';
import { STRICTNESS_TRIGGER_BUDGETS, type FactRequest, type WorkspaceStrictness } from '../artificer-policy-generation.js';

export const PolicyRefinerOutputSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('revision'),
    policy: Type.Object({
      trigger: RulePolicyModelOutputSchema.properties.trigger,
      obligation: RulePolicyModelOutputSchema.properties.obligation,
      additionalTests: Type.Optional(Type.Array(RulePolicyModelOutputSchema.properties.tests.items)),
    }, { additionalProperties: false }),
    changeSummary: Type.String({ minLength: 1 }),
    evidenceUsed: Type.Array(Type.String({ minLength: 1 })),
    suggestedEnforcement: Type.Union([Type.Object({
      start: Type.Union([Type.Literal('observe'), Type.Literal('remind'), Type.Literal('block')]),
      escalateAfterReminders: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
      waiverQuota: Type.Integer({ minimum: 0 }),
    }), Type.Null()]),
  }),
  Type.Object({
    kind: Type.Literal('no_change'),
    reason: Type.String({ minLength: 1 }),
    factRequest: Type.Union([
      Type.Object({ observe: Type.String({ minLength: 1 }), why: Type.String({ minLength: 1 }), possibleSource: Type.String({ minLength: 1 }) }),
      Type.Null(),
    ]),
  }),
]);

interface PolicyRefinerProposal {
  readonly trigger: Record<string, unknown>;
  readonly obligation: Record<string, unknown>;
  readonly additionalTests?: readonly unknown[];
}

export type PolicyRefinerOutput =
  | { readonly kind: 'revision'; readonly policy: PolicyRefinerProposal; readonly changeSummary: string; readonly evidenceUsed: readonly string[]; readonly suggestedEnforcement: Record<string, unknown> | null }
  | { readonly kind: 'no_change'; readonly reason: string; readonly factRequest: FactRequest | null };

export interface PolicyRefinerLabelCase {
  readonly caseId: string;
  readonly labelId: string;
  readonly facts: PolicyTestCase['facts'];
  readonly expect: PolicyTestCase['expect'];
  readonly description: string;
}

export interface PolicyRefinerEvidence {
  readonly sessions: readonly SessionTimeline[];
  readonly host: HostPolicyDefaults & { readonly hasDesignGate: boolean; readonly hasAdvisoryChannel: boolean; readonly hasTurnEndPushback?: boolean };
}

export interface PolicyRefinerEvidenceProvider {
  /** Rebuild replay timelines for the candidate policy, reading current state at execution time. */
  prepare(input: { readonly policy: RulePolicyV2; readonly ruleLineageId: string; readonly host?: PolicyRefinerEvidence['host']; readonly sourceEvidenceRefs?: readonly string[] }): Promise<PolicyRefinerEvidence>;
}

export type PolicyRefinerFailureKind =
  | 'validation'
  | 'policy_invalid'
  | 'principle_mismatch'
  | 'enforcement_changed'
  | 'applies_to_changed'
  | 'exempt_prefixes_changed'
  | 'messages_changed'
  | 'obligation_weakened'
  | 'test_removed_or_weakened'
  | 'test_id_reserved'
  | 'known_fact_uncovered'
  | 'test'
  | 'label_case_not_evaluable'
  | 'policy_kind_not_evaluable'
  | 'matrix'
  | 'source_case'
  | 'trigger_budget'
  | 'evidence';

export interface PolicyRefinerFailure {
  readonly kind: PolicyRefinerFailureKind;
  readonly summary: string;
  readonly details?: unknown;
}

export interface PolicyRevisionAssessment {
  readonly ok: boolean;
  readonly policy?: RulePolicyV2;
  readonly failures: readonly PolicyRefinerFailure[];
  readonly warnings: readonly { readonly kind: 'sample_insufficient'; readonly summary: string; readonly sampleSize: number }[];
  readonly test?: PolicyTestReport;
  readonly matrixFailures?: readonly string[];
  readonly replay?: ReplayReport;
  readonly comparison?: {
    readonly currentTriggerShare: number;
    readonly candidateTriggerShare: number;
    readonly currentUnknownShare: number;
    readonly candidateUnknownShare: number;
  };
}

function rec(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }

function renderFactCatalog(): string {
  return Object.values(FACT_CATALOG).map((fact) => `- ${fact.id} (${fact.type}): ${fact.label.en}${fact.enumValues === undefined ? '' : `; values: ${fact.enumValues.join(', ')}`}`).join('\n');
}

function renderActs(): string {
  return Object.values(COGNITIVE_ACTS).map((act) => `- ${act.id}: ${act.text.en.oneLine}`).join('\n');
}

/** P-11, with rendered fact and act catalogs and the waiver evidence boundary. */
export function renderPolicyRefinerPrompt(): string {
  return `You improve an existing PD rule using evidence from how it behaved. You work like an engineer fixing a bug: find the cause in the evidence, make the smallest change that fixes it, and keep every previously correct behavior.

You receive:
- the current rule, its card, and the principle with its intent contract;
- all test cases: the rule's own cases in currentRule.tests and the Owner-labeled cases in labeledCases (these are permanent: your version must pass every one);
- metrics over the last window: trigger share against the budget, compliance after reminders and blocks, waiver rate, false positives, misses;
- up to 20 examples of false positives, waivers and misses; waiver reasons are included, and facts about the referred action require a verified link to that exact decision;
- reasons the Owner gave when rejecting earlier proposals, if any;
- the fact catalog and expression building blocks (same as for rule generation).

Fact catalog:
${renderFactCatalog()}

Expression building blocks (JSON):
- {"fact": id}, {"known": id}, {"const": value}
- {"and": [...]}, {"or": [...]}, {"not": expr}
- {"cmp": "=="|"!="|">"|">="|"<"|"<=", "left": expr, "right": expr}   numbers, enum text, or two time facts
- {"in": textExpr, "list": {"const": [...]}}, {"anyIn": listExpr, "list": {"const": [...]}}
- {"anyUnder": {"fact":"action.targets"}, "prefixes": ["src/config/"]}, {"allUnder": ...}
- {"countHistory": {"kind":[...], "tool":[...], "outcome":[...], "commandClass":[...], "under":[...]}, "window": 1-100}
Missing facts are "unknown". Unknown never triggers a rule. "and" with a false part is false; "or" with a true part is true.
Limits: 200 nodes, depth 12.

Cognitive acts:
${renderActs()}

What to do:
1. Group the examples by cause. Waiver reasons often say why the trigger did not fit; check whether the facts support the reason before you accept it. An agent may waive to avoid work. An unlinked waiver records a reason, not the action it refers to. If provided, precedingDecisionContext describes only an earlier decision; do not treat it as the action, cause or outcome of this waiver.
2. For false positives and waivers supported by verified action facts, find what those moments have in common that the true triggers do not, and exclude it with the narrowest condition the facts allow. An unlinked waiver reason can guide investigation, but does not by itself justify narrowing the rule.
3. For misses: find which condition was false or unknown at the missed moment, and widen only that part.
4. If the obligation, not the trigger, is the problem (for example the agent complied but the custom check asked the wrong thing), change the obligation instead.
5. If the evidence cannot be explained with the current facts, do not guess: say so and file a factRequest.
6. Do not change enforcement; you may suggest a change with a reason.
7. Do not remove or weaken any test. You may add tests that capture the cause you fixed.

Output exactly one JSON object:
{"kind":"revision","policy":{"trigger":{...},"obligation":{...},"additionalTests":[...]},"changeSummary":"one or two sentences in the Owner's language describing what changed and why","evidenceUsed":["decision or label ids"],"suggestedEnforcement":{...}|null}
or
{"kind":"no_change","reason":"...","factRequest":{"observe":"...","why":"...","possibleSource":"..."}|null}

For a revision, return complete trigger and obligation objects, even when unchanged. additionalTests contains ONLY genuinely new tests with new IDs; omit it or return [] if there are none. PD preserves all existing rule tests and the current rule's version, principleId, appliesTo, exemptions, messages and enforcement. Do not return or edit those fields.

Revision round (only when PD returns a report): PD ran your version. Fix the cause of any failed test; never edit or drop a labeled case. Return the complete proposed trigger, obligation and all proposed additionalTests relative to the original currentRule, not an incremental patch to a failed proposal.
`;
}

/** Validate the Refiner proposal boundary; the assembled V2 still passes validateRulePolicyV2. */
export function validatePolicyRefinerOutput(output: unknown): { readonly ok: true; readonly output: PolicyRefinerOutput } | { readonly ok: false; readonly errors: readonly string[] } {
  if (!rec(output)) return { ok: false, errors: ['output must be an object'] };
  if (output.kind === 'revision') {
    const unknown = Object.keys(output).filter((key) => !['kind', 'policy', 'changeSummary', 'evidenceUsed', 'suggestedEnforcement'].includes(key));
    if (unknown.length > 0) return { ok: false, errors: [`unknown fields: ${unknown.join(',')}`] };
    if (!rec(output.policy)) return { ok: false, errors: ['policy must be an object'] };
    const unknownPolicy = Object.keys(output.policy).filter((key) => !['trigger', 'obligation', 'additionalTests'].includes(key));
    if (unknownPolicy.length > 0) return { ok: false, errors: [`unknown policy proposal fields: ${unknownPolicy.join(',')}`] };
    if (!rec(output.policy.trigger) || !rec(output.policy.obligation)) return { ok: false, errors: ['policy.trigger and policy.obligation must be complete objects'] };
    if (Object.hasOwn(output.policy, 'additionalTests') && !Array.isArray(output.policy.additionalTests)) return { ok: false, errors: ['policy.additionalTests must be an array'] };
    const policy: PolicyRefinerProposal = {
      trigger: output.policy.trigger,
      obligation: output.policy.obligation,
      ...(Array.isArray(output.policy.additionalTests) ? { additionalTests: output.policy.additionalTests } : {}),
    };
    if (!text(output.changeSummary)) return { ok: false, errors: ['changeSummary must be a non-empty string'] };
    if (!Array.isArray(output.evidenceUsed) || !output.evidenceUsed.every((item) => typeof item === 'string' && item.length > 0)) return { ok: false, errors: ['evidenceUsed must be an array of non-empty strings'] };
    if (output.suggestedEnforcement !== null && !rec(output.suggestedEnforcement)) return { ok: false, errors: ['suggestedEnforcement must be an object or null'] };
    return { ok: true, output: { kind: 'revision', policy, changeSummary: output.changeSummary, evidenceUsed: output.evidenceUsed, suggestedEnforcement: output.suggestedEnforcement } };
  }
  if (output.kind === 'no_change') {
    const unknown = Object.keys(output).filter((key) => !['kind', 'reason', 'factRequest'].includes(key));
    if (unknown.length > 0) return { ok: false, errors: [`unknown fields: ${unknown.join(',')}`] };
    if (!text(output.reason)) return { ok: false, errors: ['reason must be a non-empty string'] };
    if (output.factRequest !== null) {
      if (!rec(output.factRequest) || !text(output.factRequest.observe) || !text(output.factRequest.why) || !text(output.factRequest.possibleSource)) return { ok: false, errors: ['factRequest must contain observe, why, possibleSource or be null'] };
      return { ok: true, output: { kind: 'no_change', reason: output.reason, factRequest: { observe: output.factRequest.observe, why: output.factRequest.why, possibleSource: output.factRequest.possibleSource } } };
    }
    return { ok: true, output: { kind: 'no_change', reason: output.reason, factRequest: null } };
  }
  return { ok: false, errors: ['kind must be revision or no_change'] };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonical(left) === canonical(right);
}

/** Owner-labeled cases are permanent extra cases; origin is report classification only. */
export function labelCasesAsPolicyTests(cases: readonly PolicyRefinerLabelCase[]): readonly PolicyTestCase[] {
  return cases.map((testCase) => ({
    id: `label_${testCase.labelId}`,
    origin: testCase.expect === 'trigger' ? 'positive' as const : 'negative' as const,
    description: testCase.description,
    facts: testCase.facts,
    expect: testCase.expect,
  }));
}

function testPreservationFailure(current: RulePolicyV2, candidate: RulePolicyV2): PolicyRefinerFailure | null {
  const byId = new Map(candidate.tests.map((test) => [test.id, test]));
  const missingOrChanged: string[] = [];
  for (const test of current.tests) {
    const next = byId.get(test.id);
    // P-11: "Do not remove or weaken any test. You may add tests." — an existing
    // case must be preserved whole (id, origin, description, facts, expect).
    if (next === undefined || !sameJson(next, test)) missingOrChanged.push(test.id);
  }
  return missingOrChanged.length === 0 ? null : {
    kind: 'test_removed_or_weakened',
    summary: `existing rule test(s) missing or changed: ${missingOrChanged.join(',')}`,
    details: missingOrChanged,
  };
}

/** Own-key discriminant test that narrows an `Expr` (rc-5: never `in`). */
function has<K extends string, T extends object>(value: T, key: K): value is Extract<T, Readonly<Record<K, unknown>>> {
  return Object.hasOwn(value, key);
}

function knownFactIdsOf(expr: Expr, out: Set<FactId>): void {
  if (has(expr, 'known')) out.add(expr.known);
  else if (has(expr, 'and')) expr.and.forEach((child) => knownFactIdsOf(child, out));
  else if (has(expr, 'or')) expr.or.forEach((child) => knownFactIdsOf(child, out));
  else if (has(expr, 'not')) knownFactIdsOf(expr.not, out);
  else if (has(expr, 'cmp')) {
    knownFactIdsOf(expr.left, out);
    knownFactIdsOf(expr.right, out);
  } else if (has(expr, 'in')) {
    knownFactIdsOf(expr.in, out);
    knownFactIdsOf(expr.list, out);
  } else if (has(expr, 'anyIn')) {
    knownFactIdsOf(expr.anyIn, out);
    knownFactIdsOf(expr.list, out);
  } else if (has(expr, 'anyUnder')) knownFactIdsOf(expr.anyUnder, out);
  else if (has(expr, 'allUnder')) knownFactIdsOf(expr.allUnder, out);
}

/**
 * `known(fact)` is the only expression leaf that answers a fact missing from a
 * design-time case with a decisive `false` instead of `unknown`. A candidate that
 * reads a fact no case carries therefore passes every case vacuously while being
 * dead or unavailable-dependent in production (the audited kill-switch). Require
 * every `known(...)` fact to be present in each rule test and each Owner label.
 */
function knownFactsUncoveredFailure(
  knownIds: ReadonlySet<FactId>,
  cases: readonly PolicyTestCase[],
): PolicyRefinerFailure | null {
  if (knownIds.size === 0) return null;
  const uncovered = [...knownIds].filter((id) => cases.some((testCase) => !Object.hasOwn(testCase.facts, id))).sort();
  return uncovered.length === 0 ? null : {
    kind: 'known_fact_uncovered',
    summary: `trigger reads known(...) on fact(s) missing from test/label cases: ${uncovered.join(',')}; a missing fact makes known() false in every case but the gate always provides referenced facts in production, so such a condition evades every case`,
    details: uncovered,
  };
}

/**
 * P-11 lets the Refiner change the trigger, the obligation (step 4) and add
 * tests — never enforcement, and never a weakening of what the rule requires.
 * Returning a string names the first weakening found; null means the obligation
 * change keeps every previously required behavior.
 */
function obligationWeakening(current: RulePolicyV2['obligation'], candidate: RulePolicyV2['obligation']): string | null {
  const missingActs = current.acts.filter((act) => !candidate.acts.includes(act));
  if (missingActs.length > 0) return `obligation.acts removed required act(s): ${missingActs.join(',')}`;
  const currentChecks = new Map(current.customChecks.map((check) => [check.id, check]));
  for (const check of candidate.customChecks) currentChecks.delete(check.id);
  if (currentChecks.size > 0) return `obligation.customChecks removed required check(s): ${[...currentChecks.keys()].join(',')}`;
  const currentActOf = new Map(current.customChecks.map((check) => [check.id, check.act]));
  for (const check of candidate.customChecks) {
    const expected = currentActOf.get(check.id);
    if (expected !== undefined && expected !== check.act) return `custom check ${check.id} moved from act ${expected} to ${check.act}`;
  }
  if (current.scope.enforce === true && candidate.scope.enforce === false) return 'obligation.scope.enforce turned off';
  if (current.requireEvidenceCrossCheck === true && candidate.requireEvidenceCrossCheck === false) return 'obligation.requireEvidenceCrossCheck turned off';
  if (current.freshAfter !== candidate.freshAfter && !(current.freshAfter === 'session' && candidate.freshAfter !== 'session')) {
    return `obligation.freshAfter changed from ${current.freshAfter} to ${candidate.freshAfter}; only session -> time fact (strictening) is allowed`;
  }
  return null;
}


/** Build the structured report appended to the next revision round. Every call uses the current round's assessment. */
export function policyRefinerRevisionReportText(assessment: PolicyRevisionAssessment, strictness: WorkspaceStrictness, previousPolicy?: unknown): string {
  return `

<pd_generation_report>
${JSON.stringify({ strictness, triggerBudget: STRICTNESS_TRIGGER_BUDGETS[strictness], failures: assessment.failures, warnings: assessment.warnings, test: assessment.test, matrixFailures: assessment.matrixFailures, replay: assessment.replay, comparison: assessment.comparison, triggerSyntaxCheatSheet: TRIGGER_SYNTAX_CHEAT_SHEET, ...previousPolicyReport(previousPolicy) }, null, 2)}
</pd_generation_report>`;
}

/**
 * Deterministic no-regression gate for a proposed revision. Acceptance means only
 * "eligible to become a challenger candidate"; it never activates or promotes it.
 */
export async function assessPolicyRevision(input: {
  readonly currentPolicy: RulePolicyV2;
  readonly rawPolicy: unknown;
  readonly labelCases: readonly PolicyRefinerLabelCase[];
  readonly enforcement: PolicyEnforcement;
  readonly evidenceProvider: PolicyRefinerEvidenceProvider;
  readonly host?: PolicyRefinerEvidence['host'];
  readonly ruleLineageId: string;
  readonly strictness: WorkspaceStrictness;
  readonly sourceEvidenceRefs?: readonly string[];
  readonly env: Omit<PolicyEnv, 'ruleId'>;
}): Promise<PolicyRevisionAssessment> {
  const rawPolicy = rec(input.rawPolicy) && !Object.hasOwn(input.rawPolicy, 'suggestedEnforcement')
    ? { ...input.rawPolicy, suggestedEnforcement: { ...input.currentPolicy.suggestedEnforcement } }
    : input.rawPolicy;
  const validated = validateRulePolicyV2(rawPolicy);
  if (!validated.ok) return { ok: false, failures: [{ kind: 'policy_invalid', summary: validated.errors.map((error) => `${error.path}: ${error.message}`).join('; '), details: validated.errors }], warnings: [] };
  const candidate = validated.policy;
  if (candidate.principleId !== input.currentPolicy.principleId) {
    return { ok: false, failures: [{ kind: 'principle_mismatch', summary: `candidate principleId ${candidate.principleId} does not match current ${input.currentPolicy.principleId}` }], warnings: [] };
  }
  if (!sameJson(candidate.suggestedEnforcement, input.currentPolicy.suggestedEnforcement)) {
    return { ok: false, failures: [{ kind: 'enforcement_changed', summary: 'policy.suggestedEnforcement differs from the current policy; the Refiner may only suggest enforcement separately' }], warnings: [] };
  }
  if (!sameJson(candidate.appliesTo, input.currentPolicy.appliesTo)) {
    return { ok: false, failures: [{ kind: 'applies_to_changed', summary: `policy.appliesTo changed from [${input.currentPolicy.appliesTo.join(',')}] to [${candidate.appliesTo.join(',')}]; the Refiner may only narrow or widen the trigger, not the applicable action kinds` }], warnings: [] };
  }
  if (!sameJson(candidate.extraExemptPrefixes, input.currentPolicy.extraExemptPrefixes)) {
    return { ok: false, failures: [{ kind: 'exempt_prefixes_changed', summary: `policy.extraExemptPrefixes changed from [${input.currentPolicy.extraExemptPrefixes.join(',')}] to [${candidate.extraExemptPrefixes.join(',')}]; exempting more paths hollows out the rule outside every test, matrix case and replay` }], warnings: [] };
  }
  if (!sameJson(candidate.messages, input.currentPolicy.messages)) {
    return { ok: false, failures: [{ kind: 'messages_changed', summary: 'policy.messages changed; the reason text is the principle rationale the Owner approved, not a Refiner-editable field' }], warnings: [] };
  }
  const weakening = obligationWeakening(input.currentPolicy.obligation, candidate.obligation);
  if (weakening !== null) {
    return { ok: false, failures: [{ kind: 'obligation_weakened', summary: weakening }], warnings: [] };
  }
  const preservation = testPreservationFailure(input.currentPolicy, candidate);
  if (preservation !== null) return { ok: false, failures: [preservation], warnings: [] };

  let evidence: PolicyRefinerEvidence;
  let currentEvidence: PolicyRefinerEvidence;
  try {
    [evidence, currentEvidence] = await Promise.all([
      input.evidenceProvider.prepare({ policy: candidate, ruleLineageId: input.ruleLineageId, ...(input.host === undefined ? {} : { host: input.host }), ...(input.sourceEvidenceRefs === undefined ? {} : { sourceEvidenceRefs: input.sourceEvidenceRefs }) }),
      input.evidenceProvider.prepare({ policy: input.currentPolicy, ruleLineageId: input.ruleLineageId, ...(input.host === undefined ? {} : { host: input.host }), ...(input.sourceEvidenceRefs === undefined ? {} : { sourceEvidenceRefs: input.sourceEvidenceRefs }) }),
    ]);
  } catch (error) {
    return { ok: false, failures: [{ kind: 'evidence', summary: error instanceof Error ? error.message : String(error) }], warnings: [] };
  }

  const env: PolicyEnv = { ...input.env, ruleId: 'policy_refinement_candidate' };
  const extraCases = labelCasesAsPolicyTests(input.labelCases);
  const test = runPolicyTests(candidate, extraCases, env);
  const labelResults = test.results.filter((result) => result.id.startsWith('label_'));
  const failures: PolicyRefinerFailure[] = [];
  const reservedIds = candidate.tests.filter((testCase) => testCase.id.startsWith('label_')).map((testCase) => testCase.id);
  if (reservedIds.length > 0) {
    failures.push({ kind: 'test_id_reserved', summary: `candidate adds rule test(s) with the reserved label_ id prefix: ${reservedIds.join(',')}; label_ ids belong to permanent Owner-labeled cases`, details: reservedIds });
  }
  const knownIds = new Set<FactId>();
  knownFactIdsOf(candidate.trigger, knownIds);
  const knownFailure = knownFactsUncoveredFailure(knownIds, [...candidate.tests, ...extraCases]);
  if (knownFailure !== null) failures.push(knownFailure);
  const unknownLabels = labelResults.filter((result) => result.actual === 'unknown');
  if (unknownLabels.length > 0) {
    failures.push({
      kind: 'label_case_not_evaluable',
      summary: `label_case_not_evaluable: ${unknownLabels.length} Owner-labeled case(s) evaluate to unknown`,
      details: unknownLabels.map((result) => ({ id: result.id, unknownFactIds: result.unknownFactIds })),
    });
  }
  const testFailures = test.results.filter((result) => !result.pass);
  if (testFailures.length > 0) failures.push({ kind: 'test', summary: `${testFailures.length} rule/labeled test case(s) failed`, details: testFailures });

  const matrixBuild = buildPolicyCaseMatrix(candidate, input.enforcement, evidence.host);
  const matrixFailures = matrixBuild.evaluable
    ? runPolicyCaseMatrix(matrixBuild.cases, env).filter((result) => !result.pass).map((result) => `${result.id}: expected ${result.expected.conclusion}/${result.expected.reason ?? '-'}, got ${result.actual.conclusion}/${result.actual.reason}`)
    : [];
  if (matrixFailures.length > 0) failures.push({ kind: 'matrix', summary: `${matrixFailures.length} fixed matrix case(s) failed`, details: matrixFailures });
  if (!matrixBuild.evaluable) failures.push({ kind: 'policy_kind_not_evaluable', summary: matrixBuild.reason, details: matrixBuild.kind });

  const replay = simulatePolicyReplay(candidate, evidence.sessions, env);
  const currentReplay = simulatePolicyReplay(input.currentPolicy, currentEvidence.sessions, { ...env, ruleId: 'policy_current' });
  if (!replay.sourceCaseTriggered) failures.push({ kind: 'source_case', summary: `source case did not trigger; missing facts: ${replay.sourceCaseMissingFactIds.join(',') || '(none)'}` });
  const budget = STRICTNESS_TRIGGER_BUDGETS[input.strictness];
  const warnings: { readonly kind: 'sample_insufficient'; readonly summary: string; readonly sampleSize: number }[] = [];
  const budgetGate = assessJudgementTriggerBudget(replay, input.strictness, budget);
  if (budgetGate.kind === 'sample_insufficient') {
    warnings.push({ kind: 'sample_insufficient', summary: budgetGate.summary, sampleSize: budgetGate.sampleSize });
  } else if (budgetGate.kind === 'over_budget') {
    failures.push({ kind: 'trigger_budget', summary: budgetGate.summary });
  }
  return {
    ok: failures.length === 0,
    policy: candidate,
    failures,
    warnings,
    test,
    matrixFailures,
    replay,
    comparison: {
      currentTriggerShare: currentReplay.triggerShare,
      candidateTriggerShare: replay.triggerShare,
      currentUnknownShare: currentReplay.unknownShare,
      candidateUnknownShare: replay.unknownShare,
    },
  };
}

/** Validation for the model's optional suggestion; never applied to activation. */
export function validateSuggestedEnforcement(value: Record<string, unknown> | null): { readonly ok: true; readonly enforcement?: PolicyEnforcement } | { readonly ok: false } {
  if (value === null) return { ok: true };
  const parsed = validatePolicyEnforcement(value);
  return parsed.ok ? { ok: true, enforcement: parsed.enforcement } : { ok: false };
}
