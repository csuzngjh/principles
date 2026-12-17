/** OpenClaw's ordinary evidence-recovery entry must never promote a
 * submission's native run/admission key to the independent action at issue.
 * Exact receipt/target recovery belongs to the canonical Core lane.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPainEvidenceRecovery, writeRecoveryAttempt } from '../src/conversation-ingestion/pain-evidence-recovery-runner.js';
import { findOpenclawTranscriptUserTurnByIdempotencyKey } from '../src/conversation-ingestion/openclaw-transcript-reader.js';
import { createRuntimeStateHandle } from '@principles/core/runtime';

const RUN_ID = 'run-abc-123';
const SESSION = 'sess-wedged';
const OWNER_TEXT = 'Please use the project template for the next pull request.';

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
async function seedWedgedTask(workspaceDir: string, options: { state?: string; reasonCode?: string; independentOwner?: boolean } = {}): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
  try {
    await handle.stateManager.createTask({
      taskId: 'diagnosis_pain-wedged', taskKind: 'diagnostician', inputRef: 'pain-wedged',
      status: options.state === 'ready_for_diagnosis' ? 'succeeded'
        : options.state === 'ambiguous_receipt' ? 'needs_human_review' : 'pending',
      attemptCount: 0, maxAttempts: 3,
      diagnosticJson: JSON.stringify({
        sourcePainId: 'pain-wedged',
        ...(options.independentOwner ? {
          workspaceDir, source: 'mcp_agent_assisted',
          anchor: { type: 'owner_expectation', ref: 'Use the agreed project template.' },
          reasonSummary: 'Use the agreed project template.',
        } : {}),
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
          state: options.state ?? 'waiting_for_receipt',
          reasonCode: options.reasonCode ?? 'target_turn_identity_unavailable',
          attemptCount: 1,
          lastCheckedAt: '2026-12-15T05:27:12.773Z',
        },
      }),
    });
  } finally {
    await handle.close();
  }
}

async function readTask(workspaceDir: string) {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true });
  try {
    return await handle.stateManager.getTask('diagnosis_pain-wedged');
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

describe('ordinary OpenClaw recovery delegates exact target evidence', () => {
  it.each([
    { name: 'unique admission text shows who submitted, not the action at issue', rows: [OWNER_TEXT] },
    { name: 'repeated transcript text', rows: [OWNER_TEXT, OWNER_TEXT] },
    { name: 'same text/time without a native admission key', rows: [OWNER_TEXT], withAdmissionKey: false },
    { name: 'already resolved recovery', rows: [null], state: 'ready_for_diagnosis', reasonCode: 'target_evidence_backfilled' },
    { name: 'durable identity disagreement', rows: [null], state: 'ambiguous_receipt', reasonCode: 'target_turn_identity_conflict' },
    { name: 'independent Owner statement', rows: [null], independentOwner: true },
  ])('does not rewrite $name (preview, execute, retry)', async (fixture) => {
    const dir = makeTempDir();
    const workspaceDir = makeWorkspace();
    try {
      seedTrajectory(workspaceDir, fixture.rows);
      await seedWedgedTask(workspaceDir, fixture);
      const transcriptDb = join(dir, 'transcript.db');
      createTranscriptDb(transcriptDb, { withAdmissionKey: fixture.withAdmissionKey });
      if (fixture.state) {
        writeRecoveryAttempt(workspaceDir, 'pain-wedged', {
          attempts: 2, terminalReason: null, lastAttemptAt: '2026-12-15T05:30:00Z', reopenPending: true,
        });
      }
      const before = await readTask(workspaceDir);
      const readAttemptBytes = () => !fixture.state ? null
        : readFileSync(join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'), 'utf8');
      const beforeAttemptBytes = readAttemptBytes();
      const snapshot = () => {
        const db = new Database(join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
        try {
          return {
            users: db.prepare('SELECT * FROM user_turns ORDER BY id').all(),
            assistants: db.prepare('SELECT * FROM assistant_turns ORDER BY id').all(),
          };
        } finally {
          db.close();
        }
      };
      const originalRows = snapshot();
      for (const mode of ['preview', 'execute', 'execute'] as const) {
        const outcome = await runPainEvidenceRecovery({
          workspaceDir, painId: 'pain-wedged', mode,
          nowIso: '2026-12-15T06:00:00Z', openclawAgentDbs: [transcriptDb],
        });
        expect(outcome).toMatchObject({ status: 'refused', reason: 'exact_target_recovery_only' });
        expect(await readTask(workspaceDir)).toEqual(before);
        expect(readAttemptBytes()).toBe(beforeAttemptBytes);
        expect(snapshot()).toEqual(originalRows);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
