/**
 * PRI-1282 Phase 4 — the standalone OpenClaw workspace worker.
 *
 * Covers the ownership gate (refuse anything but service_host_owned,
 * fail-closed on an unreadable marker), the real bounded cycle against a real
 * workspace (empty cycle = truthful `ready`, never fabricated progress), the
 * no-consume readiness self-check, the liveness evidence file, and the
 * host-facts pin: PRI-1278 deleted the Gateway auto-consumer, so this worker
 * is the ONLY driver of the shared consumer cycle for OpenClaw workspaces
 * and its ports are pinned directly against the package constants.
 *
 * Ownership reads use the cycle's injection seam (`options.ownership`) —
 * vi.mock cannot intercept a module's INTERNAL calls, and the real manifest
 * chain has its own install-layout suite.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeOpenClawWorkerReadiness,
  openclawWorkerCycleDriver,
  painNeedsRecoveryAttempt,
  patrolRecoveryEligibility,
  RECOVERY_ATTEMPT_MIN_INTERVAL_MS,
  RECOVERY_TERMINAL_RETRY_COOLDOWN_MS,
  readOpenClawWorkerLiveness,
  runOpenClawWorkspaceWorkerCycle,
} from '../../src/openclaw-worker.js';
import { applyTrajectorySchemaBase, createDiagnosticianTaskId, createRuntimeStateHandle, getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { submitPainCapability } from '@principles/core/runtime/pain-submit-capability';
import { AGENT_TOOL_NAMES, HIGH_RISK_TOOL_NAMES, LOW_RISK_WRITE_TOOL_NAMES, READ_ONLY_TOOL_NAMES } from '../../src/constants/tools.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import { SystemLogger } from '../../src/core/system-logger.js';
import { classifyPainEvidenceCompleteness, listGovernanceConversationTextsForHostTurn, recordConversationIngestionConsent, runInternalizationConsumerCycle, runPainEvidenceRecovery, runPendingDiagnosticianOnce } from '@principles/host-runtime';
import type { WorkspaceBackgroundOwnership } from '@principles/install-layout';
import type { InternalizationConsumerCyclePorts } from '@principles/host-runtime';
import { prepareOpenClawPromptRound } from '../../src/hooks/prompt.js';
import { readOpenclawTargetTurnEvidence, runAfterToolCallReceiptFallback } from '../../src/hooks/pain-receipt-fallback.js';
import { safeRmDir } from '../test-utils.js';
import { clearOpenclawRunTurnCorrelationsForTest, confirmOpenclawRunTurnMessage, rememberOpenclawRunTurnCorrelation, resolveOpenclawRunTurnCorrelation } from '../../src/hooks/openclaw-run-turn-correlation.js';

vi.mock('../../src/core/system-logger.js');
// Spread-mock host-runtime (ERR-115 pattern): default delegates to the real
// implementations so the cycle tests exercise production behavior; individual
// cases override for capture/injection.
vi.mock('@principles/host-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/host-runtime')>();
  return {
    ...actual,
    runInternalizationConsumerCycle: vi.fn(async (...args: Parameters<typeof actual.runInternalizationConsumerCycle>) => actual.runInternalizationConsumerCycle(...args)),
    runPendingDiagnosticianOnce: vi.fn(async (...args: Parameters<typeof actual.runPendingDiagnosticianOnce>) => actual.runPendingDiagnosticianOnce(...args)),
    runPainEvidenceRecovery: vi.fn(async (...args: Parameters<typeof actual.runPainEvidenceRecovery>) => actual.runPainEvidenceRecovery(...args)),
    classifyPainEvidenceCompleteness: vi.fn((...args: Parameters<typeof actual.classifyPainEvidenceCompleteness>) => actual.classifyPainEvidenceCompleteness(...args)),
    listGovernanceConversationTextsForHostTurn: vi.fn((...args: Parameters<typeof actual.listGovernanceConversationTextsForHostTurn>) => actual.listGovernanceConversationTextsForHostTurn(...args)),
  };
});

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let workspaceDir: string;

const LEGACY: WorkspaceBackgroundOwnership = { status: 'legacy_owned', source: 'no_record', generation: 0 };
const SERVICE_HOST_OWNED: WorkspaceBackgroundOwnership = {
  status: 'service_host_owned',
  generation: 2,
  record: { state: 'service_host_owned', effectiveOwner: 'service_host', generation: 2, operationId: null, previousOwner: null, targetOwner: null, updatedAt: '2026-11-22T00:00:00.000Z' },
};
const UNREADABLE: WorkspaceBackgroundOwnership = { status: 'manifest_unreadable', reason: 'install_manifest_missing', nextAction: 'restore' };

beforeEach(() => {
  clearOpenclawRunTurnCorrelationsForTest();
  vi.clearAllMocks();
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-worker-'));
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), [
    'version: 1',
    'features:',
    '  internalization_auto_consumer:',
    '    category: quiet',
    '    enabled: true',
    '',
  ].join('\n'));
});

afterEach(() => {
  // PRI-840 precedent: the F8-authorized capture path opens real trajectory
  // SQLite handles inside these tests; on Windows rmSync throws EPERM while
  // any file in the tree still has an open handle. safeRmDir tolerates the
  // EPERM/ENOTEMPTY/EBUSY cleanup race instead of failing the test.
  safeRmDir(workspaceDir);
});

function ownership(value: WorkspaceBackgroundOwnership): () => WorkspaceBackgroundOwnership {
  return () => value;
}

/** Test-only initialized-workspace fixture: production worker paths stay fail-closed. */
function primeWorkspaceDatabases(): void {
  const state = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  state.getDb();
  state.close();
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory, { views: true });
  trajectory.close();
}

describe('painNeedsRecoveryAttempt — public compatibility', () => {
  it('never skips a waiting_for_receipt task even when evidence classifies complete', () => {
    // The public helper keeps its original predicate. The actual patrol
    // separately excludes tasks owned by Core's exact evidence path.
    expect(painNeedsRecoveryAttempt('complete', true)).toBe(true);
  });

  it('skips only a genuinely complete AND non-waiting pain', () => {
    expect(painNeedsRecoveryAttempt('complete', false)).toBe(false);
  });

  it('always attempts incomplete evidence regardless of waiting state', () => {
    expect(painNeedsRecoveryAttempt('incomplete_empty_skeletons', false)).toBe(true);
    expect(painNeedsRecoveryAttempt('incomplete_unbound_but_correlatable', true)).toBe(true);
    expect(painNeedsRecoveryAttempt('unrecoverable_no_correlation', false)).toBe(true);
  });
});

describe('patrolRecoveryEligibility — retry scheduling (PRI-1347)', () => {
  const NOW = Date.parse('2026-12-15T12:00:00Z');
  const iso = (ms: number): string => new Date(ms).toISOString();

  it('a pain with no prior record is immediately eligible', () => {
    expect(patrolRecoveryEligibility(undefined, NOW)).toEqual({ eligible: true, cooldownRetry: false });
  });

  it('permanent terminal verdicts are never retried', () => {
    for (const reason of ['unrecoverable_no_correlation', 'binding_anchor_not_found', 'binding_conflict', 'session_not_in_host_transcript']) {
      expect(patrolRecoveryEligibility({ attempts: 1, lastAttemptAt: iso(NOW - 7 * 24 * 3600_000), terminalReason: reason }, NOW))
        .toEqual({ eligible: false, reason: 'terminal_permanent' });
    }
  });

  it('budget-exhausted terminal waits for the cooldown, then re-examines exactly once', () => {
    const exhausted = { attempts: 3, lastAttemptAt: iso(NOW - 2 * 3600_000), terminalReason: 'recovery_budget_exhausted' };
    expect(patrolRecoveryEligibility(exhausted, NOW))
      .toEqual({ eligible: false, reason: 'terminal_cooldown_wait' });
    const cooledDown = { ...exhausted, lastAttemptAt: iso(NOW - RECOVERY_TERMINAL_RETRY_COOLDOWN_MS - 1000) };
    expect(patrolRecoveryEligibility(cooledDown, NOW))
      .toEqual({ eligible: true, cooldownRetry: true });
  });

  it('non-terminal attempts are spaced so transient gaps can close', () => {
    // the incident failure mode: 3 attempts inside 4 minutes convicted a
    // transient gap as permanent death. A retry inside the spacing window
    // waits; after it, the attempt proceeds.
    const recent = { attempts: 1, lastAttemptAt: iso(NOW - 5 * 60_000) };
    expect(patrolRecoveryEligibility(recent, NOW))
      .toEqual({ eligible: false, reason: 'attempt_spacing_wait' });
    const spaced = { attempts: 1, lastAttemptAt: iso(NOW - RECOVERY_ATTEMPT_MIN_INTERVAL_MS - 1000) };
    expect(patrolRecoveryEligibility(spaced, NOW))
      .toEqual({ eligible: true, cooldownRetry: false });
  });

  it('an unparseable timestamp never wedges scheduling (treated as long ago)', () => {
    expect(patrolRecoveryEligibility({ attempts: 1, lastAttemptAt: 'not-a-date' }, NOW))
      .toEqual({ eligible: true, cooldownRetry: false });
  });
});

describe('runOpenClawWorkspaceWorkerCycle — ownership gate', () => {
  it('refuses a legacy-owned workspace (manual invocation cannot create a double consumer)', async () => {
    const result = await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(LEGACY) });
    expect(result).toMatchObject({ mode: 'paused', reason: expect.stringContaining('openclaw_workspace_not_service_host_owned:legacy_owned') });
    expect(result.report).toBeUndefined();
  });

  it('fails closed on an unreadable ownership marker', async () => {
    const result = await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(UNREADABLE) });
    expect(result).toMatchObject({ mode: 'degraded', reason: expect.stringContaining('openclaw_owner_marker_unreadable') });
  });

  it('degrades on a missing workspace directory', async () => {
    const result = await runOpenClawWorkspaceWorkerCycle({ workspaceDir: path.join(workspaceDir, 'not-there'), logger });
    expect(result).toMatchObject({ mode: 'degraded', reason: 'openclaw_workspace_directory_missing' });
  });
});

describe('runOpenClawWorkspaceWorkerCycle — real bounded cycle', () => {
  beforeEach(() => {
    primeWorkspaceDatabases();
  });

  it('completes an empty cycle truthfully: mode ready, ran=false, no fabricated progress', async () => {
    const result = await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    expect(result.mode).toBe('ready');
    expect(result.report).toMatchObject({
      ownership: { state: 'service_host_owned', generation: 2 },
      declaration: { persisted: true, validated: true },
      downstream: { ran: false },
    });
    // The declaration really landed on disk (host fact refresh, codex pattern).
    expect(fs.existsSync(path.join(workspaceDir, '.pd', 'host-tool-semantics', 'openclaw.json'))).toBe(true);
    // The shared cycle wrote the real state db.
    expect(fs.existsSync(path.join(workspaceDir, '.pd', 'state.db'))).toBe(true);
    // Liveness evidence exists and is finalized.
    const liveness = readOpenClawWorkerLiveness(workspaceDir);
    expect(liveness).toMatchObject({ runningStage: null, lastCycleMode: 'ready', lastCycleDriver: 'manual' });
  });

  it('reports degraded with rc-9 reason when the consumer cycle throws', async () => {
    const real = vi.mocked(runInternalizationConsumerCycle);
    real.mockImplementationOnce(async () => { throw new Error('provider exploded'); });
    const result = await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    expect(result).toMatchObject({ mode: 'degraded', reason: expect.stringContaining('openclaw_consumer_cycle_error') });
    expect(result.nextAction).toBeDefined();
    real.mockRestore?.();
  });

  it('attributes the cycle driver from PD_INVOCATION_SOURCE', async () => {
    process.env.PD_INVOCATION_SOURCE = 'service_host';
    try {
      await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
      expect(readOpenClawWorkerLiveness(workspaceDir)).toMatchObject({ lastCycleDriver: 'service_host' });
    } finally {
      delete process.env.PD_INVOCATION_SOURCE;
    }
    expect(openclawWorkerCycleDriver()).toBe('manual');
  });

  it('routes diagnostician evidence into the report (served and skipped)', async () => {
    const real = vi.mocked(runPendingDiagnosticianOnce);
    real.mockResolvedValueOnce({ served: true, taskId: 'diagnosis_pain-9' } as never);
    const served = await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    expect(served.report?.diagnostician).toMatchObject({ served: true, status: 'succeeded', taskId: 'diagnosis_pain-9' });
    real.mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    const skipped = await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    expect(skipped.report?.diagnostician).toMatchObject({ served: false, status: 'no_candidate' });
  });
});

describe('computeOpenClawWorkerReadiness (no-consume self-check)', () => {
  it('requires the credential of the profile the diagnostician ACTUALLY binds — not any configured one (PRI-1282 review)', async () => {
    // Two profiles: pd.a's secret IS exported, pd.b's is not. The
    // diagnostician binds pd.b, so the workspace is NOT ready even though a
    // configured credential exists (the consuming cycle would hit
    // runtime_config_error on pd.b).
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), [
      'version: 1',
      'features:',
      '  internalization_auto_consumer: { category: quiet, enabled: true }',
      'runtimeProfiles:',
      "  pd.a: { type: pi-ai, provider: p, model: m, apiKeyEnv: PD_TEST_BOUND_A_KEY, baseUrl: 'http://127.0.0.1/v1' }",
      "  pd.b: { type: pi-ai, provider: p, model: m, apiKeyEnv: PD_TEST_UNBOUND_B_KEY, baseUrl: 'http://127.0.0.1/v1' }",
      'internalAgents:',
      "  defaultRuntime: pd.b",
      '  agents:',
      '    diagnostician: { enabled: true }',
      '',
    ].join('\n'));
    process.env.PD_TEST_BOUND_A_KEY = 'a-secret';
    delete process.env.PD_TEST_UNBOUND_B_KEY;
    try {
      const readiness = await computeOpenClawWorkerReadiness(workspaceDir, { ownership: ownership(SERVICE_HOST_OWNED) });
      expect(readiness.checks.credentials).toBe(false);

      // Rebind the diagnostician to pd.a — now readiness answers for the
      // credential the cycle will actually use.
      fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), [
        'version: 1',
        'features:',
        '  internalization_auto_consumer: { category: quiet, enabled: true }',
        'runtimeProfiles:',
        "  pd.a: { type: pi-ai, provider: p, model: m, apiKeyEnv: PD_TEST_BOUND_A_KEY, baseUrl: 'http://127.0.0.1/v1' }",
        "  pd.b: { type: pi-ai, provider: p, model: m, apiKeyEnv: PD_TEST_UNBOUND_B_KEY, baseUrl: 'http://127.0.0.1/v1' }",
        'internalAgents:',
        "  defaultRuntime: pd.a",
        '  agents:',
        '    diagnostician: { enabled: true }',
        '',
      ].join('\n'));
      const rebound = await computeOpenClawWorkerReadiness(workspaceDir, { ownership: ownership(SERVICE_HOST_OWNED) });
      expect(rebound.checks.credentials).toBe(true);
    } finally {
      delete process.env.PD_TEST_BOUND_A_KEY;
      delete process.env.PD_TEST_UNBOUND_B_KEY;
    }
  });


  it('initializes the declaration during no-consume readiness without consuming tasks', async () => {
    const readiness = await computeOpenClawWorkerReadiness(workspaceDir, { ownership: ownership(SERVICE_HOST_OWNED) });
    expect(readiness.mode).toBe('degraded');
    expect(readiness.checks.workspaceDirectory).toBe(true);
    expect(readiness.checks.ownership).toBe(true);
    expect(readiness.checks.declaration).toBe(true);
    expect(fs.existsSync(path.join(workspaceDir, '.pd', 'host-tool-semantics', 'openclaw.json'))).toBe(true);
    expect(readiness.checks.evidencePort).toBe(false);
    expect(readiness.checks.credentials).toBe(false);
    expect(readiness.reason).not.toContain('declaration');
    expect(readiness.nextAction).toBeDefined();
  });

  it('still fails declaration when the host-fact declaration cannot be persisted', async () => {
    const readiness = await computeOpenClawWorkerReadiness(workspaceDir, {
      ownership: ownership(SERVICE_HOST_OWNED),
      persistDeclaration: () => ({ ok: false, reason: 'read_only_fixture' }),
    });
    expect(readiness.mode).toBe('degraded');
    expect(readiness.checks.declaration).toBe(false);
    expect(readiness.reason).toContain('declaration');
  });

  it('becomes ready once declaration, trajectory db and credentials exist', async () => {
    // Land the declaration the real way (the worker cycle persists it).
    await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const trajectoryDb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    // Real production shape: the evidence port queries
    // tool_calls(id, session_id, tool_name, outcome, params_json) and
    // pain_events(id, session_id, canonical_pain_id)
    // (workspace-behavior-evidence.ts) — a bare `id` fixture would pass the
    // check while the port could never consume it (PRI-1282 r5 F8).
    trajectoryDb.exec(
      'CREATE TABLE tool_calls (id INTEGER PRIMARY KEY, session_id TEXT, tool_name TEXT, outcome TEXT, params_json TEXT);'
      + 'CREATE TABLE pain_events (id INTEGER PRIMARY KEY, session_id TEXT, canonical_pain_id TEXT);',
    );
    trajectoryDb.close();
    process.env.OPENROUTER_API_KEY = 'test-value';
    try {
      const readiness = await computeOpenClawWorkerReadiness(workspaceDir, { ownership: ownership(SERVICE_HOST_OWNED) });
      // This minimal fixture declares no runtimeProfiles, so the credential
      // check is honestly degraded — assert the full matrix instead of
      // pretending a profile-less workspace is credential-ready.
      expect(readiness.checks).toEqual({ workspaceDirectory: true, ownership: true, declaration: true, evidencePort: true, credentials: false });
      expect(readiness.reason).toContain('credentials');
    } finally {
      delete process.env.OPENROUTER_API_KEY;
    }
  });

  it('degrades when the trajectory schema is an older shape missing evidence columns', async () => {
    await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const trajectoryDb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    // Old schema: tables exist but lack session_id/canonical_pain_id — the
    // port's queries would throw at consume time; readiness must degrade.
    trajectoryDb.exec('CREATE TABLE tool_calls (id INTEGER PRIMARY KEY); CREATE TABLE pain_events (id INTEGER PRIMARY KEY);');
    trajectoryDb.close();
    const readiness = await computeOpenClawWorkerReadiness(workspaceDir, { ownership: ownership(SERVICE_HOST_OWNED) });
    expect(readiness.mode).toBe('degraded');
    expect(readiness.checks.evidencePort).toBe(false);
    expect(readiness.checks.declaration).toBe(true);
  });

  it('gates a pending DEFAULT-DISABLED stage task by credentials, not agents[].enabled (PRI-1282 r5 F4)', async () => {
    // Real configured profile; agent section left at shipped defaults —
    // philosopher is disabled by default yet the full-chain consumer runs it.
    const config = getDefaultPdConfig();
    (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
      type: 'pi-ai', provider: 'test-provider', model: 'test-model',
      apiKeyEnv: 'PD_TEST_STAGE_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
    };
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    const pending = { pendingTaskKinds: async () => ['philosopher'] as const, ownership: ownership(SERVICE_HOST_OWNED) };
    // Credential present → a disabled-by-default stage agent still passes:
    // the consuming cycle resolves it with ignoreAgentEnabled: true.
    process.env.PD_TEST_STAGE_KEY = 'test-value';
    try {
      const readiness = await computeOpenClawWorkerReadiness(workspaceDir, pending);
      expect(readiness.checks.credentials).toBe(true);
    } finally {
      delete process.env.PD_TEST_STAGE_KEY;
    }
    // Credential missing → honestly rejected.
    const denied = await computeOpenClawWorkerReadiness(workspaceDir, pending);
    expect(denied.checks.credentials).toBe(false);
  });

  it('fails closed when the ownership marker is unreadable', async () => {
    const readiness = await computeOpenClawWorkerReadiness(workspaceDir, { ownership: ownership(UNREADABLE) });
    expect(readiness.mode).toBe('degraded');
    expect(readiness.checks.ownership).toBe(false);
  });
});

describe('worker ports pin the OpenClaw host facts (PRI-1278 sole-driver guard)', () => {
  // PRI-1278: the Gateway auto-consumer is deleted, so the worker is the ONLY
  // driver of the shared consumer cycle for OpenClaw workspaces. The old
  // worker-vs-gateway parity comparison is replaced by a direct pin against
  // the package constants — the single source of the host facts.
  it('hands the shared cycle the OpenClaw catalog, semantics, hostKinds and honest attribution', async () => {
    const captured: InternalizationConsumerCyclePorts[] = [];
    const real = vi.mocked(runInternalizationConsumerCycle);
    real.mockImplementationOnce(async (_dir: string, ports: InternalizationConsumerCyclePorts) => {
      captured.push(ports);
      return { ran: false, skipReason: 'ports-capture' } as never;
    });
    await runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
    expect(captured).toHaveLength(1);
    const [workerPorts] = captured;
    expect(workerPorts.hostToolCatalog).toEqual({
      readOnlyTools: READ_ONLY_TOOL_NAMES,
      writeTools: [...LOW_RISK_WRITE_TOOL_NAMES, ...HIGH_RISK_TOOL_NAMES, ...AGENT_TOOL_NAMES],
    });
    expect(workerPorts.toolSemantics).toBe(OPENCLAW_TOOL_SEMANTICS);
    expect(workerPorts.hostKinds).toEqual(['openclaw']);
    expect(workerPorts.behaviorEvidence).toBeDefined();
    expect(workerPorts.owner).toBe('service-host-worker');
    // The event sink is the SystemLogger module: invoking the worker's sink
    // lands in SystemLogger.log.
    expect(typeof workerPorts.emitEvent).toBe('function');
    workerPorts.emitEvent?.('TEST_PARITY_EVENT', '{}');
    expect(SystemLogger.log).toHaveBeenCalledWith(workspaceDir, 'TEST_PARITY_EVENT', '{}');
  });
});

describe('PRI-1296 — OpenClaw target-evidence reconcile before diagnosis execution', () => {
  beforeEach(() => {
    primeWorkspaceDatabases();
  });

  const countGovernanceObservations = (): number => {
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'governance_observations'").get();
      return table === undefined
        ? 0
        : Number((db.prepare('SELECT COUNT(*) AS count FROM governance_observations').get() as { count: number }).count);
    } finally {
      db.close();
    }
  };
  const grantOpenclawConsent = (): void => {
    const consent = recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'pri-1296-test',
    });
    expect(consent.ok).toBe(true);
  };
  // Fix-A dual gate: authorized capture needs the HOST FLAG as well as the
  // ledger grant above — these hooks run inside a real host that declared
  // allowConversationAccess=true, so the ctx carries the plugin entry.
  const AUTHORIZED_HOST_API = { pluginEntry: { hooks: { allowConversationAccess: true } } };
  const captureSyntheticTurn = (sessionId: string, turn: string, body: string): void => {
    const ordinal = prepareOpenClawPromptRound({
      prompt: 'synthetic rebuilt prompt',
      currentUserMessage: body,
      currentUserMessageId: turn,
      messages: [{ role: 'user', content: body }],
    }, {
      workspaceDir,
      sessionId,
      trigger: 'user',
      runId: `run-pri1296-${turn}`,
      api: AUTHORIZED_HOST_API,
      logger,
    });
    expect(Number.isInteger(ordinal)).toBe(true);
  };
  const readTask = async (taskId: string) => {
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true });
    try {
      const task = await handle.stateManager.getTask(taskId);
      if (task === null) throw new Error('fixture task missing');
      return { task, diagnostic: JSON.parse(task.diagnosticJson ?? '{}') };
    } finally {
      await handle.close();
    }
  };
  const runWithoutModel = async (onPick?: () => Promise<void>) => {
    // Observe the durable state at the real worker's hand-off to diagnosis
    // without allowing a model or mocking the target evidence read/write.
    vi.mocked(runPendingDiagnosticianOnce).mockImplementationOnce(async () => {
      await onPick?.();
      return { served: false, reason: 'no_candidate' } as never;
    });
    return runOpenClawWorkspaceWorkerCycle({ workspaceDir, logger, ownership: ownership(SERVICE_HOST_OWNED) });
  };

  it('does not read or promote an authorized reporting turn that a legacy row called its target', async () => {
    const sessionId = 'oc-session-pri1296-unwitnessed';
    const reportTurn = 'turn-report-C';
    const reportBody = 'OC-FIXTURE-C-REPORT-NOT-CORRECTED-ACTION';
    const painId = 'mcp_1700000001296_oc001296';
    const taskId = createDiagnosticianTaskId(painId);
    grantOpenclawConsent();
    // A real authorized observation is not proof that this was the action
    // corrected by the report. Keep the ordinary capture path positive, then
    // prove the waiting-task worker does not even read this body.
    captureSyntheticTurn(sessionId, reportTurn, reportBody);
    expect(readOpenclawTargetTurnEvidence(workspaceDir, sessionId, reportTurn)).toMatchObject({
      status: 'available', entries: [expect.objectContaining({ note: reportBody })],
    });
    const reads = vi.mocked(listGovernanceConversationTextsForHostTurn);
    reads.mockClear();

    // Deliberately malformed historic association: self-labelled verified,
    // no independent witness, and report C pretending to be action A.
    const stamp = new Date().toISOString();
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      await handle.stateManager.createTask({
        taskId, taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3, inputRef: painId,
        diagnosticJson: JSON.stringify({
          painId, hostKind: 'openclaw', evidence: [],
          painIngress: {
            verifiedHostSession: { status: 'verified', sessionId, submissionTurnId: reportTurn, targetTurnId: reportTurn },
            evidenceClass: { status: 'unavailable', reason: 'not_applicable_unbound' },
          },
          recovery: {
            schemaVersion: 1, state: 'waiting_for_target_evidence', reasonCode: 'target_turn_text_pending',
            attemptCount: 1, lastCheckedAt: stamp,
          },
        }),
      });
    } finally {
      await handle.close();
    }

    const before = await readTask(taskId);
    let atPick: unknown;
    const result = await runWithoutModel(async () => { atPick = await readTask(taskId); });
    expect(result.mode).toBe('ready');
    expect(result.report?.targetEvidenceReconcile).toMatchObject({ checked: 1, flipped: 0, backfilled: 0, blocked: 0, stillWaiting: 1 });
    expect(reads).not.toHaveBeenCalled();
    expect(runPendingDiagnosticianOnce).toHaveBeenCalledTimes(1);
    expect(atPick).toEqual(before);
    expect(await readTask(taskId)).toEqual(before);
    expect(before.diagnostic.evidence).toEqual([]);
  });

  it('backfills an independently witnessed synthetic A on the same task before diagnosis, once', async () => {
    const sessionId = 'oc-session-pri1296-independent';
    const actionTurn = 'turn-prior-A';
    const neighborTurn = 'turn-neighbor-B';
    const reportTurn = 'turn-report-C';
    const actionBody = 'OC-FIXTURE-A-VERIFIED-CORRECTED-ACTION';
    const toolCallId = 'call_00000000000000000000000000001296';
    const painId = 'mcp_1700000001297_oc001297';
    const taskId = createDiagnosticianTaskId(painId);
    grantOpenclawConsent();
    const config = getDefaultPdConfig();
    config.features.host_identity_minimal_metadata.enabled = true;
    config.features.internalization_auto_consumer.enabled = true;
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    // Keep a nearby turn and the reporting turn available; neither should
    // appear in A's proof. A's independently witnessed identity arrives
    // before A's body, through the unchanged real receipt recovery.
    captureSyntheticTurn(sessionId, neighborTurn, 'OC-FIXTURE-B-NEIGHBOR');
    captureSyntheticTurn(sessionId, reportTurn, 'OC-FIXTURE-C-REPORT');
    const receipt = await submitPainCapability({
      workspaceDir, stateDir: path.join(workspaceDir, '.state'), painId, taskId, hostKind: 'openclaw',
      verifyHostSession: () => ({ status: 'verified', sessionId, submissionTurnId: reportTurn, toolCallId }),
    }, {
      reason: 'The fixture reports a distinct prior action.',
      anchorType: 'agent_instruction', anchorRef: 'AGENTS.md#safety', painType: 'user_frustration',
    });
    expect(receipt.status).toBe('submitted');
    expect(receipt.sessionAssociation).toMatchObject({ status: 'verified', sessionId });
    expect(receipt.sessionAssociation).not.toHaveProperty('targetTurnId');
    expect((await readTask(taskId)).diagnostic.recovery).toMatchObject({ state: 'waiting_for_receipt' });

    await runAfterToolCallReceiptFallback({
      workspaceDir,
      ctx: { sessionId },
      event: {
        toolName: 'pd-recall__pd_submit_pain',
        toolCallId,
        result: {
          content: [{ type: 'text', text: JSON.stringify(receipt) }],
          details: { mcpServer: 'pd-recall', mcpTool: 'pd_submit_pain' },
        },
      },
    }, (scope) =>
      // Test-only, independently scoped proof port. Not supplied by the
      // receipt, model, prompt correlation, or real OpenClaw runtime.
      scope.workspaceDir === workspaceDir && scope.sessionId === sessionId && scope.toolCallId === toolCallId
        ? actionTurn
        : undefined,
    );
    const waiting = await readTask(taskId);
    expect(waiting.task.inputRef).toBe(painId);
    expect(waiting.diagnostic).toMatchObject({
      evidence: [],
      painIngress: {
        verifiedHostSession: { sessionId, submissionTurnId: reportTurn, targetTurnId: actionTurn, toolCallId },
        targetWitness: { version: 1, source: 'receipt_adapter', digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      },
      recovery: { state: 'waiting_for_target_evidence', receiptRef: { status: 'submitted', toolCallId } },
    });

    const reads = vi.mocked(listGovernanceConversationTextsForHostTurn);
    reads.mockClear();
    const notYet = await runWithoutModel();
    expect(notYet.report?.targetEvidenceReconcile).toMatchObject({ checked: 1, flipped: 0, backfilled: 0, blocked: 0, stillWaiting: 1 });
    expect(await readTask(taskId)).toEqual(waiting);
    expect(reads).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rolloutIdentity: sessionId, hostTurnId: actionTurn }));

    captureSyntheticTurn(sessionId, actionTurn, actionBody);
    reads.mockClear();
    let readyAtPick: unknown;
    const cycle = await runWithoutModel(async () => { readyAtPick = await readTask(taskId); });
    expect(cycle.mode).toBe('ready');
    expect(cycle.report?.targetEvidenceReconcile).toMatchObject({ checked: 1, flipped: 1, backfilled: 1, blocked: 0, stillWaiting: 0 });
    expect(reads).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rolloutIdentity: sessionId, hostTurnId: actionTurn }));
    const ready = await readTask(taskId);
    expect(readyAtPick).toEqual(ready);
    expect(ready.task).toMatchObject({ taskId, inputRef: painId, status: 'pending', attemptCount: 0 });
    expect(ready.diagnostic).toMatchObject({
      painIngress: { evidenceClass: { status: 'available', entryCount: 1 }, targetWitness: waiting.diagnostic.painIngress.targetWitness },
      recovery: { state: 'ready_for_diagnosis', reasonCode: 'target_evidence_arrived', receiptRef: waiting.diagnostic.recovery.receiptRef },
    });
    expect(ready.diagnostic.evidence).toEqual([
      { sourceRef: `governance_observation:openclaw|${sessionId}|${actionTurn}|user`, note: actionBody },
    ]);

    reads.mockClear();
    const again = await runWithoutModel();
    expect(again.report?.targetEvidenceReconcile).toMatchObject({ checked: 0, flipped: 0, backfilled: 0 });
    expect(reads).not.toHaveBeenCalled();
    expect(await readTask(taskId)).toEqual(ready);
    const verify = await createRuntimeStateHandle({ workspaceDir, readonly: true });
    try {
      expect(await verify.stateManager.listTasks({ taskKind: 'diagnostician', limit: 5 })).toHaveLength(1);
    } finally {
      await verify.close();
    }
  });

  it('embedded-shaped events without byte-exact proof write no governance body, but DO register the exact user-turn-row correlation (incident 2026-12-15)', () => {
    grantOpenclawConsent();
    const ordinal = prepareOpenClawPromptRound({
      // OpenClaw 2026.11.1 embedded producer shape documented in
      // docs/implementation-reports/PD-AA-CONTROLLED-ADMISSION-WIRING-DESIGN-20261106.md:
      // prompt + messages only; no own currentUserMessage/currentUserMessageId.
      prompt: 'rebuilt prompt containing the owner correction',
      messages: [{ role: 'user', content: 'owner correction' }],
    }, {
      workspaceDir,
      sessionId: 'oc-embedded-no-native-id',
      trigger: 'user',
      runId: 'run-embedded-no-native-id',
      api: AUTHORIZED_HOST_API,
      logger,
    });
    expect(Number.isInteger(ordinal)).toBe(true);
    // Body capture stays proof-gated: without a byte-exact snapshot no
    // governance observation may be written.
    expect(countGovernanceObservations()).toBe(0);
    // But the correlation is id-only in-memory metadata, exact BY CONSTRUCTION
    // (the rowid came from this run's own persisted input). Decoupling it from
    // the body proof is the fix for the waiting_for_receipt wedge — before
    // it, every MCP-submitted pain of such a run had no exit.
    const row = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true })
      .prepare('SELECT id FROM user_turns WHERE session_id = ? ORDER BY id DESC LIMIT 1')
      .get('oc-embedded-no-native-id') as { id: number } | undefined;
    expect(row?.id).toEqual(expect.any(Number));
    expect(resolveOpenclawRunTurnCorrelation({ workspaceDir, sessionId: 'oc-embedded-no-native-id', runId: 'run-embedded-no-native-id', consume: false })).toBe(`user-turn-row:${row?.id}`);
  });

  it('a native id without an explicit original currentUserMessage never uses rebuilt prompt text as evidence', () => {
    grantOpenclawConsent();
    const ordinal = prepareOpenClawPromptRound({
      prompt: 'SYSTEM HISTORY\nowner correction rebuilt into prompt',
      currentUserMessageId: 'turn-without-original-message',
      messages: [{ role: 'user', content: 'owner correction' }],
    }, {
      workspaceDir,
      sessionId: 'oc-missing-original-message',
      trigger: 'user',
      runId: 'run-missing-original-message',
      api: AUTHORIZED_HOST_API,
      logger,
    });
    expect(Number.isInteger(ordinal)).toBe(true);
    expect(readOpenclawTargetTurnEvidence(workspaceDir, 'oc-missing-original-message', 'turn-without-original-message').status).toBe('not_found');
    expect(countGovernanceObservations()).toBe(0);
  });

  it('repeat hooks for the same native message id are idempotent', () => {
    grantOpenclawConsent();
    for (const runId of ['run-native-1', 'run-native-2']) {
      prepareOpenClawPromptRound({
        prompt: 'prompt',
        currentUserMessage: 'same native owner correction',
        currentUserMessageId: 'native-turn-1',
        messages: [{ role: 'user', content: 'same native owner correction' }],
      }, {
        workspaceDir,
        sessionId: 'oc-idempotent-capture',
        trigger: 'user',
        runId,
        api: AUTHORIZED_HOST_API,
        logger,
      });
    }
    expect(countGovernanceObservations()).toBe(1);
    expect(readOpenclawTargetTurnEvidence(workspaceDir, 'oc-idempotent-capture', 'native-turn-1')).toMatchObject({ status: 'available' });
  });

  it('embedded chat without a native message id captures unique user-turn row identities', () => {
    const session = 'oc-session-pri1296-embedded';
    const consent = recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'pri-1296-embedded-test',
    });
    expect(consent.ok).toBe(true);

    const ordinal = prepareOpenClawPromptRound({
      // The real embedded producer supplies prompt + messages, not native
      // currentUserMessage/currentUserMessageId fields.
      prompt: 'EMBEDDED-T10-OWNER-CORRECTION',
      messages: [{ role: 'user', content: 'EMBEDDED-T10-OWNER-CORRECTION' }],
    }, {
      workspaceDir,
      sessionId: session,
      trigger: 'user',
      runId: 'run-pri1296-embedded-turn-10',
      api: AUTHORIZED_HOST_API,
      logger,
    });
    expect(Number.isInteger(ordinal)).toBe(true);

    const firstDb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    let firstRowId: number | undefined;
    try {
      const row = firstDb.prepare('SELECT id FROM user_turns WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(session) as { id: number } | undefined;
      firstRowId = row?.id;
      expect(firstRowId).toEqual(expect.any(Number));
      // Simulate host-side trajectory cleanup deleting the visible user turn.
      // SQLite AUTOINCREMENT must still make the next embedded fallback key unique
      // even when the prompt-window ordinal is reused.
      firstDb.prepare('DELETE FROM user_turns WHERE id = ?').run(firstRowId);
    } finally {
      firstDb.close();
    }

    const secondOrdinal = prepareOpenClawPromptRound({
      prompt: 'EMBEDDED-T11-OWNER-CORRECTION',
      messages: [{ role: 'user', content: 'EMBEDDED-T11-OWNER-CORRECTION' }],
    }, {
      workspaceDir,
      sessionId: session,
      trigger: 'user',
      runId: 'run-pri1296-embedded-turn-11',
      api: AUTHORIZED_HOST_API,
      logger,
    });
    expect(Number.isInteger(secondOrdinal)).toBe(true);

    const secondDb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = secondDb.prepare('SELECT id FROM user_turns WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(session) as { id: number } | undefined;
      expect(row?.id).toEqual(expect.any(Number));
      expect(row?.id).toBeGreaterThan(firstRowId ?? 0);
      const firstHostTurnId = `user-turn-row:${firstRowId}`;
      const secondHostTurnId = `user-turn-row:${row?.id}`;
      expect(resolveOpenclawRunTurnCorrelation({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-10',
        consume: false,
      })).toBe(firstHostTurnId);
      expect(resolveOpenclawRunTurnCorrelation({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-11',
        consume: false,
      })).toBe(secondHostTurnId);
      expect(confirmOpenclawRunTurnMessage({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-11',
        message: 'EMBEDDED-T11-OWNER-CORRECTION',
      })).toBe(true);
      expect(confirmOpenclawRunTurnMessage({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-11',
        message: 'a different message on a reused run id',
      })).toBe(false);
      expect(resolveOpenclawRunTurnCorrelation({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-11',
      })).toBeUndefined();
      // A reused run id that points to a different persisted turn is ambiguous,
      // so a late after_tool_call event cannot be silently retargeted.
      expect(rememberOpenclawRunTurnCorrelation({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-10',
        targetTurnId: 'user-turn-row:999999',
        message: 'a different owner message for a reused run id',
      })).toBe(false);
      expect(resolveOpenclawRunTurnCorrelation({
        workspaceDir,
        sessionId: session,
        runId: 'run-pri1296-embedded-turn-10',
      })).toBeUndefined();
      expect(readOpenclawTargetTurnEvidence(workspaceDir, session, firstHostTurnId)).toMatchObject({
        status: 'available',
        entries: expect.arrayContaining([expect.objectContaining({ note: 'EMBEDDED-T10-OWNER-CORRECTION' })]),
      });
      expect(readOpenclawTargetTurnEvidence(workspaceDir, session, secondHostTurnId)).toMatchObject({
        status: 'available',
        entries: expect.arrayContaining([expect.objectContaining({ note: 'EMBEDDED-T11-OWNER-CORRECTION' })]),
      });
    } finally {
      secondDb.close();
    }
  });

  it('negative control: the same real prompt collection writes no target evidence before consent is granted', () => {
    const session = 'oc-session-pri1296-no-consent';
    const turn = 'turn-11';
    const ordinal = prepareOpenClawPromptRound({
      prompt: 'prompt',
      currentUserMessage: 'uncollected owner correction',
      currentUserMessageId: turn,
      messages: [{ role: 'user', content: 'uncollected owner correction' }],
    }, {
      workspaceDir,
      sessionId: session,
      trigger: 'user',
      runId: 'run-pri1296-no-consent',
      logger,
    });
    expect(Number.isInteger(ordinal)).toBe(true);
    expect(readOpenclawTargetTurnEvidence(workspaceDir, session, turn).status).toBe('blocked_by_consent');

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'governance_observations'").get();
      const count = table === undefined
        ? 0
        : Number((db.prepare('SELECT COUNT(*) AS count FROM governance_observations').get() as { count: number }).count);
      expect(count).toBe(0);
    } finally {
      db.close();
    }
  });
});

// Real workspace 2026-12-14: every host-detected and Owner-approved Inbox pain
// (no submit_pain tool row) was parked `unrecoverable` by the patrol on its
// first attempt, while Owner turns the hook missed stayed missing. The pain's
// own capture record is the second first-party anchor.
describe('pain evidence recovery patrol — capture-record anchor', () => {
  const SESSION = 'oc-session-capture-bound';
  const PAIN_ID = 'pain_host_capture-bound-1';
  const TASK_ID = `diagnosis_${PAIN_ID}`;

  beforeEach(() => {
    primeWorkspaceDatabases();
    const consent = recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'capture-anchor-test',
    });
    expect(consent.ok).toBe(true);
  });

  function seedCaptureBoundPain(sessionId: string, createdAt: string = new Date().toISOString()): void {
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, host_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sessionId, 'user_correction', 70, PAIN_ID, TASK_ID, 'openclaw', createdAt);
    } finally {
      db.close();
    }
  }

  async function seedPendingDiagnosis(): Promise<void> {
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      await handle.stateManager.createTask({
        taskId: TASK_ID,
        taskKind: 'diagnostician',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        inputRef: PAIN_ID,
        diagnosticJson: JSON.stringify({
          sourcePainId: PAIN_ID, provenance: 'automatic_hook', evidence: [], sessionIdHint: SESSION,
          painIngress: {
            version: 'v1',
            origin: { kind: 'automatic_hook', source: 'openclaw:pain_inbox' },
            correlation: { status: 'bound', hostKind: 'openclaw', sessionId: SESSION },
          },
        }),
      });
    } finally {
      await handle.close();
    }
  }

  /** A host transcript store inside the TEST workspace — never under the real ~/.openclaw. */
  function makeTranscriptStore(sessionId: string, events: readonly [role: 'user' | 'assistant', text: string, timestamp: string][], fileName: string = 'transcript.db'): string {
    const dbPath = path.join(workspaceDir, fileName);
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE transcript_events (
      session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB,
      event_utf8_bytes INTEGER, message_role TEXT, created_at TEXT)`);
    const insert = db.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)');
    events.forEach(([role, text, timestamp], index) => {
      const content = role === 'user' ? text : [{ type: 'text', text }];
      insert.run(sessionId, index + 1, JSON.stringify({ type: 'message', timestamp, message: { role, content } }), null, role);
    });
    db.close();
    return dbPath;
  }

  const readUserTurns = (): (string | null)[] => {
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      return (db.prepare('SELECT raw_text FROM user_turns WHERE session_id = ? ORDER BY turn_index').all(SESSION) as { raw_text: string | null }[]).map((row) => row.raw_text);
    } finally {
      db.close();
    }
  };

  const readAttempts = (): Record<string, { attempts: number; terminalReason: string | null }> => {
    return JSON.parse(fs.readFileSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'), 'utf8')) as Record<string, { attempts: number; terminalReason: string | null }>;
  };

  async function readTaskPayload(): Promise<Record<string, any>> {
    const verify = await createRuntimeStateHandle({ workspaceDir, readonly: true });
    try {
      const task = await verify.stateManager.getTask(TASK_ID);
      return JSON.parse(task?.diagnosticJson ?? '{}') as Record<string, any>;
    } finally {
      await verify.close();
    }
  }

  const cycleEvents: Record<string, unknown>[] = [];
  const runCycle = (): Promise<unknown> => runOpenClawWorkspaceWorkerCycle({
    workspaceDir,
    logger,
    ownership: ownership(SERVICE_HOST_OWNED),
    idleTurnAuditor: null,
    emitEvent: (event, payloadJson) => { cycleEvents.push({ event, ...JSON.parse(payloadJson) as Record<string, unknown> }); },
    openclawAgentDbs: [path.join(workspaceDir, 'transcript.db')],
  });

  it('recovers an Owner turn the capture missed through the real cycle, reports the insert, and converges on the next cycle', async () => {
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    // the host holds a second Owner turn the hook never captured
    makeTranscriptStore(SESSION, [
      ['user', 'first owner turn', '2026-12-13T07:00:00Z'],
      ['assistant', 'first reply of the run', '2026-12-13T07:00:10Z'],
      ['user', 'second owner turn never captured', '2026-12-13T07:58:04Z'],
    ]);

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    const result = await runCycle();
    expect(result).toMatchObject({ mode: 'ready' });

    expect(readUserTurns()).toEqual(['first owner turn', 'second owner turn never captured']);
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: PAIN_ID, userTurnsFilled: 0, userTurnsInserted: 1, reopened: false }),
    ]));
    expect(readAttempts()[PAIN_ID]).toMatchObject({ attempts: 1, terminalReason: null });
    expect(await readTaskPayload()).toEqual(expect.objectContaining({
      sessionIdHint: SESSION,
      evidenceRecovery: expect.objectContaining({ bindingAnchor: 'capture_record', userTurnsInserted: 1 }),
    }));

    // evidence is complete now: the next cycle executes nothing and burns no budget
    const executedBefore = cycleEvents.filter((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED').length;
    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();
    expect(cycleEvents.filter((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED').length).toBe(executedBefore);
    expect(readAttempts()[PAIN_ID]).toMatchObject({ attempts: 1, terminalReason: null });
  });

  // Review of PR #3065: the count probe stopped at the first readable store.
  // COUNT(*) answers 0 for a session a store has never seen, so with several
  // agent stores a session living in a later one counted as 0, the local rows
  // looked complete, and its missing Owner turns never reached recovery.
  it('counts the store that holds the session — a session living in a later agent store is still recovered', async () => {
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    // the first store belongs to another agent and has never seen this session
    makeTranscriptStore('other-agent-session', [['user', 'someone else', '2026-12-13T07:00:00Z']], 'transcript-a.db');
    // the second store holds the session and an Owner turn the hook never captured
    makeTranscriptStore(SESSION, [
      ['user', 'first owner turn', '2026-12-13T07:00:00Z'],
      ['assistant', 'first reply of the run', '2026-12-13T07:00:10Z'],
      ['user', 'second owner turn never captured', '2026-12-13T07:58:04Z'],
    ], 'transcript-b.db');

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runOpenClawWorkspaceWorkerCycle({
      workspaceDir,
      logger,
      ownership: ownership(SERVICE_HOST_OWNED),
      idleTurnAuditor: null,
      emitEvent: (event, payloadJson) => { cycleEvents.push({ event, ...JSON.parse(payloadJson) as Record<string, unknown> }); },
      openclawAgentDbs: [path.join(workspaceDir, 'transcript-a.db'), path.join(workspaceDir, 'transcript-b.db')],
    });

    expect(readUserTurns()).toEqual(['first owner turn', 'second owner turn never captured']);
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: PAIN_ID, userTurnsInserted: 1 }),
    ]));
  });

  it('goes terminal with binding_anchor_not_found — never a submit-row verdict — when the capture row holds only a sentinel session', async () => {
    seedCaptureBoundPain('cli');
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [['user', 'an owner turn of the session the payload claims', '2026-12-13T07:00:00Z']]);

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    expect(readUserTurns()).toEqual([]);
    expect(readAttempts()[PAIN_ID]).toMatchObject({ attempts: 1, terminalReason: 'binding_anchor_not_found' });
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL', painId: PAIN_ID, reason: 'binding_anchor_not_found' }),
    ]));
    expect(await readTaskPayload()).toEqual(expect.objectContaining({
      evidenceRecovery: expect.objectContaining({ unrecoverable: expect.objectContaining({ reason: 'binding_anchor_not_found' }) }),
    }));
  });

  it.each([
    { state: 'ambiguous_receipt', reasonCode: 'target_turn_identity_conflict', historical: false },
    { state: 'waiting_for_receipt', reasonCode: 'target_turn_identity_unavailable', historical: true },
    { state: 'blocked_by_consent', reasonCode: 'host_context_invalid', historical: true },
  ])('does not terminalize or spend retry budget on a Core-owned $state diagnosis without capture correlation', async ({ state, reasonCode, historical }) => {
    cycleEvents.length = 0;
    seedCaptureBoundPain('cli');
    await seedPendingDiagnosis();
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
    const before = {
      ...(historical ? {} : { source: 'mcp_agent_assisted' }),
      sourcePainId: PAIN_ID, workspaceDir, hostKind: 'openclaw',
      evidence: [],
      recovery: {
        schemaVersion: 1, state, reasonCode,
        attemptCount: 1, lastCheckedAt: new Date().toISOString(),
      },
    };
    try {
      await handle.stateManager.updateTaskDiagnosticJson(TASK_ID, JSON.stringify(before));
    } finally {
      await handle.close();
    }

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    expect(await readTaskPayload()).toEqual(before);
    expect(readUserTurns()).toEqual([]);
    expect(fs.existsSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'))).toBe(false);
    expect(cycleEvents.filter((entry) => entry.painId === PAIN_ID && entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL')).toEqual([]);
  });

  // Review finding (PR #3065): recovery wrote the missing Owner turns before it
  // looked for a lease, so a diagnosis already running could finish on the
  // pre-recovery evidence and nothing ever re-opened the family.
  it('writes nothing behind a running diagnosis — a live family lease defers recovery, and the next cycle recovers it', async () => {
    cycleEvents.length = 0;
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [
      ['user', 'first owner turn', '2026-12-13T07:00:00Z'],
      ['user', 'second owner turn never captured', '2026-12-13T07:58:04Z'],
    ]);
    const attemptsPath = path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json');
    const lease = (expiresAt: string): void => {
      const state = new Database(path.join(workspaceDir, '.pd', 'state.db'));
      try {
        // the store's lease trigger requires a new lease_generation per acquisition
        state.prepare("UPDATE tasks SET status = 'leased', lease_owner = ?, lease_expires_at = ?, lease_generation = COALESCE(lease_generation, 0) + 1 WHERE task_id = ?").run('diagnostician', expiresAt, TASK_ID);
      } finally {
        state.close();
      }
    };

    // cycle 1 — the diagnosis holds a live lease: nothing is written and no budget is burned
    lease(new Date(Date.now() + 60_000).toISOString());
    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();
    expect(readUserTurns()).toEqual(['first owner turn']);
    expect(fs.existsSync(attemptsPath)).toBe(false);
    expect(await readTaskPayload()).not.toHaveProperty('evidenceRecovery');
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_SKIPPED', painId: PAIN_ID, reason: 'diagnosis_in_flight' }),
    ]));

    // cycle 2 — the lease has expired, nothing is in flight: the missed turn is recovered
    lease(new Date(Date.now() - 60_000).toISOString());
    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();
    expect(readUserTurns()).toEqual(['first owner turn', 'second owner turn never captured']);
    expect(readAttempts()[PAIN_ID]).toMatchObject({ attempts: 1, terminalReason: null });
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: PAIN_ID, userTurnsInserted: 1 }),
    ]));
  });

  // Review finding (PR #3065): a failed read of the capture binding was folded
  // into `pain_row_not_found` → the PERMANENT `binding_anchor_not_found`. One
  // transient store error parked a recoverable pain forever.
  it('keeps retrying a pain whose binding could not be read — binding_unreadable is never a terminal verdict', async () => {
    cycleEvents.length = 0;
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [['user', 'an owner turn of the session', '2026-12-13T07:00:00Z']]);
    vi.mocked(runPainEvidenceRecovery).mockResolvedValueOnce({
      status: 'refused', reason: 'binding_unreadable', message: 'store is locked', nextAction: 'retries next cycle',
    });
    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);

    await runCycle();

    expect(readAttempts()[PAIN_ID]).toMatchObject({ attempts: 1, terminalReason: null });
    expect(cycleEvents.some((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL')).toBe(false);
    expect(await readTaskPayload()).not.toHaveProperty('evidenceRecovery');
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_PATROL', errors: expect.arrayContaining([`recovery_refused:${PAIN_ID}:binding_unreadable`]) }),
    ]));
  });

  it('does not park a pain as unrecoverable when its evidence could not be classified — the store is read again next cycle', async () => {
    cycleEvents.length = 0;
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    vi.mocked(classifyPainEvidenceCompleteness).mockReturnValueOnce({ status: 'unclassified', reason: 'database is locked' });
    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);

    await runCycle();

    expect(fs.existsSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'))).toBe(false);
    expect(cycleEvents.some((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL')).toBe(false);
    expect(runPainEvidenceRecovery).not.toHaveBeenCalled();
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_PATROL', errors: [`evidence_classification_failed:${PAIN_ID}:database is locked`] }),
    ]));
  });

  // Review finding (PR #3065, second pass): when a diagnosis wins the race for
  // the family after recovered evidence landed, the runner records a durable
  // reopen request. The patrol used to look no further once the counts were
  // complete — or the budget spent, or a verdict recorded since — so the
  // family was never re-opened over the recovered evidence.
  it('fulfills a durable reopen request before every gate — complete counts and a spent budget do not silence it', async () => {
    cycleEvents.length = 0;
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [['user', 'first owner turn', '2026-12-13T07:00:00Z']]);
    // the family finished a diagnosis on the pre-recovery evidence
    const statePath = path.join(workspaceDir, '.pd', 'state.db');
    const state = new Database(statePath);
    state.prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(TASK_ID);
    state.close();
    // and the runner left its request behind after losing the race for the family
    fs.writeFileSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'), JSON.stringify({
      [PAIN_ID]: { attempts: 3, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true },
    }));

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: PAIN_ID, reopened: true, alreadyRecovered: true }),
    ]));
    expect(cycleEvents.some((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL')).toBe(false);
    expect(readAttempts()[PAIN_ID]).toEqual({ attempts: 4, lastAttemptAt: expect.any(String), terminalReason: null });
    const after = new Database(statePath, { readonly: true });
    try {
      expect(after.prepare('SELECT status FROM tasks WHERE task_id = ?').get(TASK_ID)).toEqual({ status: 'pending' });
    } finally {
      after.close();
    }
  });

  // Review finding (PR #3065, third pass): the patrol classified a pain with a
  // pending request before fulfilling it, and an `unrecoverable_no_correlation`
  // verdict written on the way ended the request — the re-open was never
  // handed off. The runner now answers a pending request before any verdict.
  it('fulfills a durable reopen request before classifying — no verdict can end it before the re-open was handed off', async () => {
    cycleEvents.length = 0;
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [['user', 'first owner turn', '2026-12-13T07:00:00Z']]);
    const statePath = path.join(workspaceDir, '.pd', 'state.db');
    const state = new Database(statePath);
    state.prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(TASK_ID);
    state.close();
    fs.writeFileSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'), JSON.stringify({
      [PAIN_ID]: { attempts: 0, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true },
    }));
    // had the patrol classified first, this verdict would have been written as a terminal record
    vi.mocked(classifyPainEvidenceCompleteness).mockReturnValueOnce({ status: 'unrecoverable_no_correlation' });

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    expect(classifyPainEvidenceCompleteness).not.toHaveBeenCalled();
    expect(cycleEvents.some((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL')).toBe(false);
    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: PAIN_ID, reopened: true }),
    ]));
    const after = new Database(statePath, { readonly: true });
    try {
      expect(after.prepare('SELECT status FROM tasks WHERE task_id = ?').get(TASK_ID)).toEqual({ status: 'pending' });
    } finally {
      after.close();
    }
    // The queued verdict was never consumed — that is the assertion above.
    // Drain it here: an unconsumed one-shot return value would otherwise leak
    // into the next test's first classification.
    vi.mocked(classifyPainEvidenceCompleteness)({ trajectoryDbPath: path.join(workspaceDir, '.state', 'trajectory.db'), painId: PAIN_ID, boundSessionId: null });
    vi.mocked(classifyPainEvidenceCompleteness).mockClear();
  });

  // Review finding (PR #3065, third pass): the patrol only scans the last 30
  // days and 100 rows of pain_events, but `pd pain recover-evidence --confirm`
  // can record a request for a pain outside that window. Pending requests are
  // enumerated from the record itself.
  it('enumerates pending requests itself — a pain outside the 30-day scan window is still re-opened', async () => {
    cycleEvents.length = 0;
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION, '2026-01-01T00:00:00Z'); // far outside the window
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [['user', 'first owner turn', '2026-12-13T07:00:00Z']]);
    const statePath = path.join(workspaceDir, '.pd', 'state.db');
    const state = new Database(statePath);
    state.prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(TASK_ID);
    state.close();
    fs.writeFileSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'), JSON.stringify({
      [PAIN_ID]: { attempts: 1, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true },
    }));

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: PAIN_ID, reopened: true }),
    ]));
    const after = new Database(statePath, { readonly: true });
    try {
      expect(after.prepare('SELECT status FROM tasks WHERE task_id = ?').get(TASK_ID)).toEqual({ status: 'pending' });
    } finally {
      after.close();
    }
  });

  // Review finding (PR #3065, fourth pass): one recovery runs per cycle. A
  // pending request queued behind the scanned pains could wait behind each of
  // them every cycle, and a pain that keeps deferring (its family stays
  // leased) took the cycle's single execution every time. Requests are now
  // served first, and a deferral does not use up the execution.
  const OUTSIDE_PAIN = 'pain_host_outside-window-1';
  const OUTSIDE_TASK = `diagnosis_${OUTSIDE_PAIN}`;
  const OUTSIDE_SESSION = 'oc-session-outside-window';
  const executedEvents = (): Record<string, unknown>[] => cycleEvents.filter((entry) => entry.event === 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED');

  /** A second pain far outside the scan window, its evidence complete and its family finished. */
  async function seedOutsidePain(): Promise<void> {
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      traj.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, host_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(OUTSIDE_SESSION, 'user_correction', 70, OUTSIDE_PAIN, OUTSIDE_TASK, 'openclaw', '2026-01-01T00:00:00Z');
      traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(OUTSIDE_SESSION, 0, 'an owner turn of the outside session', '2026-12-13T07:00:00Z');
    } finally {
      traj.close();
    }
    const store = new Database(path.join(workspaceDir, 'transcript.db'));
    try {
      store.prepare('INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, message_role) VALUES (?, ?, ?, ?, ?)')
        .run(OUTSIDE_SESSION, 1, JSON.stringify({ type: 'message', timestamp: '2026-12-13T07:00:00Z', message: { role: 'user', content: 'an owner turn of the outside session' } }), null, 'user');
    } finally {
      store.close();
    }
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      await handle.stateManager.createTask({
        taskId: OUTSIDE_TASK,
        taskKind: 'diagnostician',
        status: 'succeeded',
        attemptCount: 1,
        maxAttempts: 3,
        inputRef: OUTSIDE_PAIN,
        diagnosticJson: JSON.stringify({
          sourcePainId: OUTSIDE_PAIN, provenance: 'automatic_hook', evidence: [], sessionIdHint: OUTSIDE_SESSION,
          painIngress: {
            version: 'v1',
            origin: { kind: 'automatic_hook', source: 'openclaw:pain_inbox' },
            correlation: { status: 'bound', hostKind: 'openclaw', sessionId: OUTSIDE_SESSION },
          },
        }),
      });
    } finally {
      await handle.close();
    }
  }

  const taskStatus = (statePath: string, taskId: string): string => {
    const state = new Database(statePath, { readonly: true });
    try {
      return (state.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId) as { status: string }).status;
    } finally {
      state.close();
    }
  };

  it('serves a pending reopen request before the scanned pains — an incomplete pain ahead of it does not take the cycle', async () => {
    cycleEvents.length = 0;
    // an ordinary recovery candidate inside the window: its capture missed a turn
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [
      ['user', 'first owner turn', '2026-12-13T07:00:00Z'],
      ['user', 'second owner turn never captured', '2026-12-13T07:58:04Z'],
    ]);
    await seedOutsidePain();
    const attemptsPath = path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json');
    const statePath = path.join(workspaceDir, '.pd', 'state.db');
    fs.writeFileSync(attemptsPath, JSON.stringify({
      [OUTSIDE_PAIN]: { attempts: 1, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true },
    }));

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    // one recovery per cycle, and the request wins it
    expect(executedEvents()).toEqual([expect.objectContaining({ painId: OUTSIDE_PAIN, reopened: true })]);
    expect(taskStatus(statePath, OUTSIDE_TASK)).toBe('pending');
    expect(readUserTurns()).toEqual(['first owner turn']);

    // the next cycle serves the ordinary candidate
    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();
    expect(executedEvents()).toEqual(expect.arrayContaining([
      expect.objectContaining({ painId: PAIN_ID, userTurnsInserted: 1 }),
    ]));
    expect(readUserTurns()).toEqual(['first owner turn', 'second owner turn never captured']);
  });

  it('a deferral does not use up the cycle — a requested pain whose family stays leased does not starve the request behind it', async () => {
    cycleEvents.length = 0;
    // the first pain holds a request too, but its family is leased right now
    const traj = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    traj.prepare('INSERT INTO user_turns (session_id, turn_index, raw_text, created_at) VALUES (?, ?, ?, ?)').run(SESSION, 0, 'first owner turn', '2026-12-13T07:00:00Z');
    traj.close();
    seedCaptureBoundPain(SESSION);
    await seedPendingDiagnosis();
    makeTranscriptStore(SESSION, [['user', 'first owner turn', '2026-12-13T07:00:00Z']]);
    await seedOutsidePain();
    const statePath = path.join(workspaceDir, '.pd', 'state.db');
    const state = new Database(statePath);
    state.prepare("UPDATE tasks SET status = 'leased', lease_owner = 'diagnostician', lease_expires_at = ?, lease_generation = COALESCE(lease_generation, 0) + 1 WHERE task_id = ?")
      .run(new Date(Date.now() + 60_000).toISOString(), TASK_ID);
    state.close();
    fs.writeFileSync(path.join(workspaceDir, '.state', 'pain-evidence-recovery-attempts.json'), JSON.stringify({
      [PAIN_ID]: { attempts: 1, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true },
      [OUTSIDE_PAIN]: { attempts: 1, lastAttemptAt: '2026-12-13T10:50:00Z', terminalReason: null, reopenPending: true },
    }));

    vi.mocked(runPendingDiagnosticianOnce).mockResolvedValueOnce({ served: false, reason: 'no_candidate' } as never);
    await runCycle();

    expect(cycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_SKIPPED', painId: PAIN_ID, reason: 'diagnosis_in_flight' }),
      expect.objectContaining({ event: 'OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', painId: OUTSIDE_PAIN, reopened: true }),
    ]));
    // the leased family is untouched and its request waits; the one behind it is answered
    expect(taskStatus(statePath, TASK_ID)).toBe('leased');
    expect(taskStatus(statePath, OUTSIDE_TASK)).toBe('pending');
    expect(readAttempts()[PAIN_ID]).toMatchObject({ reopenPending: true });
    expect(readAttempts()[OUTSIDE_PAIN]).toMatchObject({ attempts: 2, terminalReason: null });
    expect(readAttempts()[OUTSIDE_PAIN]).not.toHaveProperty('reopenPending');
  });
});
