import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenClawHostRuntime } from '../src/host-runtime/openclaw-host-runtime.js';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';

const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) fs.rmSync(workspace, { recursive: true, force: true });
});

describe('OpenClaw shared pain readiness boundary', () => {
  it.each(['missing', 'corrupt', 'malformed', 'wrong-index-predicate'] as const)('does not run host enrichment or continuation when the trajectory database is %s', async (state) => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-openclaw-${state}-`));
    workspaces.push(workspaceDir);
    if (state === 'corrupt') {
      fs.mkdirSync(path.join(workspaceDir, '.state'));
      fs.writeFileSync(path.join(workspaceDir, '.state', 'trajectory.db'), 'not sqlite');
    } else if (state === 'malformed') {
      fs.mkdirSync(path.join(workspaceDir, '.state'));
      const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
      db.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY); CREATE TABLE tool_calls (id INTEGER PRIMARY KEY); CREATE TABLE pain_events (id INTEGER PRIMARY KEY, canonical_pain_id TEXT); CREATE UNIQUE INDEX idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE canonical_pain_id IS NOT NULL;');
      db.close();
    } else if (state === 'wrong-index-predicate') {
      fs.mkdirSync(path.join(workspaceDir, '.state'));
      const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
      db.exec(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE tool_calls (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, gfi_before REAL, gfi_after REAL, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL);
        CREATE TABLE pain_events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);
        CREATE UNIQUE INDEX idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE score > 50;`);
      db.close();
    }
    const painEnrichmentProvider = vi.fn(() => ({}));
    const onAfterToolResult = vi.fn();
    const runtime = createOpenClawHostRuntime({
      beforePromptBuild: async () => undefined,
      painEnrichmentProvider,
      onAfterToolResult,
    });

    // PRI-1137 final review P1-4: the dispatch no longer resolves to an
    // opaque void — it returns the shared kernel's degradation facts so the
    // registration layer can warn and record an HONEST hook execution.
    const degraded = await runtime.dispatchAfterToolCall(
      { toolName: 'write_file', params: { file_path: 'src/a.ts' }, error: 'denied' },
      { workspaceDir, sessionId: 'session-readiness' },
    );
    expect(degraded.outcome).toBe('unavailable');
    expect(degraded.warnings.length).toBeGreaterThan(0);
    expect(degraded.warnings.join('; ')).toMatch(/trajectory/);
    expect(typeof degraded.nextAction).toBe('string');

    expect(painEnrichmentProvider).not.toHaveBeenCalled();
    expect(onAfterToolResult).not.toHaveBeenCalled();
    expect(fs.readdirSync(workspaceDir)).toEqual(state === 'missing' ? [] : ['.state']);
  });
});

// ── PD Phase 1.5 (review round 2): formal-hook Turn→ToolCall association ───
// The REAL adapter dispatch (never a direct DB writer call) must forward the
// host runId into the shared evidence writer's turn_id, so the exact join to
// assistant_turns.run_id lands for formal-hook runs.
describe('Phase 1.5: formal-hook forwards host runId as turn_id', () => {
  function workspaceWithCanonicalTrajectory(): string {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-turn-'));
    workspaces.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    applyTrajectorySchemaBase(db);
    // The assistant turn for run-42 already exists (llm.ts writes it with
    // the host runId) — the tool call must join to it by turn_id = run_id.
    db.prepare("INSERT INTO assistant_turns (session_id, run_id, provider, model, sanitized_text, usage_json, empathy_signal_json, created_at) VALUES ('session-turn', 'run-42', 'p', 'm', 'b', '{}', '{}', '2026-11-30T00:00:00.000Z')").run();
    db.close();
    return workspaceDir;
  }

  it('a formal dispatch with a host runId persists tool_calls.turn_id = run-42 and joins assistant_turns.run_id', async () => {
    const workspaceDir = workspaceWithCanonicalTrajectory();
    const runtime = createOpenClawHostRuntime({
      beforePromptBuild: async () => undefined,
      painEnrichmentProvider: () => ({ event: 'tool_failure', confidence: 0.9, reason: 'denied' }),
      onAfterToolResult: () => undefined,
    });
    await runtime.dispatchAfterToolCall(
      { toolName: 'write_file', params: { file_path: 'src/a.ts' }, error: 'denied', runId: 'run-42', toolCallId: 'tool-call-42' },
      { workspaceDir, sessionId: 'session-turn', modelProviderId: 'openclaw-test-provider', modelId: 'openclaw-test-model', contextTokenBudget: 8192 },
    );
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT turn_id, tool_use_id, host_kind, created_at FROM tool_calls WHERE session_id = ?').get('session-turn') as { turn_id?: string | null; tool_use_id?: string | null; host_kind?: string | null; created_at?: string };
      expect(row.turn_id).toBe('run-42');
      expect(row.tool_use_id).toBe('tool-call-42');
      expect(row.host_kind).toBe('openclaw');
      const joined = db.prepare('SELECT COUNT(*) AS n FROM tool_calls tc JOIN assistant_turns aturn ON aturn.run_id = tc.turn_id').get() as { n: number };
      expect(joined.n).toBe(1); // exact association, not a timestamp window
      const environment = db.prepare('SELECT session_id, capture_kind, host_kind, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, capture_schema_version, captured_at, payload_json, payload_sha256 FROM environment_snapshots').all() as Record<string, unknown>[];
      expect(environment).toHaveLength(1);
      expect(environment[0]).toMatchObject({ session_id: 'session-turn', capture_kind: 'after_tool_call', host_kind: 'openclaw', capture_schema_version: 'pd-environment-snapshot.v1', host_version: null, repo_commit: null, workspace_state_digest: null });
      expect(environment[0]!.runtime_version).toBe(process.version);
      expect(environment[0]!.agent_config_digest).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      expect(environment[0]!.model_config_digest).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      expect(environment[0]!.feature_flags_digest).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      expect(JSON.parse(String(environment[0]!.payload_json))).not.toHaveProperty('apiKey');
      expect(environment[0]!.payload_sha256).toBe(createHash('sha256').update(String(environment[0]!.payload_json), 'utf8').digest('hex'));
      expect(environment[0]!.captured_at).toBe(row.created_at);
    } finally {
      db.close();
    }
  });

  it('a formal dispatch WITHOUT a host runId persists NULL (unknown stays unknown)', async () => {
    const workspaceDir = workspaceWithCanonicalTrajectory();
    const runtime = createOpenClawHostRuntime({
      beforePromptBuild: async () => undefined,
      painEnrichmentProvider: () => ({ event: 'tool_failure', confidence: 0.9, reason: 'denied' }),
      onAfterToolResult: () => undefined,
    });
    await runtime.dispatchAfterToolCall(
      { toolName: 'write_file', params: { file_path: 'src/a.ts' }, error: 'denied' },
      { workspaceDir, sessionId: 'session-turn' },
    );
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT turn_id FROM tool_calls WHERE session_id = ?').get('session-turn') as { turn_id?: string | null };
      expect(row.turn_id).toBeNull();
    } finally {
      db.close();
    }
  });
});
