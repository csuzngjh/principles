import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { getDefaultPdConfig, SqliteActivationStateStore, SqliteApprovalQueueStore, SqliteConnection, summarizeRuleCodeShadowEvents } from '@principles/core/runtime';
import { createStepRegistry, defineFeature } from '../../principles-core/tests/bdd/support/vitest-bdd.js';
import { resolveFeaturePath } from '../../principles-core/tests/bdd/support/repo-root.js';
import { initializeCodexRuntimeBaseline } from './helpers/runtime-baseline.js';
import { formatForwardObservationAuthorizationFixture } from '@principles/core/runtime/forward-observation-scope';

const dirs: string[] = [];
function workspace(enabled = true): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-production-')); dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig(); config.features['host.codex'].enabled = enabled;
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  return root;
}
function invoke(payload: unknown, options: { stripForwardNonce?: boolean } = {}) {
  // fileURLToPath instead of import.meta.dirname: dirname needs Node >=20.11
  // while ADR-0020 declares Node >=20 for the host runtime.
  const hookEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'pd-hook.js');
  const cwd = typeof payload === 'object' && payload !== null && typeof Reflect.get(payload, 'cwd') === 'string'
    ? Reflect.get(payload, 'cwd') as string
    : process.cwd();
  // The production hook deliberately prefers an initialized user-level Codex
  // workspace. On a development machine that workspace may really exist (and
  // may be an old v2 database), so an unsandboxed child would test the user's
  // machine instead of this fixture. Pin every home-derived root into the
  // fixture while leaving the production resolution logic itself intact.
  const sandboxHome = path.join(cwd, '.test-home');
  fs.mkdirSync(sandboxHome, { recursive: true });
  const env = { ...process.env };
  delete env.CODEX_HOME;
  delete env.PD_EXPERIMENT_ROOT;
  if (options.stripForwardNonce === true) delete env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE;
  env.HOME = sandboxHome;
  env.USERPROFILE = sandboxHome;
  return spawnSync(process.execPath, [hookEntry], { input: JSON.stringify(payload), encoding: 'utf8', env });
}
function realCodexConfigFingerprint(): string | null {
  const file = path.join(os.homedir(), '.codex', 'config.toml');
  return fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
}
function base(root: string) { return { session_id: 'codex-session-523', turn_id: 'codex-turn-523', transcript_path: null, cwd: root, model: 'gpt-5.6', permission_mode: 'default' }; }
async function artifact(root: string, input: { id: string; kind: 'principle' | 'rule'; principleId: string; ruleId?: string; content: object; channel: 'prompt' | 'code_tool_hook'; action: 'prompt_activate' | 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate'; target: string }) {
  initializeCodexRuntimeBaseline(root);
  const connection = new SqliteConnection(root);
  try {
    const now = new Date().toISOString();
    connection.getDb().prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, input.kind, `task-${input.id}`, input.principleId, input.ruleId ?? null, '[]', 'validated', JSON.stringify(input.content), now, now);
    await new SqliteActivationStateStore(connection).recordActivation({ activationId: `act-${input.id}`, idempotencyKey: `${input.id}::${input.channel}`, artifactId: input.id, channel: input.channel, action: input.action, targetRef: input.target, activatedAt: now, deactivatedAt: null });
  } finally { connection.close(); }
}
function trajectory(root: string): void {
  initializeCodexRuntimeBaseline(root);
}
function readRuleHostEvaluated(root: string): { ts: string; type: string; category: string; sessionId: string | undefined; data: Record<string, unknown> }[] {
  const logsDir = path.join(root, '.state', 'logs');
  if (!fs.existsSync(logsDir)) return [];
  const rows: { ts: string; type: string; category: string; sessionId: string | undefined; data: Record<string, unknown> }[] = [];
  for (const file of fs.readdirSync(logsDir).filter(name => name.startsWith('events_') && name.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(logsDir, file), 'utf8').split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      const parsed = JSON.parse(line) as { type?: string };
      if (parsed.type === 'rulehost_evaluated') rows.push(parsed as { ts: string; type: string; category: string; sessionId: string | undefined; data: Record<string, unknown> });
    }
  }
  return rows;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('pd-hook executable shared MVP paths', () => {
  it('injects a real owner-approved prompt activation from SQLite', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-prompt-523', kind: 'principle', principleId: 'P_CODEX_PROMPT_523', content: { principleId: 'P_CODEX_PROMPT_523', text: 'UNIQUE_CODEX_PROMPT_DIRECTIVE_523' }, channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_CODEX_PROMPT_523' });
    const result = invoke({ ...base(root), hook_event_name: 'UserPromptSubmit', prompt: 'help' });
    expect(result.status).toBe(0); expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: expect.stringContaining('UNIQUE_CODEX_PROMPT_DIRECTIVE_523') } });
  });

  it('E0 scope gate: an ordinary production-shaped workspace without synthetic fixture authorization writes no forward rows', () => {
    const root = workspace(); trajectory(root);
    const scopeFile = path.join(root, '.state', 'forward-observation-authorization.json');
    fs.rmSync(scopeFile);
    const payload = { ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'unauthorized-forward.txt'), content: 'x' }, tool_use_id: 'call-unauthorized' };
    expect(invoke(payload).status).toBe(0);
    const validFixture = formatForwardObservationAuthorizationFixture(root, 'pri1333-e0-fixture-nonce-012345', '2099-01-01T00:00:00.000Z');
    fs.writeFileSync(scopeFile, validFixture.replace('pri1333-e0-fixture-nonce-012345', 'wrong-nonce-0123456789'));
    expect(invoke({ ...payload, tool_use_id: 'call-unauthorized-2' }).status).toBe(0);
    // Copied valid-looking fixture bytes are still insufficient without the
    // process-held nonce capability. This is the confused-deputy case.
    fs.writeFileSync(scopeFile, validFixture);
    expect(invoke({ ...payload, tool_use_id: 'call-unauthorized-3' }, { stripForwardNonce: true }).status).toBe(0);
    const expiredFixture = validFixture.replace('2099-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
    fs.writeFileSync(scopeFile, expiredFixture);
    expect(invoke({ ...payload, tool_use_id: 'call-unauthorized-4' }).status).toBe(0);
    // Even with the process nonce, bytes bound to ROOT cannot authorize a
    // different workspace: workspaceDigest is part of the capability check.
    const copiedWorkspace = workspace(); trajectory(copiedWorkspace);
    fs.writeFileSync(path.join(copiedWorkspace, '.state', 'forward-observation-authorization.json'), validFixture);
    expect(invoke({ ...base(copiedWorkspace), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(copiedWorkspace, 'copied-marker.txt'), content: 'x' }, tool_use_id: 'call-unauthorized-5' }).status).toBe(0);
    const verify = new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(verify.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 0 });
      expect(verify.prepare('SELECT COUNT(*) AS n FROM environment_snapshots WHERE opportunity_id IS NOT NULL').get()).toEqual({ n: 0 });
    } finally {
      verify.close();
    }
    const copiedVerify = new Database(path.join(copiedWorkspace, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect(copiedVerify.prepare('SELECT COUNT(*) AS n FROM observation_opportunities').get()).toEqual({ n: 0 });
    } finally {
      copiedVerify.close();
    }
  });


  it('PRI-1333 Stop records only candidate close evidence, never NO_PAIN_SIGNAL, and duplicate Stop is idempotent', () => {
    const root = workspace(); trajectory(root);
    const pre = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'close.txt'), content: 'x' }, tool_use_id: 'call-close' });
    expect(pre.status).toBe(0);
    const stopPayload = { ...base(root), hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' };
    const firstStop = invoke(stopPayload);
    expect(firstStop.status).toBe(0);
    const dbPath = path.join(root, '.state', 'trajectory.db');
    const readClose = () => {
      const verify = new Database(dbPath, { readonly: true });
      try {
        return verify.prepare('SELECT close_state, close_evidence_kind, close_reason, behavior_classification, updated_at FROM observation_opportunities WHERE native_tool_call_id = ?').get('call-close') as Record<string, unknown>;
      } finally {
        verify.close();
      }
    };
    const first = readClose();
    expect(first).toMatchObject({
      close_state: 'INDETERMINATE',
      close_evidence_kind: 'codex_stop_candidate',
      close_reason: 'turn_close_observed_pain_settlement_unproven',
      behavior_classification: 'UNEVALUATED',
    });
    expect(invoke(stopPayload).status).toBe(0);
    expect(readClose()).toEqual(first);
  });

  it('denies a protected live RuleCode input and allows the safe control', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-rule-523', kind: 'rule', principleId: 'P_CODEX_RULE_523', ruleId: 'R_CODEX_RULE_523', content: { principleId: 'P_CODEX_RULE_523', ruleId: 'R_CODEX_RULE_523', implementationCode: `function evaluate(input) { if (input.action.normalizedPath.indexOf('forbidden-523') >= 0) return { decision: 'block', matched: true, reason: 'CODEX_RULE_DENY_523' }; return { decision: 'allow', matched: false, reason: 'safe' }; } var meta={name:'codex',version:'1',ruleId:'R_CODEX_RULE_523',coversCondition:'all'};` }, channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_CODEX_RULE_523' });
    const denied = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'forbidden-523.txt'), content: 'x' }, tool_use_id: 'call-deny' });
    expect(JSON.parse(denied.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CODEX_RULE_DENY_523' } });
    const allowed = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'safe.txt'), content: 'x' }, tool_use_id: 'call-safe' });
    expect(JSON.parse(allowed.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });

    // PRI-1333 production-path proof: the executable PreToolUse hook persists
    // each opportunity BEFORE the gate verdict, keeps a denied opportunity, and
    // gives each same-session event its own environment snapshot.
    const verify = new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
    const opportunities = verify.prepare(`SELECT opportunity_id, native_tool_call_id, turn_id, pd_action, execution_state, pre_received_at, gate_decision_at FROM observation_opportunities ORDER BY native_tool_call_id`).all() as Record<string, unknown>[];
    const eventEnvironment = verify.prepare(`SELECT opportunity_id, capture_kind, capture_schema_version, runtime_version, repo_commit, workspace_state_digest, agent_config_digest, model_config_digest, feature_flags_digest FROM environment_snapshots ORDER BY opportunity_id`).all() as Record<string, unknown>[];
    verify.close();
    expect(opportunities).toHaveLength(2);
    expect(opportunities.map((row) => row.native_tool_call_id).sort()).toEqual(['call-deny', 'call-safe']);
    for (const opportunity of opportunities) {
      expect(String(opportunity.pre_received_at) <= String(opportunity.gate_decision_at)).toBe(true);
    }
    expect(opportunities.find((row) => row.native_tool_call_id === 'call-deny')).toMatchObject({ pd_action: 'deny', execution_state: 'not_executed_pd_blocked' });
    expect(opportunities.find((row) => row.native_tool_call_id === 'call-safe')).toMatchObject({ pd_action: 'allow' });
    expect(eventEnvironment).toHaveLength(2);
    expect(new Set(eventEnvironment.map((row) => row.opportunity_id)).size).toBe(2);
    for (const snapshot of eventEnvironment) {
      expect(snapshot).toMatchObject({ capture_kind: 'before_tool_call', capture_schema_version: 'pd-environment-snapshot.v2', repo_commit: null, workspace_state_digest: null });
      expect(String((snapshot as Record<string, unknown>).runtime_version)).toMatch(/^pd-hook-node:v/);
      expect(snapshot.agent_config_digest).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      expect(snapshot.model_config_digest).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      expect(snapshot.feature_flags_digest).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
    }
  });

  it('PRI-1333 links executable PreToolUse opportunities to exact PostToolUse success/failure evidence', () => {
    const root = workspace(); trajectory(root);
    const failurePayload = { ...base(root), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'forward-failure.txt'), content: 'x' }, tool_response: { exitCode: 1, error: 'EACCES' }, tool_use_id: 'forward-call-failure' };
    const successPayload = { ...base(root), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'forward-success.txt'), content: 'x' }, tool_response: { exitCode: 0 }, tool_use_id: 'forward-call-success' };
    for (const [payload, outcome] of [[failurePayload, 'failure'], [successPayload, 'success']] as const) {
      const pre = invoke({ ...payload, hook_event_name: 'PreToolUse', tool_response: undefined });
      expect(pre.status).toBe(0);
      const post = invoke(payload);
      expect(post.status).toBe(0);
    }

    const verify = new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
    const opportunities = verify.prepare(`SELECT native_tool_call_id, execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities ORDER BY native_tool_call_id`).all() as Record<string, unknown>[];
    const diagnostics = verify.prepare(`SELECT COUNT(*) AS count FROM observation_coverage_diagnostics WHERE diagnostic_kind = 'orphan_post_tool_call'`).get() as { count: number };
    verify.close();
    expect(opportunities).toHaveLength(2);
    expect(opportunities.find((row) => row.native_tool_call_id === 'forward-call-failure')).toMatchObject({ execution_state: 'executed', execution_result: 'failure', correlation_status: 'linked_exact' });
    expect(opportunities.find((row) => row.native_tool_call_id === 'forward-call-success')).toMatchObject({ execution_state: 'executed', execution_result: 'success', correlation_status: 'linked_exact' });
    expect(opportunities.every((row) => typeof row.tool_call_rowid === 'number')).toBe(true);
    expect(diagnostics.count).toBe(0);
  });

  it('persists exact PostToolUse evidence once in the selected Workspace', () => {
    const root = workspace(); trajectory(root);
    const realConfigBefore = realCodexConfigFingerprint();
    const payload = { ...base(root), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'risky-523.txt'), content: 'x' }, tool_response: { exitCode: 1, error: 'EACCES' }, tool_use_id: 'call-post' };
    const result = invoke(payload);
    expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse' } });
    const db = new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
    const rows = db.prepare('SELECT session_id, turn_id, tool_use_id, host_kind, tool_name, outcome, exit_code, created_at FROM tool_calls').all() as Record<string, unknown>[];
    const schemaVersion = db.prepare('SELECT version FROM schema_version').all();
    const environmentRows = db.prepare('SELECT session_id, capture_kind, host_kind, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, capture_schema_version, captured_at, payload_json, payload_sha256 FROM environment_snapshots').all() as Record<string, unknown>[];
    db.close();
    expect(schemaVersion).toEqual([{ version: 4 }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: 'codex-session-523', turn_id: 'codex-turn-523', tool_use_id: 'call-post', host_kind: 'codex', tool_name: 'write_file', outcome: 'failure', exit_code: 1 });
    // PRI-1333 cutover: PostToolUse evidence is execution evidence only. It
    // must not mint legacy session-first/after-tool research snapshots.
    expect(environmentRows).toHaveLength(0);
    const second = invoke(payload);
    expect(second.status).toBe(0);
    const verify = new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
    expect(verify.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 4 }]);
    expect(verify.prepare('SELECT COUNT(*) AS count FROM environment_snapshots').get()).toEqual({ count: 0 });
    verify.close();
    expect(realCodexConfigFingerprint()).toBe(realConfigBefore);
  });

  it('keeps an incompatible trajectory schema fail-closed without rewriting it', () => {
    const root = workspace();
    fs.mkdirSync(path.join(root, '.state'), { recursive: true });
    const dbPath = path.join(root, '.state', 'trajectory.db');
    const legacy = new Database(dbPath);
    legacy.exec('CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version (version) VALUES (2)');
    legacy.close();
    const result = invoke({ ...base(root), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'blocked-v2.txt'), content: 'x' }, tool_response: { exitCode: 1, error: 'EACCES' }, tool_use_id: 'call-v2' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse' } });
    expect(result.stderr).toContain('trajectory_schema_incompatible');
    const verify = new Database(dbPath, { readonly: true });
    expect(verify.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 2 }]);
    expect(verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tool_calls', 'environment_snapshots')").all()).toEqual([]);
    verify.close();
  });

  it('creates no workspace state when host.codex is disabled (flag-off no-side-effect)', () => {
    // mvp-q-3 rollback path: flag-off must mean {} + exit 0 + a stderr skip
    // reason and NO DB bootstrap — an enabled PostToolUse would have created
    // .state/trajectory.db, so its absence proves no business side effects.
    const root = workspace(false);
    const result = invoke({ ...base(root), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'blocked.txt'), content: 'x' }, tool_response: { exitCode: 1, error: 'EACCES' }, tool_use_id: 'call-flag-off' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.stderr.trim()).toEqual(expect.stringContaining('host.codex_disabled'));
    expect(fs.existsSync(path.join(root, '.state'))).toBe(false);
  });

  it('ADR-0030: a persisted v1 tool declaration never interrupts the hook and its degrade is visible on stderr', () => {
    const root = workspace();
    const declarationDir = path.join(root, '.pd', 'host-tool-semantics');
    fs.mkdirSync(declarationDir, { recursive: true });
    fs.writeFileSync(path.join(declarationDir, 'codex.json'), JSON.stringify({
      version: 1,
      hostKind: 'codex',
      mappings: [
        { rawToolName: 'Bash', canonicalKind: 'execute' },
        { rawToolName: 'apply_patch', canonicalKind: 'write' },
      ],
      declaredAt: '2026-09-04T00:00:00.000Z',
    }));

    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: safe-523.txt\n@@\n-a\n+b\n*** End Patch' }, tool_use_id: 'call-legacy-decl' });

    // Host loading is NOT interrupted: exit 0 and a well-formed hook decision.
    expect(result.status).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    expect(JSON.parse(result.stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    // …and the version mismatch is locatable, with what was defaulted.
    expect(result.stderr).toContain('host_tool_declaration_version_legacy');
    expect(result.stderr).toContain('declared version 1');
    expect(result.stderr).toContain('writePayloadFormat is treated as unset');
  });

  it('T7 (PRI-904 Phase-1): Codex prompt injection still works and never claims an unearned fair rotation', async () => {
    // Codex never writes trajectory.db::user_turns (its ingestion writes
    // governance_* rows), so the shared production route holds NO advancing
    // round authority. This runs the REAL built executable and pins that
    // (a) injection still works, and (b) the emitted event reports the legacy
    // policy with NO rotation provenance. It does NOT claim Codex fairness.
    const root = workspace();
    await artifact(root, { id: 'art-prompt-904', kind: 'principle', principleId: 'P_CODEX_FAIRNESS_904', content: { principleId: 'P_CODEX_FAIRNESS_904', text: 'UNIQUE_CODEX_FAIRNESS_TEXT_904' }, channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_CODEX_FAIRNESS_904' });

    const result = invoke({ ...base(root), hook_event_name: 'UserPromptSubmit', prompt: 'help' });
    expect(result.status).toBe(0);
    // (a) injection still works on the Codex production route
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringContaining('UNIQUE_CODEX_FAIRNESS_TEXT_904'),
      },
    });

    // (b) the emitted injection event must not claim fair rotation
    const logsDir = path.join(root, '.state', 'logs');
    const events = fs.readdirSync(logsDir)
      .filter((f) => f.startsWith('events_') && f.endsWith('.jsonl'))
      .flatMap((f) => fs.readFileSync(path.join(logsDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> }))
      .filter((e) => e.type === 'runtime_v2_prompt_activations_injected');
    expect(events.length).toBeGreaterThanOrEqual(1);
    for (const e of events) {
      expect(e.data['selectionPolicy']).toBe('legacy_fifo_prefix_v1');
      expect(e.data['rotationStartIndex']).toBeUndefined();
      expect(e.data['selectionRoundOrdinal']).toBeUndefined();
      expect(e.data['selectionRoundSource']).toBeUndefined();
    }
  });
});

describe('PRI-780 Codex runtime context capability declaration (v2 rules)', () => {
  const V2_DECL_RULE_CODE = `function evaluate(input) { if (input.action.normalizedPath.indexOf('ctxdecl-always-780') >= 0) return { decision: 'block', matched: true, reason: 'CODEX_V2_LOADED_780' }; return { decision: 'allow', matched: false, reason: 'not target' }; } var meta = { name: 'codex-v2-decl', version: '1', ruleId: 'R_CODEX_V2_DECL_780', coversCondition: 'all' };`;
  function workspaceWithRuleContext(v2Enabled: boolean): string {
    const root = workspace();
    const config = getDefaultPdConfig();
    config.features['host.codex'].enabled = true;
    config.features['rulecode_context_v2'].enabled = v2Enabled;
    fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
    return root;
  }
  async function v2Rule(root: string): Promise<void> {
    await artifact(root, { id: 'art-rule-780', kind: 'rule', principleId: 'P_CODEX_V2_780', ruleId: 'R_CODEX_V2_DECL_780', content: { principleId: 'P_CODEX_V2_780', ruleId: 'R_CODEX_V2_DECL_780', requiresContextVersion: 2, implementationCode: V2_DECL_RULE_CODE }, channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_CODEX_V2_DECL_780' });
  }

  it('PRI-780 (rev 2): a v2 rule stays SUSPENDED on Codex — never executed context-blind — with the structured unsupported warning', async () => {
    // Historical artifacts have no system-stamped Codex context contract or
    // matching Owner approval. Even though this code would deny if evaluated,
    // the old activation remains ineligible after the provider is wired.
    const root = workspaceWithRuleContext(true);
    await v2Rule(root);
    const suspended = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'ctxdecl-always-780.txt'), content: 'x' }, tool_use_id: 'call-suspended' });
    expect(JSON.parse(suspended.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    expect(suspended.stderr).toContain('codex_rule_context_v2_unqualified');
    expect(suspended.stderr).not.toContain('rule_context_v2_unavailable');
  });

  it('flag OFF: an unqualified historical v2 rule stays suspended and observable', async () => {
    const root = workspaceWithRuleContext(false);
    await v2Rule(root);
    const suspended = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'ctxdecl-always-780.txt'), content: 'x' }, tool_use_id: 'call-suspended' });
    expect(JSON.parse(suspended.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    expect(suspended.stderr).toContain('codex_rule_context_v2_unqualified');
  });

  it('runs an Owner-approved, system-stamped Codex V2 shadow rule through the real hook with valid same-session history', async () => {
    const root = workspaceWithRuleContext(true);
    const config = getDefaultPdConfig();
    config.features['host.codex'].enabled = true;
    config.features['rulecode_context_v2'].enabled = true;
    config.features.codex_conversation_ingestion.enabled = true;
    fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
    trajectory(root);
    const target = path.join(root, 'qualified-context-1015.txt');
    const ruleId = 'R_CODEX_V2_QUALIFIED_1015';
    const artifactId = 'art-codex-v2-qualified-1015';
    const code = `function evaluate(input) { if (input.context && input.context.history.status === 'available' && input.context.facts.writeCount > 0) return { decision: 'block', matched: true, reason: 'CODEX_V2_CONTEXT_LOADED_1015' }; return { decision: 'allow', matched: false, reason: 'context absent' }; } var meta={name:'codex-v2-qualified',version:'1',ruleId:'${ruleId}',coversCondition:'all'};`;
    await artifact(root, {
      id: artifactId,
      kind: 'rule',
      principleId: 'P_CODEX_V2_QUALIFIED_1015',
      ruleId,
      content: {
        principleId: 'P_CODEX_V2_QUALIFIED_1015',
        ruleId,
        requiresContextVersion: 2,
        ruleHostInputContract: { version: 1, contextVersion: 2, hostKinds: ['codex'] },
        implementationCode: code,
      },
      channel: 'code_tool_hook',
      action: 'code_tool_hook_shadow_activate',
      target: `impl://${ruleId}`,
    });
    const connection = new SqliteConnection(root);
    try {
      const approvals = new SqliteApprovalQueueStore(connection);
      const pending = await approvals.enqueue({ artifactId, channel: 'code_tool_hook', riskLevel: 'high' }, new Date().toISOString());
      const approved = await approvals.approve(pending.approvalId, 'codex-v2-test-owner', 'qualified context integration fixture');
      expect(approved.ok).toBe(true);
    } finally { connection.close(); }

    // The live failure candidate writes first, then the PostToolUse runtime
    // sees the same tool_use_id and deduplicates. Its native cwd must survive
    // admission so a same-project PreToolUse can safely consume the row.
    const prior = invoke({
      ...base(root),
      hook_event_name: 'PostToolUse',
      tool_name: 'apply_patch',
      tool_input: { file_path: target, patch: 'fixture' },
      tool_response: { exitCode: 1, error: 'EACCES: fixture failure' },
      tool_use_id: 'codex-v2-prior-1015',
    });
    expect(prior.status).toBe(0);
    const history = new Database(path.join(root, '.state', 'trajectory.db'), { readonly: true });
    const priorRows = history.prepare('SELECT project_dir, outcome FROM tool_calls WHERE session_id = ? AND tool_use_id = ?')
      .all('codex-session-523', 'codex-v2-prior-1015');
    history.close();
    expect(priorRows).toEqual([{ project_dir: root, outcome: 'failure' }]);
    const result = invoke({
      ...base(root),
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: { file_path: target, patch: 'next' },
      tool_use_id: 'codex-v2-current-1015',
    });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    expect(readRuleHostEvaluated(root).some(row => row.data['activationId'] === `act-${artifactId}`
      && row.data['activationMode'] === 'shadow'
      && row.data['decision'] === 'block'
      && row.data['matched'] === true)).toBe(true);
    expect(result.stderr).not.toContain('codex_rule_context_v2_unqualified');
    expect(result.stderr).not.toContain('rule_context_v2_unavailable');
  });
});

describe('PRI-813 shared shadow evidence reconnection', () => {
  const SHADOW_RULE_CODE_813 = (ruleId: string, marker: string) => `function evaluate(input) { if (input.action.normalizedPath.indexOf('${marker}') >= 0) return { decision: 'block', matched: true, reason: 'CODEX_SHADOW_WOULD_BLOCK_813' }; return { decision: 'allow', matched: false, reason: 'safe' }; } var meta={name:'codex-shadow-813',version:'1',ruleId:'${ruleId}',coversCondition:'all'};`;

  it('records canonical shadow rulehost_evaluated evidence with the exact activationId while the host action stays allowed', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-shadow-813', kind: 'rule', principleId: 'P_CODEX_SHADOW_813', ruleId: 'R_CODEX_SHADOW_813', content: { principleId: 'P_CODEX_SHADOW_813', ruleId: 'R_CODEX_SHADOW_813', implementationCode: SHADOW_RULE_CODE_813('R_CODEX_SHADOW_813', 'shadow-blocked-813') }, channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', target: 'impl://R_CODEX_SHADOW_813' });
    // The RuleCode returns block/matched for this path; shadow semantics mean
    // the evidence row MUST say block while the actual host outcome is allow.
    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'shadow-blocked-813.txt'), content: 'x' }, tool_use_id: 'call-shadow-813' });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    const rows = readRuleHostEvaluated(root);
    expect(rows.some(row => row.data['activationMode'] === 'shadow'
      && row.data['activationId'] === 'act-art-shadow-813'
      && row.data['ruleId'] === 'R_CODEX_SHADOW_813'
      && row.data['matched'] === true
      && row.data['decision'] === 'block'
      && row.data['toolName'] === 'write_file'
      && row.category === 'evaluated'
      && row.sessionId === 'codex-session-523')).toBe(true);
  });

  it('records the live evaluation row with its exact activationId on a live deny', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-live-813', kind: 'rule', principleId: 'P_CODEX_LIVE_813', ruleId: 'R_CODEX_LIVE_813', content: { principleId: 'P_CODEX_LIVE_813', ruleId: 'R_CODEX_LIVE_813', implementationCode: SHADOW_RULE_CODE_813('R_CODEX_LIVE_813', 'live-blocked-813') }, channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_CODEX_LIVE_813' });
    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'live-blocked-813.txt'), content: 'x' }, tool_use_id: 'call-live-813' });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CODEX_SHADOW_WOULD_BLOCK_813' } });
    const rows = readRuleHostEvaluated(root);
    expect(rows.some(row => row.data['activationMode'] === 'live'
      && row.data['activationId'] === 'act-art-live-813'
      && row.data['matched'] === true
      && row.data['decision'] === 'block')).toBe(true);
  });

  it.each(['', '   '])('rejects shadow activationId %j with a diagnostic and preserves host allow', async (activationId) => {
    const root = workspace();
    const connection = new SqliteConnection(root);
    try {
      const now = new Date().toISOString();
      connection.getDb().prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES ('art-blank-813', 'rule', 'task-blank-813', 'P_CODEX_BLANK_813', 'R_CODEX_BLANK_813', '[]', 'validated', ?, ?, ?)
      `).run(JSON.stringify({ principleId: 'P_CODEX_BLANK_813', ruleId: 'R_CODEX_BLANK_813', implementationCode: SHADOW_RULE_CODE_813('R_CODEX_BLANK_813', 'blank-id-813') }), now, now);
      await new SqliteActivationStateStore(connection).recordActivation({ activationId, idempotencyKey: 'blank::shadow', artifactId: 'art-blank-813', channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'impl://R_CODEX_BLANK_813', activatedAt: now, deactivatedAt: null });
    } finally { connection.close(); }

    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'blank-id-813.txt'), content: 'x' }, tool_use_id: 'call-blank-813' });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    expect(readRuleHostEvaluated(root).filter(row => row.data['activationMode'] === 'shadow')).toEqual([]);
    expect(result.stderr).toContain('rulehost_evaluation_entry_invalid');
  });

  it('keeps the computed deny when telemetry persistence fails (CR-1): fs failure degrades to a diagnostic, never drops the decision', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-persist-813', kind: 'rule', principleId: 'P_CODEX_PERSIST_813', ruleId: 'R_CODEX_PERSIST_813', content: { principleId: 'P_CODEX_PERSIST_813', ruleId: 'R_CODEX_PERSIST_813', implementationCode: SHADOW_RULE_CODE_813('R_CODEX_PERSIST_813', 'persist-blocked-813') }, channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_CODEX_PERSIST_813' });
    // Real fs failure at the writer: the events file path is a DIRECTORY, so
    // appendFileSync throws. On the pre-CR-1 code this throw escaped
    // recordRuleHostEvaluations into processHookInvocation's fail-open catch,
    // which replaced the already-computed deny with `{}` on stdout and let
    // the tool call proceed. PreToolUse reaches this writer before anything
    // else touches .state/logs, so the failure is attributable exactly to the
    // evidence writer.
    const today = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(path.join(root, '.state', 'logs', `events_${today}.jsonl`), { recursive: true });

    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'persist-blocked-813.txt'), content: 'x' }, tool_use_id: 'call-persist-813' });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CODEX_SHADOW_WOULD_BLOCK_813' } });
    expect(result.stderr).toContain('rulehost_evaluation_persist_failed');
  });

  it('keeps a v2 shadow rule suspended: zero shadow evidence, structured warning (Codex v2 boundary extends to shadow)', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-v2shadow-813', kind: 'rule', principleId: 'P_CODEX_V2SHADOW_813', ruleId: 'R_CODEX_V2SHADOW_813', content: { principleId: 'P_CODEX_V2SHADOW_813', ruleId: 'R_CODEX_V2SHADOW_813', requiresContextVersion: 2, implementationCode: SHADOW_RULE_CODE_813('R_CODEX_V2SHADOW_813', 'v2shadow-813') }, channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', target: 'impl://R_CODEX_V2SHADOW_813' });
    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'v2shadow-813.txt'), content: 'x' }, tool_use_id: 'call-v2shadow-813' });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    expect(result.stderr).toContain('codex_rule_context_v2_unqualified');
    expect(readRuleHostEvaluated(root).filter(row => row.data['activationMode'] === 'shadow')).toEqual([]);
  });

  it('isolates two shadow activations into two exact-identity evidence rows the shadow summary can aggregate separately', async () => {
    const root = workspace();
    await artifact(root, { id: 'art-shadow-a-813', kind: 'rule', principleId: 'P_CODEX_SHADOW_A_813', ruleId: 'R_CODEX_SHADOW_A_813', content: { principleId: 'P_CODEX_SHADOW_A_813', ruleId: 'R_CODEX_SHADOW_A_813', implementationCode: SHADOW_RULE_CODE_813('R_CODEX_SHADOW_A_813', 'shadow-iso-813') }, channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', target: 'impl://R_CODEX_SHADOW_A_813' });
    await artifact(root, { id: 'art-shadow-b-813', kind: 'rule', principleId: 'P_CODEX_SHADOW_B_813', ruleId: 'R_CODEX_SHADOW_B_813', content: { principleId: 'P_CODEX_SHADOW_B_813', ruleId: 'R_CODEX_SHADOW_B_813', implementationCode: SHADOW_RULE_CODE_813('R_CODEX_SHADOW_B_813', 'shadow-iso-813') }, channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', target: 'impl://R_CODEX_SHADOW_B_813' });
    const result = invoke({ ...base(root), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(root, 'shadow-iso-813.txt'), content: 'x' }, tool_use_id: 'call-iso-813' });
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    const rows = readRuleHostEvaluated(root).filter(row => row.data['activationMode'] === 'shadow');
    expect(rows.map(row => row.data['activationId']).sort()).toEqual(['act-art-shadow-a-813', 'act-art-shadow-b-813']);
    // The existing promotion-evidence aggregator keys on the exact
    // activationId: evidence for A must not count B.
    expect(summarizeRuleCodeShadowEvents(rows, 'act-art-shadow-a-813')).toEqual(expect.objectContaining({ observed: 1, matched: 1, wouldBlock: 1 }));
    expect(summarizeRuleCodeShadowEvents(rows, 'act-art-shadow-b-813')).toEqual(expect.objectContaining({ observed: 1, matched: 1, wouldBlock: 1 }));
  });
});

const registry = createStepRegistry();
let bddRoot = '';
let bddResult: ReturnType<typeof invoke>;
registry.given('an isolated Codex Workspace with host.codex enabled and approved behavior', async () => {
  bddRoot = workspace(); trajectory(bddRoot);
  await artifact(bddRoot, { id: 'art-bdd-prompt', kind: 'principle', principleId: 'P_CODEX_BDD_523', content: { principleId: 'P_CODEX_BDD_523', text: 'CODEX_BDD_PROMPT_523' }, channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_CODEX_BDD_523' });
  await artifact(bddRoot, { id: 'art-bdd-rule', kind: 'rule', principleId: 'P_CODEX_BDD_RULE', ruleId: 'R_CODEX_BDD_523', content: { principleId: 'P_CODEX_BDD_RULE', ruleId: 'R_CODEX_BDD_523', implementationCode: `function evaluate(input) { return input.action.normalizedPath.indexOf('blocked-bdd-523') >= 0 ? { decision:'block', matched:true, reason:'CODEX_BDD_DENY_523' } : { decision:'allow', matched:false, reason:'safe' }; } var meta={name:'bdd',version:'1',ruleId:'R_CODEX_BDD_523',coversCondition:'all'};` }, channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_CODEX_BDD_523' });
});
registry.when('Codex submits a prompt through the production hook executable', () => { bddResult = invoke({ ...base(bddRoot), hook_event_name: 'UserPromptSubmit', prompt: 'help' }); });
registry.then('the approved prompt directive is returned in the exact Codex schema', () => { expect(JSON.parse(bddResult.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: expect.stringContaining('CODEX_BDD_PROMPT_523') } }); });
registry.when('Codex invokes a protected tool through the production hook executable', () => { bddResult = invoke({ ...base(bddRoot), hook_event_name: 'PreToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(bddRoot, 'blocked-bdd-523.txt') }, tool_use_id: 'bdd-deny' }); });
registry.then('the live owner-approved rule denies it with its exact reason', () => { expect(JSON.parse(bddResult.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CODEX_BDD_DENY_523' } }); });
registry.when('Codex reports a failed tool through the production hook executable', () => { bddResult = invoke({ ...base(bddRoot), hook_event_name: 'PostToolUse', tool_name: 'write_file', tool_input: { file_path: path.join(bddRoot, 'failed.txt') }, tool_response: { exitCode: 1 }, tool_use_id: 'bdd-post' }); });
registry.then('one tool evidence row is persisted in that Codex Workspace', () => { const db = new Database(path.join(bddRoot, '.state', 'trajectory.db'), { readonly: true }); const count = db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE session_id = ?').get('codex-session-523'); db.close(); expect(count).toEqual({ count: 1 }); });

defineFeature(fs.readFileSync(resolveFeaturePath('docs/specs/features/story-a/codex-shared-host-runtime.feature'), 'utf8'), registry);
