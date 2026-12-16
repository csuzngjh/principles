/**
 * Worst_Case_Artifact fixture (pipeline-prompt-capacity, task 5.1).
 *
 * A SYNTHETIC, deterministic RulePolicy artifact whose shapes and sizes are
 * calibrated against the measured 225dbc27 candidate (no real Owner text,
 * paths or ids are copied here):
 *
 *   rulePolicy            13,475 chars  (tests 12,371; 6 tests, ~2,062 each;
 *                                        source test 9,565 of which a
 *                                        100-row `history` fact is 8,709)
 *   generationReport      11,912 chars  (attempts 10,158: round 1 holds one
 *                                        `validation` failure with a 4,102-char
 *                                        summary and 76 distinct
 *                                        `{path,message}` details)
 *   inputContract          1,301 chars  (intentContract 874)
 *   generationReport.final 1,664 chars
 *
 * `buildWorstCaseArtifact({ policySizeBudgetChars })` returns a VALID artifact
 * (passes `validateRulePolicyArtifactContent`) whose serialized `rulePolicy`
 * is exactly `policySizeBudgetChars` characters long. Padding goes into
 * `action.targets` path lists of the non-source tests (each entry is a string
 * of at most `RULE_POLICY_LIMITS.factPathMax` characters, at most
 * `RULE_POLICY_LIMITS.factListMax` entries per list), so every schema limit
 * is respected.
 */
import { RULE_POLICY_LIMITS } from '../../rule-policy/rule-policy.js';
import type { EvaluatorPromptBuilderInput } from '../../evaluator-prompt-builder.js';
import type { FormationContext } from '../../formation-context.js';
import { extractIntentContract } from '../../intent-contract.js';

type Json = Record<string, unknown>;

/** Per-test size at which a 30-test rule reaches ~62,000 chars (Requirement 7.3). */
const TARGET_CHARS_PER_TEST = 2_100;
/**
 * Smallest `policySizeBudgetChars` that yields the schema maximum of 30 tests
 * (30 x 2,100 = 63,000). Everything in the evaluator prompt that scales with
 * the test count (per-test result rows, rule card) is at its maximum from here.
 */
export const WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS = RULE_POLICY_LIMITS.testsMax * TARGET_CHARS_PER_TEST;
const SOURCE_HISTORY_ROWS = RULE_POLICY_LIMITS.historyRowsMax;
const SOURCE_TEST_ID = 'source_case';

/** The 225dbc27 generationReport.attempts shape: one failing round with this many distinct details. */
const DETAILS_PER_FAILURE = 76;
const WORST_CASE_ROUNDS = 3;
const WORST_CASE_SUMMARY_CHARS = 4_100;
const RECORDED_SUMMARY_CHARS = 4_102;

const BASE_PAD_ENTRY_CHARS = RULE_POLICY_LIMITS.factPathMax;
/** `"<500 chars>",` — one list entry inside an already non-empty array. */
const PAD_ENTRY_COST = BASE_PAD_ENTRY_CHARS + 3;

export type WorstCaseProfile = 'worst_case' | 'recorded_225dbc27';

export interface WorstCaseArtifactOptions {
  /** Exact serialized length (`JSON.stringify(rulePolicy).length`) of the produced rulePolicy. */
  readonly policySizeBudgetChars: number;
  /**
   * `worst_case` (default): 3 rounds, each with one failure carrying 76 distinct details and a ~4,100-char
   * summary, and as many tests as the budget needs (6..30).
   * `recorded_225dbc27`: the recorded shape — 6 tests, 2 attempts (round 1 as above, round 2 two tiny failures).
   */
  readonly profile?: WorstCaseProfile;
}

/** Deterministic text over [a-z0-9/_-] (never needs JSON escaping), exactly `length` chars. */
function synthText(seed: string, length: number): string {
  let out = '';
  let counter = 0;
  while (out.length < length) {
    out += `${seed}-${(counter * 2654435761 % 4294967296).toString(36)}/`;
    counter += 1;
  }
  return out.slice(0, length);
}

function historyRows(count: number, seed: string): Json[] {
  const kinds = ['read', 'execute', 'other', 'other', 'execute', 'write'] as const;
  const tools = ['read', 'exec', 'browser', 'browser', 'exec', 'write'] as const;
  const outcomes = ['success', 'success', 'success', 'failure', 'failure', 'success'] as const;
  return Array.from({ length: count }, (_, index) => {
    const slot = (index * 7 + seed.length) % kinds.length;
    return {
      kind: kinds[slot],
      tool: tools[slot],
      outcome: outcomes[slot],
      commandClasses: [],
      // A few rows carry one path, like the recorded history.
      targets: index % 11 === 3 ? [`/synthetic/${seed}/file-${index}.txt`] : [],
    };
  });
}

interface PolicyShape {
  readonly policy: Json;
  /** Mutable per-test `action.targets` lists (index = position in `tests`), for padding. */
  readonly targetLists: string[][];
  readonly descriptions: string[];
}

function testCountFor(budget: number, profile: WorstCaseProfile): number {
  if (profile === 'recorded_225dbc27') return 6;
  return Math.min(RULE_POLICY_LIMITS.testsMax, Math.max(6, Math.ceil(budget / TARGET_CHARS_PER_TEST)));
}

function buildPolicyShape(params: { budgetHint: number; profile: WorstCaseProfile }): PolicyShape {
  const count = testCountFor(params.budgetHint, params.profile);
  const origins: ('source' | 'positive' | 'negative')[] = ['source', 'positive', 'positive', 'negative', 'negative'];
  for (let index = origins.length; index < count; index += 1) origins.push(index % 2 === 0 ? 'positive' : 'negative');
  const testIds = origins.map((origin, index) => (index === 0 ? SOURCE_TEST_ID : `${origin}_synthetic_case_${String(index).padStart(2, '0')}`));
  const expects = origins.map((origin) => (origin === 'negative' ? 'no_trigger' as const : 'trigger' as const));
  const descriptions = testIds.map((id) => `Synthetic ${id.replaceAll('_', ' ')} for capacity calibration.`);
  const targetLists: string[][] = testIds.map((_, index) => [`/synthetic/target-${index}`]);
  const tests = (): Json[] => testIds.map((id, index) => {
    const isSource = index === 0;
    const facts: Json = isSource ? {
      'action.kind': 'write',
      'action.tool': 'write',
      'action.targets': targetLists[index],
      'action.commandClasses': { unknown: true, reason: 'host_did_not_provide' },
      'action.bashRisk': 'unknown',
      'action.isSensitivePath': false,
      'session.writeTargets': 3,
      'session.hasWrites': true,
      'session.lastWriteAt': '2026-01-01T00:00:00.000Z',
      'session.toolFailureStreak': 0,
      'session.toolFailureStreakStartAt': { unknown: true, reason: 'no_failure_streak' },
      'session.previousHighImpactAt': { unknown: true, reason: 'command_unparsed' },
      'mode.latestSituationClass': { unknown: true, reason: 'no_declaration' },
      'designGate.resolution': { unknown: true, reason: 'host_has_no_design_gate' },
      history: historyRows(SOURCE_HISTORY_ROWS, 'source'),
    } : {
      'action.kind': index % 3 === 0 ? 'agent' : 'write',
      'action.targets': targetLists[index],
      history: historyRows(1 + (index % 3), id),
    };
    return { id, origin: origins[index], description: descriptions[index], facts, expect: expects[index] };
  });
  const policy: Json = {
    version: 2,
    principleId: 'a1100000-0000-4000-8000-0000000c0de1',
    appliesTo: ['write', 'agent'],
    trigger: {
      or: [
        {
          and: [
            { in: { fact: 'action.kind' }, list: { const: ['write'] } },
            { anyUnder: { fact: 'action.targets' }, prefixes: ['synthetic/'] },
            { cmp: '>=', left: { countHistory: { outcome: ['failure'] }, window: 100 }, right: { const: 3 } },
          ],
        },
        {
          and: [
            { in: { fact: 'action.kind' }, list: { const: ['agent'] } },
            { cmp: '>=', left: { countHistory: { outcome: ['failure'] }, window: 100 }, right: { const: 5 } },
          ],
        },
      ],
    },
    obligation: {
      label: 'investigate before write',
      acts: ['investigate'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Synthetic capacity-calibration rule: investigate before writing after repeated failures.' },
    get tests() { return tests(); },
  };
  return { policy, targetLists, descriptions };
}

function serializedLength(shape: PolicyShape): number {
  return JSON.stringify(shape.policy).length;
}

/**
 * Largest rulePolicy size this fixture can serialize by padding path lists: every non-source test saturates
 * its `action.targets` list with 50 entries of 500 chars on top of the base
 * shape. The schema itself allows more (history rows also carry path lists), but
 * the evaluator prompt ceiling (200,000) is far below this, so the fixture does
 * not need to go further.
 */
export const WORST_CASE_MAX_POLICY_SIZE_CHARS = (() => {
  const base = buildPolicyShape({ budgetHint: Number.MAX_SAFE_INTEGER, profile: 'worst_case' });
  const perTest = (RULE_POLICY_LIMITS.factListMax - 1) * PAD_ENTRY_COST;
  return JSON.stringify(base.policy).length + (RULE_POLICY_LIMITS.testsMax - 1) * perTest;
})();

/** Make `serialize(policy).length === budget` by padding path lists (and, for a 1–2 char remainder, a description). */
function padPolicyShape(shape: PolicyShape, budget: number): void {
  const { factListMax } = RULE_POLICY_LIMITS;
  let deficit = budget - serializedLength(shape);
  if (deficit < 0) {
    throw new RangeError(`policySizeBudgetChars ${budget} is below the minimum fixture size ${budget - deficit}`);
  }
  // Pad every non-source test round-robin so per-test sizes stay even.
  const padTargets = shape.targetLists.slice(1);
  let cursor = 0;
  const nextList = (): string[] => {
    for (let tried = 0; tried < padTargets.length; tried += 1) {
      const list = padTargets[(cursor + tried) % padTargets.length] as string[];
      if (list.length < factListMax) {
        cursor = (cursor + tried + 1) % padTargets.length;
        return list;
      }
    }
    throw new RangeError(`policySizeBudgetChars ${budget} exceeds the fixture maximum ${WORST_CASE_MAX_POLICY_SIZE_CHARS}`);
  };
  while (deficit > PAD_ENTRY_COST) {
    nextList().push(synthText('pad', BASE_PAD_ENTRY_CHARS));
    deficit -= PAD_ENTRY_COST;
  }
  if (deficit >= 3) {
    nextList().push(synthText('pad', deficit - 3));
    deficit = 0;
  }
  if (deficit > 0) shape.descriptions[0] += 'x'.repeat(deficit);
  const actual = serializedLength(shape);
  if (actual !== budget) throw new Error(`fixture sizing bug: expected ${budget} chars, got ${actual}`);
}

function distinctDetails(count: number): Json[] {
  // (testIndex, rowIndex, field) triples: i%5 and i%2 together identify i%10, so all `count` entries are distinct.
  return Array.from({ length: count }, (_, index) => ({
    path: `tests[${1 + Math.floor(index / 10)}].facts.history[${index % 5}].${index % 2 === 0 ? 'commandClasses' : 'targets'}`,
    message: 'is required',
  }));
}

function failureWithDetails(summaryChars: number): Json {
  const details = distinctDetails(DETAILS_PER_FAILURE);
  const joined = details.map((detail) => `${String(detail.path)}: ${String(detail.message)}`).join('; ');
  const summary = joined.length >= summaryChars ? joined.slice(0, summaryChars) : joined + '.'.repeat(summaryChars - joined.length);
  return { kind: 'validation', summary, details };
}

function buildAttempts(profile: WorstCaseProfile): Json[] {
  if (profile === 'recorded_225dbc27') {
    return [
      { round: 1, failures: [failureWithDetails(RECORDED_SUMMARY_CHARS)] },
      {
        round: 2,
        failures: [
          {
            kind: 'test',
            summary: '1 test case(s) failed',
            details: [{ id: SOURCE_TEST_ID, origin: 'source', expected: 'trigger', actual: 'false', pass: false, unknownFactIds: [] }],
          },
          { kind: 'source_case', summary: 'source case did not trigger; missing facts: (none)' },
        ],
      },
    ];
  }
  return Array.from({ length: WORST_CASE_ROUNDS }, (_, index) => ({
    round: index + 1,
    failures: [failureWithDetails(WORST_CASE_SUMMARY_CHARS)],
  }));
}

function buildIntentContract(): Json {
  return {
    ownerIntent: synthText('intent', 60),
    targetBehavior: synthText('target', 76),
    forbiddenBehavior: synthText('forbidden', 51),
    evidenceSource: synthText('evidence', 183),
    validationExpectation: synthText('validation', 93),
    schemaVersion: 2,
    strategicAssessment: { relevance: 'not_applicable', rationale: synthText('rationale', 170), conflictStatus: 'none' },
    corePrincipleRefs: [],
  };
}

const SCRIBE_ARTIFACT_ID = 'pi-art-scribe-synthetic-0000-code_tool_hook-run_scribe-synthetic-0000-code_tool_hook_1';

function buildInputContract(): Json {
  return {
    intentContract: buildIntentContract(),
    sourceScribeArtifactId: synthText('scribe-art', 130),
    sourceEvidenceRefs: ['ev-0001', 'ev-0002', 'ev-0003'],
    hostCapabilities: {
      hasDesignGate: false,
      hasAdvisoryChannel: false,
      hasTurnEndPushback: true,
      exemptPrefixes: Array.from({ length: 5 }, (_, index) => synthText(`px${index}`, 18)),
    },
  };
}

function buildReplay(): Json {
  return {
    sourceCaseTriggered: true,
    sourceCaseMissingFactIds: [],
    sessionsWithApplicableActions: 19,
    sessionsFirstTriggered: 0,
    triggerShare: 0,
    judgementTriggerShare: 0,
    judgementTriggerApplicableJudgements: 166,
    judgementTriggerTriggeredJudgements: 0,
    judgementTriggerExcludedSessions: 1,
    judgementTriggerBasis: 'excluding_source_session',
    judgementTriggerBudgetShare: 0,
    judgementTriggerBudgetApplicableJudgements: 166,
    judgementTriggerBudgetTriggeredJudgements: 0,
    unknownShare: 0.6342857142857142,
    targetUnprovenShare: 0.6342857142857142,
    applicableJudgements: 175,
    unknownJudgements: 111,
    targetUnprovenJudgements: 111,
    simulatedEnforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 },
    simulatedEnforcementSource: 'suggested',
    firstTriggers: [],
    samples: [],
  };
}

/** Valid RulePolicy artifact content whose serialized `rulePolicy` is exactly `policySizeBudgetChars` long. */
export function buildWorstCaseArtifact(options: WorstCaseArtifactOptions): Json {
  const profile = options.profile ?? 'worst_case';
  const budget = options.policySizeBudgetChars;
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new RangeError('policySizeBudgetChars must be a positive integer');
  const shape = buildPolicyShape({ budgetHint: budget, profile });
  padPolicyShape(shape, budget);
  // Materialize once so later mutation of the lists cannot change the artifact.
  const rulePolicy = JSON.parse(JSON.stringify(shape.policy)) as Json;
  const tests = rulePolicy.tests as { id: string; origin: string; expect: string }[];
  const ruleId = 'rule-synthetic-capacity';
  const ruleLineageId = synthText('lineage', 136);
  return {
    ruleId,
    ruleLineageId,
    rulePolicy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId, versionSequence: 2, ruleLineageId },
    inputContract: buildInputContract(),
    generationReport: {
      rounds: profile === 'recorded_225dbc27' ? 1 : WORST_CASE_ROUNDS,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: buildAttempts(profile),
      warnings: [],
      final: {
        test: {
          total: tests.length,
          passed: tests.length,
          failed: 0,
          results: tests.map((test) => ({
            id: test.id,
            origin: test.origin,
            expected: test.expect,
            actual: test.expect === 'trigger' ? 'true' : 'false',
            pass: true,
            unknownFactIds: [],
          })),
        },
        matrixFailures: [],
        replay: buildReplay(),
      },
    },
  };
}

/** The scribe artifact the evaluator reads (sizes follow the recorded ~3,056-char scribe artifact). */
export function buildWorstCaseScribeArtifact(): Json {
  return {
    sourcePhilosopherArtifactId: synthText('philosopher-art', 140),
    principleDraft: {
      title: synthText('title', 33),
      statement: synthText('statement', 198),
      rationale: synthText('rationale', 308),
      applicability: [synthText('applies-a', 58), synthText('applies-b', 58)],
      antiPatterns: Array.from({ length: 4 }, (_, index) => synthText(`anti${index}`, 38)),
      confidence: 0.72,
    },
    sourceTrace: { dreamerArtifactId: synthText('dreamer-art', 132), philosopherArtifactId: synthText('philosopher-art', 140) },
    risks: Array.from({ length: 5 }, (_, index) => synthText(`risk${index}`, 55)),
    generatedAt: '2026-01-01T00:00:00.000Z',
    intentContract: buildIntentContract(),
    executionConditions: { version: 1, requiredFacts: [] },
    taskId: synthText('scribe-task', 58),
    identityResolution: {
      candidateId: 'a1100000-0000-4000-8000-0000000c0de2',
      basis: 'derived_candidate',
      principleId: 'a1100000-0000-4000-8000-0000000c0de1',
      bindingRevision: 1,
      decisionId: 'a1100000-0000-4000-8000-0000000c0de3',
    },
  };
}

/** Bounded formation evidence at its FORMATION_TOTAL_MAX_CHARS-class size: 5 proposals with 400-char fields. */
export function buildWorstCaseFormationContext(): FormationContext {
  return {
    version: 'formation-context.v1',
    dreamerProposals: Array.from({ length: 5 }, (_, index) => ({
      candidateIndex: index,
      priorityRank: index + 1,
      badDecision: synthText(`bad${index}`, 350),
      betterDecision: synthText(`better${index}`, 350),
      rationale: synthText(`why${index}`, 350),
      confidence: 0.5,
      riskLevel: 'medium',
      strategicPerspective: null,
    })),
    dreamerContextRefs: [],
    provenance: {
      sourceDreamerArtifactId: synthText('dreamer-art', 132),
      sourceDreamerTaskId: synthText('dreamer-task', 58),
      sourceDiagnosisArtifactId: null,
      sourceDiagnosisTaskId: null,
      sourcePainId: null,
      lineageArtifactIds: [],
    },
    truncationNotes: [],
  };
}

/** Other evaluator inputs a real run passes, with every optional bounded block present at (near) its bound. */
export interface WorstCaseEvaluatorInputOptions {
  /** Include the bounded formation-evidence block (default true). */
  readonly formationContext?: boolean;
  /** Include a retry's validator feedback at its bound: 10 errors x 500 chars (default true). */
  readonly priorValidatorErrors?: boolean;
  /**
   * Include the repair round's `previousEvaluation` at its bound (default true). A REPAIR round is the
   * worst case: it carries everything a first round does plus the prior evaluation.
   */
  readonly previousEvaluation?: boolean;
  /**
   * worst_case (default): 64 tool kinds and a 3x OpenClaw catalog. ecorded: the 12 kinds and 20-name catalog
   * the recorded 225dbc27 control run used (only the recorded-shape control tests pass it).
   */
  readonly hostTools?: 'worst_case' | 'recorded';
  /** Override the number of prior requirements (default WORST_CASE_PREVIOUS_REQUIREMENTS); used to measure the ledger margin. */
  readonly previousRequirementCount?: number;
}

/**
 * previousEvaluation caps, as enforced by `EvaluatorRunner.resolvePreviousEvaluation`
 * (evaluator-runner.ts ~L795-843; the caps are inline literals there, not exported constants):
 *   concerns          toStringArray(ev.concerns, 10)         -> <= 10 entries x <= 500 chars
 *   requiredChanges   toStringArray(ev.requiredChanges, 10)  -> <= 10 fresh requirements x <= 500 chars
 *   repairSummary     implementationSummary.slice(0, 800)    -> <= 800 chars
 *
 * Carried requirements come from the prior round's `requirementLedger`, which the evaluator output
 * validator (evaluator-output.ts ~L722-790) forces to be a verbatim echo of the INPUT requirements
 * (every expected id exactly once, statement verbatim, no unexpected ids). So a carried statement is
 * itself an earlier fresh statement (<= 500 chars) and the ledger never grows beyond the earlier
 * rounds' requirements. Repair iterations stop at 2 (`priorRepairIteration >= 2`, ~L2404), so the
 * largest prompt is repair iteration 2: <= 10 carried (the iteration-1 echo, all still_open) + <= 10
 * fresh = 20 requirements. (Iteration 1 sees <= 10, with no ledger yet.)
 */
export const PREVIOUS_EVALUATION_CAPS = Object.freeze({
  concernsMax: 10,
  requirementsPerRoundMax: 10,
  textMaxChars: 500,
  repairSummaryMaxChars: 800,
  maxRepairIteration: 2,
});
/** Prior requirements in the worst repair round: carried (one earlier round of 10) + fresh (10). */
export const WORST_CASE_PREVIOUS_REQUIREMENTS = PREVIOUS_EVALUATION_CAPS.requirementsPerRoundMax * PREVIOUS_EVALUATION_CAPS.maxRepairIteration;

/**
 * hostToolKinds: `buildArtificerHostSemanticContext` slices the registry to MAX_PROJECTED_HOST_TOOLS = 64
 * (artificer-context.ts L24, not exported) and admits names matching /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.
 * The fixture models 64 entries; names are 24 chars, the longest real OpenClaw tool name
 * (`ref_search_documentation`), not the 128-char pattern maximum (see WORST_CASE_HOST_TOOL_NAME_PATTERN_MAX).
 */
export const WORST_CASE_HOST_TOOL_KINDS = 64;
export const WORST_CASE_HOST_TOOL_NAME_CHARS = 24;
/** Schema maximum for a projected raw tool name; real names are far shorter. Used only by the residual-risk analysis. */
export const WORST_CASE_HOST_TOOL_NAME_PATTERN_MAX = 128;

/**
 * hostToolCatalog is passed through UNCAPPED (evaluator-prompt-builder.ts L722); no bound exists in core.
 * Its only production producer is the OpenClaw worker (openclaw-worker.ts ~L640):
 *   readOnlyTools = READ_ONLY_TOOL_NAMES (27 names), writeTools = write, edit, apply_patch, exec, sessions_spawn (5)
 * = 32 names, a fixed code constant (constants/tools.ts); the Codex worker declares none. The fixture models
 * 3x that catalog: the 32 real names plus 64 synthetic names of the longest real length (24 chars) = 96.
 */
const REAL_READ_ONLY_TOOLS = [
  'read', 'read_file', 'read_many_files', 'image_read',
  'search_file_content', 'grep', 'grep_search', 'list_directory', 'ls', 'glob',
  'lsp_hover', 'lsp_goto_definition', 'lsp_find_references',
  'web_fetch', 'web_search', 'ref_search_documentation', 'ref_read_url',
  'resolve-library-id', 'get-library-docs',
  'memory_recall', 'save_memory', 'todo_read', 'todo_write',
  'ask_user', 'ask_user_question',
  'pd-status', 'report',
] as const;
const REAL_WRITE_TOOLS = ['write', 'edit', 'apply_patch', 'exec', 'sessions_spawn'] as const;
export const WORST_CASE_CATALOG_MULTIPLIER = 3;

function paddedToolName(prefix: string, index: number, length: number): string {
  return `${prefix}${String(index).padStart(3, '0')}_`.padEnd(length, 'x').slice(0, length);
}

function buildHostToolCatalog(): { readOnlyTools: string[]; writeTools: string[] } {
  const extend = (real: readonly string[], prefix: string): string[] => [
    ...real,
    ...Array.from({ length: real.length * (WORST_CASE_CATALOG_MULTIPLIER - 1) }, (_, index) => paddedToolName(prefix, index, WORST_CASE_HOST_TOOL_NAME_CHARS)),
  ];
  return { readOnlyTools: extend(REAL_READ_ONLY_TOOLS, 'ro_'), writeTools: extend(REAL_WRITE_TOOLS, 'wr_') };
}

const HOST_TOOL_KINDS = ['read', 'search', 'write', 'execute', 'agent', 'communicate', 'other'] as const;
const REAL_HOST_TOOL_KINDS: readonly (readonly [string, string])[] = [
  ['read', 'read'], ['glob', 'search'], ['grep', 'search'], ['write', 'write'], ['edit', 'write'], ['apply_patch', 'write'],
  ['exec', 'execute'], ['process', 'execute'], ['sessions_spawn', 'agent'], ['sessions_send', 'communicate'], ['message', 'communicate'], ['browser_act', 'other'],
];

const RECORDED_HOST_TOOL_CATALOG = {
  readOnlyTools: ['read', 'glob', 'grep', 'web_fetch', 'web_search', 'memory_get', 'memory_search', 'sessions_list', 'sessions_history', 'browser_snapshot'],
  writeTools: ['write', 'edit', 'apply_patch', 'exec', 'process', 'sessions_spawn', 'sessions_send', 'message', 'browser_act', 'memory_write'],
};

function buildHostToolKinds(count: number): { rawToolName: string; canonicalKind: string }[] {
  const real = REAL_HOST_TOOL_KINDS.map(([rawToolName, canonicalKind]) => ({ rawToolName, canonicalKind }));
  const extra = Array.from({ length: Math.max(0, count - real.length) }, (_, index) => ({
    rawToolName: paddedToolName('host_tool_', index, WORST_CASE_HOST_TOOL_NAME_CHARS),
    canonicalKind: HOST_TOOL_KINDS[index % HOST_TOOL_KINDS.length] as string,
  }));
  return [...real, ...extra];
}

function buildPreviousEvaluation(requirementCount: number): NonNullable<EvaluatorPromptBuilderInput['previousEvaluation']> {
  const { textMaxChars, concernsMax, repairSummaryMaxChars, maxRepairIteration } = PREVIOUS_EVALUATION_CAPS;
  return {
    decision: 'needs_revision',
    score: 0.55,
    concerns: Array.from({ length: concernsMax }, (_, index) => synthText(`prior-concern-${index}`, textMaxChars)),
    requirements: Array.from({ length: requirementCount }, (_, index) => ({
      id: `req-${index + 1}`,
      statement: synthText(`prior-requirement-${index}`, textMaxChars),
    })),
    repairIteration: maxRepairIteration,
    repairSummary: synthText('repair-summary', repairSummaryMaxChars),
  };
}

/**
 * Everything the evaluator runner passes next to the artificer artifact
 * (evaluator-runner.ts buildEvaluatorPrompt) on a REPAIR round (the worst case): previousEvaluation at
 * its caps, 64 host tool kinds, and a 3x OpenClaw tool catalog.
 */
export function buildWorstCaseEvaluatorInput(
  artificerArtifact: unknown,
  options: WorstCaseEvaluatorInputOptions = {},
): EvaluatorPromptBuilderInput {
  const scribeArtifact = buildWorstCaseScribeArtifact();
  const intentContract = extractIntentContract(scribeArtifact);
  const recordedTools = options.hostTools === 'recorded';
  return {
    taskId: 'evaluator-synthetic-capacity-task',
    contextHash: synthText('ctx', 64),
    sourceArtificerArtifactId: SCRIBE_ARTIFACT_ID.replace('scribe', 'artificer'),
    artificerArtifact,
    scribeArtifact,
    hostToolCatalog: recordedTools ? RECORDED_HOST_TOOL_CATALOG : buildHostToolCatalog(),
    hostToolKinds: buildHostToolKinds(recordedTools ? REAL_HOST_TOOL_KINDS.length : WORST_CASE_HOST_TOOL_KINDS),
    outputLanguage: 'zh-CN',
    ...(options.previousEvaluation !== false
      ? { previousEvaluation: buildPreviousEvaluation(options.previousRequirementCount ?? WORST_CASE_PREVIOUS_REQUIREMENTS) }
      : {}),
    ...(intentContract !== null ? { intentContract } : {}),
    ...(options.formationContext !== false ? { formationContext: buildWorstCaseFormationContext() } : {}),
    ...(options.priorValidatorErrors !== false ? {
      priorValidatorErrors: {
        recordedAt: '2026-01-01T00:00:00.000Z',
        errorCategory: 'output_invalid',
        errors: Array.from({ length: 10 }, (_, index) => synthText(`validator-error-${index}`, 500)),
        sourceAttemptCount: 1,
      },
    } : {}),
  };
}
