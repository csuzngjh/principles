import { getDefaultPdConfig, invalidatePainSignalBridge } from '@principles/core/runtime';
import { runStage2CorrectionCycle } from '@principles/host-runtime';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { MemoryRunStore, MemoryTaskStore, SqliteContextAssembler } from '@principles/core/runtime';
import { createNodeTranscriptPort } from '../../src/ingestion/transcript-decoder.js';
import { codexSessionVersion, ingestCodexConversation, setCodexTranscriptPortForTest } from '../../src/ingestion/ingestion.js';
import {
  CODEX_INGESTION_DISCLOSURE_VERSION,
  createGovernanceTrajectoryTurnReader,
  hydrateStage2ContextWithStatus,
  listGovernanceObservations,
  readGovernanceCheckpoint,
  recordConversationIngestionConsent,
} from '@principles/host-runtime';
import { writeGrantedCodexConsent, writeCodexConsent } from '../helpers/consent.js';
import { initializeCodexRuntimeBaseline } from '../helpers/runtime-baseline.js';

/**
 * Orchestrator-level Slice A tests: the real Stop ingestion path against a
 * real workspace trajectory.db and real G1 fixture bytes placed under a
 * configured CODEX_HOME — path authorization, checkpointing, replay
 * idempotency, live+transcript convergence, version degradation, and the
 * flag-off zero-read privacy invariant.
 */

const FIXTURES = new URL('../fixtures/g1-contract/', import.meta.url);
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TURN_1 = '01a048ae-b344-7eb2-804b-a2fa34302fb3';
const TOOL_USE_ID = 'exec-db1bff81-f42e-45f8-91ce-e87480fa15d9';

let workspaceDir: string;
let codexHome: string;
let transcriptPath: string;
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-ingest-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  initializeCodexRuntimeBaseline(workspaceDir);
  codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-home-'));
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
  fs.copyFileSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES), transcriptPath);
  // PRI-1262: the transcript path reuses the FORMAL consent judgment — seed a
  // granted record; consent-tier tests below override it explicitly.
  writeGrantedCodexConsent(workspaceDir);
});

afterEach(() => {
  setCodexTranscriptPortForTest(null);
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
});

/**
 * PRI-1271: re-anchor a copied fixture transcript to fresh wall time.
 *
 * A real capture is frozen at the moment it was recorded. Once that moment is
 * more than 7 days old, `pruneRetention()` drops the BODY of the resulting
 * observations (`visible_text = NULL`, `retention_class = 'expired'`) — correct
 * production behavior, but it turns an assertion about captured text into an
 * assertion about null. Re-anchoring keeps the same records, ordinals, ids and
 * captured text; only `timestamp` (the field the decoder reads as `observed_at`)
 * moves, by ONE delta so every relative offset inside the transcript survives.
 */
function remapRecordTimestampsToFreshTime(file: string): void {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim().length > 0);
  const records = lines.map((line) => JSON.parse(line) as { timestamp?: unknown });
  const stamps = records
    .map((record) => (typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  if (stamps.length === 0) throw new Error('fixture transcript has no parseable record timestamps');
  const delta = Date.now() - 60_000 - Math.max(...stamps);
  const remapped = records.map((record) => {
    if (typeof record.timestamp !== 'string') return record;
    return { ...record, timestamp: new Date(Date.parse(record.timestamp) + delta).toISOString() };
  });
  fs.writeFileSync(file, `${remapped.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
}

function stopPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: TURN_1,
    transcript_path: transcriptPath,
    cwd: workspaceDir,
    hook_event_name: 'Stop',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    stop_hook_active: false,
    last_assistant_message: 'FIXTURE-A-DONE',
    ...overrides,
  };
}

function userPromptPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: TURN_1,
    transcript_path: transcriptPath,
    cwd: workspaceDir,
    hook_event_name: 'UserPromptSubmit',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    prompt: 'Use the shell tool to run this exact command: echo fixture-tool-a. After it finishes, reply with exactly: FIXTURE-A-DONE',
    ...overrides,
  };
}

function postToolUsePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: TURN_1,
    transcript_path: transcriptPath,
    cwd: workspaceDir,
    hook_event_name: 'PostToolUse',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    tool_name: 'Bash',
    tool_input: { command: ['echo', 'fixture-tool-a'] },
    tool_response: { exitCode: 0 },
    tool_use_id: TOOL_USE_ID,
    ...overrides,
  };
}

describe('Stop ingestion through the production orchestrator', () => {
  it('ingests the real fixture transcript into governance observations with a committed checkpoint', () => {
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      // 6 logical rows: 2 user turns + 3 assistant messages + 1 tool. The
      // second user channel (UserMessage completion) converges on the same
      // logical key — counted as duplicates, never second rows.
      expect(result.inserted).toBe(6);
      expect(result.duplicates).toBe(2);
      expect(result.lagBytes).toBe(0);
    }
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations).toHaveLength(6);
    const keys = listed.observations.map((row) => row.logicalKey);
    expect(keys).toContain(`codex|${ROLLOUT_UUID}|${TURN_1}|user`);
    expect(keys).toContain(`codex|${ROLLOUT_UUID}|${TOOL_USE_ID}`);
    expect(keys.filter((key) => key.includes('msg_'))).toHaveLength(3);
    // No host-injected content anywhere.
    for (const row of listed.observations) {
      expect(row.visibleText ?? '').not.toContain('host-injected');
    }
    const version = (changes: Record<string,string>) => codexSessionVersion(stopPayload(changes),workspaceDir,{CODEX_HOME:codexHome});
    expect(version({})).toBe('0.150.1');
    expect(version({session_id:'foreign'})).toBeNull();
    expect(version({transcript_path:'relative'})).toBeNull();
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    expect(checkpoint && 'byteOffset' in checkpoint ? checkpoint : null).toMatchObject({
      byteOffset: fs.statSync(transcriptPath).size,
      cliVersion: '0.150.1',
      rootSessionId: ROOT_SESSION,
      incompleteTail: false,
    });
  });

  it.each(['single', 'split'] as const)('applies interleaved rollback markers at the same turn in %s Stop reads', mode => {
    // Keep a real, supported session_meta for location and version checks.
    const meta = readFileSync(transcriptPath, 'utf8').split('\n')[0]!;
    const timestamp = new Date().toISOString();
    let ordinal = 0;
    const record = (payload: Record<string, unknown>) => JSON.stringify({ timestamp, ordinal: ++ordinal, type: 'event_msg', payload }) + '\n';
    const user = (turn: string) => record({ type: 'item_completed', turn_id: turn, item: {
      type: 'UserMessage', content: [{ type: 'text', text: '测试 ' + turn }],
    } });
    const marker = () => record({ type: 'thread_rolled_back', num_turns: 1 });
    const batches = [user('keep') + user('undo-a') + marker(), user('undo-b') + marker(), user('replacement')];
    const stop = () => expect(ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } }).status).toBe('ok');
    // UserPromptSubmit may run ahead of Stop catch-up. Its future turn has no
    // transcript position until the replacement record is decoded.
    expect(ingestCodexConversation(userPromptPayload({ turn_id: 'replacement', prompt: '测试 replacement' }),
      'before_prompt_build', { workspaceDir, env: { CODEX_HOME: codexHome } }).status).toBe('ok');
    fs.writeFileSync(transcriptPath, meta + '\n');
    for (const chunk of mode === 'single' ? [batches.join('')] : batches) {
      fs.appendFileSync(transcriptPath, chunk);
      stop();
    }
    stop(); // ordinary repeated Stop at the committed checkpoint
    expect(readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID })).toMatchObject({
      byteOffset: fs.statSync(transcriptPath).size, lastOrdinal: ordinal,
    });
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations).toHaveLength(4);
    for (const row of listed.observations) {
      const removed = row.hostTurnId.startsWith('undo-');
      expect(row.retentionClass).toBe(removed ? 'rolled_back' : 'operational');
      expect(row.visibleText).toBe(removed ? null : '测试 ' + row.hostTurnId);
    }
  });

  it('replaying the same Stop is idempotent: the checkpoint is at EOF, nothing re-reads or duplicates', () => {
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const replay = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(replay.status).toBe('ok');
    if (replay.status === 'ok') {
      expect(replay.inserted).toBe(0);
      expect(replay.enriched).toBe(0);
      expect(replay.duplicates).toBe(0);
    }
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations).toHaveLength(6);
    const keys = listed.observations.map((row) => row.logicalKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('live user/tool observations converge with the later transcript into one logical observation each', () => {
    const liveUser = ingestCodexConversation(userPromptPayload(), 'before_prompt_build', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(liveUser.status).toBe('ok');
    const liveTool = ingestCodexConversation(postToolUsePayload(), 'after_tool_call', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(liveTool.status).toBe('ok');
    const stop = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(stop.status).toBe('ok');
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    const users = listed.observations.filter((row) => row.kind === 'user_turn');
    const tools = listed.observations.filter((row) => row.kind === 'tool_call');
    expect(users).toHaveLength(2); // turn 1 + turn 2 — the live turn-1 row was converged, not duplicated
    expect(tools).toHaveLength(1);
    const tool = tools[0];
    expect(tool?.toolUseId).toBe(TOOL_USE_ID);
    expect(tool?.transcriptRecordKey).toContain(`|13`); // enriched with the physical record identity
    expect(tool?.transcriptToolCallId).toBeNull(); // legacy model parent ID is not a proven native link
  });

  it('keeps backfilled original user time inside the acceptance boundary, without leaking later turns', async () => {
    const base = Date.parse('2026-08-29T12:00:00.000Z');
    const at = (second: number) => new Date(base + second * 1000);
    const records = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    for (const record of records) record.timestamp = at(record.ordinal).toISOString();
    fs.writeFileSync(transcriptPath, records.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const options = { workspaceDir, env: { CODEX_HOME: codexHome } };
    const live = ingestCodexConversation(userPromptPayload(), 'before_prompt_build', { ...options, now: at(20) });
    expect(live.status).toBe('ok');

    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { ...options, now: at(30) });
    expect(result.status).toBe('ok');
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    const users = listed.observations.filter((row) => row.kind === 'user_turn');
    expect(users).toHaveLength(2);
    expect(users.find((row) => row.hostTurnId === TURN_1)?.observedAt).toBe(at(8).toISOString());

    const authorization = { isHostSourceMaterialAuthorized: () => ({ authorized: true as const }) };
    const taskStore = new MemoryTaskStore();
    await taskStore.createTask({
      taskId: 'late-context-test', taskKind: 'diagnostician', status: 'pending',
      attemptCount: 0, maxAttempts: 3,
      diagnosticJson: JSON.stringify({
        workspaceDir, hostKind: 'codex', sessionIdHint: ROLLOUT_UUID, reasonSummary: 'historical issue',
        source: 'manual', trigger_boundary_anchor: { sessionId: ROLLOUT_UUID, triggeredAt: at(15).toISOString() },
      }),
    });
    const assembler = new SqliteContextAssembler(
      taskStore, { query: async (sourceRef) => ({ sourceRef, entries: [], truncated: false }) },
      new MemoryRunStore(), {
        trajectoryTurnReader: createGovernanceTrajectoryTurnReader({ workspaceDir, sourceMaterialAuthorization: authorization }),
        sourceMaterialAuthorization: authorization,
      },
    );
    const payload = await assembler.assemble('late-context-test');
    expect(payload.conversationWindow.map((entry) => entry.text)).toContain(userPromptPayload().prompt);
    expect(payload.conversationWindow.map((entry) => entry.text)).not.toContain('Reply with exactly: FIXTURE-C-RESUME');
    expect(payload.conversationWindow.every((entry) => Date.parse(entry.ts) <= at(15).getTime())).toBe(true);

    const replay = ingestCodexConversation(stopPayload(), 'turn_complete', { ...options, now: at(31) });
    expect(replay).toMatchObject({ status: 'ok', inserted: 0, enriched: 0 });
    const replayed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    expect(replayed.ok && replayed.observations.find((row) => row.hostTurnId === TURN_1 && row.kind === 'user_turn')?.observedAt).toBe(at(8).toISOString());
  });

  it('resumes from the checkpoint after the transcript grows (restart continuation)', () => {
    // First Stop consumes the file up to EOF.
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    // A later turn is appended (the fixture already models a second turn;
    // instead simulate growth with a synthetic extra turn appended).
    const appended = JSON.stringify({ timestamp: '2026-08-28T14:10:00.000Z', ordinal: 40, type: 'event_msg', payload: { type: 'item_completed', thread_id: ROOT_SESSION, turn_id: '01a048af-9999-0000-0000-000000000001', item: { type: 'AgentMessage', id: 'msg_synthetic_final_1', content: [{ type: 'Text', text: 'grown later' }] } } });
    fs.appendFileSync(transcriptPath, `${appended}\n`);
    const second = ingestCodexConversation({ ...stopPayload(), turn_id: '01a048af-9999-0000-0000-000000000001' }, 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(second.status).toBe('ok');
    if (second.status === 'ok') expect(second.inserted).toBe(1);
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.filter((row) => row.logicalKey === `codex|${ROLLOUT_UUID}|01a048af-9999-0000-0000-000000000001|msg_synthetic_final_1`)).toHaveLength(1);
  });

  it('an incomplete final line retries silently and completes on the next Stop', () => {
    // Cut the final line mid-JSON without a trailing newline.
    const full = readFileSync(transcriptPath, 'utf8');
    fs.writeFileSync(transcriptPath, full.slice(0, full.length - 30));
    const first = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(first.status).toBe('ok');
    if (first.status === 'ok') expect(first.warnings).toContain('transcript_incomplete_tail');
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    expect(checkpoint && 'incompleteTail' in checkpoint ? checkpoint.incompleteTail : null).toBe(true);
    // The append completes the line; the next Stop consumes it.
    fs.writeFileSync(transcriptPath, full);
    const second = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(second.status).toBe('ok');
    if (second.status === 'ok') expect(second.warnings).not.toContain('transcript_incomplete_tail');
    const finalCheckpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    expect(finalCheckpoint && 'byteOffset' in finalCheckpoint ? finalCheckpoint.byteOffset : 0).toBe(fs.statSync(transcriptPath).size);
  });

  it('a stable malformed record degrades loudly and holds the checkpoint at the record', () => {
    const full = readFileSync(transcriptPath, 'utf8');
    const lines = full.split('\n');
    lines.splice(9, 0, '{"broken":');
    fs.writeFileSync(transcriptPath, lines.join('\n'));
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toBe('transcript_record_malformed');
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID });
    expect(checkpoint && 'lastDegradationReason' in checkpoint ? checkpoint.lastDegradationReason : null).toBe('transcript_record_malformed');
  });

  it('does not commit a decoded batch if consent is revoked and re-granted during its read', () => {
    const real = createNodeTranscriptPort();
    let changed = false;
    const port = {
      read: (input: Parameters<typeof real.read>[0]) => {
        const result = real.read(input);
        if (!changed) {
          changed = true;
          writeCodexConsent(workspaceDir, 'revoked');
          // Rewrite through replacement: even if a re-grant has byte-identical
          // ledger text, it is a newer authority than the one used for this read.
          fs.renameSync(path.join(workspaceDir, '.state', 'conversation-ingestion-consent.json'),
            path.join(workspaceDir, '.state', 'superseded-test-consent.json'));
          writeGrantedCodexConsent(workspaceDir);
        }
        return result;
      },
    };
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome }, port });
    expect(changed).toBe(true);
    expect(result).toMatchObject({ status: 'degraded', reason: 'codex_ingestion_consent_changed' });
    expect(readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: ROLLOUT_UUID })).toBeNull();
    expect(listGovernanceObservations({ workspaceDir })).toMatchObject({ ok: true, observations: [] });
  });

  it('a truncated/replaced transcript below the checkpoint degrades as checkpoint_inconsistent', () => {
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    fs.writeFileSync(transcriptPath, '{"ordinal":0}\n');
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toBe('checkpoint_inconsistent');
  });
});

describe('version guard through the real transcript session_meta', () => {
  it('an older unsupported Codex version degrades explicitly without any observation writes', () => {
    fs.copyFileSync(new URL('transcripts/min-version-0.148.0.jsonl', FIXTURES).pathname.replace(/^\/([A-Z]:)/, '$1'), transcriptPath);
    const bytes = readFileSync(new URL('transcripts/min-version-0.148.0.jsonl', FIXTURES), 'utf8');
    fs.writeFileSync(transcriptPath, bytes.replace('"cli_version":"0.148.0"', '"cli_version":"0.147.0"'));
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') {
      expect(result.reason).toContain('unsupported_codex_version');
      expect(result.nextAction).toContain('contract probe');
    }
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations).toHaveLength(0);
  });

  it('a newer unverified Codex version degrades explicitly instead of guessing the schema', () => {
    const bytes = readFileSync(transcriptPath, 'utf8');
    fs.writeFileSync(transcriptPath, bytes.replace('"cli_version":"0.150.1"', '"cli_version":"0.168.0"'));
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toContain('codex_version_unverified:0.168.0');
  });

  it('the minimum supported version 0.148.0 ingests (no content_item_kinds in that contract)', () => {
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/min-version-0.148.0.jsonl', FIXTURES)), transcriptPath);
    const result = ingestCodexConversation({ ...stopPayload(), turn_id: '01a048b0-8e88-7f21-95ce-e33e19511ad4' }, 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const kinds = listed.observations.map((row) => row.kind).sort();
    expect(kinds).toEqual(['assistant_turn', 'assistant_turn', 'tool_call', 'user_turn']);
  });
});

describe('v0.162.1 real fixture (PRI-953: verified envelope extension)', () => {
  const V162_SESSION = '0b21621e-0000-4000-8000-000000000001';
  const V162_TURN = '0b21621e-0000-4000-8000-000000000002';
  const V162_ROLLOUT = '0b21621e-0000-4000-8000-000000000001';

  beforeEach(() => {
    // Replace the default 0.150.1 fixture transcript with the real sanitized
    // 0.162.1 capture; keep the same rollout filename convention so path
    // authorization resolves inside the sandboxed CODEX_HOME.
    transcriptPath = path.join(codexHome, 'sessions', '2026', '10', '13', `rollout-2026-10-13T00-44-09-${V162_ROLLOUT}.jsonl`);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/v0.162.1-tool-final-turn.jsonl', FIXTURES)), transcriptPath);
  });

  function v162StopPayload(): Record<string, unknown> {
    return {
      session_id: V162_SESSION,
      turn_id: V162_TURN,
      transcript_path: transcriptPath,
      cwd: workspaceDir,
      hook_event_name: 'Stop',
      model: 'gpt-6-astra',
      permission_mode: 'bypassPermissions',
      stop_hook_active: false,
      last_assistant_message: 'pd-smoke8-ok',
    };
  }

  it('ingests the real sanitized 0.162.1 transcript through the unchanged production path', () => {
    const result = ingestCodexConversation(v162StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.inserted).toBeGreaterThan(0);
      // token_usage_record is a known-unknown record type at this version —
      // designed tolerance, never a failure.
      expect(result.warnings.every((w) => w.includes('unknown_record_type_skipped'))).toBe(true);
    }
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: V162_ROLLOUT });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.length).toBeGreaterThan(0);
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: V162_ROLLOUT });
    expect(checkpoint && 'byteOffset' in checkpoint ? checkpoint : null).toMatchObject({
      cliVersion: '0.162.1',
      rootSessionId: V162_SESSION,
      byteOffset: fs.statSync(transcriptPath).size,
    });
  });

  it('replaying the same 0.162.1 Stop is idempotent', () => {
    ingestCodexConversation(v162StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const replay = ingestCodexConversation(v162StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(replay.status).toBe('ok');
    if (replay.status === 'ok') {
      expect(replay.inserted).toBe(0);
      expect(replay.duplicates).toBe(0);
    }
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: V162_ROLLOUT });
    if (!listed.ok) throw new Error('list failed');
    const keys = listed.observations.map((row) => row.logicalKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('v0.167.0-alpha.4.1 real fixture (2026-11-13 verified envelope extension)', () => {
  const V167_SESSION = '0b21621e-0000-4000-8000-0000000000a1';
  const V167_TURN = '0b21621e-0000-4000-8000-0000000000a2';
  const V167_ROLLOUT = '0b21621e-0000-4000-8000-0000000000a1';

  beforeEach(() => {
    // Real on-device 0.167.0-alpha.4.1 capture, sanitized (ids replaced with
    // stable fixture UUIDs, paths mapped to the probe workspace, message text
    // replaced with probe strings). Record shapes are untouched.
    transcriptPath = path.join(codexHome, 'sessions', '2026', '11', '11', `rollout-2026-11-11T11-58-16-${V167_ROLLOUT}.jsonl`);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/v0.167.0-alpha.4.1-tool-final-turn.jsonl', FIXTURES)), transcriptPath);
    // PRI-1271: the capture is a real 2026-11-11 session. The store's 7-day
    // GOVERNANCE_RETENTION_MAX_AGE_MS window is production behavior and is NOT
    // changed here — instead the copied fixture's record timestamps are shifted
    // forward so the replay stays inside that window. `timestamp` is the only
    // field the decoder maps to `observed_at` (transcript-decoder.ts:218), so
    // shifting it by one fixed delta keeps every relative offset, the JSONL
    // record shape, and the real captured text exactly as recorded.
    remapRecordTimestampsToFreshTime(transcriptPath);
  });

  function v167StopPayload(): Record<string, unknown> {
    return {
      session_id: V167_SESSION,
      turn_id: V167_TURN,
      transcript_path: transcriptPath,
      cwd: workspaceDir,
      hook_event_name: 'Stop',
      model: 'gpt-5.2-codex',
      permission_mode: 'default',
      stop_hook_active: false,
      last_assistant_message: 'probe assistant visible reply (sanitized capture)',
    };
  }

  it('records a pathless Stop without a checkpoint, then ingests a supplied desktop transcript once', () => {
    const options = { workspaceDir, env: { CODEX_HOME: codexHome } };
    const missing = { ...v167StopPayload(), transcript_path: null, last_assistant_message: 'never-log-this' };
    const result = ingestCodexConversation(missing, 'turn_complete', options);
    expect(result).toMatchObject({ status: 'degraded', reason: 'transcript_unavailable' });
    expect(readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: V167_ROLLOUT })).toBeNull();
    const logs = path.join(workspaceDir, '.state', 'logs');
    const records = fs.readdirSync(logs).filter(file => file.startsWith('events_'))
      .map(file => fs.readFileSync(path.join(logs, file), 'utf8')).join('\n');
    expect(records.match(/transcript_unavailable/g)).toHaveLength(1);
    expect(records).not.toContain('never-log-this');
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/v0.178.0-alpha.5-visible.jsonl', FIXTURES)), transcriptPath);
    remapRecordTimestampsToFreshTime(transcriptPath);
    const resume = () => ingestCodexConversation(v167StopPayload(), 'turn_complete', options);
    expect(resume()).toMatchObject({ status: 'ok', inserted: 3 });
    expect(resume()).toMatchObject({ status: 'ok', inserted: 0, admissionCandidates: [] });
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: V167_ROLLOUT });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.map(row => row.kind).sort()).toEqual(['assistant_turn', 'tool_call', 'user_turn']);
  });

  it('imports the sanitized 0.178.0-alpha.5 user, assistant and command records with a fixture Stop', () => {
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/v0.178.0-alpha.5-visible.jsonl', FIXTURES)), transcriptPath);
    remapRecordTimestampsToFreshTime(transcriptPath);
    const result = ingestCodexConversation(v167StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: V167_ROLLOUT });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.map(row => row.kind).sort()).toEqual(['assistant_turn','tool_call','user_turn']);
  });

  it.each([
    { label: 'native combined output', streams: {}, expected: { stdout: null, stderr: null, output: 'probe' } },
    { label: 'explicit streams take precedence', streams: { stdout: 'out', stderr: 'err' }, expected: { stdout: 'out', stderr: 'err' } },
    { label: 'missing output', streams: { aggregated_output: null }, expected: { stdout: null, stderr: null } },
  ])('imports the sanitized 0.180.0-alpha.5.1 records without borrowed identity: $label', ({ streams, expected }) => {
    // Desktop probe 2026-12-28 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.2).
    // Versus 0.178 the governance item shapes are unchanged; the model-level
    // call became `custom_tool_call name="exec"` and a top-level
    // `token_usage_record` appeared. Both must pass through silently.
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/v0.180.0-alpha.5.1-visible.jsonl', FIXTURES)), transcriptPath);
    if (Object.keys(streams).length > 0) {
      const records = fs.readFileSync(transcriptPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
      const command = records.find((record) => record.payload?.item?.type === 'CommandExecution');
      Object.assign(command.payload.item, streams);
      fs.writeFileSync(transcriptPath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    }
    remapRecordTimestampsToFreshTime(transcriptPath);
    // The live UserPromptSubmit lands FIRST (before Stop) and has no transcript
    // position yet; the later transcript must enrich that same row with its
    // order instead of adding a second message for one utterance.
    const live = ingestCodexConversation(
      userPromptPayload({ session_id: V167_SESSION, turn_id: V167_TURN, prompt: 'probe user' }),
      'before_prompt_build',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(live.status).toBe('ok');
    const result = ingestCodexConversation(v167StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error(result.reason);
    // The bounded warning budget stays free for real anomalies.
    expect(result.warnings).toEqual([]);
    expect(result.inserted).toBe(2);
    expect(result.enriched).toBe(1);
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: V167_ROLLOUT });
    if (!listed.ok) throw new Error('list failed');
    expect(listed.observations.map(row => row.kind).sort()).toEqual(['assistant_turn','tool_call','user_turn']);
    const user = listed.observations.find((row) => row.kind === 'user_turn');
    expect(user?.hostTurnId).toBe(V167_TURN);
    expect(user?.sourceOrder).not.toBeNull();        // converged: the transcript supplied the order
    expect(user?.transcriptRecordKey).toBe(`codex|${V167_ROLLOUT}|2`);
    const tool = listed.observations.find((row) => row.kind === 'tool_call');
    // The native `exec-<uuid>` id IS the hook `tool_use_id` id space (G1 bridge).
    expect(tool?.toolUseId).toBe('exec-0b21621e-0000-4000-8000-0000000000a4');
    // The model-level `call_<hex>` id is a different id space: nothing is borrowed.
    expect(tool?.transcriptToolCallId).toBeNull();
    const readFacts = (json: string | null | undefined) => JSON.parse(json ?? 'null')?.facts;
    const facts = readFacts(tool?.sanitizedToolFactsJson);
    expect(facts).toMatchObject({ exitCode: 0, ...expected });
    expect(Object.hasOwn(facts, 'output')).toBe('output' in expected);
    const replay = ingestCodexConversation(v167StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(replay).toMatchObject({ status: 'ok', inserted: 0 });
    const afterReplay = listGovernanceObservations({ workspaceDir, rolloutIdentity: V167_ROLLOUT });
    if (!afterReplay.ok) throw new Error('list failed after replay');
    const matching = afterReplay.observations.filter((row) => row.toolUseId === tool?.toolUseId);
    expect(matching).toHaveLength(1);
    expect(readFacts(matching[0]?.sanitizedToolFactsJson)).toEqual(facts);
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: V167_ROLLOUT });
    expect(checkpoint && 'byteOffset' in checkpoint ? checkpoint.cliVersion : null).toBe('0.180.0-alpha.5.1');
  });
  it('ingests the real 0.167.0-alpha.4.1 transcript through the unchanged production path', () => {
    // Pin `now` inside the 7-day retention window of the fixture's fixed
    // 2026-11-11 capture timestamps: at a later wall-clock `now`, pruneRetention
    // correctly expires the replayed rows and strips visible_text on write.
    const result = ingestCodexConversation(v167StopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome }, now: new Date('2026-11-11T12:00:00.000Z') });
    expect(result.status).toBe('ok');
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: V167_ROLLOUT });
    if (!listed.ok) throw new Error('list failed');
    const kinds = listed.observations.map((row) => row.kind).sort();
    // The real capture decodes both sides of the conversation — this is the
    // contract evidence that justifies extending the ceiling to 0.167.0.
    expect(kinds).toEqual(['assistant_turn', 'user_turn']);
    const assist = listed.observations.find((row) => row.kind === 'assistant_turn');
    expect(assist?.visibleText ?? '').toContain('probe assistant visible reply');
    const checkpoint = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: V167_ROLLOUT });
    expect(checkpoint && 'byteOffset' in checkpoint ? checkpoint : null).toMatchObject({
      cliVersion: '0.167.0-alpha.4.1',
      rootSessionId: V167_SESSION,
      byteOffset: fs.statSync(transcriptPath).size,
    });
  });
});

describe('degradation contract (SPEC §20)', () => {
  it('transcript_path null degrades neutrally without touching the filesystem', () => {
    const port = { read: () => { throw new Error('must_not_read'); } };
    setCodexTranscriptPortForTest(port);
    const result = ingestCodexConversation(stopPayload({ transcript_path: null }), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toBe('transcript_unavailable');
  });

  it('a path outside the Codex home is refused', () => {
    const result = ingestCodexConversation(stopPayload({ transcript_path: path.join(os.tmpdir(), `outside-${ROLLOUT_UUID}.jsonl`) }), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toBe('transcript_path_invalid');
  });

  it('a configured CODEX_HOME that does not exist degrades explicitly', () => {
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: path.join(os.tmpdir(), 'pd-codex-home-missing') } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toBe('codex_home_unavailable');
  });

  it('a missing workspace trajectory.db degrades with an actionable next step', () => {
    fs.rmSync(path.join(workspaceDir, '.state', 'trajectory.db'));
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') expect(result.reason).toBe('trajectory_db_not_found');
  });

  it('fork rollouts stay isolated: a fork transcript ingests under its own rollout identity with parent lineage', () => {
    const forkUuid = '01a048af-336d-7211-b423-eafa97450ea3';
    const forkPath = path.join(path.dirname(transcriptPath), `rollout-2026-08-28T22-03-56-${forkUuid}.jsonl`);
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/fork.jsonl', FIXTURES)), forkPath);
    const result = ingestCodexConversation(
      { ...stopPayload(), transcript_path: forkPath, session_id: forkUuid, turn_id: '01a048af-3440-7c22-97e9-af8d032ea9b0' },
      'turn_complete',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(result.status).toBe('ok');
    // Ingest the parent rollout too — fork and parent observations never merge.
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const forkRows = listed.observations.filter((row) => row.rolloutIdentity === forkUuid);
    const parentRows = listed.observations.filter((row) => row.rolloutIdentity === ROLLOUT_UUID);
    expect(forkRows.length).toBeGreaterThan(0);
    expect(parentRows.length).toBeGreaterThan(0);
    for (const row of forkRows) {
      expect(row.rootSessionId).toBe(forkUuid); // fork session_meta: own session id, forked_from records the parent
    }
  });

  it('subagent rollouts stay isolated from the parent rollout (G1 collision trap)', () => {
    const childUuid = '01a048b0-2f1a-7b61-a630-fdfe2d3eedfe';
    const childPath = path.join(path.dirname(transcriptPath), `rollout-2026-08-28T22-05-01-${childUuid}.jsonl`);
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/subagent-child.jsonl', FIXTURES)), childPath);
    const result = ingestCodexConversation(
      { ...stopPayload(), transcript_path: childPath, session_id: '01a048af-f372-7c33-87be-e1c8b2633c9a' },
      'turn_complete',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(result.status).toBe('ok');
    ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const listed = listGovernanceObservations({ workspaceDir });
    if (!listed.ok) throw new Error('list failed');
    const childRows = listed.observations.filter((row) => row.rolloutIdentity === childUuid);
    expect(childRows.length).toBe(2); // task prompt + final answer
    // Root lineage is the shared parent thread id, but identities never collide.
    for (const row of childRows) expect(row.rootSessionId).toBe('01a048af-f372-7c33-87be-e1c8b2633c9a');
  });
});

describe('hard privacy invariant: unconsented workspace means zero transcript reads (SPEC §10)', () => {
  it('the transcript port receives zero calls when v3 consent is not_present', async () => {
    const { processHookInvocation } = await import('../../src/pd-hook.js');
    const { getDefaultPdConfig } = await import('@principles/core/runtime');
    const unconsentedWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-noconsent-'));
    try {
      fs.mkdirSync(path.join(unconsentedWorkspace, '.pd'), { recursive: true });
      // A real store target exists, so "no writes" is provable, not vacuous.
      fs.mkdirSync(path.join(unconsentedWorkspace, '.state'), { recursive: true });
      initializeCodexRuntimeBaseline(unconsentedWorkspace);
      const config = getDefaultPdConfig();
      config.features['host.codex'].enabled = true;
      fs.writeFileSync(path.join(unconsentedWorkspace, '.pd', 'config.yaml'), JSON.stringify(config));
      writeCodexConsent(unconsentedWorkspace, 'revoked');

      const calls: string[] = [];
      setCodexTranscriptPortForTest({
        read: (canonicalPath: string) => { calls.push(canonicalPath); return { bytes: Buffer.alloc(0), fileSize: 0 }; },
      });
      const payload = JSON.stringify({ ...stopPayload(), cwd: unconsentedWorkspace });
      const result = await processHookInvocation(payload, { CODEX_HOME: codexHome }, unconsentedWorkspace);
      expect(result.stdout).toEqual({});
      expect(result.exitCode).toBe(0);
      // Non-noisy structured fact: bounded line disclosing consent gate.
      expect(result.stderr).toHaveLength(1);
      expect(result.stderr[0]).toContain('reason=consent_not_granted:revoked');
      expect(calls).toEqual([]);
      // No observation side effects either.
      const listed = listGovernanceObservations({ workspaceDir: unconsentedWorkspace });
      if (!listed.ok) throw new Error('list failed');
      expect(listed.observations).toHaveLength(0);
    } finally {
      fs.rmSync(unconsentedWorkspace, { recursive: true, force: true });
    }
  });

  it('negative control: with host.codex enabled and consent granted the same payload DOES reach the transcript boundary', async () => {
    const { processHookInvocation } = await import('../../src/pd-hook.js');
    const { getDefaultPdConfig } = await import('@principles/core/runtime');
    const consentedWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-consented-'));
    try {
      fs.mkdirSync(path.join(consentedWorkspace, '.pd'), { recursive: true });
      fs.mkdirSync(path.join(consentedWorkspace, '.state'), { recursive: true });
      initializeCodexRuntimeBaseline(consentedWorkspace);
      const config = getDefaultPdConfig();
      config.features['host.codex'].enabled = true;
      fs.writeFileSync(path.join(consentedWorkspace, '.pd', 'config.yaml'), JSON.stringify(config));
      // PRI-1262: must pass the FORMAL consent gate to reach the transcript boundary.
      writeGrantedCodexConsent(consentedWorkspace);

      const calls: string[] = [];
      const identities: Array<unknown> = [];
      const fixtureBytes = readFileSync(transcriptPath);
      setCodexTranscriptPortForTest({
        read: (request: { canonicalPath: string; expectedIdentity?: { dev: number; ino: number; size: number; mtimeMs: number } }) => {
          const observedPath: string = request.canonicalPath;
          calls.push(observedPath);
          identities.push(request.expectedIdentity);
          return { bytes: fixtureBytes, fileSize: fixtureBytes.length };
        },
      });
      const payload = JSON.stringify({ ...stopPayload(), cwd: consentedWorkspace });
      const result = await processHookInvocation(payload, { CODEX_HOME: codexHome }, consentedWorkspace);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toEqual({}); // Stop: no hookSpecificOutput — empty stdout contract
      const { realpathSync, statSync } = await import('node:fs');
      const expectedCanonical = (() => { try { return realpathSync.native(transcriptPath); } catch { return realpathSync(transcriptPath); } })();
      expect(calls).toEqual([expectedCanonical]);
      // The orchestrator forwards the validator's captured identity to the
      // read boundary (post-open revalidation contract, PR #1455 review P1).
      const forwarded = identities[0] as { dev: number; ino: number; size: number; mtimeMs: number };
      expect(forwarded).toBeDefined();
      const currentStats = statSync(expectedCanonical);
      expect(forwarded.size).toBe(currentStats.size);
      expect(forwarded.ino).toBe(Number(currentStats.ino));
      const listed = listGovernanceObservations({ workspaceDir: consentedWorkspace });
      if (!listed.ok) throw new Error('list failed');
      expect(listed.observations.length).toBe(6);
    } finally {
      fs.rmSync(consentedWorkspace, { recursive: true, force: true });
    }
  });

  it('refuses a transcript replaced after validation with a structured transcript_replaced degradation (post-open TOCTOU, PR #1455 review P1)', async () => {
    const { processHookInvocation } = await import('../../src/pd-hook.js');
    const { getDefaultPdConfig } = await import('@principles/core/runtime');
    const { TranscriptReplacedError } = await import('../../src/ingestion/transcript-decoder.js');
    const swappedWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-swap-'));
    try {
      fs.mkdirSync(path.join(swappedWorkspace, '.pd'), { recursive: true });
      fs.mkdirSync(path.join(swappedWorkspace, '.state'), { recursive: true });
      initializeCodexRuntimeBaseline(swappedWorkspace);
      const config = getDefaultPdConfig();
      config.features['host.codex'].enabled = true;
      fs.writeFileSync(path.join(swappedWorkspace, '.pd', 'config.yaml'), JSON.stringify(config));
      // PRI-1262: the TOCTOU test must pass the consent gate to reach the
      // transcript boundary where the race fires.
      writeGrantedCodexConsent(swappedWorkspace);

      // A port that simulates the raced window: by the time it opens the file,
      // the object behind the path is NOT the one the validator approved.
      setCodexTranscriptPortForTest({
        read: () => { throw new TranscriptReplacedError(); },
      });
      const payload = JSON.stringify({ ...stopPayload(), cwd: swappedWorkspace });
      const result = await processHookInvocation(payload, { CODEX_HOME: codexHome }, swappedWorkspace);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toEqual({});
      expect(result.stderr[0]).toContain('reason=transcript_replaced');
      expect(result.stderr[0]).toContain('nextAction=');
      const listed = listGovernanceObservations({ workspaceDir: swappedWorkspace });
      if (!listed.ok) throw new Error('list failed');
      expect(listed.observations).toHaveLength(0); // zero bytes were ingested from the unproven object
    } finally {
      setCodexTranscriptPortForTest(null);
      fs.rmSync(swappedWorkspace, { recursive: true, force: true });
    }
  });
});

describe('consent-tiered visible_text bound (PRI-1179)', () => {
  const LONG_TEXT = `${'visible user text '.repeat(24)}end`;

  // A minimal, version-supported rollout: one visible user turn whose text is
  // longer than the bounded 200-char content cap. Timestamps are recent because
  // the store's 7-day retention drops the BODY of expired observations.
  function writeLongUserTranscript(): void {
    const observedAt = new Date(Date.now() - 60_000).toISOString();
    const sessionMeta = JSON.stringify({
      timestamp: observedAt,
      ordinal: 0,
      type: 'session_meta',
      payload: { id: ROLLOUT_UUID, session_id: ROOT_SESSION, timestamp: observedAt, cwd: workspaceDir, cli_version: '0.150.1' },
    });
    const userTurn = JSON.stringify({
      timestamp: observedAt,
      ordinal: 1,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: TURN_1,
        item: { type: 'UserMessage', id: 'msg_long', content: [{ type: 'text', text: LONG_TEXT }] },
      },
    });
    fs.writeFileSync(transcriptPath, `${sessionMeta}\n${userTurn}\n`, 'utf8');
  }

  function storedUserText(): string | null {
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    return listed.observations.find((row) => row.kind === 'user_turn')?.visibleText ?? null;
  }

  it('PRI-1262: no consent record refuses the read entirely (runtime matches health, not a bounded ingest)', () => {
    writeLongUserTranscript();
    fs.rmSync(path.join(workspaceDir, '.state', 'conversation-ingestion-consent.json'), { force: true });
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status !== 'degraded') return;
    expect(result.reason).toBe('consent_not_granted:not_present');
    expect(storedUserText()).toBeNull();
  });

  it('PRI-1262: a revoked record refuses the read with the actual decision', () => {
    writeLongUserTranscript();
    writeCodexConsent(workspaceDir, 'revoked');
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('degraded');
    if (result.status !== 'degraded') return;
    expect(result.reason).toBe('consent_not_granted:revoked');
    expect(storedUserText()).toBeNull();
  });

  it('stays at the bounded cap when the record is granted against an OLDER disclosure', () => {
    writeLongUserTranscript();
    writeCodexConsent(workspaceDir, 'granted', 'g2a-2026-11-01');
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(storedUserText()).toBe(`${LONG_TEXT.slice(0, 200)}___TRUNCATED___`);
  });

  it('stores the full text when the record is granted against the current disclosure', () => {
    writeLongUserTranscript();
    const recorded = recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
    });
    expect(recorded.ok).toBe(true);
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    expect(storedUserText()).toBe(LONG_TEXT);
  });

  it('a consent granted against the superseded g2a disclosure stays bounded', () => {
    writeLongUserTranscript();
    recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      // The version shipped before the disclosure v2 amendment.
      disclosureVersion: 'g2a-2026-08-28',
    });
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    expect(storedUserText()).toBe(`${LONG_TEXT.slice(0, 200)}___TRUNCATED___`);
  });

  it('P1 regression: a full-tier LIVE write and its transcript replay converge', () => {
    recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
    });
    writeLongUserTranscript();

    // 1) live write (UserPromptSubmit) → insert path. It must already store the
    //    full text; a 215-char live row is what caused the replay collision.
    const live = ingestCodexConversation(
      userPromptPayload({ prompt: LONG_TEXT }),
      'before_prompt_build',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(live.status).toBe('ok');
    expect(storedUserText()).toBe(LONG_TEXT);

    // 2) transcript replay → the SAME logical key is compared at the SAME
    //    bound, so it converges (enrich, no new row) instead of a lineage
    //    conflict that would hold the checkpoint.
    const replay = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(replay).toMatchObject({ status: 'ok', inserted: 0, enriched: 1 });
    expect(storedUserText()).toBe(LONG_TEXT);
  });

  it('PRI-1262 review: the LIVE path refuses a revoked ledger — the prompt is never stored', () => {
    // Pre-fix the live hook path wrote the prompt as a bounded user_turn even
    // under a revoked ledger (only the catch-up replay honored the judgment).
    writeCodexConsent(workspaceDir, 'revoked');
    const live = ingestCodexConversation(
      userPromptPayload({ prompt: 'PROMPT-MUST-NOT-BE-STORED' }),
      'before_prompt_build',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(live.status).toBe('degraded');
    if (live.status !== 'degraded') return;
    expect(live.reason).toBe('consent_not_granted:revoked');
    expect(storedUserText()).toBeNull();
  });

  it('PRI-1262 review: the LIVE path refuses an absent ledger (fail closed)', () => {
    fs.rmSync(path.join(workspaceDir, '.state', 'conversation-ingestion-consent.json'), { force: true });
    const live = ingestCodexConversation(
      userPromptPayload({ prompt: 'PROMPT-MUST-NOT-BE-STORED' }),
      'before_prompt_build',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(live.status).toBe('degraded');
    if (live.status !== 'degraded') return;
    expect(live.reason).toBe('consent_not_granted:not_present');
    expect(storedUserText()).toBeNull();
  });
});

describe('§9.1 缺助手轮次 — Stop fires, the assistant turn never arrives', () => {
  // The no-assistant-turn fixture is a verbatim subset of real capture A up to
  // the first turn's UserMessage completion: the turn ended (Stop fired) but
  // the model stream died before any assistant record was flushed.
  beforeEach(() => {
    fs.copyFileSync(new URL('transcripts/no-assistant-turn.jsonl', FIXTURES), transcriptPath);
    remapRecordTimestampsToFreshTime(transcriptPath);
  });

  it('stores ONLY the user turn — nothing is fabricated from last_assistant_message', () => {
    const result = ingestCodexConversation(
      stopPayload({ last_assistant_message: '' }),
      'turn_complete',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      // One logical user turn; the two user channels converge as duplicates.
      expect(result.inserted).toBe(1);
      expect(result.duplicates).toBe(1);
    }
    const listed = listGovernanceObservations({ workspaceDir, rolloutIdentity: ROLLOUT_UUID });
    if (!listed.ok) throw new Error('list failed');
    // Exactly the user turn survives — no assistant_turn, no tool_call row is
    // invented to "complete" the conversation (the payload's empty
    // last_assistant_message must never become evidence).
    expect(listed.observations.map((row) => row.kind)).toEqual(['user_turn']);
    expect(listed.observations[0]?.visibleText ?? '').toContain('echo fixture-tool-a');
  });

  it('Stage-2 context hydrates priorAssistantTurnCount=0 as PROVEN none — never unknown, never fabricated', () => {
    ingestCodexConversation(
      stopPayload({ last_assistant_message: '' }),
      'turn_complete',
      { workspaceDir, env: { CODEX_HOME: codexHome } },
    );
    const hydration = hydrateStage2ContextWithStatus({
      workspaceDir,
      candidate: {
        hostKind: 'codex',
        rolloutIdentity: ROLLOUT_UUID,
        rootSessionId: ROOT_SESSION,
        hostTurnId: TURN_1,
        logicalObservationKey: `codex|${ROLLOUT_UUID}|${TURN_1}|user`,
      },
    });
    // The anchor's transcript provenance gives a total order over an EMPTY
    // prior window: zero is PROVEN, so the gate sees a genuine first-turn
    // correction — not the unprovable `null` reserved for mixed/missing order.
    expect(hydration.status).toBe('hydrated');
    if (hydration.status !== 'hydrated') return;
    expect(hydration.context.priorAssistantTurnCount).toBe(0);
    expect(hydration.context.recentAssistantTurns).toEqual([]);
  });
});

describe('native transcript to semantic correction verdict', () => {
  it.each([
    { text: 'The approved work keeps returning to my desk unstarted. Please carry out the existing decision.', positive: true },
    { text: 'Please submit this document for approval.', positive: false },
  ])('records one semantic verdict and does not duplicate it on replay: $text', async ({ text, positive }) => {
    const config = getDefaultPdConfig();
    config.features.automatic_pain_submission = { category: 'quiet', enabled: true };
    config.runtimeProfiles['pd.default'] = { type: 'pi-ai', provider: 'local-test', model: 'fixture', apiKeyEnv: 'PD_NATIVE_CUE_TEST_KEY', baseUrl: 'http://127.0.0.1:1/v1' };
    config.internalAgents.defaultRuntime = 'pd.default';
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    vi.stubEnv('PD_NATIVE_CUE_TEST_KEY', 'fixture');
    const now = Date.now();
    const prior = 'I paused the approved task to ask for approval again.';
    // A fixed sampled native turn. No prebuilt observation objects or fake DB rows.
    const id = '00000000-0000-4000-8000-000000000002';
    const key = `codex|${ROOT_SESSION}|${id}|user`;
    const meta: unknown = JSON.parse(fs.readFileSync(transcriptPath, 'utf8').split('\n')[0]!);
    const record = (ordinal: number, turn: string, item: object) => ({
      ordinal, timestamp: new Date(now - 3000 + ordinal).toISOString(), type: 'event_msg',
      payload: { type: 'item_completed', thread_id: ROOT_SESSION, turn_id: turn, item },
    });
    const transcript = [meta,
      record(1, TURN_1, { type: 'AgentMessage', id: 'msg_prior', phase: 'final_answer', content: [{ type: 'Text', text: prior }] }),
      record(2, id, { type: 'UserMessage', id: 'user_2', content: [{ type: 'text', text, text_elements: [] }] }),
    ];
    fs.writeFileSync(transcriptPath, transcript.map(row => JSON.stringify(row)).join('\n') + '\n');
    const ingest = () => ingestCodexConversation(stopPayload({ turn_id: id }), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(ingest().status).toBe('ok');
      expect(db.prepare('SELECT visible_text, completeness, host_turn_id FROM governance_observations WHERE logical_key=?').get(key))
        .toEqual({ visible_text: text, completeness: 'complete', host_turn_id: id });
      const feedback = () => db.prepare('SELECT recalled,outcome FROM governance_cue_feedback WHERE detection_key=?').all(key);
      expect(feedback()).toEqual([{ recalled: 0, outcome: 'unknown' }]);
      const classifier = vi.fn(async (utterance: string) => {
        expect(utterance).toBe(text);
        return { is_feedback: positive, type: positive ? 'correction' as const : 'none' as const, confidence: 0.98, reason: positive ? 'Approved work was left undone.' : 'Ordinary request.' };
      });
      const cycle = () => runStage2CorrectionCycle({ workspaceDir, discoveryHost: 'codex', classifier, now: new Date() });
      expect((await cycle()).admitted).toBe(positive ? 1 : 0);
      ingest();
      await cycle();
      expect(classifier).toHaveBeenCalledTimes(1);
      expect(feedback()).toEqual([{ recalled: 0, outcome: positive ? 'miss' : 'tn' }]);
      const admitted = db.prepare("SELECT canonical_pain_id FROM governance_signal_admissions WHERE logical_observation_key=? AND decision='admitted'").all(key);
      expect(admitted).toEqual(positive ? [{ canonical_pain_id: expect.any(String) }] : []);
    } finally {
      db.close();
      invalidatePainSignalBridge(workspaceDir);
      vi.unstubAllEnvs();
    }
  });
});
