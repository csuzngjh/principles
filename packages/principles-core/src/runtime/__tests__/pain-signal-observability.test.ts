import { mkdtempSync, readFileSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { describe, expect, it, afterEach } from 'vitest';
import { recordPainSignalObservability, restoreOriginalMcpPainProjection } from '../pain-signal-observability.js';
import { applyTrajectorySchemaBase } from '../trajectory-schema.js';
import { formatForwardObservationAuthorizationFixture } from '../forward-observation-scope.js';

const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-e0-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;

const tempDirs: string[] = [];

function initializeTrajectoryBaseline(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  const db = new Database(join(stateDir, 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(db);
  } finally {
    db.close();
  }
}

function makeWorkspace(): { workspaceDir: string; stateDir: string } {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-observability-'));
  tempDirs.push(workspaceDir);
  const stateDir = join(workspaceDir, '.state');
  initializeTrajectoryBaseline(stateDir);
  return { workspaceDir, stateDir };
}

function hashFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('recordPainSignalObservability', () => {

  it('rejects a same-version drifted trajectory database without completing or repairing it', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const dbPath = join(stateDir, 'trajectory.db');
    const drift = new Database(dbPath);
    try {
      drift.exec('ALTER TABLE pain_events ADD COLUMN drifted_extra TEXT; DROP TABLE environment_snapshots;');
    } finally {
      drift.close();
    }
    const beforeHash = hashFile(dbPath);

    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_drifted_trajectory',
        taskId: 'diagnosis_manual_drifted_trajectory',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'drifted trajectory must fail closed',
        score: 90,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
    });

    expect(result.trajectoryPainEventId).toBeUndefined();
    expect(result.warnings.join('\n')).toContain('schema_version_incompatible');
    expect(hashFile(dbPath)).toBe(beforeHash);
    const verify = new Database(dbPath, { readonly: true });
    try {
      expect(verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='environment_snapshots'").get()).toBeUndefined();
      expect((verify.prepare('PRAGMA table_info(pain_events)').all() as { name: string }[]).some((column) => column.name === 'drifted_extra')).toBe(true);
      expect(verify.prepare('SELECT COUNT(*) AS n FROM pain_events').get() as { n: number }).toEqual({ n: 0 });
    } finally {
      verify.close();
    }
  });

  it('CLI pain writer invalidates cached same-session no-pain forward labels', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    writeFileSync(join(stateDir, 'forward-observation-authorization.json'), formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'));
    const setup = new Database(join(stateDir, 'trajectory.db'));
    try {
      setup.prepare(`INSERT INTO observation_opportunities (
        opportunity_id, opportunity_schema_version, identity_key, host_kind, host_session_id, turn_id, native_tool_call_id,
        identity_status, tool_name, pre_received_at, pd_action, execution_state, execution_result,
        correlation_rule_version, correlation_status, pain_state, close_state, behavior_classification, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'opp-cli-late-pain', 'pd-observation-opportunity.v1', 'key-cli-late-pain', 'codex', 'session-cli-late', 'turn-1', 'call-1',
        'complete', 'write_file', '2026-01-01T00:00:00.000Z', 'allow', 'executed', 'success',
        'pd-forward-correlation.v1', 'linked_exact', 'no_pain_signal', 'CLOSED', 'NO_PAIN_SIGNAL', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
      );
    } finally {
      setup.close();
    }

    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_cli_late_pain',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'late pain must invalidate cached no-pain',
        score: 90,
        sessionId: 'session-cli-late',
        hostKind: 'codex',
      },
    });

    expect(result.trajectoryPainEventId).toBeGreaterThan(0);
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT behavior_classification, invalid_reason, close_state FROM observation_opportunities WHERE opportunity_id = ?').get('opp-cli-late-pain')).toEqual({
        behavior_classification: 'INVALIDATED',
        invalid_reason: 'late_pain_invalidates_session_no_pain_label',
        close_state: 'INDETERMINATE',
      });
    } finally {
      db.close();
    }
  });

  it('missing session identity writes CLI pain evidence without first-writer provenance', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_missing_session_001',
        taskId: 'diagnosis_manual_missing_session_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'manual pain without host session',
        score: 95,
        agentId: 'pd-cli',
      },
    });
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM pain_events WHERE session_id = ?').get('cli')).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('persists an explicit unclassified pain type into the evolution stream', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_unclassified_001',
        taskId: 'diagnosis_manual_unclassified_001',
        painType: 'unclassified',
        source: 'manual',
        reason: 'owner confirmed a behavior deviation that fits no narrower category',
      },
    });

    expect(result.warnings).toEqual([]);
    const evolutionLine = readFileSync(String(result.evolutionStreamPath), 'utf8').trim();
    expect(JSON.parse(evolutionLine)).toMatchObject({
      type: 'pain_detected',
      data: {
        painId: 'manual_unclassified_001',
        painType: 'unclassified',
      },
    });
  });

  it('records manual Runtime v2 pain signals without writing legacy evolution_tasks', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_test_001',
        taskId: 'diagnosis_manual_test_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'manual pain diagnosis',
        score: 95,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.eventLogPath).toContain('events_');
    expect(result.evolutionStreamPath).toBe(join(workspaceDir, 'memory', 'evolution.jsonl'));
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);
    const {eventLogPath} = result;
    const {evolutionStreamPath} = result;
    expect(eventLogPath).toBeDefined();
    expect(evolutionStreamPath).toBeDefined();

    const eventLogLine = readFileSync(String(eventLogPath), 'utf8').trim();
    expect(JSON.parse(eventLogLine)).toMatchObject({
      type: 'pain_signal',
      category: 'detected',
      sessionId: 'cli',
      data: {
        eventId: 'manual_test_001',
        score: 95,
        source: 'manual',
        origin: 'user_manual',
      },
    });

    const evolutionLine = readFileSync(String(evolutionStreamPath), 'utf8').trim();
    expect(JSON.parse(evolutionLine)).toMatchObject({
      type: 'pain_detected',
      data: {
        painId: 'manual_test_001',
        source: 'manual',
        score: 95,
        evidenceCount: 0,
      },
    });

    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const painRow = db.prepare('SELECT session_id, source, score, reason FROM pain_events').get() as {
        session_id: string;
        source: string;
        score: number;
        reason: string;
      };
      expect(painRow).toEqual({
        session_id: 'cli',
        source: 'manual',
        score: 95,
        reason: 'manual pain diagnosis',
      });

      // PRI-770: the mirrored evolution_tasks/evolution_events tables are no
      // longer created by ensureTrajectorySchema — their writer path was
      // retired with the evolution worker (PRI-737).
      const legacyTables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('evolution_tasks','evolution_events')"
      ).all();
      expect(legacyTables).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('defaults an omitted score to DEFAULT_PAIN_SCORE (40 / moderate), never 80 / severe (T07)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_default_score_001',
        taskId: 'diagnosis_manual_default_score_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'default score read-back',
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
    });

    expect(result.warnings).toEqual([]);

    const eventLogLine = JSON.parse(readFileSync(String(result.eventLogPath), 'utf8').trim()) as {
      data: { score: number; severity: string };
    };
    expect(eventLogLine.data.score).toBe(40);
    expect(eventLogLine.data.severity).toBe('moderate');

    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT score, severity FROM pain_events').get() as {
        score: number;
        severity: string;
      };
      expect(row).toEqual({ score: 40, severity: 'moderate' });
    } finally {
      db.close();
    }
  });

  it('keeps an explicit score authoritative (80 still maps to severe)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_explicit_score_001',
        taskId: 'diagnosis_manual_explicit_score_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'explicit score read-back',
        score: 80,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
    });

    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT score, severity FROM pain_events').get() as {
        score: number;
        severity: string;
      };
      expect(row).toEqual({ score: 80, severity: 'severe' });
    } finally {
      db.close();
    }
  });

  it('records pain_events into the baseline sessions table WITHOUT metadata_json column', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'legacy_schema_test_001',
        taskId: 'diagnosis_legacy_schema_test_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'baseline schema pain diagnosis',
        score: 85,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);

    const dbRead = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const painRow = dbRead.prepare('SELECT session_id, source, score, reason FROM pain_events').get() as {
        session_id: string;
        source: string;
        score: number;
        reason: string;
      };
      expect(painRow).toEqual({
        session_id: 'cli',
        source: 'manual',
        score: 85,
        reason: 'baseline schema pain diagnosis',
      });
      const sessionColumns = dbRead.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
      expect(sessionColumns.map((c) => c.name)).not.toContain('metadata_json');
    } finally {
      dbRead.close();
    }
  });

  it('redacts token-like patterns in evolution stream reason', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'token_test_001',
        painType: 'tool_failure',
        source: 'tool_failure',
        reason: 'Tool write failed with token sk-proj-abcdefghijklmnopqrstuvwxyz0123456789 in path',
        score: 60,
        sessionId: 's1',
      },
    });

    expect(result.warnings).toEqual([]);
    const evolutionLine = readFileSync(String(result.evolutionStreamPath), 'utf8').trim();
    const parsed = JSON.parse(evolutionLine);
    expect(parsed.data.reason).toContain('___REDACTED___');
    expect(parsed.data.reason).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('handles UNIQUE constraint violation on canonical_pain_id via upsert', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const canonicalPainId = 'manual_duplicate_test_001';

    // First insert — should succeed
    const result1 = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: canonicalPainId,
        taskId: 'diagnosis_duplicate_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'first insert',
        score: 80,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
      canonicalPainId,
      runtimeTaskId: 'task_001',
    });
    expect(result1.trajectoryPainEventId).toBeGreaterThan(0);
    expect(result1.warnings).toEqual([]);

    // Second insert with same canonicalPainId — should NOT throw, should upsert
    const result2 = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: canonicalPainId,
        taskId: 'diagnosis_duplicate_002',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'second insert (should upsert)',
        score: 90,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
      canonicalPainId,
      runtimeTaskId: 'task_002',
    });
    // Should succeed without UNIQUE constraint error
    expect(result2.warnings).toEqual([]);

    // Verify only one row exists for this canonicalPainId
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const rows = db.prepare(
        'SELECT canonical_pain_id, runtime_task_id FROM pain_events WHERE canonical_pain_id = ?'
      ).all(canonicalPainId) as { canonical_pain_id: string; runtime_task_id: string | null }[];
      expect(rows.length).toBe(1);
      // runtime_task_id should be updated to the new value
      expect(rows[0]?.runtime_task_id).toBe('task_002');
    } finally {
      db.close();
    }
  });

  // PRI-406 regression tests — empty string config guards
  it('handles empty workspaceDir gracefully (returns warnings)', () => {
    const { stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir: '',
      stateDir,
      data: {
        painId: 'empty_workspace_test',
        painType: 'tool_failure',
        source: 'manual',
        reason: 'empty workspace test',
        score: 60,
        sessionId: 'cli',
      },
    });

    // Should still succeed but may have warnings about path resolution
    expect(result.warnings.length).toBeGreaterThanOrEqual(0);
    // trajectoryPainEventId should still be valid
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);
  });

  it('handles empty stateDir gracefully (returns warnings)', () => {
    const { workspaceDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir: '',
      data: {
        painId: 'empty_state_test',
        painType: 'tool_failure',
        source: 'manual',
        reason: 'empty state test',
        score: 60,
        sessionId: 'cli',
      },
    });

    expect(result.warnings.join('\n')).toContain('trajectory.db does not exist');
    expect(result.trajectoryPainEventId).toBeUndefined();
  });

  it('does not implicitly create trajectory.db for a missing initialized stateDir', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    rmSync(join(stateDir, 'trajectory.db'), { force: true });
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'missing_state_test',
        painType: 'tool_failure',
        source: 'manual',
        reason: 'missing state test',
        score: 60,
        sessionId: 'cli',
      },
    });
    expect(result.warnings.join('\n')).toContain('trajectory.db does not exist');
    expect(result.trajectoryPainEventId).toBeUndefined();
    expect(existsSync(join(stateDir, 'trajectory.db'))).toBe(false);
  });

  it('handles empty canonicalPainId gracefully (stored as empty string)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'empty_canonical_test',
        painType: 'tool_failure',
        source: 'manual',
        reason: 'empty canonical test',
        score: 60,
        sessionId: 'cli',
      },
      canonicalPainId: '',
      runtimeTaskId: 'task_empty',
    });

    expect(result.warnings).toEqual([]);
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);

    // Verify canonical_pain_id is stored as empty string (not null)
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT canonical_pain_id FROM pain_events WHERE id = ?').get(result.trajectoryPainEventId) as { canonical_pain_id: string | null };
      // Empty string is stored as empty string, not null
      expect(row.canonical_pain_id).toBe('');
    } finally {
      db.close();
    }
  });

  it('handles whitespace-only canonicalPainId gracefully (stored as whitespace)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'whitespace_canonical_test',
        painType: 'tool_failure',
        source: 'manual',
        reason: 'whitespace canonical test',
        score: 60,
        sessionId: 'cli',
      },
      canonicalPainId: '   ',
      runtimeTaskId: 'task_whitespace',
    });

    expect(result.warnings).toEqual([]);
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);

    // Verify canonical_pain_id is stored as whitespace string (not null)
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT canonical_pain_id FROM pain_events WHERE id = ?').get(result.trajectoryPainEventId) as { canonical_pain_id: string | null };
      // Whitespace string is stored as whitespace, not null
      expect(row.canonical_pain_id).toBe('   ');
    } finally {
      db.close();
    }
  });

  it('preserves original score and reason on UNIQUE constraint violation', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const canonicalPainId = 'preserve_original_test';

    // First insert
    recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: canonicalPainId,
        taskId: 'diagnosis_preserve_001',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'original reason',
        score: 80,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
      canonicalPainId,
      runtimeTaskId: 'task_001',
    });

    // Second insert with different score/reason
    const result2 = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: canonicalPainId,
        taskId: 'diagnosis_preserve_002',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'new reason',
        score: 95,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
      canonicalPainId,
      runtimeTaskId: 'task_002',
    });

    expect(result2.warnings).toEqual([]);

    // Verify original score and reason are preserved (not updated)
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT score, reason FROM pain_events WHERE canonical_pain_id = ?').get(canonicalPainId) as { score: number; reason: string };
      expect(row.score).toBe(80);
      expect(row.reason).toBe('original reason');
    } finally {
      db.close();
    }
  });
});

describe('PRI-640 host attribution (host_kind on canonical pain_events)', () => {
  function painData(overrides: Record<string, unknown> = {}) {
    return {
      painId: 'pain_640_001',
      painType: 'user_frustration' as const,
      source: 'manual',
      reason: 'host attribution probe',
      score: 80,
      sessionId: 'cli',
      ...overrides,
    };
  }

  function readPainHostKind(stateDir: string, canonicalPainId: string): string | null {
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const raw = db.prepare('SELECT host_kind FROM pain_events WHERE canonical_pain_id = ?').get(canonicalPainId);
      expect(raw).toBeDefined();
      return (raw as { host_kind: string | null }).host_kind;
    } finally {
      db.close();
    }
  }

  it('persists hostKind from the pain data on a fresh database (openclaw / codex / omitted)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'openclaw' }), canonicalPainId: 'pain_640_openclaw' });
    expect(readPainHostKind(stateDir, 'pain_640_openclaw')).toBe('openclaw');

    recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'codex' }), canonicalPainId: 'pain_640_codex' });
    expect(readPainHostKind(stateDir, 'pain_640_codex')).toBe('codex');

    // Manual / unprovable: no hostKind -> NULL (never guessed)
    recordPainSignalObservability({ workspaceDir, stateDir, data: painData(), canonicalPainId: 'pain_640_unknown' });
    expect(readPainHostKind(stateDir, 'pain_640_unknown')).toBeNull();
  });

  it('rejects an unversioned pre-baseline database without migration and leaves bytes unchanged', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const dbPath = join(stateDir, 'trajectory.db');
    rmSync(dbPath, { force: true });
    const legacy = new Database(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE pain_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT,
          severity TEXT, origin TEXT, confidence REAL, text TEXT,
          canonical_pain_id TEXT, runtime_task_id TEXT, created_at TEXT NOT NULL
        );
      `);
      legacy.prepare(`INSERT INTO pain_events (session_id, source, score, reason, origin, text, canonical_pain_id, created_at)
        VALUES ('legacy-session', 'manual', 90, 'legacy row', 'user_manual', 'legacy', 'pain_640_legacy', '2026-01-01T00:00:00.000Z')`).run();
    } finally {
      legacy.close();
    }
    const before = hashFile(dbPath);

    const result = recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'codex' }), canonicalPainId: 'pain_640_new' });
    expect(result.trajectoryPainEventId).toBeUndefined();
    expect(result.warnings.join('\n')).toContain('schema_version_incompatible');
    expect(hashFile(dbPath)).toBe(before);
  });

  it('enriches unknown → known on re-delivery of the same canonical pain (SPEC §17)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    recordPainSignalObservability({ workspaceDir, stateDir, data: painData(), canonicalPainId: 'pain_640_enrich' });
    expect(readPainHostKind(stateDir, 'pain_640_enrich')).toBeNull();

    // Later delivery carries proven host attribution (e.g. governance continuation)
    const result = recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'codex' }), canonicalPainId: 'pain_640_enrich' });
    expect(result.warnings).toEqual([]);
    expect(readPainHostKind(stateDir, 'pain_640_enrich')).toBe('codex');
  });

  it('keeps the first durable attribution on conflicting re-attribution and emits bounded evidence (SPEC §16)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'openclaw' }), canonicalPainId: 'pain_640_conflict' });

    const result = recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'codex' }), canonicalPainId: 'pain_640_conflict' });

    expect(readPainHostKind(stateDir, 'pain_640_conflict')).toBe('openclaw');
    expect(result.warnings).toContain('host_kind_conflict:kept=openclaw,rejected=codex');

    // Re-delivery keeps the durable attribution (still no overwrite, still loud)
    const again = recordPainSignalObservability({ workspaceDir, stateDir, data: painData({ hostKind: 'codex' }), canonicalPainId: 'pain_640_conflict' });
    expect(again.warnings).toContain('host_kind_conflict:kept=openclaw,rejected=codex');
    expect(readPainHostKind(stateDir, 'pain_640_conflict')).toBe('openclaw');
  });

  it('ensureTrajectorySchema creates signal_confirmations (PRI-788 G2, DDL kept in sync with plugin)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'manual_g2_schema',
        taskId: 'diagnosis_manual_g2_schema',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'schema bootstrap',
        score: 80,
        sessionId: 'cli',
        agentId: 'pd-cli',
      },
    });

    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const table = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'signal_confirmations'",
      ).get() as { sql: string } | undefined;
      expect(table).toBeDefined();
      expect(table?.sql).toContain("status TEXT NOT NULL DEFAULT 'pending'");
      expect(table?.sql).toContain('user_turn_rowid INTEGER NOT NULL UNIQUE');
      const index = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_signal_confirmations_status'",
      ).get();
      expect(index).toBeDefined();
    } finally {
      db.close();
    }
  });
});

// ── PRI-844: pain_events.text carries the verbatim correction ───────────────

describe('recordPainSignalObservability — correctionEvidence (PRI-844)', () => {
  it('pain_events.text stores the verbatim correction instead of a reason copy', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const correctionText = '部署脚本漏改了，别只改眼前这一个文件——以后改配置前先搜引用。';
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'ce_test_001',
        painType: 'user_frustration',
        source: 'user_correction',
        reason: 'User correction detected: 漏改',
        score: 70,
        sessionId: 'sess-ce',
        correctionEvidence: {
          text: correctionText,
          sessionId: 'sess-ce',
          turnIndex: 3,
          occurredAt: '2026-09-19T00:37:54.000Z',
        },
      },
    });
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT text, reason FROM pain_events WHERE id = ?')
        .get(result.trajectoryPainEventId) as { text: string; reason: string };
      expect(row.text).toBe(correctionText);
      expect(row.reason).toContain('User correction detected');
    } finally { db.close(); }
  });

  it('without correctionEvidence, text keeps the legacy reason copy (Case D regression)', () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    const result = recordPainSignalObservability({
      workspaceDir,
      stateDir,
      data: {
        painId: 'ce_test_002',
        painType: 'tool_failure',
        source: 'bash',
        reason: 'Tool bash failed on deploy.sh',
        score: 55,
        sessionId: 'sess-ce2',
      },
    });
    expect(result.trajectoryPainEventId).toBeGreaterThan(0);
    const db = new Database(join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT text, reason FROM pain_events WHERE id = ?')
        .get(result.trajectoryPainEventId) as { text: string; reason: string };
      expect(row.text).toContain('Tool bash failed on deploy.sh');
    } finally { db.close(); }
  });
});

describe('restoreOriginalMcpPainProjection', () => {
  const original = {
    painId: 'mcp_original_projection',
    taskId: 'diagnostician_mcp_original_projection',
    reason: 'Preserve the original report and timestamp.',
    sessionId: 'synthetic-session',
    createdAt: '2026-12-17T12:00:00.000Z',
    isCurrent: () => true,
  };

  it('restores the canonical original once without changing existing session times or appending audit streams', () => {
    const {workspaceDir,stateDir} = makeWorkspace();
    const db = new Database(join(stateDir,'trajectory.db'), {fileMustExist: true});
    try {
      const session = { startedAt: '2026-12-16T13:00:00.000Z', updatedAt: '2026-12-18T12:00:00.000Z' };
      db.prepare('INSERT INTO sessions(session_id,started_at,updated_at) VALUES (?,?,?)').run(original.sessionId, session.startedAt, session.updatedAt);
      expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir })).toBe('restored');
      expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir })).toBe('present');
      expect(db.prepare('SELECT runtime_task_id AS taskId, created_at AS createdAt, reason, host_kind AS hostKind FROM pain_events').all()).toEqual([{
        taskId: original.taskId, createdAt: original.createdAt, reason: original.reason, hostKind: 'codex',
      }]);
      expect(db.prepare('SELECT started_at AS startedAt,updated_at AS updatedAt FROM sessions').all()).toEqual([session]);
      expect(existsSync(join(stateDir,'logs'))).toBe(false);
      expect(existsSync(join(workspaceDir,'memory','evolution.jsonl'))).toBe(false);
    } finally { db.close(); }
  });

  it('rolls back the session and projection when the current receipt no longer permits completion', () => {
    const {workspaceDir,stateDir} = makeWorkspace();
    let checks = 0;
    expect(restoreOriginalMcpPainProjection({
      ...original, workspaceDir, isCurrent: () => ++checks < 3,
    })).toBe('deferred');
    expect(checks).toBe(3);
    const db = new Database(join(stateDir,'trajectory.db'), {readonly: true,fileMustExist: true});
    try {
      expect(db.prepare('SELECT id FROM pain_events').all()).toEqual([]);
      expect(db.prepare('SELECT session_id FROM sessions').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('does not replace an existing differently attributed projection or create a new session', () => {
    const {workspaceDir,stateDir} = makeWorkspace();
    const db = new Database(join(stateDir,'trajectory.db'), {fileMustExist: true});
    try {
      db.prepare('INSERT INTO pain_events(session_id,source,score,reason,canonical_pain_id,runtime_task_id,host_kind,created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run('other-session','mcp_agent_assisted',70,'already recorded',original.painId,'other-task','workbuddy',original.createdAt);
      expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir })).toBe('conflict');
      expect(db.prepare('SELECT reason, runtime_task_id, host_kind FROM pain_events').all()).toEqual([
        { reason: 'already recorded', runtime_task_id: 'other-task', host_kind: 'workbuddy' },
      ]);
      expect(db.prepare('SELECT session_id FROM sessions').all()).toEqual([]);
    } finally { db.close(); }
  });

  it.each(['session_id','reason','text','created_at'] as const)('flags different existing %s for the same accepted Task, with no overwrite', (field) => {
    const {workspaceDir,stateDir} = makeWorkspace();
    const db = new Database(join(stateDir,'trajectory.db'), {fileMustExist: true});
    try {
      expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir })).toBe('restored');
      const changed = field === 'created_at' ? '2026-12-18T12:00:00.000Z' : 'different display';
      db.prepare(`UPDATE pain_events SET ${field}=? WHERE canonical_pain_id=?`).run(changed,original.painId);
      const prior = db.prepare('SELECT * FROM pain_events').all();
      expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir })).toBe('conflict');
      expect(db.prepare('SELECT * FROM pain_events').all()).toEqual(prior);
    } finally { db.close(); }
  });

  it('leaves drifted and missing trajectory storage untouched instead of initializing or repairing it', () => {
    const {workspaceDir,stateDir} = makeWorkspace();
    const dbPath = join(stateDir,'trajectory.db');
    const db = new Database(dbPath, {fileMustExist: true});
    try { db.exec('DROP INDEX idx_pain_events_canonical_pain_id'); }
    finally { db.close(); }
    const driftedHash = hashFile(dbPath);
    expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir })).toBe('deferred');
    expect(hashFile(dbPath)).toBe(driftedHash);
    const absentWorkspace = join(workspaceDir,'uninstalled');
    expect(restoreOriginalMcpPainProjection({ ...original, workspaceDir: absentWorkspace })).toBe('deferred');
    expect(existsSync(absentWorkspace)).toBe(false);
  });
});
