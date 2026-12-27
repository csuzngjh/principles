/**
 * PRI-726 — installer gateway restart failures ride the InstallResult out.
 *
 * The update committed, then the finally-block gateway restart failed: the
 * installer must report `success: true` (the payload DID deploy — never
 * rollback, never "failed") AND carry a `gatewayNotice` with a manual
 * recovery action, so ReleaseManager.apply → Console apply-full can hand it
 * to the Owner (PRI-723 legacy-path parity). A healthy restart keeps the
 * field absent — no fake warnings.
 *
 * Harness: the install()-flow family (auto-mocked 'fs' + mocked gateway
 * control, real fs-extra). Two deviations are required to reach the SUCCESS
 * return, which no existing suite does:
 *  - existsSync delegates to the REAL fs for the payload fixture (real
 *    fse.copy in installPluginToStaging needs real bytes) and answers `true`
 *    elsewhere (mocked cpSync never lands files the later probes check);
 *  - the installed release-manager authority stub is REALLY planted under
 *    the temp PD home, because verifyReleaseManagerAuthorityImports does a
 *    real dynamic import.
 * HOME/USERPROFILE point at a throwaway temp dir, so every real write stays
 * inside the test sandbox (never the developer's ~/.pd runtime).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';
import { install } from '../src/installer.js';
import { checkOpenClawGateway, stopOpenClawGateway, restartOpenClawGateway } from '../src/utils/env.js';
import { setLanguage, t } from '../src/i18n.js';
import type { InstallOptions } from '../src/prompts.js';
import { appendJournalTransition } from '../src/update/transaction-journal.js';
import { productIdentityStampJson } from './helpers/payload-identity.js';

vi.mock('fs');
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    execFileSync: vi.fn(() => ''),
    execSync: vi.fn(() => ''),
    // verifyConsole spawns the console server and probes /api/health; the
    // fake child never exits and the mocked 'http' below answers healthy on
    // the first port, so exactly one 6s warmup elapses.
    spawn: vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter; stderr: EventEmitter; pid: number;
        kill: (signal?: string) => boolean; unref: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      // Review round: a real pid would let any stray process.kill(pid) path
      // terminate the test runner itself — keep the fake clearly fake.
      child.pid = 424242;
      child.kill = () => true;
      child.unref = () => child;
      return child;
    }),
  };
});
vi.mock('http', () => ({
  default: { get: vi.fn() },
  get: vi.fn(),
}));
// This harness is a fresh install, with no pre-existing host registrations.
// Its catch-all existsSync mock otherwise fabricates legacy host discoveries.
vi.mock('../src/installers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/installers/index.js')>()),
  detectInstalledHosts: vi.fn(() => []),
}));
vi.mock('../src/utils/env.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    checkOpenClawGateway: vi.fn(),
    stopOpenClawGateway: vi.fn(),
    restartOpenClawGateway: vi.fn(),
  };
});
vi.mock('../src/update/transaction-journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/update/transaction-journal.js')>();
  return {
    ...actual,
    appendJournalTransition: vi.fn(),
  };
});

const baseInstallOptions: InstallOptions = {
  language: 'en',
  mode: 'smart',
  // os.tmpdir(), not a literal '/tmp/...': install() refuses a POSIX-rooted
  // workspace pointer on win32 before the gateway notice under test is reached.
  workspaceDir: path.join(os.tmpdir(), 'pd-gateway-notice-ws'),
  channels: [],
  overwriteConfig: false,
  host: 'openclaw',
  stopGateway: true,
};

const PLUGIN_MANIFEST = JSON.stringify({
  name: 'principles-disciple',
  activation: { onCapabilities: ['hook'] },
});

/** Real on-disk npm-distributed payload (fse.copy reads real bytes). */
let payloadDir = '';
/** Throwaway PD home: every "installed" path resolves inside it. */
let pdHome = '';
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedLegacyNpmInstall: string | undefined;
let realFs: typeof import('node:fs');

function answerHealthy(httpMock: { get: ReturnType<typeof vi.fn> }): void {
  httpMock.get.mockImplementation((_url: unknown, cb: (res: unknown) => void) => {
    const res = new EventEmitter() as EventEmitter & { statusCode: number };
    res.statusCode = 200;
    setImmediate(() => {
      cb(res);
      // G1 P0-1: while PD_CONSOLE_VERIFY_NONCE is set the caller is
      // verifyConsole probing the freshly deployed console child; a faithful
      // fake echoes the nonce, exactly like the real child's /api/health.
      res.emit('data', Buffer.from(JSON.stringify({ success: true, data: { overall: 'healthy', authenticationMode: 'no_auth', ...(process.env.PD_CONSOLE_VERIFY_NONCE ? { verifyNonce: process.env.PD_CONSOLE_VERIFY_NONCE } : {}) } })));
      res.emit('end');
    });
    return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
  });
}

describe('install() — gateway restart failure rides the success result (PRI-726)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(fs.lstatSync).mockImplementation((value) => {
      const file = String(value);
      return /(?:principle_training_state\.json|legacy-ledger-maintenance\.json|state\.db)$/.test(file) ? realFs.lstatSync(file) as never : undefined as never;
    });
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedLegacyNpmInstall = process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    process.env.PD_ALLOW_LEGACY_NPM_INSTALL = '1';
    process.env.PD_SKIP_CONSOLE_AUTOLAUNCH = '1';
    pdHome = realFs.realpathSync.native(realFs.mkdtempSync(path.join(os.tmpdir(), 'pd-gateway-notice-home-')));
    process.env.HOME = pdHome;
    process.env.USERPROFILE = pdHome;
    setLanguage('en');

    // Real payload fixture: every component the npm-distributed form gate and
    // the fse.copy deployment steps consume.
    payloadDir = realFs.realpathSync.native(realFs.mkdtempSync(path.join(os.tmpdir(), 'pd-gateway-notice-payload-')));
    for (const component of ['core', 'host-runtime', 'codex-adapter', 'plugin', 'pd-cli', 'console', 'install-layout', 'release-manager', 'pd-mcp-server']) {
      realFs.mkdirSync(path.join(payloadDir, component, 'dist'), { recursive: true });
      realFs.writeFileSync(path.join(payloadDir, component, 'package.json'), JSON.stringify({ name: `@principles/${component}`, version: '1.74.1' }));
    }
    // Exact-shape files real-fs probes demand inside the payload.
    realFs.writeFileSync(path.join(payloadDir, 'pd-mcp-server', 'dist', 'index.js'), 'export {};\n');
    realFs.writeFileSync(path.join(payloadDir, 'pd-cli', 'dist', 'index.js'), 'export {};\n');
    realFs.writeFileSync(path.join(payloadDir, 'pd-cli', 'dist', 'bundle.js'), 'export {};\n');
    realFs.writeFileSync(path.join(payloadDir, 'plugin', 'openclaw.plugin.json'), PLUGIN_MANIFEST);
    realFs.writeFileSync(path.join(payloadDir, 'plugin', 'dist', 'bundle.js'), 'export {};\n');
    realFs.writeFileSync(path.join(payloadDir, 'console', 'dist', 'server.js'), 'export {};');
    realFs.mkdirSync(path.join(payloadDir, 'console', 'dist', 'web'), { recursive: true });
    realFs.writeFileSync(path.join(payloadDir, 'console', 'dist', 'web', 'index.html'), '<html></html>');
    // Exact-shape file the npm-distributed form gate demands beyond
    // package.json + dist (mirror of installBundledReleaseManagerPackage).
    realFs.mkdirSync(path.join(payloadDir, 'release-manager', 'dist', 'update'), { recursive: true });
    realFs.writeFileSync(path.join(payloadDir, 'release-manager', 'dist', 'update', 'release-manager-authority.js'), 'export {};\n');
    realFs.writeFileSync(path.join(payloadDir, 'release-manager', 'dist', 'update', 'console-surface.js'), 'export {};\n');
    // PRI-874: a real train payload carries the embedded product identity
    // stamp; without it install() refuses at the identity gate before the
    // gateway steps under test. Written through the REAL fs handle ('fs' is
    // mocked in this suite and there is no delegation loop).
    realFs.mkdirSync(path.join(payloadDir, '_release'), { recursive: true });
    realFs.writeFileSync(path.join(payloadDir, '_release', 'product-identity.json'), productIdentityStampJson('1.74.1'));

    // The installed authority stub: verifyReleaseManagerAuthorityImports does
    // a REAL dynamic import of the INSTALLED path, so the file must really
    // exist and really parse as ESM.
    const installedAuthorityDir = path.join(pdHome, '.pd', 'runtime', 'release-manager', 'dist', 'update');
    realFs.mkdirSync(installedAuthorityDir, { recursive: true });
    realFs.writeFileSync(path.join(pdHome, '.pd', 'runtime', 'release-manager', 'package.json'), JSON.stringify({ name: 'create-principles-disciple', type: 'module' }));
    realFs.writeFileSync(path.join(installedAuthorityDir, 'release-manager-authority.js'), 'export {};\n');
    // The seam entry the probe prefers when the installed tree carries it
    // (the real installer copies it with the component) — this test's
    // existsSync mock answers `true` for every non-payload path, so the
    // planted file must really exist and really parse as ESM.
    realFs.writeFileSync(path.join(installedAuthorityDir, 'console-surface.js'), 'export {};\n');
    // The installed pd-cli entry: the runtime-chain verification stats it (real
    // statSync below) and really executes `node <entry> config doctor --json --workspace <target>`.
    // An empty entry exits 0 — the CLI-chain integrity itself is covered by
    // the other installer suites; this test's subject is the gateway notice.
    const installedPdCliEntry = path.join(pdHome, '.pd', 'runtime', 'pd-cli', 'dist', 'index.js');
    realFs.mkdirSync(path.dirname(installedPdCliEntry), { recursive: true });
    realFs.writeFileSync(installedPdCliEntry, '');

    // Gateway: running before the run (forces the stop+restart cycle).
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });

    // fs topology: real bytes for the payload fixture, `true` for every
    // presence probe into the (mocked-cpSync) installed tree, fresh-install
    // shape otherwise.
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const s = String(value);
      if (s.endsWith('install.json')) return false;
      if (s.endsWith(path.join('.pd', 'state.db'))) return false;
      // The PD workspace declaration is a real file the install preflight
      // reads/never overwrites: answer from the throwaway HOME, not `true`.
      if (s.endsWith('principles-disciple.json')) return realFs.existsSync(s);
      if (s.startsWith(payloadDir)) return realFs.existsSync(s);
      // Windows scheduler detection probes a real registration file under the
      // throwaway HOME. Answering `true` here makes the service-host bridge
      // spawn the never-closing fake child and wait out its 120s budget; the
      // file must therefore answer from the real fixture filesystem.
      if (s.endsWith(path.join('.pd', 'service', 'scheduler-registration-win.xml'))) return realFs.existsSync(s);
      return true;
    });
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const filePath = String(value);
      // PRI-1282: the install-manifest CAS lock reads its owner.json through
      // the same fs module — the generic JSON fallback below would fake a
      // foreign lock and wedge install() on lock_invalid. Delegate the lock
      // path to the real fs (ENOENT → 'missing' → fresh create in the
      // throwaway HOME); mkdir/write stay mocked no-ops.
      if (filePath.includes('.cas.lock')) return realFs.readFileSync(filePath, 'utf8');
      if (filePath.endsWith('openclaw.plugin.json')) return PLUGIN_MANIFEST;
      // PRI-874: the embedded product identity stamp is read through the
      // strict parser — answer with the fixture's REAL stamp file (written
      // above through realFs) so the two never drift.
      if (filePath.endsWith(path.join('_release', 'product-identity.json'))) {
        return realFs.readFileSync(filePath, 'utf8');
      }
      // PRI-850: the bootstrap executor probe reads install.json through the
      // strict reader — a valid record keeps the probe path realistic.
      if (filePath.endsWith('install.json')) {
        return JSON.stringify({ layoutVersion: 1, mode: 'canonical', hosts: ['openclaw'], workspaces: [], channel: 'stable', autoCheck: false });
      }
      // Only reached when the real throwaway HOME actually holds the file.
      if (filePath.endsWith('principles-disciple.json')) return realFs.readFileSync(filePath, 'utf8');
      // The generated config is read back on the success path
      // (readEnabledChannelsFromConfigYaml): a minimal valid sparse config.
      if (filePath.endsWith('config.yaml')) return 'features: {}\n';
      return JSON.stringify({ name: 'pd-cli', version: '1.74.1', openclaw: { setupEntry: './dist/bundle.js' } });
    });
    vi.mocked(fs.readdirSync).mockReturnValue([]);
    // The runtime-chain verification calls statSync(entry).isFile() on the REALLY
    // planted pd-cli entry — delegate to the real fs instead of the
    // auto-mocked undefined.
    vi.mocked(fs.statSync).mockImplementation((value) => realFs.statSync(String(value)));
    // atomicReplaceTextFile stages install.json through mkdtempSync — the
    // auto-mock returns undefined, so delegate to the real fs inside the
    // throwaway HOME (the fake .pd parent is created for real first).
    vi.mocked(fs.mkdtempSync).mockImplementation((prefix) => {
      realFs.mkdirSync(path.dirname(String(prefix)), { recursive: true });
      return realFs.mkdtempSync(String(prefix));
    });
    vi.mocked(appendJournalTransition).mockImplementation(() => undefined);
    const httpModule = await import('http') as unknown as { get: ReturnType<typeof vi.fn> };
    answerHealthy(httpModule);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(fs.existsSync).mockReset();
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(fs.readdirSync).mockReset();
    vi.mocked(fs.statSync).mockReset();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    if (savedLegacyNpmInstall === undefined) delete process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    else process.env.PD_ALLOW_LEGACY_NPM_INSTALL = savedLegacyNpmInstall;
    delete process.env.PD_SKIP_CONSOLE_AUTOLAUNCH;
    setLanguage('zh');
    if (pdHome) {
      realFs.rmSync(pdHome, { recursive: true, force: true });
      pdHome = '';
    }
    if (payloadDir) {
      realFs.rmSync(payloadDir, { recursive: true, force: true });
      payloadDir = '';
    }
  });

  it('update commits, gateway restart fails → success stays true and gatewayNotice carries the manual recovery', { timeout: 60_000 }, async () => {
    vi.mocked(restartOpenClawGateway).mockResolvedValue({
      ok: false,
      error: 'openclaw gateway start failed: spawn openclaw ENOENT',
    });

    const result = await install(baseInstallOptions, payloadDir, { quiet: true });

    // §8 critical semantics: the payload committed — a degraded SUCCESS,
    // never a failure, never a rollback trigger.
    // (60s: PRI-850 bootstrap delivery copies the dependency closure.)
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.gatewayNotice).toBeDefined();
    // Review round: anchor on the i18n copy itself, not a substring the
    // injected error happens to share — dropping the reusable copy source
    // must fail this test, and the manual recovery action must lead.
    expect(result.gatewayNotice!.startsWith(t('gateway_restart_failed'))).toBe(true);
    expect(result.gatewayNotice).toContain('spawn openclaw ENOENT');
    expect(restartOpenClawGateway).toHaveBeenCalledTimes(1);
  });

  it('an update-only install refreshes the existing OpenClaw payload using its pre-backup environment binding', { timeout: 60_000 }, async () => {
    const oldWorkspace = path.join(pdHome, 'existing-openclaw-ws');
    const runtime = path.join(pdHome, '.pd', 'runtime');
    const ext = path.join(pdHome, '.openclaw', 'extensions', 'principles-disciple');
    const binding = path.join(ext, 'mcp-binding.json');
    const manifest = path.join(pdHome, '.pd', 'install.json');
    realFs.mkdirSync(oldWorkspace, { recursive: true });
    realFs.mkdirSync(path.join(ext, 'dist'), { recursive: true });
    realFs.writeFileSync(path.join(ext, 'package.json'), JSON.stringify({ name: 'principles-disciple', version: '8.3.1' }));
    realFs.writeFileSync(path.join(ext, 'dist', 'bundle.js'), 'old bundle');
    realFs.writeFileSync(path.join(binding), JSON.stringify({
      schemaVersion: 'pd.mcp-binding.v1', host: 'openclaw', workspaceDir: oldWorkspace,
      runtimeDir: runtime, serverEntry: path.join(runtime, 'pd-mcp-server', 'dist', 'index.js'),
      versions: { mcpServer: '0.8.0' },
    }));
    realFs.writeFileSync(manifest, JSON.stringify({ layoutVersion: 1, mode: 'canonical', hosts: ['openclaw'], workspaces: [oldWorkspace] }));
    realFs.writeFileSync(path.join(payloadDir, 'plugin', 'package.json'), JSON.stringify({ name: 'principles-disciple', version: '8.4.0', openclaw: { setupEntry: './dist/bundle.js' } }));
    realFs.writeFileSync(path.join(payloadDir, 'plugin', 'dist', 'bundle.js'), 'new bundle');
    vi.stubEnv('OPENCLAW_WORKSPACE', oldWorkspace);
    const previousExists = vi.mocked(fs.existsSync).getMockImplementation()!;
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const file = String(value);
      if (file === manifest || file === binding) return realFs.existsSync(file);
      return previousExists(value);
    });
    const previousRead = vi.mocked(fs.readFileSync).getMockImplementation()!;
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const file = String(value);
      if (file === manifest || file === binding) return realFs.readFileSync(file, 'utf8');
      return previousRead(value, {});
    });
    // This harness mocks the shared runtime deployment, but make the old host
    // extension move real so the old binding is unavailable at the late step.
    vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
      if (String(source) === ext) {
        realFs.mkdirSync(path.dirname(String(destination)), { recursive: true });
        realFs.renameSync(source, destination);
      }
    });
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: true });
    try {
      const result = await install({ ...baseInstallOptions, host: 'none', workspaceDir: path.join(pdHome, 'neutral-workspace') }, payloadDir, { quiet: true });
      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.hostRefreshResults).toEqual(expect.arrayContaining([expect.objectContaining({ hostId: 'openclaw', success: true, configAction: 'updated' })]));
      expect(realFs.readFileSync(path.join(ext, 'dist', 'bundle.js'), 'utf8')).toBe('new bundle');
      expect(JSON.parse(realFs.readFileSync(path.join(ext, 'package.json'), 'utf8')).version).toBe('8.4.0');
      expect(realFs.existsSync(binding)).toBe(false);
      expect(realFs.existsSync(path.join(pdHome, '.openclaw', 'principles-disciple.json'))).toBe(false);
      expect(checkOpenClawGateway).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('update commits, gateway restart succeeds → no gatewayNotice (no fake warning)', { timeout: 60_000 }, async () => {
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: true });

    const result = await install(baseInstallOptions, payloadDir, { quiet: true });

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.gatewayNotice).toBeUndefined();
  });
});
