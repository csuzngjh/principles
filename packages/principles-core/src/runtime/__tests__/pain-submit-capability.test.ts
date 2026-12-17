/**
 * SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §5 — the Core submit capability behind
 * the `pd_submit_pain` MCP tool.
 *
 * These tests exercise the REAL admission gate, the REAL ledger read and the
 * REAL async persistence path; only the failure/unconfirmed cases use a stub,
 * because they are about how the capability reports an outcome it cannot
 * prove, not about the store itself.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import {
  submitPainCapability,
  validateSubmissionAnchor,
  buildMcpIngressReport,
  SUBMIT_PAIN_CAPABILITY_ID,
} from '../pain-submit-capability.js';
import { evaluatePainIngress } from '../pain-ingress.js';
import { resolvePersistedBehaviorTarget } from '../behavior-target-provenance.js';
import { parsePainIngressReport } from '../pain-ingress-payload.js';
import { createDiagnosticianTaskId, PainSignalBridge } from '../pain-signal-bridge.js';
import { CandidateIntakeService } from '../candidate-intake-service.js';
import { PrincipleTreeLedgerAdapter } from '../adapter/principle-tree-ledger-adapter.js';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { applyTrajectorySchemaBase } from '../trajectory-schema.js';
import { computeEffectivePdConfig, getDefaultPdConfig, type PdConfig } from '../config/index.js';

let tmpDir: string;
let stateDir: string;

/**
 * An enabled diagnostician profile for comparisons with the unavailable
 * credential case. Submission can persist without initializing the model.
 */
const TEST_CONFIG = (() => {
  const base: PdConfig = getDefaultPdConfig();
  const config: PdConfig = {
    ...base,
    runtimeProfiles: {
      ...base.runtimeProfiles,
      'submit-test-profile': {
        type: 'pi-ai',
        provider: 'anthropic',
        model: 'claude-test-model',
        apiKeyEnv: 'SUBMIT_TEST_API_KEY',
      },
    },
    internalAgents: {
      defaultRuntime: 'submit-test-profile',
      agents: {
        ...base.internalAgents.agents,
        diagnostician: { enabled: true, runtimeProfile: 'submit-test-profile' },
      },
    },
  };
  return computeEffectivePdConfig(config);
})();

const SUBMIT_DEPS = {
  effectiveConfig: TEST_CONFIG,
  getEnvVar: (name: string) => (name === 'SUBMIT_TEST_API_KEY' ? 'test-key' : undefined),
};

const deps = () => ({ workspaceDir: tmpDir, stateDir, ...SUBMIT_DEPS });

function writeLedger(principles: { id: string; version?: number; status?: string }[]): void {
  const tree = {
    principles: Object.fromEntries(principles.map((p) => [
      p.id,
      {
        id: p.id,
        version: p.version ?? 1,
        text: `principle ${p.id}`,
        triggerPattern: 'when in doubt',
        action: 'verify first',
        status: p.status ?? 'active',
        derivedFromPainIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ])),
    rules: {},
    implementations: {},
    metrics: {},
    lastUpdated: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(stateDir, 'principle_training_state.json'), JSON.stringify({ _tree: tree }, null, 2));
}

const BASE_INPUT = {
  reason: 'Agent skipped the mandated verification step before claiming success.',
  anchorType: 'established_principle' as const,
  anchorRef: 'P-42@1',
  painType: 'principle_deviation' as const,
};

/** Read a persisted task's diagnostic_json through a REAL manager. */
async function diagnosticJsonOf(taskId: string): Promise<Record<string, unknown>> {
  const manager = new RuntimeStateManager({ workspaceDir: tmpDir });
  await manager.initialize();
  try {
    const task = await manager.getTask(taskId);
    expect(task).not.toBeNull();
    return JSON.parse(task?.diagnosticJson ?? '{}') as Record<string, unknown>;
  } finally {
    await manager.close();
  }
}

function freshPainId(suffix = 'a1b2c3d4'): string {
  return `mcp_${Date.now()}_${suffix}`;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-submit-'));
  stateDir = path.join(tmpDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const manager = new RuntimeStateManager({ workspaceDir: tmpDir });
  await manager.initialize();
  await manager.close();
  const trajectory = new Database(path.join(stateDir, 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory);
  trajectory.close();
});

afterEach(() => {
  // Windows keeps the SQLite handle briefly after close(); retry instead of
  // turning a cleanup race into a test failure.
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('validateSubmissionAnchor (§5.6.1)', () => {
  it('accepts an active principle at the exact version', () => {
    writeLedger([{ id: 'P-42' }]);
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-42@1' })).toMatchObject({ ok: true });
  });

  it('accepts probation with a visible warning', () => {
    writeLedger([{ id: 'P-42', status: 'probation' }]);
    const result = validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-42@1' });
    expect(result.ok).toBe(true);
    expect(result.warnings?.join(' ')).toMatch(/anchor_probation/);
  });

  it.each(['candidate', 'archived', 'deprecated'])('rejects %s as not currently valid', (status) => {
    writeLedger([{ id: 'P-42', status }]);
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-42@1' }))
      .toMatchObject({ ok: false, code: 'anchor_not_currently_valid' });
  });

  it('maps missing principle and version mismatch to anchor_not_found', () => {
    writeLedger([{ id: 'P-42', version: 3 }]);
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-99@1' }))
      .toMatchObject({ ok: false, code: 'anchor_not_found' });
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-42@1' }))
      .toMatchObject({ ok: false, code: 'anchor_not_found' });
  });

  it('rejects a malformed anchor reference', () => {
    writeLedger([{ id: 'P-42' }]);
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-42' }))
      .toMatchObject({ ok: false, code: 'anchor_invalid' });
  });

  it('reports an unreadable ledger as unverifiable, never as not-found', () => {
    fs.writeFileSync(path.join(stateDir, 'principle_training_state.json'), '{ not json');
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'established_principle', anchorRef: 'P-42@1' }))
      .toMatchObject({ ok: false, code: 'anchor_unverifiable' });
  });

  it('keeps owner_expectation and agent_instruction free of ledger reads', () => {
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'owner_expectation', anchorRef: 'Owner said so at 14:02' })).toMatchObject({ ok: true });
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'agent_instruction', anchorRef: 'docs/AGENTS.md#verification' })).toMatchObject({ ok: true });
    expect(validateSubmissionAnchor({ stateDir, anchorType: 'agent_instruction', anchorRef: 'just some words' }))
      .toMatchObject({ ok: false, code: 'anchor_invalid' });
  });
});

describe('MCP ingress report and admission (§6.6)', () => {
  it('is always unbound, evidence-free, and submitted — never degrade/refuse', () => {
    const report = buildMcpIngressReport({
      painId: 'mcp_1',
      input: BASE_INPUT,
      anchor: { principleId: 'P-42', principleVersion: '1' },
    });
    expect('error' in report).toBe(false);
    if ('error' in report) return;

    const decision = evaluatePainIngress(report);
    expect(decision.action).toBe('submit');
    if (decision.action !== 'submit') return;
    expect(decision.legacy.provenance).toBe('agent_reported_owner_approved');
    expect(decision.legacy.sessionId).toBeUndefined();
    expect(decision.legacy.evidence).toEqual([]);
    // The CLI's "re-run with --session" hint must NOT reach an MCP agent:
    // there is no session it could ever supply.
    expect(decision.warnings.join(' ')).not.toMatch(/--session/);
    expect(decision.warnings.join(' ')).toMatch(/context_unbound/);
  });

  // The MCP branch sits BEFORE the generic unbound branch. Proving that needs
  // two reports that differ in ONE fact — the channel — and still produce
  // different decisions. Identical facts declared as `external_cli_unbound`
  // get the generic "re-run with --session" advice; `mcp_agent_assisted` is
  // recognised earlier and must never see it. If the ordering regressed, the
  // MCP report would fall through to the generic branch and this test fails.
  it('matches the MCP branch before the generic unbound branch — channel alone decides', () => {
    const generic = parsePainIngressReport({
      identity: { kind: 'manual_pain_id', painId: 'mcp_3' },
      painType: 'principle_deviation',
      source: 'external_cli_unbound',
      reason: BASE_INPUT.reason,
      origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
      correlation: { status: 'unbound', reason: 'missing_host_session' },
      evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
      deviationAnchor: { principleId: 'P-42', principleVersion: '1' },
    });
    expect(generic.ok).toBe(true);
    if (!generic.ok) return;

    const genericDecision = evaluatePainIngress(generic.report);
    expect(genericDecision.action).toBe('submit');
    if (genericDecision.action !== 'submit') return;
    expect(genericDecision.legacy.provenance).toBe('owner_reported_no_host_trace');
    expect(genericDecision.warnings.join(' ')).toMatch(/--session/);

    const mcp = buildMcpIngressReport({
      painId: 'mcp_3',
      input: BASE_INPUT,
      anchor: { principleId: 'P-42', principleVersion: '1' },
    });
    if ('error' in mcp) throw new Error(mcp.message);

    const mcpDecision = evaluatePainIngress(mcp);
    expect(mcpDecision.action).toBe('submit');
    if (mcpDecision.action !== 'submit') return;
    expect(mcpDecision.legacy.provenance).toBe('agent_reported_owner_approved');
    expect(mcpDecision.warnings.join(' ')).not.toMatch(/--session/);
    expect(mcpDecision.warnings).not.toEqual(genericDecision.warnings);
  });

  it('refuses an MCP report that claims a host-bound correlation', () => {
    const parsed = parsePainIngressReport({
      identity: { kind: 'manual_pain_id', painId: 'mcp_4' },
      painType: 'principle_deviation',
      source: 'mcp_agent_assisted',
      reason: BASE_INPUT.reason,
      origin: { kind: 'owner_manual', channel: 'mcp_agent_assisted' },
      correlation: { status: 'bound', hostKind: 'openclaw', sessionId: 'session-123' },
      evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
      deviationAnchor: { principleId: 'P-42', principleVersion: '1' },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const decision = evaluatePainIngress(parsed.report);
    expect(decision.action).toBe('refuse');
    if (decision.action !== 'refuse') return;
    expect(decision.reasonCode).toBe('origin_correlation_mismatch');
    expect(decision.warning).toMatch(/MCP agent-assisted/);
  });

  it('refuses a principle_deviation with no anchor at the parser level', () => {
    const report = buildMcpIngressReport({ painId: 'mcp_2', input: { ...BASE_INPUT }, anchor: undefined });
    expect(report).toMatchObject({ error: 'anchor_invalid' });
  });
});

describe('submitPainCapability (§5.5–§5.7)', () => {
  it('returns submitted with a safe warning when the trajectory projection fails', async () => {
    writeLedger([{ id: 'P-42' }]);
    fs.rmSync(path.join(stateDir, 'trajectory.db'));
    fs.mkdirSync(path.join(stateDir, 'trajectory.db'));
    const receipt = await submitPainCapability({ ...deps(), painId: freshPainId() }, BASE_INPUT);
    expect(receipt).toMatchObject({
      status: 'submitted',
      warnings: [expect.stringMatching(/^context_unbound:/), 'pain_submit_observability_degraded'],
    });
  });

  it('persists a pending task even when the diagnostician has no credential', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId();
    const taskId = createDiagnosticianTaskId(painId);
    const getEnvVar = vi.fn(() => undefined);
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      getEnvVar,
    }, BASE_INPUT);

    expect(receipt).toMatchObject({ status: 'submitted', taskId, diagnosis: { status: 'pending' } });
    expect(getEnvVar).not.toHaveBeenCalled();
    const manager = new RuntimeStateManager({ workspaceDir: tmpDir });
    await manager.initialize();
    try {
      expect(await manager.getTask(taskId)).toMatchObject({ status: 'pending', attemptCount: 0, inputRef: painId });
      // A worker with a usable model can pick up the original task, preserving its identity.
      const run = vi.fn(async () => ({ status: 'retried' as const, taskId, attemptCount: 1 }));
      const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
      const bridge = new PainSignalBridge({
        workspaceDir: tmpDir,
        stateManager: manager,
        runner: { run },
        ledgerAdapter,
        intakeService: new CandidateIntakeService({ stateManager: manager, ledgerAdapter }),
      });
      await bridge.executePendingDiagnosis({ taskId });
      expect(run).toHaveBeenCalledExactlyOnceWith(taskId);
    } finally {
      await manager.close();
    }
  });

  it('persists an accepted submission and returns the handler identity', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId();
    const receipt = await submitPainCapability({ ...deps(), painId }, BASE_INPUT);

    expect(receipt.status).toBe('submitted');
    expect(receipt.capability).toBe(SUBMIT_PAIN_CAPABILITY_ID);
    expect(receipt.painId).toBe(painId);
    expect(receipt.taskId).toBe(createDiagnosticianTaskId(painId));
    expect(receipt.provenance).toBe('agent_reported_owner_approved');
    expect(receipt.diagnosis).toEqual({ status: 'pending' });
    expect(receipt.error).toBeNull();

    const manager = new RuntimeStateManager({ workspaceDir: tmpDir });
    await manager.initialize();
    const task = await manager.getTask(receipt.taskId as string);
    expect(task).not.toBeNull();
    expect(task?.status).toBe('pending');
    expect(task?.taskKind).toBe('diagnostician');
    const diagnostic = JSON.parse(String(task?.diagnosticJson)) as Record<string, unknown>;
    expect(diagnostic?.deviationAnchor).toEqual({ principleId: 'P-42', principleVersion: '1' });
    expect(diagnostic?.provenance).toBe('agent_reported_owner_approved');
    // T07: no self-assessed score — severity lands on the shared default.
    expect(diagnostic?.severity).toBe('moderate');
    await manager.close();

    // T07 observability read-back: the MCP path never supplies a score, so the
    // persisted trajectory row must carry DEFAULT_PAIN_SCORE (40), not 80.
    const db = new Database(path.join(stateDir, 'trajectory.db'), { readonly: true });
    try {
      const painRow = db.prepare('SELECT score, severity FROM pain_events').get() as {
        score: number;
        severity: string;
      };
      expect(painRow.score).toBe(40);
      expect(painRow.severity).toBe('moderate');
    } finally {
      db.close();
    }
  });

  it('persists the structured anchor for every anchor type (§11/T03)', async () => {
    writeLedger([{ id: 'P-42' }]);
    const cases = [
      { anchorType: 'established_principle', anchorRef: 'P-42@1', painType: 'principle_deviation' as const },
      { anchorType: 'owner_expectation', anchorRef: '本次对话 Owner: "先验证再宣布完成"', painType: 'unclassified' as const },
      { anchorType: 'agent_instruction', anchorRef: 'AGENTS.md#verification', painType: 'unclassified' as const },
    ] as const;

    for (const [index, anchor] of cases.entries()) {
      const painId = freshPainId(`anc0000${index}`);
      const receipt = await submitPainCapability(
        { ...deps(), painId },
        { ...BASE_INPUT, ...anchor, ...(anchor.painType ? { painType: anchor.painType } : {}) },
      );
      expect(receipt.status, JSON.stringify(receipt)).toBe('submitted');

      const manager = new RuntimeStateManager({ workspaceDir: tmpDir });
      await manager.initialize();
      const task = await manager.getTask(receipt.taskId as string);
      const diagnostic = JSON.parse(String(task?.diagnosticJson)) as Record<string, unknown>;
      expect(diagnostic.anchor).toEqual({ type: anchor.anchorType, ref: anchor.anchorRef });
      await manager.close();
    }
  });

  it('refuses without a handler-generated painId and writes nothing', async () => {
    writeLedger([{ id: 'P-42' }]);
    const receipt = await submitPainCapability({ ...deps(), painId: '' }, BASE_INPUT);
    expect(receipt.status).toBe('refused');
    expect(receipt.error?.code).toBe('invalid_call');
    expect(receipt.taskId).toBeNull();
  });

  it('refuses a taskId that contradicts the painId', async () => {
    writeLedger([{ id: 'P-42' }]);
    const receipt = await submitPainCapability(
      { ...deps(), painId: freshPainId(), taskId: 'diagnosis_something_else' },
      BASE_INPUT,
    );
    expect(receipt.status).toBe('refused');
    expect(receipt.error?.code).toBe('invalid_call');
  });

  it('refuses an anchor that is not currently valid, before any write', async () => {
    writeLedger([{ id: 'P-42', status: 'candidate' }]);
    const receipt = await submitPainCapability({ ...deps(), painId: freshPainId() }, BASE_INPUT);
    expect(receipt.status).toBe('refused');
    expect(receipt.error?.code).toBe('anchor_not_currently_valid');
  });

  it('reports a duplicate as duplicate, not as a write failure', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('dup11111');
    const first = await submitPainCapability({ ...deps(), painId }, BASE_INPUT);
    expect(first.status).toBe('submitted');
    const second = await submitPainCapability({ ...deps(), painId }, BASE_INPUT);
    expect(second.status).toBe('refused');
    expect(second.error?.code).toBe('task_duplicate');
    expect(second.taskId).toBe(first.taskId);
  });

  it('reports an unconfirmed outcome when the write throws, keeping the identity', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('throw111');
    const receipt = await submitPainCapability(
      {
        ...deps(),
        painId,
        serviceFactory: () => ({ recordPain: async () => { throw new Error('connection reset'); } }),
      },
      BASE_INPUT,
    );
    expect(receipt.status).toBe('submit_unconfirmed');
    expect(receipt.painId).toBe(painId);
    expect(receipt.taskId).toBe(createDiagnosticianTaskId(painId));
    expect(receipt.nextAction).toMatch(/pd task show/);
  });
});

// ── PRI-1260: host-session claim verification at the submit boundary ─────────

describe('submitPainCapability host-session association (PRI-1260)', () => {
  it('a VERIFIED claim becomes the task sessionIdHint and the receipt association', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('00000001');
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      hostSessionClaim: { threadId: 'thread-1', sessionId: 'sess-1', itemId: 'item-5' },
      verifyHostSession: () => ({ status: 'verified', sessionId: 'sess-1' }),
    }, BASE_INPUT);

    expect(receipt.status).toBe('submitted');
    expect(receipt.sessionAssociation).toEqual({ status: 'verified', sessionId: 'sess-1' });
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    // A session hint establishes attribution only, never a target text read.
    expect(payload.sessionIdHint).toBe('sess-1');
  });

  it('a verified claim carrying inputEvidence marks the payload evidenceClass available with the entry count', async () => {
    // Review round: verified turn texts land in the task's top-level
    // `evidence`; leaving evidenceClass unavailable made
    // checkIngressTopLevelConsistency reject the task at diagnosis read.
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('00000004');
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      hostSessionClaim: { threadId: 'thread-1' },
      hostKind: 'codex',
      verifyHostSession: () => ({
        status: 'verified', sessionId: 'thread-1', submissionTurnId: 'report', toolCallId: 'call', targetTurnId: 'turn-1',
        inputEvidence: [
          { sourceRef: 'governance_observation:codex|thread-1|turn-1|user', note: 'user text' },
          { sourceRef: 'governance_observation:codex|thread-1|turn-1|assistant', note: 'assistant text' },
        ],
      }),
    }, BASE_INPUT);

    expect(receipt.status, JSON.stringify(receipt.error)).toBe('submitted');
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    expect(payload.painIngress).toMatchObject({ evidenceClass: { status: 'available', entryCount: 2 } });
    expect(payload.evidence).toHaveLength(2);
  });

  it('a verified claim carrying an EMPTY inputEvidence keeps the unavailable class so the task stays readable', async () => {
    // The public HostSessionVerification interface does not forbid
    // inputEvidence: []. Persisting available/0 would fail
    // parseEvidenceClass (entryCount >= 1) on every later diagnostic read —
    // a successfully submitted task would be undiagnosable.
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('00000004');
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      hostSessionClaim: { threadId: 'thread-1' },
      verifyHostSession: () => ({ status: 'verified', sessionId: 'sess-1', inputEvidence: [] }),
    }, BASE_INPUT);

    expect(receipt.status, JSON.stringify(receipt.error)).toBe('submitted');
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    expect(payload.painIngress).not.toMatchObject({ evidenceClass: { status: 'available', entryCount: 0 } });
    expect(payload.painIngress).toMatchObject({ evidenceClass: { status: 'unavailable' } });
    expect(payload.evidence ?? []).toHaveLength(0);
  });

  it('an UNVERIFIED claim keeps the legal unbound contract with the SPECIFIC cause on the receipt', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('00000002');
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      hostSessionClaim: { sessionId: 'not-in-this-workspace' },
      verifyHostSession: () => ({ status: 'unverified', detail: 'host_session_not_in_workspace_trajectory' }),
    }, BASE_INPUT);

    expect(receipt.status).toBe('submitted');
    expect(receipt.sessionAssociation).toEqual({ status: 'unverified', detail: 'host_session_not_in_workspace_trajectory' });
    expect(receipt.warnings).toContain('host_session_unverified:host_session_not_in_workspace_trajectory');
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    // No claim ever reaches the payload unverified — historical unbound shape.
    expect(payload.sessionIdHint).toBeNull();
    expect(payload.painIngress).toMatchObject({ correlation: { status: 'unbound', reason: 'missing_host_session' } });
  });

  it('no claim → sessionAssociation absent, payload unchanged (historical contract)', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('00000003');
    const receipt = await submitPainCapability({ ...deps(), painId }, BASE_INPUT);

    expect(receipt.status).toBe('submitted');
    expect(receipt.sessionAssociation).toEqual({ status: 'absent' });
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    expect(payload.sessionIdHint).toBeNull();
  });
});

// ── Review round 2 (directives I2/I4/J3): targetTurnId normalization + consent-blocked persistence ──

describe('submitPainCapability — requested target hint normalization and consent gating', () => {
  async function persistedHint(input: { targetTurnId?: string }, detail: string): Promise<string | undefined> {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('00000009');
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      verifyHostSession: () => ({ status: 'unverified', detail }),
    }, { ...BASE_INPUT, ...input });
    expect(receipt.status, JSON.stringify(receipt.error)).toBe('submitted');
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    const ingress = payload.painIngress as Record<string, unknown> | undefined;
    const hint = ingress !== undefined && Object.hasOwn(ingress, 'requestedTargetTurnId')
      ? ingress.requestedTargetTurnId
      : undefined;
    expect(hint === undefined || typeof hint === 'string').toBe(true);
    return typeof hint === 'string' ? hint : undefined;
  }

  it('I4: turn-10, " turn-10 " and "turn-10 " persist the IDENTICAL trimmed id; case is preserved', async () => {
    for (const variant of ['turn-10', ' turn-10 ', 'turn-10 ']) {
      const hint = await persistedHint({ targetTurnId: variant }, 'codex_host_metadata_missing');
      expect(hint).toBe('turn-10');
    }
    expect(await persistedHint({ targetTurnId: 'Turn-Ten' }, 'codex_host_metadata_missing')).toBe('Turn-Ten');
  });

  it('I4: empty/whitespace, over-length and control-character targets persist NO hint', async () => {
    expect(await persistedHint({ targetTurnId: '' }, 'codex_host_metadata_missing')).toBeUndefined();
    expect(await persistedHint({ targetTurnId: '   ' }, 'codex_host_metadata_missing')).toBeUndefined();
    expect(await persistedHint({ targetTurnId: 'x'.repeat(201) }, 'codex_host_metadata_missing')).toBeUndefined();
    expect(await persistedHint({ targetTurnId: 'bad\u0007turn' }, 'codex_host_metadata_missing')).toBeUndefined();
  });

  it('J3: a consent-BLOCKED submission persists NO host turn metadata at all', async () => {
    // blocked_by_consent = the minimal-metadata authorization is OFF: the
    // model-named turn id is not Owner business input and must not reach the
    // persisted task (directive J2). The unbound hint survives only on the
    // designated fallback causes.
    expect(await persistedHint({ targetTurnId: 'turn-10' }, 'blocked_by_consent')).toBeUndefined();
    // Every other unbound cause keeps the r2b hint contract.
    expect(await persistedHint({ targetTurnId: 'turn-10' }, 'host_context_conflict')).toBe('turn-10');
  });

  it('J3: a consent-blocked submission persists no session metadata (real store read-back)', async () => {
    writeLedger([{ id: 'P-42' }]);
    const painId = freshPainId('0000000a');
    const receipt = await submitPainCapability({
      ...deps(),
      painId,
      hostSessionClaim: { threadId: 'thread-1', sessionId: 'sess-1', itemId: 'item-5' },
      verifyHostSession: () => ({ status: 'unverified', detail: 'blocked_by_consent' }),
    }, { ...BASE_INPUT, targetTurnId: 'turn-77' });

    expect(receipt.status).toBe('submitted');
    expect(receipt.sessionAssociation).toEqual({ status: 'unverified', detail: 'blocked_by_consent' });
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    // Zero unauthorized identity metadata: no session hint, no turn ids, no
    // hint inside the ingress block (directive J2).
    expect(payload.sessionIdHint).toBeNull();
    const ingress = payload.painIngress as Record<string, unknown>;
    expect(ingress.correlation).toEqual({ status: 'unbound', reason: 'missing_host_session' });
    expect(Object.hasOwn(ingress, 'requestedTargetTurnId')).toBe(false);
    expect(Object.hasOwn(ingress, 'verifiedHostSession')).toBe(false);
  });

  it('accepts explicit evidence-based types for non-principle anchors while still refusing explicit principle_deviation', async () => {
    const ownerExpectationInput = {
      reason: 'Owner explicitly said they were disappointed that the Agent delivered a summary without executing authenticated checks.',
      anchorType: 'owner_expectation' as const,
      anchorRef: '本次对话 Owner 原始任务要求',
      painType: 'user_frustration' as const,
    };
    const agentInstructionInput = {
      reason: 'Agent skipped the required pre-edit check.',
      anchorType: 'agent_instruction' as const,
      anchorRef: 'AGENTS.md#0-error-context',
      painType: 'unclassified' as const,
    };

    const ownerReport = buildMcpIngressReport({ painId: 'mcp_oe_default', input: ownerExpectationInput, anchor: undefined });
    expect('error' in ownerReport).toBe(false);
    if (!('error' in ownerReport)) {
      expect(ownerReport.painType).toBe('user_frustration');
    }

    const instructionReport = buildMcpIngressReport({ painId: 'mcp_ai_default', input: agentInstructionInput, anchor: undefined });
    expect('error' in instructionReport).toBe(false);
    if (!('error' in instructionReport)) {
      expect(instructionReport.painType).toBe('unclassified');
    }

    const ownerReceipt = await submitPainCapability({ ...deps(), painId: freshPainId('oe000001') }, ownerExpectationInput);
    expect(ownerReceipt.status, JSON.stringify(ownerReceipt.error)).toBe('submitted');
    expect(ownerReceipt.anchor).toEqual({ type: 'owner_expectation', ref: ownerExpectationInput.anchorRef });
    const ownerPayload = await diagnosticJsonOf(ownerReceipt.taskId as string);
    expect(ownerPayload.anchor).toEqual({ type: 'owner_expectation', ref: ownerExpectationInput.anchorRef });

    const instructionReceipt = await submitPainCapability({ ...deps(), painId: freshPainId('ai000001') }, agentInstructionInput);
    expect(instructionReceipt.status, JSON.stringify(instructionReceipt.error)).toBe('submitted');
    expect(instructionReceipt.anchor).toEqual({ type: 'agent_instruction', ref: agentInstructionInput.anchorRef });

    const invalidExplicit = await submitPainCapability(
      { ...deps(), painId: freshPainId('oe000002') },
      { ...ownerExpectationInput, painType: 'principle_deviation' },
    );
    expect(invalidExplicit.status).toBe('refused');
    expect(invalidExplicit.error?.code).toBe('anchor_invalid');
    expect(invalidExplicit.nextAction).toContain('user_frustration, tool_failure, subagent_error, or unclassified');
  });
});

describe('P0 T21 · the Core boundary also refuses ungrounded adapter enrichment', () => {
  it.each([
    { label: 'no action', proven: undefined, requested: undefined, blocked: undefined },
    { label: 'conflicting hint', proven: 'A', requested: 'B', blocked: undefined },
    { label: 'blocked source', proven: 'A', requested: 'A', blocked: 'consent_revoked' as const },
  ])('$label never persists turn text', async ({ proven, requested, blocked }) => {
    writeLedger([{ id: 'P-42' }]);
    const receipt = await submitPainCapability({
      ...deps(),
      painId: freshPainId('00000092'),
      hostKind: 'codex',
      verifyHostSession: () => ({
        status: 'verified', sessionId: 'session', submissionTurnId: 'C', toolCallId: 'call',
        ...(proven ? { targetTurnId: proven } : {}),
        ...(blocked ? { targetEvidenceBlockedReason: blocked } : {}),
        inputEvidence: [{ sourceRef: 'governance_observation:session|A', note: 'do-not-retain' }],
      }),
    }, { ...BASE_INPUT, ...(requested ? { targetTurnId: requested } : {}) });
    expect(receipt.status).toBe('submitted');
    const payload = await diagnosticJsonOf(receipt.taskId as string);
    expect(JSON.stringify(payload)).not.toContain('do-not-retain');
    expect(payload.painIngress).toMatchObject({ evidenceClass: { status: 'unavailable' } });
    expect(payload.recovery).toMatchObject({
      state: blocked ? 'blocked_by_source_material_consent' : 'waiting_for_receipt',
      reasonCode: blocked ? 'target_turn_source_material_consent_revoked'
        : proven ? 'target_turn_identity_conflict' : 'target_turn_identity_unavailable',
    });
    if (!blocked) expect(receipt.sessionAssociation).toEqual({ status: 'verified', sessionId: 'session', submissionTurnId: 'C' });
  });
});


describe('11 Ingress: direct capability certifies scope before writing the first body', () => {
  const a = { sourceRef: 'governance_observation:codex|session|A|user', note: 'A original' };
  const b = { sourceRef: 'governance_observation:codex|session|B|user', note: 'B unrelated' };
  const cross = { sourceRef: 'governance_observation:codex|another-session|A|user', note: 'A from another session' };
  const disagree = { ...a, note: 'A contradictory copy' };
  const wrongHost = { sourceRef: 'governance_observation:openclaw|session|A|user', note: 'A from another host' };

  async function submit(overrides: { entries: (typeof a)[]; toolCallId?: string; owner?: true }) {
    writeLedger([{ id: 'P-42' }]);
    const receipt = await submitPainCapability({
      ...deps(), painId: freshPainId('00000093'), hostKind: 'codex',
      verifyHostSession: () => ({
        status: 'verified', sessionId: 'session', submissionTurnId: 'C', targetTurnId: 'A',
        toolCallId: overrides.toolCallId, inputEvidence: overrides.entries,
      }),
    }, overrides.owner ? {
      reason: 'Owner supplied a separate account, not a host excerpt.',
      anchorType: 'owner_expectation', anchorRef: 'Owner words', painType: 'user_frustration',
    } : BASE_INPUT);
    expect(receipt.status).toBe('submitted');
    if (!receipt.painId || !receipt.taskId) throw new Error('missing submit identity');
    const diagnostic = await diagnosticJsonOf(receipt.taskId);
    return {
      receipt, diagnostic,
      proof: resolvePersistedBehaviorTarget({
        taskId: receipt.taskId, inputRef: receipt.painId, diagnosticJson: JSON.stringify(diagnostic),
      }, tmpDir),
    };
  }

  it.each([
    ['another turn', [b]],
    ['another session', [cross]],
    ['another host', [wrongHost]],
    ['matching and unrelated rows', [a, b]],
    ['contradictory copies of one reference', [a, disagree]],
    ['blank body', [{ ...a, note: '   ' }]],
  ] as const)('rejects %s as a whole before it becomes evidence', async (_label, entries) => {
    const { diagnostic, receipt, proof } = await submit({ entries: [...entries], toolCallId: 'call' });
    expect(receipt.sessionAssociation).toMatchObject({ status: 'verified', targetTurnId: 'A' });
    expect(diagnostic.evidence).toEqual([]);
    expect(diagnostic.painIngress).not.toHaveProperty('targetBodyDigest');
    expect(diagnostic.recovery).toMatchObject({ state: 'waiting_for_target_evidence', reasonCode: 'target_turn_evidence_invalid' });
    expect(proof).toMatchObject({ status: 'verified', targetTurnId: 'A', sealedExcerpts: [] });
  });

  it('keeps an identical exact duplicate once in a readable seal', async () => {
    const { diagnostic, proof } = await submit({ entries: [a, { ...a }], toolCallId: 'call' });
    expect(diagnostic.evidence).toEqual([a]);
    expect(diagnostic.painIngress).toMatchObject({ evidenceClass: { status: 'available', entryCount: 1 } });
    expect(proof).toMatchObject({ status: 'verified', targetTurnId: 'A', sealedExcerpts: [a] });
  });

  it('does not treat target or body as proven without a physical call witness', async () => {
    const { diagnostic, receipt, proof } = await submit({ entries: [a] });
    expect(receipt.sessionAssociation).not.toHaveProperty('targetTurnId');
    expect(diagnostic.evidence).toEqual([]);
    expect(diagnostic.recovery).toMatchObject({ state: 'waiting_for_receipt', reasonCode: 'target_turn_identity_unavailable' });
    expect(proof).toMatchObject({ status: 'unverified', independentOwner: false });
  });

  it('rejects a bad early body without locking a genuine Owner account', async () => {
    const { diagnostic, proof } = await submit({ entries: [b], toolCallId: 'call', owner: true });
    expect(diagnostic.evidence).toEqual([]);
    expect(diagnostic.anchor).toEqual({ type: 'owner_expectation', ref: 'Owner words' });
    expect(diagnostic.recovery).toBeUndefined();
    expect(proof).toMatchObject({ status: 'verified', targetTurnId: 'A', sealedExcerpts: [] });
  });

  it('an unknown parser refusal is not guessed to be missing or a specific conflict', async () => {
    writeLedger([{ id: 'P-42' }]);
    const detail = 'host_context_invalid:future_unrecognized_native_reason';
    const receipt = await submitPainCapability({
      ...deps(), painId: freshPainId('00000094'), hostKind: 'codex',
      verifyHostSession: () => ({ status: 'unverified', detail }),
    }, BASE_INPUT);
    expect(receipt.status).toBe('submitted');
    expect(receipt.sessionAssociation).toEqual({ status: 'unverified', detail });
    const diagnostic = await diagnosticJsonOf(receipt.taskId as string);
    expect(diagnostic.evidence).toEqual([]);
    expect(diagnostic.recovery).toMatchObject({ state: 'ambiguous_receipt', reasonCode: 'host_context_invalid' });
  });
});
