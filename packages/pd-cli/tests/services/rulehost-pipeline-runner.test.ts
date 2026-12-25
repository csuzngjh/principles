import { seedCandidateMaterial } from '../helpers/candidate-identity-fixture.js';
/**
 * runRuleHostPipeline unit tests (PRI-429).
 *
 * Covers the atomic capability contract (ArtificerL2 + Evaluator both run or
 * neither runs) and exact sourcePainId matching (D fix: pain-1 must NOT match
 * pain-10).
 *
 * ERR refs considered:
 *   - ERR-001: parsed JSON treated as unknown
 *   - ERR-005/007: no `as` bypass; type narrowing via typeof + Object.hasOwn
 *   - ERR-009: missing sourcePainId = no match (fail loud)
 *   - ERR-013: Object.hasOwn for untrusted key checks
 */
/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/class-methods-use-this, @typescript-eslint/require-await */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { runRuleHostPipeline, backfillScribeIdentity, readScribeOwnerRequirementGaps } from '../../src/services/rulehost-pipeline-runner.js';
import { handleRuntimeInternalizationEnqueueSuccessors } from '../../src/commands/runtime-internalization-enqueue-successors.js';
import type { CodeRuleCapability } from '../../src/services/rulehost-pipeline-runner.js';
import type { PDRuntimeAdapter, RunHandle, RunStatus, PIArtifactStore, RuntimeCapabilities, RuntimeHealth, RuntimeArtifactRef, ContextItem, StructuredRunOutput, StartRunInput } from '@principles/core/runtime';
import { RuntimeStateManager, createPITaskDiagnosticJson, SqliteApprovalQueueStore, MemoryPIArtifactStore, PrincipleTreeLedgerAdapter, resolveLedgerActivationId, hydratePITaskRecord, reopenTaskForRevision, InternalizationOrchestrator } from '@principles/core/runtime';
import { addPrincipleToLedger, updatePrinciple, appendReuseEvidence } from '@principles/core/principle-tree-ledger';
import { handleActivationApprove } from '../../src/commands/runtime-activation.js';
import { resolveWorkspaceHostToolSemantics, createProductionRuleHostGate, saveHostToolDeclaration } from '@principles/host-runtime';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

type StageFactory = (taskId: string, priorArtifactId?: string) => unknown;
type EvaluatorFactory = (taskId: string, artificerArtifactId: string) => unknown;

class ScriptedAdapter implements PDRuntimeAdapter {
  readonly startRunCalls: { taskId: string }[] = [];
  readonly startRunInputs = new Map<string, StartRunInput>();
  artifactStore: PIArtifactStore | null = null;
  constructor(private readonly factories: { dreamer: StageFactory; philosopher: StageFactory; scribe: StageFactory; artificer: StageFactory; evaluator: EvaluatorFactory }) {}

  private kindFor(taskId: string): 'dreamer' | 'philosopher' | 'scribe' | 'artificer' | 'evaluator' {
    if (taskId.startsWith('dreamer')) return 'dreamer';
    if (taskId.includes('philosopher')) return 'philosopher';
    if (taskId.includes('scribe')) return 'scribe';
    if (taskId.includes('artificer')) return 'artificer';
    return 'evaluator';
  }

  private async priorArtifactId(priorKind: string): Promise<string | undefined> {
    const calls = this.startRunCalls.filter((c) => this.kindFor(c.taskId) === priorKind);
    const last = calls[calls.length - 1];
    if (!last || !this.artifactStore) return undefined;
    const arts = await this.artifactStore.listBySourceTaskId(last.taskId);
    return arts[0]?.artifactId;
  }

  async startRun(input: StartRunInput): Promise<RunHandle> {
    this.startRunCalls.push({ taskId: input.taskRef.taskId });
    const runId = `run-${input.taskRef.taskId}`;
    this.startRunInputs.set(runId, input);
    return { runId, runtimeKind: 'test-double', startedAt: new Date().toISOString() };
  }
  async pollRun(_runId: string): Promise<RunStatus> { return { status: 'succeeded', runId: 'run-x' }; }
  async fetchOutput(runId: string): Promise<StructuredRunOutput | null> {
    const taskId = runId.replace(/^run-/, '');
    const kind = this.kindFor(taskId);
    let payload: unknown;
    if (kind === 'dreamer') payload = this.factories.dreamer(taskId);
    else if (kind === 'philosopher') payload = this.factories.philosopher(taskId, await this.priorArtifactId('dreamer'));
    else if (kind === 'scribe') payload = this.factories.scribe(taskId, await this.priorArtifactId('philosopher'));
    else if (kind === 'artificer') payload = this.factories.artificer(taskId, await this.priorArtifactId('scribe'));
    else {
      let artificerArtifactId = await this.priorArtifactId('artificer');
      if (!artificerArtifactId) {
        const inputPayload = this.startRunInputs.get(runId)?.inputPayload;
        if (typeof inputPayload === 'string') {
          const parsed: unknown = JSON.parse(inputPayload);
          if (parsed !== null && typeof parsed === 'object' && Object.hasOwn(parsed, 'sourceArtificerArtifactId')) {
            const candidate = Reflect.get(parsed, 'sourceArtificerArtifactId');
            if (typeof candidate === 'string') artificerArtifactId = candidate;
          }
        }
      }
      payload = this.factories.evaluator(taskId, requireLineage(artificerArtifactId, 'sourceArtificerArtifactId'));
    }
    return { runId, payload };
  }
  async cancelRun(_runId: string): Promise<void> { /* noop */ }
  async getCapabilities(): Promise<RuntimeCapabilities> {
    return {
      supportsStructuredJsonOutput: false,
      supportsToolUse: false,
      supportsWorkingDirectory: false,
      supportsModelSelection: false,
      supportsLongRunningSessions: false,
      supportsCancellation: false,
      supportsArtifactWriteBack: false,
      supportsConcurrentRuns: false,
      supportsStreaming: false,
    };
  }
  async healthCheck(): Promise<RuntimeHealth> {
    return { healthy: true, degraded: false, warnings: [], lastCheckedAt: new Date().toISOString() };
  }
  async fetchArtifacts(_runId: string): Promise<RuntimeArtifactRef[]> { return []; }
  async appendContext(_runId: string, _items: ContextItem[]): Promise<void> { /* noop */ }
  async refreshCapabilities(): Promise<RuntimeCapabilities> { return this.getCapabilities(); }
  kind(): 'test-double' { return 'test-double'; }
}

// ── Output factories ─────────────────────────────────────────────────────────

function dreamerOut(taskId: string, painId: string): unknown {
  return {
    valid: true, taskId,
    candidates: [{ candidateIndex: 0, badDecision: 'Wrote to /etc/passwd', betterDecision: 'Block system path writes', rationale: 'OS damage risk', confidence: 0.85, riskLevel: 'low' as const, strategicPerspective: 'safety' }],
    sourcePainId: painId, contextRefs: [], generatedAt: new Date().toISOString(),
  };
}

function requireLineage(id: string | undefined, field: string): string {
  if (!id) throw new Error(`missing required lineage field: ${field}`);
  return id;
}

function philosopherOut(taskId: string, priorId?: string): unknown {
  return {
    taskId, sourceDreamerArtifactId: requireLineage(priorId, 'sourceDreamerArtifactId'),
    thesis: 'System path writes must be blocked',
    principleCandidate: { title: 'Block system path writes', rationale: 'OS corruption risk', scope: 'write ops', confidence: 0.9 },
    risks: [], generatedAt: new Date().toISOString(),
  };
}

function scribeOut(taskId: string, priorId?: string): unknown {
  return {
    taskId, sourcePhilosopherArtifactId: requireLineage(priorId, 'sourcePhilosopherArtifactId'),
    principleDraft: { title: 'Block system path writes', statement: 'Writes to /etc, /boot, /sys must be blocked.', rationale: 'OS corruption risk', applicability: ['write_file'], antiPatterns: ['Hardcoded allow'], confidence: 0.9 },
    sourceTrace: { philosopherArtifactId: requireLineage(priorId, 'sourceTrace.philosopherArtifactId') },
    risks: [],
    // SPEC-RULECODE-QUALITY-001 A1: the code channel requires a complete
    // intent basis before generation — the test-double scribe emits the full
    // declaration (no trusted external facts).
    intentContract: {
      ownerIntent: 'writes to system paths must not happen',
      targetBehavior: 'writes under /etc, /boot, /sys are blocked',
      forbiddenBehavior: 'writing system paths',
      evidenceSource: 'pain fixture',
      validationExpectation: 'rule blocks system-path writes and allows workspace writes',
    },
    executionConditions: { version: 1, requiredFacts: [] },
    generatedAt: new Date().toISOString(),
  };
}

// PRI-780: v2-only generation — the pipeline requires an Owner-labelled pack
// and the artificer output must satisfy the v2 contract (case parity incl.
// ruleContext + verbatim evidenceRefs).
const PIPE_RULE_CONTEXT = {
  version: 2 as const,
  history: { status: 'available' as const, truncated: false, calls: [] },
  facts: { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null },
};
const PIPE_POS_CASE = { caseId: 'pos-1', kind: 'positive' as const, toolName: 'write_file', params: { path: '/project/f.txt' }, expectedDecision: 'allow' as const, ruleContext: PIPE_RULE_CONTEXT };
const PIPE_NEG_CASE = { caseId: 'neg-1', kind: 'negative' as const, toolName: 'write_file', params: { path: '/etc/passwd' }, expectedDecision: 'block' as const, ruleContext: PIPE_RULE_CONTEXT };
const PIPE_PACK = {
  sourceNegativeCase: PIPE_NEG_CASE,
  ownerDesiredOutcome: 'block system path writes',
  positiveCounterexamples: [PIPE_POS_CASE],
  evidenceRefs: ['pain://pipe-1', 'tool_call:2'],
  redactionNotes: [],
};

// PRI-911A: the ledger mints principle identities as UUIDs (`crypto.randomUUID`),
// and the rule writer now carries forward ONLY a canonical UUID. Ledger fixtures
// therefore use the real shape — a human-readable seed id could only ever reach
// a display field, never `source_principle_id`.
const LEDGER_PRINCIPLE_001 = 'b7f3c1d2-4a5e-4f60-9c7b-1d2e3f4a5b6c';
const LEDGER_PRINCIPLE_002 = '2e5b8c3d-7f41-4a96-b0d5-e6f7a8b9c0d1';
const LEDGER_ORIGINAL = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
const LEDGER_REPLACEMENT = 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f6a';

function pipePolicy() {
  const testCase = (id: string, origin: 'source' | 'positive' | 'negative', writeTargets: number, expect: 'trigger' | 'no_trigger') => ({
    id,
    origin,
    description: `${origin} ${id}`,
    facts: { 'session.writeTargets': writeTargets },
    expect,
  });
  return {
    version: 2 as const,
    principleId: 'model-principle-id',
    appliesTo: ['write' as const],
    trigger: { cmp: '>=' as const, left: { fact: 'session.writeTargets' }, right: { const: 2 } },
    obligation: {
      label: 'verify repeated writes',
      acts: ['verify' as const],
      customChecks: [],
      freshAfter: 'session' as const,
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'observe' as const, escalateAfterReminders: null, waiverQuota: 0 },
    extraExemptPrefixes: [],
    messages: { why: 'Repeated writes need verification.' },
    tests: [
      testCase('source-model', 'source', 1, 'trigger'),
      testCase('positive-a', 'positive', 2, 'trigger'),
      testCase('positive-b', 'positive', 3, 'trigger'),
      testCase('negative-a', 'negative', 1, 'no_trigger'),
      testCase('negative-b', 'negative', 0, 'no_trigger'),
    ],
  };
}

function artificerV2(_taskId: string, _priorId?: string): unknown {
  return {
    kind: 'policy',
    policy: pipePolicy(),
    rationale: 'Repeated writes are the observable moment that requires verification.',
  };
}

function evaluatorApproved(taskId: string, artificerArtifactId: string): unknown {
  return {
    taskId, sourceArtificerArtifactId: artificerArtifactId,
    evaluation: { decision: 'approved', summary: 'approved', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
    sourceTrace: { artificerArtifactId },
    risks: [], generatedAt: new Date().toISOString(),
    codeReview: { intentConsistency: { aligned: true, explanation: 'ok' }, scopePrecision: { verdict: 'precise' as const, explanation: 'ok' }, traceCoverage: { sufficient: true, gaps: [], explanation: 'ok' } },
    adversarialCases: [{ caseId: 'adv-1', attackType: 'boundary' as const, toolName: 'write_file', params: { path: '/etc/shadow' }, expectedDecision: 'block' as const, rationale: 'system path' }],
    adversarialResult: { passed: true, failedCases: [] },
  };
}

function evaluatorRejected(taskId: string, artificerArtifactId: string): unknown {
  return {
    taskId, sourceArtificerArtifactId: artificerArtifactId,
    evaluation: { decision: 'rejected', summary: 'rejected: code too narrow', score: 0.3, strengths: [], concerns: ['misses /boot path'], requiredChanges: ['add /boot matcher'] },
    sourceTrace: { artificerArtifactId },
    risks: [], generatedAt: new Date().toISOString(),
    codeReview: { intentConsistency: { aligned: false, explanation: 'misses /boot' }, scopePrecision: { verdict: 'imprecise' as const, explanation: 'narrow' }, traceCoverage: { sufficient: false, gaps: ['/boot'], explanation: 'missing' } },
    adversarialCases: [{ caseId: 'adv-1', attackType: 'boundary' as const, toolName: 'write_file', params: { path: '/boot/grub' }, expectedDecision: 'block' as const, rationale: 'system path' }],
    adversarialResult: { passed: false, failedCases: [{ caseId: 'adv-1', errorType: 'wrong_decision', message: 'expected block, got allow' }] },
  };
}

function evaluatorNeedsRevision(taskId: string, artificerArtifactId: string): unknown {
  return {
    taskId, sourceArtificerArtifactId: artificerArtifactId,
    evaluation: { decision: 'needs_revision', summary: 'needs revision: adversarial replay failed', score: 0.4, strengths: [], concerns: ['adversarial case failed'], requiredChanges: ['fix matcher'] },
    sourceTrace: { artificerArtifactId },
    risks: [], generatedAt: new Date().toISOString(),
    codeReview: { intentConsistency: { aligned: false, explanation: 'misses system paths' }, scopePrecision: { verdict: 'too_narrow' as const, explanation: 'narrow' }, traceCoverage: { sufficient: false, gaps: [], explanation: 'missing' } },
    adversarialCases: [{ caseId: 'adv-1', attackType: 'boundary' as const, toolName: 'write_file', params: { path: '/etc/shadow' }, expectedDecision: 'block' as const, rationale: 'system path' }],
    adversarialResult: { passed: false, failedCases: [{ caseId: 'adv-1', attackType: 'boundary' as const, actualDecision: 'allow', expectedDecision: 'block', errorType: 'validation_failed', rationale: 'system path' }] },
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

let tmpDir = '';

function makeTmpDir(): string {
  // mkdtempSync's random suffix keeps the path unpredictable (CodeQL
  // js/insecure-temporary-file: the pipeline language tests WRITE
  // .pd/config.yaml under this dir).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pipe-'));
  // PRI-661: the pipeline's evaluator replay resolves the production gate
  // context from durable workspace provenance — seed a declaration like every
  // real host does on startup.
  saveHostToolDeclaration(dir, {
    version: 1,
    hostKind: 'testhost',
    mappings: [
      { rawToolName: 'Write', canonicalKind: 'write' },
      { rawToolName: 'Edit', canonicalKind: 'write' },
      { rawToolName: 'Bash', canonicalKind: 'execute' },
    ],
    declaredAt: new Date().toISOString(),
  });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (const file of ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']) fs.writeFileSync(path.join(dir, 'src', file), 'fixture');
  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(dir)), { recursive: true });
  const trajectory = new Database(resolveTrajectoryDbPath(dir));
  applyTrajectorySchemaBase(trajectory);
  const insert = trajectory.prepare(`INSERT INTO tool_calls
    (id, session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const row = (id: number, sessionId: string, file: string, createdAt: string) => insert.run(
    id, sessionId, 'Write', 'success', JSON.stringify({ file_path: `src/${file}` }), createdAt, dir, 'codex', `tu-${id}`,
  );
  row(1, 's1', 'a.ts', '2026-01-01T00:00:00.000Z');
  row(2, 's1', 'b.ts', '2026-01-01T00:01:00.000Z');
  row(3, 's2', 'c.ts', '2026-01-01T00:00:00.000Z');
  row(4, 's3', 'd.ts', '2026-01-01T00:00:00.000Z');
  row(5, 's4', 'e.ts', '2026-01-01T00:00:00.000Z');
  trajectory.close();
  return dir;
}

function makeAdapter(opts?: { evaluator?: EvaluatorFactory }): ScriptedAdapter {
  return new ScriptedAdapter({
    dreamer: (taskId) => dreamerOut(taskId, 'pain-test-001'),
    philosopher: philosopherOut,
    scribe: scribeOut,
    artificer: artificerV2,
    evaluator: opts?.evaluator ?? evaluatorApproved,
  });
}

/**
 * Seed a dreamer task with sourcePainId embedded as a TOP-LEVEL key in
 * diagnosticJson (outside the pi_metadata envelope). This mirrors the pattern
 * from source-trace-locator.test.ts and PainSignalBridge.
 */
async function seedDreamerWithId(
  sm: RuntimeStateManager,
  taskId: string,
  painId: string,
  channel: 'prompt' | 'code_tool_hook' | 'defer_archive' = 'code_tool_hook',
  candidateId?: string,
): Promise<void> {
  const explicitCandidate = candidateId !== undefined;
  if (!taskId.includes('text-noid')) {
    candidateId ??= `candidate-${taskId}`;
    await seedCandidateMaterial(sm, candidateId, !explicitCandidate || candidateId === 'cand-gaps' ? tmpDir : undefined);
  }
  const baseMetadata = JSON.parse(createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel, timeoutMs: 1000, inputArtifactRefs: [], outputArtifactRefs: [],
  })) as Record<string, unknown>;
  const diagnosticJson = JSON.stringify({ ...baseMetadata, sourcePainId: painId, ...(candidateId ? { candidateId } : {}) });
  await sm.createTask({ taskId, taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3, diagnosticJson });
}

/** Seed a dreamer task with raw diagnosticJson (for missing/wrong-type tests). */
async function seedDreamerRaw(sm: RuntimeStateManager, taskId: string, diagnosticJson: string): Promise<void> {
  await sm.createTask({ taskId, taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3, diagnosticJson });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('runRuleHostPipeline (PRI-429) — atomic capability + exact pain match', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } tmpDir = ''; }
  });

  // ── Test 1: Capability ON + approved → candidate_ready_for_owner_review ──
  it('capability ON + evaluator approved → candidate_ready_for_owner_review; scribe identity backfilled on the rule path too (EP002-R4 follow-up #2)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-seeded-001', 'pain-test-001', 'code_tool_hook', 'cand-001');
    await sm.close();
    addPrincipleToLedger(path.join(tmpDir, '.state'), {
      id: LEDGER_PRINCIPLE_001, version: 1, text: 'test ledger principle', triggerPattern: '', action: '',
      status: 'candidate', evaluability: 'weak_heuristic', priority: 'P1', scope: 'general',
      valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: ['cand-001'],
      ruleIds: [], conflictsWithPrincipleIds: [], createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z',
    });

    const adapter = makeAdapter();
    const capability: CodeRuleCapability = { enabled: true, artificerAdapter: adapter };
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: capability,
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision, JSON.stringify(result)).toBe('candidate_ready_for_owner_review');
    expect(result.stages.map((s) => s.name)).toEqual(['pain_lookup', 'dreamer', 'philosopher', 'scribe', 'adversarial_loop']);
    expect(result.ruleArtifactId).not.toBeNull();
    // P1 #1 fix: candidate should be auto-enqueued into the ApprovalQueue
    expect(result.approvalId).not.toBeNull();

    // EP002-R4 follow-up #2: the scribe artifact carries the LEDGER UUID (not
    // a title) so the evaluator propagates it into the rule artifact and the
    // Console groups the approval by an id the detail page can resolve.
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const scribeArt = await verify.piArtifactStore.getArtifactById(
        (await verify.piArtifactStore.listBySourceTaskId(result.stages.find((s) => s.name === 'scribe')!.taskId!))
          .find((a) => a.artifactKind === 'principle')!.artifactId,
      );
      expect(scribeArt?.sourcePrincipleId).toBe(LEDGER_PRINCIPLE_001);
      expect(JSON.parse(scribeArt?.contentJson ?? '{}')).toMatchObject({ principleVersion: 1 });
      const ruleArt = await verify.piArtifactStore.getArtifactById(result.ruleArtifactId!);
      expect(ruleArt?.sourcePrincipleId).toBe(LEDGER_PRINCIPLE_001);
      if (!ruleArt) throw new Error('Production evaluator rule artifact missing');
      const deps = {
        ledger: new PrincipleTreeLedgerAdapter({ stateDir: path.join(tmpDir, '.state') }),
        getCandidateKind: async (id: string) => (await verify.getCandidate(id))?.rawRecommendationKind,
        getArtifactById: (id: string) => verify.piArtifactStore.getArtifactById(id),
        getTaskDiagnosticJson: async (id: string) => (await verify.getTask(id))?.diagnosticJson ?? null,
      };
      expect(await resolveLedgerActivationId(ruleArt, deps)).toMatchObject({ status: 'resolved', principleId: LEDGER_PRINCIPLE_001 });
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const exit = process.exitCode;
      try {
        vi.stubEnv('PD_OWNER_ID', 'fixture-owner');
        vi.stubEnv('PD_OWNER_CREDENTIAL_ID', 'fixture-credential');
        await handleActivationApprove({ workspace: tmpDir, approvalId: result.approvalId!, json: true, confirmIntent: true });
        const reported = String(log.mock.calls.at(-1)?.[0]);
        expect(JSON.parse(reported), reported).toMatchObject({ ok: true });
      } finally {
        process.exitCode = exit;
        vi.unstubAllEnvs();
        log.mockRestore();
      }
      const semantics = resolveWorkspaceHostToolSemantics(tmpDir);
      if (!semantics.ok) throw new Error(semantics.reason);
      const gate = createProductionRuleHostGate({ hostKind: 'codex', projectDir: tmpDir, toolSemantics: semantics.registry,
        ruleContextProvider: () => ({ ...PIPE_RULE_CONTEXT, facts: {
          ...PIPE_RULE_CONTEXT.facts, sessionWriteTargets: { status: 'available', lowerBound: 2, includesCurrent: true },
        } }),
      });
      const verdict = await gate({
        kind: 'before_tool_call', source: 'test',
        context: { workspaceDir: tmpDir, sessionId: 'fixture', toolName: 'Write', toolCallId: 'first' },
        rawPayload: { toolInput: { toolName: 'Write', params: { path: path.join(tmpDir, 'src/a.ts'), content: 'x' } } },
      });
      expect(verdict.decision).toBe('allow');
      expect(verify.connection.getDb().prepare(`
        SELECT d.mode, d.expr_result, a.action FROM policy_decisions d JOIN activations a ON a.activation_id=d.activation_id
        WHERE d.artifact_id=? AND d.tool_call_id='first'
      `).get(ruleArt.artifactId), JSON.stringify(verdict)).toEqual({ mode: 'shadow', expr_result: 'true', action: 'code_tool_hook_shadow_activate' });
      const content: Record<string, unknown> = JSON.parse(ruleArt.contentJson);
      delete content.sourceTrace;
      // Retaining a receipt/UUID alone cannot replace the system lineage.
      expect(await resolveLedgerActivationId({ ...ruleArt, contentJson: JSON.stringify(content), lineageArtifactIds: [] }, deps)).toMatchObject({ status: 'unresolved', reason: 'candidate_missing' });

    } finally {
      await verify.close();
    }
  }, 60_000);

  it('adversarial feedback loop drives a second artificer round before creating a candidate', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-feedback-001', 'pain-feedback-001');
    await sm.close();

    let adapter: ScriptedAdapter;
    let artificerCallCount = 0;
    const artificerPrompts: string[] = [];
    const artificerOutputs = new Map<string, unknown>();
    adapter = new ScriptedAdapter({
      dreamer: (taskId) => dreamerOut(taskId, 'pain-feedback-001'),
      philosopher: philosopherOut,
      scribe: scribeOut,
      artificer: (taskId, priorId) => {
        const cached = artificerOutputs.get(taskId);
        if (cached !== undefined) return cached;
        artificerCallCount++;
        const runId = `run-${taskId}`;
        const inputPayload = adapter.startRunInputs.get(runId)?.inputPayload;
        if (typeof inputPayload === 'string' && !artificerPrompts.includes(inputPayload)) artificerPrompts.push(inputPayload);

        const base = artificerV2(taskId, priorId);
        artificerOutputs.set(taskId, base);
        return base;
      },
      evaluator: (taskId, artificerArtifactId) => {
        if (artificerCallCount === 1) {
          return evaluatorNeedsRevision(taskId, artificerArtifactId);
        }
        const approved = evaluatorApproved(taskId, artificerArtifactId) as {
          evaluation: Record<string, unknown>;
        };
        // Unified successor arbitration reuses the evaluator-seeded repair
        // artificer as the round-2 artificer. That makes this a PRI-630 repair
        // evaluation round, so the scripted evaluator must satisfy the same
        // convergence contract a real repair-round evaluator sees in its prompt.
        approved.evaluation.priorRequirementStatuses = [{ id: 'req-1', status: 'resolved' }];
        approved.evaluation.requirementLedger = [{ id: 'req-1', statement: 'fix matcher', status: 'resolved' }];
        return approved;
      },
    });

    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir,
      painId: 'pain-feedback-001',
      runtimeAdapter: adapter,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      channel: 'code_tool_hook',
      pollIntervalMs: 5,
      timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(artificerCallCount).toBe(2);
    expect(artificerPrompts).toHaveLength(2);
    // PRI-1299 unified successor arbitration: the evaluator-seeded repair
    // artificer and the synchronous round-2 artificer are the same logical
    // successor (parent/kind/channel), so RuleHost reuses the repair task
    // rather than duplicating it. The second prompt must still carry the
    // semantic repair feedback requiredChanges, now through repairFeedback.
    expect(artificerPrompts[1]).toContain('repairFeedback');
    expect(artificerPrompts[1]).toContain('fix matcher');
    expect(result.decision, JSON.stringify(result)).toBe('candidate_ready_for_owner_review');
    expect(result.ruleArtifactId).toMatch(/^pi-rule-/);
    expect(result.approvalId).not.toBeNull();

    // PRI-1293 review fix regression: the final approval is NOT sufficient
    // evidence. Round 1 ended needs_revision with the repair loop defaulting
    // ON — the round-1 evaluator must be durably succeeded (never stranded in
    // needs_human_review), its repair task must actually exist, and the whole
    // synchronous chain must carry a provable parentTaskId lineage back to the
    // selected dreamer seed.
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const tasks = await verify.listTasks();
      const evalR1 = tasks.find((t) => t.taskId.includes('-evaluator-r1-'));
      const evalR2 = tasks.find((t) => t.taskId.includes('-evaluator-r2-'));
      const artR1 = tasks.find((t) => t.taskId.includes('-artificer-r1-'));
      const artR2 = tasks.find((t) => {
        if (t.taskKind !== 'artificer') return false;
        return hydratePITaskRecord(t)?.repairPayload?.sourceEvaluatorTaskId === evalR1?.taskId;
      });
      const philosopher = tasks.find((t) => t.taskKind === 'philosopher');
      const scribe = tasks.find((t) => t.taskKind === 'scribe' && t.taskId.includes('-scribe-'));
      if (!evalR1 || !artR1 || !artR2 || !philosopher || !scribe) {
        throw new Error(`expected formal repair revision chain in persisted tasks, got: ${tasks.map((t) => `${t.taskKind}:${t.taskId}`).join(',')}`);
      }
      expect(evalR2, 'repair completion must reopen the original evaluator instead of creating evaluator-r2').toBeUndefined();
      // 1. Round-1 evaluator completed normally — repair seeding was NOT refused.
      expect(evalR1.status, 'round-1 evaluator must not be stranded in needs_human_review').toBe('succeeded');
      // 2. The persisted repair task exists, parented on the round-1 evaluator,
      //    carrying the candidate identity recovered from the dreamer seed root.
      //    Under PRI-1299 unified successor arbitration it is also the round-2
      //    artificer: RuleHost must execute that one logical successor rather
      //    than creating a duplicate timestamped round-2 task.
      const repairTask = artR2;
      const repairPi = hydratePITaskRecord(repairTask);
      expect(repairPi?.parentTaskId).toBe(evalR1.taskId);
      expect(repairPi?.correlationId).toBe('candidate-dreamer-feedback-001');
      expect(repairTask.status).toBe('succeeded');
      // 3. End-to-end parent chain: dreamer seed → philosopher → scribe →
      //    artificer-r1 → evaluator-r1 → repair/round-2 artificer. The second
      //    evaluation is a new revision of evalR1, not a separate evaluator row.
      const parentOf = (t: typeof tasks[number]) => hydratePITaskRecord(t)?.parentTaskId;
      expect(parentOf(philosopher)).toBe('dreamer-feedback-001');
      expect(parentOf(scribe)).toBe(philosopher.taskId);
      expect(parentOf(artR1)).toBe(scribe.taskId);
      expect(parentOf(evalR1)).toBe(artR1.taskId);
      expect(parentOf(artR2)).toBe(evalR1.taskId);
      const evalR1Pi = hydratePITaskRecord(evalR1);
      expect(evalR1Pi?.revisionCount).toBe(1);
      expect(evalR1Pi?.dependencyTaskIds).toContain(artR2.taskId);
      expect(evalR1Pi?.dependencyTaskIds).not.toContain(artR1.taskId);
      expect(evalR1Pi?.revisionCauseId).toContain(artR2.taskId);
      const evalR1Runs = await verify.getRunsByTask(evalR1.taskId);
      expect(evalR1Runs.filter((run) => run.executionStatus === 'succeeded')).toHaveLength(2);
      const evaluatorArtifacts = await verify.piArtifactStore.listBySourceTaskId(evalR1.taskId);
      expect(evaluatorArtifacts.find((artifact) => artifact.artifactKind === 'rule')?.artifactId).toBe(result.ruleArtifactId);
      // Formal transition replay (the reconciliation path) must consume the
      // same revision cause exactly once: no second reopen, no revision drift.
      const reconciliationAuthority = new InternalizationOrchestrator(
        { stateManager: verify },
        { owner: 'reconciliation-verify', runtimeKind: 'test-double', dryRun: true },
      );
      const replayedCommit = await reconciliationAuthority.commitNextTaskProposal(repairTask.taskId);
      expect(replayedCommit).toMatchObject({
        decision: 'revision_reopen_noop',
        sourceTaskId: repairTask.taskId,
        reopenedTaskId: evalR1.taskId,
      });
      expect(hydratePITaskRecord((await verify.getTask(evalR1.taskId))!)?.revisionCount).toBe(1);
      // 4. Formal reopen may backfill the authoritative candidate correlation
      //    onto the reopened evaluator; that lineage value is distinct from the
      //    loop's display/naming prefix and must match the dreamer candidate root.
      expect(evalR1Pi?.correlationId).toBe('candidate-dreamer-feedback-001');
    } finally {
      await verify.close();
    }

    // Crash-safe/idempotent production replay: the same RuleHost invocation must
    // recover the succeeded repair revision chain from SQLite instead of
    // re-entering runners or materializing a second evaluator chain.
    const callsBeforeReplay = adapter.startRunCalls.length;
    const replay = await runRuleHostPipeline({
      workspaceDir: tmpDir,
      painId: 'pain-feedback-001',
      runtimeAdapter: adapter,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      channel: 'code_tool_hook',
      pollIntervalMs: 5,
      timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });
    expect(replay, JSON.stringify(replay)).toMatchObject({
      decision: 'candidate_ready_for_owner_review',
      ruleArtifactId: result.ruleArtifactId,
    });
    expect(adapter.startRunCalls, 'terminal pipeline replay must not invoke any LLM/runtime stage').toHaveLength(callsBeforeReplay);

    const verifyReplay = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verifyReplay.initialize();
    try {
      const replayTasks = await verifyReplay.listTasks();
      const evaluatorRows = replayTasks.filter((task) => task.taskKind === 'evaluator');
      const repairRows = replayTasks.filter((task) => task.taskKind === 'artificer' && task.taskId.startsWith('artificer-repair-'));
      expect(evaluatorRows).toHaveLength(1);
      expect(repairRows).toHaveLength(1);
      const replayEvaluatorPi = hydratePITaskRecord(evaluatorRows[0]!);
      expect(replayEvaluatorPi?.revisionCount).toBe(1);
      expect(replayEvaluatorPi?.dependencyTaskIds).toEqual([repairRows[0]!.taskId]);
      const evaluatorRuns = await verifyReplay.getRunsByTask(evaluatorRows[0]!.taskId);
      expect(evaluatorRuns.filter((run) => run.executionStatus === 'succeeded')).toHaveLength(2);
    } finally {
      await verifyReplay.close();
    }
  }, 60_000);

  // ── Test 2: Capability OFF (explicitly disabled) → text_principle_only ──
  it('capability OFF (explicitly disabled) → text_principle_only + prompt approval enqueue + identity backfill (PRI-804)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-seeded-002', 'pain-test-001', 'code_tool_hook', 'cand-002');
    await sm.close();
    // PRI-804(a): seed the ledger with the principle this chain's candidate maps
    // to, mirroring what the intake bridge creates in production workspaces.
    addPrincipleToLedger(path.join(tmpDir, '.state'), {
      id: LEDGER_PRINCIPLE_002, version: 1, text: 'test ledger principle', triggerPattern: '', action: '',
      status: 'candidate', evaluability: 'weak_heuristic', priority: 'P1', scope: 'general',
      valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: ['cand-002'],
      ruleIds: [], conflictsWithPrincipleIds: [], createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z',
    });

    const adapter = makeAdapter();
    const capability: CodeRuleCapability = { enabled: false, disabledReason: 'artificer agent disabled in config' };
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: capability,
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('text_principle_only');
    expect(result.ruleArtifactId).toBeNull();
    // Scribe ran, so a principle artifact should exist.
    expect(result.principleArtifactId).not.toBeNull();
    expect(result.degradationReason).toContain('code_rule_capability_off');
    // Adversarial loop stage should be skipped (not present or skipped status).
    const advStage = result.stages.find((s) => s.name === 'adversarial_loop');
    expect(advStage?.status).toBe('skipped');

    // PRI-804: the text principle must NOT dead-end — it is enqueued into the
    // EXISTING approval queue on the prompt channel for Owner Console review.
    expect(result.approvalId).not.toBeNull();
    expect(result.approvalId).toBe(`apr_prompt_${result.principleArtifactId}`);

    // Verify the persisted approval row, the PRI-804(a) identity backfill, and
    // the terminal validation marking (real store, real SQLite, real ledger).
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const approvalStore = new SqliteApprovalQueueStore(verify.connection);
      const record = await approvalStore.getById(result.approvalId!);
      expect(record).not.toBeNull();
      expect(record!.status).toBe('pending');
      expect(record!.channel).toBe('prompt');
      expect(record!.artifactId).toBe(result.principleArtifactId);
      const artifact = await verify.piArtifactStore.getArtifactById(result.principleArtifactId!);
      expect(artifact?.sourcePrincipleId).toBe(LEDGER_PRINCIPLE_002);
      expect(artifact?.validationStatus).toBe('validated');
    } finally {
      await verify.close();
    }
  }, 60_000);

  // ── Test 3: Capability ON + evaluator rejected → generation_rejected ──
  it('capability ON + evaluator rejected → generation_rejected', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-seeded-003', 'pain-test-001');
    await sm.close();

    const adapter = makeAdapter({ evaluator: evaluatorRejected });
    const capability: CodeRuleCapability = { enabled: true, artificerAdapter: adapter };
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: capability,
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.ruleArtifactId).toBeNull();
  }, 60_000);

  // ── Test 4: Capability OFF by default (not provided) → text_principle_only ──
  it('capability OFF by default (not provided) → text_principle_only', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-seeded-004', 'pain-test-001');
    await sm.close();

    const adapter = makeAdapter();
    // No codeRuleCapability provided — defaults to OFF.
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('text_principle_only');
    expect(result.ruleArtifactId).toBeNull();
    expect(result.degradationReason).toContain('code_rule_capability');
  }, 60_000);

  // ── Test 5: Exact sourcePainId match — pain-1 must NOT match pain-10 ──
  it('exact sourcePainId match: pain-1 does NOT match pain-10', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    // Seed dreamer for pain-10 but query for pain-1 — must NOT match.
    await seedDreamerWithId(sm, 'dreamer-seeded-pain-10', 'pain-10');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-1', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('no_dreamer_task_seeded');
  }, 60_000);

  // ── Test 6: No dreamer task at all → generation_rejected ──
  it('no dreamer task seeded for pain → generation_rejected', async () => {
    tmpDir = makeTmpDir();
    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-nonexistent', runtimeAdapter: adapter,
      pollIntervalMs: 5, timeoutMs: 1000,
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('no_dreamer_task_seeded');
    expect(result.stages[0]!.name).toBe('pain_lookup');
    expect(result.stages[0]!.status).toBe('failed');
  });

  // ── Test 7: Missing or wrong-type sourcePainId → no match ──
  it('missing or wrong-type sourcePainId in diagnosticJson → no match', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    // Seed a dreamer task WITHOUT sourcePainId (only pi_metadata).
    await seedDreamerRaw(sm, 'dreamer-no-painid-001', JSON.stringify({ pi_metadata: { channel: 'prompt' } }));
    // Seed a dreamer task with WRONG-TYPE sourcePainId (number, not string).
    await seedDreamerRaw(sm, 'dreamer-wrong-type-001', JSON.stringify({ pi_metadata: { channel: 'prompt' }, sourcePainId: 12345 }));
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: '12345', runtimeAdapter: adapter,
      pollIntervalMs: 5, timeoutMs: 1000,
    });

    // Neither task should match — missing sourcePainId and wrong-type sourcePainId
    // are both skipped (not silently matched).
    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('no_dreamer_task_seeded');
  }, 60_000);

  // ── PRI-866: comparison boundary normalizes BOTH sides via the canonical reader ──
  it('matches a historical row whose stored sourcePainId carries surrounding whitespace', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    // Pre-existing rows may carry untrimmed sourcePainId (writer-side drift).
    await seedDreamerWithId(sm, 'dreamer-padded-stored', ' pain-whitespace-1 ');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-whitespace-1', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.stages[0]).toMatchObject({
      name: 'pain_lookup',
      status: 'succeeded',
      taskId: 'dreamer-padded-stored',
    });
  }, 60_000);

  it('matches when the queried painId itself carries surrounding whitespace', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-padded-query', 'pain-whitespace-2');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: ' pain-whitespace-2 ', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.stages[0]).toMatchObject({
      name: 'pain_lookup',
      status: 'succeeded',
      taskId: 'dreamer-padded-query',
    });
  }, 60_000);

  it('blank query never matches and unresolvable rows are skipped, not crashed', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    // Rows the canonical reader resolves to null (absent / wrong-type key) —
    // malformed JSON itself cannot be inserted (the store validates it).
    await seedDreamerRaw(sm, 'dreamer-no-key-866', JSON.stringify({ pi_metadata: { channel: 'code_tool_hook' } }));
    await seedDreamerRaw(sm, 'dreamer-wrong-type-866', JSON.stringify({ pi_metadata: { channel: 'code_tool_hook' }, sourcePainId: 12345 }));
    await seedDreamerWithId(sm, 'dreamer-normal-866', 'pain-not-blank');
    await sm.close();

    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: '   ', runtimeAdapter: makeAdapter(),
      pollIntervalMs: 5, timeoutMs: 1000,
    });

    // A blank query normalizes to '' — it must not match any stored pain id,
    // and unresolvable rows are skipped via the canonical reader (rc-9: the
    // caller still reports the loud no-match reason).
    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('no_dreamer_task_seeded');
  }, 60_000);

  it('rejects ambiguous lineage when multiple runnable Dreamer tasks have the same sourcePainId', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-ambiguous-a', 'pain-ambiguous');
    await seedDreamerWithId(sm, 'dreamer-ambiguous-b', 'pain-ambiguous');
    await sm.close();

    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir,
      painId: 'pain-ambiguous',
      runtimeAdapter: makeAdapter(),
      pollIntervalMs: 5,
      timeoutMs: 1000,
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('ambiguous_dreamer_tasks_for_pain');
    expect(result.stages[0]?.status).toBe('failed');
  }, 60_000);

  it('selects the Dreamer task matching the requested activation channel', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-prompt', 'pain-multi-channel', 'prompt');
    await seedDreamerWithId(sm, 'dreamer-code-hook', 'pain-multi-channel', 'code_tool_hook');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir,
      painId: 'pain-multi-channel',
      runtimeAdapter: adapter,
      channel: 'code_tool_hook',
      pollIntervalMs: 5,
      timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.stages[0]).toMatchObject({
      name: 'pain_lookup',
      status: 'succeeded',
      taskId: 'dreamer-code-hook',
    });
  }, 60_000);

  it('uses the sole pain-linked Dreamer seed when its source channel differs from the target channel', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-prompt-seed', 'pain-cross-channel', 'prompt');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir,
      painId: 'pain-cross-channel',
      runtimeAdapter: adapter,
      channel: 'code_tool_hook',
      pollIntervalMs: 5,
      timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.stages[0]).toMatchObject({
      name: 'pain_lookup',
      status: 'succeeded',
      taskId: 'dreamer-prompt-seed',
    });
  }, 60_000);

  it('resumes from a succeeded Dreamer seed instead of trying to lease it again', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-resume', 'pain-resume');
    await sm.close();

    const firstAdapter = makeAdapter();
    await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-resume', runtimeAdapter: firstAdapter,
      pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { firstAdapter.artifactStore = store; },
    });

    const resumedAdapter = makeAdapter();
    const resumed = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-resume', runtimeAdapter: resumedAdapter,
      pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { resumedAdapter.artifactStore = store; },
    });

    expect(resumed.stages.slice(0, 2)).toEqual([
      { name: 'pain_lookup', status: 'succeeded', taskId: 'dreamer-resume' },
      { name: 'dreamer', taskId: 'dreamer-resume', status: 'succeeded' },
    ]);
    expect(resumed.degradationReason).not.toContain('lease');
  }, 60_000);

  // ── Test 8 (E fix): retried status is NOT terminal — bounded retry succeeds ──
  it('retried status triggers bounded retry and eventually succeeds (E fix)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-retry-001', 'pain-retry-001');
    await sm.close();

    // Adapter that returns retried on first dreamer call, then succeeds.
    let dreamerCallCount = 0;
    const adapter = new ScriptedAdapter({
      dreamer: (taskId) => {
        dreamerCallCount++;
        if (dreamerCallCount === 1) {
          // First call: return a payload that will cause the runner to mark
          // the task as retried. We simulate this by throwing — the base
          // runner catches errors and may mark as retried.
          throw new Error('transient LLM error');
        }
        return dreamerOut(taskId, 'pain-retry-001');
      },
      philosopher: philosopherOut,
      scribe: scribeOut,
      artificer: artificerV2,
      evaluator: evaluatorApproved,
    });
    const capability: CodeRuleCapability = { enabled: true, artificerAdapter: adapter };

    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-retry-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      maxStageRetries: 2,
      codeRuleCapability: capability,
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    // The retry contract is exact: one transient failure, one fresh successful
    // attempt, then the full pipeline succeeds.
    const dreamerStage = result.stages.find((s) => s.name === 'dreamer');
    expect(dreamerCallCount).toBe(2);
    expect(dreamerStage?.status).toBe('succeeded');
    expect(result.decision).toBe('candidate_ready_for_owner_review');
    // The retry fixture now contains real committed candidate authority.
    expect(result.approvalId).not.toBeNull();
    expect(result.ruleArtifactId).not.toBeNull();
  }, 60_000);

  // ── Test 9 (E fix): retried status exhausted → stage marked 'degraded' ──
  it('retried status exhausted marks stage as degraded, not failed (E fix)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-exhaust-001', 'pain-exhaust-001');
    await sm.close();

    // Adapter that always throws on dreamer — simulating persistent transient
    // errors. The runner will mark the task as retried each time until
    // maxStageRetries is exhausted.
    const adapter = new ScriptedAdapter({
      dreamer: () => { throw new Error('persistent transient error'); },
      philosopher: philosopherOut,
      scribe: scribeOut,
      artificer: artificerV2,
      evaluator: evaluatorApproved,
    });

    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-exhaust-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      maxStageRetries: 1, // Only 1 retry to keep the test fast
    });

    // Pipeline must reject — dreamer never succeeded.
    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('dreamer_failed');
    // The stage must be precisely degraded after the initial attempt + one retry.
    const dreamerStage = result.stages.find((s) => s.name === 'dreamer');
    expect(adapter.startRunCalls.filter((call) => call.taskId === 'dreamer-exhaust-001')).toHaveLength(2);
    expect(dreamerStage?.status).toBe('degraded');
    // The reason must be present (Runtime Contract Rule 9: no silent degradation).
    expect(dreamerStage?.reason).toBeTruthy();
  }, 60_000);
});

// ── PRI-714 (review fix #3): language wiring ─────────────────────────────────
//
// The PR's original fault class was "the parameter exists but is not wired".
// These regressions drive the REAL pipeline and assert the LANGUAGE DIRECTIVE
// on the actual systemPrompt handed to adapter.startRun (PRI-633: the
// instruction left the payload for the system channel):
//   - explicit `principles.outputLanguage: 'en'` in the workspace config
//     overrides the zh-CN default;
//   - no config → the zh-CN default applies.
// Deleting the pipeline's language resolution makes these fail.

function writeLanguageConfig(dir: string, outputLanguage: 'en' = 'en'): void {
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  // Full valid-config shape (mirrors pd-config-loader.test.ts) so validation
  // keeps `principles` intact instead of degrading to defaults.
  const config: Record<string, unknown> = {
    version: 1,
    features: {
      prompt: { category: 'core', enabled: true },
      code_tool_hook: { category: 'core', enabled: true },
      defer_archive: { category: 'core', enabled: true },
      correction_observer: { category: 'quiet', enabled: false },
      gfi: { category: 'quiet', enabled: false },
    },
    runtimeProfiles: {
      'openclaw.default': { type: 'openclaw', source: 'default' },
    },
    internalAgents: {
      defaultRuntime: 'openclaw.default',
      agents: {
        diagnostician: { enabled: true, runtimeProfile: 'openclaw.default' },
        dreamer: { enabled: true },
        scribe: { enabled: true },
        artificer: { enabled: true },
        philosopher: { enabled: false },
        evaluator: { enabled: false },
        rolloutReviewer: { enabled: false },
        correctionObserver: { enabled: false },
      },
    },
    ui: { diagnostics: { mode: 'simple' } },
  };
  config.principles = { outputLanguage };
  // JSON is valid YAML — same trick the shared executor tests use.
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
}

function collectStartRunInputs(adapter: ScriptedAdapter): Array<{ taskId: string; outputSchemaRef?: string; payload: string; systemPrompt?: string }> {
  const inputs: Array<{ taskId: string; outputSchemaRef?: string; payload: string; systemPrompt?: string }> = [];
  for (const input of adapter.startRunInputs.values()) {
    inputs.push({
      taskId: input.taskRef.taskId,
      outputSchemaRef: input.outputSchemaRef,
      payload: typeof input.inputPayload === 'string' ? input.inputPayload : JSON.stringify(input.inputPayload),
      systemPrompt: input.systemPrompt,
    });
  }
  return inputs;
}

describe('runRuleHostPipeline — outputLanguage reaches adapter.startRun messages (PRI-714 review fix)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } tmpDir = ''; }
  });

  it('explicit principles.outputLanguage=en overrides the zh-CN default on stage messages', async () => {
    tmpDir = makeTmpDir();
    writeLanguageConfig(tmpDir, 'en');
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-lang-en-001', 'pain-lang-en');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-lang-en', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });
    expect(result.decision, JSON.stringify(result)).toBe('candidate_ready_for_owner_review');

    const inputs = collectStartRunInputs(adapter);
    // Dreamer: dreamer-subject field list, English directive on the system channel.
    const dreamer = inputs.find((i) => i.taskId.startsWith('dreamer'));
    expect(dreamer).toBeDefined();
    expect(dreamer?.systemPrompt).toContain('LANGUAGE DIRECTIVE');
    expect(dreamer?.systemPrompt).toContain('English');
    expect(dreamer?.systemPrompt).toContain('(candidates[].badDecision, candidates[].betterDecision, candidates[].rationale, candidates[].strategicPerspective)');
    expect(dreamer?.payload).toContain('dreamer-lang-en-001');
    expect(dreamer?.payload).not.toContain('LANGUAGE DIRECTIVE');
    // Philosopher: philosopher-subject field list, English directive.
    const philosopher = inputs.find((i) => i.taskId.includes('philosopher'));
    expect(philosopher).toBeDefined();
    expect(philosopher?.systemPrompt).toContain('LANGUAGE DIRECTIVE');
    expect(philosopher?.systemPrompt).toContain('English');
    expect(philosopher?.systemPrompt).toContain('(thesis, principleCandidate.title, principleCandidate.rationale, principleCandidate.scope, risks[])');
    // Evaluator: review-subject explicit nested paths + PRI-630 ledger echo rule.
    const evaluator = inputs.find((i) => i.outputSchemaRef === 'evaluator-output');
    expect(evaluator).toBeDefined();
    expect(evaluator?.systemPrompt).toContain('LANGUAGE DIRECTIVE');
    expect(evaluator?.systemPrompt).toContain('English');
    expect(evaluator?.systemPrompt).toContain('codeReview.traceCoverage.gaps');
    expect(evaluator?.systemPrompt).toContain('adversarialCases[].rationale');
    expect(evaluator?.systemPrompt).toContain('requirementLedger[].statement MUST be copied verbatim');
    // The explicit en must have fully replaced the zh-CN default everywhere.
    for (const i of inputs) {
      expect(i.systemPrompt ?? '', 'Simplified Chinese leaked into an en-configured pipeline').not.toContain('Simplified Chinese');
      expect(i.payload, 'Simplified Chinese leaked into an en-configured pipeline').not.toContain('Simplified Chinese');
    }
  }, 60_000);

  it('no config file resolves the zh-CN default on the dreamer message', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-lang-zh-001', 'pain-lang-zh');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-lang-zh', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });
    expect(result.decision, JSON.stringify(result)).toBe('candidate_ready_for_owner_review');

    const inputs = collectStartRunInputs(adapter);
    const dreamer = inputs.find((i) => i.taskId.startsWith('dreamer'));
    expect(dreamer).toBeDefined();
    expect(dreamer?.systemPrompt).toContain('LANGUAGE DIRECTIVE');
    expect(dreamer?.systemPrompt).toContain('Simplified Chinese');
    expect(dreamer?.payload).toContain('dreamer-lang-zh-001');
  }, 60_000);
});

// ── Owner Decision Experience v1 Phase A — identity fix-forward (SPEC §9) ────
//
// §9.4 deterministic acceptance slice, exercised against the REAL production
// path (real RuntimeStateManager, real SQLite, real ledger adapter):
//   success / ledger missing / ambiguous / conflict / write failure / replay.
// Failure slices must prove: NO approval enqueue, NO activation, NO duplicate
// ledger — while the generated artifacts stay preserved for later replay.

describe('runRuleHostPipeline — Phase A governance publication boundary (identity fix-forward)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } tmpDir = ''; }
  });

  function seedLedger(dir: string, id: string, candidateId: string): void {
    addPrincipleToLedger(path.join(dir, '.state'), {
      id, version: 1, text: `principle ${id}`, triggerPattern: '', action: '',
      status: 'candidate', evaluability: 'weak_heuristic', priority: 'P1', scope: 'general',
      valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [candidateId],
      ruleIds: [], conflictsWithPrincipleIds: [], createdAt: '2026-09-15T00:00:00.000Z', updatedAt: '2026-09-15T00:00:00.000Z',
    });
  }

  async function countApprovalsForArtifact(dir: string, artifactId: string): Promise<number> {
    const verify = new RuntimeStateManager({ workspaceDir: dir });
    await verify.initialize();
    try {
      const rows = verify.connection.getDb()
        .prepare('SELECT COUNT(*) AS n FROM approvals WHERE artifact_id = ?').all(artifactId);
      const first = rows[0] as { n: number } | undefined;
      return first?.n ?? 0;
    } finally {
      await verify.close();
    }
  }

  async function countActivations(dir: string): Promise<number> {
    const verify = new RuntimeStateManager({ workspaceDir: dir });
    await verify.initialize();
    try {
      const rows = verify.connection.getDb().prepare('SELECT COUNT(*) AS n FROM activations').all();
      const first = rows[0] as { n: number } | undefined;
      return first?.n ?? 0;
    } finally {
      await verify.close();
    }
  }

  async function ledgerPrincipleCount(dir: string): Promise<number> {
    const ledgerPath = path.join(dir, '.state', 'principle_training_state.json');
    if (!fs.existsSync(ledgerPath)) return 0; // no ledger file yet = zero principles
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { _tree?: { principles?: Record<string, unknown> } };
    return Object.keys(parsed._tree?.principles ?? {}).length;
  }

  it('persisted rule with no Owner binding stops before Scribe without borrowing an unrelated Principle', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedCandidateMaterial(sm, 'direct-rule-candidate', undefined, undefined, 'rule');
    await seedCandidateMaterial(sm, 'separate-principle-candidate', tmpDir);
    await seedDreamerRaw(sm, 'dreamer-direct-rule', JSON.stringify({ ...JSON.parse(createPITaskDiagnosticJson({ dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 1000, inputArtifactRefs: [], outputArtifactRefs: [] })), candidateId: 'direct-rule-candidate', sourcePainId: 'pain-test-001' }));
    await sm.close();
    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({ workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000, codeRuleCapability: { enabled: true, artificerAdapter: adapter }, behaviorExamplePack: PIPE_PACK,
      onStoreReady: store => { adapter.artifactStore = store; } });
    expect(result.degradationReason).toContain('awaiting_owner_binding:missing');
    expect(adapter.startRunCalls.map(call => call.taskId).some(id => /scribe|artificer|evaluator/.test(id))).toBe(false);
    expect(result.approvalId).toBeNull();
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    expect((await verify.getCandidate('direct-rule-candidate'))?.rawRecommendationKind).toBe('rule');
    const scribe = (await verify.listTasks()).find(task => task.taskKind === 'scribe');
    expect(scribe).toMatchObject({ status: 'needs_human_review', attemptCount: 0 });
    await verify.close();
  });

  it('explicit principle reuse flows through the real Scribe, evaluator and CLI publication consumers', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-reused-candidate', 'pain-test-001', 'code_tool_hook', 'reused-candidate');
    const targetId = await seedCandidateMaterial(sm, 'existing-principle-candidate', tmpDir);
    await sm.close();
    // Isolated fixture for an already-recorded Owner reuse; the pipeline does not create this decision.
    appendReuseEvidence(path.join(tmpDir, '.state'), targetId, { candidateId: 'reused-candidate', painId: 'pain-test-001', decision: 'reuse', actor: { kind: 'owner', id: 'test-fixture-owner' }, reason: 'Isolated reuse fixture', decidedAt: new Date().toISOString() });
    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({ workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000, codeRuleCapability: { enabled: true, artificerAdapter: adapter }, behaviorExamplePack: PIPE_PACK,
      onStoreReady: store => { adapter.artifactStore = store; } });
    expect(result.approvalId, JSON.stringify(result)).not.toBeNull();
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    const rule = result.ruleArtifactId ? await verify.piArtifactStore.getArtifactById(result.ruleArtifactId) : null;
    expect(rule?.sourcePrincipleId).toBe(targetId);
    if (rule) {
      const resolved = await resolveLedgerActivationId(rule, {
        ledger: new PrincipleTreeLedgerAdapter({ stateDir: path.join(tmpDir, '.state') }),
        getCandidateKind: async id => (await verify.getCandidate(id))?.rawRecommendationKind,
        getArtifactById: id => verify.piArtifactStore.getArtifactById(id),
        getTaskDiagnosticJson: async id => (await verify.getTask(id))?.diagnosticJson ?? null,
      });
      expect(resolved).toMatchObject({ status: 'resolved', principleId: targetId });
    }
    expect((await verify.getCandidate('reused-candidate'))?.rawRecommendationKind).toBe('principle');
    expect(await ledgerPrincipleCount(tmpDir)).toBe(1);
    await verify.close();
  });

  it('ledger_missing: Scribe stops before its first model request; no artifact, approval or activation', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-id-missing', 'pain-id-missing', 'code_tool_hook', 'cand-no-ledger');
    await sm.close();
    // Deliberately NO ledger principle for cand-no-ledger.

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-id-missing', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.ruleArtifactId).toBeNull();
    expect(result.approvalId).toBeNull();
    expect(result.degradationReason).toContain('awaiting_owner_binding:missing');
    expect(adapter.startRunCalls.some(call => call.taskId.includes('scribe') || call.taskId.includes('artificer') || call.taskId.includes('evaluator'))).toBe(false);
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    const scribe = (await verify.listTasks()).find(task => task.taskKind === 'scribe');
    expect(scribe?.status).toBe('needs_human_review');
    expect(scribe?.attemptCount).toBe(0);
    await verify.close();
    expect(await countActivations(tmpDir)).toBe(0);
    expect(await ledgerPrincipleCount(tmpDir)).toBe(0);
  }, 60_000);

  it('ledger_ambiguous: two ledger targets for one candidate refuse publication and refuse a silent first-match binding', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-id-ambiguous', 'pain-id-ambiguous', 'code_tool_hook', 'cand-ambiguous');
    await sm.close();
    seedLedger(tmpDir, 'aaaaaaaa-1111-4222-8333-444455556666', 'cand-ambiguous');
    seedLedger(tmpDir, 'bbbbbbbb-2222-4333-8444-555566667777', 'cand-ambiguous');

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-id-ambiguous', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.approvalId).toBeNull();
    expect(result.degradationReason).toContain('awaiting_owner_binding:ambiguous');
    expect(adapter.startRunCalls.some(call => call.taskId.includes('scribe') || call.taskId.includes('artificer'))).toBe(false);
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const scribeTaskId = result.stages.find((s) => s.name === 'scribe')!.taskId!;
      const scribeArt = (await verify.piArtifactStore.listBySourceTaskId(scribeTaskId)).find((a) => a.artifactKind === 'principle');
      expect(scribeArt?.sourcePrincipleId).toBeUndefined();
    } finally {
      await verify.close();
    }
  }, 60_000);

  it('identity_conflict: an existing binding to a different ledger target is never overwritten (§9.1.7)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-id-conflict', 'pain-id-conflict', 'code_tool_hook', 'cand-conflict');
    await sm.close();
    seedLedger(tmpDir, LEDGER_ORIGINAL, 'cand-conflict');

    const adapter = makeAdapter();
    const first = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-id-conflict', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: { enabled: true, artificerAdapter: adapter },
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });
    expect(first.approvalId).not.toBeNull();

    // Repoint the candidate: detach it from the original principle so the
    // chain now resolves to a DIFFERENT (still unique) target. Otherwise the
    // plural lookup would correctly report ledger_ambiguous, not a conflict.
    updatePrinciple(path.join(tmpDir, '.state'), LEDGER_ORIGINAL, { derivedFromPainIds: [] });
    seedLedger(tmpDir, LEDGER_REPLACEMENT, 'cand-conflict');
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const scribeTaskId = first.stages.find((s) => s.name === 'scribe')!.taskId!;
      const binding = await backfillScribeIdentity({
        stateManager: verify,
        artifactStore: verify.piArtifactStore,
        scribeTaskId,
        dreamerTaskId: 'dreamer-id-conflict',
        workspaceDir: tmpDir,
        now: new Date().toISOString(),
      });
      expect(binding).toEqual({ status: 'identity_conflict', existingPrincipleId: LEDGER_ORIGINAL, resolvedPrincipleId: LEDGER_REPLACEMENT });
      const scribeArt = (await verify.piArtifactStore.listBySourceTaskId(scribeTaskId)).find((a) => a.artifactKind === 'principle');
      expect(scribeArt?.sourcePrincipleId).toBe(LEDGER_ORIGINAL);
    } finally {
      await verify.close();
    }
  }, 60_000);

  it('historical null identity is never backfilled; publication checks do not write artifacts', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-id-wf', 'pain-id-wf', 'code_tool_hook', 'cand-wf');
    await sm.close();
    seedLedger(tmpDir, '10420000-0000-4000-8000-000000000901', 'cand-wf');

    // Run once through the real path so a REAL scribe artifact exists.
    const adapter = makeAdapter();
    const run = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-id-wf', runtimeAdapter: adapter,
      channel: 'prompt', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });
    expect(run.decision).toBe('text_principle_only');

    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    const scribeTaskId = run.stages.find((s) => s.name === 'scribe')!.taskId!;
    try {
      // The real run already bound + verified — replay must be idempotent.
      const idempotent = await backfillScribeIdentity({
        stateManager: verify, artifactStore: verify.piArtifactStore, scribeTaskId,
        dreamerTaskId: 'dreamer-id-wf', workspaceDir: tmpDir, now: new Date().toISOString(),
      });
      expect(idempotent).toEqual({ status: 'already_bound', principleId: '10420000-0000-4000-8000-000000000901' });

      const taskId2 = 'scribe-unbound-task';
      await verify.createTask({ taskId: taskId2, taskKind: 'scribe', status: 'succeeded', attemptCount: 0, maxAttempts: 3, diagnosticJson: createPITaskDiagnosticJson({ channel: 'prompt', dependencyTaskIds: [], timeoutMs: 1000, inputArtifactRefs: [], outputArtifactRefs: [] }) });
      const now = new Date().toISOString();
      await verify.piArtifactStore.createArtifact({
        artifactId: 'pi-art-unbound-1', artifactKind: 'principle', sourceTaskId: taskId2,
        lineageArtifactIds: [], validationStatus: 'pending', contentJson: '{}', createdAt: now, updatedAt: now,
      });
      const before = await verify.piArtifactStore.getArtifactById('pi-art-unbound-1');
      const write = vi.spyOn(verify.piArtifactStore, 'upsertArtifact');
      const refused = await backfillScribeIdentity({ stateManager: verify, artifactStore: verify.piArtifactStore,
        scribeTaskId: taskId2, dreamerTaskId: 'dreamer-id-wf', workspaceDir: tmpDir, now });
      expect(refused).toMatchObject({ status: 'identity_unresolved', reason: 'identity_receipt_missing' });
      expect(write).not.toHaveBeenCalled();
      expect(await verify.piArtifactStore.getArtifactById('pi-art-unbound-1')).toEqual(before);
    } finally {
      await verify.close();
    }
  }, 60_000);

  it('text path: unverified binding preserves the principle artifact but creates NO approval (candidate_unresolved)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    // No candidateId on the seed — candidate_unresolved.
    await seedDreamerWithId(sm, 'dreamer-text-noid', 'pain-text-noid', 'prompt');
    await sm.close();

    const adapter = makeAdapter();
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-text-noid', runtimeAdapter: adapter,
      channel: 'prompt', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('text_principle_only');
    expect(result.principleArtifactId).not.toBeNull();
    expect(result.approvalId).toBeNull();
    expect(result.degradationReason ?? '').toContain('identity_binding_unverified');
    expect(result.degradationReason ?? '').toContain('candidate_unresolved');
    expect(await countApprovalsForArtifact(tmpDir, result.principleArtifactId!)).toBe(0);
    // The artifact is still marked validated — preserved, publishable later.
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const artifact = await verify.piArtifactStore.getArtifactById(result.principleArtifactId!);
      expect(artifact?.validationStatus).toBe('validated');
      expect(artifact?.sourcePrincipleId).toBeUndefined();
    } finally {
      await verify.close();
    }
  }, 60_000);

  it('replay after identity repair publishes through a CONTROLLED scribe revision — naive rerun reuses the succeeded successor (§9.1.8 + PRI-1299 P1-1)', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-repair', 'pain-repair', 'prompt', 'cand-repair');
    await sm.close();

    const adapter1 = makeAdapter();
    const refused = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-repair', runtimeAdapter: adapter1,
      channel: 'prompt', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter1.artifactStore = store; },
    });
    expect(refused.approvalId).toBeNull();
    expect(refused.scribeTaskId).not.toBeNull();
    const run1PhilosopherTaskId = refused.stages.find((s) => s.name === 'philosopher')?.taskId;
    expect(run1PhilosopherTaskId).toBeTruthy();

    // Identity repair: the ledger entry for the candidate appears (e.g. intake
    // completed or the ledger was restored).
    seedLedger(tmpDir, '10420000-0000-4000-8000-000000000902', 'cand-repair');

    // PRI-1299 (P1-1): a NAIVE rerun no longer republishes — the succeeded
    // scribe is the logical successor for (parent, kind, channel) and is
    // reused without re-execution, so the immutable unstamped artifact stays
    // unpublished. The artifact's own nextAction names the designed recovery:
    // a new controlled Scribe revision.
    const naiveAdapter = makeAdapter();
    const naiveRerun = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-repair', runtimeAdapter: naiveAdapter,
      channel: 'prompt', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { naiveAdapter.artifactStore = store; },
    });
    expect(naiveRerun.approvalId).toBeNull();
    expect(naiveRerun.degradationReason ?? '').toContain('identity_receipt_missing');
    // Nothing re-executed in the naive rerun: dreamer/philosopher/scribe all
    // converged on the succeeded persisted successors.
    expect(naiveAdapter.startRunCalls).toEqual([]);
    expect(naiveRerun.principleArtifactId).toBe(refused.principleArtifactId);

    // Controlled recovery: reopen the scribe for revision through the ONE core
    // revision authority (the same function the production revision paths use).
    // The reopened successor returns to pending — executable again, same task
    // identity, zero duplication.
    const sm2 = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm2.initialize();
    try {
      const reopened = await reopenTaskForRevision(sm2, refused.scribeTaskId!, { revisionCauseId: 'owner-identity-repair-test' });
      expect(reopened.ok, JSON.stringify(reopened)).toBe(true);
    } finally {
      await sm2.close();
    }

    const adapter2 = makeAdapter();
    // Run 2 RESUMES run 1's succeeded dreamer seed and REUSES the succeeded
    // philosopher successor (no new startRun for either) — pre-register both
    // calls so the scripted scribe resolves its artifact lineage from the
    // shared store.
    adapter2.startRunCalls.push({ taskId: 'dreamer-repair' });
    adapter2.startRunCalls.push({ taskId: run1PhilosopherTaskId! });
    const published = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-repair', runtimeAdapter: adapter2,
      channel: 'prompt', pollIntervalMs: 5, timeoutMs: 1000,
      onStoreReady: (store) => { adapter2.artifactStore = store; },
    });
    expect(published.approvalId, JSON.stringify(published, null, 1)).not.toBeNull();
    // The philosopher was reused (no re-execution); the scribe re-executed
    // exactly once — the controlled revision, not a duplicate successor.
    expect(adapter2.startRunCalls.filter((c) => c.taskId === run1PhilosopherTaskId)).toHaveLength(1); // pre-registration only
    expect(adapter2.startRunCalls.filter((c) => c.taskId === refused.scribeTaskId)).toHaveLength(1);
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      const tasks = await verify.listTasks();
      expect(tasks.filter((t) => t.taskKind === 'philosopher')).toHaveLength(1);
      expect(tasks.filter((t) => t.taskKind === 'scribe')).toHaveLength(1);
      // The republished artifact carries the repaired ledger identity.
      const artifact = await verify.piArtifactStore.getArtifactById(published.principleArtifactId!);
      expect(artifact?.sourcePrincipleId).toBe('10420000-0000-4000-8000-000000000902');
    } finally {
      await verify.close();
    }
    // Exactly one ledger principle exists — the pipeline never creates one.
    expect(await ledgerPrincipleCount(tmpDir)).toBe(1);
  }, 60_000);

});

describe('readScribeOwnerRequirementGaps (r6 review fix P1-2)', () => {
  const makeStore = async (contentJson: string): Promise<PIArtifactStore> => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact({
      artifactId: 'pi-art-scribe-gaps-test',
      artifactKind: 'principle',
      sourceTaskId: 'scribe-gaps-test',
      lineageArtifactIds: [],
      validationStatus: 'pending',
      contentJson,
      createdAt: '2026-10-12T00:00:00.000Z',
      updatedAt: '2026-10-12T00:00:00.000Z',
    });
    return store;
  };

  it('returns the declared gaps from the scribe artifact — the machine-consumed governance surface', async () => {
    const store = await makeStore(JSON.stringify({
      taskId: 'scribe-gaps-test',
      risks: [],
      ownerRequirementGaps: ['protected/ read access requires confirmation — contract narrowed to write-only gating'],
    }));
    const gaps = await readScribeOwnerRequirementGaps(store, 'scribe-gaps-test');
    expect(gaps).toEqual(['protected/ read access requires confirmation — contract narrowed to write-only gating']);
  });

  it('returns empty when the field is absent (legacy scribe output) — absence is not a gap', async () => {
    const store = await makeStore(JSON.stringify({ taskId: 'scribe-gaps-test', risks: ['unrelated risk'] }));
    expect(await readScribeOwnerRequirementGaps(store, 'scribe-gaps-test')).toEqual([]);
  });

  it('returns empty — never fabricated — on unreadable content or a missing artifact (rc-9: degradation observable upstream)', async () => {
    const broken = await makeStore('not-json');
    expect(await readScribeOwnerRequirementGaps(broken, 'scribe-gaps-test')).toEqual([]);
    const empty = new MemoryPIArtifactStore();
    expect(await readScribeOwnerRequirementGaps(empty, 'scribe-gaps-test')).toEqual([]);
  });
});

describe('ownerRequirementGaps result carriage (r6 review fix P1-2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } tmpDir = ''; }
  });

  it('post-scribe rejection carries the scribe-declared gaps (PRI-780 pack-missing path) — gaps reach the Owner even on rejection', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-seeded-gaps', 'pain-gaps-001', 'code_tool_hook', 'cand-gaps');
    await sm.close();
    const adapter = new ScriptedAdapter({
      dreamer: (taskId) => dreamerOut(taskId, 'pain-gaps-001'),
      philosopher: philosopherOut,
      scribe: (taskId, priorId) => ({
        ...(scribeOut(taskId, priorId) as Record<string, unknown>),
        ownerRequirementGaps: ['protected/ read access requires confirmation — contract narrowed to write-only gating'],
      }),
      artificer: artificerV2,
      evaluator: evaluatorApproved,
    });
    const capability: CodeRuleCapability = { enabled: true, artificerAdapter: adapter };
    // NO behaviorExamplePack → PRI-780 refusal AFTER the scribe stage.
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-gaps-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: capability,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });

    expect(result.decision).toBe('generation_rejected');
    expect(result.degradationReason).toContain('behavior_example_pack_missing');
    expect(result.ownerRequirementGaps).toEqual(['protected/ read access requires confirmation — contract narrowed to write-only gating']);
  }, 60_000);
});

// ── PRI-1293 R3 (review P1): enqueue-successors dry-run/confirm idempotency ──
//
// RuleHost persists timestamp-suffixed task ids that the orchestrator's
// deterministic successor-id derivation never reproduces. Before the unified
// parentage scan, confirm on a revisionCount=0 chain re-created successors the
// dry-run (all-status index) already saw — duplicating the whole logical chain.
// This test drives the REAL production path end to end: pipeline → sqlite
// persistence → real enqueue-successors command handler → DB assertions.
describe('PRI-1293 R3: enqueue-successors dry-run/confirm idempotency on the real RuleHost chain', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } tmpDir = ''; }
  });

  interface EnqueueOutput {
    actions: { taskId: string; decision: string; successorTaskId?: string; reason?: string }[];
    createdCount: number;
    existingCount: number;
    skippedCount: number;
  }

  async function runEnqueue(confirm: boolean): Promise<EnqueueOutput> {
    const lines: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (msg?: unknown) => { lines.push(String(msg)); };
    console.error = () => undefined;
    try {
      await handleRuntimeInternalizationEnqueueSuccessors({
        workspace: tmpDir,
        json: true,
        ...(confirm ? { confirm: true } : {}),
      });
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = undefined;
    }
    return JSON.parse(lines.join('\n')) as EnqueueOutput;
  }

  async function readAllTasks(): Promise<import('@principles/core/runtime').TaskRecord[]> {
    const verify = new RuntimeStateManager({ workspaceDir: tmpDir });
    await verify.initialize();
    try {
      return await verify.listTasks();
    } finally {
      await verify.close();
    }
  }

  it('dry-run then confirm never duplicate the timestamp-id chain; re-confirm stays idempotent', async () => {
    tmpDir = makeTmpDir();
    const sm = new RuntimeStateManager({ workspaceDir: tmpDir });
    await sm.initialize();
    await seedDreamerWithId(sm, 'dreamer-idem-001', 'pain-test-001');
    await sm.close();

    const adapter = makeAdapter();
    const capability: CodeRuleCapability = { enabled: true, artificerAdapter: adapter };
    const result = await runRuleHostPipeline({
      workspaceDir: tmpDir, painId: 'pain-test-001', runtimeAdapter: adapter,
      channel: 'code_tool_hook', pollIntervalMs: 5, timeoutMs: 1000,
      codeRuleCapability: capability,
      behaviorExamplePack: PIPE_PACK,
      onStoreReady: (store) => { adapter.artifactStore = store; },
    });
    expect(result.decision, JSON.stringify(result)).toBe('candidate_ready_for_owner_review');

    const before = await readAllTasks();
    const countByKind = (tasks: typeof before): Map<string, number> => {
      const m = new Map<string, number>();
      for (const t of tasks) m.set(t.taskKind, (m.get(t.taskKind) ?? 0) + 1);
      return m;
    };
    const beforeCounts = countByKind(before);
    // Chain sanity: exactly one task per stage, all timestamp-suffixed ids the
    // deterministic derivation cannot reproduce.
    expect(beforeCounts.get('dreamer')).toBe(1);
    expect(beforeCounts.get('philosopher')).toBe(1);
    expect(beforeCounts.get('scribe')).toBe(1);
    expect(beforeCounts.get('artificer')).toBe(1);
    expect(beforeCounts.get('evaluator')).toBe(1);
    const philosopher = before.find((t) => t.taskKind === 'philosopher')!;
    const scribe = before.find((t) => t.taskKind === 'scribe')!;
    const artificer = before.find((t) => t.taskKind === 'artificer')!;
    const evaluator = before.find((t) => t.taskKind === 'evaluator')!;
    const actionFor = (out: EnqueueOutput, taskId: string) => out.actions.find((a) => a.taskId === taskId);

    // ── Step D: dry-run — zero writes; existing edges resolve to the REAL ids ──
    const dryRun = await runEnqueue(false);
    const afterDry = await readAllTasks();
    expect(afterDry.length, 'dry-run must be zero-write').toBe(before.length);
    expect(actionFor(dryRun, 'dreamer-idem-001')?.decision).toBe('successor_exists');
    expect(actionFor(dryRun, 'dreamer-idem-001')?.successorTaskId).toBe(philosopher.taskId);
    expect(actionFor(dryRun, philosopher.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(dryRun, philosopher.taskId)?.successorTaskId).toBe(scribe.taskId);
    expect(actionFor(dryRun, scribe.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(dryRun, scribe.taskId)?.successorTaskId).toBe(artificer.taskId);
    expect(actionFor(dryRun, artificer.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(dryRun, artificer.taskId)?.successorTaskId).toBe(evaluator.taskId);
    // Positive control: the evaluator genuinely lacks a rollout successor —
    // dry-run must still promise creation exactly there (proves the scan is
    // not vacuously reporting exists everywhere).
    expect(actionFor(dryRun, evaluator.taskId)?.decision).toBe('would_create_successor');

    // ── Step E: confirm — exactly ONE new row (the rollout), nothing duplicated ──
    const confirm = await runEnqueue(true);
    const afterConfirm = await readAllTasks();
    expect(afterConfirm.length, 'confirm must create only the genuinely missing rollout successor').toBe(before.length + 1);
    const confirmCounts = countByKind(afterConfirm);
    expect(confirmCounts.get('dreamer')).toBe(1);
    expect(confirmCounts.get('philosopher')).toBe(1);
    expect(confirmCounts.get('scribe')).toBe(1);
    expect(confirmCounts.get('artificer')).toBe(1);
    expect(confirmCounts.get('evaluator')).toBe(1);
    const rollouts = afterConfirm.filter((t) => t.taskKind === 'rollout_reviewer');
    expect(rollouts).toHaveLength(1);
    const rolloutPi = hydratePITaskRecord(rollouts[0]!);
    expect(rolloutPi?.parentTaskId).toBe(evaluator.taskId);
    expect(rolloutPi?.channel).toBe('code_tool_hook');
    expect(rollouts[0]!.status).toBe('pending');
    // dry-run / confirm parity on the existing edges — same decision, same real id.
    expect(actionFor(confirm, 'dreamer-idem-001')?.decision).toBe('successor_exists');
    expect(actionFor(confirm, 'dreamer-idem-001')?.successorTaskId).toBe(philosopher.taskId);
    expect(actionFor(confirm, scribe.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(confirm, scribe.taskId)?.successorTaskId).toBe(artificer.taskId);
    expect(actionFor(confirm, artificer.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(confirm, artificer.taskId)?.successorTaskId).toBe(evaluator.taskId);
    expect(actionFor(confirm, evaluator.taskId)?.decision).toBe('successor_created');
    expect(actionFor(confirm, evaluator.taskId)?.successorTaskId).toBe(rollouts[0]!.taskId);

    // ── Step G: re-confirm — fully idempotent, zero new rows anywhere ──
    const reconfirm = await runEnqueue(true);
    const afterReconfirm = await readAllTasks();
    expect(afterReconfirm.length, 're-confirm must not create any further task').toBe(afterConfirm.length);
    expect(actionFor(reconfirm, evaluator.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(reconfirm, evaluator.taskId)?.successorTaskId).toBe(rollouts[0]!.taskId);
    expect(actionFor(reconfirm, scribe.taskId)?.decision).toBe('successor_exists');
    expect(actionFor(reconfirm, scribe.taskId)?.successorTaskId).toBe(artificer.taskId);
  }, 90_000);

  // ── PRI-1293 R3 (review P2): dry-run/confirm 深度门禁一致性矩阵 ──
  // 链构造与 core integration test 11 同源: dreamer + 顺序 parentTaskId 链,
  // depth-pN 的父边数 = N。两路径必须同决策: 9→10 都放行, 10→11 都拒绝,
  // 已有后继不受新增边限制。
  // 每条独立链一个 correlationId — 同 correlation 的多个同 kind 源会竞争同一
  // 确定性后继 id (生产里一个 correlation 只有一条链)。中间节点置 pending:
  // 扫描只选 succeeded 源, 血缘回溯不关心祖先状态, 消除噪声动作。
  async function seedDepthChain(prefix: string, depth: number): Promise<string> {
    const smw = new RuntimeStateManager({ workspaceDir: tmpDir });
    await smw.initialize();
    try {
      const correlationId = `cand-${prefix}`;
      const meta = (parentTaskId?: string) => JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000,
          inputArtifactRefs: [], outputArtifactRefs: [],
          correlationId,
          ...(parentTaskId !== undefined ? { parentTaskId } : {}),
        },
      });
      await smw.createTask({
        taskId: `dreamer-${prefix}-prompt`, taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          pi_metadata: {
            dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000,
            inputArtifactRefs: [], outputArtifactRefs: [], correlationId,
          },
          candidateId: correlationId,
        }),
      });
      for (let i = 1; i <= depth; i++) {
        await smw.createTask({
          taskId: `${prefix}-p${i}`, taskKind: 'philosopher',
          status: i === depth ? 'succeeded' : 'pending',
          attemptCount: i === depth ? 1 : 0, maxAttempts: 3,
          diagnosticJson: meta(i === 1 ? `dreamer-${prefix}-prompt` : `${prefix}-p${i - 1}`),
        });
      }
      return `${prefix}-p${depth}`;
    } finally {
      await smw.close();
    }
  }

  it('depth matrix: 9→10 both allow, 10→11 both refuse with identical structured verdict, existing successor exempt', async () => {
    tmpDir = makeTmpDir();
    const actionFor = (out: EnqueueOutput, taskId: string) => out.actions.find((a) => a.taskId === taskId);
    // (a) 9-edge source → successor would be edge 10: BOTH paths allow.
    const nineEdgeSource = await seedDepthChain('d9', 9);
    // (b) 10-edge source → successor would be edge 11: BOTH paths refuse.
    const tenEdgeSource = await seedDepthChain('d10', 10);
    // (c) 10-edge source WITH existing scribe successor → both successor_exists.
    const tenEdgeWithSucc = await seedDepthChain('d10s', 10);
    const smw = new RuntimeStateManager({ workspaceDir: tmpDir });
    await smw.initialize();
    const existingSuccessorId = 'scribe-d10s-existing';
    try {
      await smw.createTask({
        taskId: existingSuccessorId, taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        diagnosticJson: JSON.stringify({
          pi_metadata: {
            dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000,
            inputArtifactRefs: [], outputArtifactRefs: [],
            parentTaskId: tenEdgeWithSucc, correlationId: 'cand-d10s',
          },
        }),
      });
    } finally {
      await smw.close();
    }

    // ── dry-run matrix ──
    const dry = await runEnqueue(false);
    expect(actionFor(dry, nineEdgeSource)?.decision, JSON.stringify(actionFor(dry, nineEdgeSource))).toBe('would_create_successor');
    const dryB = actionFor(dry, tenEdgeSource);
    expect(dryB?.decision, JSON.stringify(dryB)).toBe('skipped');
    expect(dryB?.reason ?? '').toContain('lineage_refused');
    expect(dryB?.reason ?? '').toContain('successor_would_exceed_depth_limit:11_edges_max_10');
    expect(actionFor(dry, tenEdgeWithSucc)?.decision).toBe('successor_exists');
    expect(actionFor(dry, tenEdgeWithSucc)?.successorTaskId).toBe(existingSuccessorId);

    // ── confirm matrix — byte-identical verdicts on the same edges ──
    const confirm = await runEnqueue(true);
    expect(actionFor(confirm, nineEdgeSource)?.decision).toBe('successor_created');
    const confirmB = actionFor(confirm, tenEdgeSource);
    expect(confirmB?.decision).toBe('skipped');
    expect(confirmB?.reason ?? '').toContain('lineage_refused');
    expect(confirmB?.reason ?? '').toContain('successor_would_exceed_depth_limit:11_edges_max_10');
    expect(actionFor(confirm, tenEdgeWithSucc)?.decision).toBe('successor_exists');
    expect(actionFor(confirm, tenEdgeWithSucc)?.successorTaskId).toBe(existingSuccessorId);

    // 拒绝零写入: depth-10 源没有任何 scribe 后继被创建。
    const tasks = await readAllTasks();
    expect(tasks.some((t) => hydratePITaskRecord(t)?.parentTaskId === tenEdgeSource && t.taskKind === 'scribe')).toBe(false);
    // 9→10 放行确实落库: depth-9 源的 scribe 后继真实存在且 parentTaskId 正确。
    const created = tasks.find((t) => hydratePITaskRecord(t)?.parentTaskId === nineEdgeSource && t.taskKind === 'scribe');
    expect(created, 'depth-9 source successor must be persisted').toBeDefined();
    expect(created?.status).toBe('pending');
  }, 90_000);
});
