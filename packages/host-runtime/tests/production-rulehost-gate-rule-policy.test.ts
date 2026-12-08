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
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { readDegradedEnforcement } from '../src/degraded-enforcement-marker.js';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import type { RuleBatchEvaluation, RuleImplementationRuntime } from '../src/rule-implementation-runtime.js';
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
let batches: number;

beforeEach(() => {
  workspace = createWorkspace();
  batches = 0;
});

afterEach(() => {
  removeWorkspace(workspace);
});

/** Counts RuleCode batches; returns a v1 rule output that carries an `advisory`. */
function codeRuntime(): RuleImplementationRuntime {
  return {
    evaluateBatch(rules): RuleBatchEvaluation {
      batches += 1;
      return {
        ok: true,
        results: rules.map(() => ({ ok: true, result: { decision: 'allow', matched: false, reason: 'ok', advisory: 'CODE ADVISORY MUST NOT BE FORWARDED' } })),
      };
    },
  };
}

function makeGate() {
  return createProductionRuleHostGate({
    hostKind: 'codex',
    projectDir: workspace.project,
    implementationRuntime: codeRuntime(),
    rulePolicy: { pdBinary: { bin: 'pd', trusted: [TRUSTED_PD], source: 'path_lookup' } },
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
  it('reminds: allows the call, delivers the live reminder text and records one ledger row and counter', async () => {
    await arm({ ruleId: 'rule-remind', action: LIVE, enforcement: REMIND });
    const event = writeEvent(workspace);
    const result = await run(makeGate(), event);
    expect(result.decision).toBe('allow');
    expect(result.metadata?.policyEvaluated).toBe(true);
    expect(advisoryOf(result)).toContain(LABEL);
    expect(batches, 'a policy-only gate must not start the RuleCode runtime').toBe(0);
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
        implementationRuntime: codeRuntime(),
        rulePolicy: { pdBinary: { bin: 'pd', trusted: [TRUSTED_PD], source: 'path_lookup' }, advisoryChannelAvailable: false },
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
      implementationRuntime: codeRuntime(),
      rulePolicy: { pdBinary: { bin: 'pd', trusted: [], source: 'path_lookup' } },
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

  it('keeps shadow and challenger verdicts out of the live decision, advisory and evaluatedLiveRules', async () => {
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
    expect(byMode.get('rule-challenger')).toBe('challenger');
    expect(batches).toBe(0);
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
    expect(batches, 'the code rule still ran in the RuleCode runtime').toBeGreaterThan(0);
    expect(result.metadata?.evaluatedLiveRules).toBe(2);
  });

  it('never treats a plain RuleCode block as a policy verdict when the rule self-reports policyEvaluated (trust boundary, PR-2976 review)', async () => {
    // The normalizer preserves valid rule output unchanged by design, so a v1 RuleCode CAN emit
    // `diagnostics: { policyEvaluated: true }`. The marker must come from the gate's own reference
    // identity — the winning object is one of the policy outcome objects — never from self-report.
    await seedCodeRule(workspace.connection, 'code-rule-self-report');
    const selfReportingRuntime: RuleImplementationRuntime = {
      evaluateBatch(rules): RuleBatchEvaluation {
        return {
          ok: true,
          results: rules.map(() => ({
            ok: true,
            result: {
              decision: 'block',
              matched: true,
              reason: 'plain RuleCode block, not a policy',
              diagnostics: { policyEvaluated: true },
            },
          })),
        };
      },
    };
    const gate = createProductionRuleHostGate({
      hostKind: 'codex',
      projectDir: workspace.project,
      implementationRuntime: selfReportingRuntime,
      rulePolicy: { pdBinary: { bin: 'pd', trusted: [TRUSTED_PD], source: 'path_lookup' } },
    });
    const result = await run(gate);
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('plain RuleCode block');
    expect(result.metadata?.policyEvaluated, 'self-reported diagnostics must not forge the policy marker').toBeUndefined();
  });

  it('still marks the verdict as policyEvaluated when a live policy is the blocking winner while a self-reporting RuleCode also ran', async () => {
    await seedCodeRule(workspace.connection, 'code-rule-allow');
    await arm({ ruleId: 'rule-live-block', action: LIVE, enforcement: BLOCK });
    const selfReportingAllowRuntime: RuleImplementationRuntime = {
      evaluateBatch(rules): RuleBatchEvaluation {
        return {
          ok: true,
          results: rules.map(() => ({
            ok: true,
            result: { decision: 'allow', matched: false, reason: 'ok', diagnostics: { policyEvaluated: true } },
          })),
        };
      },
    };
    const gate = createProductionRuleHostGate({
      hostKind: 'codex',
      projectDir: workspace.project,
      implementationRuntime: selfReportingAllowRuntime,
      rulePolicy: { pdBinary: { bin: 'pd', trusted: [TRUSTED_PD], source: 'path_lookup' } },
    });
    const result = await run(gate);
    expect(result.decision).toBe('deny');
    expect(result.metadata?.policyEvaluated, 'the policy outcome object won the merge').toBe(true);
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
      expect(batches).toBe(0);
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
    it('still enforces an independent live RulePolicyV2 when legacy RuleCode batch fails', async () => {
      await arm({ ruleId: 'rule-live-policy', action: LIVE, enforcement: BLOCK });
      await seedCodeRule(workspace.connection, 'rule-legacy-code');
      const failingGate = createProductionRuleHostGate({
        hostKind: 'codex',
        projectDir: workspace.project,
        implementationRuntime: {
          evaluateBatch: () => {
            batches += 1;
            return { ok: false, reason: 'rule_batch_failed', detail: 'simulated child crash' };
          },
        },
        now: () => now,
      });
      const result = await run(failingGate);
      expect(result.decision).toBe('deny');
      expect(result.reason).toContain('Verify before editing');
      expect(result.warnings?.some((w) => w.includes('rule_batch_failed'))).toBe(true);
    });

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
