import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { runEntry } from './helpers/hook-runner.js';
import { cleanupTempDirs, fixturePayload, makeGovernance, makeHome, makeProjectDir, makeStateDb, makeTrajectory } from './helpers/workbench.js';

afterAll(cleanupTempDirs);

function setup(auto = true, host = true) {
  const home = makeHome();
  const workspace = makeGovernance(home, { workbuddyFlag: host, readyRuntime: true });
  const configPath = path.join(workspace, '.pd', 'config.yaml');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    features: Record<string, { enabled: boolean; category: string }>;
  };
  config.features.workbuddy_live_keyword_pain = { enabled: auto, category: 'quiet' };
  fs.writeFileSync(configPath, JSON.stringify(config));
  makeTrajectory(workspace);
  makeStateDb(workspace);
  const payload = fixturePayload('user-prompt-submit.json', {
    cwd: makeProjectDir(home, 'keyword'),
    prompt: '这是错的，应该先确认用户要求',
    is_internal_continuation: false,
    generation_id: 'native-p0-turn-1',
  });
  return { home, workspace, payload };
}
function rows(workspace: string, sql: string) {
  const db = new Database(path.join(workspace, '.state', 'trajectory.db'), { readonly: true });
  try { return db.prepare(sql).all() as Record<string, unknown>[]; } finally { db.close(); }
}
/**
 * `governance_signal_admissions` is created lazily on the first admission.
 * "Nothing was admitted" must therefore treat a missing table as 0 — not as
 * a test crash.
 */
function admissionCount(workspace: string): number {
  const db = new Database(path.join(workspace, '.state', 'trajectory.db'), { readonly: true });
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='governance_signal_admissions'").get();
    if (exists === undefined) return 0;
    return (db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get() as { n: number }).n;
  } finally { db.close(); }
}
function invoke(ws: ReturnType<typeof setup>, overrides: Record<string, unknown> = {}) {
  return runEntry(ws.home, JSON.stringify({ ...ws.payload, ...overrides }), 'UserPromptSubmit');
}
describe('P0 WorkBuddy live keyword Pain (P1 review round 3: no fabricated evidence)', () => {
  it('has no persisted behavior evidence → recoverable WAIT (no Pain, no task, no quota)', () => {
    // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 / WB-1: a proven native
    // trigger whose evidence is not committed yet is no longer terminally
    // abandoned — it waits for the Stop/worker ingestion to prove the mapping.
    // The safety contract is unchanged: no Pain, no task, no quota, no
    // fabricated trace. (See live-keyword-evidence-wait.test.ts for the
    // positive continuation once the evidence lands.)
    const ws = setup();
    const r = invoke(ws, { transcript_path: path.join(ws.home, 'must-not-open.jsonl') });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(rows(ws.workspace, 'SELECT canonical_pain_id FROM pain_events')).toHaveLength(0);
    const markers = rows(ws.workspace, 'SELECT decision, reason, task_payload_json, diagnostician_task_id FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ decision: 'awaiting_evidence', reason: 'evidence_not_persisted' });
    expect(String(markers[0]!.reason).length).toBeGreaterThan(0);
    expect(markers[0]!.diagnostician_task_id).toBeNull();
    // No `pain_event:` pseudo-trace may be persisted anywhere.
    expect(String(markers[0]!.task_payload_json ?? '')).not.toContain('pain_event:');
    expect(fs.existsSync(path.join(ws.home, 'must-not-open.jsonl'))).toBe(false);
    // No Diagnostician task store was even created: the abandoned marker never
    // reached ensureGovernanceDiagnosticianTask.
    const statePath = path.join(ws.workspace, '.pd', 'state.db');
    if (fs.existsSync(statePath)) {
      const state = new Database(statePath, { readonly: true });
      try {
        expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind='diagnostician'").get()).toEqual({ n: 0 });
      } finally { state.close(); }
    } else {
      expect(fs.existsSync(statePath)).toBe(false);
    }
  });
  it('is off by default or if host is off and preserves existing explicit paths', () => {
    for (const ws of [setup(false), setup(true, false)]) {
      expect(invoke(ws).status).toBe(0);
      expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    }
    const ws = setup(true);
    const explicit = invoke(ws, { prompt: 'PD记录痛苦：这是错的' });
    expect(explicit.status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(rows(ws.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(1);
  });
  it('deduplicates replay, but keeps independent native turns as separate observations', () => {
    const ws = setup();
    expect(invoke(ws).status).toBe(0);
    expect(invoke(ws).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(rows(ws.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(1);
    expect(invoke(ws, { generation_id: 'native-p0-turn-2' }).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(rows(ws.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(2);
  });
  it('ignores internal continuations, missing native ids, quotes, empathy, weak and oversized prompts', () => {
    const ws = setup();
    for (const overrides of [
      { is_internal_continuation: true },
      { is_internal_continuation: undefined },
      { generation_id: undefined },
      { prompt: '他说这是错的，其实是在引用第三方' },
      { prompt: '> 这是错的' },
      { prompt: '搞什么呀' },
      { prompt: '不对，再想想' },
      { prompt: '这是错的' + 'a'.repeat(18_000) },
    ]) {
      const result = invoke(ws, overrides);
      expect(result.status).toBe(0);
    }
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });
  it('never consumes the shared five-per-hour quota without real evidence', () => {
    const ws = setup();
    for (let i = 0; i < 6; i += 1) expect(invoke(ws, { generation_id: 'quota-' + i }).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(rows(ws.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(6);
  });

  // SPEC P-5 退役后的正向路径：句中出现 high 精度纠正词不再被句首预过滤静默丢弃。
  // 落点是 awaiting_evidence——证据闸门判定"证据尚未落库"，进入可恢复等待。
  it('mid-sentence high-precision correction reaches the evidence gate through the real hook', () => {
    const ws = setup();
    const r = invoke(ws, { prompt: '我早说了，这是错的', generation_id: 'native-positive-1' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    const markers = rows(ws.workspace, 'SELECT decision, reason FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ decision: 'awaiting_evidence', reason: 'evidence_not_persisted' });
    // Pain 与 Diagnostician Task 增量均为 0：证据闸门拒绝，不是检测未命中。
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    const statePath = path.join(ws.workspace, '.pd', 'state.db');
    if (fs.existsSync(statePath)) {
      const state = new Database(statePath, { readonly: true });
      try {
        expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind='diagnostician'").get()).toEqual({ n: 0 });
      } finally { state.close(); }
    } else {
      expect(fs.existsSync(statePath)).toBe(false);
    }
  });

  // 2026-11-05 (Owner decision): the keyword gate is OFF in WorkBuddy and
  // automatic detection is unavailable. Manual marking (the explicit prefix)
  // MUST keep working independently, and switching the gate off must never
  // delete or rewrite historical Pain evidence.
  describe('manual Pain marking is independent of the keyword gate', () => {
    it('gate OFF + explicit prefix still creates Pain, an admission and a Diagnostician task', () => {
      const ws = setup(false);
      const result = invoke(ws, { prompt: 'PD记录痛苦：这是错的' });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('status=received');
      expect(rows(ws.workspace, 'SELECT canonical_pain_id FROM pain_events')).toHaveLength(1);
      const markers = rows(ws.workspace, 'SELECT decision, diagnostician_task_id FROM governance_signal_admissions');
      expect(markers).toHaveLength(1);
      expect(markers[0]!.diagnostician_task_id).not.toBeNull();
    });

    it('gate OFF + ordinary text creates no Pain and no admission', () => {
      const ws = setup(false);
      expect(invoke(ws, { prompt: '帮我把这个函数改个名字' }).status).toBe(0);
      expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
      expect(admissionCount(ws.workspace)).toBe(0);
    });

    it('gate OFF + pain-shaped words without the prefix creates nothing (no automatic detection)', () => {
      const ws = setup(false);
      // fixture prompt: '这是错的，应该先确认用户要求'
      expect(invoke(ws).status).toBe(0);
      expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
      expect(admissionCount(ws.workspace)).toBe(0);
    });

    it('turning the gate OFF preserves historical Pain rows and their admission markers', () => {
      const ws = setup(true);
      expect(invoke(ws, { prompt: 'PD记录痛苦：未核对调用方就改了接口' }).status).toBe(0);
      const painBefore = rows(ws.workspace, 'SELECT * FROM pain_events');
      const markersBefore = rows(ws.workspace, 'SELECT * FROM governance_signal_admissions');
      expect(painBefore).toHaveLength(1);

      const configPath = path.join(ws.workspace, '.pd', 'config.yaml');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        features: Record<string, { enabled: boolean; category: string }>;
      };
      config.features.workbuddy_live_keyword_pain = { enabled: false, category: 'quiet' };
      fs.writeFileSync(configPath, JSON.stringify(config));

      // An automatic-shaped candidate arrives after the gate was switched off.
      expect(invoke(ws, { prompt: '这是错的，应该先确认用户要求', generation_id: 'after-gate-off' }).status).toBe(0);
      expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toEqual(painBefore);
      expect(rows(ws.workspace, 'SELECT * FROM governance_signal_admissions')).toEqual(markersBefore);
    });
  });

  // SPEC v0.3 §3.2.3 (D5 reverse): learned keywords are Stage-2 candidates only.
  // Without persisted trust evidence they now settle as observation_only.
  it('learned terms never trigger live Pain; P0 seed terms also need real evidence', () => {
    const ws = setup();
    fs.writeFileSync(path.join(ws.workspace, '.state', 'correction_keywords.json'), JSON.stringify({
      keywords: [
        { term: '方向完全反了', weight: 0.9, source: 'llm', truePositiveCount: 3, falsePositiveCount: 0 },
        { term: '可能不太对', weight: 0.9, source: 'llm', truePositiveCount: 1, falsePositiveCount: 0 },
      ],
    }));
    // 历史 TP≥3 的学习词也不再获得 STRONG 直通。
    expect(invoke(ws, { prompt: '方向完全反了，停下', generation_id: 'native-learned-1' }).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(invoke(ws, { prompt: '可能不太对', generation_id: 'native-learned-2' }).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    // 转述（词不在句首）→ 仍为零 Pain；P-5 退役后该句到达共享守卫，降级 ambiguous → abandoned。
    expect(invoke(ws, { prompt: '他说方向完全反了', generation_id: 'native-learned-3' }).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    // P0 seed 四词仍被识别，但同样没有持久化证据 → 进入可恢复等待（零 Pain）。
    expect(invoke(ws, { generation_id: 'native-learned-4' }).status).toBe(0);
    expect(rows(ws.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(rows(ws.workspace, "SELECT decision FROM governance_signal_admissions WHERE decision='awaiting_evidence'")).toHaveLength(4);
  });
});
