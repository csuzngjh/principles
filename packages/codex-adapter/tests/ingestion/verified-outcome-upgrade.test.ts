/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-01 — transcript verified-outcome upgrade
 * wiring (production orchestrator level).
 *
 * Proves the Stop ingestion path upgrades/inserts tool_calls rows with the
 * host-verified exit codes (the only authorized source of real exit codes on
 * Codex), including the exec→Bash host-name mapping, and that a pre-existing
 * unknown live row is upgraded rather than duplicated.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeGrantedCodexConsent } from '../helpers/consent.js';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ingestCodexConversation, setCodexTranscriptPortForTest } from '@principles/codex-adapter';
import { initializeCodexRuntimeBaseline } from '../helpers/runtime-baseline.js';

const FIXTURES = new URL('../fixtures/g1-contract/', import.meta.url);
const ROLLOUT_UUID = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const ROOT_SESSION = '01a048ae-b2a5-71a1-9faf-0226980f98ff';
const TOOL_USE_ID = 'exec-db1bff81-f42e-45f8-91ce-e87480fa15d9';

let workspaceDir: string;
let codexHome: string;
let transcriptPath: string;

/** Fixture variant of the G1 final-turn transcript with a FAILED command (exit_code 1). */
function failingTranscript(): string {
  const source = fs.readFileSync(fs.realpathSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES)), 'utf8');
  return source
    .replace('"status":"completed"', '"status":"failed"')
    .replace(/"exit_code":\s*0/, '"exit_code": 1')
    .replace('"exit_code":0', '"exit_code":1');
}

function stopPayload(): Record<string, unknown> {
  return {
    session_id: ROOT_SESSION,
    turn_id: '01a048ae-b344-7eb2-804b-a2fa34302fb3',
    transcript_path: transcriptPath,
    cwd: 'D:\\ws\\probe',
    hook_event_name: 'Stop',
    model: 'gpt-5.6-sol',
    permission_mode: 'bypassPermissions',
    stop_hook_active: false,
  };
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-verified-upgrade-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  writeGrantedCodexConsent(workspaceDir);
  initializeCodexRuntimeBaseline(workspaceDir);
  codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-verified-home-'));
  const sessions = path.join(codexHome, 'sessions', '2026', '08', '28');
  fs.mkdirSync(sessions, { recursive: true });
  transcriptPath = path.join(sessions, `rollout-2026-08-28T22-03-23-${ROLLOUT_UUID}.jsonl`);
});

afterEach(() => {
  setCodexTranscriptPortForTest(null);
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
});

function toolCallsRows(): Array<Record<string, unknown>> {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return db.prepare('SELECT tool_name, outcome, exit_code, tool_use_id, params_json, created_at FROM tool_calls ORDER BY id').all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

const TOOL_TURN = '01a048ae-b344-7eb2-804b-a2fa34302fb3';

function nativeToolCall(id: string, name: string) {
  return { type: 'response_item', payload: {
    type: 'function_call', call_id: id, name,
    internal_chat_message_metadata_passthrough: { turn_id: TOOL_TURN },
  } };
}

function nativeCommandCompletion(id: string, exitCode: number | null, command: string) {
  return { type: 'event_msg', payload: { type: 'item_completed', turn_id: TOOL_TURN,
    item: { type: 'CommandExecution', id, exit_code: exitCode, command: [command] },
  } };
}

function writeNativeTranscript(records: readonly object[]): void {
  const meta = { type: 'session_meta', payload: {
    session_id: ROOT_SESSION, id: ROOT_SESSION, cli_version: '0.179.0-alpha.5.1',
  } };
  fs.writeFileSync(transcriptPath, [meta, ...records]
    .map((record, ordinal) => JSON.stringify({ ...record, ordinal })).join('\n') + '\n');
}

function seedUnknownCommand(id: string, command: string): void {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, exit_code, params_json, result_preview, created_at, tool_use_id, host_kind, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ROOT_SESSION, 'Bash', 'unknown', null, JSON.stringify({ command }), 'fixture', new Date().toISOString(), id, 'codex', TOOL_TURN);
  } finally {
    db.close();
  }
}

describe('CR-01 transcript verified-outcome upgrade (production orchestrator)', () => {
  it.each([true, false])('uses the native command completion as Bash even without an exact model-parent link (match=%s)', (match) => {
    // 0.179.0-alpha.5.1 on-device probe: the Pre hook calls this Bash,
    // while the transcript can carry a matching function_call model ID or a different parent ID.
    const transcript = failingTranscript()
      .replace('0.150.1', '0.179.0-alpha.5.1')
      .replace('custom_tool_call', 'function_call')
      .replace(/"name":\s*"exec"/, '"name":"exec_command"')
      .replace('call_CYLni3uCUFlFtk3fQ3z1pxgJ', match ? TOOL_USE_ID : 'other');
    fs.writeFileSync(transcriptPath, transcript);
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    expect(toolCallsRows()).toMatchObject([{
      tool_name: 'Bash', outcome: 'failure', exit_code: 1, tool_use_id: TOOL_USE_ID,
    }]);
  });
  it('upgrades the actual Bash row when a normal read precedes the command in the same turn', () => {
    seedUnknownCommand('cmd-1', 'echo fixture');
    writeNativeTranscript([
      nativeToolCall('read-1', 'read_file'),
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'read-1', output: 'fixture' } },
      nativeToolCall('cmd-1', 'exec_command'),
      nativeCommandCompletion('cmd-1', 0, 'echo fixture'),
    ]);
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    expect(toolCallsRows()).toMatchObject([
      { tool_name: 'Bash', outcome: 'success', exit_code: 0, tool_use_id: 'cmd-1' },
    ]);
    expect(ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } }).status).toBe('ok');
    expect(toolCallsRows()).toHaveLength(1);
  });

  it('preserves each command exit code when native completions arrive in reverse order', () => {
    seedUnknownCommand('cmd-1', 'fixture command one');
    seedUnknownCommand('cmd-2', 'fixture command two');
    writeNativeTranscript([
      nativeToolCall('cmd-1', 'exec_command'),
      nativeToolCall('cmd-2', 'exec_command'),
      nativeCommandCompletion('cmd-2', 0, 'fixture command two'),
      nativeCommandCompletion('cmd-1', 7, 'fixture command one'),
    ]);
    expect(ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } }).status).toBe('ok');
    expect(toolCallsRows()).toMatchObject([
      { tool_name: 'Bash', outcome: 'failure', exit_code: 7, tool_use_id: 'cmd-1' },
      { tool_name: 'Bash', outcome: 'success', exit_code: 0, tool_use_id: 'cmd-2' },
    ]);
  });

  it('does not invent a success or failure when no verified native exit code exists', () => {
    seedUnknownCommand('cmd-1', 'echo fixture');
    writeNativeTranscript([nativeToolCall('cmd-1', 'exec_command'), nativeCommandCompletion('cmd-1', null, 'echo fixture')]);
    expect(ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } }).status).toBe('ok');
    expect(toolCallsRows()).toMatchObject([
      { tool_name: 'Bash', outcome: 'unknown', exit_code: null, tool_use_id: 'cmd-1' },
    ]);
  });

  it('inserts a verified success row for the fixture command (exit 0) with the Bash host name', () => {
    fs.copyFileSync(fs.realpathSync(new URL('transcripts/normal-tool-final-turn.jsonl', FIXTURES)), transcriptPath);
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const rows = toolCallsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool_name: 'Bash', outcome: 'success', exit_code: 0, tool_use_id: TOOL_USE_ID });
    expect(JSON.parse(String(rows[0]!.params_json))).toEqual({ command: 'echo fixture-tool-a' });
  });

  it('inserts a verified failure row (exit 1) for a failed fixture command', () => {
    fs.writeFileSync(transcriptPath, failingTranscript());
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const rows = toolCallsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool_name: 'Bash', outcome: 'failure', exit_code: 1, tool_use_id: TOOL_USE_ID });
  });

  it('upgrades a pre-existing SAME-HOST unknown live row instead of duplicating it', () => {
    // Live PostToolUse observation of the same call: text-only → unknown,
    // stamped with the producing host (today's live writer always stamps).
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, exit_code, params_json, result_preview, created_at, tool_use_id, host_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ROOT_SESSION, 'Bash', 'unknown', null, '{"invocation":"probe"}', 'probe raw text', new Date().toISOString(), TOOL_USE_ID, 'codex');
    db.close();

    fs.writeFileSync(transcriptPath, failingTranscript());
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const rows = toolCallsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool_name: 'Bash', outcome: 'failure', exit_code: 1, tool_use_id: TOOL_USE_ID });
  });

  it('R4/P2: a WorkBuddy-stamped row with the same identity is NOT matched by the Codex upgrade — both records stay independent', () => {
    // The WorkBuddy live writer stamped this unknown row in a shared
    // workspace; the Codex transcript upgrade must not claim or upgrade it.
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, exit_code, params_json, result_preview, created_at, tool_use_id, host_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ROOT_SESSION, 'Bash', 'unknown', null, '{"invocation":"wb-probe"}', 'workbuddy raw text', new Date().toISOString(), TOOL_USE_ID, 'workbuddy');
    db.close();

    fs.writeFileSync(transcriptPath, failingTranscript());
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const db2 = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const all = db2.prepare('SELECT outcome, exit_code, host_kind FROM tool_calls ORDER BY id').all() as Array<{ outcome: string; exit_code: number | null; host_kind: string | null }>;
      expect(all).toHaveLength(2);
      expect(all.find(row => row.host_kind === 'workbuddy')).toMatchObject({ outcome: 'unknown' });
      expect(all.find(row => row.host_kind === 'codex')).toMatchObject({ outcome: 'failure', exit_code: 1 });
    } finally {
      db2.close();
    }
  });

  it('R3/P2: a LEGACY host_kind=NULL row with the same identity is never claimed — the verified fact lands as its own attributed row', () => {
    // Pre-attribution live observation (written before the host_kind column
    // existed): identity collision must not let Codex implicitly adopt it.
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, exit_code, params_json, result_preview, created_at, tool_use_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ROOT_SESSION, 'Bash', 'unknown', null, '{"invocation":"probe"}', 'probe raw text', new Date().toISOString(), TOOL_USE_ID);
    db.close();

    fs.writeFileSync(transcriptPath, failingTranscript());
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(result.status).toBe('ok');
    const db2 = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const all = db2.prepare('SELECT outcome, exit_code, host_kind FROM tool_calls ORDER BY id').all() as Array<{ outcome: string; exit_code: number | null; host_kind: string | null }>;
      expect(all).toHaveLength(2);
      expect(all[0]).toMatchObject({ outcome: 'unknown', host_kind: null });
      expect(all[1]).toMatchObject({ outcome: 'failure', exit_code: 1, host_kind: 'codex' });
    } finally {
      db2.close();
    }
  });

  it('replaying the same Stop does not duplicate the verified row (idempotent)', () => {
    fs.writeFileSync(transcriptPath, failingTranscript());
    const first = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(first.status).toBe('ok');
    const second = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome } });
    expect(second.status).toBe('ok');
    expect(toolCallsRows()).toHaveLength(1);
  });
});

/**
 * PRI-1378: when a transcript is re-read (e.g. a from-zero catch-up of an old
 * rollout), the INSERTed evidence row must carry the record's OWN event time —
 * the replay/write clock must not pass itself off as the event time. Records
 * without a trustworthy timestamp keep the documented write-time stamp.
 */
describe('PRI-1378 replay rows never pass replay time off as event time', () => {
  const REPLAY_NOW = new Date('2027-01-02T00:00:00.000Z');

  it('stamps the inserted row with the record native time when the record proved one', () => {
    writeNativeTranscript([
      nativeToolCall('cmd-1', 'exec_command'),
      { type: 'event_msg', timestamp: '2026-12-27T00:50:34.653Z', payload: { type: 'item_completed', turn_id: TOOL_TURN,
        item: { type: 'CommandExecution', id: 'cmd-1', exit_code: 0, command: ['echo fixture'] } } },
    ]);
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome }, now: REPLAY_NOW });
    expect(result.status).toBe('ok');
    const rows = toolCallsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool_name: 'Bash', outcome: 'success', exit_code: 0, created_at: '2026-12-27T00:50:34.653Z' });
  });

  it('keeps the write-time stamp when the record carries no timestamp', () => {
    writeNativeTranscript([
      nativeToolCall('cmd-1', 'exec_command'),
      nativeCommandCompletion('cmd-1', 0, 'echo fixture'),
    ]);
    const result = ingestCodexConversation(stopPayload(), 'turn_complete', { workspaceDir, env: { CODEX_HOME: codexHome }, now: REPLAY_NOW });
    expect(result.status).toBe('ok');
    const rows = toolCallsRows();
    expect(rows).toHaveLength(1);
    const createdAt = Date.parse(String(rows[0]!.created_at));
    expect(Number.isFinite(createdAt)).toBe(true);
    // The writer stamps its own clock, not the pipeline's replay `now`.
    expect(Math.abs(createdAt - Date.now())).toBeLessThan(120_000);
    expect(String(rows[0]!.created_at)).not.toBe(REPLAY_NOW.toISOString());
  });
});
