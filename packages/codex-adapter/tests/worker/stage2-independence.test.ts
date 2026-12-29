/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.5 — Stage-2 independence.
 *
 * Injected condition (spec text): "诊断任务为零、待复核大于零、宿主工具声明写入失败".
 * The independent candidate review must still run (it shares only the
 * trajectory store and the source consent), the stages that DEPEND on the host
 * tool declaration must stay explicitly blocked, and recovery must not repeat
 * a review that already settled.
 *
 * Production path: the built Codex hook commits a transcript-only correction as
 * `pending_llm_review`; the REAL worker cycle then runs with only the
 * classifier scripted (a confirming stand-in, NOT real-model evidence).
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { runHookExecutable } from '../helpers/pd-hook-runner.js';
import { writeGrantedCodexConsent } from '../helpers/consent.js';
import { initializeCodexRuntimeBaseline } from '../helpers/runtime-baseline.js';
import { runCodexWorkspaceWorkerCycle } from '../../src/worker/workspace-worker.js';

const FIXTURES = new URL('../fixtures/g1-contract/', import.meta.url);
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TURN_1 = '01a048ae-b344-7eb2-804b-a2fa34302fb3';
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const MARKER_KEY = `codex|${ROLLOUT_UUID}|${TURN_1}|user`;

interface Workspace { root: string; codexHome: string; transcriptPath: string }

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-stage2-indep-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(root, '.state'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'test-provider', model: 'test-model',
    apiKeyEnv: 'PD_STAGE2_INDEP_TEST_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  process.env.PD_STAGE2_INDEP_TEST_KEY = 'test-key';
  // The Diagnostician capability is an intentional Owner pause here: the
  // injected condition is "diagnosis tasks = 0", and no model may be called —
  // Stage-2 and the declaration gate must be exercised on their own.
  config.internalAgents = config.internalAgents ?? { defaultRuntime: 'pd.default', agents: {} };
  config.internalAgents.agents = config.internalAgents.agents ?? {};
  config.internalAgents.agents.diagnostician = { enabled: false, runtimeProfile: 'pd.default' };
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  writeGrantedCodexConsent(root);
  initializeCodexRuntimeBaseline(root);
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-stage2-indep-home-'));
  dirs.push(codexHome);
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  const transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
  fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), transcriptPath);
  // Same provider envelope and identity as the checked-in Stop fixture, with
  // the synthetic correction and a recent timestamp window.
  const oldTime = Date.parse('2026-08-28T14:03:23.909Z');
  const newTime = Date.now() - 60_000;
  const records = fs.readFileSync(transcriptPath, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(transcriptPath, records.map((line, i) => line
    .replace(/"timestamp":"([^"]+)"/u, (raw, ts: string) => Number.isFinite(Date.parse(ts))
      ? `"timestamp":"${new Date(Date.parse(ts) + newTime - oldTime).toISOString()}"` : raw)
    .replace(i === 4 || i === 5 ? /Use the shell tool[^"]*/u : /^(?!)$/u,
      '你理解错了，请保留原来的接口，只修改测试数据。')).join('\n') + '\n');
  return { root, codexHome, transcriptPath };
}

function stopPayload(ws: Workspace): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION, turn_id: TURN_1, transcript_path: ws.transcriptPath, cwd: ws.root,
    model: 'gpt-5.6-sol', permission_mode: 'bypassPermissions',
    hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'FIXURE-A-DONE',
  };
}

interface Marker { decision: string; diagnostician_task_id: string | null }

function markers(ws: Workspace): Marker[] {
  const db = new Database(path.join(ws.root, '.state', 'trajectory.db'), { readonly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'governance_signal_admissions'").get() === undefined) return [];
    return db.prepare('SELECT decision, diagnostician_task_id FROM governance_signal_admissions WHERE logical_observation_key = ?')
      .all(MARKER_KEY) as Marker[];
  } finally { db.close(); }
}

function stateCount(ws: Workspace, sql: string): number {
  const db = new Database(path.join(ws.root, '.pd', 'state.db'), { readonly: true });
  try { return (db.prepare(sql).get() as { n: number }).n; } finally { db.close(); }
}

/** Pain rows live in the workspace trajectory store, not in state.db. */
function painCount(ws: Workspace): number {
  const db = new Database(path.join(ws.root, '.state', 'trajectory.db'), { readonly: true });
  try { return (db.prepare('SELECT COUNT(*) AS n FROM pain_events').get() as { n: number }).n; } finally { db.close(); }
}

/** Block the declarations directory with a regular file (the PRI-813 recipe). */
function blockDeclaration(ws: Workspace): string {
  const blocked = path.join(ws.root, '.pd', 'host-tool-semantics');
  fs.writeFileSync(blocked, 'not a directory');
  return blocked;
}

const confirmingVerdict = { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'fixture confirmation' } as const;

describe('Codex worker cycle — Stage-2 independence from the host tool declaration (§5.5)', () => {
  it('diagnosis tasks = 0, pending review > 0, declaration write fails → the review still runs, the dependent downstream is explicitly blocked, recovery does not repeat it', async () => {
    const ws = makeWorkspace();
    const stop = await runHookExecutable(ws.codexHome, JSON.stringify(stopPayload(ws)));
    expect(stop.status).toBe(0);
    expect(markers(ws)).toEqual([{ decision: 'pending_llm_review', diagnostician_task_id: null }]);
    expect(stateCount(ws, "SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'")).toBe(0);

    const blocked = blockDeclaration(ws);
    const reviewed: string[] = [];
    const classifier = async (text: string) => {
      reviewed.push(text);
      return confirmingVerdict;
    };

    const first = await runCodexWorkspaceWorkerCycle({
      workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome }, stage2Classifier: classifier,
    });
    // The dependent stage is blocked and the cycle says so.
    expect(first.mode).toBe('degraded');
    expect(first.reason).toContain('host_tool_declaration_persist_failed');
    expect(first.nextAction).toContain('.pd/host-tool-semantics/codex.json');
    expect(first.report?.downstream).toBeNull();
    // …while the independent review ran to completion in the SAME cycle.
    expect(first.report?.stage2).toMatchObject({ ok: true, classifier: 'used', claimed: 1, admitted: 1 });
    // Exactly the one pending candidate was reviewed — the correction turn itself.
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toContain('你理解错了');
    expect(markers(ws)).toEqual([{ decision: 'admitted', diagnostician_task_id: expect.any(String) }]);
    expect(painCount(ws)).toBe(1);
    expect(stateCount(ws, "SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'")).toBe(1);

    // Recovery: the declaration can be written again.
    fs.rmSync(blocked);
    const second = await runCodexWorkspaceWorkerCycle({
      workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome }, stage2Classifier: classifier,
    });
    expect(second.reason ?? '').not.toContain('host_tool_declaration_persist_failed');
    expect(second.report?.downstream).not.toBeNull();
    // The settled marker is terminal: nothing is re-reviewed, re-admitted or duplicated.
    expect(second.report?.stage2).toMatchObject({ claimed: 0, admitted: 0 });
    expect(reviewed).toHaveLength(1);
    expect(markers(ws)).toEqual([{ decision: 'admitted', diagnostician_task_id: expect.any(String) }]);
    expect(painCount(ws)).toBe(1);
    expect(stateCount(ws, "SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'")).toBe(1);
  });

  it('a disabled classifier neither clears the backlog nor reports a hit', async () => {
    const ws = makeWorkspace();
    const stop = await runHookExecutable(ws.codexHome, JSON.stringify(stopPayload(ws)));
    expect(stop.status).toBe(0);
    const blocked = blockDeclaration(ws);

    const result = await runCodexWorkspaceWorkerCycle({
      workspaceDir: ws.root, env: { CODEX_HOME: ws.codexHome }, stage2Classifier: null,
    });
    expect(result.report?.stage2).toMatchObject({ classifier: 'disabled', admitted: 0, resolvedNone: 0, abandoned: 0 });
    // The candidate is still waiting for its review — nothing was fabricated either way.
    expect(markers(ws)).toEqual([{ decision: 'pending_llm_review', diagnostician_task_id: null }]);
    expect(painCount(ws)).toBe(0);
    fs.rmSync(blocked);
  });
});
