/**
 * RulePolicy Test_Runner and fixed evaluator case matrix (Requirement 14.1; design.md §15).
 *
 * Artifact cases are trigger-expression tests: missing facts stay unknown and only
 * `exprResult === 'true'` is compared with the case expectation. They deliberately do
 * not invent write targets or Mode_Store state. The fixed matrix, by contrast, builds
 * concrete RuleHostInput/ModeStateFact inputs and exercises evaluator branches that are
 * independent of any one rule's wording. Pure, no I/O.
 */
import type { ModeStateFact } from '../rule-context-v2.js';
import type { RuleHostInput } from '../rule-host-contracts.js';
import { evaluatePolicy, evaluateTurnEndPolicy, type PolicyEnv, type TurnEndEvaluationState } from './policy-evaluator.js';
import { MODE_DECLARATION_EXEMPT_PREFIX } from './mode-declaration.js';
import { evaluateExpression, type ExprFacts, type ExprResult } from './rule-expression.js';
import {
  foldPolicyPrefixes,
  type PolicyEnforcement,
  type PolicyTestCase,
  type PolicyTestExpect,
  type PolicyTestOrigin,
  type RulePolicyV2,
} from './rule-policy.js';

export interface PolicyTestCaseResult {
  readonly id: string;
  readonly origin: PolicyTestOrigin;
  readonly expected: PolicyTestExpect;
  readonly actual: ExprResult;
  readonly pass: boolean;
  readonly unknownFactIds: readonly string[];
  /** Present only when the case expects a trigger its own facts make impossible in production. */
  readonly inapplicableInProduction?: true;
}

export interface PolicyTestReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly PolicyTestCaseResult[];
}

/**
 * Production applicability witness for a test case: production checks `appliesTo`
 * before evaluating the trigger (`action_kind_not_applicable`), so a case whose
 * facts prove `action.kind` outside `appliesTo` can never trigger in production
 * regardless of what the expression says about the bare facts. Only a concrete
 * string kind proves anything; an absent/unknown/structured kind stays undecided.
 */
export function testCaseKindProvenOutsideAppliesTo(policy: RulePolicyV2, facts: ExprFacts): boolean {
  const kind = (facts as Record<string, unknown>)['action.kind'];
  return typeof kind === 'string' && kind.length > 0 && !(policy.appliesTo as readonly string[]).includes(kind);
}

function oneTest(policy: RulePolicyV2, test: PolicyTestCase, env: PolicyEnv): PolicyTestCaseResult {
  const evaluation = evaluateExpression(foldPolicyPrefixes(policy, env.platform).trigger, test.facts);
  const inapplicable = test.expect === 'trigger' && testCaseKindProvenOutsideAppliesTo(policy, test.facts);
  return {
    id: test.id,
    origin: test.origin,
    expected: test.expect,
    actual: evaluation.result,
    pass: !inapplicable && (evaluation.result === 'true') === (test.expect === 'trigger'),
    unknownFactIds: evaluation.trace.unknownFacts.map((fact) => fact.id),
    ...(inapplicable ? { inapplicableInProduction: true as const } : {}),
  };
}

/**
 * Action kinds the fixed matrix can judge: the matrix constructs concrete RuleHostInput
 * actions, and production RuleHost evaluation admits only these canonical kinds. A rule
 * whose `appliesTo` contains nothing else is NOT evaluable — every fixed case would be
 * answered `action_kind_not_applicable`, a vacuous pass that no honest gate may rely on.
 */
export const MATRIX_EVALUABLE_KINDS: readonly string[] = ['write', 'execute', 'agent', 'turn_end'];

/**
 * The first `appliesTo` entry the fixed matrix cannot judge, or null when it can
 * judge all of them. Exported so generation, refinement and activation admission
 * reject communicate-only rules with one shared, named reason.
 */
export function policyKindNotEvaluableOf(policy: RulePolicyV2): string | null {
  const kind = policy.appliesTo.find((entry) => !MATRIX_EVALUABLE_KINDS.includes(entry));
  return kind ?? null;
}

/**
 * Run artifact tests plus caller-supplied permanent cases. `env` is part of the
 * design-time signature; the expression itself is platform-independent after the
 * policy's path prefixes are folded, so the current implementation needs no other
 * environment field.
 */
export function runPolicyTests(
  policy: RulePolicyV2,
  extraCases: readonly PolicyTestCase[],
  _env: PolicyEnv,
): PolicyTestReport {
  const results = [...policy.tests, ...extraCases].map((test) => oneTest(policy, test, _env));
  const passed = results.filter((result) => result.pass).length;
  return { total: results.length, passed, failed: results.length - passed, results };
}

/** Host-owned defaults needed by the matrix. Core does not import host-runtime. */
export interface HostPolicyDefaults {
  /** Built-in plus host-specific exempt prefixes, as policy path keys. */
  readonly exemptPrefixes: readonly string[];
  /** Host capability bit: turn-end pushback delivery exists (OpenClaw only today). */
  readonly hasTurnEndPushback?: boolean;
}

interface MatrixCaseSeed {
  readonly policy: RulePolicyV2;
  readonly facts: ExprFacts;
  readonly modeState: ModeStateFact;
  readonly env: PolicyEnv;
}

interface MatrixCaseCommon extends MatrixCaseSeed {
  readonly id: string;
  readonly behavior: string;
  readonly enforcement: PolicyEnforcement;
  readonly expected: {
    readonly conclusion: 'not_triggered' | 'unknown' | 'satisfied' | 'waived' | 'observe' | 'remind' | 'block' | 'pushback';
    readonly reason?: string;
  };
}

/** One fixed-matrix case is either a tool-action judgement or a turn-end judgement, never both. */
export type MatrixCase = MatrixCaseCommon & (
  | { readonly input: RuleHostInput; readonly turnEnd?: undefined }
  | { readonly turnEnd: TurnEndEvaluationState; readonly input?: undefined }
);

export interface MatrixCaseResult {
  readonly id: string;
  readonly behavior: string;
  readonly pass: boolean;
  readonly expected: MatrixCase['expected'];
  readonly actual: {
    readonly conclusion: MatrixCase['expected']['conclusion'];
    readonly reason: string;
  };
}

/** The one structured result `buildPolicyCaseMatrix` returns for a rule it cannot judge. */
export interface PolicyMatrixNotEvaluable {
  readonly evaluable: false;
  readonly kind: string;
  readonly reason: string;
}

/** Either the fixed case list, or the named refusal for a rule the matrix cannot judge. */
export type PolicyMatrixBuild =
  | { readonly evaluable: true; readonly cases: readonly MatrixCase[] }
  | PolicyMatrixNotEvaluable;

const BASE_TARGET = 'src/matrix-target.ts';
const MODE_FILE = `${MODE_DECLARATION_EXEMPT_PREFIX}matrix.json`;
const NOW = '2026-01-02T00:00:00.000Z';
const BEFORE = '2026-01-01T00:00:00.000Z';
/** Freshness base used in matrix facts: strictly earlier than every reminder/waiver time below. */
const MATRIX_PAST = '2025-12-31T00:00:00.000Z';

function absentModeState(): ModeStateFact {
  return {
    version: 1,
    status: 'absent',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: null,
    waiveHint: null,
    suggestedFile: null,
  };
}

function declaredModeState(over: Partial<ModeStateFact> = {}): ModeStateFact {
  return { ...absentModeState(), status: 'declared', ...over };
}

function matrixInput(over: {
  readonly kind?: RuleHostInput['action']['canonicalKind'];
  readonly targetPaths?: readonly string[];
  readonly recoveryControl?: RuleHostInput['action']['recoveryControl'];
} = {}): RuleHostInput {
  const kind = over.kind ?? 'write';
  const writeShaped = kind === 'write';
  return {
    action: {
      toolName: 'edit',
      normalizedPath: writeShaped ? BASE_TARGET : null,
      paramsSummary: {},
      canonicalKind: kind,
      ...(writeShaped ? { targetPaths: over.targetPaths ?? [BASE_TARGET] } : {}),
      ...(over.recoveryControl === undefined ? {} : { recoveryControl: over.recoveryControl }),
    },
    workspace: { isRiskPath: false },
    session: { sessionId: 'matrix-session' },
    evolution: { epTier: 0 },
    derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
  };
}

function triggeringFacts(policy: RulePolicyV2): ExprFacts {
  const source = policy.tests.find((test) => test.expect === 'trigger');
  return source === undefined ? {} : source.facts;
}

/**
 * The matrix judges obligations against a fixed clock, so a time-valued
 * `freshAfter` must resolve in every case: artifact cases only carry the facts
 * their trigger reads (P-5), so the freshness fact is pinned to `MATRIX_PAST`,
 * strictly earlier than the fixed `BEFORE`/`NOW` reminder and waiver times.
 */
function matrixFacts(policy: RulePolicyV2): ExprFacts {
  const facts = triggeringFacts(policy);
  const { freshAfter } = policy.obligation;
  if (freshAfter === 'session') return facts;
  return { ...facts, [freshAfter]: MATRIX_PAST };
}

function matrixPolicy(policy: RulePolicyV2, trigger: RulePolicyV2['trigger'], scopeEnforce = false): RulePolicyV2 {
  return {
    ...policy,
    trigger,
    obligation: { ...policy.obligation, scope: { enforce: scopeEnforce } },
  };
}

function enforcement(start: PolicyEnforcement['start'], escalateAfterReminders: number | null = null, waiverQuota = 1): PolicyEnforcement {
  return { start, escalateAfterReminders, waiverQuota };
}

function matrixEnv(ruleId: string, effectiveExemptPrefixes: readonly string[] = []): PolicyEnv {
  return { locale: 'en', platform: 'linux', ruleId, effectiveExemptPrefixes, designGateResolution: 'not_approved' };
}

function addCase(cases: MatrixCase[], testCase: MatrixCase): void {
  cases.push(testCase);
}

function satisfiedActs(policy: RulePolicyV2): ModeStateFact['acts'] {
  const acts: Record<string, unknown> = {};
  for (const act of policy.obligation.acts) {
    if (act === 'escalate') continue;
    acts[act] = {
      recordedAt: NOW,
      revision: 1,
      customAnswerIds: policy.obligation.customChecks.filter((check) => check.act === act).map((check) => check.id),
      ...(policy.obligation.requireEvidenceCrossCheck ? { crossCheck: { kind: 'reference', score: 1 } } : {}),
    };
  }
  return acts;
}

function turnEndBase(policy: RulePolicyV2, facts: ExprFacts, env: PolicyEnv): MatrixCaseSeed & { readonly turnEnd: TurnEndEvaluationState } {
  return {
    policy,
    facts,
    modeState: absentModeState(),
    env,
    turnEnd: { success: true, finalAssistantHasToolCall: false, triggeredByPushback: false },
  };
}

function buildTurnEndCases(policy: RulePolicyV2, enforcementDecision: PolicyEnforcement, host: HostPolicyDefaults): readonly MatrixCase[] {
  const facts = matrixFacts(policy);
  const env = matrixEnv('matrix-rule', host.exemptPrefixes);
  const truePolicy = matrixPolicy(policy, { const: true });
  const base = turnEndBase(truePolicy, facts, env);
  const cases: MatrixCase[] = [];
  const states: readonly [string, TurnEndEvaluationState, string][] = [
    ['turn-end-not-success', { success: false, finalAssistantHasToolCall: false, triggeredByPushback: false }, 'agent_end_not_success'],
    ['turn-end-final-tool-call', { success: true, finalAssistantHasToolCall: true, triggeredByPushback: false }, 'final_assistant_has_tool_call'],
    ['turn-end-pushback-triggered', { success: true, finalAssistantHasToolCall: false, triggeredByPushback: true }, 'pushback_triggered_turn'],
  ];
  for (const [id, turnEnd, reason] of states) {
    cases.push({ ...base, id, behavior: 'an inadmissible turn-end state is not evaluated', enforcement: enforcementDecision, turnEnd, expected: { conclusion: 'not_triggered', reason } });
  }
  cases.push({
    ...base,
    id: 'unknown-trigger',
    behavior: 'an unknown turn-end trigger never becomes pushback',
    policy: matrixPolicy(policy, { fact: 'turn.hasWrites' }),
    enforcement: enforcement('pushback', null, 0),
    facts: {},
    expected: { conclusion: 'unknown', reason: 'trigger_unknown' },
  });
  for (const start of ['observe', 'pushback'] as const) {
    cases.push({ ...base, id: `enforcement-${start}`, behavior: `an unmet turn-end obligation uses the ${start} tier`, enforcement: enforcement(start, null, 0), expected: { conclusion: start, reason: 'obligation_unmet' } });
  }
  cases.push({
    ...base,
    id: 'obligation-satisfied',
    behavior: 'a verify registration after the last write satisfies the turn-end obligation',
    enforcement: enforcementDecision,
    modeState: declaredModeState({ acts: satisfiedActs(policy) }),
    env: { ...env, designGateResolution: 'approved' },
    expected: { conclusion: 'satisfied', reason: 'obligation_satisfied' },
  });
  cases.push({
    ...base,
    id: 'waiver-active',
    behavior: 'a fresh waiver waives a turn-end judgement',
    enforcement: enforcementDecision,
    modeState: declaredModeState({ waiversByRule: { 'matrix-rule': [NOW] } }),
    expected: { conclusion: 'waived', reason: 'waived' },
  });
  return cases;
}

/**
 * Build the fixed, rule-independent evaluator matrix. A triggering artifact case
 * supplies the base facts; the variations cover the evaluator branches listed in
 * design.md §15 rather than duplicating artifact-specific tests. The judged action
 * kind is derived from `appliesTo` — a rule that never applies to writes skips the
 * write-specific cases instead of failing them on `action_kind_not_applicable`.
 */
export function buildPolicyCaseMatrix(policy: RulePolicyV2, enforcementDecision: PolicyEnforcement, host: HostPolicyDefaults): PolicyMatrixBuild {
  // communicate and other future kinds are in the schema vocabulary but production RuleHost
  // evaluation never admits them; the matrix cannot construct a judgeable input, so returning
  // cases would hand every gate a vacuous pass (every case would read action_kind_not_applicable).
  const notEvaluableKind = policyKindNotEvaluableOf(policy);
  if (notEvaluableKind !== null) {
    return {
      evaluable: false,
      kind: notEvaluableKind,
      reason: `policy_kind_not_evaluable:${notEvaluableKind} — canonical kind is admitted to the schema/replay vocabulary but no RuleHost input can carry it, so the fixed matrix has nothing to judge`,
    };
  }
  if (policy.appliesTo.includes('turn_end')) {
    if (policy.appliesTo.length !== 1) {
      return { evaluable: false, kind: 'turn_end', reason: 'policy_kind_not_evaluable:turn_end mixed with tool action kinds — the fixed matrix cannot judge both evaluation-point families in one policy' };
    }
    if (enforcementDecision.start === 'pushback' && host.hasTurnEndPushback !== true) {
      return { evaluable: false, kind: 'turn_end', reason: 'host_capability_unavailable:hasTurnEndPushback — pushback is only available on a host with turn-end pushback delivery' };
    }
    return { evaluable: true, cases: buildTurnEndCases(policy, enforcementDecision, host) };
  }
  const facts = matrixFacts(policy);
  const kind = policy.appliesTo.includes('write') ? 'write' : policy.appliesTo[0] as 'write' | 'execute' | 'agent';
  const absent = absentModeState();
  const cases: MatrixCase[] = [];
  const env = matrixEnv('matrix-rule', host.exemptPrefixes);
  const truePolicy = matrixPolicy(policy, { const: true });
  const falseScopedPolicy = matrixPolicy(policy, { const: false }, true);
  const trueScopedPolicy = matrixPolicy(policy, { const: true }, true);
  const base = {
    policy: truePolicy,
    facts,
    modeState: absent,
    input: matrixInput({ kind }),
    env,
  };

  addCase(cases, {
    ...base,
    id: 'recovery-control',
    behavior: 'a recovery control is never judged',
    enforcement: enforcementDecision,
    input: matrixInput({ kind, recoveryControl: 'mode_declare' }),
    expected: { conclusion: 'not_triggered', reason: 'recovery_control' },
  });
  if (kind === 'write') {
    addCase(cases, {
      ...base,
      id: 'mode-file-exempt',
      behavior: 'a .principles/modes write is exempt by the host defaults',
      enforcement: enforcementDecision,
      input: matrixInput({ targetPaths: [MODE_FILE] }),
      expected: { conclusion: 'not_triggered', reason: 'exempt' },
    });
    addCase(cases, {
      ...base,
      id: 'target-unproven',
      behavior: 'an unproven write target is unknown and never enforced',
      enforcement: enforcementDecision,
      input: (() => {
        const input = matrixInput();
        const { targetPaths: _targets, ...action } = input.action;
        return { ...input, action };
      })(),
      expected: { conclusion: 'unknown', reason: 'target_unproven' },
    });
  }
  addCase(cases, {
    ...base,
    id: 'unknown-trigger',
    behavior: 'an unknown trigger never becomes remind or block',
    policy: matrixPolicy(policy, { fact: 'session.writeTargets' }),
    enforcement: enforcement('block'),
    facts: {},
    expected: { conclusion: 'unknown', reason: 'trigger_unknown' },
  });

  for (const start of ['observe', 'remind', 'block'] as const) {
    addCase(cases, {
      ...base,
      id: `enforcement-${start}`,
      behavior: `an unmet obligation uses the ${start} tier`,
      enforcement: enforcement(start),
      expected: { conclusion: start, reason: 'obligation_unmet' },
    });
  }

  addCase(cases, {
    ...base,
    id: 'reminder-below-escalation',
    behavior: 'reminder escalation stays remind below the threshold',
    enforcement: enforcement('remind', 2),
    modeState: declaredModeState({ remindersByRule: { 'matrix-rule': [NOW] } }),
    expected: { conclusion: 'remind', reason: 'obligation_unmet' },
  });
  addCase(cases, {
    ...base,
    id: 'reminder-at-escalation',
    behavior: 'reminder escalation becomes block at the threshold',
    enforcement: enforcement('remind', 2),
    modeState: declaredModeState({ remindersByRule: { 'matrix-rule': [BEFORE, NOW] } }),
    expected: { conclusion: 'block', reason: 'obligation_unmet' },
  });
  addCase(cases, {
    ...base,
    id: 'waiver-active',
    behavior: 'a fresh waiver waives this judgement',
    enforcement: enforcementDecision,
    modeState: declaredModeState({ waiversByRule: { 'matrix-rule': [NOW] } }),
    expected: { conclusion: 'waived', reason: 'waived' },
  });
  addCase(cases, {
    ...base,
    id: 'waiver-stale-freshness',
    behavior: 'a waiver at or before the freshness base no longer waives',
    policy: matrixPolicy({ ...policy, obligation: { ...policy.obligation, freshAfter: 'session.lastWriteAt' } }, { const: true }),
    enforcement: enforcementDecision,
    facts: { ...facts, 'session.lastWriteAt': NOW },
    modeState: declaredModeState({ waiversByRule: { 'matrix-rule': [NOW] } }),
    expected: { conclusion: enforcementDecision.start, reason: 'obligation_unmet' },
  });
  addCase(cases, {
    ...base,
    id: 'freshness-unknown',
    behavior: 'an unavailable time-valued freshness base is unknown',
    policy: matrixPolicy({ ...policy, obligation: { ...policy.obligation, freshAfter: 'session.lastWriteAt' } }, { const: true }),
    enforcement: enforcementDecision,
    facts: { ...facts, 'session.lastWriteAt': { unknown: true, reason: 'read_failed' } },
    expected: { conclusion: 'unknown', reason: 'freshness_unknown' },
  });

  const scopeState = declaredModeState({ scopePaths: ['src/'], scopeRevision: 1 });
  if (kind === 'write') {
    addCase(cases, {
      ...base,
      id: 'scope-inside',
      behavior: 'a write inside the declared scope does not scope-drift',
      policy: trueScopedPolicy,
      enforcement: enforcementDecision,
      modeState: scopeState,
      expected: { conclusion: enforcementDecision.start, reason: 'obligation_unmet' },
    });
    addCase(cases, {
      ...base,
      id: 'scope-outside-trigger-false',
      behavior: 'scope drift is enforced even when the trigger expression is false',
      policy: falseScopedPolicy,
      enforcement: enforcementDecision,
      input: matrixInput({ targetPaths: ['docs/outside.md'] }),
      facts: {},
      modeState: scopeState,
      expected: { conclusion: enforcementDecision.start, reason: 'scope_drift' },
    });
  }

  return { evaluable: true, cases };
}

/** Evaluate the matrix. The caller supplies the same env used for the policy under review. */
export function runPolicyCaseMatrix(cases: readonly MatrixCase[], env: PolicyEnv = matrixEnv('matrix-rule')): readonly MatrixCaseResult[] {
  return cases.map((testCase) => {
    const common = {
      policy: testCase.policy,
      enforcement: testCase.enforcement,
      facts: testCase.facts,
      modeState: testCase.modeState,
      env: { ...env, ...testCase.env },
    };
    const evaluation = testCase.turnEnd === undefined
      ? evaluatePolicy({ ...common, input: testCase.input })
      : evaluateTurnEndPolicy({ ...common, turn: testCase.turnEnd });
    const reasonPass = testCase.expected.reason === undefined || evaluation.reason === testCase.expected.reason;
    return {
      id: testCase.id,
      behavior: testCase.behavior,
      pass: evaluation.conclusion === testCase.expected.conclusion && reasonPass,
      expected: testCase.expected,
      actual: { conclusion: evaluation.conclusion, reason: evaluation.reason },
    };
  });
}

// ─── Owner label case generation (Requirement 13.5; design.md §14) ───────────

/**
 * The test case a Policy_Label generates. Facts pass through exactly as the caller
 * supply them: fidelity means the case exercises the same situation the labeler
 * looked at — the decision snapshot for correct_block/false_positive, the
 * trajectory-rebuilt facts for missed — with nothing added, dropped or invented
 * here. Callers own the filtering to expression-referenced facts and the byte
 * budget; the store enforces both on write.
 */
export type PolicyLabelCaseExpectation = 'trigger' | 'no_trigger';

export interface PolicyLabelCaseSpec {
  readonly expect: PolicyLabelCaseExpectation;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly description: string;
}

/**
 * Maps a label to the case expectation it implies. `correct_block` and `missed`
 * expect the trigger expression to fire; `false_positive` expects it not to.
 * Registration-only labels (`substantive`, `perfunctory`, `unclear`) generate no
 * case and return null.
 */
export function policyLabelCaseExpectation(label: string): PolicyLabelCaseExpectation | null {
  if (label === 'correct_block' || label === 'missed') return 'trigger';
  if (label === 'false_positive') return 'no_trigger';
  return null;
}

/**
 * Builds the case spec for one label, or null when the label is registration-only.
 * `target` identifies what was labeled so the case stays traceable to its origin.
 */
export function buildPolicyLabelCase(args: {
  readonly label: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly target:
    | { readonly kind: 'decision'; readonly decisionId: string }
    | { readonly kind: 'session'; readonly sessionId: string; readonly toolCallId: string | number };
}): PolicyLabelCaseSpec | null {
  const expect = policyLabelCaseExpectation(args.label);
  if (expect === null) return null;
  const description = args.target.kind === 'decision'
    ? `Owner label '${args.label}' on decision ${args.target.decisionId}`
    : `Owner label '${args.label}' on call ${args.target.toolCallId} in session ${args.target.sessionId}`;
  return { expect, facts: args.facts, description };
}
