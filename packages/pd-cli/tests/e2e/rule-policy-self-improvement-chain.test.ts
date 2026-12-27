/**
 * Task 31 — 阶段 5 验收: the self-improvement chain end to end with a stub model.
 *
 * Every step goes through its real public entry point; only the model boundary is
 * doubled (PiAiRuntimeAdapter prototype methods routed to a controlled stub):
 *
 *   live decisions through the production gate
 *   → Owner labels "拦错了" via the real `pd rule label` Commander parse
 *   → the real consumer cycle scans metrics (shouldRefine wiring) and executes the
 *     real PolicyRefinerRunner, which writes a candidate only after it passes every
 *     Owner-labeled case
 *   → real challenger trial start, real gate judgments for live+challenger
 *   → Owner approves the replacement via the real `pd rule challenger approve` parse
 *   → Owner rolls back via the real `pd rule rollback` parse
 *
 * Negative invariant: without the Owner's authenticated approval the challenger
 * never becomes live — before the trial completes, without --confirm, and without
 * the Owner credential. Mutation target proving sensitivity: making the readiness
 * evaluator's challenger_trial_complete check always pass turns the blocked-approval
 * assertions red.
 *
 * Platform note: assertions never depend on path case, drive letters or line endings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { Command } from 'commander';
import {
  PiAiRuntimeAdapter,
  SqliteActivationStateStore,
  SqliteConnection,
  applyTrajectorySchemaBase,
  computeArtifactDigest,
  getDefaultPdConfig,
  mapPiArtifactRow,
  type PdConfig,
  type PiArtifactRow,
} from '@principles/core/runtime';
import {
  FACT_CATALOG_VERSION,
  COGNITIVE_ACT_REGISTRY_VERSION,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  confirmPolicyAdvisoryDelivered,
  createProductionRuleHostGate,
  liveAdvisoryRuleIdsOf,
  loadActivePolicies,
  readPolicyChallengerStatuses,
  runInternalizationConsumerCycle,
  saveHostToolDeclaration,
  syncPolicyChallengerCandidates,
} from '@principles/host-runtime';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { registerRuleCommand } from '../../src/commands/rule.js';

// ── workspace scaffold ───────────────────────────────────────────────────────

const dirs: string[] = [];
function tempdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ENV_OWNER = 'PD_OWNER_ID';
const ENV_CRED = 'PD_OWNER_CREDENTIAL_ID';
const ENV_KEY = 'BASE_KEY';
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of [ENV_OWNER, ENV_CRED, ENV_KEY]) savedEnv[key] = process.env[key];
  process.env[ENV_OWNER] = 'owner-test';
  process.env[ENV_CRED] = 'cred-test';
  process.env[ENV_KEY] = 'test-key';
});
afterEach(() => {
  for (const key of [ENV_OWNER, ENV_CRED, ENV_KEY]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

const LINEAGE = 'lineage-self-improvement-chain';
const RULE_V1 = 'rule-chain-v1';
const ARTIFACT_V1 = 'art-chain-v1';
const ACTIVATION_V1 = 'act-chain-v1';
const RULE_SHADOW = 'rule-chain-shadow';
const ARTIFACT_SHADOW = 'art-chain-shadow';
const ACTIVATION_SHADOW = 'act-chain-shadow';
const SHADOW_LEAK_PROBE = 'SHADOW-MUST-NOT-LEAK';
const ENFORCEMENT = { start: 'remind' as const, escalateAfterReminders: 1, waiverQuota: 1 };

interface ChainWorkspace {
  readonly gov: string;
  readonly project: string;
  readonly connection: SqliteConnection;
  readonly ledger: SqliteDecisionLedgerStore;
}

function writeToolList(tools: readonly string[]): Record<string, unknown> {
  return { in: { fact: 'action.tool' }, list: { const: [...tools] } };
}

function chainPolicy(tools: readonly string[]): Record<string, unknown> {
  const test = (id: string, origin: string, tool: string, expectation: string): Record<string, unknown> => ({
    id, origin, description: id, facts: { 'action.tool': tool }, expect: expectation,
  });
  return {
    version: 2,
    principleId: 'P-CHAIN-1',
    appliesTo: ['write'],
    trigger: writeToolList(tools),
    obligation: {
      label: 'Verify before editing',
      acts: ['verify'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: ENFORCEMENT,
    extraExemptPrefixes: [],
    messages: { why: 'Edits should be verified so regressions are caught early.' },
    tests: [
      test('source-1', 'source', 'write_file', 'trigger'),
      test('pos-1', 'positive', 'write_file', 'trigger'),
      test('pos-2', 'positive', 'write_file', 'trigger'),
      test('neg-1', 'negative', 'read_file', 'no_trigger'),
      test('neg-2', 'negative', 'bash', 'no_trigger'),
    ],
  };
}

function generationReportShape(): Record<string, unknown> {
  const results = ['source-1', 'pos-1', 'pos-2', 'neg-1', 'neg-2'].map((id) => ({
    id,
    origin: id.startsWith('neg') ? 'negative' : id.startsWith('source') ? 'source' : 'positive',
    expected: id.startsWith('neg') ? 'no_trigger' : 'trigger',
    actual: id.startsWith('neg') ? 'false' : 'true',
    pass: true,
    unknownFactIds: [],
  }));
  return {
    rounds: 1,
    strictness: 'medium',
    triggerBudget: 0.25,
    attempts: [{ round: 1, failures: [] }],
    final: {
      test: { total: results.length, passed: results.length, failed: 0, results },
      matrixFailures: [],
      replay: {
        sourceCaseTriggered: true,
        sourceCaseMissingFactIds: [],
        sessionsWithApplicableActions: 0,
        sessionsFirstTriggered: 0,
        triggerShare: 0,
        judgementTriggerShare: 0,
        judgementTriggerApplicableJudgements: 0,
        judgementTriggerTriggeredJudgements: 0,
        judgementTriggerExcludedSessions: 0,
        unknownShare: 0,
        targetUnprovenShare: 0,
        applicableJudgements: 0,
        unknownJudgements: 0,
        targetUnprovenJudgements: 0,
        simulatedEnforcement: ENFORCEMENT,
        simulatedEnforcementSource: 'suggested',
        firstTriggers: [],
        samples: [],
      },
    },
  };
}

function envelopeV1(): Record<string, unknown> {
  return {
    ruleId: RULE_V1,
    ruleLineageId: LINEAGE,
    rulePolicy: chainPolicy(['write_file', 'edit_file']),
    factCatalogVersion: FACT_CATALOG_VERSION,
    actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
    meta: { ruleId: RULE_V1, versionSequence: 1, ruleLineageId: LINEAGE },
    inputContract: {
      hostCapabilities: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    },
    generationReport: generationReportShape(),
  };
}

/**
 * The shadow rule matches the same write_file events as the live rule but carries a
 * distinctive obligation label. If shadow evaluation ever leaked into live verdicts or
 * reminder text, SHADOW_LEAK_PROBE would surface in the advisory.
 */
function envelopeShadow(): Record<string, unknown> {
  const policy = chainPolicy(['write_file', 'edit_file']) as {
    obligation: { label: string };
    messages: { why: string };
  };
  policy.obligation.label = SHADOW_LEAK_PROBE;
  policy.messages.why = SHADOW_LEAK_PROBE;
  return {
    ruleId: RULE_SHADOW,
    ruleLineageId: 'lineage-chain-shadow',
    rulePolicy: policy,
    factCatalogVersion: FACT_CATALOG_VERSION,
    actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
    meta: { ruleId: RULE_SHADOW, versionSequence: 1, ruleLineageId: 'lineage-chain-shadow' },
    inputContract: {
      hostCapabilities: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    },
    generationReport: generationReportShape(),
  };
}

function makeWorkspace(): ChainWorkspace {
  const gov = tempdir('pd-chain-gov-');
  const project = path.join(gov, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(gov, '.state'), { recursive: true });
  fs.mkdirSync(path.join(gov, '.pd'), { recursive: true });
  const trajectory = new Database(path.join(gov, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory, { views: false });
  trajectory.close();
  const declared = saveHostToolDeclaration(gov, {
    version: 2,
    hostKind: 'codex',
    mappings: [
      { rawToolName: 'write_file', canonicalKind: 'write' },
      { rawToolName: 'edit_file', canonicalKind: 'write' },
      { rawToolName: 'read_file', canonicalKind: 'read' },
    ],
    declaredAt: new Date().toISOString(),
  });
  if (!declared.ok) throw new Error(`host tool declaration failed: ${declared.reason}`);
  // Same ready-profile declaration as the consumer-cycle composition tests: the
  // shipped default pi-ai profile is deliberately needs_setup, and this test
  // doubles the model boundary instead of provisioning a real one.
  const config = getDefaultPdConfig() as PdConfig & { runtimeProfiles: Record<string, unknown> };
  config.runtimeProfiles['pd.default'] = {
    type: 'pi-ai', provider: 'base-prov', model: 'base-model', apiKeyEnv: ENV_KEY,
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  fs.writeFileSync(path.join(gov, '.pd', 'config.yaml'), JSON.stringify(config));
  const connection = new SqliteConnection({ workspaceDir: gov });
  connection.getDb();
  return { gov, project, connection, ledger: new SqliteDecisionLedgerStore(connection) };
}

// Test-only SHORTCUT: pre-seeds the activation AND its approving decision row. It does not prove that the
// approval path writes the digest binding; that is covered by the production-path tests
// (host-runtime production-rulehost-gate-shadow-owner-approval, pd-cli runtime-activation-shadow-owner-binding).
async function seedActivatedArtifact(
  workspace: ChainWorkspace,
  input: {
    readonly artifactId: string;
    readonly activationId: string;
    readonly ruleId: string;
    readonly action: 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate';
    readonly decision: 'promote_live' | 'continue_observing';
    readonly envelope: Record<string, unknown>;
  },
): Promise<void> {
  const row: PiArtifactRow = {
    artifact_id: input.artifactId,
    artifact_kind: 'rule',
    source_task_id: `task-${input.artifactId}`,
    source_principle_id: 'P-CHAIN-1',
    source_rule_id: input.ruleId,
    lineage_artifact_ids: '[]',
    validation_status: 'validated',
    content_json: JSON.stringify(input.envelope),
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:00:00.000Z',
  };
  workspace.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
  await new SqliteActivationStateStore(workspace.connection).recordActivation({
    activationId: input.activationId,
    idempotencyKey: `${input.artifactId}::code_tool_hook`,
    artifactId: input.artifactId,
    channel: 'code_tool_hook',
    action: input.action,
    targetRef: `impl://${input.ruleId}`,
    activatedAt: new Date().toISOString(),
    deactivatedAt: null,
  });
  workspace.connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'test_policy_gate', ?)
  `).run(`dec-${input.activationId}`, input.activationId, input.artifactId, computeArtifactDigest(mapPiArtifactRow(row)), JSON.stringify(ENFORCEMENT), input.decision, '2026-12-08T00:00:01.000Z');
}

async function seedLiveV1(workspace: ChainWorkspace): Promise<void> {
  await seedActivatedArtifact(workspace, {
    artifactId: ARTIFACT_V1,
    activationId: ACTIVATION_V1,
    ruleId: RULE_V1,
    action: 'code_tool_hook_live_activate',
    decision: 'promote_live',
    envelope: envelopeV1(),
  });
  // A shadow policy armed on the same events: it must be evaluated (rows prove it)
  // yet never alter the live verdict or the reminder text.
  await seedActivatedArtifact(workspace, {
    artifactId: ARTIFACT_SHADOW,
    activationId: ACTIVATION_SHADOW,
    ruleId: RULE_SHADOW,
    action: 'code_tool_hook_shadow_activate',
    decision: 'continue_observing',
    envelope: envelopeShadow(),
  });
}

// ── gate driving ─────────────────────────────────────────────────────────────

function makeGate(workspace: ChainWorkspace) {
  return createProductionRuleHostGate({
    hostKind: 'codex',
    projectDir: workspace.project,
    implementationRuntime: {
      evaluateBatch: (rules: readonly unknown[]) => ({
        ok: true as const,
        results: rules.map(() => ({ ok: true as const, result: { decision: 'allow', matched: false, reason: 'ok' } })),
      }),
    },
    rulePolicy: { pdBinary: { bin: 'pd', trusted: ['/opt/pd-test/bin/pd'], source: 'path_lookup' } },
  });
}

let callSequence = 0;
function writeCall(workspace: ChainWorkspace, input: { readonly tool: string; readonly session: string; readonly file?: string }): HostEvent {
  callSequence += 1;
  const target = path.join(workspace.project, input.file ?? 'src/a.ts');
  return {
    kind: 'before_tool_call',
    context: { workspaceDir: workspace.gov, sessionId: input.session, toolName: input.tool, toolCallId: `chain-call-${callSequence}` },
    rawPayload: { toolInput: { toolName: input.tool, params: { path: target, content: 'x' } } },
    source: 'test',
  };
}

function advisoryOf(result: HostEventResult): string | undefined {
  const advisory = result.metadata?.advisory;
  return typeof advisory === 'string' ? advisory : undefined;
}

// ── CLI driving: real Commander registration and parse (cli-7) ───────────────

async function parsePd(argv: readonly string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerRuleCommand(program);
  await program.parseAsync(['node', 'pd', ...argv]);
}

// ── model stub ───────────────────────────────────────────────────────────────

/**
 * Routes the production-constructed PiAiRuntimeAdapter's model boundary to a
 * controlled stub. The stub's "improvement" narrows the trigger list to write_file
 * only, preserving every test verbatim — the exact fix the false-positive evidence
 * motivates. Everything else (validation, the no-regression gate, artifact commit)
 * runs in the real runner.
 */
function stubRefinerModel(): void {
  const { trigger, obligation } = chainPolicy(['write_file']);
  const improved = {
    kind: 'revision',
    policy: { trigger, obligation },
    changeSummary: 'Narrow the trigger to write_file so edit_file calls no longer fire.',
    evidenceUsed: ['owner-labels'],
    suggestedEnforcement: null,
  };
  let runs = 0;
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'startRun').mockImplementation(() => {
    runs += 1;
    return Promise.resolve({ runId: `stub-run-${runs}`, runtimeKind: 'pi-ai', startedAt: new Date().toISOString() });
  });
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'pollRun').mockImplementation((runId: string) => (
    Promise.resolve({ runId, status: 'succeeded', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() })
  ));
  vi.spyOn(PiAiRuntimeAdapter.prototype, 'fetchOutput').mockImplementation((runId: string) => (
    Promise.resolve({ runId, payload: structuredClone(improved) })
  ));
}

// ── persistent-state readers ─────────────────────────────────────────────────

function rows(workspace: ChainWorkspace, sql: string, ...params: readonly string[]): readonly Record<string, unknown>[] {
  const result: unknown = workspace.connection.getDb().prepare(sql).all(...params);
  if (!Array.isArray(result)) throw new Error(`query failed: ${sql}`);
  return result as readonly Record<string, unknown>[];
}

function liveBindings(workspace: ChainWorkspace): readonly string[] {
  return loadActivePolicies(workspace.connection).active
    .filter((policy) => policy.mode === 'live')
    .map((policy) => policy.artifactId);
}

// ── the chain ────────────────────────────────────────────────────────────────

describe('task 31 — RulePolicy self-improvement chain with a stub model', () => {
  it('label → trigger → refine → label cases pass → challenger trial → owner approve → rollback, with durable state at every step', async () => {
    const workspace = makeWorkspace();
    try {
      await seedLiveV1(workspace);
      const gate = makeGate(workspace);

      // ── Step 0: two delivered reminders escalate to real edit_file blocks ──
      // Only the blocks can be labeled "拦错了"; the reminders remain ordinary evidence.
      for (const session of ['fp-session-a', 'fp-session-b']) {
        const result = await gate(writeCall(workspace, { tool: 'edit_file', session }));
        expect(result.decision).toBe('allow');
        expect(advisoryOf(result)).toContain('Verify before editing');
        // The shadow is armed on the same events; its label must never surface in live advisories.
        expect(advisoryOf(result) ?? '').not.toContain(SHADOW_LEAK_PROBE);
        const ruleIds = liveAdvisoryRuleIdsOf(result);
        expect(ruleIds).toContain(RULE_V1);
        const receipt = confirmPolicyAdvisoryDelivered({
          workspaceDir: workspace.gov, projectWorkspacePath: workspace.project, hostKind: 'codex',
          hostSessionId: session, toolCallId: `chain-call-${callSequence}`, ruleIds,
        });
        expect(receipt.ok).toBe(true);
        const blocked = await gate(writeCall(workspace, { tool: 'edit_file', session }));
        expect(blocked.decision).toBe('deny');
      }
      const judgments = rows(
        workspace,
        `SELECT decision_id, rule_id, mode, conclusion, facts_json FROM policy_decisions WHERE rule_id = ? AND mode = 'live' ORDER BY rowid`,
        RULE_V1,
      );
      expect(judgments.map((row) => row.conclusion)).toEqual(['remind', 'block', 'remind', 'block']);
      const liveDecisions = judgments.filter((row) => row.conclusion === 'block');
      expect(liveDecisions).toHaveLength(2);
      for (const row of liveDecisions) {
        expect(JSON.parse(String(row.facts_json))).toMatchObject({ 'action.tool': 'edit_file' });
      }
      // Vacuous-isolation guard: the shadow really was evaluated on the same events —
      // otherwise "shadow does not leak" would prove nothing.
      const shadowRows = rows(
        workspace,
        `SELECT decision_id FROM policy_decisions WHERE rule_id = ? AND mode = 'shadow'`,
        RULE_SHADOW,
      );
      expect(shadowRows.length).toBeGreaterThanOrEqual(4);

      // ── Step 1: the Owner labels both decisions "拦错了" through real CLI parses ──
      for (const row of liveDecisions) {
        await parsePd([
          'rule', 'label',
          '--decision', String(row.decision_id),
          '--label', 'false_positive',
          '--note', 'edit_file patches are already reviewed elsewhere',
          '--workspace', workspace.gov,
        ]);
        expect(process.exitCode ?? 0).toBe(0);
      }
      const labelRows = rows(workspace, `SELECT label_id, target_kind, label, actor_kind FROM policy_labels ORDER BY rowid`);
      expect(labelRows).toHaveLength(2);
      for (const row of labelRows) {
        expect(row).toMatchObject({ target_kind: 'decision', label: 'false_positive', actor_kind: 'owner' });
      }
      const caseRows = rows(workspace, `SELECT case_id, label_id, expect, facts_json FROM policy_label_cases ORDER BY rowid`);
      expect(caseRows).toHaveLength(2);
      for (const row of caseRows) {
        expect(row.expect).toBe('no_trigger');
        expect(JSON.parse(String(row.facts_json))).toMatchObject({ 'action.tool': 'edit_file' });
      }

      // ── Steps 2+3: the real consumer cycle scans metrics, enqueues and executes the
      // real refiner with the stub model; the candidate passes every labeled case ──
      stubRefinerModel();
      const cycleOutcome = await runInternalizationConsumerCycle(workspace.gov, {
        owner: 'test',
        logLabel: 'D1',
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        emitEvent: () => undefined,
      }) as { ran: boolean; taskKind?: string; taskId?: string; skipReason?: string };
      expect(cycleOutcome.ran).toBe(true);
      expect(cycleOutcome.taskKind).toBe('policy_refiner');

      const taskRows = rows(workspace, `SELECT task_id, task_kind, status FROM tasks WHERE task_kind = 'policy_refiner'`);
      expect(taskRows).toHaveLength(1);
      expect(taskRows[0]?.status).toBe('succeeded');

      // Exactly one new artifact: the candidate refined from the labeled v1 lineage.
      // The shadow artifact is a seed, not a refinement product.
      const candidates = rows(
        workspace,
        `SELECT artifact_id, validation_status, lineage_artifact_ids, content_json FROM pi_artifacts WHERE artifact_id NOT IN (?, ?)`,
        ARTIFACT_V1,
        ARTIFACT_SHADOW,
      );
      expect(candidates).toHaveLength(1);
      const candidate = candidates[0];
      if (candidate === undefined) throw new Error('candidate missing');
      expect(candidate.validation_status).toBe('pending');
      expect(JSON.parse(String(candidate.lineage_artifact_ids))).toEqual([ARTIFACT_V1]);
      const candidateContent = JSON.parse(String(candidate.content_json)) as {
        ruleId: string;
        rulePolicy: { trigger: unknown };
        meta: { versionSequence: number; ruleLineageId: string };
        inputContract: { refinementOfArtifactId?: string };
        generationReport?: { final?: { test?: { total: number; passed: number; results: readonly { id: string; pass: boolean }[] } } };
      };
      expect(candidateContent.meta.versionSequence).toBe(2);
      expect(candidateContent.meta.ruleLineageId).toBe(LINEAGE);
      expect(candidateContent.inputContract.refinementOfArtifactId).toBe(ARTIFACT_V1);
      // The committed candidate is the stub model's narrowed revision — proof the model
      // output really flowed through the runner rather than the source being re-committed.
      expect(candidateContent.rulePolicy.trigger).toEqual(writeToolList(['write_file']));
      // "通过全部标注用例" — the persisted generation report proves every Owner-labeled
      // case passed inside the real no-regression gate before the candidate was written.
      const finalTest = candidateContent.generationReport?.final?.test;
      expect(finalTest).toBeDefined();
      expect(finalTest?.passed).toBe(finalTest?.total);
      const labeledResults = finalTest?.results.filter((result) => result.id.startsWith('label_')) ?? [];
      expect(labeledResults.length).toBe(2);
      expect(labeledResults.every((result) => result.pass)).toBe(true);

      const candidateArtifactId = String(candidate.artifact_id);

      // ── Negative gate 1: nothing about the candidacy made anything live ──
      expect(liveBindings(workspace)).toEqual([ARTIFACT_V1]);
      expect(rows(workspace, `SELECT activation_id FROM activations WHERE artifact_id = ?`, candidateArtifactId)).toEqual([]);

      // ── Step 4a: live verdict and reminder text BEFORE the challenger exists ──
      const baselineEvent = writeCall(workspace, { tool: 'write_file', session: 'comparison-session' });
      const baseline = await gate(baselineEvent);
      expect(baseline.decision).toBe('allow');
      const baselineAdvisory = advisoryOf(baseline);
      expect(baselineAdvisory).toContain('Verify before editing');

      // ── Step 4b: the challenger trial starts through the real production sync ──
      const sync = await syncPolicyChallengerCandidates(workspace.gov);
      expect(sync.started).toEqual([candidateArtifactId]);
      const activationRows = rows(
        workspace,
        `SELECT activation_id, action, deactivated_at FROM activations WHERE artifact_id = ?`,
        candidateArtifactId,
      );
      expect(activationRows).toHaveLength(1);
      expect(activationRows[0]).toMatchObject({ action: 'code_tool_hook_challenger_activate', deactivated_at: null });
      const trialDecision = rows(
        workspace,
        `SELECT decision, principal_kind, reason_code FROM activation_decisions WHERE artifact_id = ?`,
        candidateArtifactId,
      );
      expect(trialDecision).toHaveLength(1);
      expect(trialDecision[0]).toMatchObject({ decision: 'continue_observing', principal_kind: 'system_safety', reason_code: 'policy_challenger_trial_start' });

      // ── Step 4c: during the trial the SAME event yields the SAME live verdict and
      // reminder text; the challenger only records its own ledger rows ──
      const duringEvent = writeCall(workspace, { tool: 'write_file', session: 'comparison-session' });
      const during = await gate(duringEvent);
      expect(during.decision).toBe('allow');
      expect(advisoryOf(during)).toBe(baselineAdvisory);
      const modeRows = rows(
        workspace,
        `SELECT DISTINCT mode FROM policy_decisions WHERE host_session_id = 'comparison-session'`,
      ).map((row) => row.mode);
      expect(modeRows).toContain('live');
      expect(modeRows).toContain('challenger');
      const liveOnlyAdvisory = advisoryOf(during) ?? '';
      expect(liveOnlyAdvisory).not.toContain('challenger');

      // ── Negative gate 2: approval is blocked while the trial is incomplete ──
      const earlyStatuses = readPolicyChallengerStatuses(workspace.gov);
      expect(earlyStatuses).toHaveLength(1);
      expect(earlyStatuses[0]?.trial.complete).toBe(false);
      process.exitCode = 0;
      await parsePd([
        'rule', 'challenger', 'approve',
        '--activation-id', earlyStatuses[0]?.activationId ?? '',
        '--confirm',
        '--note', 'trying to approve before the trial completes',
        '--enforcement-start', 'remind',
        '--escalate-after-reminders', '1',
        '--waiver-quota', '1',
        '--workspace', workspace.gov,
      ]);
      expect(process.exitCode).toBe(1);
      expect(liveBindings(workspace)).toEqual([ARTIFACT_V1]);

      // ── Step 5: real gate judgments accumulate the trial budget (50 applicable) ──
      for (let index = 0; index < 50; index += 1) {
        await gate(writeCall(workspace, { tool: 'write_file', session: `trial-session-${index % 5}` }));
      }
      const completedStatuses = readPolicyChallengerStatuses(workspace.gov);
      expect(completedStatuses).toHaveLength(1);
      const completed = completedStatuses[0];
      if (completed === undefined) throw new Error('challenger status missing');
      expect(completed.trial.complete).toBe(true);

      // ── Negative gate 3: without --confirm the CLI refuses; without the Owner
      // credential it refuses; nothing promotes the challenger but the Owner ──
      process.exitCode = 0;
      await parsePd([
        'rule', 'challenger', 'approve',
        '--activation-id', completed.activationId,
        '--note', 'missing confirm flag',
        '--enforcement-start', 'remind',
        '--escalate-after-reminders', '1',
        '--waiver-quota', '1',
        '--workspace', workspace.gov,
      ]);
      expect(process.exitCode).toBe(1);
      expect(liveBindings(workspace)).toEqual([ARTIFACT_V1]);

      delete process.env[ENV_OWNER];
      delete process.env[ENV_CRED];
      process.exitCode = 0;
      await parsePd([
        'rule', 'challenger', 'approve',
        '--activation-id', completed.activationId,
        '--confirm',
        '--note', 'no owner credential present',
        '--enforcement-start', 'remind',
        '--escalate-after-reminders', '1',
        '--waiver-quota', '1',
        '--workspace', workspace.gov,
      ]);
      expect(process.exitCode).toBe(1);
      process.env[ENV_OWNER] = 'owner-test';
      process.env[ENV_CRED] = 'cred-test';
      expect(liveBindings(workspace)).toEqual([ARTIFACT_V1]);
      expect(rows(
        workspace,
        `SELECT decision_id FROM activation_decisions WHERE artifact_id = ? AND decision = 'promote_live'`,
        candidateArtifactId,
      )).toEqual([]);

      // ── Step 6: the Owner approves the replacement through the real CLI parse ──
      process.exitCode = 0;
      await parsePd([
        'rule', 'challenger', 'approve',
        '--activation-id', completed.activationId,
        '--confirm',
        '--note', 'The narrowed trigger passed the trial with fewer false blocks.',
        '--enforcement-start', 'remind',
        '--escalate-after-reminders', '1',
        '--waiver-quota', '1',
        '--workspace', workspace.gov,
      ]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(liveBindings(workspace)).toEqual([candidateArtifactId]);
      const promoteRows = rows(
        workspace,
        `SELECT decision, principal_kind, enforcement_json FROM activation_decisions WHERE artifact_id = ? AND decision = 'promote_live'`,
        candidateArtifactId,
      );
      expect(promoteRows).toHaveLength(1);
      expect(promoteRows[0]?.principal_kind).toBe('configured_owner');
      expect(JSON.parse(String(promoteRows[0]?.enforcement_json))).toEqual(ENFORCEMENT);
      const v1Rows = rows(workspace, `SELECT deactivated_at FROM activations WHERE activation_id = ?`, ACTIVATION_V1);
      expect(v1Rows[0]?.deactivated_at).not.toBeNull();

      // ── Step 7: the Owner rolls back to the previously approved version ──
      process.exitCode = 0;
      await parsePd([
        'rule', 'rollback',
        '--target-artifact-id', ARTIFACT_V1,
        '--current-artifact-id', candidateArtifactId,
        '--confirm',
        '--note', 'Rollback after owner review of the replacement.',
        '--enforcement-start', 'remind',
        '--escalate-after-reminders', '1',
        '--waiver-quota', '1',
        '--workspace', workspace.gov,
      ]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(liveBindings(workspace)).toEqual([ARTIFACT_V1]);
      const rollbackDecisions = rows(
        workspace,
        `SELECT decision, principal_kind FROM activation_decisions WHERE artifact_id = ? AND decision = 'promote_live' ORDER BY rowid`,
        ARTIFACT_V1,
      );
      expect(rollbackDecisions.length).toBeGreaterThanOrEqual(2);
      // The version chain is intact: both artifacts persist with their provenance.
      const chain = rows(
        workspace,
        `SELECT artifact_id, validation_status FROM pi_artifacts WHERE artifact_id IN (?, ?)`,
        ARTIFACT_V1,
        candidateArtifactId,
      );
      expect(chain).toHaveLength(2);
    } finally {
      workspace.connection.close();
    }
  }, 120000);
});
