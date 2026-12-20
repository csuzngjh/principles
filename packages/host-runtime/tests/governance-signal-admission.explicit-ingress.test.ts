/*
 * P1-2: Owner-manual, agent-assisted, and automatic-hook PainIngress remain
 * distinct. Direct/confirmed Owner statements use owner_manual; unverified
 * Codex agent-assisted submissions use agent_assisted with
 * agent_reported_owner_approved provenance; ordinary corrections use
 * automatic_hook. Bound submissions degrade honestly when evidence is absent.
 */
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  admitGovernanceSignals,
  ensureGovernanceDiagnosticianTask,
  type GovernanceCorrectionCandidate,
} from '../src/governance-signal-admission.js';
import { fingerprintStatement, getDefaultPdConfig, invalidatePainSignalBridge, isOwnerManualCorrectionEvidence } from '@principles/core/runtime';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CODEX_INGESTION_DISCLOSURE_VERSION } from '../src/codex-disclosure.js';
import { runStage2CorrectionCycle } from '../src/signal-stage2-cycle.js';

const BASELINE_DDL = [
  'CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
  'CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL)',
  'CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL)',
  'CREATE UNIQUE INDEX idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE canonical_pain_id IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS governance_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rollout_row_id INTEGER NOT NULL,
    host_kind TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    host_turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    logical_key TEXT NOT NULL,
    transcript_record_key TEXT,
    source_order INTEGER,
    source_ordinal INTEGER,
    assistant_item_id TEXT,
    phase TEXT,
    tool_use_id TEXT,
    transcript_tool_call_id TEXT,
    visible_text TEXT,
    sanitized_tool_facts_json TEXT,
    source TEXT NOT NULL,
    completeness TEXT NOT NULL,
    retention_class TEXT NOT NULL DEFAULT 'operational',
    observed_at TEXT NOT NULL,
    promoted_at TEXT,
    promotion_ref TEXT,
    expired_at TEXT,
    UNIQUE(logical_key)
  )`,
];

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-explicit-ingress-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const consent = recordConversationIngestionConsent(workspaceDir, 'codex', {
    decision: 'granted',
    decidedVia: 'pd_codex_setup',
    decidedAt: NOW.toISOString(),
    disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
  });
  if (!consent.ok) throw new Error(`Codex test consent setup failed: ${consent.reason}`);
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  for (const statement of BASELINE_DDL.filter((entry) => entry.includes('governance_observations'))) sqlite.prepare(statement).run();
  sqlite.close();
  const config = getDefaultPdConfig();
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'explicit-prov', model: 'explicit-model',
    apiKeyEnv: 'EXPLICIT_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  // B-class automatic submissions need the workspace flag (fail-closed default).
  config.features = { ...config.features, automatic_pain_submission: { category: 'quiet', enabled: true } };
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  const state = new SqliteConnection(workspaceDir);
  state.getDb();
  state.close();
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
  process.env.EXPLICIT_KEY = 'test-key';
});

afterEach(async () => {
  delete process.env.EXPLICIT_KEY;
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

const NOW = new Date('2026-11-03T05:00:00.000Z');

interface DiagnosticRecord {
  provenance?: unknown;
  hostKind?: unknown;
  correctionEvidence?: unknown;
  evidence?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDiagnosticJson(): DiagnosticRecord {
  const state = new Database(path.join(workspaceDir, '.pd', 'state.db'), { readonly: true });
  try {
    const row: unknown = state.prepare('SELECT diagnostic_json FROM tasks').get();
    if (!isRecord(row) || typeof row.diagnostic_json !== 'string') throw new Error('diagnostic_json missing');
    const parsed: unknown = JSON.parse(row.diagnostic_json);
    if (!isRecord(parsed)) throw new Error('diagnostic_json is not an object');
    return parsed;
  } finally {
    state.close();
  }
}

function codexExplicit(): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: 'codex|rollout-ex|turn-ex|user',
    rolloutIdentity: 'rollout-ex',
    rootSessionId: 'session-ex',
    hostTurnId: 'turn-ex',
    text: 'PD记录痛苦：这是错的',
    observedAt: NOW.toISOString(),
    explicitOwnerStatement: true,
    explicitChannel: 'codex_explicit_prefix',
  };
}

function workbuddyExplicit(): GovernanceCorrectionCandidate {
  const nativeIdentity = JSON.stringify(['workbuddy', 'session-wb-ex', 'gen-wb-ex']);
  return {
    kind: 'user_correction',
    hostKind: 'workbuddy',
    logicalObservationKey: `${nativeIdentity}|user`,
    rolloutIdentity: JSON.stringify(['workbuddy', 'session-wb-ex']),
    rootSessionId: 'session-wb-ex',
    hostTurnId: nativeIdentity,
    text: 'PD记录痛苦：方向完全反了',
    observedAt: NOW.toISOString(),
    explicitOwnerStatement: true,
    explicitChannel: 'workbuddy_explicit_prefix',
  };
}

function automaticCorrection(): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: 'codex|rollout-auto|turn-auto|user',
    rolloutIdentity: 'rollout-auto',
    rootSessionId: 'session-auto',
    hostTurnId: 'turn-auto',
    text: '不要自作主张，这是错的',
    observedAt: NOW.toISOString(),
  };
}

function seedObservation(candidate: GovernanceCorrectionCandidate): void {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    sqlite.prepare(`INSERT OR IGNORE INTO governance_observations
      (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source, completeness, observed_at)
      VALUES (1, ?, ?, ?, ?, 'message', ?, 'transcript', 'bounded', ?)`)
      .run(candidate.hostKind, candidate.rolloutIdentity, candidate.rootSessionId, candidate.hostTurnId, candidate.logicalObservationKey, NOW.toISOString());
  } finally {
    sqlite.close();
  }
}

/** Read the durable canonical pain id for one logical observation key. */
function readPainId(logicalObservationKey: string): string {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row = sqlite.prepare('SELECT canonical_pain_id FROM governance_signal_admissions WHERE logical_observation_key = ?').get(logicalObservationKey);
    if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error(`admission row missing for ${logicalObservationKey}`);
    const value = (row as { canonical_pain_id?: unknown }).canonical_pain_id;
    if (typeof value !== 'string' || value.length === 0) throw new Error('admission produced no canonical pain id');
    return value;
  } finally {
    sqlite.close();
  }
}

/**
 * §6.2.2: explicit Owner statements admit inline (CR-07); keyword corrections
 * land as pending candidates and settle through the production Stage-2 path
 * (the scripted classifier is a stand-in — not real-model evidence).
 */
async function admit(candidate: GovernanceCorrectionCandidate, options: { withObservation?: boolean } = {}): Promise<string> {
  // Codex production lineage: ingestion persisted the observation before
  // admission. Tests that exercise ingestion OFF pass withObservation:false.
  if (options.withObservation !== false) seedObservation(candidate);
  const result = admitGovernanceSignals({ workspaceDir, candidates: [candidate], now: NOW });
  if (!result.ok) throw new Error(`${result.reason} / ${result.nextAction}`);
  const outcome = result.outcomes?.[0];
  if (outcome === undefined) throw new Error('missing admission outcome');
  if (outcome.disposition === 'admitted') {
    const painId = (outcome as { canonicalPainId?: string }).canonicalPainId;
    if (typeof painId !== 'string' || painId.length === 0) throw new Error('admitted outcome missing pain id');
    return painId;
  }
  if (outcome.disposition === 'pending_llm_review') {
    const cycle = await runStage2CorrectionCycle({
      workspaceDir,
      classifier: async () => ({ is_feedback: true, type: 'correction', confidence: 0.95, reason: 'seeded confirmation' }),
      now: NOW,
    });
    if (!cycle.ok || cycle.admitted !== 1) throw new Error(`settle failed: ${JSON.stringify(cycle)}`);
    return readPainId(candidate.logicalObservationKey);
  }
  throw new Error(`unexpected outcome: ${outcome.disposition}`);
}

function agentAssistedCorrection(turnId: string, confirmed: boolean, text: string): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: `codex|rollout-agent|${turnId}|user`,
    rolloutIdentity: 'rollout-agent',
    rootSessionId: 'session-agent',
    hostTurnId: turnId,
    text,
    observedAt: NOW.toISOString(),
    explicitOwnerStatement: true,
    explicitChannel: 'codex_explicit_agent',
    ...(confirmed ? { ownerVerbatimConfirmed: true } : {}),
  };
}

function readAdmissionPayload(logicalObservationKey: string): Record<string, unknown> {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row: unknown = sqlite.prepare('SELECT task_payload_json FROM governance_signal_admissions WHERE logical_observation_key = ?').get(logicalObservationKey);
    if (!isRecord(row) || typeof row.task_payload_json !== 'string') throw new Error('admission payload missing');
    const parsed: unknown = JSON.parse(row.task_payload_json);
    if (!isRecord(parsed)) throw new Error('admission payload is not an object');
    return parsed;
  } finally {
    sqlite.close();
  }
}

function writeAdmissionPayload(logicalObservationKey: string, payload: Record<string, unknown>): void {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    sqlite.prepare('UPDATE governance_signal_admissions SET task_payload_json = ? WHERE logical_observation_key = ?')
      .run(JSON.stringify(payload), logicalObservationKey);
  } finally {
    sqlite.close();
  }
}

describe('Owner Manual vs Automatic Hook ingress (P1-2)', () => {
  it('Codex explicit Owner statement WITHOUT a persisted observation degrades honestly (no fabricated trace)', async () => {
    // Ingestion OFF: the Owner statement still produces a Pain + task, but there
    // is no observation row to cite. The fix must NOT synthesize one.
    const painId = await admit(codexExplicit(), { withObservation: false });
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: 'codex|rollout-ex|turn-ex|user',
      canonicalPainId: painId,
    });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);
    expect(ensured.ingressWarning).toBeDefined();
    expect(ensured.ingressWarning).toContain('trajectory_unavailable');

    const diagnostic = readDiagnosticJson();
    expect(diagnostic.provenance).toBe('host_context_bound');
    expect(diagnostic.hostKind).toBe('codex');
    expect(diagnostic.correctionEvidence).toMatchObject({
      classification: 'owner_statement',
      channel: 'codex_explicit_prefix',
      text: 'PD记录痛苦：这是错的',
    });
    // No fake `governance_observation:<key>` / `pain_event:<id>` behavior trace.
    expect(diagnostic.evidence).toEqual([]);
  });

  it('Codex explicit Owner statement WITH a real observation cites the real identifier', async () => {
    const painId = await admit(codexExplicit());
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: 'codex|rollout-ex|turn-ex|user',
      canonicalPainId: painId,
    });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);
    expect(ensured.ingressWarning).toBeUndefined();

    const diagnostic = readDiagnosticJson();
    expect(diagnostic.provenance).toBe('host_context_bound');
    expect(diagnostic.evidence).toMatchObject([
      { sourceRef: 'governance_observation:codex|rollout-ex|turn-ex|user' },
    ]);
  });

  it('WorkBuddy explicit Owner statement is owner_manual → host_context_bound (degrade, no transcript evidence)', async () => {
    const candidate = workbuddyExplicit();
    // Production WorkBuddy has no governance_observations writer, so there is
    // no persisted trace to cite — the explicit statement degrades honestly.
    const painId = await admit(candidate, { withObservation: false });
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: candidate.logicalObservationKey,
      canonicalPainId: painId,
    });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);
    expect(ensured.ingressWarning).toBeDefined();
    const diagnostic = readDiagnosticJson();
    expect(diagnostic.provenance).toBe('host_context_bound');
    expect(diagnostic.hostKind).toBe('workbuddy');
    expect(diagnostic.evidence).toEqual([]);
    expect(diagnostic.correctionEvidence).toMatchObject({
      classification: 'owner_statement',
      channel: 'workbuddy_explicit_prefix',
      text: 'PD记录痛苦：方向完全反了',
    });
  });

  it('automatic correction remains automatic_hook', async () => {
    const painId = await admit(automaticCorrection());
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: 'codex|rollout-auto|turn-auto|user',
      canonicalPainId: painId,
    });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);
    expect(ensured.ingressWarning).toBeUndefined();
    const diagnostic = readDiagnosticJson();
    expect(diagnostic.provenance).toBe('automatic_hook');
    expect(diagnostic.correctionEvidence).toBeUndefined();
  });

  it('confirmed codex_explicit_agent is Owner Manual only with the registration-bound fingerprint', async () => {
    const candidate = agentAssistedCorrection('turn-agent-confirmed', true, 'Owner words transcribed verbatim');
    const painId = await admit(candidate);
    const payload = readAdmissionPayload(candidate.logicalObservationKey);
    expect(isOwnerManualCorrectionEvidence(payload.correctionEvidence)).toBe(true);

    const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: candidate.logicalObservationKey, canonicalPainId: painId });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);
    const diagnostic = readDiagnosticJson();
    expect(diagnostic.provenance).toBe('host_context_bound');
    expect(diagnostic.correctionEvidence).toMatchObject({ classification: 'owner_statement', channel: 'codex_explicit_agent' });
  });

  it.each([
    ['Agent paraphrase', 'turn-agent-paraphrase'],
    ['Agent summary', 'turn-agent-summary'],
  ])('%s on codex_explicit_agent remains Agent-derived', async (label, turnId) => {
    const candidate = agentAssistedCorrection(turnId, false, `${label}: Owner wanted a different result`);
    const painId = await admit(candidate);
    const payload = readAdmissionPayload(candidate.logicalObservationKey);
    expect(isOwnerManualCorrectionEvidence(payload.correctionEvidence)).toBe(false);

    const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: candidate.logicalObservationKey, canonicalPainId: painId });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);
    const diagnostic = readDiagnosticJson();
    expect(diagnostic.provenance).toBe('agent_reported_owner_approved');
    expect(diagnostic.correctionEvidence).toMatchObject({ channel: 'codex_explicit_agent' });
    expect((diagnostic.correctionEvidence as Record<string, unknown>).classification).toBeUndefined();
    expect((diagnostic.correctionEvidence as Record<string, unknown>).classification).toBeUndefined();
  });

  it('a self-declared confirmation with a mismatched fingerprint stays Agent-derived', async () => {
    const candidate = agentAssistedCorrection('turn-agent-forged', false, 'Agent supplied a confirmation claim');
    const painId = await admit(candidate);
    const payload = readAdmissionPayload(candidate.logicalObservationKey);
    const correction = payload.correctionEvidence as Record<string, unknown>;
    correction.classification = 'owner_statement';
    correction.ownerConfirmation = {
      kind: 'owner_verbatim_turn_match',
      statementFingerprint: fingerprintStatement('not the persisted statement'),
    };
    writeAdmissionPayload(candidate.logicalObservationKey, payload);
    expect(isOwnerManualCorrectionEvidence(readAdmissionPayload(candidate.logicalObservationKey).correctionEvidence)).toBe(false);

    const stateBefore = fs.readFileSync(path.join(workspaceDir, '.pd', 'state.db'));
    const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: candidate.logicalObservationKey, canonicalPainId: painId });
    expect(ensured.ok).toBe(false);
    if (!ensured.ok) expect(ensured.reason).toBe('admission_task_payload_invalid');
    expect(fs.readFileSync(path.join(workspaceDir, '.pd', 'state.db'))).toEqual(stateBefore);
  });

  it('a confirmation fingerprint for different final text stays Agent-derived', async () => {
    const candidate = agentAssistedCorrection('turn-agent-fingerprint-mismatch', true, 'Owner words before final edit');
    const painId = await admit(candidate);
    const payload = readAdmissionPayload(candidate.logicalObservationKey);
    const correction = payload.correctionEvidence as Record<string, unknown>;
    correction.text = 'Owner words after an unconfirmed edit';
    writeAdmissionPayload(candidate.logicalObservationKey, payload);
    expect(isOwnerManualCorrectionEvidence(readAdmissionPayload(candidate.logicalObservationKey).correctionEvidence)).toBe(false);

    const stateBefore = fs.readFileSync(path.join(workspaceDir, '.pd', 'state.db'));
    const ensured = await ensureGovernanceDiagnosticianTask({ workspaceDir, logicalObservationKey: candidate.logicalObservationKey, canonicalPainId: painId });
    expect(ensured.ok).toBe(false);
    if (!ensured.ok) expect(ensured.reason).toBe('admission_task_payload_invalid');
    expect(fs.readFileSync(path.join(workspaceDir, '.pd', 'state.db'))).toEqual(stateBefore);
  });

  it('an inconsistent admitted marker fails closed during recovery (no silent automatic_hook fallback)', async () => {
    const painId = await admit(automaticCorrection());
    const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      // Corrupt the admitted payload so it is no longer a valid task payload
      // (evidence removed). Recovery must fail closed, not create a task.
      sqlite.prepare('UPDATE governance_signal_admissions SET task_payload_json = ? WHERE logical_observation_key = ?').run(
        JSON.stringify({ painType: 'user_frustration', source: 'user_correction', reason: 'x', score: 70, hostKind: 'codex', sessionId: 'session-auto', evidence: [] }),
        'codex|rollout-auto|turn-auto|user',
      );
    } finally {
      sqlite.close();
    }
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: 'codex|rollout-auto|turn-auto|user',
      canonicalPainId: painId,
    });
    expect(ensured.ok).toBe(false);
    if (ensured.ok) return;
    expect(ensured.reason).toBe('admission_task_payload_invalid');
  });

  it('a lineage-inconsistent admitted marker is refused during recovery (no task)', async () => {
    const painId = await admit(automaticCorrection());
    const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      // Tamper only the lineage: the logical key no longer embeds this rollout.
      sqlite.prepare('UPDATE governance_signal_admissions SET rollout_identity = ? WHERE logical_observation_key = ?').run(
        'rollout-other',
        'codex|rollout-auto|turn-auto|user',
      );
    } finally {
      sqlite.close();
    }
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: 'codex|rollout-auto|turn-auto|user',
      canonicalPainId: painId,
    });
    expect(ensured.ok).toBe(false);
    if (ensured.ok) return;
    expect(ensured.reason).toBe('pain_ingress_lineage_mismatch');
  });

  it('Owner correctionEvidence survives a task recreation (Case B recovery)', async () => {
    const candidate = codexExplicit();
    const painId = await admit(candidate);
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: candidate.logicalObservationKey,
      canonicalPainId: painId,
    });
    if (!ensured.ok) throw new Error(`${ensured.reason} / ${ensured.nextAction}`);

    // Simulate crash-after-create-before-link: remove the task + marker link,
    // then recovery recreates it from the SAME durable marker payload.
    const state = new Database(path.join(workspaceDir, '.pd', 'state.db'));
    try {
      state.prepare('DELETE FROM tasks').run();
    } finally {
      state.close();
    }
    const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      trajectory.prepare('UPDATE governance_signal_admissions SET diagnostician_task_id = NULL WHERE logical_observation_key = ?').run(candidate.logicalObservationKey);
    } finally {
      trajectory.close();
    }
    const recreated = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: candidate.logicalObservationKey,
      canonicalPainId: painId,
    });
    if (!recreated.ok) throw new Error(`${recreated.reason} / ${recreated.nextAction}`);
    expect(recreated.created).toBe(true);
    const diagnostic = readDiagnosticJson();
    expect(diagnostic.correctionEvidence).toMatchObject({
      classification: 'owner_statement',
      channel: 'codex_explicit_prefix',
      text: 'PD记录痛苦：这是错的',
    });
    expect(diagnostic.provenance).toBe('host_context_bound');
  });
});
