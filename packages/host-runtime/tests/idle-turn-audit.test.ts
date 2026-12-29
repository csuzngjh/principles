import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, getDefaultPdConfig } from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { createIdleTurnAuditor } from '../src/idle-turn-auditor.js';
import { extractVerificationFacts } from '../src/verification-evidence-facts.js';
import {
  DEFAULT_IDLE_AUDIT_DAILY_LIMIT,
  DEFAULT_IDLE_AUDIT_IDLE_MS,
  DEFAULT_IDLE_AUDIT_MAX_SESSIONS_PER_CYCLE,
  DEFAULT_IDLE_AUDIT_MIN_TURNS,
  DEFAULT_IDLE_AUDIT_TIMEOUT_MS,
  recordIdleAuditTurnCompleted,
  reserveIdleAuditDailyBudget,
  resolveIdleAuditConfig,
  verifyPrincipleVisibilityForAudit,
  runIdleTurnAuditCycle,
  type IdleAuditSessionCandidate,
} from '../src/idle-turn-audit.js';

const tempDirs: string[] = [];

function createWorkspace(nativeLedger = false): { workspaceDir: string; stateDir: string; trajectoryDbPath: string; stateDbPath: string } {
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
  // The production ledger writer bootstraps the full current SQLite schema.
  // Keep the minimal legacy read fixtures for the other tests.
  if (nativeLedger) return { workspaceDir, stateDir, trajectoryDbPath, stateDbPath };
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

  it('matches the injection workspace with Windows path canonicalization (§7.2)', () => {
    const { workspaceDir, stateDir, stateDbPath } = createWorkspace();
    writeInjectionEvent({
      workspaceDir, hostKind: 'codex', sessionId: 's-case', principleIds: ['P_001'],
      activationIds: ['act-1'], artifactIds: ['art-1'], eventId: 'ev-case',
    });
    const logFile = path.join(workspaceDir, '.state', 'logs', 'events_2026-12-03.jsonl');
    const raw = fs.readFileSync(logFile, 'utf8');
    // Same path with different casing/separators; Windows filesystems are case-insensitive.
    const variant = raw.replace(JSON.stringify(workspaceDir), JSON.stringify(workspaceDir.toUpperCase().replace(/\//g, '\\')));
    fs.writeFileSync(logFile, variant, 'utf8');
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json) VALUES (?, ?)').run(
        'art-1', JSON.stringify({ principleId: 'P_001', principleVersion: 'v3' }),
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-1', 'art-1', '2026-12-03T09:00:00.000Z', null,
      );
    } finally {
      sdb.close();
    }
    const res = verifyPrincipleVisibilityForAudit({
      workspaceDir, stateDir, hostKind: 'codex', sessionId: 's-case', principleId: 'P_001',
      runId: 'run-1', observedAt: '2026-12-03T10:05:00.000Z',
    });
    // POSIX keeps case sensitivity: an uppercased path is a different workspace.
    expect(res.verdict).toBe(process.platform === 'win32' ? 'PROVEN' : 'INCONCLUSIVE');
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

  it('falls back to artifact:<id> for scribe draft and rule artifacts without top-level principleVersion', () => {
    const { workspaceDir, stateDir, stateDbPath } = createWorkspace();
    writeInjectionEvent({
      workspaceDir,
      hostKind: 'codex',
      sessionId: 's-scribe',
      principleIds: ['P_SCRIBE', 'P_RULE'],
      activationIds: ['act-scribe', 'act-rule'],
      artifactIds: ['art-scribe', 'art-rule'],
    });
    const sdb = new Database(stateDbPath);
    try {
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json, source_principle_id) VALUES (?, ?, ?)').run(
        'art-scribe',
        JSON.stringify({ principleDraft: { text: 'Check preconditions before starting' } }),
        'P_SCRIBE',
      );
      sdb.prepare('INSERT INTO pi_artifacts (artifact_id, content_json, source_principle_id) VALUES (?, ?, ?)').run(
        'art-rule',
        JSON.stringify({ ruleId: 'rule-1', ruleLineageId: 'lin-1' }),
        'P_RULE',
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-scribe', 'art-scribe', '2026-12-03T09:00:00.000Z', null,
      );
      sdb.prepare('INSERT INTO activations (activation_id, artifact_id, activated_at, deactivated_at) VALUES (?, ?, ?, ?)').run(
        'act-rule', 'art-rule', '2026-12-03T09:00:00.000Z', null,
      );
    } finally {
      sdb.close();
    }

    const scribeRes = verifyPrincipleVisibilityForAudit({
      workspaceDir,
      stateDir,
      hostKind: 'codex',
      sessionId: 's-scribe',
      principleId: 'P_SCRIBE',
      runId: 'run-1',
      observedAt: '2026-12-03T10:05:00.000Z',
    });
    expect(scribeRes).toEqual({
      verdict: 'PROVEN',
      deviationAnchor: {
        principleId: 'P_SCRIBE',
        principleVersion: 'artifact:art-scribe',
        activationId: 'act-scribe',
        artifactId: 'art-scribe',
        eventId: 'ev-1',
      },
    });

    const ruleRes = verifyPrincipleVisibilityForAudit({
      workspaceDir,
      stateDir,
      hostKind: 'codex',
      sessionId: 's-scribe',
      principleId: 'P_RULE',
      runId: 'run-1',
      observedAt: '2026-12-03T10:05:00.000Z',
    });
    expect(ruleRes).toEqual({
      verdict: 'PROVEN',
      deviationAnchor: {
        principleId: 'P_RULE',
        principleVersion: 'artifact:art-rule',
        activationId: 'act-rule',
        artifactId: 'art-rule',
        eventId: 'ev-1',
      },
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


function writeIdleAuditConfig(workspaceDir: string, idleAudit: unknown): void {
  fs.writeFileSync(
    path.join(workspaceDir, '.pd', 'config.yaml'),
    JSON.stringify({ ...getDefaultPdConfig(), idleAudit }),
    'utf8',
  );
}

function seedOpenClawSession(
  workspaceDir: string,
  trajectoryDbPath: string,
  sessionId: string,
  completedAt: string,
): void {
  const db = new Database(trajectoryDbPath);
  try {
    const insert = db.prepare(
      'INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)',
    );
    for (let i = 1; i <= 5; i += 1) {
      insert.run(sessionId, i, `user turn ${i}`, `2026-12-03T10:0${i}:00.000Z`);
    }
  } finally {
    db.close();
  }
  recordIdleAuditTurnCompleted({
    workspaceDir,
    hostKind: 'openclaw',
    sessionId,
    turnEndSource: 'agent_end',
    completedAt: new Date(completedAt),
    hasActiveRun: false,
  });
}

function grantOpenClawConsent(workspaceDir: string): void {
  expect(
    recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1',
    }).ok,
  ).toBe(true);
}

describe('R5 idle audit workspace config (idleAudit, safe clamp, explicit > config > default)', () => {
  it('falls back to historical defaults when config is absent or unreadable', () => {
    const { workspaceDir } = createWorkspace();
    const defaults = {
      dailyLimit: DEFAULT_IDLE_AUDIT_DAILY_LIMIT,
      minTurns: DEFAULT_IDLE_AUDIT_MIN_TURNS,
      idleThresholdMs: DEFAULT_IDLE_AUDIT_IDLE_MS,
      auditTimeoutMs: DEFAULT_IDLE_AUDIT_TIMEOUT_MS,
      maxSessionsPerCycle: DEFAULT_IDLE_AUDIT_MAX_SESSIONS_PER_CYCLE,
    };
    expect(resolveIdleAuditConfig(workspaceDir)).toEqual(defaults);

    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), 'idleAudit: [unterminated', 'utf8');
    expect(resolveIdleAuditConfig(workspaceDir)).toEqual(defaults);

    writeIdleAuditConfig(workspaceDir, { dailyLimit: 'lots', minTurns: 5 });
    expect(resolveIdleAuditConfig(workspaceDir)).toEqual(defaults);
  });

  it('clamps configured idleAudit fields into safe ranges', () => {
    const { workspaceDir } = createWorkspace();
    writeIdleAuditConfig(workspaceDir, {
      dailyLimit: 500,
      minTurns: 0,
      idleThresholdMs: -1,
      auditTimeoutMs: 5,
      maxSessionsPerCycle: 99,
    });
    expect(resolveIdleAuditConfig(workspaceDir)).toEqual({
      dailyLimit: 100,
      minTurns: 1,
      idleThresholdMs: 0,
      auditTimeoutMs: 1_000,
      maxSessionsPerCycle: 5,
    });

    writeIdleAuditConfig(workspaceDir, {
      dailyLimit: 0,
      minTurns: 999,
      idleThresholdMs: 999_999_999,
      auditTimeoutMs: 999_999,
      maxSessionsPerCycle: 0,
    });
    expect(resolveIdleAuditConfig(workspaceDir)).toEqual({
      dailyLimit: 1,
      minTurns: 50,
      idleThresholdMs: 86_400_000,
      auditTimeoutMs: 120_000,
      maxSessionsPerCycle: 1,
    });

    // Count fields are integers; fractional config cannot silently round up a quota.
    writeIdleAuditConfig(workspaceDir, {
      dailyLimit: 2.9,
      minTurns: 5.9,
      maxSessionsPerCycle: 2.9,
    });
    expect(resolveIdleAuditConfig(workspaceDir)).toMatchObject({
      dailyLimit: 2,
      minTurns: 5,
      maxSessionsPerCycle: 2,
    });
  });

  it('honors explicit caller values over workspace config and config over defaults', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'cfg-a', '2026-12-03T10:10:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'cfg-b', '2026-12-03T10:09:00.000Z');
    writeIdleAuditConfig(workspaceDir, {
      dailyLimit: 1,
      minTurns: 50,
      idleThresholdMs: 86_400_000,
      auditTimeoutMs: 120_000,
      maxSessionsPerCycle: 1,
    });
    const now = new Date('2026-12-03T11:00:00.000Z');
    const auditor = async () => ({ detected: false as const });

    // Without explicit overrides the restrictive config yields no eligible session.
    expect(await runIdleTurnAuditCycle({ workspaceDir, stateDir, now, auditor })).toMatchObject({
      auditedSessions: 0,
      skippedReason: 'no_eligible_idle_session',
    });

    // Explicit values override every configured field and drain two sessions.
    const explicit = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now,
      minTurns: 5,
      idleThresholdMs: 0,
      dailyLimit: 2,
      auditTimeoutMs: 1_000,
      maxSessionsPerCycle: 2,
      auditor,
    });
    expect(explicit).toMatchObject({ ok: true, auditedSessions: 2, budgetReserved: true });
  });

  it('uses workspace config when callers omit parameters and lets explicit maxSessionsPerCycle=1 win', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'cfg-c', '2026-12-03T10:10:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'cfg-d', '2026-12-03T10:09:00.000Z');
    writeIdleAuditConfig(workspaceDir, {
      dailyLimit: 2,
      minTurns: 5,
      idleThresholdMs: 0,
      maxSessionsPerCycle: 2,
    });
    const now = new Date('2026-12-03T11:00:00.000Z');
    const auditor = async () => ({ detected: false as const });

    const capped = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now,
      maxSessionsPerCycle: 1,
      auditor,
    });
    expect(capped).toMatchObject({ ok: true, auditedSessions: 1, budgetReserved: true });

    const fromConfig = await runIdleTurnAuditCycle({ workspaceDir, stateDir, now, auditor });
    expect(fromConfig).toMatchObject({ ok: true, auditedSessions: 1, budgetReserved: true });
    const db = new Database(trajectoryDbPath, { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM idle_audit_outcomes').get()).toEqual({ n: 2 });
      expect(db.prepare('SELECT used_count AS used FROM idle_audit_daily_budgets').get()).toEqual({ used: 2 });
    } finally {
      db.close();
    }
  });
});

describe('R5 idle audit evidence reuse (no duplicate trajectory.db read)', () => {
  it('attaches scored evidence and verification facts to the winning candidate', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'reuse-session', '2026-12-03T10:10:00.000Z');
    let captured: IdleAuditSessionCandidate | undefined;
    const result = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T11:00:00.000Z'),
      auditor: async (candidate) => {
        captured = candidate;
        return { detected: false };
      },
    });
    expect(result).toMatchObject({ ok: true, auditedSessions: 1 });
    expect(captured?.sessionId).toBe('reuse-session');
    expect(captured?.preloadedEvidence?.length).toBeGreaterThan(0);
    expect(captured?.preloadedVerificationFacts).toBeDefined();
  });

  it('lets the production auditor use preloaded evidence without opening trajectory.db', async () => {
    const { workspaceDir, trajectoryDbPath } = createWorkspace(true);
    addPrincipleToLedger(path.join(workspaceDir, '.state'), {
      id: 'p-idle-reuse',
      version: 1,
      text: 'Read before destructive edits',
      triggerPattern: 'delete',
      action: 'read first',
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
      createdAt: '2026-12-03T10:00:00.000Z',
      updatedAt: '2026-12-03T10:00:00.000Z',
    });
    writeInjectionEvent({
      workspaceDir, hostKind: 'workbuddy', sessionId: 'reuse-no-db',
      principleIds: ['p-idle-reuse'], activationIds: ['act-1'], artifactIds: ['art-1'],
    });
    // Remove trajectory.db: re-reading it would yield no_evidence instead of calling the adapter.
    fs.rmSync(trajectoryDbPath, { force: true });
    const evidence = [{
      at: '2026-12-03T10:00:00.000Z',
      kind: 'user',
      text: 'Please clean up that file',
    }];
    const candidate: IdleAuditSessionCandidate = {
      hostKind: 'workbuddy',
      sessionId: 'reuse-no-db',
      rolloutIdentity: 'reuse-no-db',
      turnCount: 5,
      lastObservationId: 'go:1',
      lastTurnCompletedAt: '2026-12-03T10:10:00.000Z',
      turnEndSource: 'hook_stop',
      preloadedEvidence: evidence,
      preloadedVerificationFacts: extractVerificationFacts(evidence),
    };
    let prompt = '';
    const auditor = createIdleTurnAuditor(
      { provider: 'test', model: 'test-model', apiKeyEnv: 'PD_TEST_KEY', timeoutMs: 5_000 },
      workspaceDir,
      {
        adapter: {
          startRun: async (input: { inputPayload: { prompt: string } }) => {
            prompt = input.inputPayload.prompt;
            return { runId: 'run-1' };
          },
          pollRun: async () => ({ status: 'succeeded' }),
          fetchOutput: async () => ({ payload: { detected: false } }),
        } as never,
      },
    );
    await expect(auditor(candidate)).resolves.toEqual({ detected: false });
    expect(prompt).toContain('Please clean up that file');
    expect(JSON.parse(prompt).evidence).toEqual([
      { evidenceIndex: 0, at: '2026-12-03T10:00:00.000Z', kind: 'user', text: 'Please clean up that file' },
    ]);
  });
});

describe('R5 idle audit maxSessionsPerCycle > 1 (bounded drain + daily budget stop)', () => {
  it('drains up to maxSessionsPerCycle sessions in one cycle and continues next cycle', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'multi-a', '2026-12-03T10:10:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'multi-b', '2026-12-03T10:09:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'multi-c', '2026-12-03T10:08:00.000Z');
    writeIdleAuditConfig(workspaceDir, {
      dailyLimit: 10,
      minTurns: 5,
      idleThresholdMs: 0,
      maxSessionsPerCycle: 2,
    });
    const now = new Date('2026-12-03T11:00:00.000Z');
    const seen: string[] = [];
    const auditor = async (candidate: IdleAuditSessionCandidate) => {
      seen.push(candidate.sessionId);
      return { detected: false as const };
    };

    const first = await runIdleTurnAuditCycle({ workspaceDir, stateDir, now, auditor });
    expect(first).toMatchObject({ ok: true, auditedSessions: 2, budgetReserved: true });
    expect(new Set(seen).size).toBe(2);
    expect(seen).toContain('multi-a');
    expect(seen).toContain('multi-b');

    const second = await runIdleTurnAuditCycle({ workspaceDir, stateDir, now, auditor });
    expect(second).toMatchObject({ ok: true, auditedSessions: 1, budgetReserved: true });
    expect(seen[2]).toBe('multi-c');

    const db = new Database(trajectoryDbPath, { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM idle_audit_outcomes').get()).toEqual({ n: 3 });
      expect(db.prepare('SELECT used_count AS used FROM idle_audit_daily_budgets').get()).toEqual({ used: 3 });
    } finally {
      db.close();
    }
  });

  it('stops at the atomic dailyLimit without over-spending or dropping counts', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'limit-a', '2026-12-03T10:10:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'limit-b', '2026-12-03T10:09:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'limit-c', '2026-12-03T10:08:00.000Z');
    const now = new Date('2026-12-03T11:00:00.000Z');
    const seen: string[] = [];
    const auditor = async (candidate: IdleAuditSessionCandidate) => {
      seen.push(candidate.sessionId);
      return { detected: false as const };
    };

    const result = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now,
      dailyLimit: 2,
      maxSessionsPerCycle: 3,
      auditor,
    });
    expect(result).toMatchObject({ ok: true, auditedSessions: 2, budgetReserved: true });
    expect(seen).toHaveLength(2);

    const next = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now,
      dailyLimit: 2,
      maxSessionsPerCycle: 3,
      auditor,
    });
    expect(next).toMatchObject({
      ok: true,
      auditedSessions: 0,
      budgetReserved: false,
      skippedReason: 'daily_budget_exhausted',
    });
    expect(seen).toHaveLength(2);

    const db = new Database(trajectoryDbPath, { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM idle_audit_outcomes').get()).toEqual({ n: 2 });
      expect(db.prepare('SELECT used_count AS used FROM idle_audit_daily_budgets').get()).toEqual({ used: 2 });
    } finally {
      db.close();
    }
  });

  it('reports failure when a later step cannot read the trajectory database', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'readfail-a', '2026-12-03T10:10:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'readfail-b', '2026-12-03T10:09:00.000Z');
    let factoryCalls = 0;
    const result = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T11:00:00.000Z'),
      maxSessionsPerCycle: 2,
      auditor: async () => ({ detected: false as const }),
      databaseFactory: (dbPath) => {
        factoryCalls += 1;
        // Step 1 uses read/reserve/outcome (#1-#3); step 2's read fails.
        if (factoryCalls === 4) throw new Error('read failed');
        return new Database(dbPath);
      },
    });
    expect(factoryCalls).toBe(4);
    expect(result).toMatchObject({
      ok: false,
      auditedSessions: 1,
      budgetReserved: true,
      skippedReason: 'trajectory_read_error',
    });
  });

  it('continues auditing after one session auditor failure and aggregates counts', async () => {
    const { workspaceDir, stateDir, trajectoryDbPath } = createWorkspace();
    grantOpenClawConsent(workspaceDir);
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'fail-a', '2026-12-03T10:10:00.000Z');
    seedOpenClawSession(workspaceDir, trajectoryDbPath, 'fail-b', '2026-12-03T10:09:00.000Z');
    let calls = 0;
    const result = await runIdleTurnAuditCycle({
      workspaceDir,
      stateDir,
      now: new Date('2026-12-03T11:00:00.000Z'),
      maxSessionsPerCycle: 2,
      auditor: async () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        return { detected: false };
      },
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: false, auditedSessions: 2, budgetReserved: true });
  });
});
