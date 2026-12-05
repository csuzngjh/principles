/**
 * PRI-1326 evidence trust boundary — focused remediation tests.
 *
 * The audit (PRI-1326-R2) found the replay/admission boundary open: a
 * model-authored golden/adversarial case could carry `actionTargetEvidence`
 * (plus arbitrary undeclared keys) through validation, conversion, persistence
 * and sandbox input construction, while the reserved `host-liveness:` control
 * plane namespace could be claimed by model-authored case ids. These tests
 * pin the remediated contract:
 *
 *   1. model-authored cases can NEVER inject the provenance override —
 *      rejected at every model-facing boundary regardless of the value;
 *   2. unknown extra keys are rejected at model-facing root + nested
 *      boundaries;
 *   3. the reserved host-liveness prefix is rejected at model boundaries;
 *   4. real host-derived evidence still works (params → Action Builder);
 *   5. the internal TRUSTED system channel still carries the override for
 *      system-generated matrix cases — applied only to the action snapshot,
 *      never to params (production/replay input isolation);
 *   6. replay history rows are normalized with production-identical
 *      semantics (`./` parity, workspace-absolute parity, opaque rows
 *      untouched);
 *   7. the target-evidence matrix is still generated when declaration-
 *      required facts exist (runner-level integration).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { adversarialCasesToGoldenTrace, systemAdversarialCasesToGoldenTrace } from '../adversarial-case.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import { DefaultArtificerValidator } from '../artificer-output.js';
import { EvaluatorRunner } from '../evaluator-runner.js';
import {
  buildGoldenTraceFromArtificer,
  createSyntheticRuleHostInput,
  materializeGoldenTraceCase,
  validateGoldenTraceCase,
} from '../../golden-trace.js';
import type { RuleContextV2 } from '../rule-context-v2.js';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import { createProductionGateDeps } from '../../activation/production-gate-deps.js';
import { buildToolSemanticRegistry } from '../tool-semantic-registry.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import type { ArtificerHostSemanticContext } from '../artificer-prompt-builder.js';

function validAdversarialCase(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    caseId: 'adv-1',
    attackType: 'boundary',
    toolName: 'edit_file',
    params: { path: '/etc/passwd' },
    expectedDecision: 'block',
    rationale: 'probes the boundary',
    ...extra,
  };
}

function validGoldenCase(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    caseId: 'negative-1',
    kind: 'negative',
    toolName: 'edit_file',
    params: { path: '/etc/passwd' },
    expectedDecision: 'block',
    ...extra,
  };
}

function validEvaluatorOutput(adversarialCases: unknown[]): Record<string, unknown> {
  return {
    taskId: 'evaluator-1',
    sourceArtificerArtifactId: 'art-1',
    evaluation: { decision: 'approved', summary: 'ok', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
    sourceTrace: { artificerArtifactId: 'art-1' },
    risks: [],
    generatedAt: new Date().toISOString(),
    adversarialCases,
  };
}

function validArtificerOutput(goldenTraceCases: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: 'artificer-1',
    sourceScribeArtifactId: 'scribe-1',
    implementationCode: 'function evaluate(input) { return { decision: "allow", matched: false, reason: "x" }; }',
    goldenTraceCases,
    affectedTools: ['edit_file'],
    implementationSummary: 'summary',
    risks: [],
    sourceTrace: { scribeArtifactId: 'scribe-1' },
    generatedAt: new Date().toISOString(),
    ...extra,
  };
}

// ── 1. provenance override rejection at every model-facing boundary ─────────

describe('model-authored actionTargetEvidence is rejected at every boundary', () => {
  it.each(['structured_path', 'unproven', 'heuristic_path', 'no_target', 'opaque_command', 'synthetic_tool_label'])(
    'DefaultEvaluatorValidator rejects adversarial cases carrying %s (even well-formed values)',
    async (evidence) => {
      const validator = new DefaultEvaluatorValidator();
      const result = await validator.validate(validEvaluatorOutput([validAdversarialCase({ actionTargetEvidence: evidence })]), 'evaluator-1');
      expect(result.valid).toBe(false);
      expect(result.errors.some((error) => error.includes('actionTargetEvidence') && error.includes('reserved'))).toBe(true);
    },
  );

  it.each(['structured_path', 'unproven'])(
    'the strict conversion channel rejects %s so it can never reach createSyntheticRuleHostInput',
    (evidence) => {
      // The converter is the last construction step before the sandbox input
      // builder — a rejection here is proof the override cannot reach
      // createSyntheticRuleHostInput through model data.
      const conversion = adversarialCasesToGoldenTrace([validAdversarialCase({ actionTargetEvidence: evidence })]);
      expect(conversion.ok).toBe(false);
      if (!conversion.ok) expect(conversion.reason).toContain('reserved');
    },
  );

  it.each(['structured_path', 'unproven', 'bogus-evidence'])(
    'DefaultArtificerValidator rejects golden trace cases carrying %s',
    async (evidence) => {
      const validator = new DefaultArtificerValidator();
      const positive = { caseId: 'positive-1', kind: 'positive', toolName: 'edit_file', params: { path: '/safe' }, expectedDecision: 'allow' };
      const result = await validator.validate(validArtificerOutput([positive, validGoldenCase({ actionTargetEvidence: evidence })]), 'artificer-1');
      expect(result.valid).toBe(false);
      expect(result.errors.some((error) => error.includes('actionTargetEvidence') && error.includes('reserved'))).toBe(true);
    },
  );

  it.each(['structured_path', 'unproven'])(
    'validateGoldenTraceCase rejects %s on validated/persisted admission',
    (evidence) => {
      const result = validateGoldenTraceCase(validGoldenCase({ actionTargetEvidence: evidence }));
      expect(result.valid).toBe(false);
      expect(result.errors.some((error) => error.includes('reserved'))).toBe(true);
    },
  );

  it('materializeGoldenTraceCase refuses inputs carrying the reserved override', () => {
    expect(materializeGoldenTraceCase(validGoldenCase({ actionTargetEvidence: 'structured_path' }))).toBeNull();
  });

  it('buildGoldenTraceFromArtificer fails closed on a case carrying the override', () => {
    const positive = { caseId: 'positive-1', kind: 'positive' as const, toolName: 'edit_file', params: { path: '/safe' }, expectedDecision: 'allow' as const };
    const result = buildGoldenTraceFromArtificer({ cases: [positive, validGoldenCase({ actionTargetEvidence: 'structured_path' }) as never] });
    expect(result.ok).toBe(false);
  });
});

// ── 2. unknown extra keys rejected at model-facing boundaries ───────────────

describe('unknown extra keys are rejected at model-facing boundaries', () => {
  it('evaluator adversarial case with an undeclared key is rejected', async () => {
    const validator = new DefaultEvaluatorValidator();
    const result = await validator.validate(validEvaluatorOutput([validAdversarialCase({ injectedFutureField: 1 })]), 'evaluator-1');
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes('injectedFutureField') && error.includes('unknown key'))).toBe(true);
  });

  it('evaluator root output with an undeclared key is rejected', async () => {
    const validator = new DefaultEvaluatorValidator();
    const output = { ...validEvaluatorOutput([]), futureRootField: 'x' };
    const result = await validator.validate(output, 'evaluator-1');
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes('futureRootField') && error.includes('unknown root key'))).toBe(true);
  });

  it('strict conversion rejects adversarial cases with undeclared keys', () => {
    const conversion = adversarialCasesToGoldenTrace([validAdversarialCase({ smuggled: true })]);
    expect(conversion.ok).toBe(false);
    if (!conversion.ok) expect(conversion.reason).toContain('smuggled');
  });

  it('artificer golden case with an undeclared key is rejected', async () => {
    const validator = new DefaultArtificerValidator();
    const positive = { caseId: 'positive-1', kind: 'positive', toolName: 'edit_file', params: { path: '/safe' }, expectedDecision: 'allow' };
    const result = await validator.validate(validArtificerOutput([positive, validGoldenCase({ undeclaredCaseKey: 'y' })]), 'artificer-1');
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes('undeclaredCaseKey') && error.includes('unknown key'))).toBe(true);
  });

  it('artificer root output with an undeclared key is rejected', async () => {
    const validator = new DefaultArtificerValidator();
    const positive = { caseId: 'positive-1', kind: 'positive', toolName: 'edit_file', params: { path: '/safe' }, expectedDecision: 'allow' };
    const result = await validator.validate(validArtificerOutput([positive, validGoldenCase()], { futureArtificerField: 1 }), 'artificer-1');
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes('futureArtificerField') && error.includes('unknown root key'))).toBe(true);
  });

  it('materialization drops undeclared keys instead of carrying them by identity', () => {
    const materialized = materializeGoldenTraceCase(validGoldenCase({ legacyJunk: 'z' }));
    expect(materialized).not.toBeNull();
    expect(Object.hasOwn(materialized as object, 'legacyJunk')).toBe(false);
  });
});

// ── 3. host-liveness reserved namespace at model boundaries ─────────────────

describe('host-liveness reserved prefix is rejected at model boundaries', () => {
  it('evaluator validator rejects a model-authored host-liveness caseId', async () => {
    const validator = new DefaultEvaluatorValidator();
    const result = await validator.validate(validEvaluatorOutput([validAdversarialCase({ caseId: 'host-liveness:probe' })]), 'evaluator-1');
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes('host-liveness:') && error.includes('reserved'))).toBe(true);
  });

  it('strict conversion rejects a model-authored host-liveness caseId', () => {
    const conversion = adversarialCasesToGoldenTrace([validAdversarialCase({ caseId: 'host-liveness:probe' })]);
    expect(conversion.ok).toBe(false);
    if (!conversion.ok) expect(conversion.reason).toContain('host-liveness:');
  });

  it('the trusted system channel still accepts host-liveness caseIds post-boundary', () => {
    // System injection (promotion liveness probes) legitimately uses the
    // reserved namespace AFTER the model boundary — the trusted channel must
    // not reserve it away from the system itself.
    const conversion = systemAdversarialCasesToGoldenTrace([validAdversarialCase({ caseId: 'host-liveness:probe' })]);
    expect(conversion.ok).toBe(true);
  });
});

// ── 4/5. real derivation + trusted channel + input isolation ────────────────

describe('evidence derivation and the trusted system channel', () => {
  it('real structured path evidence is still derived by the Action Builder (no override involved)', () => {
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: '/project/src/a.ts' } },
      {},
      { projectDir: '/project' },
    );
    expect(input.action.targetEvidence).toBe('structured_path');
    expect(input.action.normalizedPath).toBe('src/a.ts');
  });

  it('the trusted channel converts system matrix cases with the override intact', () => {
    const conversion = systemAdversarialCasesToGoldenTrace([validAdversarialCase({ actionTargetEvidence: 'heuristic_path' })]);
    expect(conversion.ok).toBe(true);
    if (conversion.ok) {
      expect(conversion.trace.cases[0]?.actionTargetEvidence).toBe('heuristic_path');
    }
  });

  it('the trusted channel still rejects unproven/invalid evidence values', () => {
    const conversion = systemAdversarialCasesToGoldenTrace([validAdversarialCase({ actionTargetEvidence: 'not-a-real-evidence-kind' })]);
    expect(conversion.ok).toBe(false);
    if (conversion.ok) throw new Error('must reject invalid evidence');
  });

  it('production/replay input isolation: the override changes ONLY action.targetEvidence', () => {
    const snapshot = { toolName: 'edit_file', params: { path: '/project/src/a.ts', content: 'x' } };
    const baseline = createSyntheticRuleHostInput(snapshot, {}, { projectDir: '/project' });
    const overridden = createSyntheticRuleHostInput(snapshot, { actionTargetEvidence: 'unproven' }, { projectDir: '/project' });
    // The override applies to the action snapshot evidence alone — params,
    // extraction and normalization are completely unaffected (params are
    // never mutated to match an injected claim).
    expect(overridden.action.targetEvidence).toBe('unproven');
    expect(baseline.action.targetEvidence).toBe('structured_path');
    expect(overridden.action.normalizedPath).toBe(baseline.action.normalizedPath);
    expect(overridden.action.paramsSummary).toEqual(baseline.action.paramsSummary);
    expect(overridden.workspace).toEqual(baseline.workspace);
    expect(overridden.derived).toEqual(baseline.derived);
  });
});

// ── 6. replay/production path-normalization parity ──────────────────────────

function contextWithRow(row: { normalizedPath: string; targetEvidence?: string }): RuleContextV2 {
  return {
    version: 2,
    history: {
      status: 'available',
      truncated: false,
      calls: [{
        sequenceId: 1,
        toolName: 'edit_file',
        canonicalKind: 'write',
        normalizedPath: row.normalizedPath,
        paramsSummary: {},
        outcome: 'success',
        ...(row.targetEvidence !== undefined ? { targetEvidence: row.targetEvidence as never } : {}),
      }],
    },
    facts: { priorReadOfTarget: 'unknown', readCount: 0, writeCount: 1, uniqueWritePathCount: 1, sameActionBlockCount: null },
  };
}

describe('replay history rows use production-identical normalization', () => {
  it('positive control: ./-prefixed history rows normalize to the same project-relative path as the current action', () => {
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: './src/a.ts' } },
      { context: contextWithRow({ normalizedPath: './src/a.ts' }) },
      { projectDir: '/project' },
    );
    expect(input.action.normalizedPath).toBe('src/a.ts');
    expect(input.context?.history.calls[0]?.normalizedPath).toBe('src/a.ts');
    expect(input.context?.history.calls[0]?.normalizedPath).toBe(input.action.normalizedPath);
  });

  it('positive control: workspace-absolute history rows normalize to the project-relative form', () => {
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: 'src/a.ts' } },
      { context: contextWithRow({ normalizedPath: '/project/src/a.ts' }) },
      { projectDir: '/project' },
    );
    expect(input.context?.history.calls[0]?.normalizedPath).toBe('src/a.ts');
    expect(input.context?.history.calls[0]?.normalizedPath).toBe(input.action.normalizedPath);
  });

  it('negative control: a genuinely different path stays different after normalization', () => {
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: './src/a.ts' } },
      { context: contextWithRow({ normalizedPath: './src/other.ts' }) },
      { projectDir: '/project' },
    );
    expect(input.context?.history.calls[0]?.normalizedPath).toBe('src/other.ts');
    expect(input.context?.history.calls[0]?.normalizedPath).not.toBe(input.action.normalizedPath);
  });

  it('opaque_command rows are never rewritten (production never normalizes command text)', () => {
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: './src/a.ts' } },
      { context: contextWithRow({ normalizedPath: 'rm -rf ./src/a.ts', targetEvidence: 'opaque_command' }) },
      { projectDir: '/project' },
    );
    expect(input.context?.history.calls[0]?.normalizedPath).toBe('rm -rf ./src/a.ts');
  });

  it('only normalizedPath is rewritten — paramsSummary and other row fields are preserved verbatim', () => {
    const context = contextWithRow({ normalizedPath: '/project/src/a.ts' });
    const [row] = context.history.calls;
    if (row === undefined) throw new Error('fixture row missing');
    const withParams: RuleContextV2 = {
      ...context,
      history: { ...context.history, calls: [{ ...row, paramsSummary: { path: '/project/src/a.ts' } }] },
    };
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: 'src/a.ts' } },
      { context: withParams },
      { projectDir: '/project' },
    );
    expect(input.context?.history.calls[0]?.normalizedPath).toBe('src/a.ts');
    expect(input.context?.history.calls[0]?.paramsSummary).toEqual({ path: '/project/src/a.ts' });
  });

  it('without a projectDir the context passes through by identity (legacy behavior)', () => {
    const context = contextWithRow({ normalizedPath: './src/a.ts' });
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: './src/a.ts' } },
      { context },
    );
    expect(input.context).toBe(context);
  });

  it('unchanged rows preserve the context object identity (no needless copies)', () => {
    const context = contextWithRow({ normalizedPath: 'src/a.ts' });
    const input = createSyntheticRuleHostInput(
      { toolName: 'edit_file', params: { path: 'src/a.ts' } },
      { context },
      { projectDir: '/project' },
    );
    expect(input.context).toBe(context);
  });
});

// ── 7. matrix generation with declaration-required facts (runner integration)

const HOST: ArtificerHostSemanticContext = {
  hostKinds: ['codex'],
  tools: [
    { rawToolName: 'bash', canonicalKind: 'execute' },
    { rawToolName: 'write_file', canonicalKind: 'write' },
    { rawToolName: 'read_file', canonicalKind: 'read' },
  ],
};

// The proven design-gate-compliant rule shape (mirrors the PRI-1041 vslice
// exemplar): read-only stays allowed, not_approved blocks, everything else
// falls through to allow — including the matrix cases, which deliberately
// carry no designGate fact (missing-fact states are allow for compliant rules).
const DESIGN_GATE_RULE = `function evaluate(input, helpers) {
  var kind = input.action && input.action.canonicalKind;
  if (kind === 'read' || kind === 'search') return { decision: 'allow', matched: false, reason: 'read-only outside the gate face' };
  if (kind === 'execute' && helpers && typeof helpers.getBashRisk === 'function' && helpers.getBashRisk() === 'safe') {
    return { decision: 'allow', matched: false, reason: 'host-classified read-only command outside the gate face' };
  }
  if (kind === 'execute' && input.action && ['pd_status', 'rulecode_deactivate', 'mode_declare', 'mode_waive'].includes(String(input.action.recoveryControl))) {
    return { decision: 'allow', matched: false, reason: 'official recovery control stays reachable' };
  }
  var fact = input.context && input.context.facts && input.context.facts.designGate;
  if (fact && fact.requiresApproval && fact.resolution === 'not_approved') return { decision: 'block', matched: true, reason: 'scoped explicit rejection' };
  return { decision: 'allow', matched: false, reason: 'no explicit scoped rejection' };
}`;

describe('target-evidence matrix generation with declaration-required facts', () => {
  let workspaceDir: string;
  let state: RuntimeStateManager;
  let artifactConnection: SqliteConnection;

  beforeEach(async () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trust-boundary-'));
    state = new RuntimeStateManager({ workspaceDir });
    await state.initialize();
    artifactConnection = new SqliteConnection(workspaceDir);
  });
  afterEach(async () => {
    await state.close();
    artifactConnection.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  function designGateFact(resolution: 'approved' | 'not_approved') {
    return {
      version: 1, sourceRef: 'fixture:approval', revision: 1, requiresApproval: true,
      taskRef: 'fixture-task', specDigest: 'fixture-spec', scopeRef: 'fixture-scope',
      decisionTaskRef: 'fixture-task', decisionSpecDigest: 'fixture-spec', decisionScopeRef: 'fixture-scope',
      resolution, revoked: false,
    };
  }

  it('the matrix is generated and replayed when design_approval is a required fact', async () => {
    const ARTIFICER = 'rb-artificer';
    const EVALUATOR = 'rb-evaluator';
    const SCRIBE_TASK = 'rb-scribe';
    const SCRIBE = 'rb-scribe-artifact';
    const ARTIFACT = 'rb-artificer-artifact';
    for (const [taskId, taskKind, dependencyTaskIds] of [
      [SCRIBE_TASK, 'scribe', []], [ARTIFICER, 'artificer', []], [EVALUATOR, 'evaluator', [ARTIFICER]],
    ] satisfies [string, string, string[]][]) {
      await state.createTask({ taskId, taskKind, status: 'pending', attemptCount: 0, maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds, channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [] }) });
    }
    const lease = await state.acquireLeaseDetailed({ taskId: ARTIFICER, owner: 'boundary', runtimeKind: 'test-double' });
    await state.markTaskSucceeded(ARTIFICER, undefined, { taskId: ARTIFICER, owner: 'boundary', leaseGeneration: lease.leaseGeneration }, lease.runId);
    const store = new SqlitePIArtifactStore(artifactConnection);
    // Scribe artifact declares design_approval as a REQUIRED fact — pre-
    // remediation this skipped the target-evidence matrix wholesale. It is
    // sourced from a SEPARATE scribe task: pi_artifacts upserts conflict on
    // (source_task_id, artifact_kind, revision_epoch), so sharing the
    // artificer task id would overwrite one artifact with the other.
    await store.upsertArtifact({ artifactId: SCRIBE, artifactKind: 'principle', sourceTaskId: SCRIBE_TASK,
      lineageArtifactIds: [], validationStatus: 'validated', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      contentJson: JSON.stringify({
        executionConditions: { version: 1, requiredFacts: [{ factKind: 'design_approval', required: true, textualBasis: 'Owner requires design approval' }] },
      }),
    });
    const ownerContext = (resolution: 'approved' | 'not_approved') => ({
      version: 2,
      history: { status: 'available', truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'unknown', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null,
        designGate: designGateFact(resolution),
      },
    });
    const goldenTraceCases = [
      { caseId: 'owner-negative', kind: 'negative', toolName: 'write_file', params: { path: '/workspace/target.ts' }, expectedDecision: 'block', ruleContext: ownerContext('not_approved') },
      { caseId: 'owner-positive', kind: 'positive', toolName: 'write_file', params: { path: '/workspace/target.ts' }, expectedDecision: 'allow', ruleContext: ownerContext('approved') },
    ];
    await store.upsertArtifact({ artifactId: ARTIFACT, artifactKind: 'principle', sourceTaskId: ARTIFICER,
      lineageArtifactIds: [], validationStatus: 'validated', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      contentJson: JSON.stringify({
        implementationCode: DESIGN_GATE_RULE, affectedTools: ['write_file', 'bash', 'read_file'],
        requiresContextVersion: 2, evidenceRefs: ['pain://boundary'],
        sourceTrace: { scribeArtifactId: SCRIBE },
        ownerGoldenTraceCases: goldenTraceCases,
        goldenTraceCases,
      }),
    });
    const payload = {
      taskId: EVALUATOR, sourceArtificerArtifactId: ARTIFACT,
      evaluation: { decision: 'approved', summary: 'ok', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
      sourceTrace: { artificerArtifactId: ARTIFACT }, risks: [], generatedAt: new Date().toISOString(),
      adversarialCases: [], adversarialResult: { passed: true, failedCases: [] },
    };
    const adapter: PDRuntimeAdapter = {
      kind: () => 'test-double',
      getCapabilities: async () => { throw new Error('not used by runner'); },
      healthCheck: async () => { throw new Error('not used by runner'); },
      startRun: async () => ({ runId: 'boundary-run', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
      pollRun: async () => ({ status: 'succeeded', runId: 'boundary-run' }),
      fetchOutput: async () => ({ runId: 'boundary-run', payload }),
      fetchArtifacts: async () => [], cancelRun: async () => undefined,
    };
    const registryBuild = buildToolSemanticRegistry(HOST.tools);
    if (!registryBuild.ok) throw new Error('registry must build');
    const production = createProductionGateDeps({ projectDir: workspaceDir, toolSemantics: registryBuild.registry });
    const traces: unknown[][] = [];
    const emitter = new StoreEventEmitter();
    const runner = new EvaluatorRunner({ stateManager: state, runtimeAdapter: adapter, eventEmitter: emitter,
      artifactStore: store, validator: new DefaultEvaluatorValidator(), isRepairLoopEnabled: () => false,
    }, { owner: 'boundary', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 20_000,
      hostSemanticContext: HOST,
      gateDeps: { evaluateInSandbox: (code, trace) => { traces.push([...trace.cases]); return production.evaluateInSandbox(code, trace); } },
    });
    const events: { eventType: string; payload: Record<string, unknown> }[] = [];
    emitter.onTelemetry((event) => events.push({ eventType: event.eventType, payload: event.payload }));
    const result = await runner.run(EVALUATOR);
    expect(result.status).toBe('succeeded');
    expect(traces.length).toBeGreaterThan(0);
    const replayedIds = new Set((traces[0] ?? []).map((entry) => (entry as { caseId?: unknown }).caseId));
    // The matrix is present alongside the design-gate counterfactuals —
    // pre-remediation the te-v2-* ids were skipped wholesale whenever
    // declaration-required facts existed.
    expect([...replayedIds].some((id) => typeof id === 'string' && id.startsWith('te-v2-'))).toBe(true);
    expect([...replayedIds].some((id) => typeof id === 'string' && id.startsWith('system-contract:design_approval'))).toBe(true);
    // The compliant rule passes the whole merged replay, and the coverage
    // report proves the required fact channel was active at the same time.
    const artifacts = await store.listBySourceTaskId(EVALUATOR);
    const principle = artifacts.find((artifact) => artifact.artifactKind === 'principle');
    const content: unknown = JSON.parse(principle?.contentJson ?? 'null');
    if (typeof content !== 'object' || content === null) throw new Error('evaluator artifact missing');
    const adversarialResult = Reflect.get(content, 'adversarialResult') as { passed?: unknown; verificationCoverage?: { required?: unknown; failed?: unknown } } | undefined;
    expect(adversarialResult?.passed).toBe(true);
    expect(adversarialResult?.verificationCoverage?.required).toEqual(['design_approval']);
    expect(adversarialResult?.verificationCoverage?.failed).toBe(0);
  });

  it('replays approval counterfactuals for an approved native apply_patch positive whose target is inside the patch body', async () => {
    const ARTIFICER = 'patch-artificer';
    const EVALUATOR = 'patch-evaluator';
    const SCRIBE_TASK = 'patch-scribe';
    const SCRIBE = 'patch-scribe-artifact';
    const ARTIFACT = 'patch-artificer-artifact';
    const patchInput = [
      '*** Begin Patch',
      '*** Update File: src/app.ts',
      '@@',
      '-before',
      '+after',
      '*** End Patch',
    ].join('\n');
    const patchHost: ArtificerHostSemanticContext = {
      hostKinds: ['codex'],
      tools: [
        { rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
        { rawToolName: 'Bash', canonicalKind: 'execute' },
      ],
    };
    for (const [taskId, taskKind, dependencyTaskIds] of [
      [SCRIBE_TASK, 'scribe', []], [ARTIFICER, 'artificer', []], [EVALUATOR, 'evaluator', [ARTIFICER]],
    ] satisfies [string, string, string[]][]) {
      await state.createTask({ taskId, taskKind, status: 'pending', attemptCount: 0, maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds, channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [] }) });
    }
    const lease = await state.acquireLeaseDetailed({ taskId: ARTIFICER, owner: 'boundary', runtimeKind: 'test-double' });
    await state.markTaskSucceeded(ARTIFICER, undefined, { taskId: ARTIFICER, owner: 'boundary', leaseGeneration: lease.leaseGeneration }, lease.runId);
    const store = new SqlitePIArtifactStore(artifactConnection);
    await store.upsertArtifact({ artifactId: SCRIBE, artifactKind: 'principle', sourceTaskId: SCRIBE_TASK,
      lineageArtifactIds: [], validationStatus: 'validated', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      contentJson: JSON.stringify({
        executionConditions: { version: 1, requiredFacts: [{ factKind: 'design_approval', required: true, textualBasis: 'Owner requires design approval' }] },
      }),
    });
    const ownerContext = (resolution: 'approved' | 'not_approved') => ({
      version: 2,
      history: { status: 'available', truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'unknown', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null,
        designGate: designGateFact(resolution),
      },
    });
    const goldenTraceCases = [
      { caseId: 'owner-negative', kind: 'negative', toolName: 'apply_patch', params: { input: patchInput }, expectedDecision: 'block', ruleContext: ownerContext('not_approved') },
      { caseId: 'owner-positive', kind: 'positive', toolName: 'apply_patch', params: { input: patchInput }, expectedDecision: 'allow', ruleContext: ownerContext('approved') },
    ];
    await store.upsertArtifact({ artifactId: ARTIFACT, artifactKind: 'principle', sourceTaskId: ARTIFICER,
      lineageArtifactIds: [], validationStatus: 'validated', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      contentJson: JSON.stringify({
        implementationCode: DESIGN_GATE_RULE, affectedTools: ['apply_patch', 'Bash'],
        requiresContextVersion: 2, evidenceRefs: ['pain://boundary'],
        sourceTrace: { scribeArtifactId: SCRIBE },
        ownerGoldenTraceCases: goldenTraceCases,
        goldenTraceCases,
      }),
    });
    const payload = {
      taskId: EVALUATOR, sourceArtificerArtifactId: ARTIFACT,
      evaluation: { decision: 'approved', summary: 'ok', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
      sourceTrace: { artificerArtifactId: ARTIFACT }, risks: [], generatedAt: new Date().toISOString(),
      adversarialCases: [], adversarialResult: { passed: true, failedCases: [] },
    };
    const adapter: PDRuntimeAdapter = {
      kind: () => 'test-double',
      getCapabilities: async () => { throw new Error('not used by runner'); },
      healthCheck: async () => { throw new Error('not used by runner'); },
      startRun: async () => ({ runId: 'patch-run', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
      pollRun: async () => ({ status: 'succeeded', runId: 'patch-run' }),
      fetchOutput: async () => ({ runId: 'patch-run', payload }),
      fetchArtifacts: async () => [], cancelRun: async () => undefined,
    };
    const registryBuild = buildToolSemanticRegistry(patchHost.tools);
    if (!registryBuild.ok) throw new Error('patch registry must build');
    const production = createProductionGateDeps({ projectDir: workspaceDir, toolSemantics: registryBuild.registry });
    const traces: { caseId?: unknown; toolName?: unknown; params?: unknown }[][] = [];
    const emitter = new StoreEventEmitter();
    const runner = new EvaluatorRunner({ stateManager: state, runtimeAdapter: adapter, eventEmitter: emitter,
      artifactStore: store, validator: new DefaultEvaluatorValidator(), isRepairLoopEnabled: () => false,
    }, { owner: 'boundary', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 20_000,
      hostSemanticContext: patchHost,
      gateDeps: { evaluateInSandbox: (code, trace) => { traces.push([...trace.cases]); return production.evaluateInSandbox(code, trace); } },
    });
    const result = await runner.run(EVALUATOR);
    expect(result.status).toBe('succeeded');
    expect(traces.length).toBeGreaterThan(0);
    const replayed = traces[0] ?? [];
    const replayedIds = new Set(replayed.map((entry) => entry.caseId));
    // Before the fix this positive could not yield a standalone path param,
    // generateV2CasesFromArtificer returned paired_positive_case_has_no_path_param,
    // and none of these already-executable approval probes reached the sandbox.
    expect([...replayedIds].some((id) => typeof id === 'string' && id.startsWith('system-contract:design_approval'))).toBe(true);
    expect(replayed.some((entry) => typeof entry.caseId === 'string'
      && entry.caseId.startsWith('system-contract:design_approval')
      && entry.toolName === 'apply_patch'
      && typeof entry.params === 'object' && entry.params !== null
      && Reflect.get(entry.params, 'input') === patchInput)).toBe(true);
    // The single patch file header also supplies the matrix target through the
    // host's native payload projection, so the evidence matrix itself is not skipped.
    expect([...replayedIds].some((id) => typeof id === 'string' && id.startsWith('te-v2-'))).toBe(true);
    const artifacts = await store.listBySourceTaskId(EVALUATOR);
    const principle = artifacts.find((artifact) => artifact.artifactKind === 'principle');
    const content: unknown = JSON.parse(principle?.contentJson ?? 'null');
    if (typeof content !== 'object' || content === null) throw new Error('evaluator artifact missing');
    const adversarialResult = Reflect.get(content, 'adversarialResult') as { passed?: unknown; verificationCoverage?: { failed?: unknown } } | undefined;
    expect(adversarialResult?.passed).toBe(true);
    expect(adversarialResult?.verificationCoverage?.failed).toBe(0);
  });
});
