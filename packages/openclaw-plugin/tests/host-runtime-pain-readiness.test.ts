import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenClawHostRuntime, toolModelEvidence } from '../src/host-runtime/openclaw-host-runtime.js';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { formatForwardObservationAuthorizationFixture } from '../../../tests/helpers/forward-authorization-fixture.js';
const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-e0-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;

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
    fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'), formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'));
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
      // PRI-1333 cutover: OpenClaw after-tool evidence no longer mints the
      // retired session-first/after-tool environment row. Event-scoped rows
      // are proven separately on the PreToolUse production path below.
      const environment = db.prepare('SELECT capture_kind FROM environment_snapshots').all() as Record<string, unknown>[];
      expect(environment).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('a formal dispatch without a host session writes evidence but never claims placeholder first-writer provenance', async () => {
    const workspaceDir = workspaceWithCanonicalTrajectory();
    const runtime = createOpenClawHostRuntime({
      beforePromptBuild: async () => undefined,
      painEnrichmentProvider: () => ({ event: 'tool_failure', confidence: 0.9, reason: 'denied' }),
    });
    await runtime.dispatchAfterToolCall(
      { toolName: 'write_file', params: { file_path: 'src/no-session.ts' }, error: 'denied', runId: 'run-no-session', toolCallId: 'tool-no-session' },
      { workspaceDir },
    );
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE session_id = ?').get('openclaw:session-unavailable')).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM evidence_write_provenance').get()).toEqual({ n: 0 });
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

describe('PRI-1333 OpenClaw forward Pre identity contract', () => {
  it('persists an identity-incomplete pre-gate opportunity without fabricating native ids or close evidence', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-forward-pre-'));
    workspaces.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'), formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'));
    const setup = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    applyTrajectorySchemaBase(setup);
    setup.close();
    const runtime = createOpenClawHostRuntime({
      beforePromptBuild: async () => undefined,
    });

    await runtime.dispatchBeforeToolCall(
      { toolName: 'write_file', params: { file_path: 'forward-openclaw.txt' }, toolUseId: 'uncontracted-dynamic-id', runId: 'uncontracted-run' },
      { workspaceDir, sessionId: 'session-openclaw-forward' },
    );

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const rows = db.prepare('SELECT host_kind, host_session_id, turn_id, native_tool_call_id, identity_status, identity_reason, close_state, behavior_classification, params_json FROM observation_opportunities').all() as Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(String(rows[0]!.params_json)).toContain('forward-openclaw.txt');
      expect(rows[0]).toMatchObject({
        host_kind: 'openclaw',
        host_session_id: 'session-openclaw-forward',
        turn_id: null,
        native_tool_call_id: null,
        identity_status: 'incomplete',
        close_state: 'OPEN',
        behavior_classification: 'UNEVALUATED',
      });
      expect(String(rows[0].identity_reason)).toContain('host_pre_identity_unproven');
      const eventEnvironment = db.prepare('SELECT opportunity_id, capture_kind, capture_schema_version FROM environment_snapshots').all() as Record<string, unknown>[];
      expect(eventEnvironment).toHaveLength(1);
      expect(eventEnvironment[0]).toMatchObject({ capture_kind: 'before_tool_call', capture_schema_version: 'pd-environment-snapshot.v2' });
    } finally {
      db.close();
    }
  });
});

it('binds a native model tool call and clean repository to the authorized pre-gate row only', async () => {
  const workspaceDir = workspaceWithCanonicalTrajectory();
  fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
    formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceDir, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(workspaceDir, '.gitignore'), '.state/\n.pd/\n');
  git('add', '.gitignore');
  git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','-c','commit.gpgSign=false','commit','-qm','fixture');
  const toolModels = toolModelEvidence();
  const runtime = createOpenClawHostRuntime({onAfterToolResult:()=>undefined,hostVersion:'2026.12.1', toolModels, beforePromptBuild: async () => undefined});
  const ctx = {workspaceDir, sessionId:'s1'};
  const output = { runId:'r1', model:'synthetic', provider:'fixture', lastAssistant:{
    content:[{type:'toolCall', id:'c1', name:'write_file'}]} };
  toolModels.observe(output, ctx, workspaceDir);
  await runtime.dispatchBeforeToolCall({toolName:'write_file',toolCallId:'c1',runId:'r1',params:{}}, {...ctx,toolName:'write_file',toolCallId:'c1',runId:'r1'});
  await runtime.dispatchAfterToolCall({toolName:'write_file',params:{},toolCallId:'c1',runId:'r1',result:'ok'},ctx);
  const evidenceKey = { ...ctx, toolName: 'write_file', toolCallId:'c1' };
  expect(toolModels.read({...evidenceKey, sessionId:'other'})).toBeUndefined();
  expect(toolModels.read({...evidenceKey, turnId:'other'})).toBeUndefined();
  toolModels.observe({...output,runId:'conflict'},ctx,workspaceDir);
  expect(toolModels.read(evidenceKey)).toBeUndefined();
  const replacement = toolModelEvidence();
  replacement.observe(output,ctx,workspaceDir);
  expect(replacement.read(evidenceKey)?.runId).toBe('r1');
  fs.writeFileSync(path.join(workspaceDir,'.state','forward-observation-authorization.json'),
    formatForwardObservationAuthorizationFixture(workspaceDir,forwardFixtureNonce,'2098-01-01T00:00:00.000Z'));
  expect(replacement.read(evidenceKey)).toBeUndefined();
  fs.writeFileSync(path.join(workspaceDir,'untracked.txt'),'dirty');
  await runtime.dispatchBeforeToolCall({toolName:'write_file',toolCallId:'c2',runId:'wrong',params:{}}, {...ctx,toolName:'write_file',toolCallId:'c2',runId:'r2'});
  const db = new Database(path.join(workspaceDir,'.state','trajectory.db'),{readonly:true});
  try {
    const rows=db.prepare('SELECT e.*,o.turn_id,o.identity_status,o.correlation_status FROM environment_snapshots e JOIN observation_opportunities o USING(opportunity_id) ORDER BY e.id').all();
    expect(rows[0]).toMatchObject({identity_status:'complete',correlation_status:'linked_exact',host_version:'2026.12.1',repo_commit:git('rev-parse','HEAD'),turn_id:'r1',
      model_config_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), workspace_state_digest:expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      runtime_version:expect.any(String),agent_config_digest:expect.any(String),feature_flags_digest:expect.any(String)});
    expect(rows[1]).toMatchObject({identity_status:'incomplete',workspace_state_digest:null,model_config_digest:null,turn_id:null});
  } finally { db.close(); }
});

});
