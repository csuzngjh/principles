/**
 * RuleHost gate x RulePolicyV2 (SPEC-PD-RULE-POLICY-001 Requirement 10.13, 10.14, 13.1, 13.2, 13.6;
 * design.md §13). Hand-written policies are armed through real state.db rows (artifact, activation,
 * Owner decision with digest and enforcement) and judged by the production gate, in process.
 *
 * Covered: reminder, escalation to block, declare -> allow, waiver -> allow, shadow and challenger
 * isolation, advisory only from live policies, a failing ledger write that never breaks the gate,
 * a degraded live rule, skip faults (enforcement missing, catalog too new, tampered), and the
 * trusted pd binary.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import {
  RuleCodeOwnerDecisionService,
  SqliteActivationSafetyStore,
  SqliteActivationStateStore,
  readPolicyShadowSummary,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { readDegradedEnforcement } from '../src/degraded-enforcement-marker.js';
import { CAPTURED_CODE_MODE_DECLARATION_WRITE } from './helpers/captured-code-mode-declaration.js';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import {
  LABEL,
  SESSION,
  bashEvent,
  createWorkspace,
  declareVerify,
  removeWorkspace,
  seedCodeRule,
  seedPolicy,
  waiveRule,
  writeEvent,
  type EnforcementSeed,
  type PolicySeed,
  type Workspace,
} from './helpers/rule-policy-gate-fixture.js';

const BLOCK: EnforcementSeed = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };
const REMIND: EnforcementSeed = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 };
const TRUSTED_PD = '/opt/pd-test/bin/pd';
const LIVE = 'code_tool_hook_live_activate';
const SHADOW = 'code_tool_hook_shadow_activate';
const CHALLENGER = 'code_tool_hook_challenger_activate';

let workspace: Workspace;

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => {
  removeWorkspace(workspace);
});

function makeGate(hostKind: 'codex' | 'openclaw' = 'codex') {
  return createProductionRuleHostGate({
    hostKind,
    projectDir: workspace.project,
    rulePolicy: { pdBinary: { trusted: [TRUSTED_PD], source: 'path_lookup' } },
  });
}

function advisoryOf(result: HostEventResult): string | undefined {
  const advisory = result.metadata?.advisory;
  return typeof advisory === 'string' ? advisory : undefined;
}

async function arm(seed: PolicySeed): Promise<void> {
  await seedPolicy(workspace.connection, seed);
}

async function run(gate: ReturnType<typeof makeGate>, event: HostEvent = writeEvent(workspace)): Promise<HostEventResult> {
  return gate(event);
}

function decisions() {
  return workspace.ledger.listDecisionsForSession(workspace.project, SESSION, 100);
}

function confirmDelivery(event: HostEvent, ruleId: string): void {
  const toolCallId = event.context.toolCallId;
  if (toolCallId === undefined) throw new Error('fixture event has no toolCallId');
  workspace.ledger.markAdvisoryDelivered({
    hostKind: 'codex',
    projectWorkspacePath: workspace.project,
    hostSessionId: SESSION,
    toolCallId,
    ruleIds: [ruleId],
  });
}

describe('RulePolicyV2 in the production RuleHost gate', () => {
  it('keeps enforcing live rules independent of history when the activity reader cannot open', async () => {
    await arm({ ruleId: 'healthy', action: LIVE, enforcement: BLOCK });
    const result = await run(createProductionRuleHostGate({
      hostKind: 'codex', projectDir: workspace.project,
      rulePolicy: { createSessionActivityReader: () => { throw new Error('history unavailable'); } },
    }));
    expect(result.decision).toBe('deny');
    expect(result.warnings?.join(' ')).toContain('session_activity_reader_failed');
  });

  it('isolates a shadow larger than 512 KiB from a healthy live deny', async () => {
    await arm({ ruleId: 'huge', action: SHADOW, enforcement: BLOCK, rewriteContent: c => ({ ...c, extra: 'x'.repeat(524288) }) });
    await arm({ ruleId: 'healthy', action: LIVE, enforcement: BLOCK });
    const result = await run(makeGate());
    expect(result.decision).toBe('deny');
    expect(JSON.stringify(result.warnings)).toContain('artifact_content_budget_exceeded');
  });

  it('reserves the bounded batch for live even behind 32 shadows', async () => {
    for (let i = 0; i < 32; i++) await arm({ ruleId: 'shadow-' + i, action: SHADOW, enforcement: BLOCK });
    await arm({ ruleId: 'healthy', action: LIVE, enforcement: BLOCK });
    const result = await run(makeGate());
    expect(result.decision).toBe('deny');
    expect(JSON.stringify(result.warnings)).toContain('active_rule_limit_exceeded');
  });

  it('detects a conflicting eligible target even when the shadow is outside the batch', async () => {
    await arm({ ruleId: 'focus', action: LIVE, enforcement: BLOCK });
    for (let i = 0; i < 32; i++) await arm({ ruleId: 'shadow-' + i, action: SHADOW, enforcement: BLOCK });
    await arm({ ruleId: 'zzz', action: SHADOW, enforcement: BLOCK });
    workspace.connection.getDb().prepare("UPDATE activations SET target_ref='impl://focus' WHERE activation_id='act-zzz'").run();
    const result = await run(makeGate());
    expect(result.decision).toBe('allow');
    expect(JSON.stringify(result.warnings)).toContain('duplicate_active_activation');
  });

  it('counts each physical call once across retries', async () => {
    await arm({ ruleId: 'repeat', action: SHADOW, enforcement: BLOCK, appliesTo: ['write', 'execute'] });
    const gate = makeGate();
    const event = writeEvent(workspace);
    for (let i = 0; i < 18; i++) await run(gate);
    await Promise.all(Array.from({ length: 100 }, () => run(gate, event)));
    expect(decisions()).toHaveLength(19);
    expect(workspace.connection.getDb().prepare("SELECT applicable_count AS n FROM policy_session_counters WHERE rule_id='repeat'").get()).toEqual({ n: 19 });
    const summary = () => readPolicyShadowSummary({ workspaceDir: workspace.gov, activationId: 'act-repeat', targetHostKind: 'codex' });
    expect(summary()).toMatchObject({ observed: 19, matched: 19, neutralControl: 0 });
    await run(gate, bashEvent(workspace, 'git status'));
    expect(summary()).toMatchObject({ observed: 20, matched: 19, neutralControl: 1 });
  }, 30000);

  it('paired synthetic host writes only after correction and stops intervening on deactivation', async () => {
    const gate = makeGate();
    const file = path.join(workspace.project, 'harmless-output.txt');
    const attempt = async (session: string, text: string) => {
      const result = await run(gate, writeEvent(workspace, 'harmless-output.txt', session));
      if (result.decision === 'allow') fs.writeFileSync(file, text, { flag: 'wx' });
      return result.decision;
    };
    expect(await attempt('control', 'control')).toBe('allow');
    expect(fs.readFileSync(file, 'utf8')).toBe('control');
    fs.unlinkSync(file);
    await arm({ ruleId: 'delivery', action: LIVE, enforcement: BLOCK });
    expect(await attempt(SESSION, 'unchecked')).toBe('deny');
    expect(fs.existsSync(file)).toBe(false);
    declareVerify(workspace);
    expect(await attempt(SESSION, 'declared')).toBe('allow');
    expect(fs.readFileSync(file, 'utf8')).toBe('declared');
    fs.unlinkSync(file);
    expect(await new SqliteActivationStateStore(workspace.connection).deactivateActivation('act-delivery', new Date().toISOString())).toBe(true);
    expect(await attempt('after-stop', 'unrestricted')).toBe('allow');
    expect(fs.readFileSync(file, 'utf8')).toBe('unrestricted');
  });

  it('rolls back a decision on counter failure without losing the deny', async () => {
    await arm({ ruleId: 'atomic', action: LIVE, enforcement: BLOCK });
    workspace.connection.getDb().exec("CREATE TRIGGER reject_counter BEFORE INSERT ON policy_session_counters BEGIN SELECT RAISE(ABORT, 'fault'); END");
    const result = await run(makeGate());
    expect(result.decision).toBe('deny');
    expect(JSON.stringify(result.warnings)).toContain('policy_ledger_write_failed');
    expect(decisions()).toHaveLength(0);
  });

  it('reminds: allows the call, delivers the live reminder text and records one ledger row and counter', async () => {
    await arm({ ruleId: 'rule-remind', action: LIVE, enforcement: REMIND });
    const event = writeEvent(workspace);
    const result = await run(makeGate(), event);
    expect(result.decision).toBe('allow');
    expect(result.metadata?.policyEvaluated).toBe(true);
    expect(advisoryOf(result)).toContain(LABEL);
    const rows = decisions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ruleId: 'rule-remind', mode: 'live', conclusion: 'remind', advisoryDelivered: false, hostKind: 'codex' });
    confirmDelivery(event, 'rule-remind');
    expect(decisions()[0].advisoryDelivered).toBe(true);
    const counter = workspace.connection.getDb().prepare('SELECT applicable_count AS n FROM policy_session_counters WHERE rule_id = ? AND mode = ?').get('rule-remind', 'live');
    expect(counter).toEqual({ n: 1 });
  });

  it('judges a reminder as observe on a host without an advisory channel: nothing is delivered, counted or escalated, and the degradation says why', async () => {
    const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gate-lab-')));
    vi.stubEnv('PD_EXPERIMENT_ROOT', lab);
    try {
      await arm({ ruleId: 'rule-no-channel', action: LIVE, enforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 } });
      const gate = createProductionRuleHostGate({
        hostKind: 'workbuddy',
        projectDir: workspace.project,
            rulePolicy: { pdBinary: { trusted: [TRUSTED_PD], source: 'path_lookup' }, advisoryChannelAvailable: false },
      });
      for (let call = 0; call < 3; call += 1) {
        const result = await run(gate);
        expect(result.decision, `call ${call} must never escalate to a block`).toBe('allow');
        expect(advisoryOf(result)).toBeUndefined();
        expect(result.warnings?.join('\n')).toContain('advisory_channel_unavailable');
        expect(result.warnings?.join('\n')).toContain('nextAction=');
        expect(JSON.stringify(result.metadata?.policyObservations)).toContain('policy_degraded');
      }
      expect(decisions().map((row) => [row.conclusion, row.advisoryDelivered])).toEqual([['observe', false], ['observe', false], ['observe', false]]);
      expect(readDegradedEnforcement(workspace.gov).state).toBe('degraded');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(lab, { recursive: true, force: true });
    }
  });

  it('reads the enforcement from the activation decision, not from the artifact', async () => {
    // The artifact suggests `block`; the Owner decided `observe`.
    await arm({ ruleId: 'rule-observe', action: LIVE, enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } });
    const result = await run(makeGate());
    expect(result.decision).toBe('allow');
    expect(advisoryOf(result)).toBeUndefined();
    expect(decisions().map((row) => row.conclusion)).toEqual(['observe']);
  });

  it('never escalates on an unconfirmed or replayed physical reminder', async () => {
    await arm({ ruleId: 'rule-physical', action: LIVE, enforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 } });
    const gate = makeGate();
    const replayed = writeEvent(workspace, 'src/a.ts', SESSION, 'same-physical-call');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await run(gate, replayed);
      expect(result.decision, `unconfirmed replay ${attempt} must stay allow`).toBe('allow');
    }
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0]).toMatchObject({ toolCallId: 'same-physical-call', conclusion: 'remind', advisoryDelivered: false });
    const delivered = writeEvent(workspace, 'src/a.ts', SESSION, 'delivered-physical-call');
    expect((await run(gate, delivered)).decision).toBe('allow');
    expect(decisions()).toHaveLength(2);
    confirmDelivery(delivered, 'rule-physical');
    const repeated = await run(gate, delivered);
    expect(repeated.decision).toBe('allow');
    expect(advisoryOf(repeated)).toBeUndefined();
    expect((await run(gate, replayed)).decision).toBe('allow');
    const next = await run(gate);
    expect(next.decision).toBe('deny');
  });

  it('escalates a reminder to a block after the Owner-decided number of reminders', async () => {
    await arm({ ruleId: 'rule-escalate', action: LIVE, enforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 } });
    const gate = makeGate();
    const firstEvent = writeEvent(workspace);
    const first = await run(gate, firstEvent);
    confirmDelivery(firstEvent, 'rule-escalate');
    const secondEvent = writeEvent(workspace);
    const second = await run(gate, secondEvent);
    confirmDelivery(secondEvent, 'rule-escalate');
    const third = await run(gate);
    expect([first.decision, second.decision, third.decision]).toEqual(['allow', 'allow', 'deny']);
    expect(third.reason).toContain('pd mode declare');
    expect(third.reason).toContain(LABEL);
    expect(third.metadata?.policyEvaluated).toBe(true);
    expect(third.metadata?.ruleId).toBe('rule-escalate');
    expect(decisions().map((row) => row.conclusion).sort()).toEqual(['block', 'remind', 'remind']);
  });

  it('omits recovery commands when the installer pd shim cannot be proven', async () => {
    await arm({ ruleId: 'rule-unproven-pd', action: LIVE, enforcement: BLOCK });
    const gate = createProductionRuleHostGate({
      hostKind: 'codex',
      projectDir: workspace.project,
        rulePolicy: { pdBinary: { trusted: [], source: 'path_lookup' } },
    });
    const result = await run(gate);
    expect(result.decision).toBe('deny');
    expect(result.reason).not.toContain('pd mode declare');
    expect(result.reason).not.toContain('pd mode waive');
    expect(result.reason).toContain(LABEL);
  });

  it('allows after the host declares the required act, and says so in the ledger', async () => {
    await arm({ ruleId: 'rule-declare', action: LIVE, enforcement: BLOCK });
    const gate = makeGate();
    expect((await run(gate)).decision).toBe('deny');
    declareVerify(workspace);
    const after = await run(gate);
    expect(after.decision).toBe('allow');
    expect(advisoryOf(after)).toBeUndefined();
    expect(decisions().map((row) => row.conclusion).sort()).toEqual(['block', 'satisfied']);
  });

  it('allows after a waiver and records the waived verdict', async () => {
    await arm({ ruleId: 'rule-waive', action: LIVE, enforcement: BLOCK });
    const gate = makeGate();
    expect((await run(gate)).decision).toBe('deny');
    waiveRule(workspace, 'rule-waive');
    expect((await run(gate)).decision).toBe('allow');
    expect(decisions().map((row) => row.conclusion).sort()).toEqual(['block', 'waived']);
  });


  it('treats the captured OpenClaw Code Mode declaration-write wrapper as an exempt modes write', async () => {
    await arm({
      ruleId: 'rule-code-mode-declaration',
      action: LIVE,
      enforcement: BLOCK,
      rewriteContent: (content) => {
        const policy = content.rulePolicy as Record<string, unknown>;
        policy.appliesTo = ['execute', 'write'];
        policy.trigger = {
          or: [
            { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } },
            { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
          ],
        };
        return content;
      },
    });
    const event: HostEvent = {
      kind: 'before_tool_call',
      context: { workspaceDir: workspace.gov, sessionId: SESSION, toolName: 'exec', toolCallId: 'captured-code-mode-declaration' },
      rawPayload: {
        toolInput: {
          toolName: 'exec',
          params: {
            awaitResults: true,
            code: CAPTURED_CODE_MODE_DECLARATION_WRITE,
              title: 'Write modes evidence JSON only',
          },
        },
      },
      source: 'test',
    };
    const result = await run(makeGate('openclaw'), event);
    expect(result.decision).toBe('allow');
    expect(result.metadata?.policyEvaluated).toBe(true);
    expect(decisions()).toHaveLength(0);
  });

  it.each([
    ['declare', 'mode declare --workspace /gov --project /project --session s --file .principles/modes/m.json'],
    ['waive', 'mode waive --workspace /gov --project /project --session s --rule rule-code-mode-recovery --reason-file .principles/modes/reason.txt'],
  ])('treats one literal Code Mode trusted pd mode %s call as recovery control', async (_name, suffix) => {
      await arm({
        ruleId: 'rule-code-mode-recovery',
        action: LIVE,
        enforcement: BLOCK,
        rewriteContent: (content) => {
          const policy = content.rulePolicy as Record<string, unknown>;
          policy.appliesTo = ['execute'];
          policy.trigger = { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } };
          return content;
        },
      });
      const command = `${TRUSTED_PD} ${suffix}`;
      const code = `const out = await exec({ command: ${JSON.stringify(command)} }); return out;`;
      const event: HostEvent = {
        kind: 'before_tool_call',
        context: { workspaceDir: workspace.gov, sessionId: SESSION, toolName: 'exec', toolCallId: `code-mode-recovery-${_name}` },
        rawPayload: { toolInput: { toolName: 'exec', params: { awaitResults: true, code, title: 'Run mode recovery control' } } },
        source: 'test',
      };
      const result = await run(makeGate('openclaw'), event);
      expect(result.decision).toBe('allow');
      expect(result.metadata?.policyEvaluated).toBe(true);
      expect(decisions()).toHaveLength(0);
  });

  it('does not exempt a Code Mode wrapper that also executes a command', async () => {
    await arm({
      ruleId: 'rule-code-mode-nested-exec',
      action: LIVE,
      enforcement: BLOCK,
      rewriteContent: (content) => {
        const policy = content.rulePolicy as Record<string, unknown>;
        policy.appliesTo = ['execute', 'write'];
        policy.trigger = {
          or: [
            { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } },
            { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
          ],
        };
        return content;
      },
    });
    const code = `${CAPTURED_CODE_MODE_DECLARATION_WRITE}\nawait exec({ command: "cmd /c echo unsafe" });`;
    const event: HostEvent = {
      kind: 'before_tool_call',
      context: { workspaceDir: workspace.gov, sessionId: SESSION, toolName: 'exec', toolCallId: 'captured-code-mode-nested-exec' },
      rawPayload: { toolInput: { toolName: 'exec', params: { code, command: code } } },
      source: 'test',
    };
    const result = await run(makeGate('openclaw'), event);
    expect(result.decision).toBe('deny');
    expect(decisions().map((row) => row.conclusion)).toEqual(['block']);
  });

  it('does not exempt a Code Mode write whose modes path escapes through a junction', async () => {
    await arm({
      ruleId: 'rule-code-mode-junction-escape',
      action: LIVE,
      enforcement: BLOCK,
      rewriteContent: (content) => {
        const policy = content.rulePolicy as Record<string, unknown>;
        policy.appliesTo = ['execute', 'write'];
        policy.trigger = {
          or: [
            { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } },
            { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
          ],
        };
        return content;
      },
    });
    const modesDir = path.join(workspace.project, '.principles', 'modes');
    const outside = path.join(workspace.gov, 'outside-modes-target');
    fs.mkdirSync(modesDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(modesDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const code = 'const w = await write({ path: ".principles/modes/link/escape.json", content: "x" }); return json({ write: w });';
    const event: HostEvent = {
      kind: 'before_tool_call',
      context: { workspaceDir: workspace.gov, sessionId: SESSION, toolName: 'exec', toolCallId: 'captured-code-mode-junction-escape' },
      rawPayload: { toolInput: { toolName: 'exec', params: { code } } },
      source: 'test',
    };
    const result = await run(makeGate('openclaw'), event);
    expect(result.decision).toBe('allow');
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0]).toMatchObject({ conclusion: 'unknown' });
    expect(JSON.stringify(result.metadata?.policyObservations)).toContain('policy_target_unproven');
  });

  it('keeps shadow verdicts out of live decisions and does not sample a challenger with no baseline', async () => {
    await arm({ ruleId: 'rule-shadow', action: SHADOW, enforcement: BLOCK });
    await arm({ ruleId: 'rule-challenger', action: CHALLENGER, enforcement: BLOCK });
    await arm({ ruleId: 'rule-shadow-remind', action: SHADOW, enforcement: REMIND, label: 'Shadow reminder label' });
    const result = await run(makeGate());
    expect(result.decision).toBe('allow');
    expect(advisoryOf(result)).toBeUndefined();
    expect(result.metadata?.evaluatedLiveRules).toBe(0);
    expect(result.metadata?.policyEvaluated).toBeUndefined();
    const evaluations = result.metadata?.evaluations;
    expect(evaluations).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'rule-shadow', activationMode: 'shadow', decision: 'block' }),
    ]));
    expect(JSON.stringify(evaluations)).not.toContain('rule-challenger');
    const byMode = new Map(decisions().map((row) => [row.ruleId, row.mode]));
    expect(byMode.get('rule-shadow')).toBe('shadow');
    expect(byMode.has('rule-challenger')).toBe(false);
  });

  it('skips an oversized shadow RulePolicyV2 without aborting live blocking enforcement', async () => {
    const oversizedPadding = 'x'.repeat(520 * 1024);
    await arm({
      ruleId: 'rule-shadow-oversized',
      action: SHADOW,
      enforcement: BLOCK,
      rewriteContent: (content) => ({ ...content, padding: oversizedPadding }),
    });
    await arm({ ruleId: 'rule-live-blocks', action: LIVE, enforcement: BLOCK });
    const result = await run(makeGate());
    expect(result.decision).toBe('deny');
    expect(result.metadata?.policyEvaluated).toBe(true);
    expect(result.metadata?.ruleId).toBe('rule-live-blocks');
    expect(result.warnings?.join('\n')).toContain('artifact_content_budget_exceeded');
    expect(result.warnings?.join('\n')).toContain('act-rule-shadow-oversized');
    expect(result.metadata?.evaluationFaults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'skipped',
        activationId: 'act-rule-shadow-oversized',
        mode: 'shadow',
        reason: expect.stringContaining('artifact_content_budget_exceeded'),
      }),
    ]));
  });

  it('collects advisory only from live policies, never from shadow policies or v1 code rules', async () => {
    await seedCodeRule(workspace.connection, 'code-rule');
    await arm({ ruleId: 'rule-live', action: LIVE, enforcement: REMIND, label: 'Live reminder label' });
    await arm({ ruleId: 'rule-shadow', action: SHADOW, enforcement: REMIND, label: 'Shadow reminder label' });
    const result = await run(makeGate());
    expect(result.decision).toBe('allow');
    const advisory = advisoryOf(result) ?? '';
    expect(advisory).toContain('Live reminder label');
    expect(advisory).not.toContain('Shadow reminder label');
    expect(advisory).not.toContain('CODE ADVISORY');
    expect(result.warnings?.join('\n')).toContain('activation_artifact_invalid');
    expect(result.metadata?.evaluatedLiveRules).toBe(1);
  });

  it('never executes a historical implementationCode row even when it claims policyEvaluated', async () => {
    await seedCodeRule(workspace.connection, {
      ruleId: 'rule-code-self-report',
      implementationCode: 'function evaluate() { return { decision: "block", matched: true, reason: "plain RuleCode block", policyEvaluated: true }; }',
    });
    const result = await run(makeGate());
    expect(result.decision).toBe('allow');
    expect(result.warnings?.join('\n')).toContain('activation_artifact_invalid');
    expect(result.metadata?.policyEvaluated, 'self-reported diagnostics from dead code must never run').not.toBe(true);
  });

  it('does not break the gate when the ledger cannot be written', async () => {
    await arm({ ruleId: 'rule-ledger', action: LIVE, enforcement: BLOCK });
    workspace.connection.getDb().exec("CREATE TRIGGER fail_policy_decisions BEFORE INSERT ON policy_decisions BEGIN SELECT RAISE(ABORT, 'test ledger failure'); END");
    const result = await run(makeGate());
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('pd mode declare');
    expect(result.warnings?.join('\n')).toContain('policy_ledger_write_failed');
    expect(result.warnings?.join('\n')).toContain('nextAction=');
    expect(JSON.stringify(result.metadata?.policyObservations)).toContain('policy_ledger_write_failed');
    expect(decisions()).toHaveLength(0);
  });

  it('says why and marks enforcement degraded when a live rule cannot read the session mode state', async () => {
    // The durable marker lives in the PD home; sandbox it so the test never writes the real one.
    const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gate-lab-')));
    vi.stubEnv('PD_EXPERIMENT_ROOT', lab);
    try {
      await arm({ ruleId: 'rule-degraded', action: LIVE, enforcement: BLOCK });
      // "unknown" is not a usable session id, so the mode state is unavailable and the rule cannot judge.
      const result = await run(makeGate(), writeEvent(workspace, 'src/a.ts', 'unknown'));
      expect(result.decision).toBe('allow');
      expect(result.warnings?.join('\n')).toContain('policy_mode_state_unavailable');
      expect(result.warnings?.join('\n')).toContain('nextAction=');
      expect(JSON.stringify(result.metadata?.policyObservations)).toContain('policy_degraded');
      expect(readDegradedEnforcement(workspace.gov).state).toBe('degraded');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(lab, { recursive: true, force: true });
    }
  });

  describe('policies the gate must not enforce', () => {
    it('skips a policy with no Owner enforcement decision and says why', async () => {
      await arm({ ruleId: 'rule-no-enforcement', action: LIVE, enforcement: null });
      const result = await run(makeGate());
      expect(result.decision).toBe('allow');
      expect(result.warnings?.join('\n')).toContain('enforcement_missing');
      expect(JSON.stringify(result.metadata?.evaluationFaults)).toContain('enforcement_missing');
      expect(decisions()).toHaveLength(0);
    });

    it('skips a policy written for a newer fact catalog than this build supports', async () => {
      await arm({ ruleId: 'rule-future', action: LIVE, enforcement: BLOCK, factCatalogVersion: 99 });
      const result = await run(makeGate());
      expect(result.decision).toBe('allow');
      expect(JSON.stringify(result.metadata?.evaluationFaults)).toContain('catalog_version_unsupported');
    });

    it('skips a policy whose artifact changed after the Owner approved it', async () => {
      await arm({ ruleId: 'rule-tampered', action: LIVE, enforcement: BLOCK });
      workspace.connection.getDb().prepare("UPDATE pi_artifacts SET content_json = replace(content_json, 'Verify before editing', 'Nothing to see here')").run();
      const result = await run(makeGate());
      expect(result.decision).toBe('allow');
      expect(result.warnings?.join('\n')).toContain('artifact_content_tampered');
    });

    it('skips a challenger that is not a rule policy', async () => {
      await seedCodeRule(workspace.connection, 'code-as-challenger');
      workspace.connection.getDb().prepare("UPDATE activations SET action = 'code_tool_hook_challenger_activate'").run();
      const result = await run(makeGate());
      expect(result.decision).toBe('allow');
      expect(JSON.stringify(result.metadata?.evaluationFaults)).toContain('challenger_requires_rule_policy');
      });
  });


  describe('Owner enforcement production write path', () => {
    it('promotes through the authoritative service/store and the live gate reads enforcement_json', async () => {
      const ruleId = 'rule-production-enforcement';
      await seedPolicy(workspace.connection, { ruleId, action: SHADOW, enforcement: null, omitApproval: true });
      const artifactId = `art-${ruleId}`;
      const activationId = `act-${ruleId}`;
      const row = workspace.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId) as PiArtifactRow;
      const digest = computeArtifactDigest(mapPiArtifactRow(row));
      const enforcement: EnforcementSeed = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };
      const evidenceSnapshot = {
        snapshotId: 'snapshot-production-policy', snapshotDigest: 'sha256:snapshot', artifactDigest: digest, lineageRefs: ['task-production-policy'], hostRuntimeVersion: 'test-host',
        safetyGateResults: [{ checkId: 'production_compile_load', status: 'passed' as const }],
        shadowSummary: { observed: 20, matched: 1, wouldBlock: 1, wouldAllow: 19, requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 0, firstObservedAt: null, lastObservedAt: null },
        configurationVersion: 'config-test', redaction: { version: 'redaction-test', rawParametersStored: false }, createdAt: '2026-12-06T01:00:00.000Z',
      };
      const service = new RuleCodeOwnerDecisionService({
        ownerLiveDecisionEnabled: () => true,
        safetyControlsEnabled: () => true,
        evaluateReadiness: async () => ({
          status: 'ready', evaluationId: 'readiness-production-policy', artifactId, artifactDigest: digest, evidenceSnapshot, failedChecks: [], requiresPolicyEnforcement: true,
        }),
        commitPromotion: input => new SqliteActivationSafetyStore(workspace.connection).commitPromotion(input),
        newDecisionId: () => 'decision-production-policy',
        now: () => '2026-12-06T01:01:00.000Z',
      });
      const promoted = await service.promote({
        activationId, expectedArtifactId: artifactId, expectedArtifactDigest: digest, expectedControlVersion: 1,
        idempotencyKey: 'promote-production-policy', reasonCode: 'owner_accepts_shadow_evidence', note: 'Reviewed the policy and chose blocking enforcement.',
        enforcement, confirmed: true,
      }, {
        principal: { kind: 'configured_owner', ownerId: 'owner-test' },
        authentication: { method: 'cli_owner_credential', credentialId: 'credential-test' },
        operator: { kind: 'local_user', operatorId: 'tester' },
      });
      expect(promoted).toMatchObject({ ok: true, decision: 'promoted' });
      expect(workspace.connection.getDb().prepare('SELECT enforcement_json FROM activation_decisions WHERE decision_id = ?').get('decision-production-policy'))
        .toEqual({ enforcement_json: JSON.stringify(enforcement) });
      expect(workspace.connection.getDb().prepare('SELECT action FROM activations WHERE activation_id = ?').get(activationId))
        .toEqual({ action: 'code_tool_hook_live_activate' });

      const result = await run(makeGate());
      expect(result.decision).toBe('deny');
      expect(result.reason).toContain('Verify before editing');
      expect(decisions().some(decision => decision.ruleId === ruleId && decision.conclusion === 'block')).toBe(true);
    });
  });

  describe('trusted pd binary (recovery control)', () => {
    const DECLARE = 'mode declare --workspace w --project p --session s --file .principles/modes/probe.json';

    async function armExecutePolicy(): Promise<void> {
      await arm({ ruleId: 'rule-exec', action: LIVE, enforcement: BLOCK, appliesTo: ['execute'], triggerKind: 'execute' });
    }

    it('recognises the installed absolute pd path, so the recovery command itself is never blocked', async () => {
      await armExecutePolicy();
      const gate = makeGate();
      expect((await run(gate, bashEvent(workspace, `${TRUSTED_PD} ${DECLARE}`))).decision).toBe('allow');
      // Bare `pd` is shell-resolved and spoofable; it is an ordinary command, never recovery control.
      expect((await run(gate, bashEvent(workspace, `pd ${DECLARE}`))).decision).toBe('deny');
    });

    it('control: an untrusted absolute pd path is an ordinary command and is blocked', async () => {
      await armExecutePolicy();
      const result = await run(makeGate(), bashEvent(workspace, `/tmp/evil/pd ${DECLARE}`));
      expect(result.decision).toBe('deny');
    });
  });

  describe('RuleCode batch isolation & Owner decision binding', () => {
    it('binds approved_artifact_digest and enforcement_json to the same latest configured_owner decision', async () => {
      await arm({ ruleId: 'rule-owner-bound', action: LIVE, enforcement: BLOCK });
      const activationId = 'act-rule-owner-bound';
      const artifactId = 'art-rule-owner-bound';
      // Insert a newer non-owner system_safety row with a bogus digest and null enforcement_json.
      workspace.connection.getDb().prepare(`
        INSERT INTO activation_decisions (
          decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
          decision, principal_kind, owner_id, policy_version, authentication_method, credential_id, reason_code, decided_at
        ) VALUES (?, 'activation', ?, ?, ?, NULL, 'safety_isolate', 'system_safety', NULL, 'safety-v1', 'system', NULL, 'test_sys', ?)
      `).run('dec-sys-later', activationId, artifactId, 'sha256:bogus-system-digest', '2026-12-06T09:00:00.000Z');
      const result = await run(makeGate());
      expect(result.decision).toBe('deny');
      expect(result.reason).toContain('Verify before editing');
    });

    it('does not let a system challenger-shaped decision bind or enforce a live activation', async () => {
      const ruleId = 'rule-live-system-forgery';
      await arm({ ruleId, action: LIVE, enforcement: null, omitApproval: true });
      const activationId = `act-${ruleId}`;
      const artifactId = `art-${ruleId}`;
      const row = workspace.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId) as PiArtifactRow;
      const digest = computeArtifactDigest(mapPiArtifactRow(row));
      workspace.connection.getDb().prepare(`
        INSERT INTO activation_decisions (
          decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
          decision, principal_kind, owner_id, policy_version, authentication_method, credential_id, reason_code, decided_at
        ) VALUES (?, 'activation', ?, ?, ?, ?, 'continue_observing', 'system_safety', NULL, 'rule-policy-challenger-trial-v1', 'system', NULL, 'policy_challenger_trial_start', ?)
      `).run('dec-system-forged-live', activationId, artifactId, digest, JSON.stringify(BLOCK), '2026-12-06T10:00:00.000Z');

      const result = await run(makeGate());
      expect(result.decision).toBe('allow');
      expect(result.warnings?.some((warning) => warning.includes('policy_digest_unbound'))).toBe(true);
      expect(decisions().some((decision) => decision.ruleId === ruleId)).toBe(false);
    });
  });
});
