/**
 * Production-path tests (SPEC §8 三路径): the REAL built entry process against
 * a REAL governance workspace (SQLite state.db + trajectory.db) reached
 * through the production OD-07 resolution (fake home → os.homedir()).
 *
 * Activations are injected through the PRODUCTION store writers
 * (SqliteActivationStateStore.recordActivation) — never by direct writes to
 * evidence tables. Assertions cover:
 *   - approved prompt principle → UserPromptSubmit additionalContext injection;
 *   - live rule deny on a protected path → deny JSON (the P02-verified host
 *     blocker; the target file is never written by the hook);
 *   - a computed deny SURVIVES evidence persistence failure (encode first);
 *   - real PostToolUse failures → shared pain evidence chain, including the
 *     is_error-without-exitCode shape that must NOT default to success;
 *   - A/B project isolation on one governance workspace (P06);
 *   - degraded config never masquerades as healthy and never writes elsewhere.
 */
import { intentParityCases } from '../../../tests/helpers/intent-parity-fixture.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { recordObservationOpportunity } from '@principles/core/runtime/forward-evidence';
import { buildForwardObservationRealAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { escapeXml } from '@principles/core/prompt-builder';
import { readPromptActivationCandidates, saveSharedDecisionModel, recordConversationIngestionConsent } from '@principles/host-runtime';
import {
  SqliteActivationSafetyStore,
  SqliteApprovalQueueStore,
  SqliteConnection,
  computeArtifactDigest,
  mapPiArtifactRow,
  getDefaultPdConfig,
  renderPrinciplesToDirectives,
} from '@principles/core/runtime';
import { runEntry } from './helpers/hook-runner.js';
import {
  activationArtifact,
  cleanupTempDirs,
  fixturePayload,
  makeGovernance,
  makeHome,
  makeProjectDir,
  makeTrajectory,
} from './helpers/workbench.js';
import { rulePolicyArtifactContent } from '../../../tests/helpers/rule-policy-artifact-fixture.js';

afterAll(() => { cleanupTempDirs(); });

const PROMPT_PRINCIPLE = 'P_WB_PROMPT_601';
const LIVE_RULE = 'R_WB_LIVE_601';
const liveRuleCode = `function evaluate(input) { if (input.action.normalizedPath.indexOf('wb-protected-601') >= 0) return { decision: 'block', matched: true, reason: 'WB_RULE_DENY_601' }; return { decision: 'allow', matched: false, reason: 'safe' }; } var meta={name:'wb',version:'1',ruleId:'R_WB_LIVE_601',coversCondition:'all'};`;

function productionHome(): { home: string; governance: string } {
  const home = makeHome();
  const governance = makeGovernance(home, { workbuddyFlag: true });
  return { home, governance };
}

describe('three MVP paths through the real production runtime', () => {
  it.each([false, true])('settles an authorized exact native Stop without requiring a rule id in the host payload (ingestion=%s)', (ingestion) => {
    const { home, governance } = productionHome();
    makeTrajectory(governance);
    // The hook must settle the recorded tool with or without transcript ingestion.
    const config = getDefaultPdConfig();
    config.features['host.workbuddy'].enabled = true;
    config.features.workbuddy_conversation_ingestion.enabled = ingestion;
    fs.writeFileSync(path.join(governance, '.pd', 'config.yaml'), JSON.stringify(config));
    const sessionId = 'a1b2c3d4-1111-4222-8333-444455556677';
    const turnId = 'wb-native-generation';
    const file = path.join(governance, '.state', 'trajectory.db');
    const db = new Database(file);
    try {
      recordObservationOpportunity(db, { hostKind: 'workbuddy', sessionId, turnId, toolCallId: 'wb-tool', toolName: 'Read', params: {}, preReceivedAt: new Date().toISOString() });
    } finally { db.close(); }
    fs.writeFileSync(path.join(governance, '.state', 'forward-observation-authorization.json'), JSON.stringify(buildForwardObservationRealAuthorization({
      workspaceDir: governance, decisionId: 'test-stop', purpose: 'isolated-native-fixture',
      hostKinds: ['workbuddy'], effectiveAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      closeRules: [{ ruleId: 'native-stop', closeEvidenceKinds: ['workbuddy_stop_exact'], painSettlement: 'close_boundary' }],
    })));
    let transcriptPath: string | null = null;
    if (ingestion) {
      const consent = recordConversationIngestionConsent(governance, 'workbuddy', {
        decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'wb-fixture', evidenceRef: 'test authorized transcript',
      });
      expect(consent.ok).toBe(true);
      const project = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
      fs.mkdirSync(project, { recursive: true });
      transcriptPath = path.join(project, sessionId + '.jsonl');
      const now = Date.now();
      fs.writeFileSync(transcriptPath, [
        JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', timestamp: now, type: 'message', role: 'user', sessionId, content: [{ type: 'input_text', text: '<system-reminder data-role="user-context"><user_info>OS Version: win32</user_info></system-reminder>\n<user_query>Read the test fixture.</user_query>' }] }),
        JSON.stringify({ id: '00000000-0000-4000-8000-000000000002', timestamp: now + 1, type: 'message', role: 'assistant', sessionId, content: [{ type: 'output_text', text: 'Read completed.' }] }),
      ].join('\n') + '\n');
    }
    const result = runEntry(home, JSON.stringify({ hook_event_name: 'Stop', session_id: sessionId, generation_id: turnId, transcript_path: transcriptPath, stop_hook_active: false }), 'Stop');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('status=degraded');
    const check = new Database(file, { readonly: true });
    try {
      expect(check.prepare('SELECT close_state, close_reason FROM observation_opportunities WHERE host_session_id=? AND turn_id=?').get(sessionId, turnId)).toEqual({
        close_state: 'CLOSED', close_reason: 'approved_close_rule:native-stop',
      });
    } finally { check.close(); }
  });

  it('injects an owner-approved prompt principle into the UserPromptSubmit channel', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-prompt-601', kind: 'principle', principleId: PROMPT_PRINCIPLE,
      content: { principleId: PROMPT_PRINCIPLE, text: 'UNIQUE_WB_PROMPT_DIRECTIVE_601' },
      channel: 'prompt', action: 'prompt_activate', target: `ledger://${PROMPT_PRINCIPLE}`,
    });
    const project = makeProjectDir(home, 'inj');
    const payload = fixturePayload('user-prompt-submit.json', { cwd: project });
    const result = runEntry(home, JSON.stringify(payload), 'UserPromptSubmit');
    expect(result.status).toBe(0);
    // Exactly ONE JSON line on stdout — no stray text (P04: raw stdout is injected).
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: expect.stringContaining('UNIQUE_WB_PROMPT_DIRECTIVE_601') },
    });
  });

  it.each(['append', 'replace'] as const)('scores the Native gap for a WorkBuddy raw prompt, with or without generation identity (%s)', async (plan) => {
    const { home, governance } = productionHome();
    for (const [id, text] of [
      ['WB_SCOPE', plan === 'replace' ? 'WB_NATIVE_SCOPE'.repeat(45) : 'WB_NATIVE_SCOPE'],
      ['WB_BIG', plan === 'replace' ? 'WB_DRAFT_ONLY'.repeat(5) : 'Oversized context '.repeat(240)],
      ['WB_DELIVERY', 'WB_GAP_DELIVERY'],
    ] as const) {
      await activationArtifact(governance, {
        id, kind: 'principle', principleId: id, content: {principleId: id, text},
        channel: 'prompt', action: 'prompt_activate', target: `ledger://${id}`,
      });
    }
    if (plan === 'replace') {
      const connection = new SqliteConnection(governance);
      try {
        const approve = connection.getDb().prepare(
          `INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
           VALUES (?, ?, 'prompt', 'low', 'approved', 1, ?, ?, 'owner-test')`,
        );
        const now = new Date().toISOString();
        for (const id of ['WB_SCOPE', 'WB_BIG', 'WB_DELIVERY']) approve.run(`approve-${id}`, id, now, now);
      } finally {
        connection.close();
      }
    }
    const snapshot = await readPromptActivationCandidates({workspaceDir: governance, includeAuthority: true});
    const charsWithout = (id: string) => {
      const wanted = snapshot.principles.filter(({principleId}) => principleId !== id);
      return renderPrinciplesToDirectives(wanted, new Set(wanted.map((p) => p.principleId)), {
        escapeFn: escapeXml, selfReportInstruction: snapshot.selfReportEnabled,
      }).length;
    };
    const chars = Math.max(charsWithout('WB_BIG'),
      plan === 'replace' ? charsWithout('WB_DELIVERY') : 0) + 10;
    const config = getDefaultPdConfig();
    config.features['host.workbuddy'].enabled = true;
    config.features['host.workbuddy.adaptive_activation'].enabled = true;
    config.promptBudget = {hosts: {workbuddy: chars * 20}};
    config.adaptiveActivation = {endpoint: 'https://decisions.test/alpha/decisions', model: 'fixture-model', apiKeyEnv: 'PD_WB_ADAPTIVE_TEST',
      ...(plan === 'replace' ? {replaceableActivationIds: ['act-WB_BIG']} : {}),
    };
    fs.writeFileSync(path.join(governance, '.pd', 'config.yaml'), JSON.stringify(config));
    // A different machine service must win over the configured workspace model.
    const selected = { endpoint: 'https://shared.test/decisions', model: 'perplexity/pplx-decider-flash-v1.3:free', apiKeyEnv: 'PD_WB_ADAPTIVE_TEST' };
    if (plan === 'append') saveSharedDecisionModel(selected, { HOME: home, USERPROFILE: home });
    const project = makeProjectDir(home, 'adaptive-gap');
    const payload = fixturePayload('user-prompt-submit.json', {cwd: project, generation_id: 'wb-current', prompt: 'Please verify delivery'});
    const options = {
      env: {PD_WB_ADAPTIVE_TEST: 'fake'},
      childPrelude: `globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        const state = JSON.parse(body.state);
        const candidate = state.candidates.find(item => item.text.includes('WB_GAP_DELIVERY'));
        if (url !== ${JSON.stringify(plan === 'append' ? selected.endpoint : config.adaptiveActivation.endpoint)}
            || body.model !== ${JSON.stringify(plan === 'append' ? selected.model : config.adaptiveActivation.model)} || !candidate
            || state.candidates.some(item => item.text.includes('WB_NATIVE_SCOPE'))
            || candidate.replaces !== ${plan === 'replace' ? JSON.stringify('WB_DRAFT_ONLY'.repeat(5)) : 'undefined'}) {
          throw new Error('wrong Native gap');
        }
        process.stderr.write('fixture-fetch-called\\n');
        const targetId = 'candidate_' + candidate.ref;
        return Response.json({model: body.model, answers: Object.fromEntries(
          Object.keys(body.questions).map(key => [key, {
            type: 'noul',
            noul: key === targetId || key === targetId + '_value' || key === targetId + '_safety' ? 0.97 : 0.01,
          }])
        )});
      };`,
    };
    const present = runEntry(home, JSON.stringify(payload), 'UserPromptSubmit', options);
    expect(present.stderr).toContain('fixture-fetch-called');
    expect(present.stdout).toContain('WB_GAP_DELIVERY');
    expect(present.stdout).toContain('WB_NATIVE_SCOPE');
    expect(present.stdout).not.toContain('WB_DRAFT_ONLY');
    delete payload.generation_id;
    const absent = runEntry(home, JSON.stringify(payload), 'UserPromptSubmit', options);
    expect(absent.stderr).toContain('fixture-fetch-called');
    expect(absent.stdout).toContain('WB_GAP_DELIVERY');
    expect(absent.stdout).toContain('WB_NATIVE_SCOPE');
    expect(absent.stdout).not.toContain('WB_DRAFT_ONLY');
  }, 30000);

  it('denies a protected live-rule tool call and leaves the target file unwritten; safe control stays neutral', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-rule-601', kind: 'rule', principleId: 'P_WB_RULE_601', ruleId: LIVE_RULE,
      content: rulePolicyArtifactContent({ principleId: 'P_WB_RULE_601', ruleId: LIVE_RULE, label: 'WB_RULE_DENY_601', targetKeys: ['wb-protected-601.txt'] }),
      channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: `impl://${LIVE_RULE}`,
    });
    const project = makeProjectDir(home, 'deny');
    const deniedPath = path.join(project, 'wb-protected-601.txt');
    const denied = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project, tool_input: { file_path: deniedPath, content: 'must not exist' } })), 'PreToolUse');
    expect(denied.status).toBe(0);
    expect(JSON.parse(denied.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('WB_RULE_DENY_601') } });
    // The hook itself never performs the tool; the deny JSON is the P02-verified
    // signal the HOST enforces (probe: target file not written).
    expect(fs.existsSync(deniedPath)).toBe(false);

    const allowedPath = path.join(project, 'wb-safe-601.txt');
    const allowed = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project, tool_input: { file_path: allowedPath, content: 'x' } })), 'PreToolUse');
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toBe('');
  });

  it('keeps the computed deny when evidence persistence fails (encode first, record after)', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-rule-602', kind: 'rule', principleId: 'P_WB_RULE_602', ruleId: 'R_WB_LIVE_602',
      content: rulePolicyArtifactContent({ principleId: 'P_WB_RULE_602', ruleId: 'R_WB_LIVE_602', label: 'WB_RULE_DENY_602', targetKeys: ['wb-protected-602.txt'] }),
      channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_WB_LIVE_602',
    });
    // Real fs failure at the events writer: the file path is a DIRECTORY.
    const today = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(path.join(governance, '.state', 'logs', `events_${today}.jsonl`), { recursive: true });
    const project = makeProjectDir(home, 'persist');
    const result = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project, tool_input: { file_path: path.join(project, 'wb-protected-602.txt'), content: 'x' } })), 'PreToolUse');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('WB_RULE_DENY_602') } });
    expect(result.stderr).toContain('rulehost_evaluation_persist_failed');
  });


  it('PRI-1333 Stop close observation is captured before ingestion can return early, but never emits NO_PAIN_SIGNAL', async () => {
    const { home, governance } = productionHome();
    makeTrajectory(governance);
    const project = makeProjectDir(home, 'forward-close');
    const prePayload = fixturePayload('pre-tool-use-write.json', { cwd: project });
    const pre = runEntry(home, JSON.stringify(prePayload), 'PreToolUse');
    expect(pre.status).toBe(0);

    const configPath = path.join(governance, '.pd', 'config.yaml');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    (config.features as Record<string, unknown>).workbuddy_conversation_ingestion = { category: 'quiet', enabled: true };
    fs.writeFileSync(configPath, JSON.stringify(config));
    const stopPayload = {
      hook_event_name: 'Stop',
      session_id: prePayload.session_id,
      generation_id: prePayload.generation_id,
      transcript_path: path.join(project, 'missing-stop-transcript.jsonl'),
      stop_hook_active: false,
    };
    const stop = runEntry(home, JSON.stringify(stopPayload), 'Stop');
    expect(stop.status).toBe(0);
    expect(stop.stdout).toBe('');

    const verify = new Database(path.join(governance, '.state', 'trajectory.db'), { readonly: true });
    const row = verify.prepare('SELECT close_state, close_evidence_kind, close_reason, behavior_classification FROM observation_opportunities').get() as Record<string, unknown>;
    verify.close();
    expect(row).toEqual({
      close_state: 'INDETERMINATE',
      close_evidence_kind: 'workbuddy_stop_exact',
      close_reason: 'turn_close_observed_pain_settlement_unproven',
      behavior_classification: 'UNEVALUATED',
    });
  });

  it('PRI-1333 real-shape PreToolUse creates one pre-gate opportunity/environment row and PostToolUseFailure links exactly', async () => {
    const { home, governance } = productionHome();
    makeTrajectory(governance);
    const project = makeProjectDir(home, 'forward');
    const prePayload = fixturePayload('pre-tool-use-write.json', { cwd: project });
    const postPayload = fixturePayload('post-tool-use-failure-write-notread.json', { cwd: project });

    const firstPre = runEntry(home, JSON.stringify(prePayload), 'PreToolUse');
    expect(firstPre.status).toBe(0);
    // Exact same-event redelivery is idempotent for the complete host tuple.
    const redeliveredPre = runEntry(home, JSON.stringify(prePayload), 'PreToolUse');
    expect(redeliveredPre.status).toBe(0);

    const preVerify = new Database(path.join(governance, '.state', 'trajectory.db'), { readonly: true });
    const preRows = preVerify.prepare(`SELECT opportunity_id, host_kind, host_session_id, turn_id, native_tool_call_id, identity_status, tool_name, params_json, pre_received_at, gate_decision_at, pd_action, execution_state, correlation_status FROM observation_opportunities`).all() as Record<string, unknown>[];
    const preEnvironment = preVerify.prepare(`SELECT opportunity_id, capture_kind, capture_schema_version, runtime_version, host_version, repo_commit, workspace_state_digest FROM environment_snapshots`).all() as Record<string, unknown>[];
    preVerify.close();

    expect(preRows).toHaveLength(1);
    expect(preRows[0]).toMatchObject({
      host_kind: 'workbuddy',
      host_session_id: '01a130ba-bb25-7bd1-85a6-0e3393ea1232',
      turn_id: '01a130babb6f71b7b8af9df5255b2038',
      native_tool_call_id: 'toolu_p03_throw',
      identity_status: 'complete',
      tool_name: 'Write',
      // This fixture has no activation database, so fail-open must be recorded
      // as unevaluated rather than masquerading as a successfully evaluated allow.
      pd_action: 'unevaluated',
    });
    expect(String(preRows[0]!.pre_received_at) <= String(preRows[0]!.gate_decision_at)).toBe(true);
    expect(preEnvironment).toHaveLength(1);
    expect(preEnvironment[0]).toMatchObject({
      opportunity_id: preRows[0]!.opportunity_id,
      capture_kind: 'before_tool_call',
      capture_schema_version: 'pd-environment-snapshot.v2',
      host_version: '2.161.0',
      repo_commit: null,
      workspace_state_digest: null,
    });
    expect(String(preEnvironment[0]!.runtime_version)).toMatch(/^pd-hook-node:v/);

    const post = runEntry(home, JSON.stringify(postPayload), 'PostToolUseFailure');
    expect(post.status).toBe(0);

    const verify = new Database(path.join(governance, '.state', 'trajectory.db'), { readonly: true });
    const linked = verify.prepare(`SELECT execution_state, execution_result, correlation_status, tool_call_rowid FROM observation_opportunities WHERE opportunity_id = ?`).get(preRows[0]!.opportunity_id) as Record<string, unknown>;
    const toolRows = verify.prepare(`SELECT turn_id, tool_use_id, host_kind, tool_name, outcome FROM tool_calls`).all() as Record<string, unknown>[];
    const environmentRows = verify.prepare(`SELECT capture_kind FROM environment_snapshots`).all() as Record<string, unknown>[];
    verify.close();

    expect(toolRows).toHaveLength(1);
    expect(toolRows[0]).toMatchObject({ turn_id: '01a130babb6f71b7b8af9df5255b2038', tool_use_id: 'toolu_p03_throw', host_kind: 'workbuddy', tool_name: 'Write', outcome: 'failure' });
    expect(linked).toMatchObject({ execution_state: 'executed', execution_result: 'failure', correlation_status: 'linked_exact' });
    expect(typeof linked.tool_call_rowid).toBe('number');
    // The post write must not mint a retired after-tool/session-first row.
    expect(environmentRows).toHaveLength(1);
    expect(environmentRows[0]).toMatchObject({ capture_kind: 'before_tool_call' });
  });

  it('records real PostToolUse failures into the shared evidence chain (exitCode AND is_error shapes)', async () => {
    const { home, governance } = productionHome();
    makeTrajectory(governance);
    const project = makeProjectDir(home, 'post');

    // Bash non-zero exit (fixture shape): explicit error + exitCode 7.
    const bash = runEntry(home, JSON.stringify(fixturePayload('post-tool-use-bash-exit7.json', { cwd: project })), 'PostToolUse');
    expect(bash.status).toBe(0);
    expect(bash.stdout).toBe('');

    // Read is_error WITHOUT exitCode: decoder normalization must keep it a
    // FAILURE (forbidden to default to success because exitCode is missing).
    // exit_code stays NULL (SPEC-CODEX-PAIN-CLOSURE-001 CR-01, merged from
    // main): a missing exit code is never fabricated as 0 — the failure
    // classification comes from the is_error/error shape, not the exit code.
    const read = runEntry(home, JSON.stringify(fixturePayload('post-tool-use-read-iserror.json', { cwd: project })), 'PostToolUse');
    expect(read.status).toBe(0);
    expect(read.stdout).toBe('');

    const db = new Database(path.join(governance, '.state', 'trajectory.db'), { readonly: true });
    const rows = db.prepare('SELECT session_id, turn_id, tool_use_id, host_kind, tool_name, outcome, exit_code, created_at FROM tool_calls ORDER BY id').all() as Record<string, unknown>[];
    const environmentRows = db.prepare('SELECT session_id, capture_kind, host_kind, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, capture_schema_version, captured_at, payload_json, payload_sha256 FROM environment_snapshots ORDER BY id').all() as Record<string, unknown>[];
    db.close();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ session_id: '01a130ba-7d8f-7e0a-9c58-a9d7aade3447', turn_id: '01a130ba7dd070e787b25d6d98ee3baf', tool_use_id: 'toolu_p03_bash', host_kind: 'workbuddy', tool_name: 'Bash', outcome: 'failure', exit_code: 7 });
    expect(rows[1]).toMatchObject({ session_id: '01a130ba-742f-703e-a8d6-2902387259ee', turn_id: '01a130ba747370ff8b9a0768139ba519', tool_use_id: 'toolu_p03_failread', host_kind: 'workbuddy', tool_name: 'Read', outcome: 'failure', exit_code: null });
    // PRI-1333 cutover: PostToolUse evidence is execution evidence only.
    // These two Post-only deliveries must not mint legacy after-tool
    // session-first environment rows.
    expect(environmentRows).toHaveLength(0);
  });

  it.each(intentParityCases)('delivery evidence lands durably through the frozen workbuddy source kind (schema CHECK migrated for the third host) ($label)', async ({ parityBlock, parityDigest, parityIntent, paritySections }) => {
    // The shared evidence schema now accepts workbuddy host rows (the
    // pre-workbuddy CHECK was migrated in principles-core); this test pins
    // the full success contract: injection + durable evidence rows + the
    // capability declarations for the WorkBuddy host, and NO degradation.
    const { home, governance } = productionHome();
    fs.mkdirSync(path.join(governance,'.principles'),{recursive:true});
    fs.writeFileSync(path.join(governance,'.principles','INTENT.en.md'),parityIntent);
    await activationArtifact(governance, {
      id: 'art-ev-603', kind: 'principle', principleId: 'P_WB_EV_603',
      content: { principleId: 'P_WB_EV_603', text: 'UNIQUE_WB_EVIDENCE_603' },
      channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_WB_EV_603',
    });
    const project = makeProjectDir(home, 'ev');
    const result = runEntry(home, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: project, generation_id:'wb-intent-proof' })), 'UserPromptSubmit');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('UNIQUE_WB_EVIDENCE_603');
    // Evidence append succeeded — no observable degradation (rc-9 would have
    // surfaced one; its absence after the schema fix is the assertion).
    expect(result.stderr).not.toContain('append degraded');
    // Durable normalized delivery rows exist under the frozen source kind.
    const db = new Database(path.join(governance, '.pd', 'state.db'), { readonly: true });
    try {
      const evidence = db.prepare(
        "SELECT source_kind, record_kind FROM intervention_evidence_records WHERE source_kind = 'workbuddy_pd_hook_event_log'",
      ).all();
      expect(evidence.length).toBeGreaterThan(0);
      expect(evidence.some((row) => row.record_kind === 'delivery')).toBe(true);
      const capabilities = db.prepare(
        "SELECT capability, status FROM intervention_capability_declarations WHERE host_kind = 'workbuddy'",
      ).all();
      expect(capabilities.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    // The durable raw event line also exists (SPEC §13.7 replay source).
    const logsDir = path.join(governance, '.state', 'logs');
    const injectedLines = fs.readdirSync(logsDir)
      .filter((file) => file.startsWith('events_') && file.endsWith('.jsonl'))
      .flatMap((file) => fs.readFileSync(path.join(logsDir, file), 'utf8').split('\n').filter(Boolean))
      .filter((line) => line.includes('"runtime_v2_prompt_activations_injected"'));
    expect(injectedLines.length).toBeGreaterThan(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain(parityBlock);
    expect(injectedLines.map(line=>JSON.parse(line).data)).toEqual(expect.arrayContaining([expect.objectContaining({
      hostKind:'workbuddy',runId:'wb-intent-proof',intentDelivery:{lang:'en',blockDigest:parityDigest,final:true,completeSections:paritySections}
    })]));
  });

  it('Phase 2: WorkBuddy SessionStart injects intent once, UserPromptSubmit deduplicates and hot-reloads on edit', async () => {
    const { home, governance } = productionHome();
    const project = makeProjectDir(home, 'phase2');
    const sessionId = 'wb-phase2-session-001';

    const sessionStartBase = {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      transcript_path: null,
      source: 'startup',
      permission_mode: 'default',
      client: 'workbuddy',
      version: '0.2.2',
    };

    // Without INTENT.<lang>.md, SessionStart must stay strictly empty stdout (neutral).
    const emptyStart = runEntry(home, JSON.stringify(sessionStartBase), 'SessionStart');
    expect(emptyStart.status).toBe(0);
    expect(emptyStart.stdout).toBe('');

    const intentDir = path.join(governance, '.principles');
    fs.mkdirSync(intentDir, { recursive: true });
    const intentPath = path.join(intentDir, 'INTENT.en.md');
    fs.writeFileSync(intentPath, '# INTENT.md\n\n## 5. Current Strategic Focus\nWorkBuddy Phase 2 SessionStart primary injection.\n');
    await activationArtifact(governance, {
      id: 'art-wb-phase2', kind: 'principle', principleId: 'P_WB_PHASE2',
      content: { principleId: 'P_WB_PHASE2', text: 'WB_PHASE2_DIRECTIVE' },
      channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_WB_PHASE2',
    });

    const startRes = runEntry(home, JSON.stringify(sessionStartBase), 'SessionStart');
    expect(startRes.status).toBe(0);
    expect(startRes.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    const startOut = JSON.parse(startRes.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext?: string } };
    expect(startOut.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(startOut.hookSpecificOutput.additionalContext).toContain('<intent_anchor');
    expect(startOut.hookSpecificOutput.additionalContext).toContain('WorkBuddy Phase 2 SessionStart primary injection.');

    // Same session UserPromptSubmit must NOT duplicate <intent_anchor>.
    const turn1 = runEntry(home, JSON.stringify(fixturePayload('user-prompt-submit.json', {
      cwd: project,
      session_id: sessionId,
      generation_id: 'wb-phase2-gen-1',
    })), 'UserPromptSubmit');
    expect(turn1.status).toBe(0);
    const turn1Out = JSON.parse(turn1.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext?: string } };
    expect(turn1Out.hookSpecificOutput.additionalContext).toContain('WB_PHASE2_DIRECTIVE');
    expect(turn1Out.hookSpecificOutput.additionalContext).not.toContain('<intent_anchor');

    // Mid-session edit triggers hot-reload on the next UserPromptSubmit.
    fs.writeFileSync(intentPath, '# INTENT.md\n\n## 5. Current Strategic Focus\nWorkBuddy updated intent mid-session.\n');
    const turn2 = runEntry(home, JSON.stringify(fixturePayload('user-prompt-submit.json', {
      cwd: project,
      session_id: sessionId,
      generation_id: 'wb-phase2-gen-2',
    })), 'UserPromptSubmit');
    expect(turn2.status).toBe(0);
    const turn2Out = JSON.parse(turn2.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext?: string } };
    expect(turn2Out.hookSpecificOutput.additionalContext).toContain('<intent_anchor');
    expect(turn2Out.hookSpecificOutput.additionalContext).toContain('WorkBuddy updated intent mid-session.');
  });

  it('deny chain evidence failure never touches the encoded deny (P02 boundary)', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-rule-604', kind: 'rule', principleId: 'P_WB_RULE_604', ruleId: 'R_WB_LIVE_604',
      content: rulePolicyArtifactContent({ principleId: 'P_WB_RULE_604', ruleId: 'R_WB_LIVE_604', label: 'WB_RULE_DENY_604', targetKeys: ['wb-protected-604.txt'] }),
      channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_WB_LIVE_604',
    });
    const project = makeProjectDir(home, 'evdeny');
    const result = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project, tool_input: { file_path: path.join(project, 'wb-protected-604.txt'), content: 'x' } })), 'PreToolUse');
    expect(result.status).toBe(0);
    // The deny is the real blocking signal (P02). Evidence now appends
    // cleanly (post schema migration); nothing degrades the decision.
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('WB_RULE_DENY_604') } });
    expect(result.stderr).not.toContain('append degraded');
  });
});

describe('P06 workspace semantics: A/B projects share ONE governance workspace', () => {
  it('both projects read the same governance activations and create no project-local state', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-ab-605', kind: 'principle', principleId: 'P_WB_AB_605',
      content: { principleId: 'P_WB_AB_605', text: 'UNIQUE_WB_AB_DIRECTIVE_605' },
      channel: 'prompt', action: 'prompt_activate', target: 'ledger://P_WB_AB_605',
    });
    const projectA = makeProjectDir(home, 'a');
    const projectB = makeProjectDir(home, 'b');
    for (const project of [projectA, projectB]) {
      const result = runEntry(home, JSON.stringify(fixturePayload('user-prompt-submit.json', { cwd: project, session_id: `sess-ab-${path.basename(project)}` })), 'UserPromptSubmit');
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('UNIQUE_WB_AB_DIRECTIVE_605');
      // No governance state ever lands in the PROJECT directory.
      expect(fs.existsSync(path.join(project, '.pd'))).toBe(false);
      expect(fs.existsSync(path.join(project, '.state'))).toBe(false);
    }
  });
});

describe('PostToolUseFailure subscription (OD-02 evidence-driven, engine 2.161.0 re-verified 2026-10-13)', () => {
  it('routes the real thrown-Write-error payload through the shared pain path: failure evidence WITH error attribution and no Pain (Phase A)', () => {
    const { home, governance } = productionHome();
    makeTrajectory(governance);
    const project = makeProjectDir(home, 'ptuf');

    // The REAL engine payload shape (probe P03 fixture + 2026-10-13 lab):
    // thrown `error` + tool_error_code=2009, NO tool_response. The hook result
    // is the after_tool_call neutral — nothing blockable exists there (P02).
    const result = runEntry(home, JSON.stringify(fixturePayload('post-tool-use-failure-write-notread.json', { cwd: project })), 'PostToolUseFailure');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');

    // Evidence chain: the tool_calls row keeps the REAL failure with the
    // thrown error text and exit_code NULL — normalization must not invent
    // an exit code (CR-01, merged from main: missing stays null, never a
    // fabricated 0) nor misclassify the thrown error as success.
    const db = new Database(path.join(governance, '.state', 'trajectory.db'), { readonly: true });
    try {
      const calls = db.prepare('SELECT tool_name, outcome, exit_code, error_message FROM tool_calls ORDER BY id').all();
      expect(calls).toEqual([
        { tool_name: 'Write', outcome: 'failure', exit_code: null, error_message: expect.stringContaining('File has not been read yet') },
      ]);
      // pain_events stays EMPTY — and that is the POLICY outcome, not an
      // event loss: the thrown-error shape carries no exitCode, so the shared
      // production score is the risky-path bonus only (20 < the 70 floor of
      // GOVERNANCE_STRONG_PAIN_SCORE), triage stays evidence_only, and the
      // production handler only writes pain rows for ADMITTED failures.
      const pains = db.prepare('SELECT canonical_pain_id, score, host_kind FROM pain_events').all();
      expect(pains).toEqual([]);
    } finally {
      db.close();
    }

    // The durable WorkBuddy event log (rc-9 receipt chain) carries the failure
    // attribution too — paths redacted by telemetry policy, message preserved.
    const logsDir = path.join(governance, '.state', 'logs');
    const toolLines = fs.readdirSync(logsDir)
      .filter((file) => file.startsWith('events_') && file.endsWith('.jsonl'))
      .flatMap((file) => fs.readFileSync(path.join(logsDir, file), 'utf8').split('\n').filter(Boolean))
      .filter((line) => line.includes('"tool_call"'));
    expect(toolLines.length).toBe(1);
    const parsed = JSON.parse(toolLines[0] ?? '{}') as { type?: string; category?: string; data?: { toolName?: string; error?: string } };
    expect(parsed.type).toBe('tool_call');
    expect(parsed.category).toBe('failure');
    expect(parsed.data?.toolName).toBe('Write');
    expect(parsed.data?.error).toContain('File has not been read yet');

    // Phase A retired the bare-pain admission sweep: a technical tool failure
    // is trajectory + health evidence only and must never leave an admission
    // marker or a Diagnostician task behind.
    const db2 = new Database(path.join(governance, '.state', 'trajectory.db'), { readonly: true });
    try {
      // No admission ever runs, so the marker table itself is never created.
      const markerTable = db2
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'governance_signal_admissions'")
        .get();
      if (markerTable) {
        expect(db2.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get()).toEqual({ n: 0 });
      }
    } finally {
      db2.close();
    }
  });

  it('decoder keeps PostToolUseFailure honest: a missing thrown error fails loud instead of becoming a success', () => {
    // Belt for the exact payload family this subscription now receives: the
    // decoder's requiredString('error') guard (rc-3) — registered in
    // hooks.json, so a malformed delivery degrades per the after_tool_call
    // channel instead of poisoning the evidence chain with a fake success.
    const payload = fixturePayload('post-tool-use-failure-write-notread.json');
    delete payload['error'];
    const result = runEntry(makeHome(), JSON.stringify(payload), 'PostToolUseFailure');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('missing or malformed required field "error"');
  });
});

describe('degraded / unsupported never masquerade as healthy', () => {
  it('malformed governance config: neutral result, structured degraded reason, no writes anywhere', () => {
    const home = makeHome();
    makeGovernance(home, { malformed: true });
    const project = makeProjectDir(home, 'malformed');
    const result = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project })), 'PreToolUse');
    // Degraded workspace is NOT escalated to blocking (the Owner has no working
    // opt-in signal) — and it is not reported as healthy silence either.
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/status=degraded reason=[^\s]+/);
    // Literal sandbox path: ambient host overrides must never redirect these
    // assertions outside the test home.
    const governance = path.join(home, '.workbuddy', 'pd-workspace');
    expect(fs.existsSync(path.join(governance, '.pd', 'state.db'))).toBe(false);
    expect(fs.existsSync(path.join(governance, '.state'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.pd'))).toBe(false);
  });

  it('an undeliverable deny (stdout serialization failure) escalates to blocking exit 2 — never silent {} + exit 0 (SPEC §4.4)', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-rule-607', kind: 'rule', principleId: 'P_WB_RULE_607', ruleId: 'R_WB_LIVE_607',
      content: rulePolicyArtifactContent({ principleId: 'P_WB_RULE_607', ruleId: 'R_WB_LIVE_607', label: 'WB_RULE_DENY_607', targetKeys: ['wb-protected-607.txt'] }),
      channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_WB_LIVE_607',
    });
    const project = makeProjectDir(home, 'ser');
    const result = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project, tool_input: { file_path: path.join(project, 'wb-protected-607.txt'), content: 'x' } })), 'PreToolUse', {
      // Break serialization ONLY for the hookSpecificOutput document — every
      // other JSON.stringify consumer (gate param hashing, event lines) keeps
      // working, so the fault under test is exactly the stdout contract.
      childPrelude: `(() => {`
        + `  const realStringify = JSON.stringify.bind(JSON);`
        + `  JSON.stringify = (value, ...rest) => {`
        + `    if (value && typeof value === 'object' && Object.hasOwn(value, 'hookSpecificOutput')) throw new Error('forced serialize failure');`
        + `    return realStringify(value, ...rest);`
        + `  };`
        + `})();`,
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('hook_stdout_serialize_failed');
  });

  it('a deny whose stdout WRITE fails escalates to blocking exit 2 (P02: stdout-closed exit 2 still blocks)', async () => {
    const { home, governance } = productionHome();
    await activationArtifact(governance, {
      id: 'art-rule-608', kind: 'rule', principleId: 'P_WB_RULE_608', ruleId: 'R_WB_LIVE_608',
      content: rulePolicyArtifactContent({ principleId: 'P_WB_RULE_608', ruleId: 'R_WB_LIVE_608', label: 'WB_RULE_DENY_608', targetKeys: ['wb-protected-608.txt'] }),
      channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', target: 'impl://R_WB_LIVE_608',
    });
    const project = makeProjectDir(home, 'wrfail');
    const result = runEntry(home, JSON.stringify(fixturePayload('pre-tool-use-write.json', { cwd: project, tool_input: { file_path: path.join(project, 'wb-protected-608.txt'), content: 'x' } })), 'PreToolUse', {
      // The deny SERIALIZES fine but every stdout write throws: the deny bytes
      // are lost, so the exit code must become the blocker — never exit 0.
      childPrelude: `process.stdout.write = () => { throw Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE', syscall: 'write' }); };`,
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('hook_stream_failed');
  });
});

// ── Review finding 2 wiring: producer → storage → provider → shared gate ──
