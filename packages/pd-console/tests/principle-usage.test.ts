import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '@principles/host-runtime';
import { computePrincipleUsage } from '../src/server/models/PrincipleUsageConsoleModel.js';

const NOW = new Date('2026-12-23T21:00:00.000Z');
const RECENT = '2026-12-22T10:00:00.000Z';
const STALE = '2026-12-01T10:00:00.000Z';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-principle-usage-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function grantConsent(workspaceDir: string, host: 'openclaw' | 'codex' | 'workbuddy', decision: 'granted' | 'revoked' = 'granted'): void {
  // install_default is accepted by both the write and read-side validators
  // (pd_console / pd_workbuddy_setup are write-only today — pre-existing gap,
  // recorded in PRI-1371 handoff, not fixed here).
  const decidedVia = 'install_default' as const;
  const result = recordConversationIngestionConsent(workspaceDir, host, {
    decision,
    decidedVia,
    decidedAt: RECENT,
    disclosureVersion: 'disclosure-test-v1',
  });
  expect(result.ok).toBe(true);
}

function createStateDb(workspaceDir: string): Database.Database {
  const dbPath = resolveStateDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS principle_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, principle_id TEXT NOT NULL, activation_id TEXT,
      rule_id TEXT, channel TEXT NOT NULL, level TEXT NOT NULL, kind TEXT NOT NULL,
      session_id TEXT, tool_name TEXT, file_path TEXT, digest TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      approval_id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, channel TEXT NOT NULL,
      risk_level TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', requested_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE TABLE IF NOT EXISTS intervention_evidence_records (
      evidence_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, source_kind TEXT NOT NULL,
      observation_key TEXT NOT NULL, source_locator TEXT NOT NULL, record_kind TEXT NOT NULL,
      principle_id TEXT, activation_id TEXT, delivery_key TEXT, episode_key TEXT, effect_key TEXT,
      correction_of TEXT, correction_reason TEXT, occurred_at TEXT, recorded_at TEXT NOT NULL,
      native_refs_json TEXT NOT NULL, content_ref_json TEXT, activation_ref_json TEXT,
      payload_json TEXT NOT NULL, record_digest TEXT NOT NULL, content_redacted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS intervention_capability_declarations (
      host_kind TEXT NOT NULL, capability TEXT NOT NULL, status TEXT NOT NULL,
      adapter_version TEXT NOT NULL, channel TEXT NOT NULL, max_confirmation TEXT,
      note TEXT, declared_at TEXT NOT NULL, PRIMARY KEY (host_kind, capability)
    );
  `);
  return db;
}

function insertInjection(db: Database.Database, sessionId: string, createdAt: string = RECENT): void {
  db.prepare(
    `INSERT INTO principle_applications (principle_id, channel, level, kind, session_id, created_at) VALUES (?, 'prompt', 'presence', 'prompt_injected', ?, ?)`,
  ).run('p-1', sessionId, createdAt);
}

function insertEvidence(
  db: Database.Database,
  id: string,
  recordKind: string,
  hostKind: string,
  payload: Record<string, unknown> = {},
  recordedAt: string = RECENT,
): void {
  db.prepare(
    `INSERT INTO intervention_evidence_records
     (evidence_id, scope_id, source_kind, observation_key, source_locator, record_kind, recorded_at, native_refs_json, payload_json, record_digest)
     VALUES (?, 'scope-1', 'runtime', ?, 'loc-1', ?, ?, ?, ?, 'digest')`,
  ).run(id, `obs-${id}`, recordKind, recordedAt, JSON.stringify({ hostKind }), JSON.stringify(payload));
}

function createTrajectoryDb(workspaceDir: string): Database.Database {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  applyTrajectorySchemaBase(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS governance_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, host_kind TEXT NOT NULL, kind TEXT NOT NULL,
      retention_class TEXT NOT NULL, observed_at TEXT NOT NULL, root_session_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS governance_signal_admissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, host_kind TEXT NOT NULL, decision TEXT NOT NULL,
      reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS governance_transcript_checkpoints (
      host_kind TEXT NOT NULL, rollout_identity TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (host_kind, rollout_identity)
    );
    -- observation_opportunities is created by applyTrajectorySchemaBase
    -- with the full production schema; only the other governance tables
    -- are created here (minimal columns sufficient for the read model).
    CREATE TABLE IF NOT EXISTS observation_opportunities_probe (
      opportunity_id TEXT PRIMARY KEY, host_kind TEXT NOT NULL, identity_status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

describe('computePrincipleUsage (PRI-1371)', () => {
  it('1. empty workspace: all sources absent, degraded, no fabricated zeros', () => {
    const workspaceDir = createWorkspace();
    const view = computePrincipleUsage(workspaceDir, NOW);

    expect(view.sources.map((s) => [s.id, s.state])).toEqual([
      ['state_db', 'absent'],
      ['trajectory_db', 'absent'],
      ['event_logs', 'absent'],
      ['consent_ledger', 'available'],
    ]);
    expect(view.degraded).toBe(true);
    expect(view.degradationReason).toContain('workspace_uninitialized');
    // openclaw injections come from the ledger (absent store); codex/workbuddy
    // only ever come from the event log, so a missing log is not_collected.
    expect(view.hosts.openclaw.sections.injections.state).toBe('absent');
    expect(view.hosts.codex.sections.injections).toMatchObject({ state: 'not_collected', reasonCode: 'no_event_log' });
    expect(view.hosts.workbuddy.sections.injections).toMatchObject({ state: 'not_collected', reasonCode: 'no_event_log' });
    for (const host of Object.values(view.hosts)) {
      expect(host.sections.pain.state).toBe('absent');
      expect(host.sections.lastUserTurn.state).toBe('absent');
      expect(host.sections.approvals.state).toBe('absent');
      expect(host.sections.verifiableBehavior.state).toBe('absent');
    }
    // openclaw checkpoints are not wired by design — not_collected, never "no lag".
    expect(view.hosts.openclaw.sections.checkpoints.state).toBe('not_collected');
    expect(view.hosts.openclaw.sections.checkpoints.reasonCode).toBe('checkpoint_not_wired');
    expect(view.hosts.openclaw.authorization.consentDecision).toBe('not_present');
    // No section claims a positive count on an empty workspace.
    expect(JSON.stringify(view)).not.toContain('"count":0,"windowDays"');
  });

  it('2. probe-only traffic: non-internal is not_found, probe bucket is separate', () => {
    const workspaceDir = createWorkspace();
    const db = createStateDb(workspaceDir);
    try {
      insertInjection(db, 'pd-smoke-1');
      insertInjection(db, 'pd-e2e-42');
      insertInjection(db, 'pd-smoke-1');
    } finally {
      db.close();
    }

    const view = computePrincipleUsage(workspaceDir, NOW);
    const openclaw = view.hosts.openclaw;
    expect(openclaw.traffic.probe).toEqual({ sessions: 2, events: 3 });
    expect(openclaw.traffic.nonInternal).toEqual({ sessions: 0, events: 0 });
    expect(openclaw.sections.injections.state).toBe('not_found');
    expect(openclaw.sections.injections.value).toEqual({ count: 0, windowDays: 7, coverage: 'ledger' });
  });

  it('3. partial degradation: unreadable trajectory degrades its sections only', () => {
    const workspaceDir = createWorkspace();
    const db = createStateDb(workspaceDir);
    try {
      insertInjection(db, 'agent:main:dashboard:abc');
    } finally {
      db.close();
    }
    const trajPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    fs.writeFileSync(trajPath, 'not a sqlite database');

    const view = computePrincipleUsage(workspaceDir, NOW);
    expect(view.sources.find((s) => s.id === 'trajectory_db')?.state).toBe('unreadable');
    expect(view.degraded).toBe(true);
    expect(view.hosts.openclaw.sections.pain.state).toBe('unreadable');
    expect(view.hosts.openclaw.sections.lastUserTurn.state).toBe('unreadable');
    // The readable side still answers.
    expect(view.hosts.openclaw.sections.injections.state).toBe('observed');
    expect(view.hosts.openclaw.sections.injections.value?.count).toBe(1);
  });

  it('4. revoked consent: blocked badge, counts still returned (view reads no text)', () => {
    const workspaceDir = createWorkspace();
    grantConsent(workspaceDir, 'openclaw', 'revoked');
    grantConsent(workspaceDir, 'codex', 'granted');
    const db = createStateDb(workspaceDir);
    try {
      insertInjection(db, 'agent:main:dashboard:abc');
    } finally {
      db.close();
    }

    const view = computePrincipleUsage(workspaceDir, NOW);
    expect(view.hosts.openclaw.authorization).toMatchObject({ consentDecision: 'revoked', state: 'blocked' });
    expect(view.hosts.codex.authorization).toMatchObject({ consentDecision: 'granted', state: 'authorized' });
    expect(view.hosts.openclaw.sections.injections.state).toBe('observed');
  });

  it('5. real interaction: internal traffic stays out of the headline count', () => {
    const workspaceDir = createWorkspace();
    const db = createStateDb(workspaceDir);
    try {
      insertInjection(db, 'agent:main:dashboard:abc');
      insertInjection(db, 'agent:main:dashboard:def');
      for (let i = 0; i < 5; i += 1) insertInjection(db, `internal-session-effects-agent_context-${i}`);
      insertInjection(db, 'pd-smoke-1');
      db.prepare(
        `INSERT INTO principle_applications (principle_id, channel, level, kind, session_id, created_at) VALUES ('p-2', 'prompt', 'presence', 'self_reported', 'agent:main:dashboard:abc', ?)`,
      ).run(RECENT);
      insertEvidence(db, 'ev-1', 'application', 'openclaw', { proofMethod: 'runtime_verified', action: 'tool_blocked' });
      insertEvidence(db, 'ev-2', 'behavior_episode', 'openclaw');
      insertEvidence(db, 'ev-3', 'effect', 'openclaw');
      // Delivery records must NOT count as verifiable behavior.
      insertEvidence(db, 'ev-4', 'delivery', 'openclaw', { deliveryState: 'submitted' });
      db.prepare(
        `INSERT INTO intervention_capability_declarations (host_kind, capability, status, adapter_version, channel, declared_at) VALUES ('codex', 'application_self_report', 'unsupported', '1', 'prompt', ?)`,
      ).run(RECENT);
      db.prepare(
        `INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, requested_at) VALUES ('a-1', 'art-1', 'prompt', 'medium', 'pending', ?)`,
      ).run(RECENT);
    } finally {
      db.close();
    }

    const traj = createTrajectoryDb(workspaceDir);
    try {
      traj.prepare(`INSERT INTO user_turns (session_id, turn_index, created_at) VALUES (?, 1, ?)`).run('agent:main:dashboard:abc', RECENT);
      traj.prepare(`INSERT INTO assistant_turns (session_id, run_id, provider, model, sanitized_text, usage_json, empathy_signal_json, created_at) VALUES (?, 'run-1', 'p', 'm', 'ok', '{}', '{}', ?)`).run('agent:main:dashboard:abc', RECENT);
      traj.prepare(
        `INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, attempts, created_at, resolved_at, resolution)
         VALUES ('sc-1', 'agent:main:dashboard:abc', 1, 'occ-1', 'x', '[]', 'user_frustration', 'abandoned', 5, ?, ?, 'attempts exhausted (5): classifier unavailable')`,
      ).run(RECENT, RECENT);
      traj.prepare(`INSERT INTO pain_events (session_id, source, score, host_kind, created_at) VALUES ('agent:main:dashboard:abc', 'signal', 0.9, 'openclaw', ?)`).run(RECENT);
      const opportunityColumns = `opportunity_id, opportunity_schema_version, host_kind, identity_status, tool_name, pd_action, execution_state, execution_result, correlation_rule_version, correlation_status, pain_state, close_state, behavior_classification, pre_received_at, created_at, updated_at`;
      const opportunityValues = `('op-1', 'pd-observation-opportunity.v1', 'openclaw', 'incomplete', 'tool', 'unevaluated', 'pending', 'pending', '1', 'unresolved', 'none', 'open', 'unclassified', ?, ?, ?)`;
      traj.prepare(`INSERT INTO observation_opportunities (${opportunityColumns}) VALUES ${opportunityValues}`).run(RECENT, RECENT, RECENT);
      traj.prepare(`INSERT INTO observation_opportunities (${opportunityColumns}) VALUES ${opportunityValues.replace('op-1', 'op-2')}`).run(RECENT, RECENT, RECENT);
      traj.prepare(`INSERT INTO governance_signal_admissions (host_kind, decision, reason, created_at, updated_at) VALUES ('codex', 'abandoned', 'classifier unavailable', ?, ?)`).run(RECENT, RECENT);
      traj.prepare(`INSERT INTO governance_observations (host_kind, kind, retention_class, observed_at, root_session_id) VALUES ('codex', 'user_turn', 'operational', ?, 'rollout-1')`).run(RECENT);
      traj.prepare(`INSERT INTO governance_transcript_checkpoints (host_kind, rollout_identity, updated_at) VALUES ('codex', 'rollout-1', ?)`).run(RECENT);
    } finally {
      traj.close();
    }

    const view = computePrincipleUsage(workspaceDir, NOW);
    const openclaw = view.hosts.openclaw;
    expect(openclaw.traffic.internal).toEqual({ sessions: 5, events: 5 });
    expect(openclaw.traffic.nonInternal).toEqual({ sessions: 2, events: 2 });
    expect(openclaw.traffic.probe).toEqual({ sessions: 1, events: 1 });
    expect(openclaw.sections.injections).toMatchObject({ state: 'observed', value: { count: 2, coverage: 'ledger' } });
    expect(openclaw.sections.selfReports).toMatchObject({ state: 'observed', value: { count: 1 } });
    expect(openclaw.sections.lastUserTurn).toMatchObject({ state: 'observed', value: { at: RECENT, trafficClass: 'non_internal' } });
    expect(openclaw.sections.lastReply.state).toBe('observed');
    expect(openclaw.sections.confirmationFailures.value).toEqual({
      total: 1,
      byReason: [{ reasonCode: 'classifier_unavailable', count: 1 }],
    });
    expect(openclaw.sections.pain).toMatchObject({ state: 'observed', value: { count: 1 } });
    expect(openclaw.sections.verifiableBehavior.value).toMatchObject({
      runtimeVerified: 1, episodes: 1, effects: 1, outcomes: 0, opportunities: 2, opportunitiesUnproven: 2,
    });
    expect(openclaw.sections.approvals).toMatchObject({ state: 'observed', value: { pending: 1, decided: 0, scope: 'workspace' } });
    // Raw confirmation prose never leaks into the response.
    expect(JSON.stringify(view)).not.toContain('attempts exhausted (5)');
    // Breakpoints surface the known gaps instead of hiding them.
    expect(openclaw.breakpoints.map((b) => b.reasonCode)).toContain('internal_delivery_evidence_gap');
    expect(openclaw.breakpoints.map((b) => b.reasonCode)).toContain('observation_identity_unproven');
    expect(openclaw.breakpoints.map((b) => b.reasonCode)).toContain('confirmation_failures:classifier_unavailable');
    // Codex: declaration-driven not_collected; GSA abandonment; latest turn from observations.
    expect(view.hosts.codex.sections.selfReports).toMatchObject({ state: 'not_collected', reasonCode: 'host_capability_unsupported' });
    expect(view.hosts.codex.sections.confirmationFailures.value).toEqual({
      total: 1,
      byReason: [{ reasonCode: 'classifier_unavailable', count: 1 }],
    });
    expect(view.hosts.codex.sections.lastUserTurn).toMatchObject({ state: 'observed', value: { at: RECENT, trafficClass: 'non_internal' } });
    expect(view.hosts.codex.sections.checkpoints.state).toBe('observed');
    // WorkBuddy has no data at all in this fixture: not_found, not a fake zero claim for injections.
    expect(view.hosts.workbuddy.sections.injections.state).toBe('not_collected');
    expect(view.hosts.workbuddy.sections.injections.reasonCode).toBe('no_event_log');
    expect(view.hosts.workbuddy.sections.pain.state).toBe('not_found');
    // Injections and verifiable behavior are separate sections, no score anywhere.
    expect(JSON.stringify(view)).not.toContain('score');
  });

  it('counts only checkpoints updated during the reporting window for each host', () => {
    const workspaceDir = createWorkspace();
    const db = createTrajectoryDb(workspaceDir);
    const insert = db.prepare(
      `INSERT INTO governance_transcript_checkpoints (host_kind, rollout_identity, updated_at) VALUES (?, ?, ?)`,
    );
    try {
      insert.run('codex', 'old-codex', STALE);
      insert.run('workbuddy', 'recent-workbuddy', RECENT);
      expect(computePrincipleUsage(workspaceDir, NOW).hosts.codex.sections.checkpoints.state).toBe('not_found');
      insert.run('codex', 'recent-codex', RECENT);
    } finally {
      db.close();
    }

    const { hosts } = computePrincipleUsage(workspaceDir, NOW);
    expect(hosts.codex.sections.checkpoints).toMatchObject({
      state: 'observed',
      value: { count: 1, lastUpdatedAt: RECENT },
    });
    expect(hosts.workbuddy.sections.checkpoints).toMatchObject({
      state: 'observed',
      value: { count: 1, lastUpdatedAt: RECENT },
    });
  });

  it('6. event-log truncation: codex injections read as a lower bound, degraded', () => {
    const workspaceDir = createWorkspace();
    const logsDir = path.join(workspaceDir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const event = (activationId: string) => JSON.stringify({
      type: 'runtime_v2_prompt_activations_injected',
      ts: RECENT,
      data: { hostKind: 'codex', sessionId: 'rollout-9', activationIds: [activationId], workspaceDir },
    });
    // Cross the 4 MiB tail boundary using valid, unrelated records. The first
    // same-window injection must be omitted while the final one still counts.
    const padding = JSON.stringify({ type: 'fixture_padding', data: 'x'.repeat(256 * 1024) });
    const paddingLines = Array.from({ length: 17 }, () => padding);
    fs.writeFileSync(
      path.join(logsDir, 'events_2026-12-22.jsonl'),
      [event('act-before-tail'), ...paddingLines, event('act-1'), ''].join('\n'),
      'utf8',
    );

    const view = computePrincipleUsage(workspaceDir, NOW);
    expect(view.hosts.codex.sections.injections).toMatchObject({
      state: 'observed',
      value: { count: 1, coverage: 'event_log', truncated: true },
    });
    expect(view.degraded).toBe(true);
    expect(view.degradationReason).toContain('event_log_read_truncated');
  });

  it('6b. event-log file cap and probe exclusion: >7 files marks truncated and probe activations are excluded from non-internal count', () => {
    const workspaceDir = createWorkspace();
    const logsDir = path.join(workspaceDir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    for (let i = 1; i <= 8; i++) {
      const line = JSON.stringify({
        type: 'runtime_v2_prompt_activations_injected',
        ts: RECENT,
        data: {
          hostKind: 'codex',
          sessionId: i === 1 ? 'pd-smoke-probe-1' : `rollout-${i}`,
          activationIds: [`act-${i}`],
          workspaceDir,
        },
      });
      fs.writeFileSync(path.join(logsDir, `events_2026-12-${String(10 + i).padStart(2, '0')}.jsonl`), `${line}\n`, 'utf8');
    }

    const view = computePrincipleUsage(workspaceDir, NOW);
    expect(view.hosts.codex.sections.injections).toMatchObject({
      state: 'observed',
      value: { coverage: 'event_log', truncated: true },
    });
    expect(view.degraded).toBe(true);
    expect(view.degradationReason).toContain('event_log_read_truncated');
  });

  it('7. no capability declaration: self-report is not_collected with the declaration reason', () => {
    const workspaceDir = createWorkspace();
    const db = createStateDb(workspaceDir);
    db.close();

    const view = computePrincipleUsage(workspaceDir, NOW);
    expect(view.hosts.codex.sections.selfReports).toMatchObject({
      state: 'not_collected',
      reasonCode: 'no_capability_declaration',
    });
    expect(view.hosts.codex.sections.selfReports.value).toBeNull();
  });

  // ── PRI-1376: Codex hook-trust breakpoints ────────────────────────────────

  it('PRI-1376: trusted=false adds the hooks_not_trusted breakpoint on the codex card only', () => {
    const workspaceDir = createWorkspace();

    const view = computePrincipleUsage(workspaceDir, NOW, { codexHooksTrust: { detectable: true, trusted: false } });
    const codexReasons = view.hosts.codex.breakpoints.map((b) => b.reasonCode);
    expect(codexReasons).toContain('hooks_not_trusted');
    expect(view.hosts.codex.breakpoints.find((b) => b.reasonCode === 'hooks_not_trusted')).toMatchObject({
      hostKind: 'codex',
      nextActionCode: 'trust_codex_hooks',
    });
    // The other hosts never carry a Codex-only breakpoint.
    expect(view.hosts.openclaw.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_trusted');
    expect(view.hosts.workbuddy.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_trusted');
  });

  it('PRI-1376: no hooksTrust input contributes no hooks breakpoint (never fabricated)', () => {
    const workspaceDir = createWorkspace();

    for (const input of [undefined, {}, { codexHooksTrust: undefined }, { codexHooksTrust: { detectable: false } }]) {
      const view = computePrincipleUsage(workspaceDir, NOW, input);
      expect(view.hosts.codex.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_trusted');
      expect(view.hosts.codex.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_arriving');
    }
  });

  it('PRI-1376: trusted=true with both hook-fed sources readable but zero codex rows adds hooks_not_arriving', () => {
    const workspaceDir = createWorkspace();
    // Trajectory db readable, checkpoints table present, no codex rows → codex checkpoints not_found.
    const traj = createTrajectoryDb(workspaceDir);
    traj.close();
    // Event log present and readable, no codex injection events → codex injections not_found.
    const logsDir = path.join(workspaceDir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'events_2026-12-22.jsonl'), `${JSON.stringify({ type: 'fixture_padding', data: 'x' })}\n`, 'utf8');

    const view = computePrincipleUsage(workspaceDir, NOW, { codexHooksTrust: { detectable: true, trusted: true } });
    expect(view.hosts.codex.sections.checkpoints.state).toBe('not_found');
    expect(view.hosts.codex.sections.injections.state).toBe('not_found');
    const codexReasons = view.hosts.codex.breakpoints.map((b) => b.reasonCode);
    expect(codexReasons).toContain('hooks_not_arriving');
    expect(view.hosts.codex.breakpoints.find((b) => b.reasonCode === 'hooks_not_arriving')).toMatchObject({
      hostKind: 'codex',
      nextActionCode: 'verify_codex_sessions',
    });
    expect(codexReasons).not.toContain('hooks_not_trusted');
  });

  it('PRI-1376: trusted=true with observations arriving adds no hooks breakpoint', () => {
    const workspaceDir = createWorkspace();
    const traj = createTrajectoryDb(workspaceDir);
    try {
      traj.prepare(`INSERT INTO governance_transcript_checkpoints (host_kind, rollout_identity, updated_at) VALUES ('codex', 'rollout-1', ?)`).run(RECENT);
    } finally {
      traj.close();
    }

    const view = computePrincipleUsage(workspaceDir, NOW, { codexHooksTrust: { detectable: true, trusted: true } });
    expect(view.hosts.codex.sections.checkpoints.state).toBe('observed');
    const codexReasons = view.hosts.codex.breakpoints.map((b) => b.reasonCode);
    expect(codexReasons).not.toContain('hooks_not_arriving');
    expect(codexReasons).not.toContain('hooks_not_trusted');
  });

  it('PRI-1376: trusted=true but a source unreadable contributes no hooks_not_arriving (unprovable stays unclaimed)', () => {
    const workspaceDir = createWorkspace();
    // No trajectory db at all → codex checkpoints 'absent', not not_found.
    const logsDir = path.join(workspaceDir, '.state', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'events_2026-12-22.jsonl'), `${JSON.stringify({ type: 'fixture_padding', data: 'x' })}\n`, 'utf8');

    const view = computePrincipleUsage(workspaceDir, NOW, { codexHooksTrust: { detectable: true, trusted: true } });
    expect(view.hosts.codex.sections.checkpoints.state).toBe('absent');
    expect(view.hosts.codex.breakpoints.map((b) => b.reasonCode)).not.toContain('hooks_not_arriving');
  });
});
