/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 + §5.3 (WB-1).
 *
 * Drives the REAL built WorkBuddy hook entry (child process) against a REAL
 * governance workspace and a transcript written in the REAL WorkBuddy Desktop
 * 5.13 record format (captured read-only on 2026-12-28): every record carries
 * `_meta.baggage` with `codebuddy.session_id` /
 * `codebuddy.conversation_request_id` — the same ids the live UserPromptSubmit
 * hook announces as `session_id` / `generation_id`.
 *
 * The chain under test is the Owner's ordinary path:
 *   live correction (no evidence yet) → WAIT → Stop commits the turn → the SAME
 *   marker continues on the canonical observation identity → Stage-2 → one
 *   canonical Pain + one diagnosis task.
 *
 * No fabricated evidence: every row is produced by the production hook, the
 * production ingestion pipeline or the production admission state machine.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildWorkbuddyNativeTriggerKey,
  buildWorkbuddyNativeTriggerSessionPrefix,
  listGovernanceObservations,
  parseWorkbuddyNativeTriggerKey,
  readConversationIngestionConsent,
  readGovernanceAdmissionCounts,
  recordConversationIngestionConsent,
  resolveSharedCorrectionKeywordStoreForDetection,
  resumeAwaitingEvidenceAdmissions,
  runSourceRevocationSweep,
  runStage2CorrectionCycle,
  AWAITING_EVIDENCE_DEADLINE_MS,
  type SignalLlmClassifier,
} from '@principles/host-runtime';
import { ingestWorkbuddyConversation } from '../src/ingestion/ingestion.js';
import { runEntry } from './helpers/hook-runner.js';
import { cleanupTempDirs, fixturePayload, makeGovernance, makeHome, makeProjectDir, makeStateDb, makeTrajectory } from './helpers/workbench.js';
import { runWorkbuddyWorkspaceWorkerCycle, type WorkbuddyWorkerCycleResult } from '../src/worker/workspace-worker.js';

afterAll(cleanupTempDirs);

/** A real-shaped session uuid / 32-hex conversation request id (frozen host contract). */
const SESSION_ID = 'a1b2c3d4-1111-4222-8333-444455556666';
const GENERATION_ID = '01a130bb9b5c733996d17a9b5a775ac4';
const CORRECTION = '这是错的，应该先确认用户要求再改';
const HOST_CONTEXT = '<system-reminder data-role="user-context"><user_info>OS Version: win32</user_info></system-reminder>';

interface World { home: string; workspace: string; transcriptPath: string; live: Record<string, unknown>; stop: Record<string, unknown> }

function makeWorld(): World {
  const home = makeHome();
  const workspace = makeGovernance(home, { workbuddyFlag: true, readyRuntime: true });
  const configPath = path.join(workspace, '.pd', 'config.yaml');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { features: Record<string, unknown> };
  config.features.workbuddy_live_keyword_pain = { enabled: true, category: 'quiet' };
  config.features.workbuddy_conversation_ingestion = { enabled: true, category: 'quiet' };
  fs.writeFileSync(configPath, JSON.stringify(config));
  makeTrajectory(workspace);
  makeStateDb(workspace);
  const projectDir = makeProjectDir(home, 'wbwait');
  const projectRoot = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
  fs.mkdirSync(projectRoot, { recursive: true });
  const transcriptPath = path.join(projectRoot, `${SESSION_ID}.jsonl`);
  const live = fixturePayload('user-prompt-submit.json', {
    cwd: projectDir, session_id: SESSION_ID, transcript_path: transcriptPath,
    prompt: CORRECTION, is_internal_continuation: false, generation_id: GENERATION_ID,
  });
  const stop = { hook_event_name: 'Stop', session_id: SESSION_ID, transcript_path: transcriptPath, stop_hook_active: false, generation_id: GENERATION_ID };
  return { home, workspace, transcriptPath, live, stop };
}

/** REAL WorkBuddy record shape: flat record + `_meta.baggage` + `providerData`. */
function userRecord(args: { id: string; text: string; generationId?: string; startsNew?: boolean; at: number }): string {
  const generationId = args.generationId ?? GENERATION_ID;
  const baggage = [
    'buddyId=', 'buddyName=',
    `workbuddy.prompt_request_id=${generationId.slice(0, 16)}deadbeef`,
    `workbuddy.client_send_time=${args.at}`,
    `codebuddy.session_id=${SESSION_ID}`,
    'workbuddy.client_platform=win32',
    `codebuddy.conversation_request_id=${generationId}`,
    'x-agent-intent=',
  ].join(',');
  return JSON.stringify({
    id: args.id, timestamp: args.at, type: 'message', role: 'user', sessionId: SESSION_ID,
    content: [{ type: 'input_text', text: `${HOST_CONTEXT}\n<user_query>${args.text}</user_query>` }],
    providerData: { startsNewUserRequest: args.startsNew ?? true, agent: 'cli', conversationRequestId: generationId },
    _meta: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', baggage },
  });
}

function assistantRecord(id: string, at: number): string {
  return JSON.stringify({
    id, parentId: '00000000-0000-4000-8000-000000000001', timestamp: at, type: 'message', role: 'assistant', sessionId: SESSION_ID,
    status: 'completed', content: [{ type: 'output_text', text: '好的，我直接把接口改掉。' }],
    providerData: { messageId: 'msg-assistant-1', startsNewUserRequest: false, agent: 'cli', conversationRequestId: GENERATION_ID },
    _meta: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', baggage: `codebuddy.session_id=${SESSION_ID},codebuddy.conversation_request_id=${GENERATION_ID}` },
  });
}

function toolRecords(at: number): string[] {
  const meta = { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', baggage: `codebuddy.session_id=${SESSION_ID},codebuddy.conversation_request_id=${GENERATION_ID}` };
  return [
    JSON.stringify({ id: '00000000-0000-4000-8000-000000000002', parentId: '00000000-0000-4000-8000-000000000001', timestamp: at, type: 'function_call', callId: 'call_5306126c', name: 'Edit', arguments: '{"file_path":"a.ts"}', sessionId: SESSION_ID, providerData: { conversationRequestId: GENERATION_ID }, _meta: meta }),
    JSON.stringify({ id: '00000000-0000-4000-8000-000000000003', parentId: '00000000-0000-4000-8000-000000000002', timestamp: at + 1, type: 'function_call_result', callId: 'call_5306126c', name: 'Edit', status: 'success', output: 'ok', sessionId: SESSION_ID, providerData: { conversationRequestId: GENERATION_ID }, _meta: meta }),
  ];
}

/** One complete Owner turn: user record, assistant reply, tool call + result. */
function writeTurn(world: World, options: { userText?: string; at?: number } = {}): void {
  const at = options.at ?? Date.now();
  fs.writeFileSync(world.transcriptPath, [
    userRecord({ id: '00000000-0000-4000-8000-000000000001', text: options.userText ?? CORRECTION, at }),
    assistantRecord('00000000-0000-4000-8000-00000000000a', at + 1),
    ...toolRecords(at + 2),
  ].join('\n') + '\n');
}

function rows(workspace: string, sql: string): Record<string, unknown>[] {
  const db = new Database(path.join(workspace, '.state', 'trajectory.db'), { readonly: true });
  try { return db.prepare(sql).all() as Record<string, unknown>[]; } finally { db.close(); }
}

function count(workspace: string, table: string): number {
  const db = new Database(path.join(workspace, '.pd', 'state.db'), { readonly: true });
  try { return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n; } finally { db.close(); }
}

function listObservations(world: World) {
  const listed = listGovernanceObservations({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
  if (!listed.ok) throw new Error(`observations unreadable: ${listed.reason}`);
  return listed.observations;
}

function liveSubmit(world: World, overrides: Record<string, unknown> = {}): { status: number; stdout: string; stderr: string } {
  return runEntry(world.home, JSON.stringify({ ...world.live, ...overrides }), 'UserPromptSubmit');
}

/** The native trigger key of the rollout's user turn, or null when none is proven. */
function triggerOf(world: World): string | null | undefined {
  const listed = listGovernanceObservations({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
  if (!listed.ok) return undefined;
  return listed.observations.find((row) => row.kind === 'user_turn')?.nativeTriggerKey ?? null;
}

function stopHook(world: World): { status: number; stdout: string; stderr: string } {
  return runEntry(world.home, JSON.stringify(world.stop), 'Stop');
}

const correctionVerdict = async (): Promise<object> => ({ is_feedback: true, type: 'correction', confidence: 0.9, reason: 'stage2' });

describe('WB-1 · live correction → evidence wait → Stop proof → Stage-2 → one Pain, one task', () => {
  it('a live correction with no committed evidence WAITS (recoverable) instead of dying', () => {
    const world = makeWorld();
    const result = liveSubmit(world);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    const markers = rows(world.workspace, 'SELECT * FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    const marker = markers[0]!;
    expect(marker.decision).toBe('awaiting_evidence');
    expect(marker.reason).toBe('evidence_not_persisted');
    expect(marker.native_trigger_key).toBe(buildWorkbuddyNativeTriggerKey(SESSION_ID, GENERATION_ID));
    // The stored trigger parses back to exactly the host-announced ids (the
    // worker's catch-up locates the transcript by them); nothing else is one.
    expect(parseWorkbuddyNativeTriggerKey(String(marker.native_trigger_key))).toEqual({ sessionId: SESSION_ID, generationId: GENERATION_ID });
    for (const malformed of ['', 'workbuddy', '["codex","s","g"]', '["workbuddy","s"]', '["workbuddy","","g"]', '["workbuddy",1,2]']) {
      expect(parseWorkbuddyNativeTriggerKey(malformed), malformed).toBeNull();
    }
    // The Stop-hook wake-up prefix is every trigger key of the session minus
    // its generation, WITH the separator that closes the session element
    // (case- and whitespace-normalised like the key itself).
    const prefix = buildWorkbuddyNativeTriggerSessionPrefix(` ${SESSION_ID.toUpperCase()} `);
    const key = buildWorkbuddyNativeTriggerKey(SESSION_ID, GENERATION_ID);
    expect(key.startsWith(prefix)).toBe(true);
    expect(`${prefix}${JSON.stringify(GENERATION_ID)}]`).toBe(key);
    expect(prefix.endsWith('",')).toBe(true);
    // The prefix closes the session element: a session whose id merely STARTS
    // with this one is another session, and its waits are not woken by this Stop.
    expect(buildWorkbuddyNativeTriggerKey(`${SESSION_ID}-2`, GENERATION_ID).startsWith(prefix)).toBe(false);
    expect(buildWorkbuddyNativeTriggerSessionPrefix(`${SESSION_ID}-2`)).not.toBe(prefix);
    expect(marker.canonical_pain_id).toBeNull();
    expect(marker.diagnostician_task_id).toBeNull();
    // Necessary source references only — the trigger text is NOT stored (D6):
    // only derived cue identities/positions supplement the durable observation preview.
    expect(String(marker.task_payload_json)).not.toContain(CORRECTION);
    const deadline = Date.parse(String(marker.wait_deadline_at));
    expect(deadline - Date.parse(String(marker.created_at))).toBe(AWAITING_EVIDENCE_DEADLINE_MS);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(count(world.workspace, 'tasks')).toBe(0);
    // The health read model reports the wait as what it is: pending and bounded.
    const counts = readGovernanceAdmissionCounts({ workspaceDir: world.workspace });
    if (!counts.ok) throw new Error(counts.reason);
    expect(counts.counts).toMatchObject({
      admitted: 0, awaitingEvidence: 1,
      awaitingEvidenceOldestAt: String(marker.created_at),
      awaitingEvidenceNextCheckAt: new Date(String(marker.wait_next_check_at)).toISOString(),
    });
  });

  it('Stop commits the turn: the SAME marker continues on the canonical observation identity', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const before = rows(world.workspace, 'SELECT * FROM governance_signal_admissions')[0]!;

    writeTurn(world);
    const stop = stopHook(world);
    expect(stop.status).toBe(0);
    expect(stop.stdout).toBe('');
    expect(stop.stderr).toBe(''); // clean: ingestion + wait resolution are not degradations

    const after = rows(world.workspace, 'SELECT * FROM governance_signal_admissions');
    expect(after).toHaveLength(1);
    const marker = after[0]!;
    expect(marker.id).toBe(before.id); // converted in place, never a second marker
    expect(marker.created_at).toBe(before.created_at);
    expect(marker.decision).toBe('pending_llm_review');
    const canonicalKey = `wb|${SESSION_ID}|00000000-0000-4000-8000-000000000001`;
    expect(marker.logical_observation_key).toBe(canonicalKey);
    expect(marker.canonical_observation_key).toBe(canonicalKey);
    expect(marker.rollout_identity).toBe(SESSION_ID);
    expect(marker.root_session_id).toBe(SESSION_ID);
    expect(marker.native_trigger_key).toBe(buildWorkbuddyNativeTriggerKey(SESSION_ID, GENERATION_ID));
    // The durable observation itself carries the proven native mapping.
    const listed = listGovernanceObservations({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const user = listed.observations.find((row) => row.kind === 'user_turn');
    expect(user?.nativeTriggerKey).toBe(buildWorkbuddyNativeTriggerKey(SESSION_ID, GENERATION_ID));
    expect(user?.logicalKey).toBe(canonicalKey);
    expect(user?.hostTurnId).toBe('00000000-0000-4000-8000-000000000001');
    // Durable transcript position (the first record of the file starts at byte 0).
    expect(user?.sourceOrder).not.toBeNull();
    expect(user?.sourceOrdinal).not.toBeNull();
    // Assistant reply and the tool execution of the corrected turn are evidence too.
    expect(listed.observations.some((row) => row.kind === 'assistant_turn')).toBe(true);
    expect(listed.observations.some((row) => row.kind === 'tool_call' && row.completeness === 'complete')).toBe(true);
    // Still no Pain before review: a proven trigger is not an admitted correction.
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(count(world.workspace, 'tasks')).toBe(0);
    // The wait left the health counts the moment its evidence landed.
    const counts = readGovernanceAdmissionCounts({ workspaceDir: world.workspace });
    if (!counts.ok) throw new Error(counts.reason);
    expect(counts.counts.awaitingEvidence).toBe(0);
    expect(counts.counts.awaitingEvidenceNextCheckAt).toBeNull();
  });

  it('Stage-2 review admits exactly one canonical Pain with one diagnosis task; replays add nothing', async () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);

    const review = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: correctionVerdict });
    expect(review.ok).toBe(true);
    expect(review.admitted).toBe(1);
    const markers = rows(world.workspace, 'SELECT * FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.decision).toBe('admitted');
    const pains = rows(world.workspace, 'SELECT * FROM pain_events');
    expect(pains).toHaveLength(1);
    expect(pains[0]!.canonical_pain_id).toBe(markers[0]!.canonical_pain_id);
    expect(pains[0]!.session_id).toBe(SESSION_ID);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician'")).toBe(1);
    expect(String(markers[0]!.diagnostician_task_id)).not.toBe('');
    const diagnosticianId = String(markers[0]!.diagnostician_task_id);

    // Duplicate Stop, duplicate live replay, duplicate review: nothing doubles.
    expect(stopHook(world).status).toBe(0);
    expect(liveSubmit(world).status).toBe(0);
    const again = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: correctionVerdict });
    expect(again.admitted).toBe(0);
    expect(rows(world.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(1);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician'")).toBe(1);
    expect(String(rows(world.workspace, 'SELECT diagnostician_task_id FROM governance_signal_admissions')[0]!.diagnostician_task_id)).toBe(diagnosticianId);
  });

  it('a replayed live event after resolution converges on the resolved marker (no second wait)', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);
    expect(liveSubmit(world).status).toBe(0);
    const markers = rows(world.workspace, 'SELECT decision FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.decision).toBe('pending_llm_review');
  });
});

describe('WB M6 TestDouble 全链 — 拒学 (refusal) and 失败恢复 (failure recovery), SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE §9', () => {
  /** A second, distinct native conversation request (32-hex host contract). */
  const GENERATION_2 = '02b241cc0c6d844aa7e28bac6b886bd5';

  it('拒学: a high-confidence NONE verdict resolves none, creates no Pain — and a LATER distinct correction still admits', async () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);

    const refusal = await runStage2CorrectionCycle({
      workspaceDir: world.workspace,
      classifier: async () => ({ is_feedback: false, type: 'none', confidence: 0.92, reason: 'ordinary conversation' }),
    });
    expect(refusal.ok).toBe(true);
    if (refusal.ok) expect(refusal.resolvedNone).toBe(1);
    const afterRefusal = rows(world.workspace, 'SELECT * FROM governance_signal_admissions');
    expect(afterRefusal).toHaveLength(1);
    expect(afterRefusal[0]!.decision).toBe('resolved_none');
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician'")).toBe(0);

    // 不投毒: the refusal is per-candidate — a distinct later correction still
    // opens its own admission (a fresh awaiting-evidence wait).
    expect(liveSubmit(world, { generation_id: GENERATION_2 }).status).toBe(0);
    const waits = rows(world.workspace, 'SELECT decision FROM governance_signal_admissions');
    expect(waits).toHaveLength(2);
    expect(waits.filter((row) => row.decision === 'awaiting_evidence')).toHaveLength(1);

    // Commit the second turn's evidence (its own user record carries the
    // generation-2 baggage) and let its Stop settle the wait.
    const at = Date.now();
    fs.writeFileSync(world.transcriptPath, [
      userRecord({ id: '00000000-0000-4000-8000-000000000001', text: CORRECTION, at }),
      assistantRecord('00000000-0000-4000-8000-00000000000a', at + 1),
      ...toolRecords(at + 2),
      userRecord({ id: '00000000-0000-4000-8000-000000000004', text: CORRECTION, generationId: GENERATION_2, at: at + 1000 }),
      assistantRecord('00000000-0000-4000-8000-00000000000b', at + 1001),
    ].join('\n') + '\n');
    const stop2 = runEntry(world.home, JSON.stringify({ ...world.stop, generation_id: GENERATION_2 }), 'Stop');
    expect(stop2.status).toBe(0);

    const review = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: correctionVerdict });
    expect(review.ok).toBe(true);
    if (review.ok) expect(review.admitted).toBe(1);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician'")).toBe(1);
    // One refusal and one admission — nothing doubled, nothing lost.
    const finals = rows(world.workspace, 'SELECT decision FROM governance_signal_admissions');
    expect(finals.filter((row) => row.decision === 'resolved_none')).toHaveLength(1);
    expect(finals.filter((row) => row.decision === 'admitted')).toHaveLength(1);
  });

  it('a known provider outage preserves native evidence across five cycles, then admits exactly once', async () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);

    let calls = 0;
    const unavailable: SignalLlmClassifier = async (_text, options) => {
      calls += 1;
      options?.onUnavailable?.('connection');
      return null;
    };
    const read = () => rows(world.workspace, `SELECT logical_observation_key, decision,
      json_extract(task_payload_json, '$.review.attempts') AS attempts,
      json_extract(task_payload_json, '$.review.claimToken') AS claim_token,
      json_extract(task_payload_json, '$.trigger.hostTurnId') AS source_turn
      FROM governance_signal_admissions`);
    const original = read();
    expect(original).toHaveLength(1);
    expect(original[0]).toMatchObject({ decision: 'pending_llm_review', attempts: 0, claim_token: null });
    for (let i = 0; i < 5; i += 1) {
      const cycle = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: unavailable });
      expect(cycle).toMatchObject({ ok: false, claimed: 1, skipped: 1, admitted: 0, abandoned: 0 });
      expect(cycle.degradations.some((message) => message.endsWith(':classifier_unavailable:connection'))).toBe(true);
      expect(read()).toEqual(original);
    }
    expect(calls).toBe(5);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    const recovered = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: correctionVerdict });
    expect(recovered).toMatchObject({ ok: true, admitted: 1 });
    const replay = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: correctionVerdict });
    expect(replay.claimed).toBe(0);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician'")).toBe(1);
  });

  it('失败恢复: a classifier failure keeps the candidate pending with an attempt; the next cycle admits exactly once', async () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);

    const failed = await runStage2CorrectionCycle({
      workspaceDir: world.workspace,
      classifier: async () => { throw new Error('model unavailable'); },
    });
    // Never NONE, never abandoned on the first failure: pending with an attempt.
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.admitted).toBe(0);
      expect(failed.stillPending).toBe(1);
      expect(failed.abandoned).toBe(0);
    }
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')[0]!.decision).toBe('pending_llm_review');
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);

    const review = await runStage2CorrectionCycle({ workspaceDir: world.workspace, classifier: correctionVerdict });
    expect(review.ok).toBe(true);
    if (review.ok) expect(review.admitted).toBe(1);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician'")).toBe(1);
  });
});

describe('WB-1 · a bounded observation preview must not discard a live correction', () => {
  const filler = '记录背景'.repeat(61);
  const tail = 'tail-private-marker';
  for (const [position, text] of [
    ['early', CORRECTION + filler + tail],
    ['late', filler + CORRECTION + tail],
  ] as const) {
    it.each(['live-first', 'evidence-first'] as const)(position + ' cue, %s: exactly one pending review without extra source text', order => {
      const world = makeWorld();
      if (order === 'live-first') {
        expect(liveSubmit(world, { prompt: text }).status).toBe(0);
        const waiting = rows(world.workspace, 'SELECT decision, task_payload_json FROM governance_signal_admissions')[0]!;
        expect(waiting.decision).toBe('awaiting_evidence');
        expect(String(waiting.task_payload_json)).not.toContain(filler.slice(0, 8));
        expect(String(waiting.task_payload_json)).not.toContain('这是错的');
        expect(String(waiting.task_payload_json)).not.toContain(tail);
      }
      writeTurn(world, { userText: text });
      expect(stopHook(world).status).toBe(0);
      expect(liveSubmit(world, { prompt: text }).status).toBe(0);
      expect(stopHook(world).status).toBe(0);
      const markers = rows(world.workspace, 'SELECT decision, task_payload_json FROM governance_signal_admissions');
      expect(markers).toHaveLength(1);
      expect(markers[0]!.decision).toBe('pending_llm_review');
      expect(JSON.parse(String(markers[0]!.task_payload_json)).trigger.matchedTerms).toContain('这是错的');
      expect(String(markers[0]!.task_payload_json)).not.toContain(tail);
      const preview = listObservations(world).find(r => r.kind === 'user_turn')?.visibleText;
      expect(preview).toContain('___TRUNCATED___');
      expect(preview).not.toContain(tail);
      expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    });
  }

  it('long ordinary text creates no wait, no review and no pain', () => {
    const world = makeWorld();
    const prompt = filler + tail;
    expect(liveSubmit(world, { prompt }).status).toBe(0);
    writeTurn(world, { userText: prompt });
    expect(stopHook(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(0);
  });

  it.each([true, false])('lexicon revision changes: only the original still-active cue may resume (replaced=%s)', replaced => {
    const world = makeWorld();
    const term = '这是错的';
    const text = filler + term;
    expect(liveSubmit(world, { prompt: text }).status).toBe(0);
    writeTurn(world, { userText: text });
    const ingestion = ingestWorkbuddyConversation({
      workspaceDir: world.workspace, home: world.home, rawPayload: world.stop,
      sessionId: SESSION_ID, ingestionEnabled: true,
    });
    expect(ingestion.status).toBe('ingested');
    const previous = resolveSharedCorrectionKeywordStoreForDetection(world.workspace);
    const original = previous.terms[term]!;
    const resolved = resumeAwaitingEvidenceAdmissions({
      workspaceDir: world.workspace, hostKind: 'workbuddy', evidenceArrived: true,
      keywordStore: { version: previous.version + 1, terms: {
        [term]: replaced ? { ...original, cueId: 'different-cue-instance' } : original,
      } },
    });
    if (replaced) {
      expect(resolved).toMatchObject({ ok: true, converted: 0, terminated: 1 });
      expect(rows(world.workspace, 'SELECT decision, reason FROM governance_signal_admissions'))
        .toEqual([{ decision: 'abandoned', reason: 'not_a_signal' }]);
    } else {
      expect(resolved).toMatchObject({ ok: true, converted: 1, terminated: 0 });
      expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(PENDING);
    }
  });
});

describe('WB-1 · identity mapping refuses to guess', () => {
  it('two user records claiming one native trigger terminate the wait — never a pick', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const at = Date.now();
    fs.writeFileSync(world.transcriptPath, [
      userRecord({ id: '00000000-0000-4000-8000-000000000001', text: CORRECTION, at }),
      userRecord({ id: '00000000-0000-4000-8000-000000000002', text: '另一条同样触发的纠正', at: at + 1 }),
    ].join('\n') + '\n');
    expect(stopHook(world).status).toBe(0);
    const markers = rows(world.workspace, 'SELECT decision, reason, task_payload_json FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.decision).toBe('abandoned');
    expect(markers[0]!.reason).toBe('identity_mapping_ambiguous');
    expect(String(markers[0]!.task_payload_json)).toContain('"missing":"unique_native_observation"');
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });

  it('a follow-up injected under the same request (startsNewUserRequest:false) never maps a live turn', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const at = Date.now();
    fs.writeFileSync(world.transcriptPath, [
      userRecord({ id: '00000000-0000-4000-8000-000000000001', text: CORRECTION, at, startsNew: false }),
    ].join('\n') + '\n');
    expect(stopHook(world).status).toBe(0);
    const listed = listGovernanceObservations({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
    expect(triggerOf(world)).toBeNull();
    const markers = rows(world.workspace, 'SELECT decision FROM governance_signal_admissions');
    expect(markers[0]!.decision).toBe('awaiting_evidence');
  });
  it('a baggage session that contradicts the rollout identity is never a bridge', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const at = Date.now();
    const foreign = userRecord({ id: '00000000-0000-4000-8000-000000000001', text: CORRECTION, at })
      .replaceAll(`codebuddy.session_id=${SESSION_ID}`, 'codebuddy.session_id=ffffffff-1111-4222-8333-444455556666');
    fs.writeFileSync(world.transcriptPath, foreign + '\n');
    const stop = stopHook(world);
    expect(stop.status).toBe(0);
    expect(stop.stderr).toContain('wb_native_trigger_session_mismatch');
    const listed = listGovernanceObservations({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
    expect(triggerOf(world)).toBeNull();
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')[0]!.decision).toBe('awaiting_evidence');
  });
});

describe('WB-1 · wait lifecycle bounds', () => {
  it('the deadline terminates a wait whose evidence never came; late evidence does not reopen it', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const created = Date.parse(String(rows(world.workspace, 'SELECT created_at FROM governance_signal_admissions')[0]!.created_at));
    const resumed = resumeAwaitingEvidenceAdmissions({ workspaceDir: world.workspace, hostKind: 'workbuddy', now: new Date(created + AWAITING_EVIDENCE_DEADLINE_MS + 60_000) });
    expect(resumed.ok).toBe(true);
    expect(resumed.expired).toBe(1);
    const marker = rows(world.workspace, 'SELECT decision, reason, task_payload_json FROM governance_signal_admissions')[0]!;
    expect(marker.decision).toBe('abandoned');
    expect(marker.reason).toBe('evidence_wait_expired');
    expect(String(marker.task_payload_json)).toContain('"lastCheckedAt"');
    // Evidence lands after the deadline: the terminal row stays terminal.
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')[0]!.decision).toBe('abandoned');
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });

  it('before the deadline a missing observation only advances the bounded re-check', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const created = Date.parse(String(rows(world.workspace, 'SELECT created_at FROM governance_signal_admissions')[0]!.created_at));
    const resumed = resumeAwaitingEvidenceAdmissions({ workspaceDir: world.workspace, hostKind: 'workbuddy', now: new Date(created + 6 * 60_000) });
    expect(resumed.ok).toBe(true);
    expect(resumed.stillWaiting).toBe(1);
    const marker = rows(world.workspace, 'SELECT decision, wait_attempts, wait_next_check_at FROM governance_signal_admissions')[0]!;
    expect(marker.decision).toBe('awaiting_evidence');
    expect(marker.wait_attempts).toBe(1);
    expect(Date.parse(String(marker.wait_next_check_at))).toBeGreaterThan(created + 6 * 60_000);
  });

  it('revoking conversation consent terminates the wait; re-granting never resurrects it', async () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const revoked = recordConversationIngestionConsent(world.workspace, 'workbuddy', {
      decision: 'revoked', decidedVia: 'owner_directive', disclosureVersion: 'wb-2026-11-11', evidenceRef: 'test: Owner revoked',
    });
    expect(revoked.ok).toBe(true);
    const sweep = await runSourceRevocationSweep({ workspaceDir: world.workspace, apply: true });
    expect(sweep.outcome).toBe('completed');
    const marker = rows(world.workspace, 'SELECT decision, reason FROM governance_signal_admissions')[0]!;
    expect(marker.decision).toBe('abandoned');
    expect(marker.reason).toBe('source_revoked');
    // Consent really returns — a RECORDED grant, while the row is terminal —
    // and the late evidence is committed under it. The revoked wait must not
    // be re-evaluated even for an authorized source again.
    const regranted = recordConversationIngestionConsent(world.workspace, 'workbuddy', {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'wb-2026-11-11', evidenceRef: 'test: Owner granted again',
    });
    expect(regranted.ok).toBe(true);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);
    const consentNow = readConversationIngestionConsent(world.workspace, 'workbuddy');
    expect(consentNow.ok && consentNow.record?.decision).toBe('granted');
    const resumed = resumeAwaitingEvidenceAdmissions({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
    expect(resumed.ok).toBe(true);
    expect(resumed.examined).toBe(0);
    expect(resumed.converted).toBe(0);
    expect(rows(world.workspace, 'SELECT decision, reason FROM governance_signal_admissions')).toEqual([{ decision: 'abandoned', reason: 'source_revoked' }]);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });

  it('the bounded scan honors the re-check schedule while no observation is committed yet', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    // No Stop hook and no catch-up: nothing is committed in the observation
    // store, so a scan before the row's next check is a no-op — it must not
    // resolve, terminate or duplicate the wait.
    const resumed = resumeAwaitingEvidenceAdmissions({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
    expect(resumed).toMatchObject({ ok: true, examined: 0, converted: 0, expired: 0, terminated: 0, stillWaiting: 0 });
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(AWAITING);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });
});

describe('WB-1 · evidence that arrives in pieces is never lost and never duplicated', () => {
  it('Stop with only the user record committed: the wait continues on the canonical identity as a pending review; the rest of the turn is attached later', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    const at = Date.now();
    fs.writeFileSync(world.transcriptPath, userRecord({ id: '00000000-0000-4000-8000-000000000001', text: CORRECTION, at }) + '\n');
    expect(stopHook(world).status).toBe(0);

    // The user record proves the identity, so the SAME row now continues as an
    // ordinary pending candidate (canonical key). No Pain and no task before review.
    expect(rows(world.workspace, 'SELECT decision, logical_observation_key FROM governance_signal_admissions'))
      .toEqual([{ decision: 'pending_llm_review', logical_observation_key: `wb|${SESSION_ID}|00000000-0000-4000-8000-000000000001` }]);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
    expect(count(world.workspace, 'tasks')).toBe(0);
    const before = listObservations(world);
    expect(before.some((row) => row.kind === 'assistant_turn')).toBe(false);

    // The turn completes (assistant reply + tool execution): the next Stop
    // attaches the behaviour evidence without a second marker.
    writeTurn(world, { at: at + 10 });
    expect(stopHook(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(PENDING);
    expect(rows(world.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(1);
    const after = listObservations(world);
    expect(after.some((row) => row.kind === 'assistant_turn')).toBe(true);
    expect(after.some((row) => row.kind === 'tool_call' && row.completeness === 'complete')).toBe(true);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });

  it('the live path reads only COMMITTED observations — a transcript file on disk proves nothing until ingestion runs', () => {
    const world = makeWorld();
    // The host flushed the user record BEFORE the live hook ran. The live path
    // does not read the raw file (no unconsented transcript I/O in the prompt
    // hook): the identity is unproven, so the correction WAITS under its live
    // trigger identity — never a terminal abandonment.
    const at = Date.now();
    fs.writeFileSync(world.transcriptPath, userRecord({ id: '00000000-0000-4000-8000-000000000001', text: CORRECTION, at }) + '\n');
    expect(liveSubmit(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT decision, logical_observation_key FROM governance_signal_admissions'))
      .toEqual([{ decision: 'awaiting_evidence', logical_observation_key: `${JSON.stringify(['workbuddy', SESSION_ID, GENERATION_ID])}|user` }]);

    // A replay while nothing was ingested adds nothing and ends nothing.
    expect(liveSubmit(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(AWAITING);

    // The first ingestion (Stop) proves the mapping and continues the SAME row.
    writeTurn(world, { at: at + 10 });
    expect(stopHook(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT decision, logical_observation_key FROM governance_signal_admissions'))
      .toEqual([{ decision: 'pending_llm_review', logical_observation_key: `wb|${SESSION_ID}|00000000-0000-4000-8000-000000000001` }]);
    expect(rows(world.workspace, 'SELECT * FROM governance_signal_admissions')).toHaveLength(1);
  });
});

/**
 * The REAL worker cycle closes the wait without any Stop hook: its catch-up
 * commits the turn, the bounded scan converts the wait, and the SAME cycle's
 * Stage-2 reviews it — so a missed hook notification loses nothing.
 *
 * The worker runs in THIS process, so the PD Home authorities are pinned to
 * the sandbox exactly like the hook child processes (ambient overrides
 * stripped, WORKBUDDY_CONFIG_DIR = the sandbox home) for the duration of a cycle.
 */
function withSandboxHome<T>(world: World, run: () => Promise<T>): Promise<T> {
  const had = (key: string) => Object.hasOwn(process.env, key);
  const experimentRoot = process.env.PD_EXPERIMENT_ROOT;
  const configDir = process.env.WORKBUDDY_CONFIG_DIR;
  const hadExperimentRoot = had('PD_EXPERIMENT_ROOT');
  const hadConfigDir = had('WORKBUDDY_CONFIG_DIR');
  delete process.env.PD_EXPERIMENT_ROOT;
  process.env.WORKBUDDY_CONFIG_DIR = path.join(world.home, '.workbuddy');
  return run().finally(() => {
    if (hadExperimentRoot) process.env.PD_EXPERIMENT_ROOT = experimentRoot;
    else delete process.env.PD_EXPERIMENT_ROOT;
    if (hadConfigDir) process.env.WORKBUDDY_CONFIG_DIR = configDir;
    else delete process.env.WORKBUDDY_CONFIG_DIR;
  });
}

/** An intentional Owner pause of the Diagnostician: no model may be called here. */
function pauseDiagnostician(world: World): void {
  const configPath = path.join(world.workspace, '.pd', 'config.yaml');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    internalAgents: { defaultRuntime: string; agents: Record<string, unknown> };
  };
  config.internalAgents.agents.diagnostician = { enabled: false, runtimeProfile: config.internalAgents.defaultRuntime };
  fs.writeFileSync(configPath, JSON.stringify(config));
}

function confirmingClassifier(reviewed: string[]): SignalLlmClassifier {
  return async (text: string) => {
    reviewed.push(text);
    return { is_feedback: true, type: 'correction', confidence: 0.9, reason: 'stage2' };
  };
}

function runWorker(world: World, stage2Classifier: SignalLlmClassifier | null): Promise<WorkbuddyWorkerCycleResult> {
  return withSandboxHome(world, () => runWorkbuddyWorkspaceWorkerCycle({
    workspaceDir: world.workspace, stage2Classifier, idleTurnAuditor: null,
  }));
}

const PENDING = [{ decision: 'pending_llm_review' }];
const ADMITTED = [{ decision: 'admitted' }];
const AWAITING = [{ decision: 'awaiting_evidence' }];

describe('§5.5 WorkBuddy worker cycle — the catch-up closes a wait; Stage-2 is independent of the host tool declaration', () => {
  it('no Stop hook: one worker cycle commits the turn, resolves the wait and reviews it into exactly one Pain + one task; a second cycle adds nothing', async () => {
    const world = makeWorld();
    pauseDiagnostician(world);
    expect(liveSubmit(world).status).toBe(0);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(AWAITING);
    writeTurn(world);

    const reviewed: string[] = [];
    const first = await runWorker(world, confirmingClassifier(reviewed));
    expect(first.report?.catchUp, JSON.stringify(first.report)).toMatchObject({ status: 'ok' });
    expect(first.report?.stage2, JSON.stringify(first.report)).toMatchObject({ ok: true, classifier: 'used', claimed: 1, admitted: 1 });
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toContain(CORRECTION);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(ADMITTED);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    // The diagnosis never ran (paused capability): the one task is still waiting.
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician' AND status='pending'")).toBe(1);

    const second = await runWorker(world, confirmingClassifier(reviewed));
    expect(second.report?.stage2).toMatchObject({ claimed: 0, admitted: 0 });
    expect(reviewed).toHaveLength(1);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(ADMITTED);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician' AND status='pending'")).toBe(1);
  });

  it('declaration write failure never starves the review; the dependent downstream is explicitly blocked; recovery does not repeat the review', async () => {
    const world = makeWorld();
    pauseDiagnostician(world);
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);
    // Injected condition (spec): diagnosis tasks = 0, pending review > 0.
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(PENDING);
    expect(count(world.workspace, 'tasks')).toBe(0);

    const blocked = path.join(world.workspace, '.pd', 'host-tool-semantics');
    fs.writeFileSync(blocked, 'not a directory');
    const reviewed: string[] = [];
    const first = await runWorker(world, confirmingClassifier(reviewed));

    // The dependent stage is blocked and the cycle says so…
    expect(first.mode).toBe('degraded');
    expect(first.reason).toContain('host_tool_declaration_persist_failed');
    expect(first.nextAction).toContain('.pd/host-tool-semantics/workbuddy.json');
    expect(first.report?.downstream).toBeNull();
    // …while the independent review ran to completion in the SAME cycle.
    expect(first.report?.stage2).toMatchObject({ ok: true, classifier: 'used', claimed: 1, admitted: 1 });
    expect(reviewed).toHaveLength(1);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(ADMITTED);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician' AND status='pending'")).toBe(1);

    // Recovery: the declaration can be written again.
    fs.rmSync(blocked);
    const second = await runWorker(world, confirmingClassifier(reviewed));
    expect(second.reason ?? '').not.toContain('host_tool_declaration_persist_failed');
    expect(second.report?.downstream).not.toBeNull();
    // The settled marker is terminal: nothing is re-reviewed or duplicated.
    expect(second.report?.stage2).toMatchObject({ claimed: 0, admitted: 0 });
    expect(reviewed).toHaveLength(1);
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(ADMITTED);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(1);
    expect(count(world.workspace, "tasks WHERE task_kind='diagnostician' AND status='pending'")).toBe(1);
  });

  it('a disabled classifier neither clears the backlog nor reports a hit', async () => {
    const world = makeWorld();
    pauseDiagnostician(world);
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);

    const result = await runWorker(world, null);
    expect(result.report?.stage2).toMatchObject({ classifier: 'disabled', admitted: 0, resolvedNone: 0, abandoned: 0 });
    // Still waiting for its review — nothing was fabricated either way.
    expect(rows(world.workspace, 'SELECT decision FROM governance_signal_admissions')).toEqual(PENDING);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });
});

describe('WB-1 · accurate reading of persisted evidence', () => {
  it('a compaction record (isCompacted:true, isSummary:false) is never Owner evidence', () => {
    const world = makeWorld();
    const at = Date.now();
    const compacted = JSON.stringify({
      id: '00000000-0000-4000-8000-000000000001', timestamp: at, type: 'message', role: 'user', sessionId: SESSION_ID,
      content: [{ type: 'input_text', text: '<user_query>早先的一条命令</user_query>\n<user_query>另一条旧话</user_query>\n<user_query>第三段旧对话</user_query>' }],
      providerData: { skipRun: false, conversationRequestId: GENERATION_ID, rootRequestId: GENERATION_ID, compactType: 'pre-message-auto', isCompacted: true, isCompactInternal: true, isSummary: false, agent: 'cli' },
      _meta: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', baggage: `codebuddy.session_id=${SESSION_ID},codebuddy.conversation_request_id=${GENERATION_ID}` },
    });
    fs.writeFileSync(world.transcriptPath, compacted + '\n');
    const stop = stopHook(world);
    expect(stop.status).toBe(0);
    expect(stop.stderr).toContain('wb_skipped:compaction_record');
    const listed = listGovernanceObservations({ workspaceDir: world.workspace, hostKind: 'workbuddy' });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.observations.filter((row) => row.kind === 'user_turn')).toHaveLength(0);
  });
});

/**
 * Review convergence on PR #3350. Every case below was reproduced against the
 * code before the fix (red) and is pinned here through the same REAL hook →
 * REAL store chain as the lifecycle tests above.
 */
describe('WB-1 · a wait is resolved on the live entry\'s verdict, never re-judged from a stored preview', () => {
  // The observation store keeps a 200-character preview of a user turn; the
  // live hook sees the whole prompt. This correction's keyword sits beyond
  // the preview, so the transcript proves the IDENTITY and nothing else.
  // (The early/late arrival orders and the lexicon-revision semantics are
  // covered by the preview describe above; the cases here are the review
  // findings that describe does not reach.)
  const LONG_LEAD = '先把这次改动的背景交代清楚，逐条说明来龙去脉，确保上下文完整。'.repeat(12);
  const LONG_CORRECTION = `${LONG_LEAD}${CORRECTION}`;

  it('F2 · the wait row carries the live scan as opaque cue identities — never words of the prompt', () => {
    const world = makeWorld();
    expect(liveSubmit(world, { prompt: LONG_CORRECTION }).status).toBe(0);
    const waiting = rows(world.workspace, 'SELECT decision, task_payload_json FROM governance_signal_admissions');
    expect(waiting).toHaveLength(1);
    const carried = JSON.parse(String(waiting[0]!.task_payload_json)) as { kind: string; cues: { cueIds: string[]; matches: { cueId: string }[] } };
    expect(carried.kind).toBe('awaiting_evidence');
    // The scan survives as HASHED cue identities and offsets only (D6): not
    // the lead text, not the trigger sentence, not even the matched term.
    expect(carried.cues.cueIds.length).toBeGreaterThan(0);
    expect(carried.cues.cueIds.every((id) => /^[0-9a-f]{64}$/.test(id))).toBe(true);
    expect(String(waiting[0]!.task_payload_json)).not.toContain('背景交代');
    expect(String(waiting[0]!.task_payload_json)).not.toContain(CORRECTION);
    expect(String(waiting[0]!.task_payload_json)).not.toContain('这是错的');
  });

  it('F5 · the cue detection of a resumed wait is recorded after the resume transaction committed', () => {
    const world = makeWorld();
    expect(liveSubmit(world).status).toBe(0);
    writeTurn(world);
    const stop = stopHook(world);
    expect(stop.status).toBe(0);
    expect(stop.stderr).toBe('');
    const marker = rows(world.workspace, 'SELECT decision, logical_observation_key FROM governance_signal_admissions')[0]!;
    expect(marker.decision).toBe('pending_llm_review');
    const key = String(marker.logical_observation_key);
    // `recordCueFeedback` opens a SECOND connection with its own write lock.
    // Called inside the resume transaction it can only wait on that lock
    // until the busy timeout — the detection was never recorded.
    expect(rows(world.workspace, 'SELECT detection_key, recalled FROM governance_cue_feedback')).toEqual([
      { detection_key: key, recalled: 1 },
    ]);
  });

  it('F3 · a revoked source is not read: the live entry maps no stored body and copies no text', () => {
    const world = makeWorld();
    // The turn is committed while consent is granted; then the Owner revokes.
    writeTurn(world);
    expect(stopHook(world).status).toBe(0);
    expect(listObservations(world).some((row) => row.kind === 'user_turn')).toBe(true);
    const revoked = recordConversationIngestionConsent(world.workspace, 'workbuddy', {
      decision: 'revoked', decidedVia: 'owner_directive', disclosureVersion: 'wb-2026-11-11', evidenceRef: 'test: Owner revoked',
    });
    expect(revoked.ok).toBe(true);
    // No sweep ran, so the stored body is still there. A live redelivery of
    // the same trigger must neither read it nor copy it into a new payload:
    // the correction keeps a trigger-key-only wait.
    expect(liveSubmit(world).status).toBe(0);
    const markers = rows(world.workspace, 'SELECT decision, task_payload_json FROM governance_signal_admissions');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.decision).toBe('awaiting_evidence');
    // The wait row holds the trigger key and lexicon facts, never the
    // stored trigger sentence (D6) — nothing of the revoked source was read.
    expect(String(markers[0]!.task_payload_json)).not.toContain(CORRECTION);
    expect(String(markers[0]!.task_payload_json)).not.toContain('应该先确认');
    // The consent-checked resume then ends that wait as a revoked source.
    const resumed = resumeAwaitingEvidenceAdmissions({
      workspaceDir: world.workspace, hostKind: 'workbuddy',
      nativeTriggerPrefix: buildWorkbuddyNativeTriggerSessionPrefix(SESSION_ID),
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.terminated).toBe(1);
    expect(rows(world.workspace, 'SELECT decision, reason FROM governance_signal_admissions')).toEqual([{ decision: 'abandoned', reason: 'source_revoked' }]);
    expect(rows(world.workspace, 'SELECT * FROM pain_events')).toHaveLength(0);
  });
});
