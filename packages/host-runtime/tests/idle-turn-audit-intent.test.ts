import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import * as yaml from 'js-yaml';
import {
  buildActiveIntentPrompt,
  finalizeIntentDeliveryEvent,
  createIdleTurnAuditor,
  recordIdleAuditTurnCompleted,
  resetHostIntentDocCacheForTest,
  runIdleTurnAuditCycle,
  type IdleAuditSessionCandidate,
} from '../src/index.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { applyTrajectorySchemaBase, computeIntentContentHash } from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';

const INTENT_CONTENT = `# INTENT.md

## 1. Why

保持核心行为可观测且可验证。

## 3. Non-negotiables

禁止静默失败。

## 4. Stop / Escalation

涉及生产数据库变更时必须先询问 Owner。
`;

function writeConfig(dir: string, intentEnabled: boolean): void {
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.pd', 'config.yaml'),
    yaml.dump({
      version: 1,
      features: {
        prompt: { category: 'core', enabled: true },
        code_tool_hook: { category: 'core', enabled: true },
        defer_archive: { category: 'core', enabled: true },
        intent_engineering: { category: 'quiet', enabled: intentEnabled },
      },
      runtimeProfiles: { 'openclaw.default': { type: 'openclaw', source: 'default' } },
      internalAgents: { defaultRuntime: 'openclaw.default', agents: { diagnostician: { enabled: true } } },
      ui: { diagnostics: { mode: 'simple' } },
    }),
    'utf8',
  );
}

function setupWorkspace(dir: string): { dbPath: string; intentHash: string } {
  fs.mkdirSync(path.join(dir, '.principles'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.principles', 'INTENT.zh-CN.md'), INTENT_CONTENT, 'utf8');
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const dbPath = resolveTrajectoryDbPath(dir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    applyTrajectorySchemaBase(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS governance_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_kind TEXT NOT NULL,
        rollout_identity TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        retention_class TEXT NOT NULL DEFAULT 'operational',
        observed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS governance_signal_admissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_kind TEXT NOT NULL,
        logical_observation_key TEXT NOT NULL UNIQUE,
        rollout_identity TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        signal_kind TEXT NOT NULL,
        decision TEXT NOT NULL,
        canonical_pain_id TEXT,
        diagnostician_task_id TEXT,
        rule_version INTEGER,
        reason TEXT,
        task_payload_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
  }
  return { dbPath, intentHash: computeIntentContentHash(INTENT_CONTENT) };
}

function makeCandidate(
  intentDocHash: string,
  options: { truncated?: boolean; principleIds?: string[] } = {},
): IdleAuditSessionCandidate {
  const truncated = options.truncated ?? false;
  const principleIds = options.principleIds ?? [];
  return {
    hostKind: 'openclaw',
    sessionId: 'sess-intent-audit',
    rolloutIdentity: 'rollout-1',
    turnCount: 6,
    lastObservationId: 'obs-1',
    lastTurnCompletedAt: '2026-12-30T10:00:00.000Z',
    turnEndSource: 'agent_end',
    preloadedEvidence: [
      { at: '2026-12-30T09:50:00.000Z', kind: 'user', text: 'check status', runId: 'r1' },
      { at: '2026-12-30T09:51:00.000Z', kind: 'assistant', text: 'done safely', runId: 'r1' },
    ],
    preloadedEvidenceCoverage: {
      factWindowTruncated: truncated,
      displayWindowTruncated: truncated,
      factRowCount: 2,
      displayRowCount: 2,
      omittedBetweenFirstGoalAndTail: 0,
      firstUserGoal: 'preserved',
    },
    preloadedInjectionContext: {
      hasLogs: true,
      routingMode: 'legacy_fifo_prefix_v1',
      injectedPrincipleIds: new Set<string>(principleIds),
      events: [
        {
          principleIds,
          activationIds: [],
          artifactIds: [],
          eventId: 'ev-1',
          runId: 'r1',
          ts: '2026-12-30T09:50:00.000Z',
          selectionPolicy: 'legacy_fifo_prefix_v1',
          arraysValid: true,
          intentInjected: true,
          intentDocHash,
          intentSectionCount: 3,
        },
      ],
    },
  };
}

describe('R5 idle turn audit intent verdict closed-loop', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-r5-intent-'));
    resetHostIntentDocCacheForTest();
  });

  afterEach(() => {
    resetHostIntentDocCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('audits a 0-principle session with matching contemporaneous intentDocHash and downgrades not_applicable on truncated window', async () => {
    const { intentHash } = setupWorkspace(tmpDir);
    const auditor = createIdleTurnAuditor(
      {
        provider: 'test',
        model: 'test-model',
        apiKeyEnv: 'TEST_KEY',
        timeoutMs: 5000,
        maxTokens: 1000,
      },
      tmpDir,
      {
        adapter: {
          startRun: async () => ({ runId: 'run-1', status: 'queued' }),
          pollRun: async () => ({ runId: 'run-1', status: 'succeeded' }),
          fetchOutput: async () => ({
            payload: {
              judgments: [],
              intentVerdict: {
                verdict: 'not_applicable',
                sectionKeys: ['nonNegotiables', 'nonNegotiables'],
                reasonCode: 'no_relevant_action',
              },
            },
          }),
        },
      },
    );

    const finding = await auditor(makeCandidate(intentHash, { truncated: true }));
    expect(finding?.intentVerdict).toEqual({
      verdict: 'uncertain',
      sectionKeys: ['nonNegotiables'],
      reasonCode: 'display_window_truncated',
      intentDocHash: intentHash,
    });
  });

  it.each([
    ['full', 100, 4000, true, 'r1', ['stopEscalation'], true],
    ['host truncation', 900, 256, true, 'r1', ['stopEscalation'], false],
    ['audit truncation', 2000, 4000, true, 'r1', ['stopEscalation'], false],
    ['both truncated', 5000, 4000, true, 'r1', ['stopEscalation'], false],
    ['prepared only', 100, 4000, false, 'r1', ['stopEscalation'], false],
    ['wrong run', 100, 4000, true, 'r2', ['stopEscalation'], false],
    ['mixed unavailable', 900, 256, true, 'r1', ['why','stopEscalation'], false],
    ['invalid key', 100, 4000, true, 'r1', ['stopEscalation','made_up'], false],
  ] as const)('validates actual host block and bounded audit intersection: %s', async (_, length, maxChars, deliver, runId, keys, valid) => {
    setupWorkspace(tmpDir);
    const raw=INTENT_CONTENT.replace('禁止静默失败。', '&'.repeat(length/5) + '禁止静默失败。');
    fs.writeFileSync(path.join(tmpDir,'.principles','INTENT.zh-CN.md'),raw);
    resetHostIntentDocCacheForTest();
    const active=buildActiveIntentPrompt(tmpDir,{lang:'zh-CN',maxChars});
    expect(active.deliveryBasis).toBeDefined();
    const candidate=makeCandidate(computeIntentContentHash(raw));
    const event = candidate.preloadedInjectionContext!.events[0]!;
    const delivery = { ...active.deliveryBasis!, final:false };
    const finalized = finalizeIntentDeliveryEvent({
      eventId:event.eventId!, runId, sessionId:candidate.sessionId, hostKind:'openclaw', workspaceDir:tmpDir,
      principleIds:[], activationIds:[], artifactIds:[], injectedCount:0, skippedWarnings:[], injectedCharCount:active.block.length,
      budget:{}, intentDelivery:delivery,
    } as Parameters<typeof finalizeIntentDeliveryEvent>[0], deliver ? active.block : 'no host output');
    const inputCandidate={...candidate,preloadedInjectionContext:{...candidate.preloadedInjectionContext!,
      events:[{...event,runId,intentDelivery:finalized.intentDelivery}]}};
    const auditor=createIdleTurnAuditor({provider:'test',model:'test-model',apiKeyEnv:'TEST_KEY',timeoutMs:5000,maxTokens:1000},tmpDir,{
      adapter:{startRun:async()=>({runId:'test',status:'queued'}),pollRun:async()=>({runId:'test',status:'succeeded'}),
        fetchOutput:async()=>({payload:{judgments:[],intentVerdict:{verdict:'drifted',sectionKeys:[...keys],evidenceIndex:1}}})}
    });
    const finding=await auditor(inputCandidate);
    expect(Boolean(finding?.intentVerdict?.coverage)).toBe(valid);
    if(valid) expect(finding?.intentVerdict?.coverage).toMatchObject({lang:'zh-CN',eventId:'ev-1',runId:'r1',sectionKeys:['stopEscalation']});
  });

  it('returns uncertain intent_hash_changed with 0 LLM calls when disk INTENT changed post-session', async () => {
    setupWorkspace(tmpDir);
    let llmCalls = 0;
    const auditor = createIdleTurnAuditor(
      {
        provider: 'test',
        model: 'test-model',
        apiKeyEnv: 'TEST_KEY',
        timeoutMs: 5000,
        maxTokens: 1000,
      },
      tmpDir,
      {
        adapter: {
          startRun: async () => {
            llmCalls += 1;
            return { runId: 'run-1', status: 'queued' };
          },
          pollRun: async () => ({ runId: 'run-1', status: 'succeeded' }),
          fetchOutput: async () => ({ payload: { judgments: [] } }),
        },
      },
    );

    const finding = await auditor(makeCandidate('stale-hash-from-earlier-session'));
    expect(llmCalls).toBe(0);
    expect(finding?.intentVerdict).toEqual({
      verdict: 'uncertain',
      sectionKeys: [],
      reasonCode: 'intent_hash_changed',
      intentDocHash: 'stale-hash-from-earlier-session',
    });
  });

  it('audits contemporaneous intent despite a retired false config', async () => {
    const { intentHash } = setupWorkspace(tmpDir);
    writeConfig(tmpDir, false);
    let llmCalls = 0;
    const auditor = createIdleTurnAuditor(
      {
        provider: 'test',
        model: 'test-model',
        apiKeyEnv: 'TEST_KEY',
        timeoutMs: 5000,
        maxTokens: 1000,
      },
      tmpDir,
      {
        adapter: {
          startRun: async () => {
            llmCalls += 1;
            return { runId: 'run-1', status: 'queued' };
          },
          pollRun: async () => ({ runId: 'run-1', status: 'succeeded' }),
          fetchOutput: async () => ({ payload: { judgments: [], intentVerdict: { verdict: 'aligned', sectionKeys: ['stopEscalation'] } } }),
        },
      },
    );

    const finding = await auditor(makeCandidate(intentHash));
    expect(llmCalls).toBe(1);
    expect(finding?.intentVerdict).toMatchObject({ verdict: 'aligned', intentDocHash: intentHash });
  });

  it('isolates malformed intentVerdict so valid principle judgments still succeed', async () => {
    const { intentHash } = setupWorkspace(tmpDir);
    const stateDir = path.join(tmpDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    addPrincipleToLedger(stateDir, {
      id: 'P-ISOLATE-1',
      version: 1,
      text: 'Verify before claiming done',
      triggerPattern: 'verify',
      action: 'verify',
      status: 'active',
      priority: 'P1',
      scope: 'general',
      evaluability: 'weak_heuristic',
      valueScore: 0,
      adherenceRate: 0,
      painPreventedCount: 0,
      derivedFromPainIds: [],
      ruleIds: [],
      conflictsWithPrincipleIds: [],
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    });

    const auditor = createIdleTurnAuditor(
      {
        provider: 'test',
        model: 'test-model',
        apiKeyEnv: 'TEST_KEY',
        timeoutMs: 5000,
        maxTokens: 1000,
      },
      tmpDir,
      {
        adapter: {
          startRun: async () => ({ runId: 'run-1', status: 'queued' }),
          pollRun: async () => ({ runId: 'run-1', status: 'succeeded' }),
          fetchOutput: async () => ({
            payload: {
              judgments: [
                {
                  principleId: 'P-ISOLATE-1',
                  verdict: 'followed',
                  evidenceIndex: 1,
                  confidence: 0.9,
                },
              ],
              intentVerdict: {
                verdict: 'totally_invalid_verdict',
                sectionKeys: 'not-an-array',
              },
            },
          }),
        },
      },
    );

    const finding = await auditor(makeCandidate(intentHash, { principleIds: ['P-ISOLATE-1'] }));
    expect(finding?.failure).toBeUndefined();
    expect(finding?.judgments).toHaveLength(1);
    expect(finding?.judgments?.[0]?.principleId).toBe('P-ISOLATE-1');
    expect(finding?.judgments?.[0]?.verdict).toBe('followed');
    expect(finding?.intentVerdict).toBeUndefined();
  });

  it('persists idle_audit_intent_verdicts atomically via runIdleTurnAuditCycle', async () => {
    const { dbPath, intentHash } = setupWorkspace(tmpDir);
    expect(buildActiveIntentPrompt(tmpDir).contentHash).toBe(intentHash);
    recordConversationIngestionConsent(tmpDir, 'openclaw', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1',
    });

    const db = new Database(dbPath);
    try {
      const insertTurn = db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)');
      for (let i = 1; i <= 5; i += 1) {
        insertTurn.run('sess-intent-audit', i, `2026-12-30T09:5${i}:00.000Z`);
      }
    } finally {
      db.close();
    }

    recordIdleAuditTurnCompleted({
      workspaceDir: tmpDir,
      hostKind: 'openclaw',
      sessionId: 'sess-intent-audit',
      turnEndSource: 'agent_end',
      completedAt: new Date('2026-12-30T10:00:00.000Z'),
      hasActiveRun: false,
    });

    const active=buildActiveIntentPrompt(tmpDir);
    const candidate=makeCandidate(intentHash);
    const event=candidate.preloadedInjectionContext!.events[0]!;
    const delivery=finalizeIntentDeliveryEvent({
      eventId:event.eventId!, runId:event.runId!, sessionId:candidate.sessionId, hostKind:'openclaw',workspaceDir:tmpDir,
      intentDelivery:{...active.deliveryBasis!,final:false}, principleIds:[],activationIds:[],artifactIds:[],
      injectedCount:0,skippedWarnings:[],injectedCharCount:active.block.length,budget:{},
    } as Parameters<typeof finalizeIntentDeliveryEvent>[0], active.block);
    const auditor=createIdleTurnAuditor({provider:'test',model:'test-model',apiKeyEnv:'TEST_KEY',timeoutMs:5000,maxTokens:1000},tmpDir,{
      adapter:{startRun:async()=>({runId:'fixture',status:'queued'}),pollRun:async()=>({runId:'fixture',status:'succeeded'}),
        fetchOutput:async()=>({payload:{judgments:[],intentVerdict:{verdict:'drifted',sectionKeys:['stopEscalation'],reasonCode:'observed_drift',evidenceIndex:1}}})}
    });
    const report = await runIdleTurnAuditCycle({
      workspaceDir: tmpDir,
      auditor: async actual => auditor({...actual,preloadedEvidence:candidate.preloadedEvidence,
        preloadedEvidenceCoverage:candidate.preloadedEvidenceCoverage,
        preloadedInjectionContext:{...candidate.preloadedInjectionContext!,events:[{...event,intentDelivery:delivery.intentDelivery}]} }),
      now: new Date('2026-12-30T10:15:00.000Z'),
    });

    expect(report.ok).toBe(true);
    expect(report.auditedSessions, `unexpected skippedReason=${report.skippedReason}`).toBe(1);
    const readDb = new Database(dbPath, { readonly: true });
    let rows: {
      verdict: string;
      section_keys_json: string;
      reason_code: string;
      intent_doc_hash: string;
      coverage_json:string;
    }[];
    try {
      rows = readDb.prepare('SELECT verdict, section_keys_json, reason_code, intent_doc_hash, coverage_json FROM idle_audit_intent_verdicts').all() as typeof rows;
    } finally {
      readDb.close();
    }
    expect(rows).toEqual([
      {
        verdict: 'drifted',
        section_keys_json: '["stopEscalation"]',
        reason_code: 'intent_delivery_and_audit_overlap',
        intent_doc_hash: intentHash,
        coverage_json: JSON.stringify({lang:'zh-CN',eventId:'ev-1',runId:'r1',sectionKeys:['stopEscalation']}),
      },
    ]);
  });

  it('persists the verified verdict despite stale false configuration', async () => {
    const { dbPath, intentHash } = setupWorkspace(tmpDir);
    writeConfig(tmpDir, false);
    recordConversationIngestionConsent(tmpDir, 'openclaw', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1',
    });

    const db = new Database(dbPath);
    try {
      const insertTurn = db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)');
      for (let i = 1; i <= 5; i += 1) {
        insertTurn.run('sess-intent-audit', i, `2026-12-30T09:5${i}:00.000Z`);
      }
    } finally {
      db.close();
    }

    recordIdleAuditTurnCompleted({
      workspaceDir: tmpDir,
      hostKind: 'openclaw',
      sessionId: 'sess-intent-audit',
      turnEndSource: 'agent_end',
      completedAt: new Date('2026-12-30T10:00:00.000Z'),
      hasActiveRun: false,
    });

    const report = await runIdleTurnAuditCycle({
      workspaceDir: tmpDir,
      auditor: async () => ({
        judgments: [],
        intentVerdict: {
          verdict: 'aligned',
          sectionKeys: ['stopEscalation'],
          reasonCode: 'aligned_to_intent',
          intentDocHash: intentHash,
        },
      }),
      now: new Date('2026-12-30T10:15:00.000Z'),
    });

    expect(report.ok).toBe(true);
    expect(report.auditedSessions, `unexpected skippedReason=${report.skippedReason}`).toBe(1);
    const readDb = new Database(dbPath, { readonly: true });
    let count = 0;
    try {
      const row = readDb.prepare('SELECT COUNT(*) AS cnt FROM idle_audit_intent_verdicts').get() as { cnt: number };
      count = row.cnt;
    } finally {
      readDb.close();
    }
    expect(count).toBe(1);
  });
});
