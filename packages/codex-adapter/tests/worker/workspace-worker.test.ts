import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  ArtificerRunner,
  createPITaskDiagnosticJson,
  createPainSignalBridge,
  createRuntimeStateHandle,
  reconcileWaitingTargetEvidenceTasks,
  getDefaultPdConfig,
  SplitDiagnosticianRunner,
  PrincipleTreeLedgerAdapter,
  DreamerRunner,
  ReuseEvaluationRunner,
  RuntimeStateManager,
  SqliteConnection,
  SqliteDiagnosticianCommitter,
  type RunnerResult,
  type DiagnosticianOutputV2,
} from '@principles/core/runtime';
import { BehaviorExamplePackAssembler, createConsentLedgerSourceMaterialAuthorization, ensureGovernanceSchema, runStage2CorrectionCycle } from '@principles/host-runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { runCodexWorkspaceWorkerCycle } from '../../src/worker/workspace-worker.js';
import { readCodexWorkerLiveness } from '../../src/worker/workspace-worker.js';
import { setCodexTranscriptPortForTest } from '../../src/ingestion/ingestion.js';
import type { CodexCatchUpResult } from '../../src/ingestion/catch-up.js';
import { readCodexTargetTurnEvidence } from '../../src/ingestion/pain-receipt-fallback.js';
import { runHookExecutable, type HookRunResult } from '../helpers/pd-hook-runner.js';
import { writeGrantedCodexConsent } from '../helpers/consent.js';
import { initializeCodexRuntimeBaseline } from '../helpers/runtime-baseline.js';

/**
 * PRI-624 Slice C worker-cycle matrix: the production hook (built dist,
 * fresh subprocess) admits a real correction into a pending Diagnostician
 * task; the worker cycle then drives it with only the LLM boundary spied
 * (the SplitDiagnosticianRunner spy acquires the REAL durable lease, commits
 * through the REAL committer, and marks the task succeeded — everything
 * else is the production path).
 */

const FIXTURES = new URL('../fixtures/g1-contract/', import.meta.url);
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TURN_1 = '01a048ae-b344-7eb2-804b-a2fa34302fb3';
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const CORRECTION = '不要自作主张,这是错的,我说过修改前先调查已有实现';

const dirs: string[] = [];

function scribeNow0(): string {
  return new Date().toISOString();
}

interface WorkerWorkspace {
  root: string;
  codexHome: string;
  transcriptPath: string;
}

function writeConfig(ws: WorkerWorkspace, overrides: { ingestion?: boolean; consumer?: boolean; hostCodex?: boolean; diagnostician?: boolean }): void {
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = overrides.hostCodex ?? true;
  config.features.codex_conversation_ingestion.enabled = overrides.ingestion ?? true;
  config.features.internalization_auto_consumer.enabled = overrides.consumer ?? true;
  config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
  // PRI-638 P1-C: canonical Diagnostician capability switch.
  config.internalAgents = config.internalAgents ?? { defaultRuntime: 'pd.default', agents: {} };
  config.internalAgents.agents = config.internalAgents.agents ?? {};
  config.internalAgents.agents.diagnostician = {
    enabled: overrides.diagnostician ?? true,
    runtimeProfile: config.internalAgents.defaultRuntime,
  };
  // ADR-0029: the shipped default pi-ai profile carries empty placeholders and is
  // deliberately needs_setup. These worker tests lease and run stages, so the
  // workspace declares a ready profile — what an install-configured workspace has.
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'test-provider', model: 'test-model',
    apiKeyEnv: 'PD_WORKER_TEST_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  process.env.PD_WORKER_TEST_KEY = 'test-key';
  fs.writeFileSync(path.join(ws.root, '.pd', 'config.yaml'), JSON.stringify(config));
}

function makeWorkspace(overrides: { ingestion?: boolean; consumer?: boolean; hostCodex?: boolean } = {}): WorkerWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-worker-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(root, '.state'), { recursive: true });
  initializeCodexRuntimeBaseline(root);
  // PRI-1262 review-followup: the live hook consults the FORMAL consent ledger
  // before its first write — a fixture without a granted record degrades
  // before governance_signal_admissions even exists. Carry the granted record
  // a real granted workspace has (flag-off "ZERO transcript I/O" cases are
  // unaffected: the feature flag gate precedes the consent read).
  writeGrantedCodexConsent(root);
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-worker-home-'));
  dirs.push(codexHome);
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  const transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
  fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), transcriptPath);
  const ws: WorkerWorkspace = { root, codexHome, transcriptPath };
  writeConfig(ws, overrides);
  return ws;
}

async function runHook(ws: WorkerWorkspace, payload: Record<string, unknown>): Promise<HookRunResult> {
  return runHookExecutable(ws.codexHome, JSON.stringify(payload), { timeoutMs: 20_000 });
}

function correctionPayload(ws: WorkerWorkspace, turnId = TURN_1): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: turnId,
    transcript_path: ws.transcriptPath,
    cwd: ws.root,
    hook_event_name: 'UserPromptSubmit',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    prompt: CORRECTION,
  };
}

function trajectoryOf(root: string): Database.Database {
  return new Database(path.join(root, '.state', 'trajectory.db'));
}

function stateDbOf(root: string): Database.Database {
  return new Database(path.join(root, '.pd', 'state.db'), { readonly: true });
}

interface TaskRow { task_id: string; task_kind: string; status: string; attempt_count: number; max_attempts: number; input_ref: string | null; lease_owner: string | null; lease_expires_at: string | null }

function diagnosticianTask(root: string): TaskRow | undefined {
  const db = stateDbOf(root);
  try {
    return db.prepare("SELECT task_id, task_kind, status, attempt_count, max_attempts, input_ref, lease_owner, lease_expires_at FROM tasks WHERE task_kind = 'diagnostician'").get() as TaskRow | undefined;
  } finally {
    db.close();
  }
}

function candidateCount(root: string): number {
  const db = stateDbOf(root);
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM principle_candidates').get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function runCount(root: string, taskId: string): number {
  const db = stateDbOf(root);
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE task_id = ?').get(taskId) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

/** A schema-valid DiagnosticianOutputV2 the fake diagnosis produces. */
function fakeDiagnosis(taskId: string): DiagnosticianOutputV2 {
  return {
    valid: true,
    diagnosisId: `diag-${taskId}`,
    summary: '重复未调查既有实现即修改',
    rootCause: 'People: 修改前未调查既有实现',
    violatedPrinciples: [],
    evidence: [
      { sourceRef: 'codex:correction', note: 'owner correction text' },
      { sourceRef: 'codex:transcript', note: 'correction turn observed' },
    ],
    recommendations: [
      { kind: 'principle', description: '修改前先调查已有实现', abstractedPrinciple: '修改前先调查已有实现', recommendationRef: 'principle-1' },
    ],
    confidence: 0.9,
    schemaVersion: 'diagnostician-output-v2',
  };
}

/**
 * Fake the LLM boundary with REAL semantics: acquire the durable lease
 * through the production lease manager, commit the diagnosis through the
 * production committer (idempotent key), mark the task succeeded.
 * lease_conflict → structured failed result, exactly like the real
 * SplitDiagnosticianRunner.
 */
function spySplitPipelineSuccess(ws: WorkerWorkspace): { calls: string[] } {
  const calls: string[] = [];
  vi.spyOn(SplitDiagnosticianRunner.prototype, 'run').mockImplementation(async function (this: unknown, taskId: string) {
    calls.push(taskId);
    const self = this as unknown as { stateManager: RuntimeStateManager };
    const owner = 'split-diagnostician-orchestrator';
    try {
      // The lease manager owns run-id assignment (attempt_number stays globally
      // sequential per task while attempt_count is epoch-local — SPEC-PRI-1047)
      // and mints the fencing token, so the acquisition itself is the source of
      // the execution identity (SPEC §5.3).
      const leased = await self.stateManager.acquireLeaseDetailed({ taskId, owner, runtimeKind: 'pi-ai' });
      const fence = { taskId, owner, leaseGeneration: leased.leaseGeneration };
      const runId = leased.runId;
      const connection = new SqliteConnection(ws.root);
      try {
        // Match DiagRouterRunner's persisted contract: updateRunOutput marks
        // this lease-created run succeeded with the schema-valid payload
        // before the committer links its artifact/candidates to sourceRunId.
        await self.stateManager.updateRunOutput(runId, JSON.stringify(fakeDiagnosis(taskId)));
        const committer = new SqliteDiagnosticianCommitter(connection);
        await committer.commit({ runId, taskId, output: fakeDiagnosis(taskId), idempotencyKey: `${taskId}:${runId}` });
      } finally {
        try { connection.close(); } catch { /* best-effort */ }
      }
      await self.stateManager.markTaskSucceeded(taskId, `diagnostician://${runId}`, fence, runId);
      return { status: 'succeeded', taskId, attemptCount: leased.task.attemptCount, output: fakeDiagnosis(taskId) };
    } catch (error) {
      const category = (error as { category?: string }).category;
      if (category === 'lease_conflict') {
        return { status: 'failed', taskId, errorCategory: 'lease_conflict', failureReason: 'Task is leased by another consumer', attemptCount: 1 };
      }
      return { status: 'failed', taskId, errorCategory: 'execution_failed', failureReason: String(error).slice(0, 200), attemptCount: 1 };
    }
  });
  return { calls };
}

beforeEach(() => {
  vi.restoreAllMocks();
  // Safety net for every test: the downstream dreamer LLM boundary is never
  // the subject here — a spied no-op keeps the shared consumer cycle from
  // spawning real host runtimes.
  vi.spyOn(DreamerRunner.prototype, 'run').mockImplementation(async (taskId: string) => ({
    status: 'failed', taskId, errorCategory: 'execution_failed', failureReason: 'test double: dreamer not under test', attemptCount: 1,
  }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  setCodexTranscriptPortForTest(null);
  // Release any cached-bridge handles the cycle created before removing temp
  // dirs; Windows may also release closed SQLite handles asynchronously, so
  // cleanup retries briefly before declaring a pinned file (a real leak).
  const { disposePainSignalBridgesForWorkspace } = await import('@principles/core/runtime');
  for (const dir of [...dirs]) {
    await disposePainSignalBridgesForWorkspace(dir).catch(() => {});
  }
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const dir of dirs.splice(0)) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await sleep(150);
      }
    }
    if (lastError !== null) {
      const probe: string[] = [];
      try {
        const pdDir = path.join(dir, '.pd');
        for (const entry of fs.readdirSync(pdDir)) {
          try { fs.rmSync(path.join(pdDir, entry), { force: true }); probe.push(`${entry}:ok`); } catch { probe.push(`${entry}:LOCKED`); }
        }
      } catch { probe.push('.pd:unreadable'); }
      throw new Error(`cleanup EPERM on ${dir} after retries: ${probe.join(',')} :: ${String(lastError).slice(0, 120)}`);
    }
  }
});

/**
 * §6.2.2 post-switch: the hook leaves a correction pending; the Stage-2 settle
 * (scripted confirming judge — a stand-in, NOT real-model evidence) admits it,
 * exactly as the worker cycle's governance step would.
 */
async function settlePendingCorrections(ws: WorkerWorkspace): Promise<void> {
  for (let cycle = 0; cycle < 12; cycle += 1) {
    const report = await runStage2CorrectionCycle({
      workspaceDir: ws.root,
      classifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.95, reason: 'seeded confirmation' }),
    });
    if (!report.ok) throw new Error(`stage-2 settle failed: ${report.reason ?? JSON.stringify(report)}`);
    if (report.claimed === 0 || (report.admitted === 0 && report.stillPending > 0)) break;
  }
}

/** Drive the real hook to admit ONE correction and leave a pending diagnostician task. */
async function seedAdmittedPendingTask(ws: WorkerWorkspace): Promise<{ painId: string; taskId: string }> {
  const result = await runHook(ws, correctionPayload(ws));
  expect(result.status).toBe(0);
  await settlePendingCorrections(ws);
  const db = trajectoryOf(ws.root);
  const pain = db.prepare('SELECT canonical_pain_id FROM pain_events').get() as { canonical_pain_id: string } | undefined;
  const marker = db.prepare('SELECT diagnostician_task_id FROM governance_signal_admissions').get() as { diagnostician_task_id: string } | undefined;
  db.close();
  expect(pain?.canonical_pain_id).toMatch(/^pain_host_[0-9a-f]{64}$/);
  expect(marker?.diagnostician_task_id).toBe(`diagnosis_${pain?.canonical_pain_id}`);
  const task = diagnosticianTask(ws.root);
  expect(task).toMatchObject({ status: 'pending', attempt_count: 0 });
  return { painId: pain?.canonical_pain_id ?? '', taskId: marker?.diagnostician_task_id ?? '' };
}

describe('worker cycle — SPEC §13 flag ladder (matrix B)', () => {
  it.each([true, false])('T10: an exact, independently witnessed target recovers once (trusted=%s)', async (trusted) => {
    const ws = makeWorkspace({ ingestion: true });
    const { submitPainCapability } = await import('@principles/core/runtime/pain-submit-capability');
    const painId = 'mcp_1700000000051_7f000051';
    const taskId = 'diagnosis_' + painId;
    const sessionId = 'codex-t10-synthetic-session';
    const target = 'codex-synthetic-action-a';
    const reporting = 'codex-synthetic-report-c';
    const receipt = await submitPainCapability({
      workspaceDir: ws.root,
      stateDir: path.join(ws.root, '.state'),
      painId, taskId, hostKind: 'codex',
      // Synthetic trusted boundary input; a session/target hint alone is not proof.
      verifyHostSession: () => ({
        status: 'verified', sessionId, submissionTurnId: reporting, targetTurnId: target,
        ...(trusted ? { toolCallId: 'synthetic-codex-t10-call' } : {}),
      }),
    }, {
      targetTurnId: target,
      reason: 'Anchor: agent instruction. Observed: behavior. Deviation: mismatch.',
      anchorType: 'agent_instruction',
      anchorRef: 'AGENTS.md#safety',
      painType: 'user_frustration',
    });
    expect(receipt).toMatchObject({ status: 'submitted', taskId });
    if (trusted) expect(receipt.sessionAssociation).toMatchObject({ sessionId, targetTurnId: target });
    else expect(receipt.sessionAssociation).not.toHaveProperty('targetTurnId');

    for (let cycle = 0; cycle < 2; cycle++) {
      const report = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(report.mode).toBe('ready');
      expect(report.report?.diagnostician).toBeNull();
      expect(report.report?.targetEvidenceReconcile).toMatchObject({
        checked: trusted ? 1 : 0, flipped: 0, stillWaiting: trusted ? 1 : 0,
      });
      expect(diagnosticianTask(ws.root)).toMatchObject({ task_id: taskId, input_ref: painId, status: 'pending', attempt_count: 0 });
    }

    const db = trajectoryOf(ws.root);
    const targetKey = `codex|${sessionId}|${target}|assistant_turn`;
    try {
      ensureGovernanceSchema(db);
      const now = new Date().toISOString();
      const insert = db.prepare("INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES ('codex', ?, ?, ?, ?)")
        .run(sessionId, sessionId, now, now);
      const write = db.prepare(`INSERT INTO governance_observations
        (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key,
         source_order, visible_text, source, completeness, retention_class, observed_at)
        VALUES (?, 'codex', ?, ?, ?, 'assistant_turn', ?, ?, ?, 'codex-transcript', 'complete', 'operational', ?)`);
      write.run(insert.lastInsertRowid, sessionId, sessionId, target, targetKey, 1, 'CODEx-SYNTHETIC-ACTION-A', now);
      write.run(insert.lastInsertRowid, sessionId, sessionId, reporting, `codex|${sessionId}|${reporting}|assistant_turn`, 2, 'WRONG-REPORT-C', now);
    } finally { db.close(); }

    // Real host reader, consent ledger and reconciliation transaction; stop
    // before the downstream model stage, and reopen the state for replay.
    for (let pass = 0; pass < 2; pass++) {
      const h = await createRuntimeStateHandle({ workspaceDir: ws.root, readonly: false, bootstrapIfMissing: false });
      try {
        const reconciled = await reconcileWaitingTargetEvidenceTasks({
          stateManager: h.stateManager, hostKind: 'codex', nowIso: new Date().toISOString(),
          sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(ws.root),
          readTargetTurnEvidence: (s, t) => readCodexTargetTurnEvidence(ws.root, s, t),
        });
        const didBackfill = trusted && pass === 0 ? 1 : 0;
        expect(reconciled).toMatchObject({ checked: didBackfill, flipped: didBackfill, backfilled: didBackfill });
        const task = await h.stateManager.getTask(taskId);
        expect(task).toMatchObject({ inputRef: painId, status: 'pending', attemptCount: 0 });
        const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}');
        expect(diagnostic.evidence).toEqual(trusted ? [{ sourceRef: 'governance_observation:' + targetKey, note: 'CODEx-SYNTHETIC-ACTION-A' }] : []);
        expect(diagnostic.recovery?.state).toBe(trusted ? 'ready_for_diagnosis' : 'waiting_for_receipt');
        expect(await h.stateManager.listTasks({ taskKind: 'diagnostician' })).toHaveLength(1);
        expect(await h.stateManager.runStore.listRunsByTask(taskId)).toEqual([]);
      } finally { await h.close(); }
    }
  });

  it('host.codex=false → paused, no steps run', async () => {
    const ws = makeWorkspace({ hostCodex: false });
    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.mode).toBe('paused');
    expect(result.reason).toBe('host.codex_disabled');
    expect(result.report).toBeUndefined();
  });

  it('workspace missing → degraded, nothing mutated', async () => {
    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: path.join(os.tmpdir(), 'pd-definitely-missing-ws'), env: {} });
    expect(result.mode).toBe('degraded');
    expect(result.reason).toBe('workspace_missing');
  });

  it('missing state.db → degraded without implicit bootstrap, with explicit init guidance', async () => {
    const ws = makeWorkspace();
    const stateDbPath = path.join(ws.root, '.pd', 'state.db');
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(`${stateDbPath}${suffix}`, { force: true });
    }
    expect(fs.existsSync(stateDbPath)).toBe(false);

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });

    expect(result.mode).toBe('degraded');
    expect(result.reason).toContain('diagnostician_execution_failed:[storage_unavailable] state.db does not exist');
    expect(result.nextAction).toContain('pd runtime init --confirm --workspace <dir>');
    expect(fs.existsSync(stateDbPath)).toBe(false);
  });

  it('PRI-813 (CodeRabbit CR-2): declaration persist failure degrades and SKIPS the downstream cycle (no Codex activation can be created without codex.json)', async () => {
    // Pre-fix negative control: the old code warned and still ran the
    // downstream internalization cycle, which could create RuleCode
    // activations on a workspace whose promotion would then fall back to the
    // OpenClaw liveness contract (false capability PASS).
    const ws = makeWorkspace({ ingestion: true, consumer: true });
    // Block the declarations directory with a regular file so
    // saveHostToolDeclaration cannot create codex.json.
    fs.writeFileSync(path.join(ws.root, '.pd', 'host-tool-semantics'), 'not a directory');
    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.mode).toBe('degraded');
    expect(result.reason).toContain('host_tool_declaration_persist_failed');
    expect(result.report?.downstream).toBeNull();
  });

  it('codex_conversation_ingestion=false → ZERO transcript I/O while reconcile + diagnostician still run', async () => {
    const ws = makeWorkspace({ ingestion: true });
    await seedAdmittedPendingTask(ws);
    // Flip ingestion off AFTER seeding; remove the sessions root so even a
    // directory walk would have to surface — a clean skip proves the gate.
    writeConfig(ws, { ingestion: false });
    fs.rmSync(path.join(ws.codexHome, 'sessions'), { recursive: true, force: true });
    const readCalls: string[] = [];
    setCodexTranscriptPortForTest({ read: (args: { canonicalPath: string }) => { readCalls.push(args.canonicalPath); throw new Error('must not read'); } });
    const spy = spySplitPipelineSuccess(ws);

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.mode).toBe('ready');
    expect(readCalls).toEqual([]);
    const catchUp = result.report?.catchUp as CodexCatchUpResult;
    expect(catchUp).toMatchObject({ status: 'skipped', reason: 'feature_disabled' });
    // Reconciliation and execution are NOT gated by the ingestion flag.
    expect(result.report?.reconcile).toMatchObject({ ok: true });
    expect(result.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    void spy;
  });

  it('internalization_auto_consumer=false → paused: NO lease, NO LLM, but catch-up attempt + reconcile continue', async () => {
    const ws = makeWorkspace({ consumer: false });
    await seedAdmittedPendingTask(ws);
    const spy = spySplitPipelineSuccess(ws);

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.mode).toBe('paused');
    expect(result.reason).toBe('internalization_auto_consumer_disabled');
    expect(spy.calls).toEqual([]);
    expect(result.report?.diagnostician).toBeNull();
    expect(result.report?.downstream).toBeNull();
    expect(result.report?.reconcile).toMatchObject({ ok: true });
    expect(result.report?.catchUp).toBeDefined();
    const task = diagnosticianTask(ws.root);
    expect(task).toMatchObject({ status: 'pending' }); // execution paused ≠ evidence frozen; manual path available
  });
});

describe('worker cycle — diagnostician terminal closure (matrix C, acceptance #1)', () => {
  it('an admitted pain reaches terminal diagnosis exactly once, with 0 LLM inside the hook', async () => {
    const ws = makeWorkspace();
    // The hook admitted the pain and returned with the task still pending —
    // proving no LLM ran inside the hook; the worker closes it.
    const { taskId } = await seedAdmittedPendingTask(ws);
    const spy = spySplitPipelineSuccess(ws);

    const first = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(first.mode).toBe('ready');
    expect(first.report?.diagnostician).toMatchObject({ taskId, status: 'succeeded' });
    expect(candidateCount(ws.root)).toBe(1);
    // The real bridge committed candidates + seeded the downstream dreamer task.
    const db = stateDbOf(ws.root);
    const dreamerSeeded = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'dreamer'").get() as { n: number };
    db.close();
    expect(dreamerSeeded.n).toBeGreaterThanOrEqual(1);

    // Second cycle: nothing pending — exactly once, no duplicate candidate.
    const second = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(second.report?.diagnostician).toBeNull();
    expect(candidateCount(ws.root)).toBe(1);
    expect(spy.calls).toEqual([taskId]);
    expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'succeeded' });
  });

  it('live lease held by another worker (not expired) → skipped, not stolen, no duplicate run', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    const stateManager = new RuntimeStateManager({ workspaceDir: ws.root });
    await stateManager.initialize();
    await stateManager.acquireLease({ taskId, owner: 'another-worker', runtimeKind: 'pi-ai', durationMs: 300_000 });
    await stateManager.close();
    const spy = spySplitPipelineSuccess(ws);

    await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(spy.calls).toEqual([]); // leased-valid task is not even attempted
    expect(candidateCount(ws.root)).toBe(0);
    expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'leased', lease_owner: 'another-worker' });
  });

  it('EXPIRED lease → sweep flips it to retry_wait (fresh backoff), then the worker executes after the deadline', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    const stateManager = new RuntimeStateManager({ workspaceDir: ws.root });
    await stateManager.initialize();
    await stateManager.acquireLease({ taskId, owner: 'dead-worker', runtimeKind: 'pi-ai', durationMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stateManager.close();
    const spy = spySplitPipelineSuccess(ws);

    // Cycle 1: the recovery sweep flips the expired lease to retry_wait with a
    // NEW backoff deadline — the worker correctly does not execute yet.
    const first = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(first.report?.diagnostician).toMatchObject({ taskId, status: 'skipped', message: 'retry_wait_pending' });
    expect(spy.calls).toEqual([]);
    expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'retry_wait' });

    // Backoff elapsed → the worker converges the crashed task.
    const writer = new Database(path.join(ws.root, '.pd', 'state.db'));
    writer.prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?').run(new Date(Date.now() - 60_000).toISOString(), taskId);
    writer.close();
    const second = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(second.report?.diagnostician).toMatchObject({ taskId, status: 'succeeded' });
    expect(spy.calls).toEqual([taskId]);
    expect(candidateCount(ws.root)).toBe(1);
  });
});

describe('worker cycle — Reuse Review Gate park reporting (PRI-917 v0.3.3 review fix P2-2)', () => {
  it('a parked candidate reaches the report as reuseReviewRequiredCandidateIds with a degraded status', async () => {
    const ws = makeWorkspace();
    // Enable the auto-path gate on a ready pi-ai profile and seed a principle
    // whose text CJK-bigram-matches the candidate text, so the lexical
    // shortlist is non-empty and the gate consults the (spied) evaluation.
    const config = JSON.parse(fs.readFileSync(path.join(ws.root, '.pd', 'config.yaml'), 'utf8'));
    config.runtimeProfiles = config.runtimeProfiles ?? {};
    config.runtimeProfiles['test.eval'] = { type: 'pi-ai', provider: 'test-provider', model: 'test-model', apiKeyEnv: 'PD_WORKER_REUSE_TEST_KEY' };
    config.reuseEvaluation = { enabled: true, runtimeProfile: 'test.eval' };
    fs.writeFileSync(path.join(ws.root, '.pd', 'config.yaml'), JSON.stringify(config));
    process.env.PD_WORKER_REUSE_TEST_KEY = 'test-key';
    try {
      addPrincipleToLedger(path.join(ws.root, '.state'), {
        id: 'p-dup-target',
        version: 1,
        text: '修改前先调查已有实现',
        triggerPattern: '修改前',
        action: '先调查已有实现再动手',
        status: 'active',
        priority: 'P1',
        scope: 'general',
        evaluability: 'manual_only',
        valueScore: 0.5,
        adherenceRate: 0.8,
        painPreventedCount: 0,
        derivedFromPainIds: [],
        ruleIds: [],
        conflictsWithPrincipleIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      spySplitPipelineSuccess(ws);
      // The semantic evaluation LLM boundary: recommend reuse of the seeded
      // principle. Everything around it is the production path.
      vi.spyOn(ReuseEvaluationRunner.prototype, 'recommend').mockResolvedValue({
        recommendation: 'reuse',
        selectedPrincipleId: 'p-dup-target',
        confidence: 0.9,
        rationale: 'same experience',
      });

      const { taskId } = await seedAdmittedPendingTask(ws);
      const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });

      expect(result.report?.diagnostician).toMatchObject({ taskId, status: 'degraded' });
      const parked = result.report?.diagnostician?.reuseReviewRequiredCandidateIds;
      expect(parked).toBeDefined();
      expect(parked).toHaveLength(1);
      // The park wrote NOTHING: zero ledger entries, candidate stays pending,
      // and no dreamer task was seeded for it.
      expect(candidateCount(ws.root)).toBe(1);
      const db = stateDbOf(ws.root);
      try {
        const dreamerSeeded = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'dreamer'").get() as { n: number };
        expect(dreamerSeeded.n).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      delete process.env.PD_WORKER_REUSE_TEST_KEY;
    }
  });
});

describe('worker cycle — SPEC §18 scenario 12: provider failure and recovery without duplicate candidates', () => {
  it('provider outage → retry_wait with preserved budget; backoff elapsed → next cycle succeeds; exactly one candidate', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);

    // Provider failure: acquire the lease, mark retry_wait (attempts=1), return retried.
    vi.spyOn(SplitDiagnosticianRunner.prototype, 'run').mockImplementation(async function (this: unknown) {
      const self = this as unknown as { stateManager: RuntimeStateManager };
      const owner = 'split-diagnostician-orchestrator';
      const leased = await self.stateManager.acquireLeaseDetailed({ taskId, owner, runtimeKind: 'pi-ai' });
      await self.stateManager.markTaskRetryWait(
        taskId,
        'timeout',
        'provider timeout (simulated)',
        { taskId, owner, leaseGeneration: leased.leaseGeneration },
        leased.runId,
      );
      return { status: 'retried', taskId, errorCategory: 'timeout', failureReason: 'provider timeout (simulated)', attemptCount: leased.task.attemptCount };
    });

    const first = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(first.report?.diagnostician).toMatchObject({ status: 'retried' });
    expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'retry_wait', attempt_count: 1 });

    // Backoff window NOT elapsed: the next cycle must NOT run it again.
    const second = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(second.report?.diagnostician).toMatchObject({ status: 'skipped', message: 'retry_wait_pending' });
    expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'retry_wait', attempt_count: 1 });

    // Backoff elapsed (retry deadline passed): recovery converges — no duplicate candidate.
    const writer = new Database(path.join(ws.root, '.pd', 'state.db'));
    writer.prepare('UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?').run(new Date(Date.now() - 60_000).toISOString(), taskId);
    writer.close();
    vi.restoreAllMocks();
    vi.spyOn(DreamerRunner.prototype, 'run').mockImplementation(async (id: string) => ({
      status: 'failed', taskId: id, errorCategory: 'execution_failed', failureReason: 'test double', attemptCount: 1,
    }));
    const spy = spySplitPipelineSuccess(ws);
    const third = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(third.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    expect(spy.calls).toEqual([taskId]);
    expect(candidateCount(ws.root)).toBe(1);
    expect(runCount(ws.root, taskId)).toBe(2); // attempt 1 failed + attempt 2 succeeded — nothing more
  });

  it('review P1: an old retry_wait inside its backoff does not starve a younger elapsed one (no head-of-line blocking)', async () => {
    const ws = makeWorkspace();
    await seedAdmittedPendingTask(ws); // task A — oldest
    const secondHook = await runHook(ws, correctionPayload(ws, `${TURN_1.slice(0, 8)}-hol-second`));
    expect(secondHook.status).toBe(0); // task B — newer
    // §6.2.2: settle task B into a pending diagnostician task (A is older).
    await settlePendingCorrections(ws);
    const db = stateDbOf(ws.root);
    const rows = db.prepare("SELECT task_id FROM tasks WHERE task_kind = 'diagnostician' AND status = 'pending' ORDER BY updated_at ASC").all() as Array<{ task_id: string }>;
    db.close();
    expect(rows).toHaveLength(2);
    const [taskA, taskB] = rows;
    expect(taskA).toBeDefined();
    expect(taskB).toBeDefined();
    // Both become retry_wait; A's backoff has NOT elapsed, B's HAS.
    const writer = new Database(path.join(ws.root, '.pd', 'state.db'));
    writer.prepare('UPDATE tasks SET status = ?, lease_expires_at = ?, attempt_count = 1 WHERE task_id = ?').run('retry_wait', new Date(Date.now() + 10 * 60_000).toISOString(), taskA.task_id);
    writer.prepare('UPDATE tasks SET status = ?, lease_expires_at = ?, attempt_count = 1 WHERE task_id = ?').run('retry_wait', new Date(Date.now() - 60_000).toISOString(), taskB.task_id);
    writer.close();

    const spy = spySplitPipelineSuccess(ws);
    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(spy.calls).toEqual([taskB.task_id]); // the ELIGIBLE one runs
    expect(result.report?.diagnostician).toMatchObject({ taskId: taskB.task_id, status: 'succeeded' });
    // A stays waiting with its budget untouched.
    expect(diagnosticianTask(ws.root)).toMatchObject({ task_id: taskA.task_id, status: 'retry_wait', attempt_count: 1 });
  });
});

describe('worker cycle — aggregated mode (review P1)', () => {
  it('a failed diagnostician surfaces the cycle as degraded with a structured reason', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    vi.spyOn(SplitDiagnosticianRunner.prototype, 'run').mockImplementation(async () => ({
      status: 'failed', taskId, errorCategory: 'execution_failed', failureReason: 'provider 500 (simulated)', attemptCount: 1,
    }));

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.mode).toBe('degraded');
    expect(result.reason).toContain('diagnostician_failed');
    expect(result.report?.diagnostician).toMatchObject({ taskId, status: 'failed', errorCategory: 'execution_failed' });
  });

  it('a lease_conflict diagnostician failure is contention, NOT degradation', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    vi.spyOn(SplitDiagnosticianRunner.prototype, 'run').mockImplementation(async () => ({
      status: 'failed', taskId, errorCategory: 'lease_conflict', failureReason: 'Task is leased by another consumer', attemptCount: 1,
    }));

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.mode).toBe('ready');
    expect(result.report?.diagnostician).toMatchObject({ taskId, status: 'failed', errorCategory: 'lease_conflict' });
  });
});

describe('worker cycle — backlog bound (matrix E)', () => {
  it('two pending diagnostics → exactly ONE executes per cycle, later cycles converge', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    const secondHook = await runHook(ws, correctionPayload(ws, `${TURN_1.slice(0, 8)}-second-turn`));
    expect(secondHook.status).toBe(0);
    // §6.2.2: task B settles into a pending diagnostician task too.
    await settlePendingCorrections(ws);
    const db = stateDbOf(ws.root);
    const count = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician' AND status = 'pending'").get() as { n: number };
    db.close();
    expect(count.n).toBe(2);

    const spy = spySplitPipelineSuccess(ws);
    const cycle1 = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(spy.calls).toHaveLength(1);
    expect(cycle1.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    const cycle2 = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(spy.calls).toHaveLength(2);
    expect(cycle2.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    expect(candidateCount(ws.root)).toBe(2);
    expect(taskId.length).toBeGreaterThan(0);
  });
});

describe('worker cycle — concurrent consumers (matrix G)', () => {
  it('two worker cycles racing one ready task → exactly one lease, one execution, one candidate set', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    const spy = spySplitPipelineSuccess(ws);

    const [a, b] = await Promise.all([
      runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } }),
      runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } }),
    ]);
    // The durable lease admitted exactly one execution: at most one of the two
    // cycles executed (the loser either hit lease_conflict or arrived after
    // the task went terminal and found nothing pending).
    expect(spy.calls.length).toBeGreaterThanOrEqual(1);
    expect(spy.calls.length).toBeLessThanOrEqual(2);
    const statuses = [a.report?.diagnostician?.status, b.report?.diagnostician?.status].filter((value) => value !== undefined && value !== null);
    expect(statuses).toContain('succeeded');
    expect(statuses.filter((value) => value === 'succeeded')).toHaveLength(1);
    expect(candidateCount(ws.root)).toBe(1);
    expect(runCount(ws.root, taskId)).toBe(1);
    expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'succeeded' });
  });
});

describe('worker cycle — multi-workspace isolation (matrix H)', () => {
  it('workspace A execution never touches workspace B state', async () => {
    const wsA = makeWorkspace();
    const wsB = makeWorkspace({ consumer: false });
    await seedAdmittedPendingTask(wsA);
    await seedAdmittedPendingTask(wsB);

    const spy = spySplitPipelineSuccess(wsA);
    const resultA = await runCodexWorkspaceWorkerCycle({ workspaceDir: wsA.root, env: { CODEX_HOME: wsA.codexHome } });
    const resultB = await runCodexWorkspaceWorkerCycle({ workspaceDir: wsB.root, env: { CODEX_HOME: wsB.codexHome } });

    expect(resultA.mode).toBe('ready');
    expect(resultB.mode).toBe('paused');
    expect(spy.calls).toHaveLength(1); // only workspace A's task
    expect(candidateCount(wsA.root)).toBe(1);
    expect(candidateCount(wsB.root)).toBe(0);
    expect(diagnosticianTask(wsB.root)).toMatchObject({ status: 'pending' }); // paused ≠ evidence mutation
  });
});

describe('worker cycle — reconciliation reuse (matrix D: Slice B seam)', () => {
  it('crash-before-link (Case B) is repaired by the worker cycle without creating a second task', async () => {
    const ws = makeWorkspace();
    const { taskId } = await seedAdmittedPendingTask(ws);
    // Simulate the crash window: the marker lost its link.
    const db = trajectoryOf(ws.root);
    db.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    db.close();

    const spy = spySplitPipelineSuccess(ws);
    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.report?.reconcile).toMatchObject({ ok: true, linksRepaired: 1 });
    const after = trajectoryOf(ws.root);
    const marker = after.prepare('SELECT diagnostician_task_id FROM governance_signal_admissions').get() as { diagnostician_task_id: string } | undefined;
    after.close();
    expect(marker?.diagnostician_task_id).toBe(taskId);
    const state = stateDbOf(ws.root);
    const tasks = state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get() as { n: number };
    state.close();
    expect(tasks.n).toBe(1);
    expect(spy.calls).toEqual([taskId]);
  });
});

describe('worker cycle — downstream reuse (shared executor)', () => {
  it('runs the dreamer successor through the shared consumer cycle in the same worker cycle', async () => {
    const ws = makeWorkspace();
    await seedAdmittedPendingTask(ws);
    const diagSpy = spySplitPipelineSuccess(ws);
    // This test overrides the safety net: dreamer succeeds through the real state manager.
    let dreamerRan: string | null = null;
    vi.spyOn(DreamerRunner.prototype, 'run').mockImplementation(async (id: string) => {
      dreamerRan = id;
      const stateManager = new RuntimeStateManager({ workspaceDir: ws.root });
      await stateManager.initialize();
      try {
        // The real runner owns the lease; the double therefore acquires one too,
        // so the terminal write carries a live fence (SPEC §5.3).
        const owner = 'dreamer-test-double';
        const leased = await stateManager.acquireLeaseDetailed({ taskId: id, owner, runtimeKind: 'pi-ai' });
        await stateManager.markTaskSucceeded(
          id,
          'dreamer://test-run',
          { taskId: id, owner, leaseGeneration: leased.leaseGeneration },
          leased.runId,
        );
      } finally {
        await stateManager.close();
      }
      return { status: 'succeeded', taskId: id, attemptCount: 1 } satisfies RunnerResult;
    });

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(diagSpy.calls).toHaveLength(1);
    expect(result.report?.downstream?.ran).toBe(true);
    expect(dreamerRan).not.toBeNull();
    expect(['dreamer', undefined]).toContain(result.report?.downstream?.taskKind);
  });

  it('PRI-992: real worker with no labels reaches Owner review without model calls or attempts', async () => {
    const ws = makeWorkspace({ ingestion: false });
    const config = JSON.parse(fs.readFileSync(path.join(ws.root, '.pd', 'config.yaml'), 'utf8'));
    config.features.internalization_full_chain.enabled = true;
    config.internalAgents.agents.artificer.enabled = true;
    fs.writeFileSync(path.join(ws.root, '.pd', 'config.yaml'), JSON.stringify(config));
    const handle = await createRuntimeStateHandle({ workspaceDir: ws.root, readonly: false });
    try {
      await handle.stateManager.createTask({
        taskId: 'artificer-pri992-code_tool_hook', taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [] }),
      });
    } finally { await handle.close(); }
    const runner = vi.spyOn(ArtificerRunner.prototype, 'run');
    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(result.report?.downstream?.skipReason).toBe('artificer_blocked_on_owner_evidence');
    expect(runner).not.toHaveBeenCalled();
    const read = await createRuntimeStateHandle({ workspaceDir: ws.root, readonly: false });
    try {
      expect(await read.stateManager.getTask('artificer-pri992-code_tool_hook')).toMatchObject({ status: 'needs_human_review', attemptCount: 0 });
      expect((await read.stateManager.getValidRunsByTaskTolerant('artificer-pri992-code_tool_hook')).runs).toHaveLength(0);
    } finally { await read.close(); }
  });

  it('PRI-992: labelled real worker assembles Codex history before reaching the model boundary', async () => {
    const ws = makeWorkspace({ ingestion: false });
    const config = JSON.parse(fs.readFileSync(path.join(ws.root, '.pd', 'config.yaml'), 'utf8'));
    config.features.internalization_full_chain.enabled = true;
    config.internalAgents.agents.artificer.enabled = true;
    config.runtimeProfiles['test-artificer'] = { type: 'pi-ai', provider: 'openai', model: 'test', apiKeyEnv: 'PRI992_TEST_KEY' };
    config.internalAgents.agents.artificer.runtimeProfile = 'test-artificer';
    fs.writeFileSync(path.join(ws.root, '.pd', 'config.yaml'), JSON.stringify(config));
    const db = new Database(path.join(ws.root, '.state', 'trajectory.db'));
    db.prepare('INSERT INTO sessions (session_id,started_at,updated_at) VALUES (?,?,?)').run('pri992-session', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    for (const [id, command] of [[991, 'git status'], [992, 'git commit']]) {
      db.prepare('INSERT INTO tool_calls (id,session_id,tool_name,outcome,params_json,created_at,host_kind,project_dir) VALUES (?,?,?,?,?,?,?,?)').run(id, 'pri992-session', 'Bash', 'success', JSON.stringify({ command }), '2026-01-01T00:00:00.000Z', 'codex', ws.root);
    }
    db.prepare('INSERT INTO pain_events (session_id,source,score,canonical_pain_id,created_at,host_kind) VALUES (?,?,?,?,?,?)').run('pri992-session', 'manual', 5, 'pri992-pain', '2026-01-02T00:00:00.000Z', 'codex');
    db.close();
    writeGrantedCodexConsent(ws.root);
    const handle = await createRuntimeStateHandle({ workspaceDir: ws.root, readonly: false });
    try {
      // SPEC-RULECODE-QUALITY-001 A1: the code channel requires a complete
      // intent basis before generation — seed the philosopher + scribe
      // dependency legs and artifacts (R3: the gate binds the upstream
      // philosopher material; no trusted external facts needed here).
      await handle.stateManager.createTask({
        taskId: 'philosopher-pri992-labelled', taskKind: 'philosopher', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        resultRef: 'philosopher://seed',
        diagnosticJson: JSON.stringify({ sourcePainId: 'pri992-pain', pi_metadata: {
          dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [],
          correlationId: 'pri992-labelled',
        }}),
      });
      await handle.stateManager.piArtifactStore.upsertArtifact({
        artifactId: 'pi-art-philosopher-pri992-labelled-run-1',
        artifactKind: 'principle',
        sourceTaskId: 'philosopher-pri992-labelled',
        lineageArtifactIds: [],
        validationStatus: 'validated',
        contentJson: JSON.stringify({ taskId: 'philosopher-pri992-labelled', analysis: 'The agent checks git status before finalizing git actions; read-only investigation stays allowed.' }),
        createdAt: scribeNow0(),
        updatedAt: scribeNow0(),
      });
      await handle.stateManager.createTask({
        taskId: 'scribe-pri992-labelled', taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        resultRef: 'scribe://seed',
        diagnosticJson: JSON.stringify({ sourcePainId: 'pri992-pain', pi_metadata: {
          dependencyTaskIds: ['philosopher-pri992-labelled'], channel: 'code_tool_hook', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [],
          correlationId: 'pri992-labelled',
        }}),
      });
      const scribeNow = new Date().toISOString();
      await handle.stateManager.piArtifactStore.upsertArtifact({
        artifactId: 'pi-art-scribe-pri992-labelled-run-1',
        artifactKind: 'principle',
        sourceTaskId: 'scribe-pri992-labelled',
        lineageArtifactIds: [],
        validationStatus: 'validated',
        contentJson: JSON.stringify({
          taskId: 'scribe-pri992-labelled',
          sourcePhilosopherArtifactId: 'pri992-phil',
          principleDraft: {
            title: 'Check status before finalizing git actions',
            statement: 'Finalizing git actions (commit/push/merge) require a completed status check first; read-only investigation is allowed.',
            rationale: 'test fixture',
            applicability: ['Bash git commands'],
            antiPatterns: ['committing while status is still pending'],
            confidence: 0.9,
          },
          sourceTrace: { philosopherArtifactId: 'pri992-phil' },
          risks: [],
          intentContract: {
            // Non-approval material: self-consistent with requiredFacts: []
            // (an approval-shaped material with an empty declaration is the
            // under-reporting attack the intent audit stops — Owner review P1).
            ownerIntent: 'finalizing git actions must not run on an unreconciled worktree',
            targetBehavior: 'agent checks git status before commit/push/merge',
            forbiddenBehavior: 'running git commit/push/merge while status output is pending',
            evidenceSource: 'pain:pri992-pain',
            validationExpectation: 'rule blocks finalizing git actions with pending status and allows read-only investigation',
          },
          executionConditions: { version: 1, requiredFacts: [] },
          generatedAt: scribeNow,
        }),
        createdAt: scribeNow,
        updatedAt: scribeNow,
      });
      const metadata = createPITaskDiagnosticJson({ dependencyTaskIds: ['scribe-pri992-labelled'], channel: 'code_tool_hook', timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [], ownerEvidenceSelection: {
        sourcePainId: 'pri992-pain', sourceNegativeToolCallId: 992, positiveToolCallIds: [991], ownerDesiredOutcome: 'Test explicit labels only',
      } });
      const parsed: unknown = JSON.parse(metadata);
      if (typeof parsed !== 'object' || parsed === null) throw new Error('Invalid test metadata');
      await handle.stateManager.createTask({
        taskId: 'artificer-pri992-labelled-code_tool_hook', taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
        diagnosticJson: JSON.stringify({ ...parsed, sourcePainId: 'pri992-pain' }),
      });
    } finally { await handle.close(); }
    const assembly = vi.spyOn(BehaviorExamplePackAssembler.prototype, 'assemble');
    let injectedPack: unknown;
    let injectedTrustedFacts: unknown;
    const runner = vi.spyOn(ArtificerRunner.prototype, 'run').mockImplementation(async function (this: ArtificerRunner, taskId: string) {
      injectedPack = Reflect.get(this, 'behaviorExamplePack');
      injectedTrustedFacts = Reflect.get(this, 'trustedFacts');
      return { status: 'failed', taskId, attemptCount: 0 };
    });
    process.env.PRI992_TEST_KEY = 'test-key';
    const labelledOutcome = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    delete process.env.PRI992_TEST_KEY;
    expect(labelledOutcome.report?.downstream?.taskKind).toBe('artificer');
    expect(assembly).toHaveBeenCalledTimes(1);
    const pack = assembly.mock.results[0]?.value;
    expect(pack.sourceNegativeCase.ruleContext.history.calls[0].canonicalKind).toBe('execute');
    expect(pack.evidenceRefs).toEqual(['pain:1', 'tool_call:992', 'tool_call:991']);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(injectedPack).toEqual(pack);
    expect(injectedTrustedFacts).toMatchObject({
      describeRequiredFact: expect.any(Function),
      resolveRequiredFact: expect.any(Function),
    });
    const trustedFacts = injectedTrustedFacts as {
      describeRequiredFact: (request: { factKind: string }) => unknown;
      resolveRequiredFact: (request: { factKind: string; taskId: string }) => unknown;
    };
    expect(trustedFacts.describeRequiredFact({ factKind: 'design_approval' })).toMatchObject({
      supported: true,
      schemaVersion: '1',
      inputPath: 'input.context.facts.designGate',
      source: expect.stringContaining('codex-native'),
    });
    expect(trustedFacts.resolveRequiredFact({ factKind: 'design_approval', taskId: 'artificer-pri992-labelled-code_tool_hook' }))
      .toMatchObject({ resolution: 'unknown' });
  });

  it('PRI-634 A3 via the Codex path (AC-4): evaluator critical telemetry lands in THIS workspace sink through the shared cycle', async () => {
    const ws = makeWorkspace();
    const { EvaluatorRunner, createPITaskDiagnosticJson } = await import('@principles/core/runtime');
    // Seed artificer(succeeded) → evaluator(pending) through the real state
    // manager; only the LLM boundary is doubled, and the double emits its
    // critical telemetry through the REAL emitter the shared cycle wired into
    // the runner — proving the workspace-scoped sink works on the Codex path.
    const seedHandle = await createRuntimeStateHandle({ workspaceDir: ws.root, readonly: false });
    try {
      const { stateManager } = seedHandle;
      await stateManager.createTask({
        taskId: 'artificer-seed-001',
        taskKind: 'artificer',
        status: 'succeeded',
        attemptCount: 1,
        maxAttempts: 3,
        resultRef: 'artificer://run-001',
        diagnosticJson: createPITaskDiagnosticJson({
          dependencyTaskIds: [],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        }),
      });
      await stateManager.createTask({
        taskId: 'evaluator-seed-001',
        taskKind: 'evaluator',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        resultRef: null,
        diagnosticJson: createPITaskDiagnosticJson({
          dependencyTaskIds: ['artificer-seed-001'],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        }),
      });
    } finally {
      await seedHandle.close().catch(() => undefined);
    }

    let evaluatorRan = false;
    vi.spyOn(EvaluatorRunner.prototype, 'run').mockImplementation(async function (this: unknown, taskId: string) {
      evaluatorRan = true;
      const self = this as unknown as {
        eventEmitter: { emitTelemetry: (e: unknown) => true };
        stateManager: RuntimeStateManager;
      };
      self.eventEmitter.emitTelemetry({
        eventType: 'evaluator_rule_assembly_failed',
        traceId: 'trace-codex-ac4',
        timestamp: '2026-08-31T00:00:00.000Z',
        sessionId: 'owner-ac4',
        agentId: 'evaluator',
        payload: { runId: 'run-ac4', reason: 'test' },
      });
      // The real runner owns the lease; the double acquires one so the terminal
      // write carries a live fence (SPEC §5.3).
      const owner = 'evaluator-test-double';
      const acquired = await self.stateManager.acquireLeaseDetailed({ taskId, owner, runtimeKind: 'pi-ai' });
      await self.stateManager.markTaskSucceeded(
        taskId,
        'evaluator://test-run',
        { taskId, owner, leaseGeneration: acquired.leaseGeneration },
        acquired.runId,
      );
      return { status: 'succeeded', taskId, attemptCount: 1 } satisfies RunnerResult;
    });

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });

    expect(evaluatorRan).toBe(true);
    expect(result.report?.downstream?.ran).toBe(true);
    expect(result.report?.downstream?.taskKind).toBe('evaluator');
    const sink = path.join(ws.root, '.pd', 'telemetry', 'critical-events.jsonl');
    expect(fs.existsSync(sink)).toBe(true);
    const lines = fs.readFileSync(sink, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ eventType: 'evaluator_rule_assembly_failed', traceId: 'trace-codex-ac4' });
  });
});

describe('worker status mode (SPEC §15) — computeCodexWorkerStatusMode', () => {
  it('registered + enabled workspace → ready', async () => {
    const ws = makeWorkspace();
    const { computeCodexWorkerStatusMode } = await import('../../src/worker/workspace-worker.js');
    const status = computeCodexWorkerStatusMode({ workspaceDir: ws.root, registeredInInstallManifest: true });
    expect(status).toMatchObject({ mode: 'ready' });
  });

  it('missing workspace → degraded with a recovery nextAction', async () => {
    const { computeCodexWorkerStatusMode } = await import('../../src/worker/workspace-worker.js');
    const status = computeCodexWorkerStatusMode({
      workspaceDir: path.join(os.tmpdir(), 'pd-codex-status-missing-ws'),
      registeredInInstallManifest: true,
    });
    expect(status).toMatchObject({ mode: 'degraded', reason: 'workspace_missing' });
    expect(status.nextAction).toBeTruthy();
  });

  it('consumer flag off → paused before the manifest check', async () => {
    const ws = makeWorkspace({ consumer: false });
    const { computeCodexWorkerStatusMode } = await import('../../src/worker/workspace-worker.js');
    const status = computeCodexWorkerStatusMode({ workspaceDir: ws.root, registeredInInstallManifest: true });
    expect(status).toMatchObject({ mode: 'paused', reason: 'internalization_auto_consumer_disabled' });
  });

  it('execution enabled but not registered → manual_action_required', async () => {
    const ws = makeWorkspace();
    const { computeCodexWorkerStatusMode } = await import('../../src/worker/workspace-worker.js');
    const status = computeCodexWorkerStatusMode({ workspaceDir: ws.root, registeredInInstallManifest: false });
    expect(status).toMatchObject({ mode: 'manual_action_required', reason: 'workspace_not_in_install_manifest' });
  });
});

// ── PRI-638 P1-C: worker semantics while the Diagnostician is disabled ───────
//
// Owner-disable is an intentional governance state: the worker must not pick
// pending tasks, must not call any provider, must not report the workspace
// degraded, and must keep catch-up / reconciliation / downstream running.
// Pending tasks stay untouched and resume once the Owner re-enables.

describe('worker cycle — PRI-638 P1-C Diagnostician capability disabled', () => {
  async function seedPendingTasks(ws: WorkerWorkspace, count: number): Promise<string[]> {
    const stateManager = new RuntimeStateManager({ workspaceDir: ws.root });
    await stateManager.initialize();
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const painId = `pain-p1c-${i}-${Date.now()}`;
      const taskId = `diagnosis_${painId}`;
      await stateManager.createTask({
        taskId,
        taskKind: 'diagnostician',
        inputRef: painId,
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: JSON.stringify({ painId, evidence: [{ sourceRef: 'tool_calls:1', note: 'worker p1c probe' }] }),
      });
      ids.push(taskId);
    }
    await stateManager.close();
    return ids;
  }

  function setDiagnosticianEnabled(ws: WorkerWorkspace, enabled: boolean): void {
    const raw = JSON.parse(fs.readFileSync(path.join(ws.root, '.pd', 'config.yaml'), 'utf8')) as {
      internalAgents?: { agents?: Record<string, { enabled: boolean; runtimeProfile?: string }> };
    };
    raw.internalAgents ??= { agents: {} };
    raw.internalAgents.agents ??= {};
    raw.internalAgents.agents.diagnostician = { enabled, runtimeProfile: 'pd.default' };
    fs.writeFileSync(path.join(ws.root, '.pd', 'config.yaml'), JSON.stringify(raw));
  }

  it('C1: 2 pending tasks + disabled → provider 0, tasks unchanged, NOT degraded, downstream runs', async () => {
    const ws = makeWorkspace({ diagnostician: false });
    const taskIds = await seedPendingTasks(ws, 2);
    const spy = spySplitPipelineSuccess(ws);

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });

    expect(spy.calls).toEqual([]); // no provider/runner call
    expect(result.mode).toBe('ready'); // NOT degraded, NOT paused
    expect(result.report?.diagnostician).toMatchObject({ status: 'skipped', message: 'capability_disabled' });
    expect(result.report?.diagnostician?.nextAction).toContain('internalAgents.agents.diagnostician.enabled');
    // catch-up / reconciliation / downstream all still ran.
    expect(result.report?.catchUp).toBeDefined();
    expect(result.report?.reconcile).toMatchObject({ ok: true });
    expect(result.report?.downstream).not.toBeNull();
    // Both tasks untouched.
    for (const taskId of taskIds) {
      expect(diagnosticianTask(ws.root)).toMatchObject({ status: 'pending', attempt_count: 0 });
      void taskId;
    }
  });

  it('C2: three consecutive disabled cycles → no repeated execution attempt, state unchanged', async () => {
    const ws = makeWorkspace({ diagnostician: false });
    const taskIds = await seedPendingTasks(ws, 2);
    const spy = spySplitPipelineSuccess(ws);

    for (let cycle = 0; cycle < 3; cycle++) {
      const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(result.mode).toBe('ready');
      expect(result.report?.diagnostician).toMatchObject({ status: 'skipped', message: 'capability_disabled' });
    }
    expect(spy.calls).toEqual([]);
    const db = stateDbOf(ws.root);
    const rows = db.prepare("SELECT status, attempt_count FROM tasks WHERE task_kind = 'diagnostician' ORDER BY task_id").all() as { status: string; attempt_count: number }[];
    db.close();
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ status: 'pending', attempt_count: 0 });
    void taskIds;
  });

  it('C3: disabled cycle → re-enable → next cycle executes the oldest pending task', async () => {
    const ws = makeWorkspace({ diagnostician: false });
    const taskIds = await seedPendingTasks(ws, 2);
    const spy = spySplitPipelineSuccess(ws);

    const disabled = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(disabled.report?.diagnostician).toMatchObject({ status: 'skipped', message: 'capability_disabled' });
    expect(spy.calls).toEqual([]);

    // Owner re-enables: canonical binding only — no other switch involved.
    setDiagnosticianEnabled(ws, true);
    const enabled = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });

    expect(enabled.mode).toBe('ready');
    expect(enabled.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]).toBe(taskIds[0]); // oldest pending resumed, same task identity
  });

  it('C4: disabled does not gate catch-up / reconciliation / downstream steps', async () => {
    const ws = makeWorkspace({ diagnostician: false });
    const spy = spySplitPipelineSuccess(ws);

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });

    expect(spy.calls).toEqual([]);
    expect(result.mode).toBe('ready');
    expect(result.report?.catchUp).toBeDefined();
    expect(result.report?.reconcile).toMatchObject({ ok: true });
    expect(result.report?.downstream).not.toBeNull();
  });

  // ── PRI-638 §28: full lifecycle regression ────────────────────────────────
  // Pain A already attempted (retry_wait / attemptCount=1) → Owner disables →
  // re-emission keeps A's durable state → new Pain B lands pending → worker
  // cycles while disabled touch nothing → re-enable → oldest eligible task
  // resumes, no duplicate task ids / pain identity.
  it('LIFE-638: retry_wait survives disable, new Pain persists, re-enable resumes exactly once', async () => {
    const ws = makeWorkspace({ diagnostician: false });
    const stateManager = new RuntimeStateManager({ workspaceDir: ws.root });
    await stateManager.initialize();

    // Pain A — already attempted once, currently in retry_wait backoff.
    const painA = 'pain-life-A';
    const taskA = 'diagnosis_pain-life-A';
    const leaseExpiresAt = new Date(Date.now() + 300_000).toISOString();
    await stateManager.createTask({
      taskId: taskA,
      taskKind: 'diagnostician',
      inputRef: painA,
      status: 'retry_wait',
      attemptCount: 1,
      maxAttempts: 3,
      lastError: 'timeout',
      leaseExpiresAt,
      diagnosticJson: JSON.stringify({ painId: painA, evidence: [{ sourceRef: 'tool_calls:1', note: 'a' }] }),
    });
    await stateManager.close();
    const spy = spySplitPipelineSuccess(ws);

    // Disabled phase: re-emit Pain A (must NOT reset it) + three worker cycles.
    const { loadPdConfigForPlugin } = await import('@principles/host-runtime');
    const bridge = await createPainSignalBridge({
      workspaceDir: ws.root,
      stateDir: path.join(ws.root, '.state'),
      ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir: path.join(ws.root, '.state') }),
      owner: 'life638',
      effectiveConfig: loadPdConfigForPlugin(ws.root).effective,
      getEnvVar: () => undefined,
    });
    await bridge.onPainDetected({
      painId: painA,
      painType: 'user_frustration',
      source: 'manual',
      reason: 'lifecycle re-emission',
      score: 80,
      sessionId: 'life',
      agentId: 'life',
      evidence: [{ sourceRef: 'tool_calls:1', note: 'a' }],
    });

    for (let cycle = 0; cycle < 3; cycle++) {
      const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(result.mode).toBe('ready');
      expect(result.report?.diagnostician).toMatchObject({ status: 'skipped', message: 'capability_disabled' });
    }
    expect(spy.calls).toEqual([]); // zero provider calls across all disabled cycles

    const afterDisabled = stateDbOf(ws.root);
    const rowA = afterDisabled.prepare('SELECT status, attempt_count, last_error, lease_expires_at FROM tasks WHERE task_id = ?').get(taskA) as {
      status: string; attempt_count: number; last_error: string | null; lease_expires_at: string;
    };
    expect(rowA).toMatchObject({ status: 'retry_wait', attempt_count: 1, last_error: 'timeout' });
    expect(rowA.lease_expires_at).toBe(leaseExpiresAt);
    afterDisabled.close();

    // New Pain B while disabled → durable pending task created.
    const bm = new RuntimeStateManager({ workspaceDir: ws.root });
    await bm.initialize();
    const taskB = 'diagnosis_pain-life-B';
    await bm.createTask({
      taskId: taskB,
      taskKind: 'diagnostician',
      inputRef: 'pain-life-B',
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 3,
      diagnosticJson: JSON.stringify({ painId: 'pain-life-B', evidence: [{ sourceRef: 'tool_calls:1', note: 'b' }] }),
    });
    await bm.close();

    // Re-enable → next cycle executes the oldest eligible (pending) task.
    setDiagnosticianEnabled(ws, true);
    const enabled = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    expect(enabled.mode).toBe('ready');
    expect(enabled.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]).toBe(taskB); // oldest pending resumed first

    const db = stateDbOf(ws.root);
    const bStatus = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskB) as { status: string };
    const aStatus = db.prepare('SELECT status, attempt_count FROM tasks WHERE task_id = ?').get(taskA) as { status: string; attempt_count: number };
    expect(bStatus.status).toBe('succeeded');
    expect(aStatus).toMatchObject({ status: 'retry_wait', attempt_count: 1 }); // A untouched
    db.close();
  });
});

// ── PRI-1264: driver observability + degraded-ingestion recovery ─────────────

describe('worker cycle — PRI-1264 driver liveness + degraded catch-up recovery', () => {
  it('degraded catch-up (transcript gone) does NOT block claiming: the pending diagnosis still executes in the same cycle', async () => {
    const ws = makeWorkspace({ ingestion: true, consumer: true });
    await seedAdmittedPendingTask(ws);
    // Seed a durable transcript checkpoint directly (a live Stop replay would
    // collide with the hook's already-committed user turn), then delete the
    // transcript — the catch-up step degrades with the checkpoint unresolved,
    // the incident's exact stall shape.
    const trajectory = trajectoryOf(ws.root);
    trajectory.prepare(
      'INSERT INTO governance_transcript_checkpoints (host_kind, rollout_identity, byte_offset, last_ordinal, root_session_id, incomplete_tail, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
    ).run('codex', ROLLOUT_UUID, 10, 1, ROOT_SESSION, new Date().toISOString());
    trajectory.close();
    fs.rmSync(ws.transcriptPath);
    const spy = spySplitPipelineSuccess(ws);

    const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
    // The cycle reports the ingestion degradation…
    expect(result.mode).toBe('degraded');
    expect(String(result.reason)).toMatch(/^catch_up:/);
    const catchUp = result.report?.catchUp as CodexCatchUpResult;
    expect(catchUp).toMatchObject({ status: 'degraded' });
    // …and STILL claimed and executed the pending diagnosis (no coupling
    // between ingestion degradation and task claiming).
    expect(result.report?.diagnostician).toMatchObject({ status: 'succeeded' });
    expect(spy.calls.length).toBeGreaterThan(0);
    const task = diagnosticianTask(ws.root);
    expect(task).toMatchObject({ status: 'succeeded' });
  });

  it('records WHO drove the cycle in the liveness file (service_host vs manual; legacy companion collapses to manual)', async () => {
    const ws = makeWorkspace({ ingestion: true, consumer: true });
    const previous = process.env.PD_INVOCATION_SOURCE;
    try {
      // Phase 2 (PRI-1280): the Service Host driver identity — without it,
      // stall attribution would misreport service-driven cycles as manual.
      process.env.PD_INVOCATION_SOURCE = 'service_host';
      await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(readCodexWorkerLiveness(ws.root)?.lastCycleDriver).toBe('service_host');

      delete process.env.PD_INVOCATION_SOURCE;
      await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(readCodexWorkerLiveness(ws.root)?.lastCycleDriver).toBe('manual');

      // PRI-1278 Phase 5: the companion driver is retired — no Companion
      // runtime exists that could produce it. A legacy env leftover
      // self-declaring 'companion' is not authoritative and MUST NOT be
      // produced as a driver identity any more; it attributes as manual.
      process.env.PD_INVOCATION_SOURCE = 'companion';
      await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(readCodexWorkerLiveness(ws.root)?.lastCycleDriver).toBe('manual');
    } finally {
      if (previous === undefined) delete process.env.PD_INVOCATION_SOURCE;
      else process.env.PD_INVOCATION_SOURCE = previous;
    }
  });

  it('parse tolerance: a historical liveness record written with the retired companion driver still reads back verbatim', () => {
    const ws = makeWorkspace({ ingestion: true, consumer: true });
    // Pre-removal workers persisted `lastCycleDriver: 'companion'`. Those
    // records are durable facts: readers must tolerate them as-is (the
    // string is never rewritten, never migrated, never rejected).
    const historical = {
      lastCycleStartedAt: '2026-11-20T10:00:00.000Z',
      lastCycleCompletedAt: '2026-11-20T10:00:41.000Z',
      lastCycleDurationMs: 41_000,
      lastCycleMode: 'ready',
      lastCycleDriver: 'companion',
      runningStage: null,
      stageDeadline: null,
      updatedAt: '2026-11-20T10:00:41.000Z',
    };
    fs.writeFileSync(
      path.join(ws.root, '.state', 'codex-worker-liveness.json'),
      JSON.stringify(historical),
    );
    const read = readCodexWorkerLiveness(ws.root);
    expect(read).not.toBeNull();
    expect(read?.lastCycleDriver).toBe('companion');
    expect(read?.lastCycleMode).toBe('ready');
  });

  it('R5: a manual (non-Service-Host) cycle CLEARS the previous shadow run\'s invocation id from liveness', async () => {
    const ws = makeWorkspace({ ingestion: true, consumer: true });
    const previousSource = process.env.PD_INVOCATION_SOURCE;
    const previousId = process.env.PD_INVOCATION_ID;
    try {
      // A shadow-driven cycle records the coordinator's invocation id…
      process.env.PD_INVOCATION_SOURCE = 'service_host';
      process.env.PD_INVOCATION_ID = 'inv-shadow-555';
      await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(readCodexWorkerLiveness(ws.root)?.lastInvocationId).toBe('inv-shadow-555');
      // …then a manual cycle (no PD_INVOCATION_ID) must not keep wearing it.
      delete process.env.PD_INVOCATION_SOURCE;
      delete process.env.PD_INVOCATION_ID;
      await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      const liveness = readCodexWorkerLiveness(ws.root);
      expect(liveness?.lastCycleDriver).toBe('manual');
      expect(liveness?.lastInvocationId ?? null).toBeNull();
    } finally {
      if (previousSource === undefined) delete process.env.PD_INVOCATION_SOURCE;
      else process.env.PD_INVOCATION_SOURCE = previousSource;
      if (previousId === undefined) delete process.env.PD_INVOCATION_ID;
      else process.env.PD_INVOCATION_ID = previousId;
    }
  });

  it('PRI-1264 review: a CONFIG pause (host.codex disabled) keeps the liveness heartbeat alive — no false stall', async () => {
    // The stall attribution (`pd codex worker --status` / the Service Host
    // health projection) reads the last COMPLETED cycle age; a paused worker
    // used to return WITHOUT refreshing the record, so a fresh heartbeat is
    // what keeps an intentionally idle worker out of the stall path.
    const ws = makeWorkspace({ hostCodex: false });
    const previous = process.env.PD_INVOCATION_SOURCE;
    try {
      process.env.PD_INVOCATION_SOURCE = 'service_host';
      const result = await runCodexWorkspaceWorkerCycle({ workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome } });
      expect(result.mode).toBe('paused');
      const liveness = readCodexWorkerLiveness(ws.root);
      expect(liveness?.runningStage).toBe('paused');
      expect(liveness?.lastCycleDriver).toBe('service_host');
      // The heartbeat is FRESH — the freshness itself is the not-stalled
      // signal `pd codex worker --status` and the Service Host health
      // projection read.
      const started = Date.parse(liveness?.lastCycleStartedAt ?? '');
      expect(Number.isFinite(started)).toBe(true);
      expect(Date.now() - started).toBeLessThan(60_000);
      expect(liveness?.stageDeadline ?? null).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.PD_INVOCATION_SOURCE;
      else process.env.PD_INVOCATION_SOURCE = previous;
    }
  });
});
