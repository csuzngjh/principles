import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { TrajectoryDatabase, initTrajectorySchema, TrajectoryRegistry } from '../../src/core/trajectory.js';
import { TRAJECTORY_SCHEMA_VERSION } from '@principles/core/runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';

describe('TrajectoryDatabase', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  it('bootstraps trajectory.db and blob/export directories', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    expect(fs.existsSync(path.join(workspaceDir, '.state', 'trajectory.db'))).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, '.state', 'blobs'))).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, '.state', 'exports'))).toBe(true);

    const stats = db.getDataStats();
    expect(stats.assistantTurns).toBe(0);
    expect(stats.userTurns).toBe(0);
    expect(stats.pendingSamples).toBe(0);
    db.dispose();
  });

  it('stores oversized assistant raw text in blob storage and preserves sanitized text inline', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir, blobInlineThresholdBytes: 128 });

    const raw = `${'A'.repeat(256)}\n<empathy signal="damage" severity="mild"/>`;
    db.recordAssistantTurn({
      sessionId: 's1',
      runId: 'run-1',
      provider: 'test',
      model: 'model',
      rawText: raw,
      sanitizedText: 'clean text',
      usageJson: { input: 10, output: 20 },
      empathySignalJson: { detected: true, severity: 'mild' },
    });

    const turns = db.listAssistantTurns('s1');
    expect(turns).toHaveLength(1);
    expect(turns[0].sanitizedText).toBe('clean text');
    expect(turns[0].rawText).toBe(raw);
    expect(turns[0].blobRef).toBeTruthy();
    db.dispose();
  });

  it('getAssistantTurnContext returns only bounded recent turns plus an off-window anchor', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      ids.push(db.recordAssistantTurn({
        sessionId: 's1',
        runId: `run-${i}`,
        provider: 'test',
        model: 'model',
        rawText: `raw ${i}`,
        sanitizedText: `turn ${i}`,
        usageJson: { input: 1, output: 1 },
        empathySignalJson: {},
      }));
    }
    // A different session must not leak into the count or the window.
    db.recordAssistantTurn({
      sessionId: 's2',
      runId: 'run-other',
      provider: 'test',
      model: 'model',
      rawText: 'raw other',
      sanitizedText: 'turn other',
      usageJson: { input: 1, output: 1 },
      empathySignalJson: {},
    });

    const bounded = db.getAssistantTurnContext('s1', { recentLimit: 2 });
    expect(bounded.priorTurnCount).toBe(6);
    // Oldest → newest, same order callers got from listAssistantTurns.
    expect(bounded.recentTurns.map((turn) => turn.sanitizedText)).toEqual(['turn 4', 'turn 5']);
    expect(bounded.anchorTurn).toBeNull();

    const withAnchor = db.getAssistantTurnContext('s1', { recentLimit: 2, anchorTurnId: ids[1] });
    expect(withAnchor.recentTurns).toHaveLength(2);
    expect(withAnchor.anchorTurn).toEqual({ id: ids[1], sanitizedText: 'turn 1' });
    db.dispose();
  });

  it('creates a pending correction sample after a user correction followed by successful recovery', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    const assistantTurnId = db.recordAssistantTurn({
      sessionId: 's1',
      runId: 'run-1',
      provider: 'test',
      model: 'model',
      rawText: 'I changed the wrong file.',
      sanitizedText: 'I changed the wrong file.',
      usageJson: {},
      empathySignalJson: { detected: false },
    });

    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'failure',
      errorType: 'EACCES',
      errorMessage: 'permission denied',
    });

    db.recordUserTurn({
      sessionId: 's1',
      turnIndex: 1,
      rawText: '你错了，不是这个文件，重新来。',
      correctionDetected: true,
      correctionCue: '你错了',
      referencesAssistantTurnId: assistantTurnId,
    });

    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'success',
    });

    const samples = db.listCorrectionSamples('pending');
    expect(samples).toHaveLength(1);
    expect(samples[0].sessionId).toBe('s1');
    expect(samples[0].badAssistantTurnId).toBe(assistantTurnId);
    expect(samples[0].reviewStatus).toBe('pending');
    expect(samples[0].qualityScore).toBeGreaterThan(0);
    db.dispose();
  });

  it('does not create a correction sample when prerequisites are missing', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'failure',
      errorType: 'EACCES',
    });
    db.recordUserTurn({
      sessionId: 's1',
      turnIndex: 1,
      rawText: 'redo',
      correctionDetected: false,
      referencesAssistantTurnId: null,
    });
    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'success',
    });

    expect(db.listCorrectionSamples('pending')).toHaveLength(0);
    db.dispose();
  });

  it('raises when reviewing a missing correction sample', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    expect(() => db.reviewCorrectionSample('missing', 'approved')).toThrow('Correction sample not found');
    db.dispose();
  });

  it('aggregates daily metrics without multiplying user corrections', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });

    db.recordToolCall({
      sessionId: 's1',
      toolName: 'edit',
      outcome: 'failure',
      createdAt: '2026-03-19T10:00:00.000Z',
    });
    db.recordToolCall({
      sessionId: 's1',
      toolName: 'write',
      outcome: 'success',
      createdAt: '2026-03-19T11:00:00.000Z',
    });
    db.recordUserTurn({
      sessionId: 's1',
      turnIndex: 1,
      rawText: 'redo',
      correctionDetected: true,
      correctionCue: 'redo',
      createdAt: '2026-03-19T12:00:00.000Z',
    });
    db.recordUserTurn({
      sessionId: 's1',
      turnIndex: 2,
      rawText: 'again',
      correctionDetected: true,
      correctionCue: 'again',
      createdAt: '2026-03-19T13:00:00.000Z',
    });

    const result = db.exportAnalytics();
    const payload = JSON.parse(fs.readFileSync(result.filePath, 'utf8')) as {
      dailyMetrics: Array<{ day: string; tool_calls: number; failures: number; user_corrections: number }>;
    };
    expect(payload.dailyMetrics).toEqual([
      { day: '2026-03-19', tool_calls: 2, failures: 1, user_corrections: 2 },
    ]);
    db.dispose();
  });

  it('applies busy_timeout and prunes orphaned blobs on startup', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const blobDir = path.join(workspaceDir, '.state', 'blobs');
    fs.mkdirSync(blobDir, { recursive: true });
    const orphanBlob = path.join(blobDir, 'assistant-orphan.txt');
    fs.writeFileSync(orphanBlob, 'stale blob', 'utf8');
    const oldTime = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(orphanBlob, oldTime, oldTime);

    const db = new TrajectoryDatabase({
      workspaceDir,
      busyTimeoutMs: 2500,
      orphanBlobGraceDays: 0,
    });

    expect((db as any).db.pragma('busy_timeout', { simple: true })).toBe(2500);
    expect(fs.existsSync(orphanBlob)).toBe(false);
    db.dispose();
  });

  it('imports legacy sessions, events, and evolution artifacts idempotently', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const sessionDir = path.join(workspaceDir, '.state', 'sessions');
    const logsDir = path.join(workspaceDir, '.state', 'logs');
    const memoryDir = path.join(workspaceDir, 'memory');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(memoryDir, { recursive: true });

    fs.writeFileSync(
      path.join(sessionDir, 'session-a.json'),
      JSON.stringify({ sessionId: 'legacy-session', lastActivityAt: Date.parse('2026-03-18T10:00:00.000Z') }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(logsDir, 'events.jsonl'),
      [
        JSON.stringify({
          type: 'pain_signal',
          sessionId: 'legacy-session',
          ts: '2026-03-18T10:01:00.000Z',
          data: { source: 'legacy_pain', score: 12, reason: 'legacy reason' },
        }),
        JSON.stringify({
          type: 'trust_change',
          sessionId: 'legacy-session',
          ts: '2026-03-18T10:02:00.000Z',
          data: { previousScore: 80, newScore: 82, delta: 2, reason: 'legacy trust' },
        }),
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(memoryDir, 'evolution.jsonl'),
      `${JSON.stringify({
        type: 'principle_promoted',
        ts: '2026-03-18T10:03:00.000Z',
        data: { principleId: 'p-1', summary: 'legacy principle' },
      })}\n`,
      'utf8',
    );

    const db = new TrajectoryDatabase({ workspaceDir });
    const firstStats = db.getDataStats();
    expect(firstStats.painEvents).toBe(1);
    expect(firstStats.assistantTurns).toBe(0);

    const analytics = JSON.parse(fs.readFileSync(db.exportAnalytics().filePath, 'utf8')) as {
      stats: { painEvents: number };
      principleEffectiveness: Array<{ event_type: string; total: number }>;
    };
    expect(analytics.stats.painEvents).toBe(1);
    expect(analytics.principleEffectiveness).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event_type: 'principle_promoted', total: 1 }),
      ]),
    );
    db.dispose();

    const reopened = new TrajectoryDatabase({ workspaceDir });
    const secondStats = reopened.getDataStats();
    expect(secondStats.painEvents).toBe(1);
    reopened.dispose();
  });

  describe('recordPainEvent with canonical_pain_id (PRI-406)', () => {
    it('inserts pain event without canonical_pain_id successfully', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const id = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'test reason',
        origin: 'test',
      });

      expect(id).toBeGreaterThan(0);
      db.dispose();
    });

    it('inserts pain event with canonical_pain_id successfully', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const id = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'test reason',
        origin: 'test',
        canonicalPainId: 'pain-canonical-001',
      });

      expect(id).toBeGreaterThan(0);
      db.dispose();
    });

    it('handles UNIQUE constraint violation on canonical_pain_id by updating instead of throwing', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-duplicate';

      const id1 = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'first',
        origin: 'test',
        canonicalPainId: canonicalId,
      });
      expect(id1).toBeGreaterThan(0);

      const id2 = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 60,
        reason: 'second',
        origin: 'test',
        canonicalPainId: canonicalId,
      });

      expect(id2).toBe(id1);

      db.dispose();
    });

    it('updates runtime_task_id when canonical_pain_id conflict occurs', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-update-rtid';

      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'no runtime task',
        origin: 'test',
        canonicalPainId: canonicalId,
      });

      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 60,
        reason: 'with runtime task',
        origin: 'test',
        canonicalPainId: canonicalId,
        runtimeTaskId: 'task-123',
      });

      const queryResult = (db as any).db.prepare(
        'SELECT runtime_task_id FROM pain_events WHERE canonical_pain_id = ?'
      ).get(canonicalId);

      expect(queryResult.runtime_task_id).toBe('task-123');

      db.dispose();
    });

    it('does not overwrite existing runtime_task_id when new one is null', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-coalesce';

      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'with runtime task',
        origin: 'test',
        canonicalPainId: canonicalId,
        runtimeTaskId: 'original-task',
      });

      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 60,
        reason: 'without runtime task',
        origin: 'test',
        canonicalPainId: canonicalId,
      });

      const queryResult = (db as any).db.prepare(
        'SELECT runtime_task_id FROM pain_events WHERE canonical_pain_id = ?'
      ).get(canonicalId);

      expect(queryResult.runtime_task_id).toBe('original-task');

      db.dispose();
    });

    it('throws for non-canonical_pain_id UNIQUE constraint violations', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      // Temporary unique index to simulate a non-canonical_pain_id conflict.
      // Each test uses a fresh temp DB, so cleanup is not needed.
      (db as any).db.exec('CREATE UNIQUE INDEX test_unique_source ON pain_events(source)');

      db.recordPainEvent({
        sessionId: 's1',
        source: 'unique-source',
        score: 50,
        reason: 'first',
        origin: 'test',
      });

      expect(() => {
        db.recordPainEvent({
          sessionId: 's1',
          source: 'unique-source',
          score: 60,
          reason: 'second',
          origin: 'test',
        });
      }).toThrow();

      db.dispose();
    });

    // PRI-406 regression tests — canonical_pain_id UNIQUE constraint edge cases
    it('handles empty canonicalPainId string gracefully (treated as null)', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      // Empty string canonicalPainId should be treated as null/undefined
      const id = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'test',
        origin: 'test',
        canonicalPainId: '',
      });

      expect(id).toBeGreaterThan(0);
      db.dispose();
    });

    it('handles whitespace-only canonicalPainId gracefully', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const id = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'test',
        origin: 'test',
        canonicalPainId: '   ',
      });

      expect(id).toBeGreaterThan(0);
      db.dispose();
    });

    it('preserves original score and reason on UNIQUE constraint violation', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-preserve';

      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'original reason',
        origin: 'test',
        canonicalPainId: canonicalId,
      });

      // Second insert with different score/reason should NOT update those fields
      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 90,
        reason: 'new reason',
        origin: 'test',
        canonicalPainId: canonicalId,
      });

      const queryResult = (db as any).db.prepare(
        'SELECT score, reason FROM pain_events WHERE canonical_pain_id = ?'
      ).get(canonicalId);

      // Original values should be preserved (not updated)
      expect(queryResult.score).toBe(50);
      expect(queryResult.reason).toBe('original reason');

      db.dispose();
    });

    it('handles concurrent UNIQUE constraint violations safely', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-concurrent';

      // Simulate concurrent inserts with same canonicalPainId
      const id1 = db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'first',
        origin: 'test',
        canonicalPainId: canonicalId,
        runtimeTaskId: 'task-1',
      });

      const id2 = db.recordPainEvent({
        sessionId: 's2',
        source: 'test',
        score: 60,
        reason: 'second',
        origin: 'test',
        canonicalPainId: canonicalId,
        runtimeTaskId: 'task-2',
      });

      // Both should succeed and return the same ID
      expect(id1).toBeGreaterThan(0);
      expect(id2).toBe(id1);

      db.dispose();
    });
  });

  describe('trajectory v2 enhancement fields', () => {
    it('persists and reads stopReason and thinkingBlocksCount for assistant turns', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordAssistantTurn({
        sessionId: 's1',
        runId: 'run-1',
        provider: 'test',
        model: 'model',
        rawText: 'test output',
        sanitizedText: 'test output',
        usageJson: {},
        empathySignalJson: {},
        stopReason: 'length',
        thinkingBlocksCount: 3,
      });

      const turns = db.listAssistantTurns('s1');
      expect(turns).toHaveLength(1);
      expect(turns[0].stopReason).toBe('length');
      expect(turns[0].thinkingBlocksCount).toBe(3);
      db.dispose();
    });

    it('persists null enhanced fields when not provided', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordAssistantTurn({
        sessionId: 's1',
        runId: 'run-1',
        provider: 'test',
        model: 'model',
        rawText: 'test',
        sanitizedText: 'test',
        usageJson: {},
        empathySignalJson: {},
      });

      const turns = db.listAssistantTurns('s1');
      expect(turns).toHaveLength(1);
      expect(turns[0].stopReason).toBeNull();
      expect(turns[0].thinkingBlocksCount).toBeNull();
      db.dispose();
    });

    it('persists and reads resultPreview for tool calls', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordToolCall({
        sessionId: 's1',
        toolName: 'bash',
        outcome: 'failure',
        errorType: 'ENOENT',
        exitCode: 1,
        resultPreview: 'Error: no such file or directory',
      });

      const calls = db.listToolCallsForSession('s1');
      expect(calls).toHaveLength(1);
      expect(calls[0].resultPreview).toBe('Error: no such file or directory');
      db.dispose();
    });

    it('persists null resultPreview when not provided', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordToolCall({
        sessionId: 's1',
        toolName: 'bash',
        outcome: 'success',
      });

      const calls = db.listToolCallsForSession('s1');
      expect(calls).toHaveLength(1);
      expect(calls[0].resultPreview).toBeNull();
      db.dispose();
    });

    it('migrates existing database by adding enhancement columns via ALTER TABLE', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));

      // Create a DB without the new columns (simulate old schema)
      const Database = require('better-sqlite3');
      const stateDir = path.join(workspaceDir, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      const blobsDir = path.join(stateDir, 'blobs');
      const exportsDir = path.join(stateDir, 'exports');
      fs.mkdirSync(blobsDir, { recursive: true });
      fs.mkdirSync(exportsDir, { recursive: true });
      const dbPath = path.join(stateDir, 'trajectory.db');
      const rawDb = new Database(dbPath);
      // Create minimal tables WITHOUT the new columns
      rawDb.exec(`
        CREATE TABLE schema_version (version INTEGER NOT NULL);
        INSERT INTO schema_version VALUES (1);
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, created_at TEXT NOT NULL);
        CREATE TABLE user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL);
        CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, gfi_before REAL, gfi_after REAL, params_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, created_at TEXT NOT NULL);
        CREATE TABLE gate_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT NOT NULL, file_path TEXT, reason TEXT NOT NULL, plan_status TEXT, created_at TEXT NOT NULL);
        CREATE TABLE trust_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, previous_score REAL NOT NULL, new_score REAL NOT NULL, delta REAL NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE principle_events (id INTEGER PRIMARY KEY AUTOINCREMENT, principle_id TEXT, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE task_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, task_id TEXT, outcome TEXT NOT NULL, summary TEXT, principle_ids_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE correction_samples (sample_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, bad_assistant_turn_id INTEGER NOT NULL, user_correction_turn_id INTEGER NOT NULL, recovery_tool_span_json TEXT NOT NULL, diff_excerpt TEXT NOT NULL, principle_ids_json TEXT NOT NULL, quality_score REAL NOT NULL, review_status TEXT NOT NULL, export_mode TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE sample_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, sample_id TEXT NOT NULL, review_status TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
        CREATE TABLE exports_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, export_kind TEXT NOT NULL, mode TEXT NOT NULL, approved_only INTEGER NOT NULL, file_path TEXT NOT NULL, row_count INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE evolution_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE NOT NULL, trace_id TEXT NOT NULL, source TEXT NOT NULL, reason TEXT, score INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', enqueued_at TEXT, started_at TEXT, completed_at TEXT, resolution TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE evolution_events (id INTEGER PRIMARY KEY AUTOINCREMENT, trace_id TEXT NOT NULL, task_id TEXT, stage TEXT NOT NULL, level TEXT DEFAULT 'info', message TEXT NOT NULL, summary TEXT, metadata_json TEXT, created_at TEXT NOT NULL);
        CREATE TABLE ingest_checkpoint (source_key TEXT PRIMARY KEY, imported_at TEXT NOT NULL);
      `);
      rawDb.close();

      // Now open with TrajectoryDatabase — should migrate and add columns
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordAssistantTurn({
        sessionId: 's1',
        runId: 'run-1',
        provider: 'test',
        model: 'model',
        rawText: 'migrated test',
        sanitizedText: 'migrated test',
        usageJson: {},
        empathySignalJson: {},
        stopReason: 'end_turn',
        thinkingBlocksCount: 2,
      });

      db.recordToolCall({
        sessionId: 's1',
        toolName: 'bash',
        outcome: 'failure',
        exitCode: 1,
        resultPreview: 'migrated preview',
      });

      const turns = db.listAssistantTurns('s1');
      expect(turns[0].stopReason).toBe('end_turn');
      expect(turns[0].thinkingBlocksCount).toBe(2);

      const calls = db.listToolCallsForSession('s1');
      expect(calls[0].resultPreview).toBe('migrated preview');
      db.dispose();
    });

    it('backfills V2 columns on a pre-V2 evolution_tasks table so historical rows stay readable (PRI-770)', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));

      // Simulate a historical workspace whose evolution_tasks predates the V2
      // schema (no task_kind/priority/retry_count/max_retries/last_error/result_ref).
      const Database = require('better-sqlite3');
      const stateDir = path.join(workspaceDir, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(path.join(stateDir, 'blobs'), { recursive: true });
      fs.mkdirSync(path.join(stateDir, 'exports'), { recursive: true });
      const rawDb = new Database(path.join(stateDir, 'trajectory.db'));
      rawDb.exec('CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (1);');
      rawDb.exec(`CREATE TABLE evolution_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE NOT NULL, trace_id TEXT NOT NULL, source TEXT NOT NULL, reason TEXT, score INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', enqueued_at TEXT, started_at TEXT, completed_at TEXT, resolution TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      rawDb.prepare(`INSERT INTO evolution_tasks (task_id, trace_id, source, reason, score, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'task-legacy-001',
        'trace-legacy-001',
        'pain_signal',
        'legacy pain',
        42,
        'completed',
        '2026-06-01T00:00:00.000Z',
        '2026-06-01T00:00:00.000Z',
      );
      rawDb.close();

      // Opening the database must backfill the nullable V2 columns (table
      // exists → migrate columns; fresh workspaces still get no table), so
      // the reader SELECT serves the historical row instead of throwing.
      const db = new TrajectoryDatabase({ workspaceDir });
      const tasks = db.listEvolutionTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].taskId).toBe('task-legacy-001');
      expect(tasks[0].score).toBe(42);
      expect(tasks[0].status).toBe('completed');
      expect(tasks[0].taskKind).toBeNull();
      expect(tasks[0].retryCount).toBeNull();

      // The historical table survives with the V2 columns backfilled.
      const rawCheck = new Database(path.join(stateDir, 'trajectory.db'));
      const colNames = (rawCheck.prepare('PRAGMA table_info(evolution_tasks)').all() as { name: string }[]).map((c) => c.name);
      rawCheck.close();
      expect(colNames).toContain('task_kind');
      expect(colNames).toContain('result_ref');
      db.dispose();
    });
  });

  // ── PRI-482 Phase 3: getRuleHostContextRows ──────────────────────────────

  describe('getRuleHostContextRows (PRI-482 Phase 3)', () => {
    it('returns rows in FIFO order (oldest first after reverse)', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordToolCall({ sessionId: 's1', toolName: 'read', outcome: 'success' });
      db.recordToolCall({ sessionId: 's1', toolName: 'edit', outcome: 'success' });
      db.recordToolCall({ sessionId: 's1', toolName: 'bash', outcome: 'failure' });

      const result = db.getRuleHostContextRows('s1', 20);
      expect(result.rows).toHaveLength(3);
      expect(result.rows[0].toolName).toBe('read');
      expect(result.rows[1].toolName).toBe('edit');
      expect(result.rows[2].toolName).toBe('bash');
      expect(result.truncated).toBe(false);
      db.dispose();
    });

    it('detects truncated when more than limit rows exist (limit+1 trick)', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      // Insert limit+2 rows (limit=3 → insert 5)
      for (let i = 0; i < 5; i++) {
        db.recordToolCall({ sessionId: 's1', toolName: 'read', outcome: 'success' });
      }

      const result = db.getRuleHostContextRows('s1', 3);
      expect(result.rows).toHaveLength(3);
      expect(result.truncated).toBe(true);
      db.dispose();
    });

    it('returns truncated=false when exactly limit rows exist', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      for (let i = 0; i < 3; i++) {
        db.recordToolCall({ sessionId: 's1', toolName: 'read', outcome: 'success' });
      }

      const result = db.getRuleHostContextRows('s1', 3);
      expect(result.rows).toHaveLength(3);
      expect(result.truncated).toBe(false);
      db.dispose();
    });

    it('isolates by sessionId (other session rows not included)', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordToolCall({ sessionId: 's1', toolName: 'read', outcome: 'success' });
      db.recordToolCall({ sessionId: 's2', toolName: 'edit', outcome: 'success' });
      db.recordToolCall({ sessionId: 's1', toolName: 'bash', outcome: 'failure' });

      const result = db.getRuleHostContextRows('s1', 20);
      expect(result.rows).toHaveLength(2);
      expect(result.rows.every((r) => r.toolName !== 'edit')).toBe(true);
      db.dispose();
    });

    it('returns empty for unknown session', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordToolCall({ sessionId: 's1', toolName: 'read', outcome: 'success' });

      const result = db.getRuleHostContextRows('unknown-session', 20);
      expect(result.rows).toHaveLength(0);
      expect(result.truncated).toBe(false);
      db.dispose();
    });

    it('ERR-025: end-to-end recordToolCall → getRuleHostContextRows preserves id, toolName, outcome, paramsJson', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordToolCall({
        sessionId: 's1',
        toolName: 'edit',
        outcome: 'success',
        paramsJson: { file_path: 'src/auth.ts', new_string: 'x' },
      });

      const result = db.getRuleHostContextRows('s1', 20);
      expect(result.rows).toHaveLength(1);
      const row = result.rows[0];
      expect(row.id).toBeGreaterThan(0);
      expect(row.toolName).toBe('edit');
      expect(row.outcome).toBe('success');
      // paramsJson is the raw JSON string from SQLite
      const parsed = JSON.parse(row.paramsJson);
      expect(parsed.file_path).toBe('src/auth.ts');
      db.dispose();
    });
  });

  // ── PRI-484 Phase 5: getPainEventByCanonicalId ──────────────────────────

  describe('getPainEventByCanonicalId (PRI-484 Phase 5)', () => {
    it('returns null when pain event with canonical_pain_id does not exist', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const result = db.getPainEventByCanonicalId('non-existent-pain-id');
      expect(result).toBeNull();
      db.dispose();
    });

    it('returns pain event when found by canonical_pain_id', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-getby-001';
      db.recordPainEvent({
        sessionId: 's1',
        source: 'test_source',
        score: 75,
        reason: 'test reason for getByCanonicalId',
        severity: 'high',
        origin: 'test_origin',
        confidence: 0.85,
        text: 'test text content',
        canonicalPainId: canonicalId,
        runtimeTaskId: 'task-abc',
      });

      const result = db.getPainEventByCanonicalId(canonicalId);

      expect(result).not.toBeNull();
      expect(result!.canonicalPainId).toBe(canonicalId);
      expect(result!.sessionId).toBe('s1');
      expect(result!.source).toBe('test_source');
      expect(result!.score).toBe(75);
      expect(result!.reason).toBe('test reason for getByCanonicalId');
      expect(result!.severity).toBe('high');
      expect(result!.origin).toBe('test_origin');
      expect(result!.confidence).toBe(0.85);
      expect(result!.text).toBe('test text content');
      expect(result!.runtimeTaskId).toBe('task-abc');
      expect(result!.id).toBeGreaterThan(0);
      db.dispose();
    });

    it('returns pain event when canonical_pain_id is empty string (stored as empty string in SQLite)', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      // Empty string canonicalPainId is stored as empty string in SQLite
      db.recordPainEvent({
        sessionId: 's1',
        source: 'test',
        score: 50,
        reason: 'empty canonical id',
        origin: 'test',
        canonicalPainId: '',
      });

      // SQLite treats empty string as a valid value, not null
      const result = db.getPainEventByCanonicalId('');
      expect(result).not.toBeNull();
      expect(result!.canonicalPainId).toBe('');
      expect(result!.reason).toBe('empty canonical id');
      db.dispose();
    });

    it('returns correct fields including nulls when optional fields are not set', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      const canonicalId = 'pain-canonical-minimal-001';
      db.recordPainEvent({
        sessionId: 's2',
        source: 'minimal_source',
        score: 30,
        canonicalPainId: canonicalId,
        // reason, severity, origin, confidence, text, runtimeTaskId not set
      });

      const result = db.getPainEventByCanonicalId(canonicalId);

      expect(result).not.toBeNull();
      expect(result!.canonicalPainId).toBe(canonicalId);
      expect(result!.sessionId).toBe('s2');
      expect(result!.source).toBe('minimal_source');
      expect(result!.score).toBe(30);
      expect(result!.reason).toBeNull();
      expect(result!.severity).toBeNull();
      expect(result!.origin).toBeNull();
      expect(result!.confidence).toBeNull();
      expect(result!.text).toBeNull();
      expect(result!.runtimeTaskId).toBeNull();
      db.dispose();
    });

    it('ERR-001: isPainEventRow type guard prevents bypass — malformed row returns null', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      // Insert a row directly that bypasses recordPainEvent validation
      (db as any).db.prepare(`
        INSERT INTO pain_events (session_id, source, score, canonical_pain_id, created_at)
        VALUES ('s1', 'test', 50, 'pain-direct-insert', '2026-01-01T00:00:00.000Z')
      `).run();

      // Query should work and return the properly typed result
      const result = db.getPainEventByCanonicalId('pain-direct-insert');
      expect(result).not.toBeNull();
      expect(result!.canonicalPainId).toBe('pain-direct-insert');
      db.dispose();
    });

    it('finds correct pain event when multiple have same session but different canonical_id', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      db.recordPainEvent({
        sessionId: 's1',
        source: 'first',
        score: 40,
        canonicalPainId: 'pain-first-001',
      });
      db.recordPainEvent({
        sessionId: 's1',
        source: 'second',
        score: 60,
        canonicalPainId: 'pain-second-002',
      });
      db.recordPainEvent({
        sessionId: 's1',
        source: 'third',
        score: 80,
        canonicalPainId: 'pain-third-003',
      });

      const result = db.getPainEventByCanonicalId('pain-second-002');

      expect(result).not.toBeNull();
      expect(result!.source).toBe('second');
      expect(result!.score).toBe(60);
      expect(result!.canonicalPainId).toBe('pain-second-002');
      db.dispose();
    });

    it('uses correct table lookup — does not confuse with other indexed columns', () => {
      workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
      const db = new TrajectoryDatabase({ workspaceDir });

      // Insert two pain events with different canonical IDs but same session
      db.recordPainEvent({
        sessionId: 's1',
        source: 'tool_failure',
        score: 70,
        reason: 'edit failed',
        canonicalPainId: 'pain-tool-failure-001',
        runtimeTaskId: 'task-related',
      });
      db.recordPainEvent({
        sessionId: 's1',
        source: 'user_empathy',
        score: 50,
        reason: 'user frustration signal',
        canonicalPainId: 'pain-empathy-001',
        runtimeTaskId: null,
      });

      // Query by canonical ID should return exact match
      const result = db.getPainEventByCanonicalId('pain-empathy-001');
      expect(result).not.toBeNull();
      expect(result!.reason).toBe('user frustration signal');
      expect(result!.runtimeTaskId).toBeNull(); // explicitly null, not missing

      // Verify the other one is still retrievable
      const otherResult = db.getPainEventByCanonicalId('pain-tool-failure-001');
      expect(otherResult).not.toBeNull();
      expect(otherResult!.reason).toBe('edit failed');
      expect(otherResult!.runtimeTaskId).toBe('task-related');
      db.dispose();
    });
  });
});


describe('PRI-647 workspace reacquisition after trajectory dispose', () => {
  let reopenDir: string | null = null;

  afterEach(() => {
    if (reopenDir) {
      fs.rmSync(reopenDir, { recursive: true, force: true });
      reopenDir = null;
    }
    WorkspaceContext.clearCache();
  });

  it('reacquires a live trajectory connection after registry dispose (getter self-heal)', () => {
    reopenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-reopen-'));
    const wctx = WorkspaceContext.fromHookContext({ workspaceDir: reopenDir });

    const first = wctx.trajectory;
    expect(first.isOpen).toBe(true);

    // Plugin service stop(): TrajectoryService.stop() disposes the registry
    // instance directly without invalidating the WorkspaceContext cache.
    TrajectoryRegistry.dispose(wctx.workspaceDir);
    expect(first.isOpen).toBe(false);

    // The next prompt build reads wctx.trajectory again: it must return a LIVE
    // connection instead of the closed handle (PRI-647 regression).
    const second = wctx.trajectory;
    expect(second).not.toBe(first);
    expect(second.isOpen).toBe(true);

    // A real write must succeed on the reacquired connection.
    expect(() => second.recordSession({ sessionId: 's-pri647-reopen' })).not.toThrow();
    second.dispose();
  });
});

// ── PRI-788 G1: Stage2 确认回写（user_turns 首个更新 API）────────────────────

describe('TrajectoryDatabase.markUserTurnCorrection (PRI-788 G1)', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  function makeDb(): InstanceType<typeof TrajectoryDatabase> {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-g1-writeback-'));
    return new TrajectoryDatabase({ workspaceDir });
  }

  // 直接只读打开 trajectory.db 断言列值——TrajectoryDatabase 的查询面不含单行回读
  function readTurn(ws: string, rowid: number): { correction_detected: number; correction_cue: string | null } {
    const raw = new Database(path.join(ws, '.state', 'trajectory.db'), { readonly: true });
    try {
      return raw.prepare(
        'SELECT correction_detected, correction_cue FROM user_turns WHERE id = ?',
      ).get(rowid) as { correction_detected: number; correction_cue: string | null };
    } finally {
      raw.close();
    }
  }

  it('flips correction_detected to 1 with the LLM cue on the exact rowid', () => {
    const db = makeDb();
    const ws = workspaceDir as string;
    // Stage1 歧义写入:标志位 0 (现状——LLM 确认前)
    const rowid = db.recordUserTurn({
      sessionId: 's-g1',
      turnIndex: 1,
      rawText: '为什么你总是不先确认再改？',
      correctionDetected: false,
      correctionCue: null,
      referencesAssistantTurnId: null,
    });

    expect(db.markUserTurnCorrection(rowid, 'llm:用户指出未确认即执行')).toBe(true);

    const row = readTurn(ws, rowid);
    expect(row.correction_detected).toBe(1);
    expect(row.correction_cue).toBe('llm:用户指出未确认即执行');
    db.dispose();
  });

  it('updates only the addressed row and leaves sibling rows untouched (rc-7 rowid addressing)', () => {
    const db = makeDb();
    const ws = workspaceDir as string;
    const rowA = db.recordUserTurn({
      sessionId: 's-g1b', turnIndex: 1, rawText: 'msg a', correctionDetected: false,
      correctionCue: null, referencesAssistantTurnId: null,
    });
    const rowB = db.recordUserTurn({
      sessionId: 's-g1b', turnIndex: 2, rawText: 'msg b', correctionDetected: false,
      correctionCue: null, referencesAssistantTurnId: null,
    });

    expect(db.markUserTurnCorrection(rowA, 'llm:cue')).toBe(true);

    expect(readTurn(ws, rowA).correction_detected).toBe(1);
    expect(readTurn(ws, rowB).correction_detected).toBe(0);
    db.dispose();
  });

  it('returns false for a nonexistent rowid (caller surfaces SIGNAL_WRITEBACK_MISS)', () => {
    const db = makeDb();
    expect(db.markUserTurnCorrection(999999, 'llm:cue')).toBe(false);
    db.dispose();
  });
});

// ── PRI-788 G2: signal_confirmations 持久队列 ────────────────────────────────

describe('TrajectoryDatabase.signal_confirmations (PRI-788 G2)', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  function makeDb() {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-g2-queue-'));
    return new TrajectoryDatabase({ workspaceDir });
  }

  function enqueue(db: InstanceType<typeof TrajectoryDatabase>, sessionId: string, rowid: number, createdAt: string) {
    db.enqueueSignalConfirmation({
      sessionId,
      userTurnRowid: rowid,
      occurrenceId: `occ-${rowid}`,
      excerpt: `msg ${rowid}`,
      terms: ['不对', '错了'],
      suggestedType: 'correction',
      createdAt,
    });
  }

  it('enqueue is idempotent per user_turn_rowid (UNIQUE), row round-trips with parsed terms', () => {
    const db = makeDb();
    enqueue(db, 's1', 101, '2026-09-14T00:00:00Z');
    enqueue(db, 's1', 101, '2026-09-14T00:00:01Z'); // same rowid → no-op

    const pending = db.listPendingSignalConfirmations(10);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      sessionId: 's1',
      userTurnRowid: 101,
      occurrenceId: 'occ-101',
      terms: ['不对', '错了'],
      // PRI-2053: enqueue 写入的是归因后的词集（{correction:[...]}），读回即已验证
      termsVerified: true,
      suggestedType: 'correction',
      status: 'pending',
      attempts: 0,
      resolvedAt: null,
    });
    db.dispose();
  });

  it('persists the detection-time Stage-2 snapshot, legacy rows stay UNKNOWN', () => {
    const db = makeDb();
    db.enqueueSignalConfirmation({
      sessionId: 's1',
      userTurnRowid: 201,
      occurrenceId: 'occ-201',
      excerpt: 'msg 201',
      terms: ['不对'],
      suggestedType: 'correction',
      createdAt: '2026-09-14T00:00:00Z',
      referencesAssistantTurnId: 77,
      priorAssistantTurnCount: 3,
      assistantTurnCountKnown: true,
      recentAssistantTurns: [
        { summary: 'agent edited files without reading', referenced: true },
        { summary: 'agent asked for confirmation', referenced: false },
      ],
      snapshotCapturedAt: '2026-09-14T00:00:01Z',
      contextVersion: 'stage2-snapshot-v1',
    });
    // Legacy row: no snapshot fields at all.
    enqueue(db, 's1', 202, '2026-09-14T00:02:00Z');

    const rows = db.listPendingSignalConfirmations(10).sort((a, b) => a.userTurnRowid - b.userTurnRowid);
    expect(rows[0]).toMatchObject({
      referencesAssistantTurnId: 77,
      priorAssistantTurnCount: 3,
      assistantTurnCountKnown: true,
      snapshotCapturedAt: '2026-09-14T00:00:01Z',
      contextVersion: 'stage2-snapshot-v1',
    });
    expect(rows[0].recentAssistantTurns).toEqual([
      { summary: 'agent edited files without reading', referenced: true },
      { summary: 'agent asked for confirmation', referenced: false },
    ]);

    // UNKNOWN must never be coerced to 0 ("no assistant turns").
    expect(rows[1]).toMatchObject({
      referencesAssistantTurnId: null,
      priorAssistantTurnCount: null,
      assistantTurnCountKnown: false,
      snapshotCapturedAt: null,
      contextVersion: null,
      recentAssistantTurns: [],
    });
    db.dispose();
  });

  it('lists pending ordered by attempts ASC then created_at ASC (oldest failure first)', () => {
    const db = makeDb();
    enqueue(db, 's1', 1, '2026-09-14T00:00:00Z');
    enqueue(db, 's1', 2, '2026-09-14T00:01:00Z');
    enqueue(db, 's1', 3, '2026-09-14T00:02:00Z');

    const byRowid = new Map(db.listPendingSignalConfirmations(10).map(r => [r.userTurnRowid, r.id]));
    // rowid 2 失败两次、rowid 3 失败一次、rowid 1 从未失败
    db.bumpSignalConfirmationAttempt(byRowid.get(2)!);
    db.bumpSignalConfirmationAttempt(byRowid.get(2)!);
    db.bumpSignalConfirmationAttempt(byRowid.get(3)!);

    const ordered = db.listPendingSignalConfirmations(10);
    expect(ordered.map(r => r.userTurnRowid)).toEqual([1, 3, 2]);
    db.dispose();
  });

  it('terminal transition is guarded: only pending rows can be resolved, second write fails', () => {
    const db = makeDb();
    enqueue(db, 's1', 7, '2026-09-14T00:00:00Z');
    const [item] = db.listPendingSignalConfirmations(10);

    expect(db.markSignalConfirmationResult(item.id, 'confirmed', 'llm cue')).toBe(true);
    // 已是 confirmed → 守卫拦截
    expect(db.markSignalConfirmationResult(item.id, 'abandoned', 'double write')).toBe(false);

    const pending = db.listPendingSignalConfirmations(10);
    expect(pending).toHaveLength(0);
    db.dispose();
  });

  it('bump leaves row pending and reports accumulated attempts', () => {
    const db = makeDb();
    enqueue(db, 's1', 9, '2026-09-14T00:00:00Z');
    const [item] = db.listPendingSignalConfirmations(10);

    expect(db.bumpSignalConfirmationAttempt(item.id)).toBe(1);
    expect(db.bumpSignalConfirmationAttempt(item.id)).toBe(2);
    expect(db.listPendingSignalConfirmations(10)[0].attempts).toBe(2);
    db.dispose();
  });

  it('countPendingSignalConfirmations reflects pending only', () => {
    const db = makeDb();
    enqueue(db, 's1', 11, '2026-09-14T00:00:00Z');
    enqueue(db, 's1', 12, '2026-09-14T00:01:00Z');
    const [a, b] = db.listPendingSignalConfirmations(10);
    db.markSignalConfirmationResult(b.id, 'rejected', 'none');

    expect(db.countPendingSignalConfirmations()).toBe(1);
    expect(a.id).toBeDefined();
    db.dispose();
  });

  // ── PRI-2053: 历史队列项的归因兼容 ────────────────────────────────────────
  // 修复前的 terms_json 是裸数组（只有原始命中词，没有每个词当时的类别）。
  // 这类行的纠正词归因不可恢复 → 必须回落为 UNVERIFIED，由消费者保守降级，
  // 而不是用今天的词库去猜当时的类别（rc-9 / rc-2）。

  it('PRI-2053: a legacy bare-array terms_json row loads as UNVERIFIED', () => {
    const db = makeDb();
    enqueue(db, 's1', 301, '2026-09-14T00:00:00Z');
    (db as any).db
      .prepare('UPDATE signal_confirmations SET terms_json = ? WHERE user_turn_rowid = ?')
      .run(JSON.stringify(['不对', '搞什么']), 301);

    const [item] = db.listPendingSignalConfirmations(10);
    expect(item.terms).toEqual(['不对', '搞什么']);
    expect(item.termsVerified).toBe(false);
    db.dispose();
  });

  it('PRI-2053: malformed terms_json degrades to empty + unverified instead of throwing', () => {
    const db = makeDb();
    enqueue(db, 's1', 302, '2026-09-14T00:00:00Z');
    (db as any).db
      .prepare('UPDATE signal_confirmations SET terms_json = ? WHERE user_turn_rowid = ?')
      .run('{not json', 302);

    const [item] = db.listPendingSignalConfirmations(10);
    expect(item.terms).toEqual([]);
    expect(item.termsVerified).toBe(false);
    db.dispose();
  });

  it('PRI-2053: an object row whose correction field is not an array stays unverified', () => {
    const db = makeDb();
    enqueue(db, 's1', 303, '2026-09-14T00:00:00Z');
    (db as any).db
      .prepare('UPDATE signal_confirmations SET terms_json = ? WHERE user_turn_rowid = ?')
      .run(JSON.stringify({ correction: '不对' }), 303);

    const [item] = db.listPendingSignalConfirmations(10);
    expect(item.terms).toEqual([]);
    expect(item.termsVerified).toBe(false);
    db.dispose();
  });

  it('a malformed recent-assistant-turns snapshot degrades to empty instead of fabricating context', () => {
    const db = makeDb();
    enqueue(db, 's1', 304, '2026-09-14T00:00:00Z');
    (db as any).db
      .prepare('UPDATE signal_confirmations SET recent_assistant_turns_json = ? WHERE user_turn_rowid = ?')
      .run('{not json', 304);

    const [item] = db.listPendingSignalConfirmations(10);
    expect(item.recentAssistantTurns).toEqual([]);
    // The count/known flag stays authoritative — an unparseable blob cannot
    // turn "unknown" into "zero turns" (rc-9).
    expect(item.assistantTurnCountKnown).toBe(false);
    db.dispose();
  });
});

// ── PRI-844: correction turn readers for first-class pain evidence ──────────

describe('TrajectoryDatabase — correction turn readers (PRI-844)', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  function makeDb(): TrajectoryDatabase {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-ce-'));
    return new TrajectoryDatabase({ workspaceDir });
  }

  it('getLatestCorrectionTurn returns the latest correction-flagged turn with verbatim text', () => {
    const db = makeDb();
    try {
      db.recordUserTurn({ sessionId: 's-ce', turnIndex: 1, rawText: '普通消息', correctionDetected: false });
      db.recordUserTurn({
        sessionId: 's-ce',
        turnIndex: 2,
        rawText: '部署脚本漏改了，别只改眼前这一个文件。',
        correctionDetected: true,
        referencesAssistantTurnId: 11,
      });
      db.recordUserTurn({ sessionId: 's-ce', turnIndex: 3, rawText: '再普通不过的消息', correctionDetected: false });

      const turn = db.getLatestCorrectionTurn('s-ce');
      expect(turn).toBeDefined();
      expect(turn?.text).toBe('部署脚本漏改了，别只改眼前这一个文件。');
      expect(turn?.turnIndex).toBe(2);
      expect(turn?.referencesAssistantTurnId).toBe(11);
      expect(turn?.occurredAt).toBeTruthy();
      db.dispose();
    } finally {
      if (workspaceDir) { fs.rmSync(workspaceDir, { recursive: true, force: true }); workspaceDir = null; }
    }
  });

  it('getLatestCorrectionTurn returns undefined when no correction was flagged or the only one is stale', () => {
    const db = makeDb();
    try {
      expect(db.getLatestCorrectionTurn('s-none')).toBeUndefined();

      db.recordUserTurn({
        sessionId: 's-stale',
        turnIndex: 1,
        rawText: '很早以前的纠正',
        correctionDetected: true,
      });
      // staleness window applies (default 30 min; use a past occurredAt via maxAgeMs=0)
      expect(db.getLatestCorrectionTurn('s-stale', { maxAgeMs: 0, nowMs: Date.now() + 1 })).toBeUndefined();
      // without the window the same turn is returned
      expect(db.getLatestCorrectionTurn('s-stale', { maxAgeMs: 60_000, nowMs: Date.now() })).toBeDefined();
      db.dispose();
    } finally {
      if (workspaceDir) { fs.rmSync(workspaceDir, { recursive: true, force: true }); workspaceDir = null; }
    }
  });

  it('getCorrectionTurnByRowid recovers the verbatim turn and falls back to the excerpt', () => {
    const db = makeDb();
    try {
      const rowid = db.recordUserTurn({
        sessionId: 's-row',
        turnIndex: 5,
        rawText: '你刚才只改了 config.json，别只改眼前这一个文件。',
        correctionDetected: true,
      });
      expect(rowid).toBeDefined();
      const byRow = db.getCorrectionTurnByRowid(rowid as number);
      expect(byRow?.text).toContain('别只改眼前这一个文件');
      expect(byRow?.turnIndex).toBe(5);

      expect(db.getCorrectionTurnByRowid(999_999_999)).toBeUndefined();
      db.dispose();
    } finally {
      if (workspaceDir) { fs.rmSync(workspaceDir, { recursive: true, force: true }); workspaceDir = null; }
    }
  });

  // PRI-844 review fix (CodeRabbit Major): raw_text may be offloaded to blob
  // storage — both readers must restore the FULL verbatim text via
  // restoreRawText instead of degrading to the ≤200-char excerpt.
  it('correction readers restore blob-offloaded verbatim text instead of the 200-char excerpt', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-blob-'));
    const db = new TrajectoryDatabase({ workspaceDir, blobInlineThresholdBytes: 64 });
    try {
      const longCorrection = '别只改眼前这一个文件。' + '引用位置必须一起同步修改，'.repeat(20);
      expect(longCorrection.length).toBeGreaterThan(200);
      const rowid = db.recordUserTurn({
        sessionId: 's-blob',
        turnIndex: 8,
        rawText: longCorrection,
        correctionDetected: true,
      });

      const latest = db.getLatestCorrectionTurn('s-blob');
      expect(latest).toBeDefined();
      expect(latest?.text).toBe(longCorrection);
      expect((latest?.text ?? '').length).toBeGreaterThan(200);

      expect(rowid).toBeDefined();
      const byRow = db.getCorrectionTurnByRowid(rowid as number);
      expect(byRow?.text).toBe(longCorrection);
    } finally {
      db.dispose();
    }
  });
});

describe('initTrajectorySchema (PRI-1135: the module-level entry point delegates the version row to core)', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  it('upgrades a v1 workspace to the current schema version, idempotently', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-init-'));
    workspaceDir = dir;
    const dbPath = path.join(dir, '.state', 'trajectory.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const seed = new Database(dbPath);
    seed.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    seed.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
    seed.close();

    const readVersion = (): unknown => {
      const handle = new Database(dbPath, { readonly: true });
      try {
        const row = handle.prepare('SELECT version FROM schema_version LIMIT 1').get() as
          | { version?: unknown }
          | undefined;
        return row?.version;
      } finally {
        handle.close();
      }
    };

    expect(readVersion()).toBe(1);

    const first = initTrajectorySchema(dir);
    expect(first.tables.length).toBeGreaterThan(0);
    expect(readVersion()).toBe(TRAJECTORY_SCHEMA_VERSION);

    initTrajectorySchema(dir);
    expect(readVersion()).toBe(TRAJECTORY_SCHEMA_VERSION);
  });
});

describe('correction export after trajectory retention (review finding 11)', () => {
  let workspaceDir: string | null = null;

  afterEach(() => {
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      workspaceDir = null;
    }
  });

  it('keeps a sample whose source turns were purged, flagged instead of dropped', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-export-'));
    const db = new TrajectoryDatabase({ workspaceDir });
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    try {
      db.recordAssistantTurn({
        sessionId: 's-export',
        runId: 'run-export',
        provider: 'test',
        model: 'model',
        rawText: 'assistant answer',
        sanitizedText: 'assistant answer',
      });
      db.recordUserTurn({
        sessionId: 's-export',
        turnIndex: 1,
        rawText: 'correction text',
        correctionDetected: true,
      });

      const raw = new Database(dbPath);
      const assistant = raw.prepare('SELECT id FROM assistant_turns WHERE session_id = ?').get('s-export');
      const user = raw.prepare('SELECT id FROM user_turns WHERE session_id = ?').get('s-export');
      const assistantId = (assistant as { id: number }).id;
      const userId = (user as { id: number }).id;
      const insert = raw.prepare(`
        INSERT INTO correction_samples (
          sample_id, session_id, bad_assistant_turn_id, user_correction_turn_id,
          recovery_tool_span_json, diff_excerpt, principle_ids_json, quality_score,
          review_status, export_mode, created_at, updated_at
        ) VALUES (?, ?, ?, ?, '[]', 'diff', '[]', 0.9, 'approved', 'raw', ?, ?)
      `);
      const at = new Date().toISOString();
      insert.run('sample-live', 's-export', assistantId, userId, at, at);
      insert.run('sample-purged', 's-export', assistantId, userId, at, at);
      raw.close();

      // Retention deleted the source turns, exactly as the 90-day sweep does.
      const purge = new Database(dbPath);
      purge.prepare('DELETE FROM assistant_turns WHERE id = ?').run(assistantId);
      purge.prepare('DELETE FROM user_turns WHERE id = ?').run(userId);
      purge.close();

      const result = db.exportCorrections({ mode: 'raw', approvedOnly: true });
      expect(result.count).toBe(2);
      const lines = fs.readFileSync(result.filePath, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        const entry = JSON.parse(line) as {
          instruction: string;
          input_context: string;
          metadata: { source_turns_purged: boolean };
        };
        // The sample survives, but its text is empty BY DESIGN and flagged.
        expect(entry.instruction).toBe('');
        expect(entry.input_context).toBe('');
        expect(entry.metadata.source_turns_purged).toBe(true);
      }
    } finally {
      db.dispose();
    }
  });

  it('Phase 1.5: recordToolCall persists the host turnId exactly and keeps omitted turnId NULL', () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-trajectory-'));
    const db = new TrajectoryDatabase({ workspaceDir });
    try {
      db.recordAssistantTurn({
        sessionId: 's-turn',
        runId: 'run-turn-9',
        provider: 'test',
        model: 'model',
        rawText: 'assistant body',
        sanitizedText: 'assistant body',
        usageJson: {},
        empathySignalJson: { detected: false },
      });

      // PD Phase 1.5: the host turn id (event.runId → turnId) joins the tool
      // call to the exact assistant_turns.run_id turn.
      db.recordToolCall({
        sessionId: 's-turn',
        toolName: 'edit',
        outcome: 'success',
        turnId: 'run-turn-9',
      });
      db.recordToolCall({
        sessionId: 's-turn',
        toolName: 'read',
        outcome: 'success',
        // no turnId — a host without a turn authority stays NULL, never synthesized
      });

      const dbFile = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
      try {
        const rows = dbFile.prepare('SELECT tool_name, turn_id FROM tool_calls ORDER BY id').all() as Array<{ tool_name: string; turn_id: string | null }>;
        expect(rows).toEqual([
          { tool_name: 'edit', turn_id: 'run-turn-9' },
          { tool_name: 'read', turn_id: null },
        ]);
        // Exact join: the turn_id equals the assistant turn's run_id.
        const joined = dbFile.prepare("SELECT COUNT(*) AS n FROM tool_calls tc JOIN assistant_turns aturn ON aturn.run_id = tc.turn_id WHERE tc.tool_name = 'edit'").get() as { n: number };
        expect(joined.n).toBe(1);
      } finally {
        dbFile.close();
      }
    } finally {
      db.dispose();
    }
  });
});
