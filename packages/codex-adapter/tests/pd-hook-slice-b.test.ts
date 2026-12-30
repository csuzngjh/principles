import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeGrantedCodexConsent } from './helpers/consent.js';
import Database from 'better-sqlite3';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { createStepRegistry, defineFeature } from '../../../tests/bdd/support/vitest-bdd.js';
import { resolveFeaturePath } from '../../../tests/bdd/support/repo-root.js';
import { runHookExecutable, type HookRunResult } from './helpers/pd-hook-runner.js';
import { initializeCodexRuntimeBaseline } from './helpers/runtime-baseline.js';
import { admitGovernanceSignals, readGovernanceCheckpoint, listGovernanceObservations, runStage2CorrectionCycle, reconcileGovernanceContinuation } from '@principles/host-runtime';

/**
 * Slice B production-path tests (PRI-623): the BUILT pd-hook executable with
 * `codex_conversation_ingestion` enabled, driving the real
 * observation → detection → admission → canonical pain → task → promotion
 * chain against a real workspace + CODEX_HOME transcript fixture. Every
 * subprocess invocation is a fresh process, so cross-invocation assertions
 * prove persisted (not process-local) correctness (SPEC §12).
 */

const FIXTURES = new URL('./fixtures/g1-contract/', import.meta.url);
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TURN_1 = '01a048ae-b344-7eb2-804b-a2fa34302fb3';
const TOOL_USE_ID = 'exec-db1bff81-f42e-45f8-91ce-e87480fa15d9';
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';

const dirs: string[] = [];

interface SliceBWorkspace {
  root: string;
  codexHome: string;
  transcriptPath: string;
}

function sliceBWorkspace(): SliceBWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-slice-b-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(root, '.state'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
  // ADR-0029: the shipped default pi-ai profile is deliberately needs_setup; Slice B
  // admission must reach the Diagnostician, so declare a ready profile.
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'test-provider', model: 'test-model',
    apiKeyEnv: 'PD_SLICE_B_TEST_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  process.env.PD_SLICE_B_TEST_KEY = 'test-key';
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  writeGrantedCodexConsent(root);
  initializeCodexRuntimeBaseline(root);
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-slice-b-home-'));
  dirs.push(codexHome);
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  const transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
  fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), transcriptPath);
  return { root, codexHome, transcriptPath };
}

function basePayload(args: SliceBWorkspace): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: TURN_1,
    transcript_path: args.transcriptPath,
    cwd: args.root,
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
  };
}

function userPromptPayload(args: SliceBWorkspace, prompt: string, turnId = TURN_1): Record<string, unknown> {
  return { ...basePayload(args), hook_event_name: 'UserPromptSubmit', prompt, turn_id: turnId };
}

function postToolUsePayload(args: SliceBWorkspace): Record<string, unknown> {
  return {
    ...basePayload(args),
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_use_id: TOOL_USE_ID,
    tool_input: { file_path: path.join(path.parse(args.root).root, 'etc', 'slice-b-risky.conf'), content: 'x' },
    tool_response: { exitCode: 1, error: 'EACCES: permission denied' },
  };
}

function stopPayload(args: SliceBWorkspace): Record<string, unknown> {
  return { ...basePayload(args), hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'FIXTURE-A-DONE' };
}

function trajectoryOf(root: string): Database.Database {
  return new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
}

function stateDbOf(root: string): Database.Database {
  return new Database(path.join(root, '.pd', 'state.db'), { readonly: true });
}

async function invokeHook(ws: SliceBWorkspace, payload: Record<string, unknown>): Promise<HookRunResult> {
  return runHookExecutable(ws.codexHome, JSON.stringify(payload));
}

/**
 * §6.2.2 post-switch: the hook admits a correction as a pending candidate; the
 * worker cycle's governance step settles it. This helper drives that step —
 * the Stage-2 cycle (scripted confirming judge: a stand-in, NOT real-model
 * evidence) + the reconcile pass (arms the evidence-promotion window) — so the
 * production-path assertions below prove the END state of the real chain.
 */
async function settlePendingCorrections(ws: SliceBWorkspace): Promise<void> {
  for (let cycle = 0; cycle < 12; cycle += 1) {
    const report = await runStage2CorrectionCycle({
      workspaceDir: ws.root,
      classifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.95, reason: 'seeded confirmation' }),
    });
    if (!report.ok) throw new Error(`stage-2 settle failed: ${report.reason ?? JSON.stringify(report)}`);
    // Stop when nothing was claimed, or when nothing progressed (a row stuck
    // pending — e.g. rate-limited — must not be retried into abandonment).
    if (report.claimed === 0 || (report.admitted === 0 && report.stillPending > 0)) break;
  }
  const reconcile = await reconcileGovernanceContinuation({ workspaceDir: ws.root, codexConversationIngestionEnabled: true });
  if (!reconcile.ok) throw new Error(`reconcile failed: ${reconcile.reason ?? JSON.stringify(reconcile)}`);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('pd-hook Slice B admission (production executable, ingestion flag on)', () => {
  function prepareTranscriptCorrection(ws: SliceBWorkspace): readonly string[] {
    // Same provider envelope and identity as the checked-in Stop fixture; no
    // live UserPromptSubmit has already evaluated the synthetic correction.
    const records = fs.readFileSync(ws.transcriptPath, 'utf8').trimEnd().split('\n');
    const oldTime = Date.parse('2026-08-28T14:03:23.909Z');
    const newTime = Date.now() - 60_000;
    return records.map((line, i) => line
      .replace(/"timestamp":"([^"]+)"/u, (raw, ts: string) => Number.isFinite(Date.parse(ts))
        ? `"timestamp":"${new Date(Date.parse(ts) + newTime - oldTime).toISOString()}"` : raw)
      .replace(i === 4 || i === 5 ? /Use the shell tool[^"]*/u : /^(?!)$/u,
        '你理解错了，请保留原来的接口，只修改测试数据。'));
  }

  function readCorrectionDecisions(ws: SliceBWorkspace): { decision: string; diagnostician_task_id: string | null }[] {
    const db = trajectoryOf(ws.root);
    try {
      // The entire transaction may be absent, including its first marker DDL.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'governance_signal_admissions'").get() === undefined) return [];
      const rows: unknown[] = db.prepare('SELECT decision, diagnostician_task_id FROM governance_signal_admissions WHERE logical_observation_key = ?')
        .all(`codex|${ROLLOUT_UUID}|${TURN_1}|user`);
      return rows.map(row => {
        if (row === null || typeof row !== 'object') throw new Error('invalid fixture marker');
        const decision: unknown = Reflect.get(row, 'decision');
        const diagnostician_task_id: unknown = Reflect.get(row, 'diagnostician_task_id');
        if (typeof decision !== 'string' || (diagnostician_task_id !== null && typeof diagnostician_task_id !== 'string')) {
          throw new Error('invalid fixture marker fields');
        }
        return { decision, diagnostician_task_id };
      });
    } finally { db.close(); }
  }

  it.each(['clean', 'malformed after valid correction'] as const)(
    'commits a transcript-only correction before a later Stop (%s)',
    async shape => {
      const ws = sliceBWorkspace();
      const valid = prepareTranscriptCorrection(ws);
      const text = (lines: readonly string[]) => lines.join('\n') + '\n';
      const withTail = [...valid.slice(0, 9), '{"broken":', ...valid.slice(9)];
      fs.writeFileSync(ws.transcriptPath, text(shape === 'clean' ? valid : withTail));
      const stop = await invokeHook(ws, stopPayload(ws));
      expect(stop.status).toBe(0);
      if (shape !== 'clean') expect(stop.stderr).toContain('transcript_record_malformed');
      expect(readCorrectionDecisions(ws)).toEqual([{ decision: 'pending_llm_review', diagnostician_task_id: null }]);
      if (shape !== 'clean') fs.writeFileSync(ws.transcriptPath, text(valid));
      expect((await invokeHook(ws, stopPayload(ws))).status).toBe(0);
      await settlePendingCorrections(ws);
      expect(readCorrectionDecisions(ws)).toEqual([{ decision: 'admitted', diagnostician_task_id: expect.any(String) }]);
      expect((await invokeHook(ws, stopPayload(ws))).status).toBe(0);
      await settlePendingCorrections(ws);
      expect(readCorrectionDecisions(ws)).toEqual([{ decision: 'admitted', diagnostician_task_id: expect.any(String) }]);
    },
  );

  it('holds the transcript checkpoint if the existing correction marker cannot be written', async () => {
    const ws = sliceBWorkspace();
    fs.writeFileSync(ws.transcriptPath, prepareTranscriptCorrection(ws).join('\n') + '\n');
    expect(admitGovernanceSignals({ workspaceDir: ws.root, candidates: [] }).ok).toBe(true);
    const fixtureDb = new Database(path.join(ws.root, '.state', 'trajectory.db'));
    try {
      fixtureDb.exec(`CREATE TRIGGER fixture_fail_admission BEFORE INSERT ON governance_signal_admissions
        BEGIN SELECT RAISE(ABORT, 'fixture: simulated marker write failure'); END`);
    } finally { fixtureDb.close(); }
    const interrupted = await invokeHook(ws, stopPayload(ws));
    expect(interrupted.status).toBe(0);
    expect(interrupted.stderr).toContain('governance_write_failed');
    expect(readGovernanceCheckpoint({ workspaceDir: ws.root, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID })).toBeNull();
    expect(listGovernanceObservations({ workspaceDir: ws.root })).toMatchObject({ ok: true, observations: [] });
    expect(readCorrectionDecisions(ws)).toEqual([]);

    const repairedFixture = new Database(path.join(ws.root, '.state', 'trajectory.db'));
    try { repairedFixture.exec('DROP TRIGGER fixture_fail_admission'); }
    finally { repairedFixture.close(); }
    expect((await invokeHook(ws, stopPayload(ws))).status).toBe(0);
    expect(readCorrectionDecisions(ws)).toEqual([{ decision: 'pending_llm_review', diagnostician_task_id: null }]);
    await settlePendingCorrections(ws);
    expect(readCorrectionDecisions(ws)).toEqual([{ decision: 'admitted', diagnostician_task_id: expect.any(String) }]);
  });

  it('ordinary conversation → observations only, zero pain / zero task / zero quota', async () => {
    const ws = sliceBWorkspace();
    const result = await invokeHook(ws, userPromptPayload(ws, '帮我解释一下这个函数'));
    expect(result.status).toBe(0);
    // Live UserPromptSubmit answers in the exact Codex schema (prompt
    // injection passthrough when no principle is active); admission silence
    // is proven by the zero counts below, not by an empty stdout.
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit' } });
    const db = trajectoryOf(ws.root);
    const counts = {
      observations: db.prepare('SELECT COUNT(*) AS n FROM governance_observations').get(),
      pains: db.prepare('SELECT COUNT(*) AS n FROM pain_events').get(),
      markers: db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get(),
      buckets: db.prepare('SELECT COUNT(*) AS n FROM governance_correction_rate_limits').get(),
    };
    db.close();
    expect(counts.observations).toEqual({ n: 1 });
    expect(counts.pains).toEqual({ n: 0 });
    expect(counts.markers).toEqual({ n: 0 });
    expect(counts.buckets).toEqual({ n: 0 });
    if (fs.existsSync(path.join(ws.root, '.pd', 'state.db'))) {
      const state = stateDbOf(ws.root);
      expect(state.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 0 });
      state.close();
    }
  });

  it('a real owner correction → exactly one canonical pain, one pending task, promotion tail armed', async () => {
    const ws = sliceBWorkspace();
    const result = await invokeHook(ws, userPromptPayload(ws, '不要自作主张,这是错的,我说过修改前先调查已有实现'));
    expect(result.status).toBe(0);
    // §6.2.2: the hook lands the correction as a pending candidate; the worker
    // cycle's governance step settles it into the canonical pain + task.
    await settlePendingCorrections(ws);

    const db = trajectoryOf(ws.root);
    const pain = db.prepare('SELECT canonical_pain_id, runtime_task_id, source FROM pain_events').get() as { canonical_pain_id: string; runtime_task_id: string | null; source: string } | undefined;
    const marker = db.prepare('SELECT canonical_pain_id, diagnostician_task_id FROM governance_signal_admissions').get() as { canonical_pain_id: string; diagnostician_task_id: string } | undefined;
    const tail = db.prepare('SELECT state FROM governance_pending_promotion_tails').get() as { state: string } | undefined;
    db.close();

    expect(pain).toBeDefined();
    expect(pain?.canonical_pain_id).toMatch(/^pain_host_[0-9a-f]{64}$/);
    expect(pain?.source).toBe('user_correction');
    expect(marker?.canonical_pain_id).toBe(pain?.canonical_pain_id);
    expect(tail?.state).toBe('pending');

    const state = stateDbOf(ws.root);
    const task = state.prepare("SELECT task_id, task_kind, status, input_ref FROM tasks WHERE task_kind = 'diagnostician'").get() as { task_id: string; status: string; input_ref: string } | undefined;
    state.close();
    expect(task).toMatchObject({ task_kind: 'diagnostician', status: 'pending', input_ref: pain?.canonical_pain_id });
    expect(task?.task_id).toBe(`diagnosis_${pain?.canonical_pain_id}`);
    expect(marker?.diagnostician_task_id).toBe(task?.task_id);
  });

  it('duplicate delivery in fresh processes → still exactly one pain and one task', async () => {
    const ws = sliceBWorkspace();
    const payload = userPromptPayload(ws, '不要自作主张,这是错的,我说过修改前先调查已有实现');
    await invokeHook(ws, payload);
    const second = await invokeHook(ws, payload);
    expect(second.status).toBe(0);
    // §6.2.2: settle the pending candidate (the duplicate delivery dedupes on
    // the pending marker — one row, one settle).
    await settlePendingCorrections(ws);

    const db = trajectoryOf(ws.root);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT count FROM governance_correction_rate_limits').get()).toEqual({ count: 1 });
    db.close();
    const state = stateDbOf(ws.root);
    expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 1 });
    state.close();
  });

  it('one real tool failure via live PostToolUse + Stop transcript replay → trajectory only, zero pain and zero task', async () => {
    const ws = sliceBWorkspace();
    const live = await invokeHook(ws, postToolUsePayload(ws));
    expect(live.status).toBe(0);
    expect(JSON.parse(live.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse' } });

    // The Stop replay ingests the fixture transcript: the same tool call
    // (item_completed CommandExecution with the same tool id) converges on the
    // live observation instead of duplicating it.
    const stop = await invokeHook(ws, stopPayload(ws));
    expect(stop.status).toBe(0);

    const db = trajectoryOf(ws.root);
    const counts = {
      pains: db.prepare('SELECT COUNT(*) AS n FROM pain_events').get(),
      calls: db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get(),
      markers: db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get(),
      toolObservations: db.prepare("SELECT COUNT(*) AS n FROM governance_observations WHERE kind = 'tool_call'").get(),
    };
    db.close();
    // Phase A: the failure is real trajectory evidence (one row, deduped across
    // live + replay) and NEVER becomes an admitted Pain or a Diagnosis.
    expect(counts.pains).toEqual({ n: 0 });
    expect(counts.calls).toEqual({ n: 1 });
    expect(counts.markers).toEqual({ n: 0 });
    expect(counts.toolObservations).toEqual({ n: 1 });

    // Phase A: no admission means no Diagnostician task — and in this
    // tool-only workspace the governor state DB is never even created.
    if (fs.existsSync(path.join(ws.root, '.pd', 'state.db'))) {
      const state = stateDbOf(ws.root);
      expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 0 });
      state.close();
    }
  });

  it('the STRONG persisted bucket rate-limits the sixth distinct correction across fresh processes', async () => {
    const ws = sliceBWorkspace();
    for (let i = 1; i <= 5; i += 1) {
      const turnId = `${TURN_1.slice(0, 8)}-rate-${i}`;
      await invokeHook(ws, userPromptPayload(ws, `不要自作主张,第 ${i} 次这是错的`, turnId));
    }
    // §6.2.2: the bucket is consumed by the Stage-2 settle, not by the hook.
    await settlePendingCorrections(ws);
    const db = trajectoryOf(ws.root);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 5 });
    db.close();
    // 6th distinct correction in a fresh subprocess → persisted bucket blocks it
    // at settle time (the hook itself no longer produces a direct STRONG).
    await invokeHook(ws, userPromptPayload(ws, '不要自作主张,第六次这是错的', `${TURN_1.slice(0, 8)}-rate-6`));
    await settlePendingCorrections(ws);
    const after = trajectoryOf(ws.root);
    expect(after.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 5 });
    expect(after.prepare('SELECT count FROM governance_correction_rate_limits').get()).toEqual({ count: 5 });
    after.close();
  });
});

describe('M6 TestDouble 全链 — 拒学 (refusal) and 失败恢复 (failure recovery), SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE §9', () => {
  const TEXT_A = '不要自作主张,这是错的,我说过修改前先调查已有实现';
  const TEXT_B = '又错了,撤销这个改动,我不允许不经确认就删文件';
  const TURN_2 = '01a048ae-cafe-4b2a-9d10-112233445566';

  it('拒学: a high-confidence NONE verdict creates no pain and does not poison the next real correction', async () => {
    const ws = sliceBWorkspace();
    await invokeHook(ws, userPromptPayload(ws, TEXT_A));
    const refusal = await runStage2CorrectionCycle({
      workspaceDir: ws.root,
      classifier: async () => ({ is_feedback: false, type: 'none', confidence: 0.92, reason: 'ordinary conversation' }),
    });
    expect(refusal.ok).toBe(true);
    if (refusal.ok) expect(refusal.resolvedNone).toBe(1);

    const db = trajectoryOf(ws.root);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT decision FROM governance_signal_admissions").get()).toEqual({ decision: 'resolved_none' });
    db.close();
    if (fs.existsSync(path.join(ws.root, '.pd', 'state.db'))) {
      const state = stateDbOf(ws.root);
      expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 0 });
      state.close();
    }

    // The refusal is per-candidate: a LATER genuine correction still admits.
    await invokeHook(ws, userPromptPayload(ws, TEXT_B, TURN_2));
    await settlePendingCorrections(ws);
    const after = trajectoryOf(ws.root);
    expect(after.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 1 });
    after.close();
    const state = stateDbOf(ws.root);
    expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 1 });
    state.close();
  });

  it('失败恢复: a classifier failure leaves the candidate pending with an attempt; the next cycle admits exactly once', async () => {
    const ws = sliceBWorkspace();
    await invokeHook(ws, userPromptPayload(ws, TEXT_A));
    const failed = await runStage2CorrectionCycle({
      workspaceDir: ws.root,
      classifier: async () => { throw new Error('model unavailable'); },
    });
    // Never NONE, never abandoned on the first failure: pending with an attempt.
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.admitted).toBe(0);
      expect(failed.stillPending).toBe(1);
      expect(failed.abandoned).toBe(0);
    }
    const mid = trajectoryOf(ws.root);
    expect(mid.prepare("SELECT decision FROM governance_signal_admissions").get()).toEqual({ decision: 'pending_llm_review' });
    expect(mid.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 0 });
    mid.close();

    // Recovery: the next worker cycle (healthy classifier) settles the SAME candidate once.
    await settlePendingCorrections(ws);
    const after = trajectoryOf(ws.root);
    expect(after.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 1 });
    expect(after.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get()).toEqual({ n: 1 });
    after.close();
    const state = stateDbOf(ws.root);
    expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 1 });
    state.close();
  });
});

// ── BDD (SPEC §18 scenarios 5/6/7 + live+transcript convergence) ───────────

const registry = createStepRegistry();
let bddWs: SliceBWorkspace;
let bddPayload: Record<string, unknown>;

registry.given('an isolated Codex Workspace with conversation ingestion enabled', () => {
  bddWs = sliceBWorkspace();
});
registry.when('Codex submits an ordinary prompt through the production hook', () => {
  bddPayload = userPromptPayload(bddWs, '帮我解释一下这个函数');
});
registry.then('one governance observation exists and no pain or task was created', async () => {
  const result = await invokeHook(bddWs, bddPayload);
  expect(result.status).toBe(0);
  const db = trajectoryOf(bddWs.root);
  expect(db.prepare('SELECT COUNT(*) AS n FROM governance_observations').get()).toEqual({ n: 1 });
  expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 0 });
  db.close();
});
registry.then('no correction rate-limit quota was consumed', () => {
  const db = trajectoryOf(bddWs.root);
  expect(db.prepare('SELECT COUNT(*) AS n FROM governance_correction_rate_limits').get()).toEqual({ n: 0 });
  db.close();
});
registry.when('Codex submits a high-precision owner correction through the production hook', () => {
  bddPayload = userPromptPayload(bddWs, '不要自作主张,这是错的,我说过修改前先调查已有实现');
});
registry.then('exactly one canonical pain with a deterministic id exists', async () => {
  const result = await invokeHook(bddWs, bddPayload);
  expect(result.status).toBe(0);
  // §6.2.2: the pending candidate settles through the worker-cycle governance
  // step (scripted judge — not real-model evidence) before the pain exists.
  await settlePendingCorrections(bddWs);
  const db = trajectoryOf(bddWs.root);
  const pain = db.prepare('SELECT canonical_pain_id FROM pain_events').get() as { canonical_pain_id: string };
  db.close();
  expect(pain.canonical_pain_id).toMatch(/^pain_host_[0-9a-f]{64}$/);
});
registry.then('exactly one pending Diagnostician task linked to that pain exists', () => {
  const db = trajectoryOf(bddWs.root);
  const pain = db.prepare('SELECT canonical_pain_id, runtime_task_id FROM pain_events').get() as { canonical_pain_id: string; runtime_task_id: string };
  db.close();
  expect(pain.runtime_task_id).toBe(`diagnosis_${pain.canonical_pain_id}`);
  const state = stateDbOf(bddWs.root);
  const task = state.prepare("SELECT status, input_ref FROM tasks WHERE task_kind = 'diagnostician'").get() as { status: string; input_ref: string };
  state.close();
  expect(task.status).toBe('pending');
  expect(task.input_ref).toBe(pain.canonical_pain_id);
});
registry.then('the bounded evidence promotion window was armed for the correction turn', () => {
  const db = trajectoryOf(bddWs.root);
  expect(db.prepare('SELECT state FROM governance_pending_promotion_tails').get()).toEqual({ state: 'pending' });
  db.close();
});
registry.when('Codex submits a high-precision owner correction through the production hook twice', async () => {
  bddPayload = userPromptPayload(bddWs, '不要自作主张,这是错的,我说过修改前先调查已有实现');
  await invokeHook(bddWs, bddPayload);
  await invokeHook(bddWs, bddPayload);
});
registry.then('still exactly one canonical pain and one pending Diagnostician task exist', async () => {
  // §6.2.2: settle the pending candidate (the two deliveries dedupe on the
  // pending marker — one row, one settle).
  await settlePendingCorrections(bddWs);
  const db = trajectoryOf(bddWs.root);
  expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 1 });
  db.close();
  const state = stateDbOf(bddWs.root);
  expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 1 });
  state.close();
});
registry.when('Codex reports a failed write tool through the production hook', async () => {
  bddPayload = postToolUsePayload(bddWs);
  const result = await invokeHook(bddWs, bddPayload);
  expect(result.status).toBe(0);
});
registry.when('the Stop transcript replay of the same tool call is ingested', async () => {
  const result = await invokeHook(bddWs, stopPayload(bddWs));
  expect(result.status).toBe(0);
});
registry.then('exactly one tool-call evidence row exists and no pain or task was created', () => {
  const db = trajectoryOf(bddWs.root);
  expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get()).toEqual({ n: 1 });
  db.close();
  // Phase A: a tool-only workspace has no admission and therefore no
  // governor state DB (and certainly no Diagnostician task).
  if (fs.existsSync(path.join(bddWs.root, '.pd', 'state.db'))) {
    const state = stateDbOf(bddWs.root);
    expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 0 });
    state.close();
  }
});

defineFeature(fs.readFileSync(resolveFeaturePath('docs/specs/features/codex-governance/codex-signal-admission.feature'), 'utf8'), registry);
