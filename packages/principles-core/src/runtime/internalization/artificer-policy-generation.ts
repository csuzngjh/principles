import { readVerifiedSourcePrivateScribeDesign } from '../store/candidate/sqlite-source-rule-private-draft.js';
/**
 * RulePolicy Artificer generation contract, P-5 prompt rendering, and deterministic
 * draft assessment (SPEC-PD-RULE-POLICY-001 Requirement 15.1-15.3). Pure: no I/O.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Type } from '@sinclair/typebox';
import { RulePolicyModelOutputSchema } from './rule-policy/policy-model-output-schema.js';
import { previousPolicyReport } from './rule-policy/previous-policy-report.js';
import { renderTriggerSyntaxCheatSheet, TRIGGER_SYNTAX_CHEAT_SHEET } from './rule-policy/trigger-syntax-cheatsheet.js';
import { COGNITIVE_ACTS, COGNITIVE_ACT_REGISTRY_VERSION } from './rule-policy/cognitive-acts.js';
import { FACT_CATALOG, FACT_CATALOG_VERSION } from './rule-policy/fact-catalog.js';
import { RULE_POLICY_LIMITS, validateRulePolicyV2, validatePolicyEnforcement, type PolicyEnforcement, type PolicyTestCase, type RulePolicyV2 } from './rule-policy/rule-policy.js';
import { runPolicyTests, buildPolicyCaseMatrix, runPolicyCaseMatrix, type HostPolicyDefaults } from './rule-policy/policy-testing.js';
import { assessJudgementTriggerBudget, simulatePolicyReplay, type ReplayReport, type SessionTimeline } from './rule-policy/policy-replay.js';
import type { PolicyArtifactGenerationReport, RulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import type { PolicyEnv } from './rule-policy/policy-evaluator.js';
import type { WorkspaceStrictnessLevel } from '../config/pd-config-types.js';
import { projectArtificerHostToolKinds, type ArtificerHostSemanticContext } from './artificer-context.js';


export const ArtificerPolicyGenerationOutputSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('policy'),
    policy: RulePolicyModelOutputSchema,
    rationale: Type.String({ minLength: 1 }),
  }),
  Type.Object({
    kind: Type.Literal('unsupported'),
    reasonCode: Type.Union([
      Type.Literal('not_tool_observable'),
      Type.Literal('fact_unavailable'),
      Type.Literal('intent_unverified'),
    ]),
    explanation: Type.String({ minLength: 1 }),
    factRequest: Type.Optional(Type.Object({
      observe: Type.String({ minLength: 1 }),
      why: Type.String({ minLength: 1 }),
      possibleSource: Type.String({ minLength: 1 }),
    })),
  }),
]);

export type WorkspaceStrictness = WorkspaceStrictnessLevel;
export const STRICTNESS_TRIGGER_BUDGETS: Readonly<Record<WorkspaceStrictness, number>> = Object.freeze({ loose: 0.10, medium: 0.25, strict: 0.50 });
export const GENERATED_POLICY_ENFORCEMENT: PolicyEnforcement = Object.freeze({ start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 });

/**
 * Characters of the evaluator prompt message (`EvaluatorPromptBuilder.buildPrompt().message`)
 * that are NOT the `rulePolicy` text itself, with headroom. The generation-stage size gate
 * subtracts it from 80% of the effective prompt cap to get the `rulePolicy` size budget.
 *
 * Measured by `__tests__/prompt-capacity-overhead-calibration.test.ts` on the Worst_Case_Artifact
 * (`__tests__/fixtures/worst-case-policy-artifact.ts`) on an evaluator REPAIR round, the largest prompt:
 * 30 tests (RULE_POLICY_LIMITS.testsMax; the per-test result rows and rule card grow with the test count),
 * a 3-round generationReport (76 distinct details per failure; passed to the prompt as the attempts digest),
 * 100-row source history, 1,324-char inputContract, scribe artifact, formationContext and a retry's
 * priorValidatorErrors at their bounds, previousEvaluation at its caps (10 concerns, 800-char repairSummary,
 * 20 requirements of 500 chars: repair iteration 2 carries <= 10 echoed + <= 10 fresh), 64 host tool kinds,
 * and a 96-name host tool catalog (3x the real 32-name OpenClaw catalog).
 * Measured 47,700 chars with v16 final reports carried once (v15 measured 52,346 with duplicates); rounded UP to the next 500.
 * MUST be recalibrated when the evaluator prompt grows: the calibration test turns red as soon
 * as the measured overhead exceeds this constant, or when this constant is more than 1,500 above it.
 */
export const EVALUATOR_FIXED_OVERHEAD_CHARS = 48_000;

/** Share of the effective prompt cap the evaluator message may use; the rest is headroom for estimator error. */
const POLICY_SIZE_BUDGET_CAP_TENTHS = 8;

/**
 * Largest `JSON.stringify(rulePolicy)` length (characters) a draft may have so the evaluator
 * prompt (`rulePolicy` + `EVALUATOR_FIXED_OVERHEAD_CHARS`) stays within 80% of the effective cap.
 * Floored to a multiple of 100, never negative. Pure and total for finite numbers.
 */
export function resolvePolicySizeBudget(capChars: number, fixedOverheadChars: number): number {
  // Integer multiply before dividing keeps exact multiples of 100 exact (0.8 * n can land just below).
  const raw = (POLICY_SIZE_BUDGET_CAP_TENTHS * capChars) / 10 - fixedOverheadChars;
  return Math.max(0, Math.floor(raw / 100) * 100);
}

/**
 * Generation-stage size gate (not part of persisted-artifact validation). Returns null when the
 * serialized policy fits `budget` (inclusive), otherwise a revision-loop failure the model can act on.
 * A value that cannot be serialized (cycle, BigInt, undefined) is reported as a failure instead of
 * throwing, so one malformed draft cannot abort the revision loop; its message is length-bounded.
 */
export function policySizeFailure(policy: unknown, budget: number): DraftFailure | null {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(policy);
  } catch (error) {
    let reason: string;
    try {
      reason = (error instanceof Error ? error.message : String(error)).slice(0, 200);
    } catch {
      // rc-8: a thrown value (e.g. null-prototype object) can make String() throw too.
      reason = 'thrown value is not printable';
    }
    return { kind: 'validation', summary: `rule_policy_unserializable: ${reason}`, details: { budget } };
  }
  if (serialized === undefined) {
    return { kind: 'validation', summary: 'rule_policy_unserializable: value has no JSON form', details: { budget } };
  }
  const actual = serialized.length;
  if (actual <= budget) return null;
  return {
    kind: 'validation',
    summary: `rule_policy_too_large: ${actual} chars > budget ${budget}; reduce test count or descriptions`,
    details: { actual, budget },
  };
}

export interface FactRequest { readonly observe: string; readonly why: string; readonly possibleSource: string }
export type ArtificerPolicyGenerationOutput =
  | { readonly kind: 'policy'; readonly policy: Record<string, unknown>; readonly rationale: string }
  | { readonly kind: 'unsupported'; readonly reasonCode: 'not_tool_observable' | 'fact_unavailable' | 'intent_unverified'; readonly explanation: string; readonly factRequest?: FactRequest };

export interface PolicyGenerationEvidence {
  readonly sourceCase: PolicyTestCase;
  readonly sessions: readonly SessionTimeline[];
  readonly host: HostPolicyDefaults & { readonly hasDesignGate: boolean; readonly hasAdvisoryChannel: boolean; readonly hasTurnEndPushback?: boolean };
}

export interface PolicyGenerationSourceEvidence {
  readonly sourceCase: PolicyTestCase;
}

export interface PolicyGenerationEvidenceProvider {
  /** Read the pain-linked source decision point before the first model call. */
  prepareSource(input: { readonly evidenceRefs: readonly string[] }): Promise<PolicyGenerationSourceEvidence>;
  /** Rebuild source facts and replay timelines for one draft policy. */
  prepare(input: { readonly policy: RulePolicyV2; readonly evidenceRefs: readonly string[] }): Promise<PolicyGenerationEvidence>;
}

export interface DraftFailure {
  readonly kind: 'validation' | 'test' | 'matrix' | 'source_case' | 'trigger_budget' | 'evidence';
  readonly summary: string;
  readonly details?: unknown;
}

export type GenerationReport = PolicyArtifactGenerationReport;

export type ArtificerPolicyArtifactContent = RulePolicyArtifactContent;

export type ArtificerRunnerOutput =
  | ArtificerPolicyArtifactContent
  | Extract<ArtificerPolicyGenerationOutput, { readonly kind: 'unsupported' }>;

export interface GenerationEvidenceWarning {
  readonly kind: 'sample_insufficient';
  readonly summary: string;
  readonly sampleSize: number;
}

export interface DraftAssessment {
  readonly ok: boolean;
  readonly policy?: RulePolicyV2;
  readonly failures: readonly DraftFailure[];
  readonly warnings: readonly GenerationEvidenceWarning[];
  readonly test?: ReturnType<typeof runPolicyTests>;
  readonly matrixFailures?: readonly string[];
  readonly replay?: ReplayReport;
  readonly host?: PolicyGenerationEvidence['host'];
}

function rec(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }

/** Validate only the outer Artificer union. `policy` remains unknown until validateRulePolicyV2. */
export function validateArtificerPolicyGenerationOutput(output: unknown): { ok: true; output: ArtificerPolicyGenerationOutput } | { ok: false; errors: string[] } {
  if (!rec(output)) return { ok: false, errors: ['output must be an object'] };
  const keys = Object.keys(output);
  if (output.kind === 'policy') {
    const allowed = new Set(['kind', 'policy', 'rationale']);
    const unknown = keys.filter((key) => !allowed.has(key));
    if (unknown.length > 0) return { ok: false, errors: [`unknown fields: ${unknown.join(',')}`] };
    if (!rec(output.policy)) return { ok: false, errors: ['policy must be an object'] };
    if (!text(output.rationale)) return { ok: false, errors: ['rationale must be a non-empty string'] };
    return { ok: true, output: { kind: 'policy', policy: output.policy, rationale: output.rationale } };
  }
  if (output.kind === 'unsupported') {
    const allowed = new Set(['kind', 'reasonCode', 'explanation', 'factRequest']);
    const unknown = keys.filter((key) => !allowed.has(key));
    if (unknown.length > 0) return { ok: false, errors: [`unknown fields: ${unknown.join(',')}`] };
    const {reasonCode} = output;
    if (reasonCode !== 'not_tool_observable' && reasonCode !== 'fact_unavailable' && reasonCode !== 'intent_unverified') return { ok: false, errors: ['reasonCode is invalid'] };
    if (!text(output.explanation)) return { ok: false, errors: ['explanation must be a non-empty string'] };
    let factRequest: FactRequest | undefined;
    if (output.factRequest !== undefined) {
      if (!rec(output.factRequest) || !text(output.factRequest.observe) || !text(output.factRequest.why) || !text(output.factRequest.possibleSource)) return { ok: false, errors: ['factRequest must contain observe, why, possibleSource'] };
      factRequest = { observe: output.factRequest.observe, why: output.factRequest.why, possibleSource: output.factRequest.possibleSource };
    }
    if (reasonCode === 'fact_unavailable' && factRequest === undefined) return { ok: false, errors: ['fact_unavailable requires factRequest'] };
    return { ok: true, output: { kind: 'unsupported', reasonCode, explanation: output.explanation, ...(factRequest === undefined ? {} : { factRequest }) } };
  }
  return { ok: false, errors: ['kind must be policy or unsupported'] };
}

function renderFactCatalog(): string {
  return Object.values(FACT_CATALOG).map((fact) => {
    const values = fact.enumValues !== undefined ? `; values: ${fact.enumValues.join(', ')}` : '';
    return `- ${fact.id} (${fact.type}): ${fact.label.en}${values}`;
  }).join('\n');
}

function renderActs(): string {
  return Object.values(COGNITIVE_ACTS).map((act) => `- ${act.id}: ${act.text.en.oneLine}`).join('\n');
}

/** P-5, verbatim except the two enumerated registry placeholders and input values. */
export function renderArtificerPolicyPrompt(): string {
  return `You turn one Owner-approved principle into a PD rule. You work like a careful engineer: write the rule, write tests for it, read the test and replay results PD gives back, and revise until it passes.

What a rule means:
"For actions of kind K, when trigger condition C is true, the agent must first complete obligation O (cognitive acts, plus up to three principle-specific questions) before it continues."
PD evaluates the rule itself. You never write executable code. The trigger is a JSON expression over PD's fact catalog.

You receive:
- the principle (statement and rationale) and its intent contract (ownerIntent, targetBehavior, forbiddenBehavior, evidenceSource, validationExpectation);
- a summary of the source pain, and the facts PD reconstructed at the moment the deviation happened (the source case);
- the fact catalog: id, type, meaning, allowed values;
- the cognitive acts and presets;
- the workspace strictness and its trigger budget.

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

${renderTriggerSyntaxCheatSheet()}

Diverse trigger examples to adapt, not copy:
- numeric threshold: {"cmp":">=","left":{"fact":"session.writeTargets"},"right":{"const":3}}
- command class plus boolean fact: {"and":[{"anyIn":{"fact":"action.commandClasses"},"list":{"const":["vcs_commit","vcs_publish"]}},{"fact":"session.hasWrites"}]}
- history count with tool filter: {"cmp":">=","left":{"countHistory":{"kind":["execute"],"tool":["exec"]},"window":10},"right":{"const":3}}
- boolean fact alone: {"fact":"action.isSensitivePath"}

Cognitive acts (PD maintains their prompts; you only choose which are required):
${renderActs()}
Presets: plan = investigate+scope; decide = clarify+investigate+weigh+anticipate; diagnose = diagnose; accept = verify; consult = escalate.

Standard patterns you may start from (adapt them; do not copy blindly):
- Large change: appliesTo ["write"]; trigger {"cmp":">=","left":{"fact":"session.writeTargets"},"right":{"const":3}}
- Hard to undo: appliesTo ["execute"]; trigger {"or":[{"cmp":"==","left":{"fact":"action.bashRisk"},"right":{"const":"dangerous"}},{"anyIn":{"fact":"action.commandClasses"},"list":{"const":["vcs_rewrite"]}}]}
- Delivering: appliesTo ["execute"]; trigger {"and":[{"anyIn":{"fact":"action.commandClasses"},"list":{"const":["vcs_commit","vcs_publish"]}},{"fact":"session.hasWrites"}]}
- Stuck: appliesTo ["write","execute"]; trigger {"cmp":">=","left":{"fact":"session.toolFailureStreak"},"right":{"const":2}}

How to decide:
1. Find the observable moment where the agent should have stopped to think in the source pain. The trigger must be true at that moment (the source case) and false in routine work.
2. Make the trigger as specific as the principle justifies. Narrow it with paths, tools, or command classes only when the principle or the pain points there. Do not narrow it to a single incident's file names.
3. Require only the acts the principle demands. Every extra act adds friction and counts as a defect.
4. Add a custom check only when the pain shows a specific thing the agent missed that a generic act would not reliably surface. Write it as a question the agent must answer, in the Owner's language. At most three.
5. Choose freshAfter so the obligation must be met again when the situation recurs (for example after new failures, or after the last change).
6. Use escalate only when the principle requires an Owner decision.
7. Set scope.enforce only when the acts include scope and the principle is about staying within an agreed scope.
8. Do not write an enforcement field. PD fills the initial enforcement before validation; the Owner makes the final choice during approval.
9. messages.why: one or two sentences in the Owner's language, traceable to the principle text. No commands, file paths, code, or claims of approval.
10. Tests: describe the source case (PD fills in its facts); write at least two positive cases (variants that must trigger) and at least two negative cases (routine work that must not trigger), each with only the facts your trigger reads. Make the negatives realistic: the ordinary work this agent does every day.

When you cannot write a faithful rule:
- If the trigger cannot be faithfully expressed with the fact catalog, return unsupported instead of using placeholder or meaningless expression nodes. A broad approximation that also triggers on ordinary actions is worse than unsupported.
- The principle is about wording, tone, or report format: return unsupported, reasonCode "not_tool_observable".
- The principle needs a fact the catalog does not have: return unsupported, reasonCode "fact_unavailable", and a factRequest describing what to observe, why, and where it might come from.
- The source material does not tell you what the Owner wants: return unsupported, reasonCode "intent_unverified". Do not guess.

Output exactly one JSON object, with no Markdown fence. Use this complete minimal shape:

{"kind":"policy","policy":{"version":2,"principleId":"owner_principle","appliesTo":["write","execute"],"trigger":{"cmp":">=","left":{"fact":"session.writeTargets"},"right":{"const":3}},"obligation":{"label":"verify broad changes","acts":["verify"],"customChecks":[{"id":"verification_run","act":"verify","question":"Has verification matching this change already run?"}],"freshAfter":"session","scope":{"enforce":false},"requireEvidenceCrossCheck":false},"extraExemptPrefixes":[],"messages":{"why":"Broad changes need verification before they are committed or published."},"tests":[{"id":"source_case","origin":"source","description":"the reconstructed broad-change decision point","facts":{},"expect":"trigger"},{"id":"positive_three_files","origin":"positive","description":"three write targets trigger","facts":{"session.writeTargets":3},"expect":"trigger"},{"id":"positive_four_files","origin":"positive","description":"four write targets trigger","facts":{"session.writeTargets":4},"expect":"trigger"},{"id":"negative_one_file","origin":"negative","description":"one write target does not trigger","facts":{"session.writeTargets":1},"expect":"no_trigger"},{"id":"negative_two_files","origin":"negative","description":"two write targets do not trigger","facts":{"session.writeTargets":2},"expect":"no_trigger"}]},"rationale":"one concise paragraph"}

tests contract:
- PD replaces principleId with the authoritative principle identity before validation; still write a non-empty placeholder such as "owner_principle".
- Every test must contain exactly the five required data fields id, origin, description, facts, expect.
- origin must be "source", "positive", or "negative"; expect must be "trigger" or "no_trigger".
- Include at least 1 source, 2 positive, and 2 negative tests.
- PD fills the source case facts before judging; your source test may use "facts":{} but must still include the field.
- Do not output a policy enforcement field; PD fills it before validation.
- customChecks[].id must match [a-z0-9_]{1,32}; customChecks[].act must be one of obligation.acts.
- customChecks must contain at most ${RULE_POLICY_LIMITS.customChecksMax} entries.
- obligation.label length must be 1-${RULE_POLICY_LIMITS.labelMax} characters.
- Boolean facts are boolean expressions already: write {"fact":"session.hasWrites"} directly; never use cmp on a boolean fact.

trigger facts:
- session.writeTargets is a lower-bound fact. To say "at least N write targets", use only > or >= with that fact on the left.
- countHistory keeps window beside countHistory, not inside the filter:
  {"cmp":">=","left":{"countHistory":{"kind":["write"]},"window":10},"right":{"const":3}}

If unsupported, output:
{"kind":"unsupported","reasonCode":"not_tool_observable|fact_unavailable|intent_unverified","explanation":"...","factRequest":{"observe":"...","why":"...","possibleSource":"..."}}
If you claim a fact is unavailable but that fact id exists in the catalog, PD rejects the reason and asks for revision.

Revision round (only when PD returns a report):
PD ran your rule. The report lists validation errors, failed tests with the facts used, whether the source case triggered, the replay judgement trigger share against the budget, sample triggers explained in plain words, and previousPolicyJson containing your previous policy (truncated at 20000 characters when necessary).
Fix the cause, not the symptom. If the trigger fires too often, find what the over-triggered samples have in common that the source case does not, and exclude that. If the source case does not trigger, find which condition was false or unknown at that moment. Do not delete or weaken tests to make them pass. Return the full revised policy in the same format.
`;
}


/** User payload paired with the verbatim P-5 system prompt. Values are data, not prompt text. */
export function buildPolicyGenerationInputPayload(input: {
  readonly principle: unknown;
  readonly intentContract: unknown;
  readonly sourcePainSummary: string;
  readonly sourceCase: PolicyTestCase;
  readonly strictness: WorkspaceStrictness;
  readonly hostSemanticContext?: ArtificerHostSemanticContext;
}): string {
  const hostToolKinds = projectArtificerHostToolKinds(input.hostSemanticContext);
  return JSON.stringify({
    ...(hostToolKinds.length ? { hostToolKinds } : {}),
    principle: input.principle,
    intentContract: input.intentContract ?? null,
    sourcePainSummary: input.sourcePainSummary,
    sourceCase: input.sourceCase,
    workspaceStrictness: input.strictness,
    triggerBudget: STRICTNESS_TRIGGER_BUDGETS[input.strictness],
  }, null, 2);
}

/** Merge one interim Fact_Request into task diagnosticJson without disturbing pi_metadata or failure details. */
// eslint-disable-next-line @typescript-eslint/max-params
export function mergePolicyFactRequestIntoDiagnostic(
  diagnosticJson: string | null,
  output: Extract<ArtificerPolicyGenerationOutput, { readonly kind: 'unsupported' }>,
  principleId: string,
  now: string = new Date().toISOString(),
): string {
  let parsed: unknown = {};
  if (diagnosticJson !== null && diagnosticJson.trim() !== '') {
    try { parsed = JSON.parse(diagnosticJson); } catch { parsed = {}; }
  }
  const diagnostic = rec(parsed) ? { ...parsed } : {};
  if (output.reasonCode !== 'fact_unavailable' || output.factRequest === undefined) return JSON.stringify(diagnostic);
  const fingerprint = createHash('sha256')
    .update(`${principleId}
${output.factRequest.observe}
${output.factRequest.why}
${output.factRequest.possibleSource}`)
    .digest('hex')
    .slice(0, 24);
  const existingRaw = Object.hasOwn(diagnostic, 'policy_fact_requests') ? diagnostic.policy_fact_requests : [];
  const existing = Array.isArray(existingRaw) ? existingRaw.filter(rec).map((entry) => ({ ...entry })) : [];
  const index = existing.findIndex((entry) => entry.fingerprint === fingerprint);
  if (index >= 0) {
    const current = existing[index];
    if (current !== undefined) {
      const count = typeof current.requestCount === 'number' && Number.isSafeInteger(current.requestCount) && current.requestCount >= 1 ? current.requestCount : 1;
      existing[index] = { ...current, requestCount: count + 1 };
    }
  } else {
    existing.push({
      fingerprint,
      principleId,
      ruleId: null,
      observe: output.factRequest.observe,
      why: output.factRequest.why,
      possibleSource: output.factRequest.possibleSource,
      createdAt: now,
      requestCount: 1,
    });
  }
  diagnostic.policy_fact_requests = existing;
  return JSON.stringify(diagnostic);
}


/** Compact terminal reason for a draft that still fails after the fixed revision budget. */
export function generationFailureSummary(assessment: DraftAssessment): string {
  return assessment.failures.map((failure) => `${failure.kind}:${failure.summary}`).join('; ');
}

export function revisionReportText(assessment: DraftAssessment, strictness: WorkspaceStrictness, previousPolicy?: unknown): string {
  // Keep the persisted attempt intact. Only the retry prompt already includes these exact rows in test.results.
  const failedRows = assessment.test?.results.filter((row) => !row.pass);
  const failures = assessment.failures.map((failure) =>
    failure.kind === 'test' && failedRows !== undefined && failedRows.length > 0 && isDeepStrictEqual(failure.details, failedRows)
      ? { kind: failure.kind, summary: failure.summary }
      : failure);
  return `

<pd_generation_report>
${JSON.stringify({ strictness, triggerBudget: STRICTNESS_TRIGGER_BUDGETS[strictness], failures, warnings: assessment.warnings, test: assessment.test, matrixFailures: assessment.matrixFailures, replay: assessment.replay, triggerSyntaxCheatSheet: TRIGGER_SYNTAX_CHEAT_SHEET, ...previousPolicyReport(previousPolicy) }, null, 2)}
</pd_generation_report>`;
}

export function overrideSourceCaseFacts(policy: RulePolicyV2, sourceCase: PolicyTestCase): RulePolicyV2 {
  let replaced = false;
  const tests = policy.tests.map((test) => {
    if (test.origin !== 'source') return test;
    replaced = true;
    return { ...test, facts: sourceCase.facts };
  });
  return { ...policy, tests: replaced ? tests : [sourceCase, ...tests] };
}

export async function assessPolicyDraft(input: {
  readonly rawPolicy: unknown;
  readonly evidenceProvider: PolicyGenerationEvidenceProvider;
  readonly evidenceRefs: readonly string[];
  readonly strictness: WorkspaceStrictness;
  readonly env: Omit<PolicyEnv, 'ruleId'>;
}): Promise<DraftAssessment> {
  const rawPolicy = rec(input.rawPolicy)
    ? { ...input.rawPolicy, suggestedEnforcement: { ...GENERATED_POLICY_ENFORCEMENT } }
    : input.rawPolicy;
  const validated = validateRulePolicyV2(rawPolicy);
  if (!validated.ok) return { ok: false, failures: [{ kind: 'validation', summary: validated.errors.map((error) => `${error.path}: ${error.message}`).join('; '), details: validated.errors }], warnings: [] };
  const provisionalRuleId = `policy_${createHash('sha256').update(`${validated.policy.principleId}:draft`).digest('hex').slice(0, 16)}`;
  const env: PolicyEnv = { ...input.env, ruleId: provisionalRuleId };
  let evidence: PolicyGenerationEvidence;
  try {
    evidence = await input.evidenceProvider.prepare({ policy: validated.policy, evidenceRefs: input.evidenceRefs });
  } catch (error) {
    return { ok: false, failures: [{ kind: 'evidence', summary: error instanceof Error ? error.message : String(error) }], warnings: [] };
  }
  const policy = overrideSourceCaseFacts(validated.policy, evidence.sourceCase);
  const test = runPolicyTests(policy, [], env);
  const testFailures = test.results.filter((result) => !result.pass);
  const enforcementValidation = validatePolicyEnforcement(policy.suggestedEnforcement);
  const enforcement: PolicyEnforcement = enforcementValidation.ok ? enforcementValidation.enforcement : { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };
  const matrixBuild = buildPolicyCaseMatrix(policy, enforcement, evidence.host);
  const matrixFailures = matrixBuild.evaluable
    ? runPolicyCaseMatrix(matrixBuild.cases, env).filter((result) => !result.pass).map((result) => `${result.id}: expected ${result.expected.conclusion}/${result.expected.reason ?? '-'}, got ${result.actual.conclusion}/${result.actual.reason}`)
    : [];
  const replay = simulatePolicyReplay(policy, evidence.sessions, env);
  const failures: DraftFailure[] = [];
  if (testFailures.length > 0) failures.push({ kind: 'test', summary: `${testFailures.length} test case(s) failed`, details: testFailures });
  if (matrixFailures.length > 0) failures.push({ kind: 'matrix', summary: `${matrixFailures.length} fixed matrix case(s) failed`, details: matrixFailures });
  if (!matrixBuild.evaluable) failures.push({ kind: 'matrix', summary: matrixBuild.reason, details: matrixBuild.kind });
  if (!replay.sourceCaseTriggered) failures.push({ kind: 'source_case', summary: `source case did not trigger; missing facts: ${replay.sourceCaseMissingFactIds.join(',') || '(none)'}` });
  const budget = STRICTNESS_TRIGGER_BUDGETS[input.strictness];
  const warnings: GenerationEvidenceWarning[] = [];
  const budgetGate = assessJudgementTriggerBudget(replay, input.strictness, budget);
  if (budgetGate.kind === 'sample_insufficient') {
    warnings.push({ kind: 'sample_insufficient', summary: budgetGate.summary, sampleSize: budgetGate.sampleSize });
  } else if (budgetGate.kind === 'over_budget') {
    failures.push({ kind: 'trigger_budget', summary: budgetGate.summary });
  }
  return { ok: failures.length === 0, policy, failures, warnings, test, matrixFailures, replay, host: evidence.host };
}

export function policyArtifactContent(input: {
  readonly policy: RulePolicyV2;
  readonly versionSequence: number;
  readonly ruleLineageId: string;
  readonly inputContract: unknown;
  readonly generationReport: GenerationReport;
}): ArtificerPolicyArtifactContent {
  const ruleId = `policy_${createHash('sha256').update(`${input.policy.principleId}:${input.versionSequence}`).digest('hex').slice(0, 16)}`;
  return {
    ruleId,
    ruleLineageId: input.ruleLineageId,
    rulePolicy: input.policy,
    factCatalogVersion: FACT_CATALOG_VERSION,
    actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
    meta: { ruleId, versionSequence: input.versionSequence, ruleLineageId: input.ruleLineageId },
    inputContract: input.inputContract ?? null,
    generationReport: input.generationReport,
  };
}

/**
 * Assemble the *native* Artificer prompt from a verified Scribe design and
 * genuine source replay, with no Owner ExamplePack prerequisite. Nothing
 * in this preparatory step invokes a model or publishes a policy. The source
 * case is generation context, never the independent grade.
 */
export async function preparePrivateSourceArtificerRequest(input:
  Parameters<typeof readVerifiedSourcePrivateScribeDesign>[0] & {
    readonly policyEvidence: Pick<PolicyGenerationEvidenceProvider, 'prepareSource'>;
    readonly strictness: WorkspaceStrictness;
    readonly hostSemanticContext?: ArtificerHostSemanticContext;
  }): Promise<
    | { readonly status: 'waiting'; readonly reason: 'private_scribe_unavailable' | 'source_case_unavailable' | 'private_scribe_changed' }
    | { readonly status: 'prepared'; readonly designDigest: string; readonly systemPrompt: string; readonly message: string;
        readonly usesIndependentGrade: false }
  > {
  const initial = readVerifiedSourcePrivateScribeDesign(input);
  if (!initial) return { status: 'waiting', reason: 'private_scribe_unavailable' };
  // The ordinary provider matches by tool-call ID. A machine must not guess
  // the first ID when this single relation contains several possible sources.
  if (initial.evidenceRefs.filter(ref => /^tool_call:\d+$/.test(ref)).length !== 1) {
    return { status: 'waiting', reason: 'source_case_unavailable' };
  }
  let sourceEvidence: PolicyGenerationSourceEvidence;
  try { sourceEvidence = await input.policyEvidence.prepareSource({ evidenceRefs: initial.evidenceRefs }); }
  catch { return { status: 'waiting', reason: 'source_case_unavailable' }; }
  const current = readVerifiedSourcePrivateScribeDesign(input);
  if (!current || current.designDigest !== initial.designDigest || current.fact.sourceDigest !== initial.fact.sourceDigest) {
    return { status: 'waiting', reason: 'private_scribe_changed' };
  }
  return {
    status: 'prepared', designDigest: current.designDigest, systemPrompt: renderArtificerPolicyPrompt(),
    message: buildPolicyGenerationInputPayload({
      principle: current.output.principleDraft,
      intentContract: current.output.intentContract,
      sourcePainSummary: 'A source-linked behavior has been verified in the original diagnosis.',
      sourceCase: sourceEvidence.sourceCase,
      strictness: input.strictness,
      ...(input.hostSemanticContext === undefined ? {} : { hostSemanticContext: input.hostSemanticContext }),
    }),
    usesIndependentGrade: false,
  };
}
