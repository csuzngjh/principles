/**
 * PRI-698 Phase 1 — ReleaseManager.apply() orchestration through the
 * installer + transaction journal.
 *
 * Contracts under test (per the PRI-698 Phase 1 instruction):
 * 1. Apply happy path: request → ReleaseManager → Installer → Journal
 *    confirmed — ONE journal file whose identity comes from the TUF-signed
 *    release metadata (releaseId, signed_channel digest, generation = active
 *    generation + 1) and whose chain is planned → downloaded → verified
 *    (ReleaseManager acquisition) → staged → probed → activated → confirmed
 *    (the installer's existing deployment cycle continuing the same file).
 * 2. Installer failure with restore: the installer journals the backup
 *    restore as `rolled_back` and reports failure — ReleaseManager refuses
 *    success and leaves the terminal state untouched (no double append, no
 *    success claim over a restored runtime).
 * 3. Unexpected installer crash without a terminal state: ReleaseManager
 *    closes the transaction with `failed` (rc-7: state freshness — the
 *    journal never ends mid-chain for Phase 3 recovery to reason about).
 * 4. PRI-726: a degraded success — the installer committed the update but its
 *    gateway restart failed — keeps `success` and propagates the installer's
 *    `gatewayNotice` verbatim onto the applied outcome (never regenerated);
 *    a healthy restart leaves the field absent.
 *
 * The installer's `install()` is the deployment boundary and is mocked here
 * with `importOriginal` spread: everything else in the module (notably the
 * real journal writers and the real release-asset preflight the acquisition
 * runs) stays real, so the test exercises a REAL journal file on a REAL
 * signed TUF fixture with a REAL tarball round-trip. The real install()
 * deployment/backup behavior is covered by the existing installer suites.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShadowFixture, disposeShadowFixtures, trackTempDir } from './helpers/shadow-release-fixture.js';
import { pinInstallerSandboxTo, type HomePin } from './helpers/home-sandbox.js';
import { readTransactionJournal } from '../src/update/transaction-journal.js';
import { mergeIntoInstallJson } from '../src/update/install-layout.js';
import { createReleaseAssetManifest } from '../src/update/release-asset-manifest.js';
import { ReleaseManager } from '../src/update/release-manager.js';
import type { ApplyOutcome, ReleaseManagerError } from '../src/update/release-manager.js';
import { journalInstallerTransition, install } from '../src/installer.js';
import type { InstallerJournal, InstallResult } from '../src/installer.js';

vi.mock('../src/installer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/installer.js')>();
  return {
    ...actual,
    install: vi.fn(),
  };
});

const installMock = vi.mocked(install);

let activeHomePin: HomePin | undefined;

afterEach(async () => {
  installMock.mockReset();
  activeHomePin?.restore();
  activeHomePin = undefined;
  await disposeShadowFixtures();
});

const COMPONENTS = ['core', 'host-runtime', 'plugin', 'pd-cli', 'console', 'install-layout', 'pd-mcp-server'] as const;

/**
 * Build a minimal but REAL self-contained release asset and tarball its
 * contents (no wrapping component directory — the Phase 1 artifact
 * convention). The manifest is produced by the real producer helper, so the
 * real preflight verification in the acquisition passes.
 */
function buildReleaseAssetPayload(root: string): Buffer {
  fs.mkdirSync(path.join(root, '_release'), { recursive: true });
  fs.writeFileSync(path.join(root, '_release', 'asset.json'), `${JSON.stringify({
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    nodeAbi: process.versions.modules,
  })}\n`);
  for (const component of COMPONENTS) {
    fs.mkdirSync(path.join(root, component), { recursive: true });
    fs.writeFileSync(path.join(root, component, 'package.json'), `${JSON.stringify({ name: component, version: '1.223.0' })}\n`);
  }
  fs.mkdirSync(path.join(root, 'pd-mcp-server', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pd-mcp-server', 'dist', 'index.js'), 'export {};\n');
  const manifest = createReleaseAssetManifest(root);
  fs.writeFileSync(path.join(root, '_release', 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  // cwd + relative output path: the same Windows-tar discipline as the
  // extraction side (EP-08 / ERR: "Cannot connect to C:").
  execFileSync('tar', ['czf', '../release-asset.tar.gz', '.'], { cwd: root, stdio: 'pipe' });
  return fs.readFileSync(path.join(path.dirname(root), 'release-asset.tar.gz'));
}

function fakeInstallResult(workspaceDir: string, overrides: Partial<InstallResult> = {}): InstallResult {
  return {
    success: true,
    workspaceDir,
    configYamlPath: path.join(workspaceDir, 'config.yaml'),
    templatesCount: 0,
    components: {},
    verification: {},
    enabledChannels: [],
    nextAction: '',
    ...overrides,
  } as unknown as InstallResult;
}

/**
 * An absent OpenClaw declaration resolves only through authorities that
 * PROVE an existing OpenClaw relationship — for these fixtures the
 * installer's own registry record (`install.json` `workspaces`) plus a
 * materialized PD identity marker. pinInstallerSandboxTo also keeps the declaration,
 * secondary-declaration, env and default-dir reads deterministic: a real
 * `~/.openclaw` or `~/clawd` on the dev box must never leak into the verdict.
 */
function adoptCallerAsOpenClawWorkspace(fixture: { pdHome: string }, workspaceDir = fixture.pdHome): void {
  activeHomePin?.restore();
  activeHomePin = pinInstallerSandboxTo(trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-home-'))));
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'config.yaml'), '# fixture PD workspace identity marker\n');
  registerManifestWorkspaces(fixture, [workspaceDir]);
}

/**
 * Write the installer-owned manifest record the way install() itself does:
 * layoutVersion + mode + hosts + the deduped absolute-path workspace set.
 */
function registerManifestWorkspaces(fixture: { pdHome: string }, workspaces: readonly string[]): void {
  mergeIntoInstallJson(path.join(fixture.pdHome, 'install.json'), {
    layoutVersion: 1,
    mode: 'canonical',
    hosts: ['openclaw'],
    workspaces,
  });
}

/** Write a materialized PD workspace dir (identity marker) and return its path. */
function materializePdWorkspace(prefix: string): string {
  const dir = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.writeFileSync(path.join(dir, 'config.yaml'), '# fixture PD workspace identity marker\n');
  return dir;
}

/** Continue the SAME transaction the way the real installer does: staged → … → confirmed. */
function confirmThroughInstaller(journal: InstallerJournal | undefined): void {
  const handle = journal as InstallerJournal;
  journalInstallerTransition(handle, handle.lastState, 'staged', 'test: runtime components installed');
  journalInstallerTransition(handle, handle.lastState, 'probed', 'test: console verified');
  journalInstallerTransition(handle, handle.lastState, 'activated', 'test: host installers completed');
  journalInstallerTransition(handle, handle.lastState, 'confirmed', 'test: backup cleaned up');
}

describe('ReleaseManager.apply — orchestration through installer + journal (PRI-698 Phase 1)', () => {
  it('refuses the ordinary update when the ACTIVE release sits outside the candidate data window (PRI-853)', async () => {
    // The candidate's forward-readable window (1.224.0) EXCLUDES the retained
    // previous release (1.222.0): ordinary update must refuse cleanly —
    // no transaction opened, no install invocation — per SPEC §10.
    const fixture = await createShadowFixture({ dataSchemaForwardReadableFrom: '1.224.0' });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome).toMatchObject({
      kind: 'no_update',
      reason: 'destructive_migration_requires_maintenance',
    });
    if (outcome.kind === 'no_update') {
      expect(outcome.note).toContain('1.224.0');
      // PRI-1153: the refusal must carry an executable next step, not just a
      // note — and it must not promise the nonexistent maintenance workflow.
      expect(outcome.nextAction).toMatch(/back up/i);
      expect(outcome.nextAction).not.toMatch(/official maintenance workflow/i);
    }
    expect(installMock).not.toHaveBeenCalled();
  });

  it('refuses with an executable nextAction when the active release record is unreadable (PRI-1153)', async () => {
    const fixture = await createShadowFixture({});
    fs.rmSync(path.join(fixture.pdHome, 'active.json'));
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome).toMatchObject({ kind: 'no_update', reason: 'install_identity_unverifiable' });
    if (outcome.kind === 'no_update') {
      expect(outcome.nextAction).toMatch(/official installer/i);
    }
    expect(installMock).not.toHaveBeenCalled();
  });

  it('happy path: one journal file, signed identity, full chain planned → … → confirmed', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    installMock.mockImplementation(async (options, payloadDir, _mode, journal) => {
      // The orchestrator hands over a verified payload and a verified journal.
      expect(journal?.lastState).toBe('verified');
      expect(fs.existsSync(path.join(payloadDir, '_release', 'manifest.json'))).toBe(true);
      expect(options.stopGateway).toBe(true);
      // Continue the SAME transaction the way the real installer does.
      journalInstallerTransition(journal as InstallerJournal, (journal as InstallerJournal).lastState, 'staged', 'test: runtime components installed');
      journalInstallerTransition(journal as InstallerJournal, (journal as InstallerJournal).lastState, 'probed', 'test: console verified');
      journalInstallerTransition(journal as InstallerJournal, (journal as InstallerJournal).lastState, 'activated', 'test: host installers completed');
      journalInstallerTransition(journal as InstallerJournal, (journal as InstallerJournal).lastState, 'confirmed', 'test: backup cleaned up');
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(outcome.productVersion).toBe('1.223.0');
    expect(outcome.transactionId).toMatch(/^update-\d+-[0-9a-f]{8}$/);
    expect(installMock).toHaveBeenCalledTimes(1);

    const transitions = readTransactionJournal(outcome.journalPath);
    expect(transitions.map((t) => t.to)).toEqual([
      'planned', 'downloaded', 'verified', 'staged', 'probed', 'activated', 'confirmed',
    ]);
    expect(transitions[0]!.from).toBeNull();
    for (const t of transitions) {
      expect(t.transactionId).toBe(outcome.transactionId);
      expect(t.releaseId).toBe(fixture.releaseId);
      expect(t.productVersion).toBe('1.223.0');
      expect(t.releaseMetadataDigestSource).toBe('signed_channel');
      // Generation continuity: the fixture's active record sits at 2.
      expect(t.generation).toBe(3);
    }
    // PRI-926: the planned transition records the version the update started
    // FROM — the active record's productVersion read during preflight. This is
    // the fromVersion truth for Owner-facing history reconciliation. Later
    // transitions carry target identity only (the installer's writer never
    // re-states it).
    expect(transitions[0]!.preUpdateProductVersion).toBe('1.222.0');
    expect(transitions.slice(1).every((t) => t.preUpdateProductVersion === undefined)).toBe(true);
  });

  /**
   * PRI-1204: the console update path never carries a host, and apply() used to
   * fall back to a literal 'openclaw'. On a WorkBuddy-only (or Codex-only)
   * installation that is the WRONG deployment target: the journal records a
   * host this machine does not serve, and the installer's manifest merge
   * (`mergeInstallManifestHosts(current, host)`) then ADDS 'openclaw' to
   * `~/.pd/install.json`, plus OpenClaw-specific writes (workspace
   * declaration) run on a machine with no OpenClaw. The installer-owned
   * manifest already records the truth.
   */
  it('PRI-1204: apply targets the host recorded in install.json, not the literal openclaw default', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    mergeIntoInstallJson(path.join(fixture.pdHome, 'install.json'), {
      layoutVersion: 1,
      mode: 'canonical',
      hosts: ['workbuddy'],
      workspaces: [fixture.pdHome],
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    let appliedHost: string | undefined;
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      appliedHost = options.host;
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(appliedHost).toBe('workbuddy');
    // The journal must state the host the update actually targeted — Owner-
    // facing update history reads this line.
    const transitions = readTransactionJournal(outcome.journalPath);
    expect(transitions[0]!.detail).toBe('host=workbuddy mode=smart source=release-manager');
  });

  it('PRI-1278 Phase 5: a legal empty hosts manifest updates as Service-Host-only (never OpenClaw)', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    mergeIntoInstallJson(path.join(fixture.pdHome, 'install.json'), {
      layoutVersion: 1,
      mode: 'canonical',
      hosts: [],
      workspaces: [fixture.pdHome],
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    let appliedHost: string | undefined;
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      appliedHost = options.host;
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(appliedHost).toBe('none');
    // The recorded empty host set is the truth — not a legacy fallback.
    expect(readTransactionJournal(outcome.journalPath)[0]!.detail).toBe('host=none mode=smart source=release-manager');
  });

  it('PRI-1204: an install.json without the manifest host record keeps the historical openclaw default', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);
    let appliedHost: string | undefined;
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      appliedHost = options.host;
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    // The fixture's install.json carries only {channel, autoCheck}: a legacy
    // record has no host to contradict the historical default.
    expect(appliedHost).toBe('openclaw');
  });

  /**
   * The OpenClaw declaration file pins the workspace the plugin and pd-recall
   * serve. After the three-host workspace split, the Console can be bound to
   * a DIFFERENT workspace (e.g. the Codex pd-workspace); forwarding that
   * workspaceDir to install() hit the declaration-conflict refusal and
   * blocked every update from that Console. apply() must install into the
   * DECLARED workspace instead.
   */
  it('apply installs into the workspace the OpenClaw declaration pins, not the caller workspace', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });

    const homePin = pinInstallerSandboxTo(trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-home-'))));
    try {
      const declaredWorkspace = path.join(homePin.home, 'declared-workspace');
      const openclawDir = path.join(homePin.home, '.openclaw');
      fs.mkdirSync(declaredWorkspace, { recursive: true });
      fs.writeFileSync(path.join(declaredWorkspace, 'config.yaml'), '# declared PD workspace\n');
      fs.mkdirSync(openclawDir, { recursive: true });
      fs.writeFileSync(path.join(openclawDir, 'principles-disciple.json'), `${JSON.stringify({
        workspace: declaredWorkspace,
        state: path.join(declaredWorkspace, '.state'),
        channels: ['prompt'],
        installedAt: '2026-01-01T00:00:00.000Z',
        mvpFirst: true,
      })}\n`);

      let appliedWorkspace: string | undefined;
      installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
        appliedWorkspace = options.workspaceDir;
        confirmThroughInstaller(journal);
        return fakeInstallResult(options.workspaceDir);
      });

      const callerWorkspace = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-caller-workspace-')));
      const outcome: ApplyOutcome = await manager.apply({ workspaceDir: callerWorkspace });
      expect(outcome.kind).toBe('applied');
      expect(appliedWorkspace).toBe(declaredWorkspace);
    } finally {
      homePin.restore();
    }
  });

  it('PRI-726: a degraded success (installer gatewayNotice) propagates verbatim onto the applied outcome', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    // The installer committed the update but its post-install gateway restart
    // failed: success:true + gatewayNotice (the installer is the ONLY
    // authority on that outcome — this layer must not re-derive it).
    const notice = 'Gateway 未自动重启，请手动启动：openclaw gateway start (openclaw gateway start failed: spawn ENOENT)';
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir, { gatewayNotice: notice });
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(outcome.gatewayNotice).toBe(notice);
  });

  it('PRI-726: a healthy restart keeps gatewayNotice absent on the applied outcome', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(outcome.gatewayNotice).toBeUndefined();
  });

  it('PRI-1376: the applied outcome carries the post-install guidance built from the installer host results', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    // The installer committed and its Codex host installed: the outcome must
    // tell the next consumer (and the journal reader) that the Codex host now
    // needs its manual step — restartRequired per the host's restart semantics.
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir, {
        hostResults: [{
          success: true,
          hostId: 'codex',
          configAction: 'updated',
          nextAction: 'trust the PD hooks in Codex Desktop settings',
        }],
      });
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(outcome.postInstall).toBeDefined();
    const codex = outcome.postInstall?.hosts.find((host) => host.hostId === 'codex');
    expect(codex).toBeDefined();
    expect(codex).toMatchObject({ state: 'installed', restartRequired: true });
    // The identical guidance is journaled on the confirmed transition — the
    // transport the Console's transaction reader consumes.
    const transitions = readTransactionJournal(outcome.journalPath);
    // The mocked install() did not journal postInstall (only the real
    // installer does, covered by transaction-journal-post-install.test.ts);
    // the outcome carries the guidance independently.
    expect(transitions[transitions.length - 1]!.to).toBe('confirmed');
  });

  it('PRI-1376: a run without host results keeps postInstall absent on the applied outcome', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') return;
    expect(outcome.postInstall).toBeUndefined();
  });

  it('installer failure after restore: journal ends rolled_back (terminal), apply refuses success', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    installMock.mockImplementation(async (_options, _payloadDir, _mode, journal) => {
      const handle = journal as InstallerJournal;
      journalInstallerTransition(handle, handle.lastState, 'staged', 'test: half deployed');
      // The installer's own catch path: backup restored → rolled_back.
      journalInstallerTransition(handle, handle.lastState, 'rolled_back', 'test: EPERM; backup restored');
      return fakeInstallResult(fixture.pdHome, {
        success: false,
        error: 'EPERM: copy failed on core/dist/index.js',
        reason: 'install_failed',
        nextAction: 'Resolve file locks and retry.',
      });
    });

    const error: ReleaseManagerError = await manager.apply({ workspaceDir: fixture.pdHome }).then(
      () => { throw new Error('apply should have failed'); },
      (e: unknown) => e as ReleaseManagerError,
    );
    expect(error.reason).toBe('apply_failed');
    expect(error.message).toMatch(/EPERM/);
    expect(error.nextAction).toMatch(/retry/i);

    const journalFiles = fs.readdirSync(path.join(fixture.pdHome, 'transactions')).filter((f) => f.startsWith('update-'));
    expect(journalFiles).toHaveLength(1);
    const transitions = readTransactionJournal(path.join(fixture.pdHome, 'transactions', journalFiles[0]!));
    expect(transitions.map((t) => t.to)).toEqual(['planned', 'downloaded', 'verified', 'staged', 'rolled_back']);
  });

  it('installer crash without a terminal state: ReleaseManager closes the journal with failed', async () => {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);

    installMock.mockImplementation(async () => {
      throw new Error('deployment worker exploded');
    });

    await expect(manager.apply({ workspaceDir: fixture.pdHome })).rejects.toMatchObject({ reason: 'apply_failed' });

    const journalFiles = fs.readdirSync(path.join(fixture.pdHome, 'transactions')).filter((f) => f.startsWith('update-'));
    expect(journalFiles).toHaveLength(1);
    const transitions = readTransactionJournal(path.join(fixture.pdHome, 'transactions', journalFiles[0]!));
    expect(transitions.map((t) => t.to)).toEqual(['planned', 'downloaded', 'verified', 'failed']);
  });

  /**
   * PRI-924: staging (verified tarball + extracted payload, GB-scale) is
   * recycled exactly when the journal reaches a RECOVERABLE terminal state —
   * never while a mid-chain crash residue could still be recovery material.
   */
  describe('staging recycle at recoverable terminal states (PRI-924)', () => {
    it('confirmed apply removes the transaction staging dir', async () => {
      const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
      const artifact = buildReleaseAssetPayload(payloadRoot);
      const fixture = await createShadowFixture({
        candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
        artifact: () => artifact,
      });
      const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);
      installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
        confirmThroughInstaller(journal);
        return fakeInstallResult(options.workspaceDir);
      });

      const outcome: ApplyOutcome = await manager.apply({ workspaceDir: fixture.pdHome });
      expect(outcome.kind).toBe('applied');
      if (outcome.kind !== 'applied') return;
      expect(fs.existsSync(path.join(fixture.pdHome, 'staging', outcome.transactionId))).toBe(false);
    });

    it('installer failure ending rolled_back removes the staging dir (journal tail unchanged)', async () => {
      const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
      const artifact = buildReleaseAssetPayload(payloadRoot);
      const fixture = await createShadowFixture({
        candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
        artifact: () => artifact,
      });
      const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);
      installMock.mockImplementation(async (_options, _payloadDir, _mode, journal) => {
        const handle = journal as InstallerJournal;
        journalInstallerTransition(handle, handle.lastState, 'staged', 'test: half deployed');
        journalInstallerTransition(handle, handle.lastState, 'rolled_back', 'test: EPERM; backup restored');
        return fakeInstallResult(fixture.pdHome, { success: false, error: 'EPERM', reason: 'install_failed', nextAction: 'retry' });
      });

      const error = await manager.apply({ workspaceDir: fixture.pdHome }).then(
        () => { throw new Error('apply should have failed'); },
        (e: unknown) => e as unknown as ReleaseManagerError,
      );
      expect(error.reason).toBe('apply_failed');
      const journalFiles = fs.readdirSync(path.join(fixture.pdHome, 'transactions')).filter((f) => f.startsWith('update-'));
      expect(journalFiles).toHaveLength(1);
      const transactionId = journalFiles[0]!.replace(/\.jsonl$/, '');
      expect(fs.existsSync(path.join(fixture.pdHome, 'staging', transactionId))).toBe(false);
    });

    it('mid-transaction crash WITHOUT a terminal tail keeps the staging dir (recovery material)', async () => {
      const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
      const artifact = buildReleaseAssetPayload(payloadRoot);
      const fixture = await createShadowFixture({
        candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
        artifact: () => artifact,
      });
      const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);
      // The installer journals 'staged' for real; then the journal FILE is
      // replaced by a directory at the same path, so the manager's terminal
      // 'failed' append cannot be written (openSync('a') on a directory
      // throws). The verdict at recycle time stays mid-chain ('staged'), so
      // the staging residue must SURVIVE — recovery would reason about it.
      installMock.mockImplementation(async (_options, _payloadDir, _mode, journal) => {
        const handle = journal as InstallerJournal;
        journalInstallerTransition(handle, handle.lastState, 'staged', 'test: deployed before the process died');
        fs.rmSync(handle.journalPath);
        fs.mkdirSync(handle.journalPath);
        throw new Error('worker exploded and the journal tail could not be closed');
      });

      await expect(manager.apply({ workspaceDir: fixture.pdHome })).rejects.toMatchObject({ reason: 'apply_failed' });
      const stagingDirs = fs.existsSync(path.join(fixture.pdHome, 'staging'))
        ? fs.readdirSync(path.join(fixture.pdHome, 'staging'))
        : [];
      expect(stagingDirs.length).toBe(1);
      expect(fs.existsSync(path.join(fixture.pdHome, 'staging', stagingDirs[0]!, 'release-asset.tar.gz'))).toBe(true);
    });
  });

  it('PRI-897: refuses to append a second attempt onto a journal that already carries this transactionId', async () => {
    // The detached bootstrap executor can be re-run with a stale request file,
    // handing back the SAME transactionId. Appending a fresh `planned` after a
    // sealed chain breaks the whole volume's validation (journal_sequence_broken),
    // so the previously CONFIRMED history inside that file reads as corrupt
    // forever. One transactionId = one lifecycle = one file.
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    adoptCallerAsOpenClawWorkspace(fixture);
    const transactionsDir = path.join(fixture.pdHome, 'transactions');
    fs.mkdirSync(transactionsDir, { recursive: true });
    const transactionId = 'update-1789834726884-3d7b7f81';
    const sealedPath = path.join(transactionsDir, `${transactionId}.jsonl`);
    const sealed = [
      { at: '2026-09-19T16:24:00.000Z', from: null, to: 'planned' },
      { at: '2026-09-19T16:25:01.612Z', from: 'planned', to: 'failed' },
    ].map((line) => JSON.stringify({
      ...line,
      transactionId,
      releaseId: fixture.releaseId,
      productVersion: '1.222.0',
      generation: 1,
      releaseMetadataDigest: 'a'.repeat(64),
    })).join('\n') + '\n';
    fs.writeFileSync(sealedPath, sealed, 'utf8');

    const error: ReleaseManagerError = await manager
      .apply({ workspaceDir: fixture.pdHome, transactionId })
      .then(() => { throw new Error('apply must refuse a journal that already exists'); }, (e: unknown) => e as ReleaseManagerError);

    expect(error.reason).toBe('journal_sealed');
    expect(error.transactionOpened).toBe(false);
    expect(error.nextAction).toMatch(/new transaction|start/i);

    // Refusal happens BEFORE any side effect: the sealed volume is byte-for-byte
    // unchanged and no deployment was attempted.
    expect(fs.readFileSync(sealedPath, 'utf8')).toBe(sealed);
    expect(installMock).not.toHaveBeenCalled();
  });
});

/**
 * Fail-closed update workspace resolution: when workspace identity cannot be
 * PROVEN, apply() refuses BEFORE opening a transaction, downloading or
 * calling install() — never falling back to the caller workspace, never
 * auto-creating a directory, never writing a declaration.
 */
describe('fail-closed update workspace resolution', () => {
  async function fixtureWithManager() {
    const payloadRoot = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-payload-')));
    const artifact = buildReleaseAssetPayload(payloadRoot);
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
      artifact: () => artifact,
    });
    return {
      fixture,
      manager: new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl }),
    };
  }

  /** Empty sandbox HOME: no declaration, no secondary declaration, no defaults. */
  function pinEmptyHome(): string {
    activeHomePin?.restore();
    const home = trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-home-')));
    activeHomePin = pinInstallerSandboxTo(home);
    return home;
  }

  function writeOpenClawDeclaration(home: string, declaredWorkspace: unknown): void {
    const openclawDir = path.join(home, '.openclaw');
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(path.join(openclawDir, 'principles-disciple.json'), `${JSON.stringify({
      workspace: declaredWorkspace,
      state: typeof declaredWorkspace === 'string' ? path.join(declaredWorkspace, '.state') : '/nonexistent/.state',
      channels: ['prompt'],
      installedAt: '2026-01-01T00:00:00.000Z',
      mvpFirst: true,
    })}\n`);
  }

  function journalCount(fixture: { pdHome: string }): number {
    const dir = path.join(fixture.pdHome, 'transactions');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length : 0;
  }

  it('absent declaration with no provable OpenClaw workspace refuses BEFORE any transaction or install', async () => {
    const { fixture, manager } = await fixtureWithManager();
    pinEmptyHome();
    const callerWorkspace = materializePdWorkspace('pd-caller-workspace-');
    // The caller workspace exists and carries a PD identity — but nothing in
    // the host configuration or install record proves it is the OPENCLAW
    // workspace, so it must NOT be silently adopted.

    await expect(manager.apply({ workspaceDir: callerWorkspace })).rejects.toMatchObject({
      reason: 'update_workspace_unresolved',
      transactionOpened: false,
    });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
    // No auto-initialization anywhere: the caller dir gained no PD state.
    expect(fs.readdirSync(callerWorkspace).sort()).toEqual(['config.yaml']);
  });

  it('absent declaration adopts the manifest-registered OpenClaw workspace over the caller workspace', async () => {
    const { fixture, manager } = await fixtureWithManager();
    pinEmptyHome();
    const openclawWorkspace = materializePdWorkspace('pd-openclaw-workspace-');
    registerManifestWorkspaces(fixture, [openclawWorkspace]);
    const callerWorkspace = materializePdWorkspace('pd-caller-workspace-');

    let appliedWorkspace: string | undefined;
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      appliedWorkspace = options.workspaceDir;
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });

    const outcome = await manager.apply({ workspaceDir: callerWorkspace });
    expect(outcome.kind).toBe('applied');
    expect(appliedWorkspace).toBe(openclawWorkspace);
  });

  it('absent declaration adopts a PD_WORKSPACE_DIR-proven workspace over the caller workspace', async () => {
    const { fixture, manager } = await fixtureWithManager();
    pinEmptyHome();
    const openclawWorkspace = materializePdWorkspace('pd-openclaw-workspace-');
    const callerWorkspace = materializePdWorkspace('pd-caller-workspace-');
    const previous = process.env.PD_WORKSPACE_DIR;
    process.env.PD_WORKSPACE_DIR = openclawWorkspace;
    try {
      let appliedWorkspace: string | undefined;
      installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
        appliedWorkspace = options.workspaceDir;
        confirmThroughInstaller(journal);
        return fakeInstallResult(options.workspaceDir);
      });
      const outcome = await manager.apply({ workspaceDir: callerWorkspace });
      expect(outcome.kind).toBe('applied');
      expect(appliedWorkspace).toBe(openclawWorkspace);
    } finally {
      if (previous === undefined) delete process.env.PD_WORKSPACE_DIR;
      else process.env.PD_WORKSPACE_DIR = previous;
    }
  });

  it('absent declaration with multiple distinct provable workspaces refuses rather than guessing', async () => {
    const { fixture, manager } = await fixtureWithManager();
    pinEmptyHome();
    const wsA = materializePdWorkspace('pd-openclaw-ws-a-');
    const wsB = materializePdWorkspace('pd-openclaw-ws-b-');
    registerManifestWorkspaces(fixture, [wsA, wsB]);

    await expect(manager.apply({ workspaceDir: fixture.pdHome })).rejects.toMatchObject({
      reason: 'update_workspace_unresolved',
      transactionOpened: false,
    });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
  });

  it('declaration pinning a missing directory refuses; apply never auto-initializes a workspace', async () => {
    const { fixture, manager } = await fixtureWithManager();
    const home = pinEmptyHome();
    const declaredMissing = path.join(home, 'declared-but-missing');
    writeOpenClawDeclaration(home, declaredMissing);

    await expect(manager.apply({ workspaceDir: materializePdWorkspace('pd-caller-workspace-') }))
      .rejects.toMatchObject({ reason: 'update_workspace_unresolved', transactionOpened: false });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
    // The declared path stays absent — the update must not create it.
    expect(fs.existsSync(declaredMissing)).toBe(false);
  });

  it('declaration pinning a file (not a directory) refuses', async () => {
    const { fixture, manager } = await fixtureWithManager();
    const home = pinEmptyHome();
    const declaredFile = path.join(home, 'declared-file');
    fs.writeFileSync(declaredFile, 'not a workspace\n');
    writeOpenClawDeclaration(home, declaredFile);

    await expect(manager.apply({ workspaceDir: materializePdWorkspace('pd-caller-workspace-') }))
      .rejects.toMatchObject({ reason: 'update_workspace_unresolved' });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
  });

  it('declaration pinning a foreign host default workspace refuses (cross-host protection)', async () => {
    const { fixture, manager } = await fixtureWithManager();
    const home = pinEmptyHome();
    // Declare OpenClaw's workspace at the CODEX host default dir: ownership
    // evidence marks it foreign to OpenClaw.
    const codexDefault = path.join(home, '.codex', 'pd-workspace');
    fs.mkdirSync(codexDefault, { recursive: true });
    fs.writeFileSync(path.join(codexDefault, 'config.yaml'), '# codex pd-workspace\n');
    writeOpenClawDeclaration(home, codexDefault);

    await expect(manager.apply({ workspaceDir: materializePdWorkspace('pd-caller-workspace-') }))
      .rejects.toMatchObject({ reason: 'update_workspace_unresolved' });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
  });

  it('declaration pinning a workspace with no PD identity refuses', async () => {
    const { fixture, manager } = await fixtureWithManager();
    const home = pinEmptyHome();
    const declaredBare = path.join(home, 'declared-bare');
    fs.mkdirSync(declaredBare, { recursive: true });
    writeOpenClawDeclaration(home, declaredBare);

    await expect(manager.apply({ workspaceDir: materializePdWorkspace('pd-caller-workspace-') }))
      .rejects.toMatchObject({ reason: 'update_workspace_unresolved' });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
  });

  it('an invalid declaration file refuses early (fail-closed, not silent fallback)', async () => {
    const { fixture, manager } = await fixtureWithManager();
    const home = pinEmptyHome();
    const openclawDir = path.join(home, '.openclaw');
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(path.join(openclawDir, 'principles-disciple.json'), '{ this is not json\n');
    adoptCallerManifest(fixture); // even a provable manifest workspace must NOT rescue an invalid declaration
    const callerWorkspace = materializePdWorkspace('pd-caller-workspace-');

    await expect(manager.apply({ workspaceDir: callerWorkspace }))
      .rejects.toMatchObject({ reason: 'update_workspace_unresolved' });
    expect(installMock).not.toHaveBeenCalled();
    expect(journalCount(fixture)).toBe(0);
  });

  it('a secondary declaration at ~/.principles/principles-disciple.json counts as provable evidence', async () => {
    const { fixture, manager } = await fixtureWithManager();
    const home = pinEmptyHome();
    const openclawWorkspace = materializePdWorkspace('pd-openclaw-workspace-');
    const secondaryDir = path.join(home, '.principles');
    fs.mkdirSync(secondaryDir, { recursive: true });
    fs.writeFileSync(path.join(secondaryDir, 'principles-disciple.json'), `${JSON.stringify({ workspace: openclawWorkspace })}\n`);
    const callerWorkspace = materializePdWorkspace('pd-caller-workspace-');

    let appliedWorkspace: string | undefined;
    installMock.mockImplementation(async (options, _payloadDir, _mode, journal) => {
      appliedWorkspace = options.workspaceDir;
      confirmThroughInstaller(journal);
      return fakeInstallResult(options.workspaceDir);
    });
    const outcome = await manager.apply({ workspaceDir: callerWorkspace });
    expect(outcome.kind).toBe('applied');
    expect(appliedWorkspace).toBe(openclawWorkspace);
  });

  /** Register a manifest workspace without touching identity of the caller dir. */
  function adoptCallerManifest(fixture: { pdHome: string }): void {
    const ws = materializePdWorkspace('pd-manifest-workspace-');
    registerManifestWorkspaces(fixture, [materializePdWorkspace('pd-manifest-workspace-')]);
  }
});
