import { applyTrajectorySchemaBase, SqliteConnection, PainToPrincipleService } from '@principles/core/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  admitGovernanceSignals,
  buildSharedSeedKeywordStore,
  createSharedCorrectionKeywordStore,
  ensureGovernanceContinuation,
  ensureGovernanceDiagnosticianTask,
  evaluateCorrectionSignal,
  SHARED_CORRECTION_RULE_VERSION,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  reconcileGovernanceContinuation,
  type GovernanceCorrectionCandidate,
} from '../src/governance-signal-admission.js';
import { runStage2CorrectionCycle } from '../src/signal-stage2-cycle.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CODEX_INGESTION_DISCLOSURE_VERSION } from '../src/codex-disclosure.js';
import { deriveProductionCorrectionPainIdentity } from '../src/production-pain-evidence.js';
import { getDefaultPdConfig, invalidatePainSignalBridge, TRAJECTORY_SCHEMA_VERSION } from '@principles/core/runtime';

/**
 * Slice B admission matrix (SPEC §18/§19, PRI-623): detector semantics,
 * canonical pain exactly-once, the persisted STRONG rate-limit bucket,
 * tool-failure gate parity with the production handler, task continuation,
 * and the cross-store reconciliation pass. Every test exercises the public
 * module boundary against a real workspace trajectory.db.
 */


let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gov-admission-'));
  seededObservationKeys.clear();
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
  // ADR-0029: admitting a signal creates the Diagnostician continuation through
  // the shared runtime resolver, so the workspace needs a READY profile. The
  // shipped default is a pi-ai profile with empty placeholders (needs_setup),
  // so declare the profile these admission tests run against.
  const config = getDefaultPdConfig();
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'gov-prov', model: 'gov-model',
    apiKeyEnv: 'GOV_ADMISSION_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  // B-class automatic submissions need the workspace flag (fail-closed default).
  config.features = { ...config.features, automatic_pain_submission: { category: 'quiet', enabled: true } };
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  const state = new SqliteConnection(workspaceDir);
  state.getDb();
  state.close();
  // JSON is valid YAML — same trick the sibling cycle tests use.
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
  // PRI-1283 R2: continuation/reconciliation promotion additionally requires a
  // GRANTED consent-ledger record (flag alone no longer authorizes reading
  // governance observations). These suites exercise the legitimate
  // consent-on production state; the revocation behaviors live in
  // source-revocation-safety.test.ts.
  recordConversationIngestionConsent(workspaceDir, 'codex', {
    decision: 'granted',
    decidedVia: 'pd_codex_setup',
    decidedAt: NOW.toISOString(),
    disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
  });
  process.env.GOV_ADMISSION_KEY = 'test-key';
});

afterEach(async () => {
  delete process.env.GOV_ADMISSION_KEY;
  // PainToPrincipleService caches its bridge (with an open state.db handle)
  // per workspace; drop it so the temp workspace can be removed on Windows.
  invalidatePainSignalBridge(workspaceDir);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
});

const NOW = new Date('2026-08-30T12:00:00.000Z');

/** Open the workspace trajectory read-only, run fn, ALWAYS close (Windows file-lock hygiene). */
function withTrajectory<T>(fn: (db: Database.Database) => T): T {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return fn(sqlite);
  } finally {
    sqlite.close();
  }
}

function correction(overrides: Partial<GovernanceCorrectionCandidate> = {}): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: 'codex|rollout-1|turn-1|user',
    rolloutIdentity: 'rollout-1',
    rootSessionId: 'root-session-1',
    hostTurnId: 'turn-1',
    text: '不要自作主张,这是错的,我说过先调查已有实现',
    observedAt: NOW.toISOString(),
    ...overrides,
  };
}

/**
 * Production precondition: Codex admission only receives a correction after
 * ingestion has persisted the triggering user observation. Seed the same
 * durable row here so the suite exercises the real evidence path instead of
 * the retired `governance_observation:<key>` fabrication. Without a persisted
 * row, admission correctly degrades to `observation_only`.
 */
const seededObservationKeys = new Set<string>();

function seedCodexEvidence(candidate: GovernanceCorrectionCandidate): void {
  if (candidate.hostKind !== 'codex') return;
  if (seededObservationKeys.has(candidate.logicalObservationKey)) return;
  ingestGovernanceObservations({
    workspaceDir,
    rollout: {
      hostKind: 'codex',
      rolloutIdentity: candidate.rolloutIdentity,
      rootSessionId: candidate.rootSessionId,
    },
    observations: [{
      hostKind: 'codex',
      rolloutIdentity: candidate.rolloutIdentity,
      rootSessionId: candidate.rootSessionId,
      hostTurnId: candidate.hostTurnId,
      kind: 'user_turn',
      logicalObservationKey: candidate.logicalObservationKey,
      // Transcript source order: the production Stage-2 context hydrator
      // requires verifiable ordering instead of guessing from insertion ids.
      recordByteStart: 10,
      visibleText: candidate.text,
      source: 'live_hook',
      completeness: 'complete',
      observedAt: NOW.toISOString(),
    }],
    now: NOW,
  });
  seededObservationKeys.add(candidate.logicalObservationKey);
}

function admit(candidates: readonly GovernanceCorrectionCandidate[], now: Date = NOW) {
  for (const candidate of candidates) {
    if (candidate.kind === 'user_correction') seedCodexEvidence(candidate);
  }
  return admitGovernanceSignals({ workspaceDir, candidates, now, keywordStore: buildSharedSeedKeywordStore() });
}

/** Same production precondition, but with an explicit keyword store (rule-version tests). */
function admitDirect(
  candidates: readonly GovernanceCorrectionCandidate[],
  keywordStore?: ReturnType<typeof buildSharedSeedKeywordStore>,
  now: Date = NOW,
) {
  for (const candidate of candidates) {
    if (candidate.kind === 'user_correction') seedCodexEvidence(candidate);
  }
  return admitGovernanceSignals({ workspaceDir, candidates, now, ...(keywordStore !== undefined ? { keywordStore } : {}) });
}

/**
 * §6.2.2 post-switch helpers. Keyword corrections land as `pending_llm_review`
 * candidates; the production Stage-2 confirmation path settles them into admitted
 * pains. The scripted classifier below is a stand-in — NOT real-model evidence.
 */

/** Read the durable canonical pain id for one logical observation key. */
function readCanonicalPainId(logicalObservationKey: string): string {
  const row = withTrajectory((db) => db.prepare('SELECT canonical_pain_id FROM governance_signal_admissions WHERE logical_observation_key = ?').get(logicalObservationKey));
  if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error(`admission row missing for ${logicalObservationKey}`);
  const value = (row as { canonical_pain_id?: unknown }).canonical_pain_id;
  if (typeof value !== 'string' || value.length === 0) throw new Error(`admission produced no canonical pain id for ${logicalObservationKey}`);
  return value;
}

/**
 * Run one production Stage-2 cycle over the workspace's pending candidates
 * (at most 2 rows per cycle) and return the report.
 */
function runOneStage2Cycle(now: Date = NOW) {
  return runStage2CorrectionCycle({
    workspaceDir,
    classifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.95, reason: 'seeded confirmation' }),
    now,
  });
}

/**
 * Settle every pending candidate through the production Stage-2 cycle
 * (bounded: at most 2 rows per cycle) and return the total admitted count.
 */
async function settleAllPending(now: Date = NOW): Promise<number> {
  let admitted = 0;
  for (let cycle = 0; cycle < 25; cycle += 1) {
    const report = await runOneStage2Cycle(now);
    if (!report.ok) throw new Error(`stage-2 settle failed: ${report.reason ?? JSON.stringify(report)}`);
    admitted += report.admitted;
    if (report.claimed === 0) break; // nothing pending left
  }
  return admitted;
}

it('keeps tool-call project scope nullable when no host cwd fact exists', () => {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at)
    VALUES (?, ?, ?, ?, ?)`)
    .run('legacy-session', 'apply_patch', 'success', '{}', NOW.toISOString());
  db.close();

  const result = admit([correction()]);
  expect(result.ok).toBe(true);
  expect(withTrajectory((sqlite) => sqlite.prepare('SELECT project_dir FROM tool_calls WHERE session_id = ?').get('legacy-session')))
    .toEqual({ project_dir: null });
  expect(withTrajectory((sqlite) => sqlite.prepare('PRAGMA table_info(tool_calls)').all()
    .some((row) => typeof row === 'object' && row !== null && Reflect.get(row, 'name') === 'project_dir')))
    .toBe(true);
});

/**
 * Clean-Slate regression: a v1 workspace carrying retired GFI columns is not
 * migrated in place. Admission fails closed before any governance write.
 */
it('rejects a v1 workspace carrying retired GFI columns before admitting', () => {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  db.prepare('UPDATE schema_version SET version = 1').run();
  db.close();

  const result = admit([correction()]);
  expect(result.ok).toBe(false);
  expect(result.reason).toContain('schema_version_incompatible');
  expect(result.nextAction).toBeTruthy();
  expect(withTrajectory((sqlite) => sqlite.prepare('SELECT version FROM schema_version LIMIT 1').get()))
    .toEqual({ version: 1 });
  expect(withTrajectory((sqlite) => sqlite.prepare('SELECT COUNT(*) AS count FROM pain_events').get()))
    .toEqual({ count: 0 });
});

/**
 * Slice A promotion substrate: ingest the rollout PLUS its triggering user turn
 * so evidence promotion can succeed. promoteGovernanceEvidence requires BOTH
 * the governance_rollouts row and the trigger observation row
 * (`rollout_not_found` / `trigger_not_found` otherwise — SPEC §13 Case A/B/C).
 */
function ingestRollout(turnId: string): void {
  ingestGovernanceObservations({
    workspaceDir,
    rollout: { hostKind: 'codex', rolloutIdentity: 'rollout-1', rootSessionId: 'root-session-1' },
    observations: [
      {
        hostKind: 'codex',
        rolloutIdentity: 'rollout-1',
        rootSessionId: 'root-session-1',
        hostTurnId: turnId,
        kind: 'user_turn',
        logicalObservationKey: `codex|rollout-1|${turnId}|user`,
        visibleText: '不要自作主张,这是错的',
        source: 'live_hook',
        completeness: 'complete',
        observedAt: NOW.toISOString(),
      },
    ],
    now: NOW,
  });
}

describe('shared correction detector (SPEC §12)', () => {
  // §6.2.2 switch: Stage-1 detection no longer emits a direct STRONG — every valid
  // hit is a confirmation candidate for the host's Stage-2 / batch-confirmation path.
  it('classifies a real owner correction as a confirmation candidate (no direct STRONG)', () => {
    const detection = evaluateCorrectionSignal({
      workspaceDir,
      text: '不要自作主张,这是错的',
      sessionId: 's1',
      detectedAt: NOW.toISOString(),
      store: buildSharedSeedKeywordStore(),
    });
    expect(detection.output.isSignal).toBe(false);
    expect(detection.output.strength).toBeNull();
    expect(detection.output.matchedPrecision).toBe('ambiguous');
    expect(detection.output.matchedTerms).toContain('不要自作主张');
    expect(detection.output.matchedTerms).toContain('这是错的');
    expect(detection.ruleVersion).toBe(2);
  });

  it('rejects ordinary conversation and weak negation as non-signals', () => {
    for (const text of ['帮我解释一下这个函数', '不是,我问的是另一个 API。', '请实现一个不能访问公网的 sandbox。']) {
      const detection = evaluateCorrectionSignal({ workspaceDir, text, sessionId: 's1', detectedAt: NOW.toISOString(), store: buildSharedSeedKeywordStore() });
      // Ambiguous hits (不对/错了) require LLM confirmation which the sync
      // bounded path never runs — they are not signals here.
      expect(detection.output.isSignal && detection.output.strength === 'STRONG' && detection.output.matchedPrecision === 'high').toBe(false);
    }
  });

  it('consumes the same learned store file as OpenClaw (host-neutral resolution)', () => {
    const store = createSharedCorrectionKeywordStore({ workspaceDir });
    expect(store.resolve().terms['这是错的']).toBeDefined();
    // The optimizer writes the shared learner file → next resolve consumes it.
    fs.writeFileSync(path.join(workspaceDir, '.state', 'correction_keywords.json'), JSON.stringify({
      keywords: [{ term: '先调查再说', weight: 0.9, source: 'user' }],
    }));
    const after = store.resolve();
    expect(after.terms['先调查再说']).toBeDefined();
    expect(after.terms['先调查再说']?.precision).toBe('high');
    expect(after.version).toBe(2);
  });

  it('falls back to the seed store when the learner file is missing or malformed', () => {
    const store = createSharedCorrectionKeywordStore({ workspaceDir });
    expect(Object.keys(store.resolve().terms).length).toBeGreaterThan(3);
    fs.writeFileSync(path.join(workspaceDir, '.state', 'correction_keywords.json'), '{not-json');
    expect(store.resolve().terms['这是错的']).toBeDefined();
  });
});

describe('learned keyword gate — PRI-788 G3 reversal (SPEC v0.3 §3.2.3)', () => {
  // 单调递增的测试 mtime：Date.now() 粒度可能粗于两次写入间隔，若两次调用拿到
  // 同一个值，文件缓存不会失效、重新加载行为不被验证，断言会随机失败。
  let learnerMtimeMs = 0;

  beforeEach(() => {
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    learnerMtimeMs = 0;
  });

  function writeLearnerFile(keywords: unknown[]): void {
    const filePath = path.join(workspaceDir, '.state', 'correction_keywords.json');
    fs.writeFileSync(filePath, JSON.stringify({ keywords }));
    // mtime 粒度可能低于写入间隔——强制推进以绕过 mtime 缓存
    const mtimeMs = Math.max(Date.now(), learnerMtimeMs + 1);
    learnerMtimeMs = mtimeMs;
    fs.utimesSync(filePath, new Date(mtimeMs), new Date(mtimeMs));
  }

  function resolveTerm(term: string) {
    const store = createSharedCorrectionKeywordStore({ workspaceDir });
    const resolved = store.resolve();
    return resolved.terms[term];
  }

  it('llm-learned terms never earn high precision, regardless of TP/FP history', () => {
    writeLearnerFile([
      // 历史上完美的计数也不再获得 STRONG 直通（D5 逆转）。
      { term: '先确认再改', weight: 0.8, source: 'llm', truePositiveCount: 30, falsePositiveCount: 0 },
      { term: '又错了', weight: 0.8, source: 'llm', truePositiveCount: 2, falsePositiveCount: 0 },
      { term: '重来', weight: 0.8, source: 'llm', truePositiveCount: 5, falsePositiveCount: 1 },
    ]);
    for (const term of ['先确认再改', '又错了', '重来']) {
      expect(resolveTerm(term)?.precision).toBe('ambiguous');
    }
  });

  it('learned term is a Stage-2 candidate but the sync admission path never creates Pain', () => {
    writeLearnerFile([
      { term: '先确认再改', weight: 0.8, source: 'llm', truePositiveCount: 3, falsePositiveCount: 0 },
    ]);
    const detection = evaluateCorrectionSignal({
      workspaceDir,
      text: '先确认再改这个文件',
      sessionId: 's1',
      detectedAt: NOW.toISOString(),
    });
    // 学习词仍能进入候选（可被 Stage 2 看到）……
    expect(detection.output.matchedPrecision).toBe('ambiguous');
    expect(detection.output.matchedTerms).toContain('先确认再改');
    // ……但同步高精度路径不产生 STRONG，因此不产生 Pain。
    expect(detection.output.isSignal).toBe(false);
    const result = admitDirect([correction({ text: '先确认再改这个文件', logicalObservationKey: 'codex|r1|t1|user', rolloutIdentity: 'r1' })]);
    expect(result.ok).toBe(true);
    // 学习词现在成为可审计的 pending 候选（Stage 2 优先候选），仍不产生 Pain。
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review' });
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 0 });
    expect(withTrajectory((db) => db.prepare('SELECT decision FROM governance_signal_admissions').all())).toEqual([{ decision: 'pending_llm_review' }]);
  });

  it('low-evidence learned terms stay gated (no bypass of the existing precision rules)', () => {
    writeLearnerFile([
      { term: '先确认再改', weight: 0.8, source: 'llm', truePositiveCount: 3, falsePositiveCount: 0 },
      { term: '低质量词', weight: 0.3, source: 'user' },
    ]);
    expect(resolveTerm('先确认再改')?.precision).toBe('ambiguous');
    expect(resolveTerm('低质量词')?.precision).toBe('ambiguous');
  });

  it('非整数/负数/越界历史计数不影响有效静态词，不能借旧计数进入 high', () => {
    writeLearnerFile([
      // 3.1 满足 `tp >= 3` 却并非三个真实确认样本 → 必须被拒绝
      { term: '伪造证据', weight: 0.8, source: 'llm', truePositiveCount: 3.1, falsePositiveCount: 0 },
      { term: '负证据', weight: 0.8, source: 'llm', truePositiveCount: 9, falsePositiveCount: -1 },
      { term: '越界证据', weight: 0.8, source: 'llm', truePositiveCount: Number.MAX_SAFE_INTEGER + 1, falsePositiveCount: 0 },
      // 合法整数计数通过校验，但学习词仍只作候选（G3 逆转）
      { term: '先确认再改', weight: 0.8, source: 'llm', truePositiveCount: 3, falsePositiveCount: 0 },
    ]);
    expect(resolveTerm('伪造证据')).toMatchObject({precision:'ambiguous',weight:0.8});
    expect(resolveTerm('负证据')).toMatchObject({precision:'ambiguous',weight:0.8});
    expect(resolveTerm('越界证据')).toMatchObject({precision:'ambiguous',weight:0.8});
    expect(resolveTerm('先确认再改')?.precision).toBe('ambiguous');
  });

  it('owner-promoted terms keep the weight-based rule (Owner decision not gated by evidence)', () => {
    writeLearnerFile([
      { term: '别自作聪明', weight: 0.9, source: 'user', truePositiveCount: 0, falsePositiveCount: 0 },
      { term: '字太大了', weight: 0.5, source: 'user' },
    ]);
    expect(resolveTerm('别自作聪明')?.precision).toBe('high');
    expect(resolveTerm('字太大了')?.precision).toBe('ambiguous');
  });

  it('new owner-approved seed phrases are confirmation candidates (precision is metadata post-switch)', () => {
    const detection = evaluateCorrectionSignal({
      workspaceDir,
      text: '我说的是先确认再改,谁让你直接动主分支的',
      sessionId: 's1',
      detectedAt: NOW.toISOString(),
      store: buildSharedSeedKeywordStore(),
    });
    // §6.2.2: precision no longer routes — both hits are candidates, uniformly ambiguous.
    expect(detection.output.isSignal).toBe(false);
    expect(detection.output.matchedPrecision).toBe('ambiguous');
    expect(detection.output.matchedTerms).toContain('我说的是');
    expect(detection.output.matchedTerms).toContain('谁让你');
    // The store's precision metadata keeps its weight-based shape (metadata only).
    for (const seed of ['不是让你', '谁让你', '又搞错']) {
      expect(buildSharedSeedKeywordStore().terms[seed]?.precision).toBe('high');
    }
    for (const seed of ['我说的是', '都说了']) {
      expect(buildSharedSeedKeywordStore().terms[seed]?.precision).toBe('ambiguous');
    }
  });
});

describe('P-1 semantic guards on the shared Codex/WorkBuddy detector (SPEC v0.3 §3.2.2)', () => {
  it('`他说这是错的` never reaches STRONG through the bare-substring Codex path', () => {
    const detection = evaluateCorrectionSignal({
      workspaceDir,
      text: '他说这是错的',
      sessionId: 's1',
      detectedAt: NOW.toISOString(),
      store: buildSharedSeedKeywordStore(),
    });
    expect(detection.output.isSignal).toBe(false);
    expect(detection.output.matchedPrecision).toBe('ambiguous');
    expect(detection.output.matchedTerms).toContain('这是错的');
  });

  it('quoted third-party words alone are not a candidate at all', () => {
    const detection = evaluateCorrectionSignal({
      workspaceDir,
      text: '他说“这是错的”，但我不确定',
      sessionId: 's1',
      detectedAt: NOW.toISOString(),
      store: buildSharedSeedKeywordStore(),
    });
    expect(detection.output.isSignal).toBe(false);
    expect(detection.output.matchedTerms).toEqual([]);
  });

  it('downgraded colloquial terms stay candidates, never STRONG', () => {
    for (const text of ['我说的是这个文件', '都说了别改这个']) {
      const detection = evaluateCorrectionSignal({
        workspaceDir,
        text,
        sessionId: 's1',
        detectedAt: NOW.toISOString(),
        store: buildSharedSeedKeywordStore(),
      });
      expect(detection.output.isSignal).toBe(false);
      expect(detection.output.matchedPrecision).toBe('ambiguous');
    }
  });

  it('ordinary requirement changes produce no signal and no candidate', () => {
    const detection = evaluateCorrectionSignal({
      workspaceDir,
      text: '请把按钮改成蓝色',
      sessionId: 's1',
      detectedAt: NOW.toISOString(),
      store: buildSharedSeedKeywordStore(),
    });
    expect(detection.output.isSignal).toBe(false);
    expect(detection.output.matchedTerms).toEqual([]);
  });

  it('an inconsistent Codex lineage is refused by PainIngress: zero Pain, terminal abandoned marker', () => {
    // rc-6: the logical key does not embed this rollout identity.
    const result = admit([correction({
      text: '这是错的',
      rolloutIdentity: 'rollout-actual',
      logicalObservationKey: 'codex|rollout-other|turn-9|user',
    })]);
    expect(result.ok).toBe(true);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'abandoned', reason: 'lineage_mismatch' });
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 0 });
    expect(withTrajectory((db) => db.prepare('SELECT decision, reason FROM governance_signal_admissions').get())).toEqual({ decision: 'abandoned', reason: 'lineage_mismatch' });
  });
});

describe('correction admission → one canonical pain (SPEC §10/§12)', () => {
  it('admits a real correction once with a deterministic content-derived id', async () => {
    // §6.2.2: the keyword correction lands as a pending candidate; the production
    // Stage-2 confirmation settles it into the canonical pain.
    const first = admit([correction()]);
    expect(first.ok).toBe(true);
    expect(first.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-1|user');
    expect(painId).toMatch(/^pain_host_[0-9a-f]{64}$/);
    // Deterministic identity: same fields → same id, independent of the module call.
    // The canonical JSON carries `occurrenceId` (the host turn id, SPEC §10).
    const derived = deriveProductionCorrectionPainIdentity({ workspaceDir, sessionId: 'root-session-1', occurrenceId: 'turn-1', text: correction().text });
    expect(derived.painId).toBe(painId);
    const rows = withTrajectory((db) => db.prepare('SELECT source, score, severity, origin, canonical_pain_id FROM pain_events').all());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'user_correction', score: 70, severity: 'severe', origin: 'system_infer', canonical_pain_id: painId });
  });

  it('re-delivery of the same logical observation is an admission no-op (live + transcript, SPEC §10)', async () => {
    const first = admit([correction()]);
    expect(first.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    // Pre-settle redelivery: the pending marker dedupes — no second row, no pain.
    const preSettle = admit([correction()]);
    expect(preSettle.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: true });
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 0 });
    await settleAllPending();
    // Post-settle redelivery: the admitted marker is a no-op carrying the pain id.
    const second = admit([correction()]);
    expect(second.outcomes?.[0]).toMatchObject({ disposition: 'already_admitted' });
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 1 });
  });

  it('the loser of a concurrent marker-INSERT race converges instead of contradicting the durable state', async () => {
    // §6.2.2: settle the winner through the production Stage-2 path first, so the
    // race converges on a durable ADMITTED marker — the post-switch production shape.
    const first = admit([correction()]);
    expect(first.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const winnerRow = withTrajectory((db) => db.prepare('SELECT canonical_pain_id, diagnostician_task_id FROM governance_signal_admissions WHERE logical_observation_key = ?').get('codex|rollout-1|turn-1|user'));
    if (winnerRow === null || typeof winnerRow !== 'object' || Array.isArray(winnerRow)) throw new Error('winner admission row missing');
    const winner = {
      canonicalPainId: String((winnerRow as { canonical_pain_id?: unknown }).canonical_pain_id ?? ''),
      diagnosticianTaskId: typeof (winnerRow as { diagnostician_task_id?: unknown }).diagnostician_task_id === 'string'
        ? String((winnerRow as { diagnostician_task_id?: unknown }).diagnostician_task_id)
        : null,
    };

    // Two hook PROCESSES admitting the same delivery can both pass the
    // pre-transaction marker probe before either commits; better-sqlite3 is
    // synchronous, so the interleaving is simulated deterministically at the
    // factory seam: hide the winner's marker from the pre-probe only, make the
    // loser's marker INSERT hit the winner's UNIQUE constraint, and let the
    // post-rollback convergence probe re-read the store fresh (rc-7).
    const real = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      let markerProbes = 0;
      const loserDb = new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop === 'prepare') {
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (sql.includes('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?')) {
                markerProbes += 1;
                if (markerProbes === 1) return { get: () => undefined } as unknown as typeof statement;
                return statement;
              }
              if (sql.includes('INSERT INTO governance_signal_admissions')) {
                return { run: () => { throw new Error('UNIQUE constraint failed: governance_signal_admissions.logical_observation_key'); } } as unknown as typeof statement;
              }
              return statement;
            };
          }
          return value.bind(target);
        },
      }) as unknown as Database.Database;
      const loser = admitGovernanceSignals({
        workspaceDir,
        candidates: [correction()],
        now: NOW,
        keywordStore: buildSharedSeedKeywordStore(),
        databaseFactory: () => loserDb,
      });
      expect(loser.ok).toBe(true);
      expect(loser.outcomes?.[0]).toMatchObject({ disposition: 'already_admitted', canonicalPainId: winner.canonicalPainId, diagnosticianTaskId: winner.diagnosticianTaskId });
      // The loser's rolled-back attempt left the durable state untouched.
      expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 1 });
      expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get())).toEqual({ n: 1 });
    } finally {
      real.close();
    }

    // Negative control: a marker-INSERT failure with NO durable marker to
    // converge on still propagates fail-loud (rc-3), not a fake convergence.
    const realNoMarker = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      const blindDb = new Proxy(realNoMarker, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop === 'prepare') {
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (sql.includes('FROM governance_signal_admissions WHERE logical_observation_key = ?')) {
                return { get: () => undefined } as unknown as typeof statement;
              }
              if (sql.includes('INSERT INTO governance_signal_admissions')) {
                return { run: () => { throw new Error('UNIQUE constraint failed: governance_signal_admissions.logical_observation_key'); } } as unknown as typeof statement;
              }
              return statement;
            };
          }
          return value.bind(target);
        },
      }) as unknown as Database.Database;
      const blind = admitGovernanceSignals({
        workspaceDir,
        candidates: [correction()],
        now: NOW,
        keywordStore: buildSharedSeedKeywordStore(),
        databaseFactory: () => blindDb,
      });
      expect(blind.ok).toBe(false);
      expect(blind.ok === false && blind.reason.startsWith('governance_admission_failed:')).toBe(true);
    } finally {
      realNoMarker.close();
    }
  });

  it('duplicate delivery after a lost marker still converges on the same pain (crash replay)', async () => {
    const first = admit([correction()]);
    expect(first.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 1 });
    // Simulate the crash window: the marker write was lost.
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      wdb.prepare('DELETE FROM governance_signal_admissions').run();
    } finally {
      wdb.close();
    }
    // Replay re-enters as a fresh candidate (no marker to dedupe on)…
    const replay = admit([correction()]);
    expect(replay.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    // …and settling converges on the SAME pain (duplicate branch, no second row).
    await settleAllPending();
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 1 });
  });

  it('ordinary conversation creates no pain, no marker, and consumes no rate limit (SPEC §18 scenario 6)', () => {
    const ordinary = admit([correction({ text: '帮我解释一下这个函数', logicalObservationKey: 'codex|rollout-1|turn-2|user', hostTurnId: 'turn-2' })]);
    expect(ordinary.outcomes?.[0]).toMatchObject({ disposition: 'not_a_signal' });
    expect(withTrajectory((db) => {
      return {
        pains: db.prepare('SELECT COUNT(*) AS n FROM pain_events').get(),
        markers: db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get(),
        buckets: db.prepare('SELECT COUNT(*) AS n FROM governance_correction_rate_limits').get(),
      };
    })).toEqual({ pains: { n: 0 }, markers: { n: 0 }, buckets: { n: 0 } });
  });
});

describe('persisted STRONG rate-limit bucket (SPEC §12 / ADR-0020 §11.3)', () => {
  function distinctCorrection(index: number): GovernanceCorrectionCandidate {
    return correction({
      logicalObservationKey: `codex|rollout-1|turn-${index}|user`,
      hostTurnId: `turn-${index}`,
      text: `不要自作主张,情况 ${index} 是错的`,
    });
  }

  it('admits up to the hourly limit, then rate-limits; duplicates never consume quota', async () => {
    // §6.2.2: the bucket is consumed by the Stage-2 settle of each admitted correction.
    for (let i = 1; i <= GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      const result = admit([distinctCorrection(i)]);
      expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
      const settled = await runOneStage2Cycle();
      expect(settled.ok).toBe(true);
      expect(settled.admitted).toBe(1);
    }
    const sixth = admit([distinctCorrection(6)]);
    expect(sixth.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    const sixthSettle = await runOneStage2Cycle();
    expect(sixthSettle.ok).toBe(true);
    // The bucket is full: the row stays pending (rate_limited), no pain, no extra quota.
    expect(sixthSettle.stillPending).toBe(1);
    expect(sixthSettle.admitted).toBe(0);
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR });
    expect(withTrajectory((db) => db.prepare('SELECT count FROM governance_correction_rate_limits').get())).toEqual({ count: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR });
    // Duplicate delivery of an already-admitted correction consumes nothing.
    admit([distinctCorrection(1)]);
    expect(withTrajectory((db) => db.prepare('SELECT count FROM governance_correction_rate_limits').get())).toEqual({ count: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR });
  });

  it('the bucket persists across fresh processes (each admit call opens a new connection)', async () => {
    for (let i = 1; i <= GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      admit([distinctCorrection(i)]);
      const settled = await runOneStage2Cycle();
      expect(settled.admitted).toBe(1);
    }
    // A brand-new call is a brand-new process model: no memory, DB state only.
    admit([distinctCorrection(99)]);
    const settled = await runOneStage2Cycle();
    // The DB bucket is full: the new candidate stays pending (rate_limited).
    expect(settled.stillPending).toBe(1);
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR });
  });

  it('a distinct root session gets an isolated bucket', async () => {
    for (let i = 1; i <= GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      admit([distinctCorrection(i)]);
      const settled = await runOneStage2Cycle();
      expect(settled.admitted).toBe(1);
    }
    const other = admit([correction({ rootSessionId: 'root-session-2', text: '不要自作主张,另一个会话这是错的', logicalObservationKey: 'codex|rollout-2|turn-1|user', rolloutIdentity: 'rollout-2' })]);
    expect(other.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    const settled = await runOneStage2Cycle();
    // session-2's bucket is empty: the settle admits without hitting session-1's cap.
    expect(settled.admitted).toBe(1);
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR + 1 });
  });

  it('a new lexicon snapshot revision does NOT get a fresh bucket (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §5.2)', async () => {
    // Intentional contract change (phase 2B): the bucket is keyed by the admission
    // RULE version, which only the admission rules define. A store whose snapshot
    // revision moved on keeps the same window. The earlier expectation of this
    // test (a bumped store.version yields a fresh bucket) is retired by the SPEC.
    const storeV2 = buildSharedSeedKeywordStore();
    const storeV3 = { ...storeV2, version: 3 };
    expect(evaluateCorrectionSignal({ workspaceDir, text: '不要自作主张,版本切换是错的', sessionId: 's1', detectedAt: NOW.toISOString(), store: storeV3 })).toMatchObject({
      ruleVersion: SHARED_CORRECTION_RULE_VERSION,
      storeRevision: 3,
    });
    for (let i = 0; i < GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      admitDirect([correction({ text: '不要自作主张,版本切换是错的', logicalObservationKey: `codex|rollout-1|turn-w${i}|user`, hostTurnId: `turn-w${i}` })], storeV2);
      const settled = await runOneStage2Cycle();
      expect(settled.admitted).toBe(1);
    }
    admitDirect([correction({ text: '不要自作主张,版本切换是错的', logicalObservationKey: 'codex|rollout-1|turn-v9|user', hostTurnId: 'turn-v9' })], storeV3);
    const settled = await runOneStage2Cycle();
    // Same rule-version bucket: the storeV3 candidate is rate-limited and stays pending.
    expect(settled.stillPending).toBe(1);
    expect(settled.admitted).toBe(0);
  });

  it('an expired window admits a new correction again', async () => {
    for (let i = 1; i <= GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      admit([distinctCorrection(i)]);
      const settled = await runOneStage2Cycle();
      expect(settled.admitted).toBe(1);
    }
    const later = new Date(NOW.getTime() + 61 * 60 * 1000);
    const pending = admit([distinctCorrection(50)], later);
    expect(pending.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    const settled = await runOneStage2Cycle(later);
    // The window expired: the bucket recovers and the settle admits.
    expect(settled.admitted).toBe(1);
  });

  it('a failed transaction consumes no quota (rollback includes the bucket)', async () => {
    // Warm up the governance schema with a no-write admission (ordinary text)
    // so the assertions below can read the tables regardless of lock outcome.
    admit([correction({ text: '普通预热', logicalObservationKey: 'codex|rollout-1|turn-warm|user', hostTurnId: 'turn-warm' })]);
    // Production precondition seeded BEFORE the lock: the admission transaction
    // itself must fail under the exclusive writer and roll back completely.
    seedCodexEvidence(correction());
    const blocker = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      blocker.pragma('busy_timeout = 50');
      blocker.exec('BEGIN EXCLUSIVE');
      const result = admit([correction()]);
      blocker.exec('COMMIT');
      // §6.2.2: whatever committed is a pending candidate; settle it now that the
      // lock is released, then assert the durable state. Note: the post-switch
      // pending path writes cue feedback through a 5s-busy-timeout connection,
      // so the artificial exclusive lock makes this test wait ~5s by design —
      // hence the explicit timeout on the test itself.
      await settleAllPending();
      if (!result.ok) {
        // The transaction failed → nothing committed: no pain, no quota.
        expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM governance_correction_rate_limits').get())).toEqual({ n: 0 });
        expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 0 });
      } else {
        // If the timing allowed the write, the quota exactly matches one admission.
        expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 1 });
        expect(withTrajectory((db) => db.prepare('SELECT count FROM governance_correction_rate_limits').get())).toEqual({ count: 1 });
      }
    } finally {
      try { blocker.close(); } catch { /* already closed path */ }
    }
  }, 30_000);
});

describe('diagnostician continuation (SPEC §13)', () => {
  it('creates exactly one pending diagnostician task per admitted pain and is idempotent on retry', async () => {
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    // §6.2.2: the Stage-2 settle admits the pain AND ensures the continuation task.
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-1|user');
    // The settle already ensured the task; this retry must be a no-op.
    const first = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: 'codex|rollout-1|turn-1|user', canonicalPainId: painId });
    expect(first).toMatchObject({ ok: true, created: false, duplicate: true });
    const second = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: 'codex|rollout-1|turn-1|user', canonicalPainId: painId });
    expect(second).toMatchObject({ ok: true, created: false, duplicate: true });
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    let tasks: unknown;
    try {
      tasks = state.prepare("SELECT task_id, task_kind, status, input_ref FROM tasks WHERE task_kind = 'diagnostician'").all();
    } finally {
      state.close();
    }
    expect(tasks).toEqual([{ task_id: `diagnosis_${painId}`, task_kind: 'diagnostician', status: 'pending', input_ref: painId }]);
    // The task link is durable on the marker; pain_events got runtime_task_id.
    expect(withTrajectory((db) => {
      return {
        link: db.prepare('SELECT diagnostician_task_id FROM governance_signal_admissions').get(),
        painTask: db.prepare('SELECT runtime_task_id FROM pain_events').get(),
      };
    })).toEqual({ link: { diagnostician_task_id: `diagnosis_${painId}` }, painTask: { runtime_task_id: `diagnosis_${painId}` } });
  });

  it('recovers the task-before-link crash case (task exists, marker link lost)', async () => {
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    // §6.2.2: the settle admits the pain, ensures the task, and links the marker.
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-1|user');
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      wdb.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      wdb.close();
    }
    const repaired = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: 'codex|rollout-1|turn-1|user', canonicalPainId: painId });
    expect(repaired).toMatchObject({ ok: true, duplicate: true });
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    let count: unknown;
    try {
      count = state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get();
    } finally {
      state.close();
    }
    expect(count).toEqual({ n: 1 });
  });

  it('does not link a diagnostician task when recordPain returns skipped', async () => {
    const logicalObservationKey = 'codex|rollout-1|turn-1|user';
    const admitted = admit([correction()]);
    expect(admitted.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const painId = readCanonicalPainId(logicalObservationKey);
    // The settle already ensured the task; delete it and clear the marker link
    // so the next call reaches the create path (where recordPain returns
    // `skipped` when automatic-submission authorization was revoked).
    const stateForDelete = new Database(path.join(workspaceDir, '.pd', 'state.db'));
    try {
      stateForDelete.prepare('DELETE FROM tasks WHERE task_id = ?').run(`diagnosis_${painId}`);
    } finally {
      stateForDelete.close();
    }
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      wdb.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      wdb.close();
    }
    const skipped = {
      status: 'skipped' as const,
      painId,
      taskId: `diagnosis_${painId}`,
      candidateIds: [],
      ledgerEntryIds: [],
      observabilityWarnings: [],
      latencyMs: 0,
      message: 'auto_pain_unauthorized',
      nextAction: 'Enable automatic pain submission before retrying.',
    };
    const recordPainSpy = vi.spyOn(PainToPrincipleService.prototype, 'recordPain')
      .mockResolvedValue(skipped as unknown as Awaited<ReturnType<PainToPrincipleService['recordPain']>>);
    try {
      const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey, canonicalPainId: painId });
      expect(ensured).toMatchObject({
        ok: false,
        reason: 'task_submit_skipped:auto_pain_unauthorized',
        nextAction: 'Enable automatic pain submission before retrying.',
      });
      expect(withTrajectory((db) => db.prepare('SELECT diagnostician_task_id FROM governance_signal_admissions').get()))
        .toEqual({ diagnostician_task_id: null });
      const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
      try {
        expect(state.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_kind = ?').get('diagnostician'))
          .toEqual({ n: 0 });
      } finally {
        state.close();
      }
    } finally {
      recordPainSpy.mockRestore();
    }
  });

  it('the task payload never contains raw transcript or hidden context (privacy)', async () => {
    const result = admit([correction({ text: '不要自作主张,这是错的。'.padEnd(400, '长') })]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-1|user');
    // The settle ensured the task; its diagnostic_json is inspected below.
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    let diagnosticJson = '';
    try {
      diagnosticJson = (state.prepare('SELECT diagnostic_json FROM tasks').get() as { diagnostic_json: string }).diagnostic_json;
    } finally {
      state.close();
    }
    const parsed = JSON.parse(diagnosticJson) as Record<string, unknown>;
    // SPEC v0.3.1 §1.2: provenance is derived from the ingress facts
    // (automatic hook), never hardcoded to host_context_bound.
    expect(parsed.provenance).toBe('automatic_hook');
    expect(parsed.hostKind).toBe('codex');
    const evidence = parsed.evidence as { sourceRef: string; note: string }[];
    // SanitizeString bounds to MAX_EVIDENCE_VALUE_CHARS + '___TRUNCATED___' (200 + 13 = 213).
    // The note is the sanitized full text, not a pre-slice of the raw text.
    const MAX_SANITIZED_NOTE = 200 + '___TRUNCATED___'.length;
    expect(evidence[0]?.note.length).toBeLessThanOrEqual(MAX_SANITIZED_NOTE);
    // The raw text tail (the '长' characters beyond 200) must NOT appear verbatim:
    // the sanitizer truncates + appends the marker, so the padded text beyond
    // the bound is absent.
    expect(evidence[0]?.note).not.toContain('长'.repeat(200));
  });
});

describe('reconciliation pass (SPEC §13 cross-store crash gaps)', () => {
  it('flag-off reconciliation repairs the task but never promotes previously ingested session evidence', async () => {
    // This rollout was ingested while consent was on. Turning consent off
    // must stop reconciliation from promoting its old observations later.
    ingestRollout('turn-1');
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    // Recreate the §13 crash gap: the marker says admitted, but the task is gone
    // and the marker link is lost (the settle normally ensures both).
    const gapTraj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      gapTraj.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      gapTraj.close();
    }
    const gapState = new Database(path.join(workspaceDir, '.pd', 'state.db'));
    try {
      gapState.prepare("DELETE FROM tasks WHERE task_kind = 'diagnostician'").run();
    } finally {
      gapState.close();
    }

    const reconciled = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: false });
    expect(reconciled.ok).toBe(true);
    expect(reconciled.tasksEnsured).toBe(1);
    expect(reconciled.pendingTails).toBe(0);
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM governance_observations WHERE promotion_ref IS NOT NULL').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions WHERE diagnostician_task_id IS NOT NULL').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
    // The no-promotion marker must leave the task recovery set without
    // repeatedly consuming the bounded reconciliation batch.
    const again = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: false });
    expect(again.ok).toBe(true);
    expect(again.tasksEnsured).toBe(0);
    expect(again.degradations).toEqual([]);
  });

  it('Case A: pain admitted, crash before task → reconcile creates the missing task', async () => {
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    // Promotion substrate: ingest the rollout + triggering observation so the
    // reconcile pass can promote the admitted evidence (SPEC §13 Case A).
    ingestRollout('turn-1');
    // Recreate the crash gap: pain+marker durable, task lost, link lost.
    const gapTraj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      gapTraj.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      gapTraj.close();
    }
    const gapState = new Database(path.join(workspaceDir, '.pd', 'state.db'));
    try {
      gapState.prepare("DELETE FROM tasks WHERE task_kind = 'diagnostician'").run();
    } finally {
      gapState.close();
    }
    const reconciled = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    expect(reconciled.ok).toBe(true);
    expect(reconciled.tasksEnsured).toBe(1);
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    let count: unknown;
    try {
      count = state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician' AND status = 'pending'").get();
    } finally {
      state.close();
    }
    expect(count).toEqual({ n: 1 });
    // Second pass is idempotent AND advances past the now-healthy marker:
    // task linked + promotion started → excluded from the recovery predicate
    // → no fake actions counted (review round 3 P1-2/P2).
    const again = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    expect(again.ok).toBe(true);
    expect(again.tasksEnsured).toBe(0);
    expect(again.linksRepaired).toBe(0);
    const stateAgain = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    try {
      expect(stateAgain.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 1 });
    } finally {
      stateAgain.close();
    }
  });

  it('Case B: task exists but link lost → reconcile repairs the link without a second task', async () => {
    // Promotion substrate first so the reconcile pass can promote the evidence.
    ingestRollout('turn-1');
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    // §6.2.2: the settle admits the pain, ensures the task, and links the marker.
    await settleAllPending();
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      wdb.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      wdb.close();
    }
    const reconciled = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    // New linksRepaired semantics: the continuation found the existing task
    // (taskCreated=false) → the marker link was repaired (linkRepaired=true),
    // no second task created → tasksEnsured stays 0 (review round 3 P2).
    expect(reconciled.linksRepaired).toBe(1);
    expect(reconciled.tasksEnsured).toBe(0);
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    let count: unknown;
    try {
      count = state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get();
    } finally {
      state.close();
    }
    expect(count).toEqual({ n: 1 });
  });

  it('degrades observably when the trajectory database is missing', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gov-admission-empty-'));
    try {
      const reconciled = await reconcileGovernanceContinuation({ workspaceDir: other, codexConversationIngestionEnabled: false });
      expect(reconciled.ok).toBe(false);
      expect(reconciled.reason).toContain('trajectory_db_not_found');
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('P1-1 privacy: raw correction secrets sanitized before persistence (SPEC §12)', () => {
  it('secrets in correction text are absent from pain_events, task payload, and diagnostics; correction still admitted', async () => {
    const secretText = '不要自作主张，我的 key 是 sk-test-not-a-real-key-123456，这是错的。';
    const result = admit([correction({ text: secretText, logicalObservationKey: 'codex|rollout-1|turn-priv-1|user', hostTurnId: 'turn-priv-1' })]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-priv-1|user');
    // The settle ensured the Diagnostician task; its task payload / diagnostic_json
    // are inspected for the raw secret below (admission → settle → task).
    // Assert the raw secret is NOT in pain_events.text
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    const pain = wdb.prepare('SELECT text, reason FROM pain_events WHERE canonical_pain_id = ?').get(painId) as { text: string; reason: string } | undefined;
    expect(pain).toBeDefined();
    expect(pain?.text).not.toContain('sk-test-not-a-real-key-123456');
    // The token should be redacted by the sanitizer: prefix + ___REDACTED___ + length
    expect(pain?.text).toContain('___REDACTED___');
    // The reason (matched terms) is safe — comes from keyword store, not user text.
    // The marker's task_payload_json evidence note should also be sanitized.
    const marker = wdb.prepare('SELECT task_payload_json, reason FROM governance_signal_admissions WHERE canonical_pain_id = ?').get(painId) as { task_payload_json: string; reason: string } | undefined;
    expect(marker).toBeDefined();
    const payload = JSON.parse(marker?.task_payload_json ?? '{}') as { evidence?: { note: string }[] };
    const evidenceNote = payload.evidence?.[0]?.note ?? '';
    expect(evidenceNote).not.toContain('sk-test-not-a-real-key-123456');
    expect(evidenceNote).toContain('___REDACTED___');
    wdb.close();
    // Ensure the task was created (admission → ensure → task)
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    try {
      const task = state.prepare('SELECT status, diagnostic_json FROM tasks WHERE task_kind = ?').get('diagnostician') as { status: string; diagnostic_json: string } | undefined;
      expect(task).toBeDefined();
      if (!task) throw new Error('expected a pending diagnostician task');
      expect(task.status).toBe('pending');
      // The diagnostic_json evidence should also NOT contain the raw secret.
      const dj = JSON.parse(task.diagnostic_json) as { evidence?: { note: string }[] };
      const djNote = dj.evidence?.[0]?.note ?? '';
      expect(djNote).not.toContain('sk-test-not-a-real-key-123456');
      expect(djNote).toContain('___REDACTED___');
    } finally {
      state.close();
    }
  });

  it('absolute path in correction text is sanitized before persistence', async () => {
    // Outside-workspace absolute path → the sanitizer converges it to
    // `<path:file.ts>` (basename only), never the raw absolute path.
    const outsidePath = path.join(os.tmpdir(), 'pd-privacy-elsewhere', 'file.ts');
    const text = `不要自作主张，路径 ${outsidePath} 是错的`;
    const result = admit([correction({ text, logicalObservationKey: 'codex|rollout-1|turn-priv-2|user', hostTurnId: 'turn-priv-2' })]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    const textCol = (wdb.prepare('SELECT text FROM pain_events ORDER BY id DESC').get() as { text: string }).text;
    wdb.close();
    // The absolute path (and the workspace prefix) must not be persisted.
    expect(textCol).not.toContain(outsidePath);
    expect(textCol).not.toContain(workspaceDir);
    expect(textCol).toContain('<path:file.ts>');
  });

  it('review round 3 P1-1: a token crossing the 200-char boundary is redacted BEFORE truncation, never split and persisted verbatim', async () => {
    // Regression for the sanitizer-ordering fix. The OLD code sliced the raw
    // text to 200 chars BEFORE sanitizing: a secret starting inside the bound
    // and continuing past it was cut mid-token, the surviving fragment no
    // longer matched the token regex, and the raw prefix was persisted. The
    // fix sanitizes the FULL text first and lets sanitizeString bound itself.
    // Build a text whose `sk-` secret starts inside the 200-char bound (at
    // index 190) and continues well beyond it — so a pre-slice would have
    // persisted a recognizable raw fragment like `sk-boundar`.
    const prefix = '不要自作主张,这是错的。'.padEnd(190, '长');
    const secret = 'sk-boundary-test-secret-1234567890-abcdefghij';
    const text = `${prefix}${secret}`;
    expect(text.length).toBeGreaterThan(200);
    // The token really crosses the bound: `sk-` is inside the first 200 chars
    // but the token continues past it.
    expect(prefix.length).toBeLessThan(200);
    expect(text.slice(200)).toContain(secret.slice(200 - prefix.length));

    const result = admit([correction({ text, logicalObservationKey: 'codex|rollout-1|turn-priv-boundary|user', hostTurnId: 'turn-priv-boundary' })]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-priv-boundary|user');

    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    const pain = wdb.prepare('SELECT text FROM pain_events WHERE canonical_pain_id = ?').get(painId) as { text: string } | undefined;
    expect(pain).toBeDefined();
    // The raw secret (in full OR split across the boundary) must not appear.
    expect(pain?.text).not.toContain(secret);
    // The raw fragment a pre-200 slice would have persisted (`sk-boundar`)
    // must be redacted — only the redacted-prefix `sk-b` may survive.
    expect(pain?.text).not.toMatch(/sk-bound/);
    // The sanitizer bounded the output after redaction (proves the full token
    // was processed before truncation).
    expect(pain?.text).toContain('___TRUNCATED___');
    // The task payload evidence note: same text, same sanitizer, same check.
    const marker = wdb.prepare('SELECT task_payload_json FROM governance_signal_admissions WHERE canonical_pain_id = ?').get(painId) as { task_payload_json: string } | undefined;
    const payload = JSON.parse(marker?.task_payload_json ?? '{}') as { evidence?: { note: string }[] };
    const note = payload.evidence?.[0]?.note ?? '';
    expect(note).not.toContain(secret);
    expect(note).not.toMatch(/sk-bound/);
    expect(note).toContain('___TRUNCATED___');
    wdb.close();
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    try {
      const task = state.prepare('SELECT diagnostic_json FROM tasks WHERE task_kind = ?').get('diagnostician') as { diagnostic_json: string } | undefined;
      expect(task).toBeDefined();
      const dj = JSON.parse(task?.diagnostic_json ?? '{}') as { evidence?: { note: string }[] };
      const djNote = dj.evidence?.[0]?.note ?? '';
      expect(djNote).not.toContain(secret);
      expect(djNote).not.toMatch(/sk-bound/);
      expect(djNote).toContain('___TRUNCATED___');
    } finally {
      state.close();
    }
  });
  it('ordinary conversation with secrets still creates no pain (privacy is not at the expense of exactly-once)', () => {
    const ordinary = admit([correction({ text: '帮我查一下，我的 key 是 sk-test-not-a-real-key-123456', logicalObservationKey: 'codex|rollout-1|turn-priv-3|user', hostTurnId: 'turn-priv-3' })]);
    expect(ordinary.outcomes?.[0]).toMatchObject({ disposition: 'not_a_signal' });
  });
});

describe('P1-2 continuation crash recovery (SPEC §13)', () => {
  it('promotion failure remains visible but does not block task recovery', async () => {
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    // Recreate the legacy gap: pain+marker durable, but the continuation task is
    // gone and the marker link is lost.
    const gapState = new Database(path.join(workspaceDir, '.pd', 'state.db'));
    try {
      gapState.prepare("DELETE FROM tasks WHERE task_kind = 'diagnostician'").run();
    } finally {
      gapState.close();
    }
    const gapTraj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      gapTraj.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      gapTraj.close();
    }
    // Simulate a legacy marker admitted before the evidence-backed contract: the
    // durable observation is gone, so promotion has no rollout substrate. The
    // marker itself stays durable and the task must still be created.
    const writable = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      writable.prepare('DELETE FROM governance_rollouts WHERE rollout_identity = ?').run('rollout-1');
    } finally {
      writable.close();
    }
    const first = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    expect(first.ok).toBe(false);
    expect(first.degradations.some((entry) => entry.includes('rollout_not_found'))).toBe(true);
    expect(first.tasksEnsured).toBe(1);
    expect(withTrajectory((db) => db.prepare('SELECT diagnostician_task_id FROM governance_signal_admissions').get()))
      .not.toEqual({ diagnostician_task_id: null });

    ingestRollout('turn-1');
    // Re-bind the surviving observation to the re-ingested rollout row, as the
    // ingestion store would after healing a partially persisted rollout.
    const rebind = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      rebind.prepare(`UPDATE governance_observations
        SET rollout_row_id = (SELECT id FROM governance_rollouts WHERE rollout_identity = 'rollout-1')
        WHERE rollout_identity = 'rollout-1'`).run();
    } finally {
      rebind.close();
    }
    const recovered = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    expect(recovered.ok).toBe(true);
    expect(recovered.tasksEnsured).toBe(0);
    expect(recovered.pendingTails).toBe(1);
  });

  it('Case C: pain+task admitted but promotion never started → reconcile heals', async () => {
    ingestRollout('turn-1');
    // §6.2.2: the settle admits the pain and ensures the task; promotion is the
    // reconcile pass's job (this simulates a crash before promotion).
    const result = admit([correction()]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    // Simulate: promotion never ran
    const reconciled = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    expect(reconciled.ok).toBe(true);
    // Task already existed (taskCreated=false) → tasksEnsured=0; only
    // promotion was missing and is now started (review round 3 P2).
    expect(reconciled.tasksEnsured).toBe(0);
    expect(reconciled.linksRepaired).toBe(0);
    // Promotion should now be started (pending tail since no next assistant exists)
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const tail = wdb.prepare('SELECT state FROM governance_pending_promotion_tails').get() as { state: string } | undefined;
      expect(tail).toBeDefined();
      expect(tail?.state).toBe('pending');
    } finally {
      wdb.close();
    }
  });

  it('already_admitted redelivery ensures promotion (self-heal, no Slice C wait)', async () => {
    ingestRollout('turn-selfheal-1');
    // First delivery: §6.2.2 pending candidate, settled to admitted.
    const result = admit([correction({ logicalObservationKey: 'codex|rollout-1|turn-selfheal-1|user', hostTurnId: 'turn-selfheal-1' })]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const painId = readCanonicalPainId('codex|rollout-1|turn-selfheal-1|user');
    // Recreate the crash gap: the continuation never ran (task gone, link lost).
    const gapState = new Database(path.join(workspaceDir, '.pd', 'state.db'));
    try {
      gapState.prepare("DELETE FROM tasks WHERE task_kind = 'diagnostician'").run();
    } finally {
      gapState.close();
    }
    const gapTraj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      gapTraj.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL').run();
    } finally {
      gapTraj.close();
    }
    // Second delivery: already_admitted. The orchestrator calls
    // ensureGovernanceContinuation (marker carries the rollout identity).
    const cont = await ensureGovernanceContinuation({
      workspaceDir,
      logicalObservationKey: 'codex|rollout-1|turn-selfheal-1|user',
      canonicalPainId: painId,
      codexConversationIngestionEnabled: true,
    });
    expect(cont.ok).toBe(true);
    if (!cont.ok) throw new Error(`expected continuation to succeed, got: ${cont.reason}`);
    expect(cont.taskCreated).toBe(true); // task was created now
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const tail = wdb.prepare('SELECT state FROM governance_pending_promotion_tails').get() as { state: string } | undefined;
      expect(tail).toBeDefined();
      expect(tail?.state).toBe('pending');
    } finally {
      wdb.close();
    }
  });

  it('repeated reconciliation three times is idempotent', async () => {
    ingestRollout('turn-idem-1');
    const result = admit([correction({ logicalObservationKey: 'codex|rollout-1|turn-idem-1|user', hostTurnId: 'turn-idem-1' })]);
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    for (let i = 0; i < 3; i += 1) {
      const reconciled = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
      expect(reconciled.ok).toBe(true);
    }
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(wdb.prepare('SELECT COUNT(*) AS n FROM pain_events').get()).toEqual({ n: 1 });
      expect(wdb.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get()).toEqual({ n: 1 });
    } finally {
      wdb.close();
    }
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
    try {
      expect(state.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_kind = 'diagnostician'").get()).toEqual({ n: 1 });
    } finally {
      state.close();
    }
  });

  it('review round 3 P1-2: reconcile(limit=50) advances past a full batch — all 60 admitted markers converge in two passes', async () => {
    // Starvation regression: with 60 admitted markers and limit=50, the pass
    // must advance past the first batch instead of re-processing it forever.
    // Every marker is "needy" (promotion never started — Case C: task linked,
    // but no observation carries its pain ref). Pass 1 heals the first 50;
    // pass 2 must then select the REMAINING 10 (markers 51-60), not re-select
    // the already-healed 1-50. The old predicate (`decision='admitted'
    // ORDER BY id LIMIT 50`) always re-selected 1-50 → 51-60 starved forever.
    // Bootstrap both governance schemas (no markers yet).
    const boot = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true });
    expect(boot.ok).toBe(true);
    const nowIso = NOW.toISOString();

    // One rollout + 60 trigger observations + 60 admitted markers, inserted
    // directly (the 5/hour STRONG bucket makes admit() unusable for 60 rows).
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      const rollout = db.prepare(`INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at)
        VALUES ('codex', 'rollout-starvation', 'root-starvation', ?, ?)`).run(nowIso, nowIso);
      const rolloutRowId = rollout.lastInsertRowid;
      const insertObservation = db.prepare(`INSERT INTO governance_observations
        (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source, completeness, observed_at, promotion_ref)
        VALUES (?, 'codex', 'rollout-starvation', 'root-starvation', ?, 'user_turn', ?, 'live_hook', 'complete', ?, NULL)`);
      const insertMarker = db.prepare(`INSERT INTO governance_signal_admissions
        (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind, decision, canonical_pain_id, diagnostician_task_id, rule_version, reason, task_payload_json, created_at, updated_at)
        VALUES ('codex', ?, 'rollout-starvation', 'root-starvation', 'user_correction', 'admitted', ?, ?, 2, 'starvation test', NULL, ?, ?)`);
      for (let i = 1; i <= 60; i += 1) {
        const key = `codex|rollout-starvation|turn-${i}|user`;
        insertObservation.run(rolloutRowId, `turn-${i}`, key, nowIso);
        insertMarker.run(key, `starv-pain-${i}`, `task-${i}`, nowIso, nowIso);
      }
    } finally {
      db.close();
    }

    // Pass 1 (limit=50): every marker matches the recovery predicate, so the
    // first 50 (lowest ids) are healed — promotion starts for each.
    const first = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true, limit: 50 });
    expect(first.ok).toBe(true);
    expect(first.pendingTails).toBe(50);

    // Pass 2 (limit=50): markers 1-50 now carry promotion_ref (left the
    // working set) → the pass selects ONLY the remaining 10 (markers 51-60).
    const second = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true, limit: 50 });
    expect(second.ok).toBe(true);
    expect(second.pendingTails).toBe(10);

    // All 60 pains are now promoted (converged), and a third pass finds
    // nothing left to recover → healthy no-op pass reports 0/0.
    const wdb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const promoted = wdb.prepare(`SELECT COUNT(*) AS n FROM governance_observations
        WHERE rollout_identity = 'rollout-starvation' AND promotion_ref IS NOT NULL`).get() as { n: number };
      expect(promoted.n).toBe(60);
    } finally {
      wdb.close();
    }
    const third = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: true, limit: 50 });
    expect(third.tasksEnsured).toBe(0);
    expect(third.linksRepaired).toBe(0);
    expect(third.pendingTails).toBe(0);
  });
});

describe('P1-3 correction occurrence identity (SPEC §10)', () => {
  it('same occurrence retry → same canonical pain; different turn same text → new pain', async () => {
    // Same occurrence: retry of the same real event (same hostTurnId, same text)
    const first = admit([correction({ text: '不要自作主张,这是错的', logicalObservationKey: 'codex|rollout-1|turn-occ-1|user', hostTurnId: 'turn-occ-1' })]);
    expect(first.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const firstPainId = readCanonicalPainId('codex|rollout-1|turn-occ-1|user');
    const second = admit([correction({ text: '不要自作主张,这是错的', logicalObservationKey: 'codex|rollout-1|turn-occ-1|user', hostTurnId: 'turn-occ-1' })]);
    expect(second.outcomes?.[0]).toMatchObject({ disposition: 'already_admitted' });
    expect((second.outcomes?.[0] as { canonicalPainId?: string }).canonicalPainId).toBe(firstPainId);
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 1 });

    // Same text, different turn → new pain occurrence
    const sameTextNewTurn = admit([correction({ text: '不要自作主张,这是错的', logicalObservationKey: 'codex|rollout-1|turn-occ-2|user', hostTurnId: 'turn-occ-2' })]);
    expect(sameTextNewTurn.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const secondPainId = readCanonicalPainId('codex|rollout-1|turn-occ-2|user');
    expect(secondPainId).not.toBe(firstPainId);
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 2 });
  });

  it('different sessions produce separate correction pains', async () => {
    const sessionA = admit([correction({ rootSessionId: 'session-a', text: '不要自作主张', logicalObservationKey: 'codex|rollout-1|turn-sess-1|user', hostTurnId: 'turn-sess-1' })]);
    expect(sessionA.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const sessionB = admit([correction({ rootSessionId: 'session-b', text: '不要自作主张', logicalObservationKey: 'codex|rollout-1|turn-sess-2|user', hostTurnId: 'turn-sess-2' })]);
    expect(sessionB.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 2 });
  });
});

describe('PRI-640 host attribution (codex pain_events.host_kind)', () => {
  it('admitted correction pains carry host_kind=codex (SPEC §12)', async () => {
    const corrected = admit([correction()]);
    expect(corrected.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    const correctionPainId = readCanonicalPainId('codex|rollout-1|turn-1|user');
    expect(String(correctionPainId)).toMatch(/^pain_host_/);
    expect(withTrajectory((db) => db.prepare('SELECT host_kind FROM pain_events WHERE canonical_pain_id = ?').get(String(correctionPainId)))).toEqual({ host_kind: 'codex' });
  });

  it('live + transcript replay stays ONE pain with host_kind=codex (SPEC §15)', async () => {
    const first = admit([correction()]);
    expect(first.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    // Re-delivery hits the admission marker → already_admitted, no second row
    const replay = admit([correction()]);
    expect(replay.outcomes?.[0]).toMatchObject({ disposition: 'already_admitted' });
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n, host_kind FROM pain_events').get())).toEqual({ n: 1, host_kind: 'codex' });
  });

  it('enriches a pre-existing unattributed pain row to codex without overwriting a durable attribution (SPEC §17)', async () => {
    // Simulate the ordering where the shared production kernel wrote the row
    // first without attribution, and governance admission later proves codex.
    const derivation = deriveProductionCorrectionPainIdentity({
      workspaceDir,
      sessionId: 'root-session-1',
      occurrenceId: 'turn-enrich',
      text: correction({ logicalObservationKey: 'codex|rollout-1|turn-enrich|user', hostTurnId: 'turn-enrich' }).text,
    });
    const seed = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      seed.prepare(`INSERT INTO pain_events (session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, runtime_task_id, created_at)
        VALUES ('root-session-1', 'user_correction', 90, 'seeded unattributed', 'severe', 'system_infer', NULL, NULL, ?, NULL, ?)`)
        .run(derivation.painId, NOW.toISOString());
    } finally {
      seed.close();
    }

    const result = admit([correction({ logicalObservationKey: 'codex|rollout-1|turn-enrich|user', hostTurnId: 'turn-enrich' })]);
    // §6.2.2: the candidate lands as pending; the settle converges on the seeded
    // pain (duplicate branch) and attributes it without touching a durable value.
    expect(result.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    await settleAllPending();
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n, host_kind FROM pain_events WHERE canonical_pain_id = ?').get(derivation.painId)))
      .toEqual({ n: 1, host_kind: 'codex' });

    // A durable non-null attribution is never overwritten by later admissions.
    const conflictSeed = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      conflictSeed.prepare('UPDATE pain_events SET host_kind = ? WHERE canonical_pain_id = ?').run('openclaw', derivation.painId);
    } finally {
      conflictSeed.close();
    }
    admit([correction({ logicalObservationKey: 'codex|rollout-1|turn-enrich|user', hostTurnId: 'turn-enrich' })]);
    expect(withTrajectory((db) => db.prepare('SELECT host_kind FROM pain_events WHERE canonical_pain_id = ?').get(derivation.painId)))
      .toEqual({ host_kind: 'openclaw' });
  });
});

// ─── Phase A: bare host pains stay evidence-only ─────────────────────────────

/**
 * Phase A retired `admitBareHostPains`. A WorkBuddy tool failure is recorded as
 * trajectory evidence (tool_calls + pain_events rows written by the previous
 * handler generation), but it must never be swept into an admission marker or a
 * diagnostician task: technical failures are not Owner behavioral deviation.
 */
describe('bare WorkBuddy pains are evidence-only in Phase A', () => {
  function seedBarePain(painId: string): void {
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      db.prepare(`INSERT INTO pain_events (session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, runtime_task_id, host_kind, created_at)
        VALUES ('wb-session-1', 'tool_failure', 90, 'tool=Write; error=EACCES', 'severe', 'system_infer', NULL, NULL, ?, NULL, 'workbuddy', ?)`)
        .run(painId, NOW.toISOString());
    } finally {
      db.close();
    }
  }

  it('reconcile never promotes a bare pain into a marker or a diagnostician task', async () => {
    seedBarePain('pain_host_wbbare1');

    const reconciled = await reconcileGovernanceContinuation({ workspaceDir, codexConversationIngestionEnabled: false });

    expect(reconciled.ok).toBe(true);
    expect(reconciled.tasksEnsured).toBe(0);
    expect(withTrajectory((db) => db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get())).toEqual({ n: 0 });
    expect(withTrajectory((db) => db.prepare('SELECT runtime_task_id FROM pain_events WHERE canonical_pain_id = ?').get('pain_host_wbbare1')))
      .toEqual({ runtime_task_id: null });
  });

  it('keeps the historical pain row readable (evidence preserved, no mutation)', () => {
    seedBarePain('pain_host_wbbare1');
    const row = withTrajectory((db) => db.prepare('SELECT source, score, host_kind FROM pain_events WHERE canonical_pain_id = ?').get('pain_host_wbbare1'));
    expect(row).toEqual({ source: 'tool_failure', score: 90, host_kind: 'workbuddy' });
  });
});

