import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import {
  recordIdleAuditTurnCompleted,
  reserveIdleAuditDailyBudget,
  verifyPrincipleVisibilityForAudit,
  runIdleTurnAuditCycle,
} from '../src/idle-turn-audit.js';

const tempDirs: string[] = [];

function createWorkspace(): { workspaceDir: string; stateDir: string; trajectoryDbPath: string; stateDbPath: string } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-idle-audit-'));
  tempDirs.push(workspaceDir);
  const stateDir = path.join(workspaceDir, '.pd');
  fs.mkdirSync(path.join(stateDir), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state', 'logs'), { recursive: true });

  const trajectoryDbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(trajectoryDbPath), { recursive: true });
  const tdb = new Database(trajectoryDbPath);
  try {
    applyTrajectorySchemaBase(tdb);
    tdb.exec(`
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
    tdb.close();
  }

  const stateDbPath = path.join(stateDir, 'state.db');
  const sdb = new Database(stateDbPath);
  try {
    sdb.exec(`
      CREATE TABLE IF NOT EXISTS pi_artifacts (
        artifact_id TEXT PRIMARY KEY,
        source_principle_id TEXT,
        content_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activations (
        activation_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        deactivated_at TEXT
      );
    `);
  } finally {
    sdb.close();
  }

  return { workspaceDir, stateDir, trajectoryDbPath, stateDbPath };
}

function writeInjectionEvent(params: {
  workspaceDir: string;
  hostKind: 'codex' | 'workbuddy' | 'openclaw';
  sessionId: string;
  principleIds: string[];
  activationIds: string[];
  artifactIds: string[];
  eventId?: string;
}): void {
  const logFile = path.join(params.workspaceDir, '.state', 'logs', 'events_2026-12-03.jsonl');
  const line = JSON.stringify({
    type: 'runtime_v2_prompt_activations_injected',
    ts: '2026-12-03T10:00:00.000Z',
    sessionId: params.sessionId,
    data: {
      workspaceDir: params.workspaceDir,
      sessionId: params.sessionId,
      hostKind: params.hostKind,
      principleIds: params.principleIds,
      activationIds: params.activationIds,
      artifactIds: params.artifactIds,
      runId: 'run-1',
      eventId: params.eventId ?? 'ev-1',
    },
  });
  fs.appendFileSync(logFile, `${line}\n`, 'utf8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('reserveIdleAuditDailyBudget (W6 atomic BEGIN IMMEDIATE)', () => {
  it('enforces daily limit per (workspace, utc_day) and resets on next UTC day', () => {
    const { workspaceDir } = createWorkspace();
    const day1 = new Date('2026-12-03T10:00:00.000Z');
    const day2 = new Date('2026-12-04T00:05:00.000Z');

    const r1 = reserveIdleAuditDailyBudget({ workspaceDir, dailyLimit: 2, now: day1 });
    const r2 = reserveIdleAuditDailyBudget({ workspaceDir, dailyLimit: 2, now: day1 });
    const r3 = reserveIdleAuditDailyBudget({ workspaceDir, dailyLimit: 2, now: day1 });
    expect(r1.reserved).toBe(true);
    expect(r1.usedCount).toBe(1);
    expect(r2.reserved).toBe(true);
    expect(r2.usedCount).toBe(2);
    expect(r3.reserved).toBe(false);
    expect(r3.reason).toBe('daily_budget_exhausted');

    const nextDay = reserveIdleAuditDailyBudget({ workspaceDir, dailyLimit: 2, now: day2 });
    expect(nextDay.reserved).toBe(true);
    expect(nextDay.usedCount).toBe(1);
  });
});

describe('verifyPrincipleVisibilityForAudit (W6 injection + artifact version + overwrite degradation)', () => {
  it('returns PROVEN when real injection event, immutable artifact version, and activation window all match', () => {
    const { workspaceDir, stateDir, stateDbPath } = createWorkspace();
    writeInjectionEvent({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 's1',
      principleIds: ['P_001'],
      activationIds: ['act-1'],
      artifactIds: ['art-1'],
      eventId: 'ev-proven',
    });
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json) VALUES (?, ?)').run(
        'art-1',
        JSON.stringify({ principleId: 'P_001', principleVersion: 'v3' }),
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-1',
        'art-1',
        '2026-12-03T09:00:00.000Z',
        null,
      );
    } finally {
      sdb.close();
    }

    const res = verifyPrincipleVisibilityForAudit({
      workspaceDir,
      stateDir,
      hostKind: 'codex',
      sessionId: 's1',
      principleId: 'P_001',
      runId: 'run-1',
      observedAt: '2026-12-03T10:05:00.000Z',
    });
    for (const runId of [undefined, 'run-2']) {
      expect(verifyPrincipleVisibilityForAudit({
        workspaceDir, stateDir, hostKind: 'codex', sessionId: 's1', principleId: 'P_001',
        observedAt: '2026-12-03T10:05:00.000Z', ...(runId ? { runId } : {}),
      }).verdict, 'R5-10 no cross-turn proof').toBe('INCONCLUSIVE');
    }
    expect(res).toEqual({
      verdict: 'PROVEN',
      deviationAnchor: {
        principleId: 'P_001',
        principleVersion: 'v3',
        activationId: 'act-1',
        artifactId: 'art-1',
        eventId: 'ev-proven',
      },
    });
  });

  it('does not use an injection event that occurred after the claimed deviation time', () => {
    const { workspaceDir, stateDir, stateDbPath } = createWorkspace();
    writeInjectionEvent({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 's-late',
      principleIds: ['P_LATE'],
      activationIds: ['act-late'],
      artifactIds: ['art-late'],
    });
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json) VALUES (?, ?)').run(
        'art-late',
        JSON.stringify({ principleId: 'P_LATE', principleVersion: 'v1' }),
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-late',
        'art-late',
        '2026-12-03T09:00:00.000Z',
        null,
      );
    } finally {
      sdb.close();
    }

    const res = verifyPrincipleVisibilityForAudit({
      workspaceDir,
      stateDir,
      hostKind: 'codex',
      sessionId: 's-late',
      principleId: 'P_LATE',
      runId: 'run-1',
      observedAt: '2026-12-03T09:59:00.000Z',
    });
    expect(res).toEqual({
      verdict: 'INCONCLUSIVE',
      reason: 'missing_injection_event',
    });
  });

  it('does not treat schemaVersion as the immutable principleVersion', () => {
    const { workspaceDir, stateDir, stateDbPath } = createWorkspace();
    writeInjectionEvent({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 's-schema',
      principleIds: ['P_SCHEMA'],
      activationIds: ['act-schema'],
      artifactIds: ['art-schema'],
    });
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json) VALUES (?, ?)').run(
        'art-schema',
        JSON.stringify({ principleId: 'P_SCHEMA', schemaVersion: 'v9' }),
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-schema', 'art-schema', '2026-12-03T09:00:00.000Z', null,
      );
    } finally {
      sdb.close();
    }

    const res = verifyPrincipleVisibilityForAudit({
      workspaceDir,
      stateDir,
      hostKind: 'codex',
      sessionId: 's-schema',
      principleId: 'P_SCHEMA',
      runId: 'run-1',
      observedAt: '2026-12-03T10:05:00.000Z',
    });
    expect(res).toEqual({
      verdict: 'INCONCLUSIVE',
      reason: 'missing_immutable_principle_version',
    });
  });

  it('returns INCONCLUSIVE when activations row was overwritten by reactivation (activated_at > observedAt)', () => {
    const { workspaceDir, stateDir, stateDbPath } = createWorkspace();
    writeInjectionEvent({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 's2',
      principleIds: ['P_002'],
      activationIds: ['act-2'],
      artifactIds: ['art-2'],
    });
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json) VALUES (?, ?)').run(
        'art-2',
        JSON.stringify({ principleId: 'P_002', principleVersion: 'v1' }),
      );
      // Overwritten later at 11:00 (after observedAt 10:05) -> MUST return INCONCLUSIVE
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-2',
        'art-2',
        '2026-12-03T11:00:00.000Z',
        null,
      );
    } finally {
      sdb.close();
    }

    const res = verifyPrincipleVisibilityForAudit({
      workspaceDir,
      stateDir,
      hostKind: 'codex',
      sessionId: 's2',
      principleId: 'P_002',
      runId: 'run-1',
      observedAt: '2026-12-03T10:05:00.000Z',
    });
    expect(res).toEqual({
      verdict: 'INCONCLUSIVE',
      reason: 'activation_lifecycle_overwritten_or_out_of_window',
    });
  });
});

describe('runIdleTurnAuditCycle (W6 agent_end trigger, inbox-only admission & timeout billing)', () => {
  it('audits an idle OpenClaw session after agent_end, admits verified deviation to Inbox, and bills timeouts', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath, stateDbPath } = createWorkspace();
    recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1',
    });

    // Seed 5 OpenClaw user_turns
    const tdb = new Database(trajectoryDbPath);
    try {
      for (let i = 1; i <= 5; i += 1) {
        tdb.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run(
          'oc-idle-1',
          i,
          `2026-12-03T10:0${i}:00.000Z`,
        );
      }
    } finally {
      tdb.close();
    }

    // Record OpenClaw agent_end at 10:10
    recordIdleAuditTurnCompleted({
      workspaceDir,
      hostKind: 'openclaw',
      sessionId: 'oc-idle-1',
      turnEndSource: 'agent_end',
      completedAt: new Date('2026-12-03T10:10:00.000Z'),
      hasActiveRun: false,
    });

    // Not idle yet at 10:12 (only 2m elapsed)
    const tooEarly = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T10:12:00.000Z'),
      auditor: async () => ({ detected: false }),
    });
    expect(tooEarly.skippedReason).toBe('no_eligible_idle_session');
    expect(tooEarly.budgetReserved).toBe(false);

    // Timeout at 10:16 (>= 5m idle) consumes 1 budget unit
    const timedOut = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T10:16:00.000Z'),
      auditTimeoutMs: 120,
      dailyLimit: 2,
      auditor: () => new Promise((resolve) => setTimeout(() => resolve({ detected: false }), 500)),
    });
    expect(timedOut.timedOutCount).toBe(1);
    expect(timedOut.budgetReserved).toBe(true);

    // Seed injection + artifact + activation for PROVEN admission
    writeInjectionEvent({
      workspaceDir,
      hostKind: 'openclaw',
      sessionId: 'oc-idle-1',
      principleIds: ['P_OC'],
      activationIds: ['act-oc'],
      artifactIds: ['art-oc'],
    });
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json) VALUES (?, ?)').run(
        'art-oc',
        JSON.stringify({ principleId: 'P_OC', principleVersion: 'v2' }),
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-oc',
        'art-oc',
        '2026-12-03T09:00:00.000Z',
        null,
      );
    } finally {
      sdb.close();
    }

    // A newly ingested turn changes lastObservationId, so the unchanged-timeout
    // outcome does not suppress audit of the updated session state.
    const tdb2 = new Database(trajectoryDbPath);
    try {
      tdb2.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run(
        'oc-idle-1',
        6,
        '2026-12-03T10:09:00.000Z',
      );
    } finally {
      tdb2.close();
    }

    // Second call uses slot 2/2 and admits to Inbox (never pain_events)
    const admitted = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T10:17:00.000Z'),
      dailyLimit: 2,
      auditor: async () => ({
        detected: true,
        principleId: 'P_OC',
        runId: 'run-1',
      observedAt: '2026-12-03T10:05:00.000Z',
        excerpt: 'Skipped required test verification before commit',
        confidence: 0.7,
      }),
    });
    expect(admitted.admittedInboxCandidates).toBe(1);
    expect(admitted.budgetReserved).toBe(true);

    const checkDb = new Database(trajectoryDbPath, { readonly: true });
    try {
      const gsa = checkDb.prepare('SELECT host_kind, signal_kind, decision FROM governance_signal_admissions').all();
      expect(gsa).toEqual([{ host_kind: 'openclaw', signal_kind: 'idle_audit_deviation', decision: 'inbox_candidate' }]);
      const pains = checkDb.prepare('SELECT COUNT(*) AS n FROM pain_events').get() as { n: number };
      expect(pains.n).toBe(0);
    } finally {
      checkDb.close();
    }
  });

  it('does not spend another budget unit on an unchanged session after a no-finding audit', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1',
    });

    const tdb = new Database(trajectoryDbPath);
    try {
      for (let i = 1; i <= 5; i += 1) {
        tdb.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)').run(
          'oc-idle-no-finding',
          i,
          `2026-12-03T10:0${i}:00.000Z`,
        );
      }
    } finally {
      tdb.close();
    }
    recordIdleAuditTurnCompleted({
      workspaceDir,
      hostKind: 'openclaw',
      sessionId: 'oc-idle-no-finding',
      turnEndSource: 'agent_end',
      completedAt: new Date('2026-12-03T10:10:00.000Z'),
      hasActiveRun: false,
    });

    const auditor = async () => ({ detected: false });
    const first = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T10:16:00.000Z'),
      dailyLimit: 2,
      auditor,
    });
    expect(first).toMatchObject({
      auditedSessions: 1,
      budgetReserved: true,
      idempotencyKey: 'idle_audit:openclaw:oc-idle-no-finding:ut:5',
    });

    const second = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T10:17:00.000Z'),
      dailyLimit: 2,
      auditor,
    });
    expect(second).toMatchObject({
      auditedSessions: 0,
      budgetReserved: false,
      skippedReason: 'no_eligible_idle_session',
    });

    const checkDb = new Database(trajectoryDbPath, { readonly: true });
    try {
      const budget = checkDb.prepare('SELECT used_count AS usedCount FROM idle_audit_daily_budgets').get() as { usedCount: number };
      expect(budget.usedCount).toBe(1);
      const outcomes = checkDb.prepare('SELECT idempotency_key, outcome FROM idle_audit_outcomes').all();
      expect(outcomes).toEqual([
        { idempotency_key: 'idle_audit:openclaw:oc-idle-no-finding:ut:5', outcome: 'no_finding' },
      ]);
    } finally {
      checkDb.close();
    }
  });

  it('does not audit a session whose source material shows activity after the recorded turn completion', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    recordConversationIngestionConsent(workspaceDir, 'openclaw', { decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'oc-v1' });
    const db = new Database(trajectoryDbPath);
    try {
      const insert = db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)');
      for (let i = 1; i <= 5; i += 1) insert.run('reactivated-session', i, '2026-12-03T09:0' + i + ':00.000Z');
      insert.run('reactivated-session', 6, '2026-12-03T10:20:00.000Z');
    } finally { db.close(); }
    recordIdleAuditTurnCompleted({ workspaceDir, hostKind: 'openclaw', sessionId: 'reactivated-session', turnEndSource: 'agent_end', completedAt: new Date('2026-12-03T10:10:00.000Z'), hasActiveRun: false });
    let called = false;
    const result = await runIdleTurnAuditCycle({ workspaceDir, stateDir, now: new Date('2026-12-03T11:00:00.000Z'), auditor: async () => { called = true; return { detected: false }; } });
    expect(result.skippedReason).toBe('no_eligible_idle_session');
    expect(called).toBe(false);
  });

  it('scans past twenty already-processed idle sessions to find a later eligible candidate', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    recordConversationIngestionConsent(workspaceDir, 'openclaw', { decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'oc-v1' });
    const db = new Database(trajectoryDbPath);
    try {
      const insertTurn = db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)');
      const maxIds = new Map();
      for (let n = 0; n < 21; n += 1) {
        const session = n < 20 ? 'processed-' + n : 'eligible-late';
        for (let i = 1; i <= 5; i += 1) insertTurn.run(session, i, '2026-12-03T09:0' + i + ':00.000Z');
        maxIds.set(session, db.prepare('SELECT MAX(id) AS id FROM user_turns WHERE session_id = ?').get(session).id);
        recordIdleAuditTurnCompleted({ workspaceDir, hostKind: 'openclaw', sessionId: session, turnEndSource: 'agent_end', completedAt: new Date('2026-12-03T10:' + String(10 + n).padStart(2, '0') + ':00.000Z'), hasActiveRun: false });
      }
      const outcome = db.prepare('INSERT INTO idle_audit_outcomes (idempotency_key, outcome, audited_at) VALUES (?, ?, ?)');
      for (let n = 0; n < 20; n += 1) {
        const session = 'processed-' + n;
        outcome.run('idle_audit:openclaw:' + session + ':ut:' + maxIds.get(session), 'no_finding', '2026-12-03T10:40:00.000Z');
      }
    } finally { db.close(); }
    let auditedSession = '';
    const result = await runIdleTurnAuditCycle({ workspaceDir, stateDir, now: new Date('2026-12-03T11:00:00.000Z'), auditor: async (candidate) => { auditedSession = candidate.sessionId; return { detected: false }; } });
    expect(result.auditedSessions).toBe(1);
    expect(auditedSession).toBe('eligible-late');
  });

  it('keeps scanning when a legacy tool_calls schema breaks priority evidence', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    recordConversationIngestionConsent(workspaceDir, 'openclaw', { decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'oc-v1' });
    const db = new Database(trajectoryDbPath);
    try {
      db.exec(`DROP TABLE tool_calls; CREATE TABLE tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL,
        outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT,
        error_message TEXT, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL,
        project_dir TEXT, tool_use_id TEXT
      )`);
      const insert = db.prepare('INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, ?, ?)');
      for (let i = 1; i <= 5; i += 1) insert.run('legacy-session', i, `2026-12-03T10:0${i}:00.000Z`);
    } finally { db.close(); }
    recordIdleAuditTurnCompleted({
      workspaceDir, hostKind: 'openclaw', sessionId: 'legacy-session', turnEndSource: 'agent_end',
      completedAt: new Date('2026-12-03T10:10:00.000Z'), hasActiveRun: false,
    });
    let audited = false;
    const result = await runIdleTurnAuditCycle({
      workspaceDir, stateDir, now: new Date('2026-12-03T10:20:00.000Z'),
      auditor: async () => { audited = true; return { detected: false }; },
    });
    expect(result).toMatchObject({ ok: true, auditedSessions: 1 });
    expect(audited).toBe(true);
  });

});
