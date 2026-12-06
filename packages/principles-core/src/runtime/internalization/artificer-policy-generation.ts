/**
 * RulePolicy Artificer generation contract, P-5 prompt rendering, and deterministic
 * draft assessment (SPEC-PD-RULE-POLICY-001 Requirement 15.1-15.3). Pure: no I/O.
 */
import { createHash } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { COGNITIVE_ACTS, COGNITIVE_ACT_REGISTRY_VERSION } from './rule-policy/cognitive-acts.js';
import { FACT_CATALOG, FACT_CATALOG_VERSION } from './rule-policy/fact-catalog.js';
import { validateRulePolicyV2, validatePolicyEnforcement, type PolicyEnforcement, type PolicyTestCase, type RulePolicyV2 } from './rule-policy/rule-policy.js';
import { runPolicyTests, buildPolicyCaseMatrix, runPolicyCaseMatrix, type HostPolicyDefaults } from './rule-policy/policy-testing.js';
import { simulatePolicyReplay, type ReplayReport, type SessionTimeline } from './rule-policy/policy-replay.js';
import type { PolicyEnv } from './rule-policy/policy-evaluator.js';
import type { WorkspaceStrictnessLevel } from '../config/pd-config-types.js';


export const ArtificerPolicyGenerationOutputSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('policy'),
    policy: Type.Record(Type.String(), Type.Unknown()),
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

export interface FactRequest { readonly observe: string; readonly why: string; readonly possibleSource: string }
export type ArtificerPolicyGenerationOutput =
  | { readonly kind: 'policy'; readonly policy: Record<string, unknown>; readonly rationale: string }
  | { readonly kind: 'unsupported'; readonly reasonCode: 'not_tool_observable' | 'fact_unavailable' | 'intent_unverified'; readonly explanation: string; readonly factRequest?: FactRequest };

export interface PolicyGenerationEvidence {
  readonly sourceCase: PolicyTestCase;
  readonly sessions: readonly SessionTimeline[];
  readonly host: HostPolicyDefaults;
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

export interface GenerationReport {
  readonly rounds: number;
  readonly strictness: WorkspaceStrictness;
  readonly triggerBudget: number;
  readonly attempts: readonly {
    readonly round: number;
    readonly failures: readonly DraftFailure[];
  }[];
  readonly final: {
    readonly test: ReturnType<typeof runPolicyTests>;
    readonly matrixFailures: readonly string[];
    readonly replay: ReplayReport;
  };
}

export interface ArtificerPolicyArtifactContent {
  readonly ruleId: string;
  readonly ruleLineageId: string;
  readonly rulePolicy: RulePolicyV2;
  readonly factCatalogVersion: number;
  readonly actRegistryVersion: number;
  readonly meta: {
    readonly ruleId: string;
    readonly versionSequence: number;
    readonly ruleLineageId: string;
  };
  readonly inputContract: unknown;
  readonly generationReport: GenerationReport;
}

export type ArtificerRunnerOutput =
  | ArtificerPolicyArtifactContent
  | Extract<ArtificerPolicyGenerationOutput, { readonly kind: 'unsupported' }>;

export interface DraftAssessment {
  readonly ok: boolean;
  readonly policy?: RulePolicyV2;
  readonly failures: readonly DraftFailure[];
  readonly test?: ReturnType<typeof runPolicyTests>;
  readonly matrixFailures?: readonly string[];
  readonly replay?: ReplayReport;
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

Cognitive acts (PD maintains their prompts; you only choose which are required):
${renderActs()}
Presets: plan = investigate+scope; decide = clarify+investigate+weigh+anticipate; diagnose = diagnose; accept = verify; consult = escalate.

Standard patterns you may start from (adapt them; do not copy blindly):
- Large change:   appliesTo [write];   trigger session.writeTargets >= N
- Hard to undo:   appliesTo [execute]; trigger action.bashRisk == "dangerous" or action.commandClasses contains vcs_rewrite; freshAfter session.previousHighImpactAt
- Delivering:     appliesTo [execute]; trigger action.commandClasses contains vcs_commit or vcs_publish, and session.hasWrites; freshAfter session.lastWriteAt
- Stuck:          appliesTo [write, execute]; trigger session.toolFailureStreak >= N; freshAfter session.toolFailureStreakStartAt

How to decide:
1. Find the observable moment where the agent should have stopped to think in the source pain. The trigger must be true at that moment (the source case) and false in routine work.
2. Make the trigger as specific as the principle justifies. Narrow it with paths, tools, or command classes only when the principle or the pain points there. Do not narrow it to a single incident's file names.
3. Require only the acts the principle demands. Every extra act adds friction and counts as a defect.
4. Add a custom check only when the pain shows a specific thing the agent missed that a generic act would not reliably surface. Write it as a question the agent must answer, in the Owner's language. At most three.
5. Choose freshAfter so the obligation must be met again when the situation recurs (for example after new failures, or after the last change).
6. Use escalate only when the principle requires an Owner decision.
7. Set scope.enforce only when the acts include scope and the principle is about staying within an agreed scope.
8. Suggest enforcement: observe if you are unsure the trigger is precise; remind with escalateAfterReminders 1 for most rules; block only when the principle is about irreversible or high-risk actions. Suggest waiverQuota 1 unless the principle forbids exceptions. The Owner makes the final choice.
9. messages.why: one or two sentences in the Owner's language, traceable to the principle text. No commands, file paths, code, or claims of approval.
10. Tests: describe the source case (PD fills in its facts); write at least two positive cases (variants that must trigger) and at least two negative cases (routine work that must not trigger), each with only the facts your trigger reads. Make the negatives realistic: the ordinary work this agent does every day.

When you cannot write a faithful rule:
- The principle is about wording, tone, or report format: return unsupported, reasonCode "not_tool_observable".
- The principle needs a fact the catalog does not have: return unsupported, reasonCode "fact_unavailable", and a factRequest describing what to observe, why, and where it might come from.
- The source material does not tell you what the Owner wants: return unsupported, reasonCode "intent_unverified". Do not guess.

Output exactly one JSON object:
{"kind":"policy","policy":{"version":2,"principleId":"...","appliesTo":[...],"trigger":{...},"obligation":{"label":"...","acts":[...],"customChecks":[{"id":"...","act":"...","question":"..."}],"freshAfter":"session","scope":{"enforce":false},"requireEvidenceCrossCheck":false},"suggestedEnforcement":{"start":"remind","escalateAfterReminders":1,"waiverQuota":1},"extraExemptPrefixes":[],"messages":{"why":"..."},"tests":[...]},"rationale":"..."}
or
{"kind":"unsupported","reasonCode":"...","explanation":"...","factRequest":{"observe":"...","why":"...","possibleSource":"..."}}

Revision round (only when PD returns a report):
PD ran your rule. The report lists validation errors, failed tests with the facts used, whether the source case triggered, the replay trigger share against the budget, and sample triggers explained in plain words.
Fix the cause, not the symptom. If the trigger fires too often, find what the over-triggered samples have in common that the source case does not, and exclude that. If the source case does not trigger, find which condition was false or unknown at that moment. Do not delete or weaken tests to make them pass. Return the full revised policy in the same format.`;
}


/** User payload paired with the verbatim P-5 system prompt. Values are data, not prompt text. */
export function buildPolicyGenerationInputPayload(input: {
  readonly principle: unknown;
  readonly intentContract: unknown;
  readonly sourcePainSummary: string;
  readonly sourceCase: PolicyTestCase;
  readonly strictness: WorkspaceStrictness;
}): string {
  return JSON.stringify({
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

export function revisionReportText(assessment: DraftAssessment, strictness: WorkspaceStrictness): string {
  return `\n\n<pd_generation_report>\n${JSON.stringify({ strictness, triggerBudget: STRICTNESS_TRIGGER_BUDGETS[strictness], failures: assessment.failures, test: assessment.test, matrixFailures: assessment.matrixFailures, replay: assessment.replay }, null, 2)}\n</pd_generation_report>`;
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
  const validated = validateRulePolicyV2(input.rawPolicy);
  if (!validated.ok) return { ok: false, failures: [{ kind: 'validation', summary: validated.errors.map((error) => `${error.path}: ${error.message}`).join('; '), details: validated.errors }] };
  const provisionalRuleId = `policy_${createHash('sha256').update(`${validated.policy.principleId}:draft`).digest('hex').slice(0, 16)}`;
  const env: PolicyEnv = { ...input.env, ruleId: provisionalRuleId };
  let evidence: PolicyGenerationEvidence;
  try {
    evidence = await input.evidenceProvider.prepare({ policy: validated.policy, evidenceRefs: input.evidenceRefs });
  } catch (error) {
    return { ok: false, failures: [{ kind: 'evidence', summary: error instanceof Error ? error.message : String(error) }] };
  }
  const policy = overrideSourceCaseFacts(validated.policy, evidence.sourceCase);
  const test = runPolicyTests(policy, [], env);
  const testFailures = test.results.filter((result) => !result.pass);
  const enforcementValidation = validatePolicyEnforcement(policy.suggestedEnforcement);
  const enforcement: PolicyEnforcement = enforcementValidation.ok ? enforcementValidation.enforcement : { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };
  const matrixResults = runPolicyCaseMatrix(buildPolicyCaseMatrix(policy, enforcement, evidence.host), env);
  const matrixFailures = matrixResults.filter((result) => !result.pass).map((result) => `${result.id}: expected ${result.expected.conclusion}/${result.expected.reason ?? '-'}, got ${result.actual.conclusion}/${result.actual.reason}`);
  const replay = simulatePolicyReplay(policy, evidence.sessions, env);
  const failures: DraftFailure[] = [];
  if (testFailures.length > 0) failures.push({ kind: 'test', summary: `${testFailures.length} test case(s) failed`, details: testFailures });
  if (matrixFailures.length > 0) failures.push({ kind: 'matrix', summary: `${matrixFailures.length} fixed matrix case(s) failed`, details: matrixFailures });
  if (!replay.sourceCaseTriggered) failures.push({ kind: 'source_case', summary: `source case did not trigger; missing facts: ${replay.sourceCaseMissingFactIds.join(',') || '(none)'}` });
  const budget = STRICTNESS_TRIGGER_BUDGETS[input.strictness];
  if (replay.triggerShare > budget) failures.push({ kind: 'trigger_budget', summary: `triggerShare ${replay.triggerShare} exceeds ${input.strictness} budget ${budget}` });
  return { ok: failures.length === 0, policy, failures, test, matrixFailures, replay };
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

/** Validate the persisted artifact envelope at recovery/consumer boundaries. */
export function validateArtificerPolicyArtifactContent(value: unknown): { ok: true; content: ArtificerPolicyArtifactContent } | { ok: false; errors: string[] } {
  if (!rec(value)) return { ok: false, errors: ['artifact content must be an object'] };
  const errors: string[] = [];
  const allowed = new Set(['ruleId', 'ruleLineageId', 'rulePolicy', 'factCatalogVersion', 'actRegistryVersion', 'meta', 'inputContract', 'generationReport']);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) errors.push(`unknown fields: ${unknown.join(',')}`);
  if (!text(value.ruleId)) errors.push('ruleId must be a non-empty string');
  if (!text(value.ruleLineageId)) errors.push('ruleLineageId must be a non-empty string');
  if (typeof value.factCatalogVersion !== 'number' || !Number.isSafeInteger(value.factCatalogVersion) || value.factCatalogVersion < 1) errors.push('factCatalogVersion must be a positive integer');
  if (typeof value.actRegistryVersion !== 'number' || !Number.isSafeInteger(value.actRegistryVersion) || value.actRegistryVersion < 1) errors.push('actRegistryVersion must be a positive integer');
  const policy = validateRulePolicyV2(value.rulePolicy);
  if (!policy.ok) errors.push(...policy.errors.map((error) => `rulePolicy.${error.path}: ${error.message}`));
  if (!rec(value.meta) || value.meta.ruleId !== value.ruleId || value.meta.ruleLineageId !== value.ruleLineageId
    || typeof value.meta.versionSequence !== 'number' || !Number.isSafeInteger(value.meta.versionSequence) || value.meta.versionSequence < 1) {
    errors.push('meta must echo ruleId/ruleLineageId and carry a positive integer versionSequence');
  }
  if (!rec(value.generationReport)) errors.push('generationReport must be an object');
  if (errors.length > 0 || !policy.ok) return { ok: false, errors };
  return {
    ok: true,
    content: {
      ruleId: value.ruleId as string,
      ruleLineageId: value.ruleLineageId as string,
      rulePolicy: policy.policy,
      factCatalogVersion: value.factCatalogVersion as number,
      actRegistryVersion: value.actRegistryVersion as number,
      meta: {
        ruleId: value.ruleId as string,
        versionSequence: (value.meta as Record<string, unknown>).versionSequence as number,
        ruleLineageId: value.ruleLineageId as string,
      },
      inputContract: value.inputContract,
      generationReport: value.generationReport as GenerationReport,
    },
  };
}
