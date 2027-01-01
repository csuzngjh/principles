/**
 * pd health --host codex command tests — §15 health surface (Slice D).
 *
 * Module-boundary mock style (the handler is a read-model aggregator): every
 * collaborator is mocked, the handler logic (§15 ready conjunction, consent
 * states, blockers, exit codes) is exercised for real.
 *
 * Covers:
 * - cli-1: --json outputs exactly one parseable JSON object.
 * - §15 ready conjunction: full green ⇒ ready + exit 0.
 * - "unknown is not healthy": a degraded section ⇒ not ready + blocker.
 * - consent: flag_on_without_consent blocker; stale disclosure; decline.
 * - admissions without task ⇒ blocker with `pd codex reconcile` nextAction.
 * - hooks trust untrusted ⇒ blocker + exit 1.
 * - worker mode manual_action_required/degraded ⇒ not ready.
 * - per-rollout lag detection from checkpoint + transcript stat.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockResolveNearestPdWorkspace,
  mockLoadPdConfigForPlugin,
  mockComputeFeatureFlagsFromConfig,
  mockIsFeatureEnabled,
  mockReadCodexIngestionConsent,
  mockDeriveConsentState,
  mockListGovernanceCheckpoints,
  mockReadObservationStats,
  mockReadAdmissionCounts,
  mockComputeWorkerMode,
  mockLocateTranscript,
  mockGetInstallLayoutPaths,
  mockParseInstallManifest,
  mockExistsSync,
  mockReadFileSync,
  mockStatSync,
  mockHomedir,
  mockRequireResolve,
  mockConsoleLog,
  mockConsoleWarn,
  mockReadDegradedEnforcement,
} = vi.hoisted(() => ({
  mockResolveNearestPdWorkspace: vi.fn(),
  mockLoadPdConfigForPlugin: vi.fn(),
  mockComputeFeatureFlagsFromConfig: vi.fn(),
  mockIsFeatureEnabled: vi.fn(),
  mockReadCodexIngestionConsent: vi.fn(),
  mockDeriveConsentState: vi.fn(),
  mockListGovernanceCheckpoints: vi.fn(),
  mockReadObservationStats: vi.fn(),
  mockReadAdmissionCounts: vi.fn(),
  mockComputeWorkerMode: vi.fn(),
  mockLocateTranscript: vi.fn(),
  mockGetInstallLayoutPaths: vi.fn(),
  mockParseInstallManifest: vi.fn(),
  mockExistsSync: vi.fn(),
  mockReadFileSync: vi.fn(),
  mockStatSync: vi.fn(),
  mockHomedir: vi.fn(),
  mockRequireResolve: vi.fn(),
  mockConsoleLog: vi.fn(),
  mockConsoleWarn: vi.fn(),
  mockReadDegradedEnforcement: vi.fn(),
}));

vi.mock('@principles/host-runtime', () => ({
  loadPdConfigForPlugin: mockLoadPdConfigForPlugin,
  resolveNearestPdWorkspace: mockResolveNearestPdWorkspace,
  readCodexIngestionConsent: mockReadCodexIngestionConsent,
  deriveCodexIngestionConsentState: mockDeriveConsentState,
  listGovernanceCheckpoints: mockListGovernanceCheckpoints,
  readGovernanceObservationStats: mockReadObservationStats,
  readGovernanceAdmissionCounts: mockReadAdmissionCounts,
  CODEX_INGESTION_DISCLOSURE_VERSION: 'g2a-2026-08-28',
  readDegradedEnforcement: mockReadDegradedEnforcement,
}));

vi.mock('@principles/codex-adapter', () => ({
  computeCodexWorkerStatusMode: mockComputeWorkerMode,
  locateCodexTranscriptByRolloutIdentity: mockLocateTranscript,
  CODEX_INGESTION_MIN_VERSION: '0.148.0',
  CODEX_INGESTION_VERIFIED_VERSION: '0.150.1',
  // PRI-1061: health-codex lazily imports the adapter and injects the
  // classifier into assessCodexInstall; the install layer is separately
  // mocked below, so a benign stub keeps this suite focused.
  classifyCodexVersion: () => ({ status: 'supported' }),
}));

// PRI-953: the install/version layer is unit-tested against real temp dirs in
// health-codex-install.test.ts; this report-level suite pins a benign install
// so the §15 conjunction tests stay focused on their own blockers.
vi.mock('../../src/commands/codex-plugin-content-hash.js', () => ({
  readInstalledCodexPluginContentHash: () => ({ ok: true, hash: `sha256:${'b'.repeat(64)}` }),
}));

const cli = vi.hoisted(() => ({ version: '0.164.0', probe: false, exec: vi.fn() }));
vi.mock('node:child_process', () => ({ execFileSync: cli.exec }));
vi.mock('../../src/commands/health-codex-install.js', () => ({
  assessCodexInstall: vi.fn((_env: unknown, _home: unknown, deps: { probeCli?: () => string | null }) => ({
    ok: true,
    installMode: 'INSTALLED_AND_MATCHED',
    pluginDataAdapterVersion: '0.5.3',
    marketplacePinAdapterVersion: '0.5.3',
    staleInstall: false,
    canonicalAdapterVersion: '0.5.3',
    currentCliVersion: cli.probe ? deps.probeCli?.() : cli.version,
    currentCliVersionSource: 'codex_version_probe',
    lastRolloutCliVersion: '0.150.1',
    cliStatus: 'supported',
    cliStatusSource: 'current_cli',
  })),
  CODEX_INSTALL_NEXT_ACTIONS: {
    staleInstall: 'refresh plugin + re-run $pd-control setup',
    missingRuntime: 're-run $pd-control setup',
    pinUnavailable: 're-add plugin + re-run $pd-control setup',
    versionUnreadable: 'reinstall plugin + re-run $pd-control setup',
    unverifiedCli: 'update PD',
  },
}));

vi.mock('@principles/install-layout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/install-layout')>()),
  getInstallLayoutPaths: mockGetInstallLayoutPaths,
  parseInstallManifest: mockParseInstallManifest,
}));

vi.mock('@principles/core/runtime', () => ({
  SqliteConnection: class {},
  SqliteTaskStore: class {
    listTasks = vi.fn().mockResolvedValue([]);
  },
  computeFeatureFlagsFromConfig: mockComputeFeatureFlagsFromConfig,
  isFeatureEnabled: mockIsFeatureEnabled,
}));

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: vi.fn().mockReturnValue('/fake/workspace'),
}));

vi.mock('fs', () => ({
  existsSync: mockExistsSync,
  readFileSync: mockReadFileSync,
  statSync: mockStatSync,
}));

vi.mock('os', () => ({
  default: { homedir: mockHomedir, userInfo: vi.fn().mockReturnValue({ username: 'tester' }) },
  homedir: mockHomedir,
  userInfo: vi.fn().mockReturnValue({ username: 'tester' }),
}));

vi.mock('module', () => ({
  createRequire: () => ({ resolve: mockRequireResolve }),
}));

import { handleHealthCodex } from '../../src/commands/health-codex.js';

function flagMap(): Record<string, { enabled: boolean }> {
  return {
    'host.codex': { enabled: true },
  };
}

function grantedConsentRecord(): Record<string, unknown> {
  return { decision: 'granted', disclosureVersion: 'g2a-2026-08-28', decidedAt: '2026-09-06T00:00:00.000Z', decidedVia: 'pd_codex_setup', schemaVersion: '1' };
}

function greenSetup(): void {
  mockResolveNearestPdWorkspace.mockReturnValue({ ok: true, workspaceDir: '/fake/workspace', configPath: '/fake/workspace/.pd/config.yaml', source: 'nearest' });
  mockLoadPdConfigForPlugin.mockReturnValue({ ok: true, source: 'user_config', effective: {}, configPath: '/fake/workspace/.pd/config.yaml', warnings: [], errors: [] });
  mockComputeFeatureFlagsFromConfig.mockReturnValue({ flags: flagMap() });
  mockIsFeatureEnabled.mockImplementation((_flags: unknown, id: string) => (flagMap())[id]?.enabled ?? false);
  mockReadCodexIngestionConsent.mockReturnValue({ ok: true, existed: true, record: grantedConsentRecord() });
  mockDeriveConsentState.mockReturnValue('granted');
  mockListGovernanceCheckpoints.mockReturnValue({ ok: true, checkpoints: [] });
  mockReadObservationStats.mockReturnValue({ ok: true, stats: { operational: 3, promoted: 1, quarantined: 0, terminalOther: 0, nextExpiryAt: '2026-09-07T00:00:00.000Z', lastObservationAt: '2026-09-06T00:00:00.000Z' } });
  mockReadAdmissionCounts.mockReturnValue({ ok: true, counts: { admitted: 1, admittedWithoutTask: 0, pendingTails: 0, staleTails: 0, completedTails: 1, lastAdmissionAt: '2026-09-06T00:00:00.000Z', awaitingEvidence: 0, awaitingEvidenceOldestAt: null, awaitingEvidenceNextCheckAt: null, awaitingEvidenceByHost: { openclaw: 0, codex: 0, workbuddy: 0 }, evidenceWaitExpiredLast7d: 0, evidenceWaitExpiredLast7dByHost: { openclaw: 0, codex: 0, workbuddy: 0 } } });
  mockComputeWorkerMode.mockReturnValue({ mode: 'ready' });
  mockLocateTranscript.mockReturnValue({ ok: false, reason: 'not_found' });
  mockGetInstallLayoutPaths.mockReturnValue({ manifest: '/fake/manifest.json' });
  mockParseInstallManifest.mockReturnValue({ manifest: { workspaces: ['/fake/workspace'] } });
  // Green hooks environment: ~/.codex exists with all five plugin review records.
  // NOTE: the handler joins paths with the REAL path module, so on Windows
  // the separators are backslashes — match by suffix, never full equality.
  mockHomedir.mockReturnValue('/fake/home');
  mockExistsSync.mockImplementation((candidate: string | Buffer) => {
    const value = String(candidate);
    return value.endsWith('.codex') || value.endsWith('config.toml');
  });
  mockRequireResolve.mockImplementation((name: string) => `/fake/node_modules/${name}/package.json`);
  mockReadFileSync.mockImplementation((candidate: string | Buffer) => {
    const value = String(candidate);
    if (value.endsWith('config.toml')) return ['session_start', 'user_prompt_submit', 'pre_tool_use', 'post_tool_use', 'stop']
      .map(event => `[hooks.state.'principles-disciple@principles:hooks/hooks.json:${event}:0:0']\ntrusted_hash = "sha256:${'a'.repeat(64)}"\ntrusted_content_hash = "sha256:${'b'.repeat(64)}"`).join('\n');
    if (value.includes('package.json')) return JSON.stringify({ version: '0.1.0' });
    return '';
  });
  mockStatSync.mockReturnValue({ size: 0 });
  // PRI-1210: default green environment has no degraded-enforcement marker.
  mockReadDegradedEnforcement.mockReturnValue({ state: 'healthy', markerPath: '/fake/home/.pd/enforcement-health/degraded-x.json' });
}

async function runJson(): Promise<Record<string, unknown>> {
  await handleHealthCodex({ json: true });
  expect(mockConsoleLog).toHaveBeenCalledTimes(1);
  return JSON.parse(mockConsoleLog.mock.calls[0]?.[0] as string) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  greenSetup();
  vi.spyOn(console, 'log').mockImplementation(mockConsoleLog);
  vi.spyOn(console, 'warn').mockImplementation(mockConsoleWarn);
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('pd health --host codex — §15 ready semantics', () => {
  it('runs the installed Codex version probe without opening a Windows console', async () => {
    cli.probe = true;
    cli.exec.mockReturnValue('codex-cli 0.164.0\n');
    try {
      await runJson();
      expect(cli.exec).toHaveBeenCalledWith('codex', ['--version'], expect.objectContaining({
        windowsHide: true, timeout: 2000, encoding: 'utf8',
      }));
    } finally { cli.probe = false; }
  });

  it('cli-1 + full green ⇒ ready true, exit 0, one JSON object with §15 fields', async () => {
    const report = await runJson();
    expect(report.ready, JSON.stringify(report.readyBlockers)).toBe(true);
    expect(report.readyBlockers).toHaveLength(0);
    expect(report.hooksTrust).toMatchObject({ detectable: true, trusted: true, reviewRecorded: true });
    expect(report.host).toBe('codex');
    expect(report.codexIngestionMinVersion).toBe('0.148.0');
    // PRI-1071 Gate 4: the shared MCP diagnostics ride along with every report.
    expect((report.mcp as { host: string }).host).toBe('codex');
    expect(typeof (report.mcp as { status: string }).status).toBe('string');
    expect((report.consent as { state: string }).state).toBe('granted');
    expect((report.workspaceInit as { initialized: boolean }).initialized).toBe(true);
    expect((report.observations as { operational: number }).operational).toBe(3);
    expect((report.diagnosticianTasks as { pending: number }).pending).toBe(0);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('recorded degraded enforcement ⇒ not ready, blocker and exit 1 (PRI-1210)', async () => {
    mockReadDegradedEnforcement.mockReturnValue({
      state: 'degraded',
      markerPath: '/fake/home/.pd/enforcement-health/degraded-x.json',
      reason: 'activation_db_not_found',
      firstSeenAt: '2026-09-23T00:00:00.000Z',
      lastSeenAt: '2026-09-23T01:00:00.000Z',
      occurrences: 1,
      nextAction: 'Inspect the marker file and the workspace governance store.',
    });
    const report = await runJson();
    expect(report.ready).toBe(false);
    expect((report.readyBlockers as string[]).some((blocker) => blocker.startsWith('enforcement'))).toBe(true);
    expect((report.enforcement as { state: string }).state).toBe('degraded');
    expect((report.enforcement as { reason: string }).reason).toBe('activation_db_not_found');
    // Wiring (EP-02): the codex report reads the marker for the REPORTED workspace.
    expect(mockReadDegradedEnforcement).toHaveBeenCalledWith(report.workspace);
    expect(process.exitCode).toBe(1);
  });

  it('unreadable enforcement marker ⇒ unknown, never healthy (§15)', async () => {
    mockReadDegradedEnforcement.mockReturnValue({
      state: 'unknown',
      markerPath: '/fake/home/.pd/enforcement-health/degraded-x.json',
      unreadableReason: 'marker_shape_invalid',
      nextAction: 'Inspect the marker file.',
    });
    const report = await runJson();
    expect(report.ready).toBe(false);
    const blocker = (report.readyBlockers as string[]).find((entry) => entry.startsWith('enforcement'));
    expect(blocker).toContain('unknown');
    expect((report.enforcement as { unreadableReason: string }).unreadableReason).toBe('marker_shape_invalid');
    expect(process.exitCode).toBe(1);
  });

  it.each(['[features]\nhooks = true', '[other]\nhooks = true', '[features]\nother_hooks = true',
    `[hooks.state.'/elsewhere/hooks.json:stop:0:0']\ntrusted_hash = "sha256:${'a'.repeat(64)}"`])(
    'does not mistake %s for reviewed PD hooks', async config => {
      mockReadFileSync.mockImplementation((file: string | Buffer) => String(file).endsWith('config.toml') ? config : '');
      const report = await runJson();
      expect(report.hooksTrust).toMatchObject({ detectable: false, reason: 'hooks_review_incomplete' });
      expect(report.ready).toBe(false);
      expect(process.exitCode).toBe(1);
    },
  );

  it.each(['[features]\ncodex_hooks = false', '[features] # global settings\nhooks = false'])(
    'does not let historic review records override disabled hooks: %s', async featureConfig => {
      const previousRead = mockReadFileSync.getMockImplementation()!;
      mockReadFileSync.mockImplementation((file: string | Buffer) => {
        const value = previousRead(file);
        return String(file).endsWith('config.toml') ? featureConfig + '\n' + value : value;
      });
      const report = await runJson();
      expect(report.hooksTrust).toMatchObject({ detectable: true, trusted: false, reason: 'hooks_disabled' });
      expect(report.ready).toBe(false);
      expect(process.exitCode).toBe(1);
    },
  );

  it.each(['0.148.0', '0.163.0', '0.164.0'])('checks command-only review on %s', async version => {
    const read = mockReadFileSync.getMockImplementation()!;
    mockReadFileSync.mockImplementation(file => String(file).endsWith('config.toml')
      ? String(read(file)).replace(/^trusted_content_hash.*$/gm, '')
      : read(file));
    cli.version = version;
    try {
      const report = await runJson();
      const older = version !== '0.164.0';
      expect(report.ready).toBe(older);
      expect(report.hooksTrust).toMatchObject({ reviewRecorded: older });
      if (older) expect(report.hooksTrust).not.toHaveProperty('nextAction');
    } finally {
      cli.version = '0.164.0';
    }
  });

  it('requires a content hash for every hook from 0.164.0', async () => {
    const read = mockReadFileSync.getMockImplementation()!;
    mockReadFileSync.mockImplementation(file => String(file).endsWith('config.toml')
      ? String(read(file)).replace(/^trusted_content_hash.*$/m, '')
      : read(file));
    const report = await runJson();
    expect(report.hooksTrust).toMatchObject({ reviewRecorded: false, reason: 'hooks_content_hash_missing' });
    expect(report.ready).toBe(false);
  });

  it('changed plugin contents ⇒ not ready and asks the Owner to trust hooks again', async () => {
    const previousRead = mockReadFileSync.getMockImplementation()!;
    mockReadFileSync.mockImplementation((file: string | Buffer) => {
      const value = previousRead(file);
      return String(file).endsWith('config.toml')
        ? String(value).replaceAll(`sha256:${'b'.repeat(64)}`, `sha256:${'c'.repeat(64)}`)
        : value;
    });
    const report = await runJson();
    expect(report.hooksTrust).toMatchObject({ trusted: false, reviewRecorded: false, reason: 'hooks_content_changed' });
    expect(String((report.hooksTrust as { nextAction?: string }).nextAction)).toContain('/hooks');
    expect(report.ready).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it('untrusted hooks ⇒ not ready with blocker and exit 1', async () => {
    mockExistsSync.mockImplementation((candidate: string | Buffer) => String(candidate).endsWith('config.toml') || String(candidate).endsWith('.codex'));
    mockReadFileSync.mockImplementation((candidate: string | Buffer) => (String(candidate).endsWith('config.toml') ? '[features]\nhooks = false\n' : ''));
    const report = await runJson();
    expect(report.hooksTrust).toMatchObject({ trusted: false, reason: 'hooks_disabled' });
    expect(report.ready).toBe(false);
    expect((report.readyBlockers as string[]).some((blocker) => blocker.startsWith('hooks_trust'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('degraded admission counts ⇒ unknown is not healthy (§15)', async () => {
    mockReadAdmissionCounts.mockReturnValue({ ok: false, reason: 'governance_admission_counts_unavailable', nextAction: 'inspect trajectory.db' });
    const report = await runJson();
    expect(report.ready).toBe(false);
    expect((report.readyBlockers as string[]).some((blocker) => blocker.startsWith('admissions'))).toBe(true);
    expect((report.admissions as { reason: string }).reason).toBe('governance_admission_counts_unavailable');
  });

  it('admitted pains without task ⇒ blocker recommending reconcile', async () => {
    mockReadAdmissionCounts.mockReturnValue({ ok: true, counts: { admitted: 2, admittedWithoutTask: 1, pendingTails: 0, staleTails: 0, completedTails: 0, lastAdmissionAt: null } });
    const report = await runJson();
    expect(report.ready).toBe(false);
    const blocker = (report.readyBlockers as string[]).find((entry) => entry.startsWith('admissions'));
    expect(blocker).toContain('reconcile');
  });

  it('worker degraded ⇒ not ready', async () => {    mockComputeWorkerMode.mockReturnValue({ mode: 'degraded', reason: 'workspace_missing', nextAction: 'restore the workspace' });
    const report = await runJson();
    expect(report.ready).toBe(false);
    expect((report.worker as { mode: string }).mode).toBe('degraded');
  });

  it('no Companion worker ⇒ manual_action_required, never ready (no automatic closure)', async () => {
    mockParseInstallManifest.mockReturnValue({ manifest: { workspaces: [] } });
    mockComputeWorkerMode.mockReturnValue({ mode: 'manual_action_required', reason: 'workspace_not_in_install_manifest' });
    const report = await runJson();
    expect((report.worker as { mode: string }).mode).toBe('manual_action_required');
    expect(report.ready).toBe(false);
  });

  it('diagnostician needs_human_review tasks ⇒ not ready with review blocker', async () => {
    // Override the task store default via the mocked class instance.
    const coreModule = (await vi.importMock('@principles/core/runtime')) as { SqliteTaskStore: new () => { listTasks: (filter: { status: string }) => Promise<unknown[]> } };
    const original = coreModule.SqliteTaskStore;
    class FakeStore {
      listTasks(filter: { status: string }): Promise<unknown[]> {
        return Promise.resolve(filter.status === 'needs_human_review' ? [{ id: 't1' }] : []);
      }
    }
    vi.doMock('@principles/core/runtime', () => ({ SqliteConnection: class {}, SqliteTaskStore: FakeStore, computeFeatureFlagsFromConfig: mockComputeFeatureFlagsFromConfig, isFeatureEnabled: mockIsFeatureEnabled }));
    void original;
    vi.resetModules();
    const { handleHealthCodex: freshHandler } = await import('../../src/commands/health-codex.js');
    await freshHandler({ json: true });
    const output = mockConsoleLog.mock.calls[mockConsoleLog.mock.calls.length - 1]?.[0] as string;
    const report = JSON.parse(output) as { ready: boolean; readyBlockers: string[] };
    expect(report.ready).toBe(false);
    expect(report.readyBlockers.some((blocker) => blocker.includes('human review'))).toBe(true);
    process.exitCode = undefined;
  });
});

describe('pd health --host codex — consent surface (no captured text)', () => {
  it('flag on without consent record ⇒ governance blocker with setup nextAction', async () => {
    mockReadCodexIngestionConsent.mockReturnValue({ ok: true, existed: false, record: null });
    mockDeriveConsentState.mockReturnValue('flag_on_without_grant');
    const report = await runJson();
    const consent = report.consent as { state: string; nextAction?: string };
    expect(consent.state).toBe('flag_on_without_grant');
    expect(consent.nextAction).toContain('pd codex setup');
    expect(report.ready).toBe(false);
  });

  it('declined consent with host.codex off does not block readiness on consent', async () => {
    mockIsFeatureEnabled.mockReturnValue(false);
    mockReadCodexIngestionConsent.mockReturnValue({ ok: true, existed: true, record: { ...grantedConsentRecord(), decision: 'revoked' } });
    mockDeriveConsentState.mockReturnValue('revoked');
    const report = await runJson();
    expect((report.consent as { state: string }).state).toBe('revoked');
    expect((report.readyBlockers as string[]).some((blocker) => blocker.startsWith('consent'))).toBe(false);
  });

  it('stale disclosure version is surfaced as re-consent nextAction', async () => {
    mockReadCodexIngestionConsent.mockReturnValue({ ok: true, existed: true, record: { ...grantedConsentRecord(), disclosureVersion: 'g2a-2020-01-01' } });
    const report = await runJson();
    expect((report.consent as { disclosureStale: boolean }).disclosureStale).toBe(true);
  });
});

describe('pd health --host codex — per-rollout lag', () => {
  it('checkpoint lag over zero ⇒ rollout blocker with byte lag', async () => {
    mockListGovernanceCheckpoints.mockReturnValue({
      ok: true,
      checkpoints: [{ hostKind: 'codex', rolloutIdentity: 'r-1', byteOffset: 10, lastOrdinal: 1, cliVersion: null, rootSessionId: 'root', incompleteTail: false, lastDegradationReason: null, lastDegradationOrdinal: null, updatedAt: '2026-09-06T00:00:00.000Z' }],
    });
    mockLocateTranscript.mockReturnValue({ ok: true, transcriptPath: '/fake/home/.codex/sessions/r-1.jsonl' });
    mockStatSync.mockReturnValue({ size: 512 });
    const report = await runJson();
    expect(report.ready).toBe(false);
    expect(((report.rollouts as { checkpoints: { lagBytes: number | null }[] }).checkpoints[0]?.lagBytes) ?? -1).toBe(502);
    expect((report.readyBlockers as string[]).some((blocker) => blocker.includes('r-1'))).toBe(true);
  });
});

/**
 * The admissions section of this report is workspace-wide: it serves every
 * host that shares the governance store. A live WorkBuddy correction waiting
 * for its evidence therefore shows up here too, and must say whose it is —
 * and a wait that ran out must be reported apart from the ones still waiting,
 * or its disappearance reads as "resolved".
 */
describe('pd health --host codex — waits for late evidence are attributed and their expiry reported', () => {
  it('the text output names the host of each wait and counts the waits that ran out', async () => {
    mockReadAdmissionCounts.mockReturnValue({
      ok: true,
      counts: {
        admitted: 1, admittedWithoutTask: 0, pendingTails: 0, staleTails: 0, completedTails: 1, lastAdmissionAt: null,
        awaitingEvidence: 2, awaitingEvidenceOldestAt: '2026-12-28T08:00:00.000Z', awaitingEvidenceNextCheckAt: '2026-12-28T12:05:00.000Z',
        awaitingEvidenceByHost: { openclaw: 0, codex: 1, workbuddy: 1 },
        evidenceWaitExpiredLast7d: 3, evidenceWaitExpiredLast7dByHost: { openclaw: 0, codex: 0, workbuddy: 3 },
      },
    });
    await handleHealthCodex({});
    const text = mockConsoleLog.mock.calls.map((call) => String(call[0])).join('\n');
    expect(text).toContain('admissions.awaitingEvidence: 2 (live corrections whose behaviour evidence is not committed yet; openclaw=0 codex=1 workbuddy=1;');
    expect(text).toContain('admissions.evidenceWaitExpiredLast7d: 3 (openclaw=0 codex=0 workbuddy=3;');
    expect(text).toContain('NOT recorded as pain');
  });

  it('the JSON report carries the same host split', async () => {
    mockReadAdmissionCounts.mockReturnValue({
      ok: true,
      counts: {
        admitted: 0, admittedWithoutTask: 0, pendingTails: 0, staleTails: 0, completedTails: 0, lastAdmissionAt: null,
        awaitingEvidence: 1, awaitingEvidenceOldestAt: null, awaitingEvidenceNextCheckAt: null,
        awaitingEvidenceByHost: { openclaw: 0, codex: 0, workbuddy: 1 },
        evidenceWaitExpiredLast7d: 0, evidenceWaitExpiredLast7dByHost: { openclaw: 0, codex: 0, workbuddy: 0 },
      },
    });
    const report = await runJson();
    expect(report.admissions).toMatchObject({
      awaitingEvidenceByHost: { workbuddy: 1 },
      evidenceWaitExpiredLast7d: 0,
    });
  });
});
