/**
 * pd pain record command unit tests.
 *
 * Tests the CLI adapter layer: validation, service delegation, output formatting.
 * PainToPrincipleService is mocked — its own contract is tested separately.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock setup ──────────────────────────────────────────────────────────────

let mockRecordPainResult: PainToPrincipleOutput;
let lastRecordPainInput: PainToPrincipleInput | null = null;

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: vi.fn().mockReturnValue('/tmp/fake-workspace'),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(),
}));

vi.mock('../../src/commands/build-trajectory-evidence.js', () => ({
  acquireCodexToolFailureEvidenceFromDb: vi.fn().mockReturnValue({
    status: 'unavailable',
    reasonCode: 'empty_trajectory',
    detail: 'codex_tool_calls_empty',
    binding: 'unverified',
  }),
  acquireTrajectoryEvidenceFromDb: vi.fn().mockReturnValue({
    status: 'available',
    entries: [
      { sourceRef: 'owner_message:2026-01-01T10:00:00Z', note: 'Owner correction' },
      { sourceRef: 'agent_turn:2026-01-01T10:01:00Z', note: 'assistant evidence' },
    ],
  }),
}));

vi.mock('@principles/core/runtime', async (importOriginal) => {
  // PRI-642 review blocker 1: the CLI now evaluates ingress semantics via
  // the REAL core evaluatePainIngress (the shared authority) — only the
  // service/IO classes are mocked.
  const actual = await importOriginal<typeof import('@principles/core/runtime')>();
  return {
    ...actual,
    PainToPrincipleService: vi.fn().mockImplementation(function() {
      return {
        recordPain: vi.fn(async (input: PainToPrincipleInput) => {
          lastRecordPainInput = input;
          return mockRecordPainResult;
        }),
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
  isFeatureEnabled: vi.fn().mockReturnValue(false),
  };
});

vi.mock('../../src/services/resolve-runtime-from-pd-config.js', () => ({
  resolveRuntimeFromPdConfig: vi.fn().mockReturnValue({ result: { runtimeKind: 'pi-ai' } }),
}));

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
import { type PainToPrincipleOutput, type PainToPrincipleInput } from '@principles/core/runtime';
import type { FailureCategory } from '@principles/core/runtime';
import { acquireCodexToolFailureEvidenceFromDb, acquireTrajectoryEvidenceFromDb } from '../../src/commands/build-trajectory-evidence.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

function mockProcessExit() {
  return vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);
}

const SUCCEEDED_RESULT: PainToPrincipleOutput = {
  status: 'succeeded',
  painId: 'manual_123_abc',
  taskId: 'diagnosis_manual_123_abc',
  runId: 'run-001',
  artifactId: 'art-001',
  candidateIds: ['c1'],
  ledgerEntryIds: ['l1'],
  observabilityWarnings: [],
  latencyMs: 42,
};

function makeFailedResult(overrides?: Partial<PainToPrincipleOutput>): PainToPrincipleOutput {
  return {
    status: 'failed',
    painId: 'manual_123_abc',
    taskId: 'diagnosis_manual_123_abc',
    candidateIds: [],
    ledgerEntryIds: [],
    message: 'something went wrong',
    observabilityWarnings: [],
    failureCategory: 'runtime_unavailable' as FailureCategory,
    latencyMs: 10,
    ...overrides,
  };
}

function makeSkippedResult(overrides?: Partial<PainToPrincipleOutput>): PainToPrincipleOutput {
  return {
    status: 'skipped',
    painId: 'manual_123_abc',
    taskId: 'diagnosis_manual_123_abc',
    candidateIds: [],
    ledgerEntryIds: [],
    message: 'already leased',
    observabilityWarnings: [],
    latencyMs: 5,
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('pd pain record', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRecordPainResult = { ...SUCCEEDED_RESULT };
    lastRecordPainInput = null;
  });

  // 1. --reason required
  it('exits 1 when --reason is missing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: undefined });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--reason'));
    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 2. --score out of range
  it('exits 1 when --score is out of range', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test', score: 150 });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--score'));
    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 3. Happy path --json output
  it('outputs JSON with all fields on success (--json)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    expect(logSpy).toHaveBeenCalled();
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('succeeded');
    expect(jsonOutput.painId).toBe('manual_123_abc');
    expect(jsonOutput.taskId).toBe('diagnosis_manual_123_abc');
    expect(jsonOutput.runId).toBe('run-001');
    expect(jsonOutput.artifactId).toBe('art-001');
    expect(jsonOutput.candidateIds).toEqual(['c1']);
    expect(jsonOutput.ledgerEntryIds).toEqual(['l1']);
    expect(jsonOutput.observabilityWarnings).toEqual([]);
    expect(jsonOutput.latencyMs).toBe(42);
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 4. Happy path text output
  it('outputs human-readable summary on success (text)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' });

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[OK]'));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('manual_123_abc'));
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 5. Failed exits 1 with --json
  it('exits 1 on failed status (--json)', async () => {
    mockRecordPainResult = makeFailedResult();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 6. Failed exits 1 (text)
  it('exits 1 on failed status (text)', async () => {
    mockRecordPainResult = makeFailedResult();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' });

    const firstErrorArg = errorSpy.mock.calls[0]?.[0] ?? '';
    expect(firstErrorArg).toContain('[FAIL]');
    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 7. config_missing shows diagnostic guidance
  it('shows diagnostic guidance on config_missing failure', async () => {
    mockRecordPainResult = makeFailedResult({
      failureCategory: 'config_missing' as FailureCategory,
      message: 'API key not found in env',
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' });

    const allErrorOutput = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(allErrorOutput).toContain('Error: Pain signal failed');
    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 7a. config_missing with RuntimeConfigError exits non-zero (text)
  it('exits 1 on config_missing with RuntimeConfigError (text)', async () => {
    mockRecordPainResult = makeFailedResult({
      failureCategory: 'config_missing' as FailureCategory,
      message: 'API key not found in env',
    });
    const { isRuntimeConfigError } = await import('@principles/core/runtime');
    const { resolveRuntimeFromPdConfig } = await import('../../src/services/resolve-runtime-from-pd-config.js');
    vi.mocked(isRuntimeConfigError).mockReturnValueOnce(true);
    vi.mocked(resolveRuntimeFromPdConfig).mockReturnValueOnce({ result: {
      ok: false,
      reason: 'api_key_missing',
      message: 'The configured runtime credential is missing',
      nextAction: 'Check apiKeyEnv in .pd/config.yaml',
    } } as ReturnType<typeof resolveRuntimeFromPdConfig>);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' });

    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 7b. config_missing with RuntimeConfigError outputs JSON (--json)
  it('outputs JSON with configError on config_missing + RuntimeConfigError (--json)', async () => {
    mockRecordPainResult = makeFailedResult({
      failureCategory: 'config_missing' as FailureCategory,
      message: 'API key not found in env',
    });
    const { isRuntimeConfigError } = await import('@principles/core/runtime');
    const { resolveRuntimeFromPdConfig } = await import('../../src/services/resolve-runtime-from-pd-config.js');
    vi.mocked(isRuntimeConfigError).mockReturnValueOnce(true);
    vi.mocked(resolveRuntimeFromPdConfig).mockReturnValueOnce({ result: {
      ok: false,
      reason: 'api_key_missing',
      message: 'The configured runtime credential is missing',
      nextAction: 'Check apiKeyEnv in .pd/config.yaml',
    } } as ReturnType<typeof resolveRuntimeFromPdConfig>);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(jsonOutput.failureCategory).toBe('config_missing');
    expect(jsonOutput.configError).toBeDefined();
    expect(jsonOutput.configError.reason).toBe('api_key_missing');
    expect(jsonOutput.configError.nextAction).toBe('Check apiKeyEnv in .pd/config.yaml');
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 8. skipped status outputs [SKIP] and does not exit 1
  it('outputs [SKIP] on skipped status (text)', async () => {
    mockRecordPainResult = makeSkippedResult();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' });

    const allOutput = logSpy.mock.calls.map(c => c.join(' ')).join(' ');
    expect(allOutput).toContain('[SKIP]');
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 9. skipped status with --json does not exit 1
  it('outputs skipped status in JSON without exit 1', async () => {
    mockRecordPainResult = makeSkippedResult();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('skipped');
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 10. recordPain called with correct arguments
  it('passes correct arguments to recordPain', async () => {
    await handlePainRecord({ reason: 'test pain', score: 90, source: 'ci' });
    expect(lastRecordPainInput).toBeTruthy();
    expect(lastRecordPainInput!.painType).toBe('user_frustration');
    expect(lastRecordPainInput!.source).toBe('ci');
    expect(lastRecordPainInput!.reason).toBe('test pain');
    expect(lastRecordPainInput!.score).toBe(90);
    // PRI-642: no --session means an explicit unbound Owner report — the
    // 'cli' sentinel session must NOT be fabricated (SPEC §7.4).
    expect(lastRecordPainInput!.sessionId).toBeUndefined();
    expect(lastRecordPainInput!.agentId).toBe('pd-cli');
    // …and no placeholder evidence entry may be submitted.
    expect(lastRecordPainInput!.evidence).toEqual([]);
    expect(lastRecordPainInput!.recordObservability).toBe(false);
    expect(lastRecordPainInput!.provenance).toBe('owner_reported_no_host_trace');
  });

  // §6.4 (T07): the CLI must not fabricate a severe score when --score is absent.
  it('T07: defaults an omitted --score to DEFAULT_PAIN_SCORE (40) and shows it', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handlePainRecord({ reason: 'test pain' });

    expect(lastRecordPainInput!.score).toBe(40);
    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Score: 40');

    logSpy.mockRestore();
  });

  it('T07: keeps an explicit --score authoritative (80 stays severe-grade input)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await handlePainRecord({ reason: 'test pain', score: 80 });

    expect(lastRecordPainInput!.score).toBe(80);

    logSpy.mockRestore();
  });

  // ── PRI-341 → PRI-642: evidence passthrough and --session flag ─────────────

  // 用例 C: recordPain receives bound provenance + validated evidence when a real session is provided
  it('C: passes bound provenance and evidence to recordPain when --session resolves available', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', session: 'sess-123', json: true });

    expect(lastRecordPainInput).toBeTruthy();
    expect(acquireTrajectoryEvidenceFromDb).toHaveBeenCalled();
    expect(lastRecordPainInput!.evidence).toBeTruthy();
    expect(lastRecordPainInput!.evidence!.length).toBeGreaterThan(0);
    expect(lastRecordPainInput!.evidence![0].sourceRef).not.toBe('owner_reported:cli');
    expect(lastRecordPainInput!.sessionId).toBe('sess-123');
    // SPEC §7.3: provenance must be derived from the validated result —
    // a real session is host-context-bound, never owner_reported_no_host_trace.
    expect(lastRecordPainInput!.provenance).toBe('host_context_bound');
    // PRI-640/SPEC §8.3: the bound path attributes the OpenClaw trajectory.
    expect(lastRecordPainInput!.hostKind).toBe('openclaw');
    expect(lastRecordPainInput!.recordObservability).toBe(true);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // ── PRI-743: explicit --host attribution ──────────────────────────────────

  it('PRI-743: --host openclaw records without the default-assumption disclosure', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'explicit openclaw', session: 'sess-oc', host: 'openclaw', json: true });

    expect(lastRecordPainInput).toBeTruthy();
    expect(lastRecordPainInput!.sessionId).toBe('sess-oc');
    expect(lastRecordPainInput!.hostKind).toBe('openclaw');
    expect(lastRecordPainInput!.provenance).toBe('host_context_bound');

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]) as { hostAttribution?: string; warnings?: string[] };
    expect(jsonOutput.hostAttribution).toBe('openclaw');
    expect((jsonOutput.warnings ?? []).some((w) => w.includes('host kind not specified, defaulting to openclaw'))).toBe(false);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('PRI-743: --host codex records host_kind=codex with the caller-supplied Codex lineage', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({
      reason: 'codex mistake',
      session: 'codex-root-sess',
      host: 'codex',
      rolloutId: 'rollout-abc',
      hostTurnId: 'turn-7',
      json: true,
    });

    expect(lastRecordPainInput).toBeTruthy();
    expect(lastRecordPainInput!.hostKind).toBe('codex');
    expect(lastRecordPainInput!.sessionId).toBe('codex-root-sess');
    expect(lastRecordPainInput!.provenance).toBe('host_context_bound');
    expect(lastRecordPainInput!.recordObservability).toBe(true);
    // The CLI must NOT read the OpenClaw trajectory for a Codex attribution.
    expect(acquireTrajectoryEvidenceFromDb).not.toHaveBeenCalled();
    // PRI-941 Option A: the ONLY trajectory consumption on this path is the
    // authorized tool_calls failure acquisition (never conversation tables).
    expect(acquireCodexToolFailureEvidenceFromDb).toHaveBeenCalledWith(
      expect.stringContaining('.state'),
      'codex-root-sess',
      '/tmp/fake-workspace',
    );
    // Codex lineage is retained unflattened in the versioned payload (SPEC §8.1);
    // the derived key mirrors the ingestion rule (codex|<rollout>|<turn>|user).
    expect(lastRecordPainInput!.painIngress.correlation).toEqual({
      status: 'bound',
      hostKind: 'codex',
      rootSessionId: 'codex-root-sess',
      rolloutIdentity: 'rollout-abc',
      logicalObservationKey: 'codex|rollout-abc|turn-7|user',
      hostTurnId: 'turn-7',
    });
    // The degraded-but-honest path still submits (no fabricated evidence).
    expect(lastRecordPainInput!.evidence).toEqual([]);
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('PRI-743: --host codex without the Codex lineage fails loudly before any mutation', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'codex mistake', host: 'codex', json: true });

    // cli-1: exactly one JSON object on stdout
    expect(logSpy).toHaveBeenCalledTimes(1);
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]) as { status: string; reason: string; nextAction: string; message: string };
    expect(jsonOutput).toMatchObject({ status: 'failed', reason: 'codex_lineage_required' });
    expect(jsonOutput.message).toContain('--rollout-id');
    expect(jsonOutput.nextAction).toContain('--host-turn-id');
    // cli-2/cli-5: stopped before any evidence acquisition or service mutation
    expect(lastRecordPainInput).toBeNull();
    expect(acquireTrajectoryEvidenceFromDb).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('PRI-743: --host codex with PARTIAL lineage still fails loudly (only the missing flag is reported)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'codex mistake', session: 'codex-root', host: 'codex', rolloutId: 'rollout-abc', json: true });

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]) as { status: string; reason: string; message: string };
    expect(jsonOutput).toMatchObject({ status: 'failed', reason: 'codex_lineage_required' });
    expect(jsonOutput.message).toContain('--host-turn-id');
    expect(jsonOutput.message).not.toContain('--rollout-id');
    expect(lastRecordPainInput).toBeNull();
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // Task test #3/#4: legacy call compatibility — the pre-PRI-743 invocation
  // (`--reason … --session …`, no --host) keeps host_kind=openclaw and only
  // gains the disclosure wording.
  it('PRI-743: legacy call omitting --host keeps the openclaw default but discloses it (rc-9)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'legacy path', session: 'sess-123', json: true });

    expect(lastRecordPainInput).toBeTruthy();
    expect(lastRecordPainInput!.hostKind).toBe('openclaw');
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]) as { hostAttribution?: string; warnings?: string[] };
    expect(jsonOutput.hostAttribution).toBe('openclaw');
    expect((jsonOutput.warnings ?? []).some((w) => w.includes('host kind not specified, defaulting to openclaw') && w.includes('--host codex'))).toBe(true);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('PRI-743: an invalid --host value fails loudly before any mutation (cli-5/cli-6)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'typo host', session: 'sess-123', host: 'claude', json: true });

    // cli-1: exactly one JSON object on stdout
    expect(logSpy).toHaveBeenCalledTimes(1);
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]) as { status: string; reason: string; nextAction: string };
    expect(jsonOutput).toMatchObject({ status: 'failed', reason: 'invalid_host_kind' });
    expect(jsonOutput.nextAction).toContain('--host codex');
    // cli-2/cli-5: execution stopped before any evidence acquisition or service mutation
    expect(lastRecordPainInput).toBeNull();
    expect(acquireTrajectoryEvidenceFromDb).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 用例 C2 (PRI-642 rewrite): without session, no sentinel session, no
  // placeholder evidence — an honest unbound Owner report (SPEC §7.4).
  it('C2: submits an honest unbound report when no --session provided', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    expect(lastRecordPainInput).toBeTruthy();
    expect(lastRecordPainInput!.sessionId).toBeUndefined();
    expect(lastRecordPainInput!.evidence).toEqual([]);
    expect(lastRecordPainInput!.recordObservability).toBe(false);
    expect(lastRecordPainInput!.provenance).toBe('owner_reported_no_host_trace');

    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    // SPEC §7.4: disclose context_unbound and recommend --session.
    const warnings = JSON.stringify(jsonOutput);
    expect(warnings).toMatch(/context_unbound/);
    expect(warnings).toMatch(/--session/);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // ── PRI-642 Scope A: explicit-session validation (SPEC §7.3, §12.1.3–12.1.4) ─

  it('fails with session_not_found before any task/candidate mutation when --session does not exist', async () => {
    vi.mocked(acquireTrajectoryEvidenceFromDb).mockReturnValueOnce({
      status: 'unavailable',
      reasonCode: 'session_not_found',
      detail: 'session not present in trajectory.db sessions table',
      binding: 'unverified',
    } as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', session: 'missing-session', json: true });

    // cli-1: exactly one JSON object on stdout
    expect(logSpy).toHaveBeenCalledTimes(1);
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(jsonOutput.reason).toBe('session_not_found');
    expect(jsonOutput.nextAction).toBeTruthy();
    // PRI-783: the next action must not recommend retrying the exact path
    // that just failed (`pd pain record --session`).
    expect(jsonOutput.nextAction).not.toMatch(/pd pain record --session/);
    // cli-2/cli-5: execution stopped — no service mutation, exit 1
    expect(lastRecordPainInput).toBeNull();
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('fails before any mutation on session_not_found even when process.exit is stubbed to a no-op', async () => {
    vi.mocked(acquireTrajectoryEvidenceFromDb).mockReturnValueOnce({
      status: 'unavailable',
      reasonCode: 'session_not_found',
      detail: 'session not present',
      binding: 'unverified',
    } as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', session: 'missing-session', json: true });

    // cli-2: with process.exit stubbed, control flow must still stop —
    // recordPain was never invoked and stdout carries exactly one object.
    expect(lastRecordPainInput).toBeNull();
    expect(logSpy).toHaveBeenCalledTimes(1);
    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('degrades to a bound, honest empty-evidence submission on empty_trajectory (PRI-783: a verified session must not be refused)', async () => {
    // SPEC §8.2: binding failure and evidence failure are separate axes — a
    // real session with no usable evidence rows is bound + unavailable
    // (row 4, degrade), not unbound (row 5, refuse). PRI-783 Owner
    // directive: a correct current session id is sufficient; empty evidence
    // must not hard-refuse the report.
    vi.mocked(acquireTrajectoryEvidenceFromDb).mockReturnValueOnce({
      status: 'unavailable',
      reasonCode: 'empty_trajectory',
      detail: 'session exists but no usable evidence',
      binding: 'verified',
    } as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', session: 'quiet-session', json: true });

    // Bound correlation with honest empty evidence — nothing fabricated.
    expect(lastRecordPainInput).not.toBeNull();
    expect(lastRecordPainInput!.sessionId).toBe('quiet-session');
    expect(lastRecordPainInput!.hostKind).toBe('openclaw');
    expect(lastRecordPainInput!.evidence).toEqual([]);
    expect(lastRecordPainInput!.painIngress.correlation.status).toBe('bound');
    expect(lastRecordPainInput!.painIngress.evidenceClass).toEqual({
      status: 'unavailable',
      reason: 'empty_trajectory',
    });
    // Degradation is disclosed, and the report is NOT refused.
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('succeeded');
    expect(String(jsonOutput.warning ?? '')).toMatch(/empty_trajectory/);
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('degrades on evidence_read_failed when the binding was verified (tables unreadable after the sessions check)', async () => {
    // SPEC §8.2 note: a real session with an unreadable trajectory is
    // bound + unavailable — the sessions row was found, only the evidence
    // read failed.
    vi.mocked(acquireTrajectoryEvidenceFromDb).mockReturnValueOnce({
      status: 'unavailable',
      reasonCode: 'evidence_read_failed',
      detail: 'trajectory_tables_unreadable',
      binding: 'verified',
    } as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', session: 'sess-x', json: true });

    expect(lastRecordPainInput).not.toBeNull();
    expect(lastRecordPainInput!.sessionId).toBe('sess-x');
    expect(lastRecordPainInput!.evidence).toEqual([]);
    expect(lastRecordPainInput!.painIngress.correlation.status).toBe('bound');
    expect(lastRecordPainInput!.painIngress.evidenceClass).toEqual({
      status: 'unavailable',
      reason: 'evidence_read_failed',
    });
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('succeeded');
    expect(String(jsonOutput.warning ?? '')).toMatch(/evidence_read_failed/);
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it.each([
    ['trajectory_unavailable', 'no trajectory.db at workspace .state'],
    ['evidence_read_failed', 'trajectory_db_unreadable: file is not a database'],
  ] as const)('refuses %s when the binding is UNVERIFIED (PRI-783 review P1: no verified session, no bound claim)', async (reasonCode, detail) => {
    // PRI-783 review P1: when trajectory.db is missing or unopenable the id
    // could not be verified. Claiming bound here would let the observability
    // writer persist the unverified id into a freshly created trajectory.db —
    // a self-proving loop. It must refuse instead.
    vi.mocked(acquireTrajectoryEvidenceFromDb).mockReturnValueOnce({
      status: 'unavailable',
      reasonCode,
      detail,
      binding: 'unverified',
    } as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', session: 'sess-x', json: true });

    // Refused before any mutation, with honest next guidance.
    expect(lastRecordPainInput).toBeNull();
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(jsonOutput.reason).toBe(reasonCode);
    expect(jsonOutput.nextAction).not.toMatch(/pd pain record --session/);
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // ── PRI-642 Scope A (SPEC §12.1.6): generated-but-unadmitted candidates must
  // not be reported as completed internalization. ─────────────────────────────

  it('warns that no candidate was admitted/internalized when all candidates are gated', async () => {
    mockRecordPainResult = {
      ...SUCCEEDED_RESULT,
      candidateIds: ['c1', 'c2', 'c3', 'c4'],
      ledgerEntryIds: [],
      admissionResults: [
        { candidateId: 'c1', recommendationKind: 'prompt', admission: { decision: 'needs_evidence', reason: 'confidence_below_threshold:0.45<0.50', nextAction: 'add evidence', evidenceStatus: 'host_context_bound' } },
        { candidateId: 'c2', recommendationKind: 'prompt', admission: { decision: 'deferred', reason: 'recommendation_kind_defer_not_actionable', nextAction: 'none', evidenceStatus: 'host_context_bound' } },
        { candidateId: 'c3', recommendationKind: 'prompt', admission: { decision: 'needs_evidence', reason: 'input_evidence_empty', nextAction: 'add evidence', evidenceStatus: 'host_context_bound' } },
        { candidateId: 'c4', recommendationKind: 'prompt', admission: { decision: 'needs_evidence', reason: 'confidence_below_threshold:0.45<0.50', nextAction: 'add evidence', evidenceStatus: 'host_context_bound' } },
      ],
    } as PainToPrincipleOutput;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain', json: true });

    const allOutput = logSpy.mock.calls.map(c => c.join(' ')).join(' ');
    // Explicit admission summary; must not read as completed internalization.
    expect(allOutput).toMatch(/0 (?:of|\/) 4|admitted.*0|0.*admitted/i);
    const jsonOutput = JSON.parse(logSpy.mock.calls.at(-1)![0] ?? '{}');
    const jsonStr = JSON.stringify(jsonOutput);
    expect(jsonStr).toMatch(/no candidate was admitted|admitted:\s*0/i);

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // ── Bug-P fix: reason length validation ──────────────────────────────────

  // RL-01: reason length within limit processes normally
  it('RL-01: accepts reason with length ≤ 500 (boundary)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    const reason500 = 'a'.repeat(500);
    await handlePainRecord({ reason: reason500, json: true });

    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(logSpy).toHaveBeenCalled();

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // RL-02: reason length over limit exits 1 with error message
  it('RL-02: exits 1 when reason length > 500', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    const reason501 = 'a'.repeat(501);
    await handlePainRecord({ reason: reason501 });

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('must be at most 500 characters'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('got 501'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Next action'));
    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // RL-03: short reason processes normally (smoke test)
  it('RL-03: accepts short reason without error', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'short reason', json: true });

    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(logSpy).toHaveBeenCalled();

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // RL-04: CodeRabbit review fix — --json mode emits structured JSON (cli-1, cli-2, cli-5)
  it('RL-04: --json mode emits structured JSON on reason_too_long and stops execution', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    const reason501 = 'a'.repeat(501);
    await handlePainRecord({ reason: reason501, json: true });

    // cli-1: exactly one JSON object on stdout
    expect(logSpy).toHaveBeenCalledTimes(1);
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(jsonOutput.reason).toBe('reason_too_long');
    expect(jsonOutput.message).toContain('must be at most 500 characters');
    expect(jsonOutput.message).toContain('got 501');
    expect(jsonOutput.nextAction).toContain('Shorten the reason text');

    // cli-2: execution stopped — recordPain must NOT have been called
    expect(lastRecordPainInput).toBeNull();

    // cli-5: failure path exits 1
    expect(exitSpy).toHaveBeenCalledWith(1);

    // No text leaked to stderr
    expect(errorSpy).not.toHaveBeenCalled();

    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // Preserve the next action from the canonical resolver rather than re-reading a legacy policy.
  it('reports baseUrl as missing configuration for a non-builtin provider', async () => {
    mockRecordPainResult = makeFailedResult({
      failureCategory: 'config_missing' as FailureCategory,
      message: 'provider not in builtin catalog',
    });
    const { isRuntimeConfigError } = await import('@principles/core/runtime');
    const { resolveRuntimeFromPdConfig } = await import('../../src/services/resolve-runtime-from-pd-config.js');
    vi.mocked(isRuntimeConfigError).mockReturnValueOnce(true);
    vi.mocked(resolveRuntimeFromPdConfig).mockReturnValueOnce({ result: {
      ok: false,
      reason: 'config_malformed',
      message: 'custom provider requires baseUrl',
      nextAction: 'Set baseUrl in .pd/config.yaml runtimeProfiles',
    } } as ReturnType<typeof resolveRuntimeFromPdConfig>);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({ reason: 'test pain' });

    const printed = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('custom provider requires baseUrl');
    expect(printed).toContain('Set baseUrl in .pd/config.yaml runtimeProfiles');
    expect(resolveRuntimeFromPdConfig).toHaveBeenCalledWith('/tmp/fake-workspace');
    expect(exitSpy).toHaveBeenCalledWith(1);

    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

// ── PRI-941 Option A — Codex authorized tool-failure evidence consumption ───

describe('PRI-941 Option A — --host codex consumes authorized tool_calls failure evidence', () => {
  it('T1: failure rows available → pain carries real evidence and ingress is available', async () => {
    vi.mocked(acquireCodexToolFailureEvidenceFromDb).mockReturnValueOnce({
      status: 'available',
      entries: [
        { sourceRef: 'tool_call_failure:2026-10-06T00:00:04Z', note: 'Tool write_file failed: EACCES (exitCode: 1) | permission denied' },
      ],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({
      reason: 'codex mistake',
      session: 'codex-root-sess',
      host: 'codex',
      rolloutId: 'rollout-abc',
      hostTurnId: 'turn-7',
      json: true,
    });

    expect(exitSpy).not.toHaveBeenCalledWith(1);
    // The evidence rides into recordPain — this is what makes the admission
    // gate inputEvidenceCount > 0 (bridge derives it from evidence.length).
    expect(lastRecordPainInput).toBeTruthy();
    expect(lastRecordPainInput!.evidence).toEqual([
      { kind: 'behavior_trace', sourceRef: 'tool_call_failure:2026-10-06T00:00:04Z', note: 'Tool write_file failed: EACCES (exitCode: 1) | permission denied' },
    ]);
    expect(lastRecordPainInput!.painIngress.evidenceClass).toMatchObject({ status: 'available' });
    expect(lastRecordPainInput!.painIngress.correlation).toMatchObject({ hostKind: 'codex', status: 'bound' });

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('T2: zero failure rows → the honest unavailable degradation is preserved (reason empty_trajectory)', async () => {
    // default mock: { status:'unavailable', reasonCode:'empty_trajectory', ... }
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({
      reason: 'codex mistake',
      session: 'codex-root-sess',
      host: 'codex',
      rolloutId: 'rollout-abc',
      hostTurnId: 'turn-7',
      json: true,
    });

    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(lastRecordPainInput).toBeTruthy();
    // Degraded-but-honest: submitted with real lineage and empty evidence —
    // never fabricated placeholders, never a refusal (PRI-783 directive).
    expect(lastRecordPainInput!.evidence).toEqual([]);
    expect(lastRecordPainInput!.painIngress.evidenceClass).toEqual({
      status: 'unavailable',
      reason: 'empty_trajectory',
    });

    logSpy.mockRestore();
    warnSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('T4: consent not_present (no consent file anywhere) → identical behavior, zero ingestion surface', async () => {
    // The test env has no codex-ingestion-consent.json and no ingestion flag —
    // the record must behave exactly as above and the module must not touch
    // any ingestion/consent machinery (source-level guard: T4-guard).
    vi.mocked(acquireCodexToolFailureEvidenceFromDb).mockReturnValueOnce({
      status: 'available',
      entries: [{ sourceRef: 'tool_call_failure:2026-10-06T00:00:09Z', note: 'Tool bash failed: EACCES (exitCode: 1)' }],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({
      reason: 'codex mistake',
      session: 'codex-root-sess',
      host: 'codex',
      rolloutId: 'rollout-abc',
      hostTurnId: 'turn-7',
      json: true,
    });

    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(lastRecordPainInput!.painIngress.evidenceClass).toMatchObject({ status: 'available' });
    // Consent state never appears in the ingress decision — Option A consumes
    // the PRI-624 tool surface, which sits OUTSIDE the G2A consent scope.
    expect(JSON.stringify(lastRecordPainInput!.painIngress)).not.toContain('consent');
    expect(JSON.stringify(lastRecordPainInput!.painIngress)).not.toContain('ingestion');

    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('review F1 regression: a codex refuse (logical-key lineage mismatch) keeps its faithful reason even when the acquisition is unavailable', async () => {
    // Default mock: acquisition unavailable (empty_trajectory). The custom
    // --logical-key does not embed the rollout id → the evaluator refuses on
    // lineage_mismatch. The refuse output must carry the FAITHFUL reason —
    // before the fix, acquisitionReason backfill hijacked it with
    // trajectory wording and a contradictory nextAction.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = mockProcessExit();

    await handlePainRecord({
      reason: 'codex mistake',
      session: 'codex-root-sess',
      host: 'codex',
      rolloutId: 'rollout-abc',
      hostTurnId: 'turn-7',
      logicalKey: 'custom-key-not-embedding-rollout',
      json: true,
    });

    expect(lastRecordPainInput).toBeNull();
    const jsonOutput = JSON.parse(logSpy.mock.calls[0][0]);
    expect(jsonOutput.status).toBe('failed');
    expect(jsonOutput.reason).toBe('lineage_mismatch');
    expect(String(jsonOutput.message)).toMatch(/lineage/i);
    expect(jsonOutput.nextAction).not.toContain('trajectory_unavailable');
    expect(exitSpy).toHaveBeenCalledWith(1);

    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });
});
});
