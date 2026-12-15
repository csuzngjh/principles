/**
 * Production incident 2026-12-15 — waiting_for_receipt exit via exact
 * host-native target-turn derivation.
 *
 * The wedged production task had this exact shape: the receipt fallback could
 * not join a same-run target identity (the embedded runtime never registered
 * the correlation), so recovery.state stayed `waiting_for_receipt` while a
 * later evidence-recovery pass wrote the session binding and then early-
 * returned "nothing changed" on every subsequent pass. The exact join exists
 * in two first-party stores:
 *   - tool_calls.turn_id  == the submission RUN id;
 *   - transcript message.idempotencyKey == '<runId>:user' (host admission key).
 * These tests prove:
 *   1. a wedged task is re-derived to ready_for_diagnosis with
 *      verifiedHostSession.targetTurnId = user-turn-row:<rowid>, evidence
 *      backfilled in the same write, and the runId is never written into the
 *      targetTurnId field;
 *   2. the nothingChanged early return cannot skip a still-waiting task
 *      (the exact production trap: binding already written, evidence full);
 *   3. ambiguous/zero matches NEVER bind — the task stays waiting and the
 *      miss is persisted structurally (no silent middle state);
 *   4. a completed derivation is idempotent on rerun.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPainEvidenceRecovery } from '../src/conversation-ingestion/pain-evidence-recovery-runner.js';
import { findOpenclawTranscriptUserTurnByIdempotencyKey } from '../src/conversation-ingestion/openclaw-transcript-reader.js';
import { createRuntimeStateHandle } from '@principles/core/runtime';

const RUN_ID = 'run-abc-123';
const SESSION = 'sess-wedged';
const OWNER_TEXT = '为什么你没有使用项目要求的PR的模板，自己随意写了一套';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'pd-target-derivation-'));
}

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'pd-target-derivation-ws-'));
  mkdirSync(join(root, '.pd'), { recursive: true });
  mkdirSync(join(root, '.state'), { recursive: true });
  writeFileSync(join(root, '.state', 'conversation-ingestion-consent.json'), JSON.stringify({
    schemaVersion: '3',
    hosts: { openclaw: { decision: 'granted', disclosureVersion: 'v1', decidedAt: '2026-12-15T00:00:00Z', decidedVia: 'owner_directive', schemaVersion: '3' } },
  }));
  return root;
}

function createTrajectoryDb(path: string): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT, outcome TEXT, params_json TEXT, result_preview TEXT, created_at TEXT, tool_use_id TEXT, turn_id TEXT)`);
  db.close();
}

function userEventWithKey(text: string, ts: string, idempotencyKey: string): string {
  return JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: text, idempotencyKey } });
}

function createTranscriptDb(path: string, opts: { withAdmissionKey?: boolean } = {}): void {
  const db = new Database(path);
  db.exec(`CREATE TABLE transcript_events (
    session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
    event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
  const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
  insert.run(
    SESSION, 1,
    opts.withAdmissionKey === false
      ? JSON.stringify({ type: 'message', timestamp: '2026-12-15T05:23:24Z', message: { role: 'user', content: OWNER_TEXT } })
      : userEventWithKey(OWNER_TEXT, '2026-12-15T05:23:24Z', `${RUN_ID}:user`),
    null, 'user',
  );
  insert.run(SESSION, 2, JSON.stringify({ type: 'message', timestamp: '2026-12-15T05:24:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } }), null, 'assistant');
  db.close();
}

function seedTrajectory(workspaceDir: string, userTurnTexts: readonly (string | null)[]): number[] {
  const dbPath = join(workspaceDir, '.state', 'trajectory.db');
  createTrajectoryDb(dbPath);
  const db = new Database(dbPath);
  db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, result_preview, created_at, tool_use_id, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(SESSION, 'pd-recall__pd_submit_pain', 'success', '{}', 'pain-wedged receipt', '2026-12-15T05:27:12Z', 'call-1', RUN_ID);
  const insertUser = db.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)');
  const ids: number[] = [];
  userTurnTexts.forEach((text, index) => {
    const info = insertUser.run(SESSION, index, text, '2026-12-15T05:23:24Z');
    ids.push(Number(info.lastInsertRowid));
  });
  db.close();
  return ids;
}

/** The production wedged shape: session binding ALREADY written by a prior
 * recovery pass, evidence rows present, recovery still waiting_for_receipt. */
async function seedWedgedTask(workspaceDir: string): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
  try {
    await handle.stateManager.createTask({
      taskId: 'diagnosis_pain-wedged', taskKind: 'diagnostician', inputRef: 'pain-wedged',
      status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: JSON.stringify({
        sourcePainId: 'pain-wedged',
        provenance: 'host_context_bound',
        evidence: [],
        sessionIdHint: SESSION,
        hostKind: 'openclaw',
        painIngress: {
          version: 'v1',
          origin: { kind: 'agent_assisted', channel: 'mcp_agent_assisted' },
          correlation: { status: 'unbound', reason: 'missing_host_session' },
          verifiedHostSession: { status: 'verified', sessionId: SESSION },
          evidenceClass: { status: 'unavailable', reason: 'not_applicable_unbound' },
        },
        recovery: {
          schemaVersion: 1,
          state: 'waiting_for_receipt',
          reasonCode: 'target_turn_identity_unavailable',
          attemptCount: 1,
          lastCheckedAt: '2026-12-15T05:27:12.773Z',
        },
      }),
    });
  } finally {
    await handle.close();
  }
}

async function readTaskPayload(workspaceDir: string): Promise<Record<string, unknown>> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true });
  try {
    const task = await handle.stateManager.getTask('diagnosis_pain-wedged');
    return JSON.parse(task?.diagnosticJson ?? '{}') as Record<string, unknown>;
  } finally {
    await handle.close();
  }
}

describe('transcript admission-key lookup — long-session window (P1-A review finding)', () => {
  it('finds the admission key near the TAIL of a session with more user events than the scan window', () => {
    // Production shape (PR review 2026-12-15): real sessions hold 800-1600+
    // user events while the scan window defaults to 400. An admission key in
    // the recent tail must be found — newest-first, because recovery always
    // runs shortly after the submission, not the session start.
    const dir = makeTempDir();
    try {
      const transcriptDb = join(dir, 'transcript-long.db');
      const db = new Database(transcriptDb);
      db.exec(`CREATE TABLE transcript_events (
        session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
        event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
      const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
      // 450 filler user events FIRST, the admission key at the tail (seq 451)
      for (let seq = 1; seq <= 450; seq += 1) {
        insert.run(SESSION, seq, JSON.stringify({
          type: 'message', timestamp: '2026-12-15T05:00:00Z',
          message: { role: 'user', content: `filler owner message ${seq}`, idempotencyKey: `other-run-${seq}:user` },
        }), null, 'user');
      }
      insert.run(SESSION, 451, userEventWithKey(OWNER_TEXT, '2026-12-15T05:23:24Z', `${RUN_ID}:user`), null, 'user');
      db.close();

      const lookup = findOpenclawTranscriptUserTurnByIdempotencyKey({
        agentDbPath: transcriptDb, sessionId: SESSION, idempotencyKey: `${RUN_ID}:user`,
      });
      expect(lookup.status).toBe('found');
      if (lookup.status === 'found') {
        expect(lookup.seq).toBe(451);
        expect(lookup.text).toBe(OWNER_TEXT);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('waiting_for_receipt exit — exact host-native target-turn derivation', () => {
  it('derives user-turn-row target from the transcript admission key even when binding+evidence are already complete (the production trap)', async () => {
    const dir = makeTempDir();
    const workspaceDir = makeWorkspace();
    try {
      const [rowId] = seedTrajectory(workspaceDir, [OWNER_TEXT]);
      await seedWedgedTask(workspaceDir);
      const transcriptDb = join(dir, 'transcript.db');
      createTranscriptDb(transcriptDb);

      const outcome = await runPainEvidenceRecovery({
        workspaceDir, painId: 'pain-wedged', mode: 'execute',
        nowIso: '2026-12-15T06:00:00Z', openclawAgentDbs: [transcriptDb],
      });
      expect(outcome.status).toBe('recovered');

      const payload = await readTaskPayload(workspaceDir);
      const ingress = payload.painIngress as Record<string, unknown>;
      const verified = ingress.verifiedHostSession as Record<string, unknown>;
      expect(verified.targetTurnId).toBe(`user-turn-row:${rowId}`);
      // the runId must NEVER be written as a turn identity
      expect(payload.targetTurnId).toBeUndefined();
      expect(verified.targetTurnId).not.toBe(RUN_ID);
      const recovery = payload.recovery as Record<string, unknown>;
      expect(recovery.state).toBe('ready_for_diagnosis');
      expect(recovery.reasonCode).toBe('target_turn_recovered_from_host_transcript');
      expect(recovery.attemptCount).toBe(2);
      const evidence = payload.evidence as { sourceRef: string; note: string }[];
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.note).toBe(OWNER_TEXT);
      expect(evidence[0]?.sourceRef).toContain(`user-turn-row:${rowId}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('never binds an ambiguous repeated text — stays waiting with a structural unresolved record', async () => {
    const dir = makeTempDir();
    const workspaceDir = makeWorkspace();
    try {
      // The owner sent the same text twice — a text match is genuinely ambiguous.
      seedTrajectory(workspaceDir, [OWNER_TEXT, OWNER_TEXT]);
      await seedWedgedTask(workspaceDir);
      const transcriptDb = join(dir, 'transcript.db');
      createTranscriptDb(transcriptDb);

      const outcome = await runPainEvidenceRecovery({
        workspaceDir, painId: 'pain-wedged', mode: 'execute',
        nowIso: '2026-12-15T06:00:00Z', openclawAgentDbs: [transcriptDb],
      });
      expect(outcome.status).toBe('recovered');

      const payload = await readTaskPayload(workspaceDir);
      const recovery = payload.recovery as Record<string, unknown>;
      expect(recovery.state).toBe('waiting_for_receipt');
      const ingress = payload.painIngress as Record<string, unknown>;
      const verified = ingress.verifiedHostSession as Record<string, unknown>;
      expect(verified.targetTurnId).toBeUndefined();
      const evRecovery = payload.evidenceRecovery as Record<string, unknown>;
      const derivation = evRecovery.targetTurnDerivation as Record<string, unknown>;
      expect(derivation.status).toBe('unresolved');
      expect(derivation.reason).toBe('admitted_turn_text_not_unique');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('never binds when the host admission key is absent — unresolved miss is structural', async () => {
    const dir = makeTempDir();
    const workspaceDir = makeWorkspace();
    try {
      seedTrajectory(workspaceDir, [OWNER_TEXT]);
      await seedWedgedTask(workspaceDir);
      const transcriptDb = join(dir, 'transcript.db');
      createTranscriptDb(transcriptDb, { withAdmissionKey: false });

      await runPainEvidenceRecovery({
        workspaceDir, painId: 'pain-wedged', mode: 'execute',
        nowIso: '2026-12-15T06:00:00Z', openclawAgentDbs: [transcriptDb],
      });

      const payload = await readTaskPayload(workspaceDir);
      const recovery = payload.recovery as Record<string, unknown>;
      expect(recovery.state).toBe('waiting_for_receipt');
      const evRecovery = payload.evidenceRecovery as Record<string, unknown>;
      const derivation = evRecovery.targetTurnDerivation as Record<string, unknown>;
      expect(derivation.status).toBe('unresolved');
      expect(derivation.reason).toBe('host_admission_turn_not_found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('is idempotent: a rerun after successful derivation changes nothing and never reopens', async () => {
    const dir = makeTempDir();
    const workspaceDir = makeWorkspace();
    try {
      seedTrajectory(workspaceDir, [OWNER_TEXT]);
      await seedWedgedTask(workspaceDir);
      const transcriptDb = join(dir, 'transcript.db');
      createTranscriptDb(transcriptDb);

      const first = await runPainEvidenceRecovery({
        workspaceDir, painId: 'pain-wedged', mode: 'execute',
        nowIso: '2026-12-15T06:00:00Z', openclawAgentDbs: [transcriptDb],
      });
      expect(first.status).toBe('recovered');

      const second = await runPainEvidenceRecovery({
        workspaceDir, painId: 'pain-wedged', mode: 'execute',
        nowIso: '2026-12-15T07:00:00Z', openclawAgentDbs: [transcriptDb],
      });
      expect(second.status).toBe('recovered');
      if (second.status !== 'recovered') return;
      expect(second.alreadyRecovered).toBe(true);
      expect(second.reopened).toBe(false);

      const payload = await readTaskPayload(workspaceDir);
      const recovery = payload.recovery as Record<string, unknown>;
      expect(recovery.state).toBe('ready_for_diagnosis');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
