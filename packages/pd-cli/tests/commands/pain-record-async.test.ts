/**
 * pd pain record async mode tests — PRI-369
 *
 * Tests the async CLI behavior:
 * - --json output is a single parseable JSON object in async mode
 * - Failed task-creation spawns nothing and mutates nothing
 * - Flag off => legacy sync behavior unchanged
 * - --wait overrides async flag to force sync
 * - asyncMode=true when flag enabled and --wait not set
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock setup ──────────────────────────────────────────────────────────────

let mockRecordPainResult: PainToPrincipleOutput;
let lastServiceOpts: Record<string, unknown> | null = null;
let mockIsFeatureEnabledReturn = false;

const { localSender, managedInstall } = vi.hoisted(() => ({
  localSender: vi.fn(),
  managedInstall: vi.fn(),
}));
const managedScope = { manifestPath: '/tmp/synthetic-managed-install/install.json' };
vi.mock('../../src/services/local-pain-journal.js', () => ({
  sendNewLocalCliPain: localSender,
  findManagedPainInstall: managedInstall,
}));

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: vi.fn().mockReturnValue('/tmp/fake-workspace'),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(),
}));

vi.mock('../../src/commands/build-trajectory-evidence.js', () => ({
  buildTrajectoryEvidenceFromDb: vi.fn().mockReturnValue([
    { sourceRef: 'owner_reported:cli', note: 'No session context available' },
  ]),
}));

vi.mock('@principles/core/runtime', async (importOriginal) => {
  // PRI-642 review blocker 1: keep the REAL core evaluatePainIngress (the
  // shared semantic authority) — only service/IO classes are mocked.
  const actual = await importOriginal<typeof import('@principles/core/runtime')>();
  return {
    ...actual,
    PainToPrincipleService: vi.fn().mockImplementation(function(this: Record<string, unknown>, opts: Record<string, unknown>) {
      lastServiceOpts = opts;
      return {
        recordPain: vi.fn(async () => mockRecordPainResult),
      };
    }),
    PrincipleTreeLedgerAdapter: vi.fn().mockImplementation(function() { return {}; }),
    computeEffectivePdConfig: vi.fn().mockReturnValue({
      runtimeKind: 'pi-ai',
      provider: 'test-provider',
      model: 'test-model',
      apiKeyEnv: 'TEST_KEY',
      timeoutMs: 300000,
      agentId: 'main',
      language: 'zh-CN',
      warnings: [],
    }),
    isRuntimeConfigError: vi.fn().mockReturnValue(false),
    resolveOutputLanguage: vi.fn().mockReturnValue({ outputLanguage: 'zh-CN' }),
    resolveDiagnosticianCapability: vi.fn().mockReturnValue({ available: true }),
    isFeatureEnabled: vi.fn().mockImplementation(() => mockIsFeatureEnabledReturn),
  };
});

vi.mock('../../src/services/pd-config-loader.js', () => ({
  loadPdConfig: vi.fn().mockReturnValue({
    ok: true,
    effective: { config: {}, source: 'defaults', warnings: [] },
    source: 'defaults',
    configPath: '/tmp/fake-workspace/.pd/config.yaml',
    warnings: [],
    legacyFilesDetected: [],
  }),
  computeFlagsFromLoadResult: vi.fn().mockReturnValue({
    flags: {},
    enabledChannels: [],
    warnings: [],
  }),
}));

import { handlePainRecord } from '../../src/commands/pain-record.js';
import type { PainToPrincipleOutput, FailureCategory } from '@principles/core/runtime';

// ── Helpers ─────────────────────────────────────────────────────────────────

function mockProcessExit() {
  return vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);
}

const SUBMITTED_RESULT: PainToPrincipleOutput = {
  status: 'submitted',
  painId: 'manual_123_abc',
  taskId: 'diagnosis_manual_123_abc',
  candidateIds: [],
  ledgerEntryIds: [],
  observabilityWarnings: [],
  latencyMs: 120,
  message: "Diagnosis submitted. Use 'pd task show diagnosis_manual_123_abc' to check progress.",
};

const SUCCEEDED_RESULT: PainToPrincipleOutput = {
  status: 'succeeded',
  painId: 'manual_123_abc',
  taskId: 'diagnosis_manual_123_abc',
  runId: 'run-001',
  artifactId: 'art-001',
  candidateIds: ['c1'],
  ledgerEntryIds: ['l1'],
  observabilityWarnings: [],
  latencyMs: 42000,
};

// ── Tests ───────────────────────────────────────────────────────────────────

describe('pd pain record async mode (PRI-369)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localSender.mockReset();
    managedInstall.mockReset().mockReturnValue(managedScope);
    mockRecordPainResult = { ...SUBMITTED_RESULT };
    lastServiceOpts = null;
    mockIsFeatureEnabledReturn = false;
  });

  it.each([true,false])('the eligible %s JSON output flushes before journal acknowledgement', async (json) => {
    mockIsFeatureEnabledReturn = true;
    let outputWritten = false;
    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout,'write').mockImplementation((chunk, encodingOrCallback, callback) => {
      output.push(String(chunk));
      expect(acknowledge).not.toHaveBeenCalled();
      // Simulate the queued write separately from completion.
      setImmediate(() => {
        outputWritten=true;
        (typeof encodingOrCallback === 'function' ? encodingOrCallback : callback)?.(null);
      });
      return false;
    });
    const err = vi.spyOn(console,'error').mockImplementation(() => {});
    const acknowledge = vi.fn(() => expect(outputWritten).toBe(true));
    localSender.mockResolvedValue({
      state: 'submitted', acceptance: { status: 'accepted', painId: SUBMITTED_RESULT.painId, taskId: SUBMITTED_RESULT.taskId, taskStatus: 'pending' },
      acknowledge,
    });
    try {
      await handlePainRecord({ reason: 'test pain', json });
      expect(localSender).toHaveBeenCalledTimes(1);
      expect(output).toHaveLength(1);
      if (json) expect(JSON.parse(output[0]!)).toMatchObject({ status:'submitted', taskId:SUBMITTED_RESULT.taskId });
      else expect(output[0]).toContain('Task ID: '+SUBMITTED_RESULT.taskId);
      expect(acknowledge).toHaveBeenCalledTimes(1);
    } finally { stdout.mockRestore(); err.mockRestore(); }
  });

  it.each([true,false])('keeps the exact report when %s JSON stdout never flushes successfully', async (json) => {
    mockIsFeatureEnabledReturn = true;
    const priorExit = process.exitCode;
    const acknowledge = vi.fn();
    const stdout = vi.spyOn(process.stdout,'write').mockImplementation((_chunk, encodingOrCallback, callback) => {
      const failure = new Error('synthetic closed stdout');
      setImmediate(() => {
        (typeof encodingOrCallback === 'function' ? encodingOrCallback : callback)?.(failure);
        process.stdout.emit('error',failure);
      });
      return false;
    });
    const err = vi.spyOn(console,'error').mockImplementation(() => {});
    localSender.mockResolvedValue({
      state: 'submitted', acceptance: { status: 'accepted', painId: SUBMITTED_RESULT.painId, taskId: SUBMITTED_RESULT.taskId, taskStatus: 'pending' },
      acknowledge,
    });
    try {
      await handlePainRecord({ reason:'test pain',json });
      expect(acknowledge).not.toHaveBeenCalled();
      expect(err).toHaveBeenCalledWith(expect.stringContaining('Do not submit it again'));
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode=priorExit; stdout.mockRestore(); err.mockRestore(); }
  });

  it('ambiguous local acceptance tells the caller not to create a new report', async () => {
    mockIsFeatureEnabledReturn = true;
    localSender.mockResolvedValue({ state:'submit_unconfirmed' });
    const previousExit = process.exitCode;
    const logSpy = vi.spyOn(console,'log').mockImplementation(() => {});
    try {
      await handlePainRecord({ reason:'test pain', json:true });
      expect(logSpy).toHaveBeenCalledTimes(1);
      const result = JSON.parse(logSpy.mock.calls[0]![0]);
      expect(result).toMatchObject({status:'submit_unconfirmed'});
      expect(result.message).toContain('do not submit it again');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExit;
      logSpy.mockRestore();
    }
  });

  // 1. --json output is a single parseable JSON object in legacy async mode
  it('--json output is a single parseable JSON object with status=submitted', async () => {
    mockIsFeatureEnabledReturn = true;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', source: 'existing_external_caller', json: true });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('submitted');
    expect(jsonOutput.painId).toBe('manual_123_abc');
    expect(jsonOutput.taskId).toBe('diagnosis_manual_123_abc');
    expect(jsonOutput.candidateIds).toEqual([]);
    expect(jsonOutput.ledgerEntryIds).toEqual([]);
    expect(jsonOutput.latencyMs).toBe(120);
    expect(jsonOutput.message).toContain('pd task show');
    expect(jsonOutput.reason).toContain('pd task show');
    expect(jsonOutput.nextAction).toContain('pd diagnose run');
    expect(jsonOutput.nextAction).toContain('--runtime pi-ai');
    expect(jsonOutput.nextAction).toContain('--json');
    // submitted should NOT cause exit(1)
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 2. submitted status outputs [SUBMITTED] in text mode
  it('outputs [SUBMITTED] in text mode with no-consumer warning (PRI-570)', async () => {
    mockIsFeatureEnabledReturn = true;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', source: 'existing_external_caller' });

    const allOutput = logSpy.mock.calls.map(c => c.join(' ')).join(' ');
    expect(allOutput).toContain('[SUBMITTED]');
    expect(allOutput).toContain('submitted');
    // PRI-570: the async path has NO automatic consumer — the warning must be
    // explicit (rc-9), on stderr so it never pollutes piped stdout.
    const errOutput = errSpy.mock.calls.map(c => c.join(' ')).join(' ');
    expect(errOutput).toContain('no automatic consumer for diagnostician tasks');
    expect(errOutput).toContain('pd diagnose run --task-id');
    expect(errOutput).toContain('--wait');
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 3. Flag off => legacy sync behavior unchanged
  it('flag off => legacy sync behavior (asyncMode=false passed to service)', async () => {
    // mockIsFeatureEnabledReturn defaults to false
    mockRecordPainResult = { ...SUCCEEDED_RESULT };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    // asyncMode should be false because the flag is off by default
    expect(lastServiceOpts).toBeTruthy();
    expect(lastServiceOpts!.asyncMode).toBe(false);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 4. --wait overrides async flag to force sync
  it('--wait overrides async flag to force sync (asyncMode=false even if flag on)', async () => {
    mockIsFeatureEnabledReturn = true;
    mockRecordPainResult = { ...SUCCEEDED_RESULT };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', wait: true, json: true });

    // --wait should force asyncMode=false even though flag is on
    expect(lastServiceOpts).toBeTruthy();
    expect(lastServiceOpts!.asyncMode).toBe(false);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 5. asyncMode=true when flag is enabled and --wait is not set
  it('asyncMode=true when flag enabled and --wait not set', async () => {
    mockIsFeatureEnabledReturn = true;
    mockRecordPainResult = { ...SUBMITTED_RESULT };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', source: 'existing_external_caller', json: true });

    expect(lastServiceOpts).toBeTruthy();
    expect(lastServiceOpts!.asyncMode).toBe(true);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 6. Failed task-creation: no side effects (no spawn, no ledger writes)
  it('failed task-creation produces no candidateIds or ledgerEntryIds', async () => {
    mockRecordPainResult = {
      status: 'failed',
      painId: 'manual_123_abc',
      taskId: 'diagnosis_manual_123_abc',
      candidateIds: [],
      ledgerEntryIds: [],
      observabilityWarnings: [],
      failureCategory: 'runtime_unavailable' as FailureCategory,
      latencyMs: 5,
      message: 'Task creation failed',
    };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.candidateIds).toEqual([]);
    expect(jsonOutput.ledgerEntryIds).toEqual([]);
    expect(jsonOutput.status).toBe('failed');
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 7. Stubbed process.exit(1) does not cause side effects in JSON mode
  it('stubbed process.exit(1) in JSON mode does not execute else branch', async () => {
    mockRecordPainResult = {
      status: 'failed',
      painId: 'manual_123_abc',
      taskId: 'diagnosis_manual_123_abc',
      candidateIds: ['c1'],
      ledgerEntryIds: ['l1'],
      observabilityWarnings: [],
      failureCategory: 'runtime_unavailable' as FailureCategory,
      latencyMs: 5,
      message: 'Task creation failed',
    };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    // Verify JSON output was printed
    expect(logSpy).toHaveBeenCalledTimes(1);
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(jsonOutput.candidateIds).toEqual(['c1']);

    // Verify process.exit(1) was called
    expect(exitSpy).toHaveBeenCalledWith(1);

    // Verify else branch was NOT executed (no error.log for [FAIL] message)
    expect(errorSpy).not.toHaveBeenCalled();

    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 8. Stubbed process.exit(1) does not cause side effects in text mode
  it('stubbed process.exit(1) in text mode stops after error message', async () => {
    mockRecordPainResult = {
      status: 'failed',
      painId: 'manual_123_abc',
      taskId: 'diagnosis_manual_123_abc',
      candidateIds: ['c1'],
      ledgerEntryIds: ['l1'],
      observabilityWarnings: [],
      failureCategory: 'runtime_unavailable' as FailureCategory,
      latencyMs: 5,
      message: 'Test failure message',
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' }); // Not json mode

    // Verify [FAIL] error message was printed
    expect(errorSpy).toHaveBeenCalledWith('[FAIL] Pain signal failed:', 'Test failure message');

    // Verify process.exit(1) was called
    expect(exitSpy).toHaveBeenCalledWith(1);

    // Verify no success/submitted/skip/retry messages were printed after exit
    const allLogMessages = logSpy.mock.calls.flat();
    const forbiddenPatterns = ['[OK]', '[SUBMITTED]', '[SKIP]', '[RETRY]'];
    for (const pattern of forbiddenPatterns) {
      expect(allLogMessages).not.toEqual(expect.stringContaining(pattern));
    }

    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });
  it('keeps ordinary unmanaged explicit reporting on its existing path', async () => {
    managedInstall.mockReturnValue(null);
    mockIsFeatureEnabledReturn = true;
    const log = vi.spyOn(console,'log').mockImplementation(() => undefined);
    await handlePainRecord({ reason: 'unmanaged Owner report', workspace: '/tmp/fake-workspace', json: true });
    expect(localSender).not.toHaveBeenCalled();
    expect(lastServiceOpts?.asyncMode).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
