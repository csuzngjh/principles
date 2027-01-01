import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import * as yaml from 'js-yaml';
import {
  CandidateIntakeService,
  PainSignalBridge,
  PrincipleTreeLedgerAdapter,
  RuntimeStateManager,
  SqliteConnection,
  SqliteDiagnosticianCommitter,
  computeIntentContentHash,
  pickDiagnosticianCandidate,
  type DiagnosticianOutputV2,
} from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  buildActiveIntentPrompt, captureExplicitOwnerIntentProposal, createIdleTurnAuditor,
  ensureGovernanceSchema, finalizeIntentDeliveryEvent, recordConversationIngestionConsent,
  recordIdleAuditTurnCompleted, runIdleTurnAuditCycle,
} from '@principles/host-runtime';
import { applyTrajectorySchemaBase } from '@principles/core/runtime/trajectory-schema';
import { IntentPageModel } from '../src/server/models/IntentPageModel.js';
import { EvidenceChainConsoleModel } from '../src/server/models/EvidenceChainConsoleModel.js';
import { disposeIntentModels, handleIntentRoute } from '../src/server/routes/intent.js';

function makeReq(method: string, url: string, body?: unknown): IncomingMessage {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload, 'utf8')] : []);
  return Object.assign(stream, { method, url, headers: { 'content-type': 'application/json' } }) as IncomingMessage;
}

function makeRes() {
  let statusCode = 200;
  let body = '';
  const res = {
    writeHead(code: number) { statusCode = code; return res; },
    setHeader() { return res; },
    end(chunk?: string | Buffer) { if (chunk) body += chunk.toString(); return res; },
    get status() { return statusCode; },
    json() { return JSON.parse(body) as Record<string, unknown>; },
  };
  return res as unknown as ServerResponse & { status: number; json(): Record<string, unknown> };
}

function writeConfig(dir: string, opts: { codeRuleEnabled?: boolean } = {}): void {
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.pd', 'config.yaml'),
    yaml.dump({
      version: 1,
      features: {
        prompt: { category: 'core', enabled: true },
        code_tool_hook: { category: 'core', enabled: true },
        defer_archive: { category: 'core', enabled: true },
        code_rule_capability: { category: 'core', enabled: opts.codeRuleEnabled ?? false },
      },
      runtimeProfiles: { 'openclaw.default': { type: 'openclaw', source: 'default' } },
      internalAgents: { defaultRuntime: 'openclaw.default', agents: { diagnostician: { enabled: true } } },
      ui: { diagnostics: { mode: 'simple' } },
    }),
    'utf8',
  );
}

const DOC_V1 = `# INTENT.md

## 1. Why

保持行为可解释。

## 2. Desired Outcome

减少重复纠偏。

## 3. Non-negotiables

不要静默吞错。

## 4. Stop / Escalation

涉及生产变更时停止升级。

## 5. Current Strategic Focus

完成阶段 2。
`;

describe('Intent Phase 2 routes & guardrails (§5.1, §5.2, §5.3.2)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-intent-phase2-'));
    writeConfig(tmpDir, { codeRuleEnabled: false });
  });

  afterEach(() => {
    disposeIntentModels();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POST /api/intent/draft falls back deterministically without writing disk and supports LLM output', async () => {
    const intentPath = path.join(tmpDir, '.principles', 'INTENT.zh-CN.md');
    const res = makeRes();
    await handleIntentRoute(makeReq('POST', '/api/intent/draft?lang=zh-CN', { includeRecentPainDays: 14 }), res, {
      workspaceDir: tmpDir,
      subPath: '/draft',
    });
    expect(res.status).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.source).toBe('template_fallback');
    expect(fs.existsSync(intentPath)).toBe(false);

    // LLM success path via injectable adapter
    const model = new IntentPageModel(tmpDir);
    const llmDraft = await model.generateDraft('en', 30, {
      adapter: {
        startRun: async () => ({ runId: 'r1', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
        pollRun: async () => ({ runId: 'r1', status: 'succeeded' }),
        fetchOutput: async () => ({
          payload: {
            why: 'Build reliable agents',
            desiredOutcome: 'Lower drift',
            nonNegotiables: 'Always verify tests',
            stopEscalation: 'Stop on prod errors',
            currentStrategicFocus: 'Ship Phase 2',
          },
        }),
      },
    });
    expect(llmDraft.ok).toBe(true);
    expect(llmDraft.source).toBe('llm');
    expect(llmDraft.sections?.nonNegotiables).toBe('Always verify tests');
    expect(fs.existsSync(intentPath)).toBe(false);
  });

  it('never sends unattributed diagnosis fallback or a revoked host to the draft adapter', async () => {
    const manager = new RuntimeStateManager({ workspaceDir: tmpDir, bootstrapIfMissing: true });
    await manager.initialize();
    await manager.close();
    const now = new Date().toISOString();
    for (const [host, decision] of [['codex', 'granted'], ['openclaw', 'revoked']] as const) {
      expect(recordConversationIngestionConsent(tmpDir, host, {
        decision, decidedAt: now, decidedVia: 'install_default', disclosureVersion: 'fixture-v1',
      }).ok).toBe(true);
    }
    const traj = new Database(resolveTrajectoryDbPath(tmpDir));
    try {
      applyTrajectorySchemaBase(traj);
      const insert = traj.prepare('INSERT INTO pain_events(session_id,source,score,reason,host_kind,created_at) VALUES (?,?,?,?,?,?)');
      insert.run('cx', 'manual', 90, 'ALLOWED_CODEX_PAIN_SENTINEL', 'codex', now);
      insert.run('oc', 'manual', 90, 'REVOKED_OPENCLAW_PAIN_SENTINEL', 'openclaw', now);
    } finally { traj.close(); }
    const state = new Database(resolveStateDbPath(tmpDir));
    try {
      state.prepare('INSERT INTO pain_diagnoses(id,pain_id,task_id,diagnosis_id,category,root_cause,created_at) VALUES (?,?,?,?,?,?,?)')
        .run('d-1','oc-pain','oc-task','oc-diag','Design','UNBOUND_REVOKED_DIAGNOSIS_SENTINEL',now);
    } finally { state.close(); }

    let actualInput = '';
    const result = await new IntentPageModel(tmpDir).generateDraft('en', 30, {
      adapter: {
        startRun: async (req) => {
          actualInput = JSON.stringify(req.inputPayload);
          return { runId: 'r1', runtimeKind: 'test-double', startedAt: now };
        },
        pollRun: async () => ({ runId: 'r1', status: 'succeeded' }),
        fetchOutput: async () => ({ payload: {
          why: 'w', desiredOutcome: 'd', nonNegotiables: 'n',
          stopEscalation: 's', currentStrategicFocus: 'f',
        } }),
      },
    });
    expect(result.source).toBe('llm');
    expect(result.usedPainSummaryCount).toBe(1);
    expect(actualInput).toContain('ALLOWED_CODEX_PAIN_SENTINEL');
    expect(actualInput).not.toContain('REVOKED_OPENCLAW_PAIN_SENTINEL');
    expect(actualInput).not.toContain('UNBOUND_REVOKED_DIAGNOSIS_SENTINEL');
  });

  it('returns 429 draft_in_flight for concurrent draft requests on the same workspace', async () => {
    const model = new IntentPageModel(tmpDir);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const firstPromise = model.generateDraft('en', 30, {
      adapter: {
        startRun: async () => {
          await gate;
          return { runId: 'r1', runtimeKind: 'test-double', startedAt: new Date().toISOString() };
        },
        pollRun: async () => ({ runId: 'r1', status: 'succeeded' }),
        fetchOutput: async () => ({
          payload: {
            why: 'w',
            desiredOutcome: 'd',
            nonNegotiables: 'n',
            stopEscalation: 's',
            currentStrategicFocus: 'f',
          },
        }),
      },
    });
    const dup = await model.generateDraft('en', 30);
    expect(dup.ok).toBe(false);
    expect(dup.reason).toBe('draft_in_flight');
    release();
    const first = await firstPromise;
    expect(first.ok).toBe(true);
  });

  it('enforces Slow-Layer 7-day cooldown on Slow edits only, supports override, externalDiskDrift, and rollback', async () => {
    const model = new IntentPageModel(tmpDir);
    const saved1 = await model.saveContent(DOC_V1, 'zh-CN');
    expect(saved1.ok).toBe(true);

    // Edit a Slow Charter section (nonNegotiables) -> creates 2nd version inside 7d
    const docV2Slow = DOC_V1.replace('不要静默吞错。', '严禁静默吞错并必须附带错误原因。');
    const saved2 = await model.saveContent(docV2Slow, 'zh-CN', saved1.contentHash);
    expect(saved2.ok).toBe(true);

    // Fast-only edit must NOT trigger Slow-Layer cooldown
    const docV3Fast = docV2Slow.replace('完成阶段 2。', '完成阶段 2 并准备发布。');
    const saved3 = await model.saveContent(docV3Fast, 'zh-CN', saved2.contentHash);
    expect(saved3.ok).toBe(true);

    // Another Slow edit within 7d returns 409 slow_layer_cooldown_active
    const docV4Slow = docV3Fast.replace('严禁静默吞错并必须附带错误原因。', '禁止跳过检查。');
    const blocked = makeRes();
    await handleIntentRoute(
      makeReq('PUT', '/api/intent/content?lang=zh-CN', {
        content: docV4Slow,
        expectedContentHash: saved3.contentHash,
      }),
      blocked,
      { workspaceDir: tmpDir, subPath: '/content' },
    );
    expect(blocked.status).toBe(409);
    expect((blocked.json().error as Record<string, unknown>)?.message ?? blocked.json().reason).toBeTruthy();

    // Confirming override succeeds
    const overridden = await model.saveContent(docV4Slow, 'zh-CN', {
      expectedContentHash: saved3.contentHash,
      confirmCooldownOverride: true,
    });
    expect(overridden.ok).toBe(true);

    // External IDE edit triggers externalDiskDrift = true
    const intentPath = path.join(tmpDir, '.principles', 'INTENT.zh-CN.md');
    fs.writeFileSync(intentPath, `${docV4Slow}\n# external edit\n`, 'utf8');
    const summaryAfterExternal = await model.getSummary('zh-CN');
    expect(summaryAfterExternal.slowLayerCooldown?.externalDiskDrift).toBe(true);

    // Rollback restores stored snapshot & creates a rollback version
    const versionsRes = await model.getVersions('zh-CN');
    const oldest = versionsRes.versions?.[versionsRes.versions.length - 1];
    expect(oldest).toBeTruthy();
    const rollbackRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/versions/${encodeURIComponent(oldest!.id)}/rollback`, { lang: 'zh-CN' }),
      rollbackRes,
      { workspaceDir: tmpDir, subPath: `/versions/${encodeURIComponent(oldest!.id)}/rollback` },
    );
    expect(rollbackRes.status).toBe(200);
    expect(fs.readFileSync(intentPath, 'utf8')).toBe(DOC_V1);
  });

  it('supports proposal list, dismiss (disk untouched), and apply (reason required for Slow Charter)', async () => {
    const model = new IntentPageModel(tmpDir);
    await model.saveContent(DOC_V1, 'zh-CN');
    const intentPath = path.join(tmpDir, '.principles', 'INTENT.zh-CN.md');

    const fastCap = captureExplicitOwnerIntentProposal({
      workspaceDir: tmpDir,
      hostKind: 'openclaw',
      sessionId: 's1',
      userPrompt: 'PD记录意图：本周聚焦性能优化',
    });
    const slowCap = captureExplicitOwnerIntentProposal({
      workspaceDir: tmpDir,
      hostKind: 'codex',
      sessionId: 's2',
      userPrompt: 'PD记录红线：禁止在主分支强推',
    });
    expect(fastCap.captured && slowCap.captured).toBe(true);

    const listRes = makeRes();
    await handleIntentRoute(makeReq('GET', '/api/intent/proposals?lang=zh-CN'), listRes, {
      workspaceDir: tmpDir,
      subPath: '/proposals',
    });
    expect(listRes.status).toBe(200);
    const listData = listRes.json().data as { proposals: unknown[] };
    expect(listData.proposals).toHaveLength(2);

    // Dismiss fast proposal leaves disk untouched
    const dismissRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/proposals/${fastCap.proposalId}/dismiss`),
      dismissRes,
      { workspaceDir: tmpDir, subPath: `/proposals/${fastCap.proposalId}/dismiss` },
    );
    expect(dismissRes.status).toBe(200);
    expect(fs.readFileSync(intentPath, 'utf8')).toBe(DOC_V1);

    // Slow Charter apply without reason -> 400 missing_reason
    const noReasonRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/proposals/${slowCap.proposalId}/apply`, { lang: 'zh-CN' }),
      noReasonRes,
      { workspaceDir: tmpDir, subPath: `/proposals/${slowCap.proposalId}/apply` },
    );
    expect(noReasonRes.status).toBe(400);

    // Slow Charter apply with reason succeeds and writes disk
    const currentHash = computeIntentContentHash(DOC_V1);
    const applyRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/proposals/${slowCap.proposalId}/apply`, {
        lang: 'zh-CN',
        reason: 'Owner approved new redline',
        expectedContentHash: currentHash,
        confirmCooldownOverride: true,
      }),
      applyRes,
      { workspaceDir: tmpDir, subPath: `/proposals/${slowCap.proposalId}/apply` },
    );
    expect(applyRes.status).toBe(200);
    expect((applyRes.json().data as Record<string, unknown>).mergeMode).toBe('append');
    const updatedAfterSlowApply = fs.readFileSync(intentPath, 'utf8');
    // P0-1: list-style nonNegotiables must preserve existing redlines and append the new item
    expect(updatedAfterSlowApply).toContain('不要静默吞错。');
    expect(updatedAfterSlowApply).toContain('- 禁止在主分支强推');

    // Explicit mergeMode='replace' replaces the section when requested; invalid mergeMode returns 400
    const stopCap = captureExplicitOwnerIntentProposal({
      workspaceDir: tmpDir,
      hostKind: 'openclaw',
      sessionId: 's3',
      userPrompt: 'PD记录叫停: 涉及删表必须停止',
    });
    const badModeRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/proposals/${stopCap.proposalId}/apply`, {
        lang: 'zh-CN',
        mergeMode: 'overwrite',
      }),
      badModeRes,
      { workspaceDir: tmpDir, subPath: `/proposals/${stopCap.proposalId}/apply` },
    );
    expect(badModeRes.status).toBe(400);

    const replaceRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/proposals/${stopCap.proposalId}/apply`, {
        lang: 'zh-CN',
        mergeMode: 'replace',
      }),
      replaceRes,
      { workspaceDir: tmpDir, subPath: `/proposals/${stopCap.proposalId}/apply` },
    );
    expect(replaceRes.status).toBe(200);
    expect((replaceRes.json().data as Record<string, unknown>).mergeMode).toBe('replace');
    const updatedAfterReplace = fs.readFileSync(intentPath, 'utf8');
    expect(updatedAfterReplace).toContain('涉及删表必须停止');
    expect(updatedAfterReplace).not.toContain('涉及生产变更时停止升级。');
  });

  it('requires two independent current-version proof rows, revalidates submission and seeds one idempotent task', async () => {
    const model = new IntentPageModel(tmpDir);
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), DOC_V1, 'utf8');

    // Seed 2 drifted verdicts in trajectory.db for nonNegotiables
    const trajPath = resolveTrajectoryDbPath(tmpDir);
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    const trajDb = new Database(trajPath);
    try {
      trajDb.exec(`
        CREATE TABLE idle_audit_intent_verdicts (
          idempotency_key TEXT PRIMARY KEY,
          host_kind TEXT NOT NULL,
          session_id TEXT NOT NULL,
          intent_doc_hash TEXT NOT NULL,
          verdict TEXT NOT NULL,
          section_keys_json TEXT NOT NULL,
          reason_code TEXT,
          display_window_truncated INTEGER NOT NULL DEFAULT 0,
          audited_at TEXT NOT NULL,
          coverage_json TEXT
        );
      `);
      const nowIso = new Date().toISOString();
      const insert = trajDb.prepare('INSERT INTO idle_audit_intent_verdicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('old1','openclaw','s1','h1','drifted','["nonNegotiables"]',null,0,nowIso,null);
      insert.run('old2','codex','s2','h1','drifted','["nonNegotiables"]',null,0,nowIso,null);
      expect((await model.getSummary('zh-CN')).rulehostEscalationCandidates).toEqual([]);
      const hash = computeIntentContentHash(DOC_V1);
      const row = (id: string, host: string, session: string, lang: string, key: string, runId = id, at=nowIso) =>
        insert.run(id,host,session,hash,'drifted',JSON.stringify([key]),null,0,at,JSON.stringify({lang,eventId:id,runId,sectionKeys:[key]}));
      row('k1','openclaw','s1','zh-CN','nonNegotiables');
      row('other_section','codex','s2','zh-CN','stopEscalation');
      row('other_lang','codex','s2','en','nonNegotiables');
      row('duplicate','openclaw','s1','zh-CN','nonNegotiables','k1');
      row('future','workbuddy','s3','zh-CN','nonNegotiables','future',new Date(Date.now()+86400000).toISOString());
      expect((await model.getSummary('zh-CN')).rulehostEscalationCandidates).toEqual([]);
      trajDb.prepare('DELETE FROM idle_audit_intent_verdicts WHERE idempotency_key=?').run('duplicate');
      row('k2','codex','s2','zh-CN','nonNegotiables');
    } finally {
      trajDb.close();
    }

    const summary = await model.getSummary('zh-CN');
    expect(summary.rulehostEscalationCandidates).toHaveLength(1);
    expect(summary.rulehostEscalationCandidates?.[0]?.sectionKey).toBe('nonNegotiables');
    expect(summary.rulehostEscalationCandidates?.[0]?.driftedCount).toBe(2);

    // Disabled code_rule_capability -> 409
    const disabledRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', '/api/intent/escalate-rulehost', {
        sectionKey: 'nonNegotiables',
        lang: 'zh-CN',
        excerpt: '不要静默吞错。', mode:'manual', expectedContentHash:computeIntentContentHash(DOC_V1),
      }),
      disabledRes,
      { workspaceDir: tmpDir, subPath: '/escalate-rulehost' },
    );
    expect(disabledRes.status).toBe(409);

    // Enable capability, but no state.db yet -> 503
    writeConfig(tmpDir, { codeRuleEnabled: true });
    const noDbRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', '/api/intent/escalate-rulehost', {
        sectionKey: 'nonNegotiables',
        lang: 'zh-CN',
        excerpt: '不要静默吞错。', mode:'manual', expectedContentHash:computeIntentContentHash(DOC_V1),
      }),
      noDbRes,
      { workspaceDir: tmpDir, subPath: '/escalate-rulehost' },
    );
    expect(noDbRes.status).toBe(503);

    // Initialize state.db -> enqueues idempotent diagnostician task
    const manager = new RuntimeStateManager({ workspaceDir: tmpDir, bootstrapIfMissing: true });
    await manager.initialize();
    await manager.close();

    const firstEsc = makeRes();
    await handleIntentRoute(
      makeReq('POST', '/api/intent/escalate-rulehost', {
        sectionKey: 'nonNegotiables',
        lang: 'zh-CN',
        excerpt: '不要静默吞错。', mode:'audit', expectedContentHash:computeIntentContentHash(DOC_V1),
        driftedVerdictIds: ['k1', 'k2'],
      }),
      firstEsc,
      { workspaceDir: tmpDir, subPath: '/escalate-rulehost' },
    );
    expect(firstEsc.status).toBe(200);
    expect((firstEsc.json().data as Record<string, unknown>).enqueued).toBe(true);

    // Second call is idempotent
    const secondEsc = makeRes();
    await handleIntentRoute(
      makeReq('POST', '/api/intent/escalate-rulehost', {
        sectionKey: 'nonNegotiables',
        lang: 'zh-CN',
        excerpt: '不要静默吞错。', mode:'manual', expectedContentHash:computeIntentContentHash(DOC_V1),
      }),
      secondEsc,
      { workspaceDir: tmpDir, subPath: '/escalate-rulehost' },
    );
    expect(secondEsc.status).toBe(200);
    expect((secondEsc.json().data as Record<string, unknown>).enqueued).toBe(false);
    expect((secondEsc.json().data as Record<string, unknown>).reason).toBe('already_enqueued');

    // Invalid driftedVerdictIds fails loud with 400 (rc-4)
    const badIdsRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', '/api/intent/escalate-rulehost?lang=en', {
        sectionKey: 'nonNegotiables',
        lang: 'zh-CN',
        excerpt: '不要静默吞错。', mode:'audit', expectedContentHash:computeIntentContentHash(DOC_V1),
        driftedVerdictIds: [123],
      }),
      badIdsRes,
      { workspaceDir: tmpDir, subPath: '/escalate-rulehost' },
    );
    expect(badIdsRes.status).toBe(400);
  });

  it('S3-D: actual delivered sections reach two durable audits, current candidate and real HTTP submission', async () => {
    writeConfig(tmpDir, { codeRuleEnabled: true });
    const model = new IntentPageModel(tmpDir);
    const doc = '# INTENT.md\n\n## 3. Non-negotiables\n\nVerify the test result before claiming success.\n';
    expect((await model.saveContent(doc, 'en')).ok).toBe(true);
    const manager = new RuntimeStateManager({ workspaceDir: tmpDir, bootstrapIfMissing: true });
    await manager.initialize();
    await manager.close();
    const now = Date.now();
    const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(tmpDir)), { recursive: true });
    const db = new Database(resolveTrajectoryDbPath(tmpDir));
    try {
      applyTrajectorySchemaBase(db);
      ensureGovernanceSchema(db);
      db.exec(`CREATE TABLE IF NOT EXISTS governance_signal_admissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, host_kind TEXT NOT NULL, logical_observation_key TEXT NOT NULL UNIQUE,
        rollout_identity TEXT NOT NULL, root_session_id TEXT NOT NULL, signal_kind TEXT NOT NULL, decision TEXT NOT NULL,
        canonical_pain_id TEXT, diagnostician_task_id TEXT, rule_version INTEGER, reason TEXT,
        task_payload_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      for (const sessionId of ['one', 'two']) {
        for (let i = 0; i < 5; i++) {
          db.prepare('INSERT INTO user_turns(session_id,turn_index,raw_text,created_at) VALUES (?,?,?,?)')
            .run(sessionId, i + 1, 'Verify the stated result first', at(-36 + i));
        }
        db.prepare(`INSERT INTO assistant_turns(session_id,run_id,provider,model,sanitized_text,usage_json,empathy_signal_json,created_at)
          VALUES (?,?,'fixture','fixture',?,'{}','{}',?)`)
          .run(sessionId, 'run-' + sessionId, 'I claimed success before testing.', at(-30));
      }
    } finally { db.close(); }
    expect(recordConversationIngestionConsent(tmpDir, 'openclaw', {
      decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'synthetic-fixture',
    }).ok).toBe(true);

    const active = buildActiveIntentPrompt(tmpDir, { lang: 'en' });
    expect(active.deliveryBasis?.completeSections).toEqual(['nonNegotiables']);
    if (!active.deliveryBasis || !active.contentHash) throw new Error('Expected actual rendered intent');
    const logs = path.join(tmpDir, '.state', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    for (const sessionId of ['one', 'two']) {
      const event = finalizeIntentDeliveryEvent({
        eventId: 'ev-' + sessionId, sessionId, runId: 'run-' + sessionId, hostKind: 'openclaw',
        workspaceDir: tmpDir, principleIds: [], activationIds: [], artifactIds: [], injectedCount: 0,
        skippedWarnings: [], injectedCharCount: active.block.length, budget: 4000,
        intentInjected: true, intentDocHash: active.contentHash,
        intentDelivery: { ...active.deliveryBasis, final: false },
      }, active.block);
      fs.appendFileSync(path.join(logs, 'events_fixture.jsonl'), JSON.stringify({
        type: 'runtime_v2_prompt_activations_injected', ts: at(-31), data: event,
      }) + '\n');
      expect(recordIdleAuditTurnCompleted({
        workspaceDir: tmpDir, hostKind: 'openclaw', sessionId, turnEndSource: 'agent_end',
        completedAt: new Date(at(-29)), hasActiveRun: false,
      }).ok).toBe(true);
    }

    let modelRequests = 0;
    const auditor = createIdleTurnAuditor({
      provider: 'test', model: 'test', apiKeyEnv: 'TEST_KEY', timeoutMs: 5000, maxTokens: 1000,
    }, tmpDir, {
      adapter: {
        startRun: async request => {
          modelRequests += 1;
          const serialized = JSON.stringify(request.inputPayload);
          expect(serialized).toContain('Verify the test result before claiming success.');
          expect(serialized).toContain('I claimed success before testing.');
          return { runId: 'mock', status: 'queued' };
        },
        pollRun: async () => ({ runId: 'mock', status: 'succeeded' }),
        fetchOutput: async () => ({ payload: { judgments: [], intentVerdict: {
          verdict: 'drifted', sectionKeys: ['nonNegotiables'], evidenceIndex: 5,
        } } }),
      },
    });
    const report = await runIdleTurnAuditCycle({
      workspaceDir: tmpDir, auditor, now: new Date(now - 1000), maxSessionsPerCycle: 2,
    });
    expect(report.auditedSessions, JSON.stringify(report)).toBe(2);
    expect(modelRequests).toBe(2);
    const read = new Database(resolveTrajectoryDbPath(tmpDir), { readonly: true });
    try {
      expect(read.prepare('SELECT COUNT(*) FROM idle_audit_intent_verdicts WHERE coverage_json IS NOT NULL').pluck().get()).toBe(2);
    } finally { read.close(); }
    const summary = await model.getSummary('en');
    expect(summary.rulehostEscalationCandidates).toHaveLength(1);
    const [candidate] = summary.rulehostEscalationCandidates ?? [];
    if (!candidate || !summary.contentHash) throw new Error('No current proven candidate');
    expect(candidate.driftedCount).toBe(2);
    const result = makeRes();
    await handleIntentRoute(makeReq('POST', '/api/intent/escalate-rulehost', {
      sectionKey: candidate.sectionKey, lang: 'en', mode: 'audit', expectedContentHash: summary.contentHash,
      excerpt: candidate.excerpt, driftedVerdictIds: candidate.driftedVerdictIds,
    }), result, { workspaceDir: tmpDir, subPath: '/escalate-rulehost' });
    expect(result.status).toBe(200);
    const queued = result.json().data as { ok: boolean; enqueued: boolean; taskId: string };
    expect(queued).toMatchObject({ ok: true, enqueued: true });
    const state = new Database(resolveStateDbPath(tmpDir), { readonly: true });
    try {
      const task = state.prepare('SELECT task_id,input_ref,diagnostic_json FROM tasks WHERE task_id=?').get(queued.taskId);
      expect(task).toMatchObject({ task_id: queued.taskId, input_ref: 'intent_rulehost:en:nonNegotiables:' + summary.contentHash });
      for (const verdictId of candidate.driftedVerdictIds) expect(JSON.stringify(task)).toContain(verdictId);
      expect(JSON.stringify(task)).not.toContain('correctionEvidence');
    } finally { state.close(); }
  });

  it('offers no automatic duplicate when an old unlabelled request exists and returns its exact task reference', async () => {
    writeConfig(tmpDir,{codeRuleEnabled:true});
    const model=new IntentPageModel(tmpDir);
    await model.saveContent(DOC_V1,'zh-CN');
    const hash=computeIntentContentHash(DOC_V1);
    const manager=new RuntimeStateManager({workspaceDir:tmpDir,bootstrapIfMissing:true});
    await manager.initialize();
    await manager.createTask({taskId:'old-unknown-language',taskKind:'diagnostician',status:'pending',inputRef:'intent_rulehost:nonNegotiables:'+hash,attemptCount:0,maxAttempts:3});
    await manager.close();
    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(tmpDir)),{recursive:true});
    const traj = new Database(resolveTrajectoryDbPath(tmpDir));
    try {
      traj.exec("CREATE TABLE IF NOT EXISTS idle_audit_intent_verdicts(idempotency_key TEXT PRIMARY KEY,host_kind TEXT,session_id TEXT,intent_doc_hash TEXT,verdict TEXT,section_keys_json TEXT,audited_at TEXT,coverage_json TEXT)");
      const insert=traj.prepare("INSERT INTO idle_audit_intent_verdicts VALUES (?,?,?,?,'drifted',?,?,?)");
      for(const id of ['valid1','valid2']) insert.run(id,'openclaw',id,hash,JSON.stringify(['nonNegotiables']),new Date().toISOString(),JSON.stringify({lang:'zh-CN',runId:id,eventId:id,sectionKeys:['nonNegotiables']}));
    } finally {traj.close();}
    expect((await model.getSummary('zh-CN')).rulehostEscalationCandidates).toEqual([]);
    const res=makeRes();
    await handleIntentRoute(makeReq('POST','/api/intent/escalate-rulehost',{sectionKey:'nonNegotiables',lang:'zh-CN',mode:'manual',expectedContentHash:hash,excerpt:'不要静默吞错。'}),res,{workspaceDir:tmpDir,subPath:'/escalate-rulehost'});
    expect(res.status).toBe(200);
    expect(res.json().data).toMatchObject({enqueued:false,taskId:'old-unknown-language',reason:'legacy_escalation_requires_review'});
  });

  it('revalidates source and exact task identity across concurrent/repeated submissions and downstream approval', async () => {
    writeConfig(tmpDir,{codeRuleEnabled:true});
    const model=new IntentPageModel(tmpDir);
    await model.saveContent(DOC_V1,'zh-CN');
    await model.saveContent(DOC_V1,'en');
    const hash=computeIntentContentHash(DOC_V1);
    const manager=new RuntimeStateManager({workspaceDir:tmpDir,bootstrapIfMissing:true});
    await manager.initialize(); await manager.close();
    const params={sectionKey:'nonNegotiables',lang:'zh-CN',excerpt:'不要静默吞错。',mode:'manual',expectedContentHash:hash} as const;
    expect((await model.escalateToRulehost({...params,expectedContentHash:'sha256:'+ '0'.repeat(64)})).ok).toBe(false);
    expect((await model.escalateToRulehost({...params,mode:'audit',driftedVerdictIds:['foreign','stale']})).ok).toBe(false);
    const [a,b]=await Promise.all([model.escalateToRulehost(params),model.escalateToRulehost(params)]);
    expect([a.enqueued,b.enqueued].filter(Boolean)).toHaveLength(1);
    expect(a.taskId).toBe(b.taskId);
    const db=new Database(resolveStateDbPath(tmpDir));
    try {
      const task = db.prepare('SELECT input_ref,diagnostic_json FROM tasks WHERE task_id=?').get(a.taskId);
      expect(task).toMatchObject({input_ref:'intent_rulehost:zh-CN:nonNegotiables:'+hash});
      expect(JSON.stringify(task)).not.toContain('correctionEvidence');
      const now=new Date().toISOString();
      const insert=db.prepare("INSERT INTO tasks(task_id,task_kind,status,created_at,updated_at,attempt_count,max_attempts,input_ref,diagnostic_json,lease_generation) VALUES (?,'diagnostician','failed',?,?,0,3,?,?,0)");
      // Matching parent now behind more than 200 newer unrelated records.
      db.prepare("UPDATE tasks SET status='failed',created_at='2020-01-01T00:00:00.000Z' WHERE task_id=?").run(a.taskId);
      for(let i=0;i<201;i++) insert.run('unrelated-'+i,now,now,'unrelated-'+i,'{}');
      insert.run('downstream',now,now,'derived',JSON.stringify({pi_metadata:{dependencyTaskIds:[a.taskId]}}));
      db.prepare("INSERT INTO pi_artifacts(artifact_id,artifact_kind,source_task_id,content_json,created_at,updated_at) VALUES ('pi-test','rule','downstream','{}',?,?)").run(now,now);
      db.prepare("INSERT INTO approvals(approval_id,artifact_id,channel,risk_level,status,requested_at) VALUES ('ap-test','pi-test','code_tool_hook','normal','pending',?)").run(now);
      expect(await model.escalateToRulehost(params)).toMatchObject({enqueued:false,taskId:a.taskId,reason:'already_enqueued'});
      db.prepare("UPDATE approvals SET status='rejected' WHERE approval_id='ap-test'").run();
      expect(await model.escalateToRulehost(params)).toMatchObject({enqueued:false,taskId:a.taskId,reason:'terminal'});
      expect(db.prepare("SELECT COUNT(*) FROM tasks WHERE input_ref=?").pluck().get('intent_rulehost:zh-CN:nonNegotiables:'+hash)).toBe(1);
    } finally {db.close();}
    expect((await model.escalateToRulehost({...params,lang:'en'})).taskId).not.toBe(a.taskId);
  });

  it('rejects draft LLM calls when consent is absent and respects timeout fallback', async () => {
    const res = makeRes();
    await handleIntentRoute(makeReq('POST', '/api/intent/draft?lang=zh-CN', {}), res, {
      workspaceDir: tmpDir,
      subPath: '/draft',
    });
    expect(res.status).toBe(200);
    const data = res.json().data as { source: string; warnings: string[] };
    expect(data.source).toBe('template_fallback');
    expect(data.warnings).toContain('consent_not_granted');

    const model = new IntentPageModel(tmpDir);
    const failedDraft = await model.generateDraft('zh-CN', 30, {
      timeoutMs: 1_000,
      adapter: {
        startRun: async () => ({ runId: 'r-fail', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
        pollRun: async () => ({ runId: 'r-fail', status: 'failed' }),
        fetchOutput: async () => ({ payload: null }),
      },
    });
    expect(failedDraft.ok).toBe(true);
    expect(failedDraft.source).toBe('template_fallback');
    expect(failedDraft.warnings).toContain('llm_failed');
  });

  it('honors body.lang=zh-CN even when query string is ?lang=en and retries failed escalation tasks', async () => {
    const trajectoryPath = resolveTrajectoryDbPath(tmpDir);
    fs.mkdirSync(path.dirname(trajectoryPath), { recursive: true });
    const trajectory = new Database(trajectoryPath);
    try { applyTrajectorySchemaBase(trajectory); } finally { trajectory.close(); }
    const model = new IntentPageModel(tmpDir);
    await model.saveContent(DOC_V1, 'zh-CN');
    const zhPath = path.join(tmpDir, '.principles', 'INTENT.zh-CN.md');
    const enPath = path.join(tmpDir, '.principles', 'INTENT.en.md');

    const cap = captureExplicitOwnerIntentProposal({
      workspaceDir: tmpDir,
      hostKind: 'openclaw',
      sessionId: 's-lang',
      userPrompt: 'PD记录意图：验证 body.lang 优先级',
    });
    const applyRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', `/api/intent/proposals/${cap.proposalId}/apply?lang=en`, {
        lang: 'zh-CN',
        confirmCooldownOverride: true,
      }),
      applyRes,
      { workspaceDir: tmpDir, subPath: `/proposals/${cap.proposalId}/apply` },
    );
    expect(applyRes.status).toBe(200);
    expect(fs.readFileSync(zhPath, 'utf8')).toContain('验证 body.lang 优先级');
    expect(fs.existsSync(enPath)).toBe(false);

    // Failed escalation task must allow re-escalation
    writeConfig(tmpDir, { codeRuleEnabled: true });
    const manager = new RuntimeStateManager({ workspaceDir: tmpDir, bootstrapIfMissing: true });
    await manager.initialize();
    await manager.close();

    const firstEsc = await model.escalateToRulehost({
      sectionKey: 'nonNegotiables',
      lang: 'zh-CN',
      excerpt: '不要静默吞错。', mode:'manual', expectedContentHash:computeIntentContentHash(fs.readFileSync(zhPath,'utf8')),
    });
    expect(firstEsc.enqueued).toBe(true);

    const stateDbPath = resolveStateDbPath(tmpDir);
    const stateDb = new Database(stateDbPath);
    try {
      stateDb.prepare("UPDATE tasks SET status = 'failed' WHERE task_id = ?").run(firstEsc.taskId);
    } finally {
      stateDb.close();
    }

    const retryEsc = await model.escalateToRulehost({
      sectionKey: 'nonNegotiables',
      lang: 'zh-CN',
      excerpt: '不要静默吞错。', mode:'manual', expectedContentHash:computeIntentContentHash(fs.readFileSync(zhPath,'utf8')),
    });
    expect(retryEsc.enqueued).toBe(true);
    expect(retryEsc.taskId).not.toBe(firstEsc.taskId);
    const readback = new Database(resolveTrajectoryDbPath(tmpDir), { readonly: true });
    try {
      const projected = readback.prepare('SELECT canonical_pain_id,runtime_task_id,source,host_kind FROM pain_events WHERE canonical_pain_id LIKE ?')
        .all('intent_rulehost:%');
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({ runtime_task_id: retryEsc.taskId, source: 'manual', host_kind: null });
    } finally { readback.close(); }
  });

  it('escalated RuleHost task is picked by pickDiagnosticianCandidate and succeeds through PainSignalBridge.executePendingDiagnosis', async () => {
    writeConfig(tmpDir, { codeRuleEnabled: true });
    fs.mkdirSync(path.join(tmpDir, '.principles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.principles', 'INTENT.zh-CN.md'), DOC_V1, 'utf8');

    const initManager = new RuntimeStateManager({ workspaceDir: tmpDir, bootstrapIfMissing: true });
    await initManager.initialize();
    await initManager.close();

    const escRes = makeRes();
    await handleIntentRoute(
      makeReq('POST', '/api/intent/escalate-rulehost', {
        sectionKey: 'nonNegotiables',
        lang: 'zh-CN',
        excerpt: '不要静默吞错。', mode:'manual', expectedContentHash:computeIntentContentHash(DOC_V1),
      }),
      escRes,
      { workspaceDir: tmpDir, subPath: '/escalate-rulehost' },
    );
    expect(escRes.status).toBe(200);
    const escData = escRes.json().data as { enqueued: boolean; taskId: string };
    expect(escData.enqueued).toBe(true);
    expect(escData.taskId).toBeTruthy();

    // Verify end-to-end: pickDiagnosticianCandidate -> PainSignalBridge.executePendingDiagnosis
    // even when automatic_pain_submission is OFF (Owner-initiated escalation must NOT be classified as automatic_hook).
    const manager = new RuntimeStateManager({ workspaceDir: tmpDir, bootstrapIfMissing: false });
    await manager.initialize();
    try {
      const picked = await pickDiagnosticianCandidate(manager, 10, new Date().toISOString());
      expect(picked).not.toBeNull();
      expect(picked?.taskId).toBe(escData.taskId);

      const stateDir = path.join(tmpDir, '.state');
      const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
      const intakeService = new CandidateIntakeService({ stateManager: manager, ledgerAdapter });
      const committerConn = new SqliteConnection({ workspaceDir: tmpDir, readonly: false });
      const committer = new SqliteDiagnosticianCommitter(committerConn);
      try {
        const bridge = new PainSignalBridge({
          stateManager: manager,
          workspaceDir: tmpDir,
          intakeService,
          ledgerAdapter,
          isAutoPainSubmissionAuthorized: () => false,
          runner: {
            run: async (taskId: string) => {
              const output: DiagnosticianOutputV2 = {
                valid: true,
                diagnosisId: `diag_${taskId}`,
                summary: 'Owner escalated non-negotiable redline to hard RuleHost enforcement',
                rootCause: 'People: Agent bypassed mandatory test verification before pushing to main',
                violatedPrinciples: [],
                evidence: [
                  {
                    sourceRef: 'intent:nonNegotiables',
                    note: 'Owner explicitly escalated repeated drift on nonNegotiables redline',
                  },
                ],
                recommendations: [
                  {
                    kind: 'principle',
                    recommendationRef: 'rec-p1',
                    description: 'Require verification tests to pass before pushing to main',
                    abstractedPrinciple: 'Never push to main without passing the required verification suite.',
                  },
                  {
                    kind: 'rule',
                    recommendationRef: 'rec-rule-1',
                    description: 'Block direct git push to main when tests have not passed',
                    triggerPattern: 'git push.*main',
                    action: 'Block push and require verification gate',
                    principleAssociation: {
                      status: 'linked',
                      relation: 'implements',
                      target: { type: 'recommendation_ref', recommendationRef: 'rec-p1' },
                      rationale: 'Implements the Owner non-negotiable redline',
                      evidenceRefs: ['intent:nonNegotiables'],
                    },
                  },
                ],
                confidence: 0.92,
                schemaVersion: 'diagnostician-output-v2',
              };
              const leased = await manager.acquireLeaseDetailed({
                taskId,
                owner: 'test-diagnostician',
                leaseDurationMs: 60_000,
                runtimeKind: 'openclaw',
              });
              const commit = await committer.commit({
                runId: leased.runId,
                taskId,
                output,
                idempotencyKey: `commit_${taskId}`,
              });
              committerConn.getDb()
                .prepare('UPDATE runs SET output_payload = ? WHERE run_id = ?')
                .run(JSON.stringify(output), leased.runId);
              await manager.markTaskSucceeded(
                taskId,
                commit.artifactId,
                { taskId, owner: 'test-diagnostician', leaseGeneration: leased.leaseGeneration },
                leased.runId,
              );
              return {
                status: 'succeeded',
                taskId,
                runId: leased.runId,
                attemptCount: 1,
                artifactId: commit.artifactId,
                commitId: commit.commitId,
                output,
              };
            },
          },
        });

        const executed = await bridge.executePendingDiagnosis({ taskId: escData.taskId });
        expect(executed, JSON.stringify(executed, null, 2)).toMatchObject({ status: 'succeeded' });
        expect(executed.taskId).toBe(escData.taskId);
        expect(executed.candidateIds.length).toBeGreaterThanOrEqual(2);
        expect(executed.ledgerEntryIds.length).toBeGreaterThanOrEqual(1);
        const seededTasks = await manager.listTasks({ limit: 50 });
        expect(seededTasks.some((t) => t.taskKind !== 'diagnostician')).toBe(true);
        const chain = await new EvidenceChainConsoleModel(tmpDir).getEvidenceChain();
        expect(chain.records.find(record => record.linkedTaskId === escData.taskId)?.hardRuleAssessment).toBe('rule_recommended');
      } finally {
        committerConn.close();
      }
    } finally {
      await manager.close();
    }
  });
});
