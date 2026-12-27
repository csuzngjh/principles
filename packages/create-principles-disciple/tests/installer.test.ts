import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as childProcess from 'child_process';
import { validateWorkspacePath, verifyNativeModules, checkBuiltPlugin, ensureConversationAccess, install, resolveConsolePortBase } from '../src/installer.js';
import { checkOpenClawGateway, stopOpenClawGateway, restartOpenClawGateway } from '../src/utils/env.js';
import { setLanguage, t } from '../src/i18n.js';
import type { InstallOptions } from '../src/prompts.js';
import { productIdentityStampJson } from './helpers/payload-identity.js';

// ERR-083 (OCC-20261117T190516Z): dev machines carry a real ~/.openclaw and
// ~/.pd. The fs mocks below pass some calls through to the real filesystem,
// so without a home sandbox an installer verdict depends on whichever real
// artifacts the dev machine happens to have (CI runners have none). Redirect
// BOTH home authorities for every test in this file — HOME (the HOME-first
// precedence resolvePdHome uses) AND USERPROFILE (what os.homedir() reads on
// Windows; a HOME-only sandbox leaves those consumers on the real profile).
const actualFsForIsolation = await vi.importActual<typeof import('fs')>('fs');
const ISOLATED_HOME = actualFsForIsolation.mkdtempSync(path.join(os.tmpdir(), 'pd-installer-test-home-'));
beforeEach(() => {
  process.env.HOME = ISOLATED_HOME;
  process.env.USERPROFILE = ISOLATED_HOME;
});
afterAll(() => {
  try { actualFsForIsolation.rmSync(ISOLATED_HOME, { recursive: true, force: true }); } catch { /* Windows AV handle */ }
});

vi.mock('fs');
vi.mock('child_process', () => ({
  execFileSync: vi.fn(() => ''),
  execSync: vi.fn(() => ''),
}));
// Control the gateway detection + service-control helpers without spawning real
// processes. Spread importOriginal so other env exports (detectWorkspace, etc.)
// used elsewhere stay intact.
vi.mock('../src/utils/env.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    checkOpenClawGateway: vi.fn(),
    stopOpenClawGateway: vi.fn(),
    restartOpenClawGateway: vi.fn(),
  };
});

describe('console port base authority (PD_CONSOLE_PORT_BASE)', () => {
  const originalBase = process.env.PD_CONSOLE_PORT_BASE;
  afterEach(() => {
    if (originalBase === undefined) delete process.env.PD_CONSOLE_PORT_BASE;
    else process.env.PD_CONSOLE_PORT_BASE = originalBase;
  });

  it('defaults to the historical 3100 window', () => {
    delete process.env.PD_CONSOLE_PORT_BASE;
    expect(resolveConsolePortBase()).toBe(3100);
  });

  it('shifts the resolved base to 3300 (e.g. past a reserved port range)', () => {
    process.env.PD_CONSOLE_PORT_BASE = '3300';
    expect(resolveConsolePortBase()).toBe(3300);
  });

  it('rejects non-integer and out-of-range values loudly', () => {
    for (const invalid of ['not-a-number', '3100.5', '1023', '65001', '-1']) {
      process.env.PD_CONSOLE_PORT_BASE = invalid;
      expect(() => resolveConsolePortBase()).toThrow(/PD_CONSOLE_PORT_BASE/);
    }
  });
});

describe('validateWorkspacePath security guard', () => {
  it('accepts path within workspace', () => {
    const workspace = '/home/user/workspace';
    const target = '/home/user/workspace/file.md';
    expect(() => validateWorkspacePath(target, workspace)).not.toThrow();
  });

  it('accepts workspace root itself', () => {
    const workspace = '/home/user/workspace';
    expect(() => validateWorkspacePath(workspace, workspace)).not.toThrow();
  });

  it('rejects path traversal with ..', () => {
    const workspace = '/home/user/workspace';
    const maliciousPath = '/home/user/workspace/../etc/passwd';
    expect(() => validateWorkspacePath(maliciousPath, workspace)).toThrow(/Security error/);
  });

  it('rejects path outside workspace', () => {
    const workspace = '/home/user/workspace';
    const outsidePath = '/home/otheruser/file';
    expect(() => validateWorkspacePath(outsidePath, workspace)).toThrow(/Security error/);
  });

  it('rejects absolute path traversal', () => {
    const workspace = '/home/user/workspace';
    const maliciousPath = '/etc/passwd';
    expect(() => validateWorkspacePath(maliciousPath, workspace)).toThrow(/Security error/);
  });

  it('handles trailing separators correctly', () => {
    const workspace = '/home/user/workspace/';
    const target = '/home/user/workspace/file.md';
    expect(() => validateWorkspacePath(target, workspace)).not.toThrow();
  });
});

describe('Native module verification', () => {
  const mockExecFileSync = vi.mocked(childProcess.execFileSync);

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSync.mockImplementation(() => '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifyNativeModules succeeds when modules are loadable', () => {
    const cwd = '/test/path';
    const mockExistsSync = vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      return p.toString().includes('better-sqlite3');
    });

    expect(() => verifyNativeModules(cwd, 'Test')).not.toThrow();

    expect(mockExistsSync).toHaveBeenCalled();
    expect(mockExecFileSync).toHaveBeenCalled();
  });

  it('verifyNativeModules skips missing modules', () => {
    const cwd = '/test/path';
    const mockExistsSync = vi.spyOn(fs, 'existsSync').mockReturnValue(false);

    expect(() => verifyNativeModules(cwd, 'Test')).not.toThrow();

    expect(mockExistsSync).toHaveBeenCalled();
  });

  it('verifyNativeModules throws when module fails to load', () => {
    const cwd = '/test/path';
    const mockExistsSync = vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      return p.toString().includes('better-sqlite3');
    });
    mockExecFileSync.mockImplementation(() => {
      throw new Error('Cannot load native module');
    });

    expect(() => verifyNativeModules(cwd, 'Test')).toThrow(/require probe/);
  });
});

describe('checkBuiltPlugin validation', () => {
  const mockReadFileSync = vi.spyOn(fs, 'readFileSync');
  const mockExistsSync = vi.spyOn(fs, 'existsSync');

  beforeEach(() => {
    vi.clearAllMocks();
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      activation: { onCapabilities: ['hook'] },
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts valid plugin manifest', async () => {
    const pluginDir = '/test/plugin';
    
    await expect(checkBuiltPlugin(pluginDir)).resolves.not.toThrow();
  });

  it('rejects missing dist directory', async () => {
    mockExistsSync.mockImplementation((p) => {
      return !p.toString().includes('dist');
    });

    await expect(checkBuiltPlugin('/test/plugin')).rejects.toThrow(/Built plugin files missing/);
  });

  it('rejects missing activation object', async () => {
    mockReadFileSync.mockReturnValue(JSON.stringify({}));

    await expect(checkBuiltPlugin('/test/plugin')).rejects.toThrow(/openclaw.plugin.json is missing activation object/);
  });

  it('rejects missing hook capability', async () => {
    mockReadFileSync.mockReturnValue(JSON.stringify({
      activation: { onCapabilities: ['other'] },
    }));

    await expect(checkBuiltPlugin('/test/plugin')).rejects.toThrow(/does not include "hook"/);
  });
});

describe('ensureConversationAccess — PRI-343', () => {
  it('sets hooks.allowConversationAccess to true when missing', () => {
    const config = {
      plugins: {
        allow: ['principles-disciple'],
        entries: {
          'principles-disciple': {
            enabled: true,
            model: 'gpt-4',
            provider: 'openai',
            hooks: {},
          },
        },
      },
    };

    const result = ensureConversationAccess(config);
    const pdEntry = (result.plugins as Record<string, unknown>).entries as Record<string, unknown>;
    const entry = pdEntry['principles-disciple'] as Record<string, unknown>;
    const hooks = entry.hooks as Record<string, unknown>;

    expect(hooks.allowConversationAccess).toBe(true);
    // Other fields preserved
    expect(entry.enabled).toBe(true);
    expect(entry.model).toBe('gpt-4');
    expect(entry.provider).toBe('openai');
  });

  it('is idempotent when allowConversationAccess is already true', () => {
    const config = {
      plugins: {
        allow: ['principles-disciple'],
        entries: {
          'principles-disciple': {
            enabled: true,
            hooks: { allowConversationAccess: true },
          },
        },
      },
    };

    const result = ensureConversationAccess(config);
    const pdEntry = (result.plugins as Record<string, unknown>).entries as Record<string, unknown>;
    const entry = pdEntry['principles-disciple'] as Record<string, unknown>;
    const hooks = entry.hooks as Record<string, unknown>;

    expect(hooks.allowConversationAccess).toBe(true);
    expect(entry.enabled).toBe(true);
  });

  it('creates hooks object when hooks field is completely absent', () => {
    const config = {
      plugins: {
        allow: ['principles-disciple'],
        entries: {
          'principles-disciple': {
            enabled: true,
            model: 'gpt-4',
            // hooks field does not exist at all
          },
        },
      },
    };

    const result = ensureConversationAccess(config);
    const pdEntry = (result.plugins as Record<string, unknown>).entries as Record<string, unknown>;
    const entry = pdEntry['principles-disciple'] as Record<string, unknown>;
    const hooks = entry.hooks as Record<string, unknown>;

    expect(hooks.allowConversationAccess).toBe(true);
    // Other fields preserved
    expect(entry.enabled).toBe(true);
    expect(entry.model).toBe('gpt-4');
  });
});

const baseInstallOptions: InstallOptions = {
  language: 'en',
  mode: 'smart',
  // Not a literal '/tmp/...': install() refuses a POSIX-rooted workspace
  // pointer on win32 (isUsableWorkspacePointer) before any step under test.
  workspaceDir: path.join(os.tmpdir(), 'pd-test-ws'),
  channels: [],
  overwriteConfig: false,
  host: 'openclaw',
  stopGateway: false,
};

describe('install() gateway lock pre-flight', () => {
  // Pin English so string assertions on operator-visible failure text are
  // deterministic (the catch block now routes through t()).
  let savedLang: 'zh' | 'en';
  let savedLegacyNpmInstall: string | undefined;

  // Real on-disk fixture shaped like the npm-distributed package (all
  // component directories present with package.json + dist, plus the
  // `_release/` product-identity stamp the npm publish train writes), so the
  // form-gate passes and the install flow reaches the step under test.
  // Replaces the old '/nonexistent/plugin' fixture, which the
  // npm_bundle_incomplete form-gate now (correctly) refuses before the
  // gateway step. 'fs' is auto-mocked at module scope, so the fixture
  // resolves the REAL fs via importActual inside beforeEach.
  let npmBundleFixtureDir: string;
  const completeNpmBundlePluginDir = () => npmBundleFixtureDir;

  beforeEach(async () => {
    vi.clearAllMocks();
    savedLang = 'zh';
    savedLegacyNpmInstall = process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    process.env.PD_ALLOW_LEGACY_NPM_INSTALL = '1';
    setLanguage('en');
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    // Legacy source/maintenance marker presence must reflect the real throwaway fixture.
    vi.mocked(fs.lstatSync).mockImplementation((value) => {
      const file = String(value);
      return /(?:principle_training_state\.json|legacy-ledger-maintenance\.json|state\.db)$/.test(file) ? actualFs.lstatSync(file) as never : undefined as never;
    });
    const actualOs = await vi.importActual<typeof import('node:os')>('node:os');
    const realPath = await vi.importActual<typeof import('node:path')>('node:path');
    npmBundleFixtureDir = actualFs.mkdtempSync(realPath.join(actualFs.realpathSync.native(actualOs.tmpdir()), 'pd-npm-bundle-'));
    for (const component of ['core', 'host-runtime', 'codex-adapter', 'plugin', 'pd-cli', 'console', 'install-layout', 'release-manager', 'pd-mcp-server']) {
      actualFs.mkdirSync(realPath.join(npmBundleFixtureDir, component, 'dist'), { recursive: true });
      actualFs.writeFileSync(realPath.join(npmBundleFixtureDir, component, 'package.json'), JSON.stringify({ name: `@principles/${component}`, version: '0.0.0' }));
    }
    actualFs.writeFileSync(realPath.join(npmBundleFixtureDir, 'pd-mcp-server', 'dist', 'index.js'), 'export {};');
    // Exact-shape components the form-gate checks beyond package.json+dist
    // (mirror of installBundledReleaseManagerPackage / installConsole demands).
    actualFs.mkdirSync(realPath.join(npmBundleFixtureDir, 'release-manager', 'dist', 'update'), { recursive: true });
    actualFs.writeFileSync(realPath.join(npmBundleFixtureDir, 'release-manager', 'dist', 'update', 'release-manager-authority.js'), 'export {};');
    actualFs.writeFileSync(realPath.join(npmBundleFixtureDir, 'release-manager', 'dist', 'update', 'console-surface.js'), 'export {};');
    actualFs.mkdirSync(realPath.join(npmBundleFixtureDir, 'console', 'dist', 'web'), { recursive: true });
    actualFs.writeFileSync(realPath.join(npmBundleFixtureDir, 'console', 'dist', 'server.js'), 'export {};');
    actualFs.writeFileSync(realPath.join(npmBundleFixtureDir, 'console', 'dist', 'web', 'index.html'), '<html></html>');
    // PRI-874: a real npm-distributed payload is stamped at publish time
    // (`Stamp npm payload product identity` + the packed-tarball verification in
    // publish-npm.yml). The fixture has to model that, or the installer's
    // fail-closed identity pre-flight refuses the payload before the gateway step
    // these tests are about.
    actualFs.mkdirSync(realPath.join(npmBundleFixtureDir, '_release'), { recursive: true });
    actualFs.writeFileSync(
      realPath.join(npmBundleFixtureDir, '_release', 'product-identity.json'),
      productIdentityStampJson('1.74.1'),
    );
    // The fixture is REAL on disk, but 'fs' is auto-mocked, so delegate the reads
    // the install flow performs to the real fs as well. Delegating ONLY
    // existsSync (as this harness used to) left readFileSync answering `undefined`
    // for every path it does not model, which turned real payload reads — the
    // identity stamp and the component manifest among them — into TypeErrors
    // instead of exercising the flow. Tests that need different bytes (the two
    // self-contained-payload refusals below) still override this per-case.
    vi.mocked(fs.existsSync).mockImplementation((value) => actualFs.existsSync(String(value)));
    vi.mocked(fs.readFileSync).mockImplementation((value) => (
      actualFs.existsSync(String(value))
        ? actualFs.readFileSync(String(value), 'utf8')
        : JSON.stringify({ name: '@principles/plugin', version: '0.0.0' })
    ));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(fs.existsSync).mockReset();
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(fs.readdirSync).mockReset();
    vi.mocked(fs.statSync).mockReset();
    if (savedLegacyNpmInstall === undefined) delete process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    else process.env.PD_ALLOW_LEGACY_NPM_INSTALL = savedLegacyNpmInstall;
    setLanguage(savedLang);
    if (npmBundleFixtureDir) {
      const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    // Legacy source/maintenance marker presence must reflect the real throwaway fixture.
    vi.mocked(fs.lstatSync).mockImplementation((value) => {
      const file = String(value);
      return /(?:principle_training_state\.json|legacy-ledger-maintenance\.json|state\.db)$/.test(file) ? actualFs.lstatSync(file) as never : undefined as never;
    });
      actualFs.rmSync(npmBundleFixtureDir, { recursive: true, force: true });
    }
  });

  it('refuses a wrong-ABI release before gateway control or filesystem mutation', async () => {
    delete process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      schemaVersion: 1,
      platform: process.platform,
      arch: process.arch,
      nodeAbi: process.versions.modules === '999999' ? '999998' : '999999',
    }));

    const result = await install(baseInstallOptions, '/asset', { quiet: true });

    expect(result).toMatchObject({
      success: false,
      reason: 'self_contained_asset_target_mismatch',
      component: 'Release asset',
    });
    expect(checkOpenClawGateway).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
    expect(fs.cpSync).not.toHaveBeenCalled();
    expect(fs.renameSync).not.toHaveBeenCalled();
  });

  it('refuses a missing source dependency before gateway control or filesystem mutation', async () => {
    delete process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const s = String(value);
      // The fixture payload carries no embedded product identity stamp —
      // pretending it exists would trip the fail-closed identity parser.
      if (s.endsWith(path.join('_release', 'product-identity.json'))) return false;
      return !s.endsWith(path.join('node_modules', 'missing-runtime'));
    });
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const filePath = String(value);
      if (filePath.endsWith(path.join('_release', 'asset.json'))) {
        return JSON.stringify({ schemaVersion: 1, platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules });
      }
      if (filePath.endsWith(path.join('_release', 'manifest.json'))) {
        return JSON.stringify({ schemaVersion: 1, files: [] });
      }
      return JSON.stringify({ dependencies: { 'missing-runtime': '1.0.0' } });
    });
    vi.mocked(fs.statSync).mockReturnValue(actualFs.statSync(process.cwd()));
    vi.mocked(fs.readdirSync).mockReturnValue([]);

    const result = await install(baseInstallOptions, '/asset', { quiet: true });

    expect(result).toMatchObject({
      success: false,
      reason: 'self_contained_runtime_dependency_missing',
      component: 'Core',
      dependency: 'missing-runtime',
    });
    expect(checkOpenClawGateway).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
    expect(fs.cpSync).not.toHaveBeenCalled();
    expect(fs.renameSync).not.toHaveBeenCalled();
  });

  // cli-5: the abort path must NOT mutate — gateway is never stopped and no
  // install step runs. This is the core fix: the old code warned + proceeded
  // into a known-likely EPERM; now non-interactive mode refuses cleanly.
  it('aborts cleanly (no mutation) when gateway is running in non-interactive mode without --stop-gateway', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });

    const result = await install({ ...baseInstallOptions, stopGateway: false }, completeNpmBundlePluginDir(), { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^gateway_running_aborted:/);
    // No mutation: gateway never stopped, restart never invoked.
    expect(stopOpenClawGateway).not.toHaveBeenCalled();
    expect(restartOpenClawGateway).not.toHaveBeenCalled();
  });

  // Regression: `--yes` is non-interactive but NOT json (quiet=false, human
  // output on). interactive must follow nonInteractive, NOT quiet — otherwise
  // a `--yes` run with the gateway up would hang on an interactive prompt.
  it('--yes mode (quiet=false, nonInteractive=true) aborts without prompting when the gateway is running', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });

    // quiet=false (not --json), nonInteractive=true (--yes): must NOT prompt.
    const result = await install({ ...baseInstallOptions, stopGateway: false }, completeNpmBundlePluginDir(), { quiet: false, nonInteractive: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^gateway_running_aborted:/);
    expect(stopOpenClawGateway).not.toHaveBeenCalled();
  });

  it('--stop-gateway stops the gateway and restarts it even when a later step fails (finally)', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: true });

    // completeNpmBundlePluginDir passes the form-gate; checkBuiltPlugin then
    // throws on the mocked plugin manifest ("Built plugin files missing")
    // -> catch -> finally(restart). Verifies restart runs on failure too.
    const result = await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });

    expect(stopOpenClawGateway).toHaveBeenCalledTimes(1);
    expect(restartOpenClawGateway).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
  });

  it.each([
    ['unreadable', '{broken'],
    ['another live installer', JSON.stringify({ enabledBefore: true, committed: false, installerPid: process.ppid })],
  ])('keeps a stopped Gateway closed when maintenance cannot claim the %s marker', async (_label, content) => {
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const { getPdDir } = await import('../src/mvp-config.js');
    const pdHome = getPdDir();
    realFs.mkdirSync(pdHome, { recursive: true });
    const marker = path.join(pdHome, 'legacy-ledger-maintenance.json');
    realFs.writeFileSync(marker, content);
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: true });
    try {
      const result = await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });
      expect(result.success).toBe(false);
      expect(result.reason).toBe('legacy_ledger_maintenance_not_quiescent');
      expect(stopOpenClawGateway).toHaveBeenCalledTimes(1);
      expect(restartOpenClawGateway).not.toHaveBeenCalled();
      expect(realFs.readFileSync(marker,'utf8')).toBe(content);
    } finally { realFs.unlinkSync(marker); }
  });

  // PRI-726 failure isolation: a FAILED install is never wrapped in a
  // success-shaped gatewayNotice — the payload did not commit, so "degraded
  // success" would be a lie. The restart failure stays log-only here; the
  // notice rides SUCCESS results only (see installer-gateway-notice.test.ts).
  it('does not attach gatewayNotice when the install itself failed (even if the restart also failed)', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: false, error: 'openclaw gateway start failed: spawn ENOENT' });

    const result = await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });

    expect(result.success).toBe(false);
    expect(result.gatewayNotice).toBeUndefined();
    expect(restartOpenClawGateway).toHaveBeenCalledTimes(1);
  });

  // PRI-944 cli-7 gap: this refusal branch had NO installer-level test at all
  // (every gateway test mocked ok:true). The stop now comes back classified, and
  // the operator instruction must follow the class: a verified-still-running
  // gateway means "go stop it by hand"; an unconfirmed stop means "wait and
  // retry" — telling the Owner to manually stop a gateway that already exited
  // is a lie about their machine.
  it('refuses with the manual-stop next action when the gateway is verified still running', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({
      ok: false,
      reason: 'gateway_still_running',
      error: 'openclaw gateway stop failed: x — verified for 30s: gateway port 18789 (pid 33584) is still listening, so the gateway did not stop',
    });

    const result = await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^gateway_stop_failed:/);
    expect(result.nextAction).toBe(t('gateway_stop_failed_next'));
    // cli-5: refused before mutating anything.
    expect(result.components).toEqual({ plugin: 'skipped', cli: 'skipped', console: 'skipped' });
    expect(fs.renameSync).not.toHaveBeenCalled();
  });

  it('refuses with a retry (not manual-stop) next action when the stop is merely unconfirmed', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({
      ok: false,
      reason: 'stop_confirmation_timeout',
      error: 'openclaw gateway stop failed: ETIMEDOUT — verified for 30s: the process was still running when the window expired',
    });

    const result = await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^gateway_stop_failed:/);
    expect(result.nextAction).toBe(t('gateway_stop_unconfirmed_next'));
    expect(result.components).toEqual({ plugin: 'skipped', cli: 'skipped', console: 'skipped' });
  });

  // An effect that could not be measured must NOT come back as "the gateway is
  // probably still exiting" — that is a claim about a state we just said we
  // could not observe. It keeps the manual-stop advice.
  it('refuses with the manual-stop next action when the stopped effect could not be measured', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({
      ok: false,
      reason: 'verification_unavailable',
      error: 'openclaw gateway stop failed: x — the gateway port was not observable, so its stopped state could not be verified',
    });

    const result = await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^gateway_stop_failed:/);
    expect(result.nextAction).toBe(t('gateway_stop_failed_next'));
    expect(result.components).toEqual({ plugin: 'skipped', cli: 'skipped', console: 'skipped' });
  });

  // The refusal must be able to say WHERE it measured: the gate hands the
  // stop leg the pre-flight status it already paid for (port + pid), so the
  // effect check verifies against the gateway we saw, not a re-read config.
  it('passes the observed gateway status to the stop leg', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({ ok: true });
    vi.mocked(restartOpenClawGateway).mockResolvedValue({ ok: true });

    await install({ ...baseInstallOptions, stopGateway: true }, completeNpmBundlePluginDir(), { quiet: true });

    expect(stopOpenClawGateway).toHaveBeenCalledWith(
      { isRunning: true, port: 18789, pid: 33584 },
      { requireProcessExit: false },
    );
  });



  it('hostless explicit Service Host migration discovers the authoritative OpenClaw binding and refuses before mutation', async () => {
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const workspaceDir = path.join(ISOLATED_HOME, 'migration workspace with spaces');
    const pdHome = path.join(ISOLATED_HOME, '.pd');
    const openclawHome = path.join(ISOLATED_HOME, '.openclaw');
    actualFs.mkdirSync(workspaceDir, { recursive: true });
    actualFs.mkdirSync(pdHome, { recursive: true });
    actualFs.mkdirSync(openclawHome, { recursive: true });
    actualFs.writeFileSync(path.join(pdHome, 'install.json'), JSON.stringify({
      layoutVersion: 1,
      mode: 'canonical',
      hosts: [],
      workspaces: [workspaceDir],
    }), 'utf8');
    actualFs.writeFileSync(path.join(openclawHome, 'principles-disciple.json'), JSON.stringify({ workspace: workspaceDir }), 'utf8');
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });

    try {
      const result = await install({
        ...baseInstallOptions,
        host: 'none',
        workspaceDir: path.join(ISOLATED_HOME, 'neutral-workspace'),
        serviceHost: { intent: 'enable', source: 'explicit_flag' },
        stopGateway: false,
      }, completeNpmBundlePluginDir(), { quiet: false, nonInteractive: true });

      expect(result.success).toBe(false);
      expect(result.reason).toMatch(/^gateway_running_aborted:/);
      expect(result.components).toEqual({ plugin: 'skipped', cli: 'skipped', console: 'skipped' });
      expect(checkOpenClawGateway).toHaveBeenCalledTimes(1);
      expect(stopOpenClawGateway).not.toHaveBeenCalled();
      expect(fs.renameSync).not.toHaveBeenCalled();
    } finally {
      actualFs.rmSync(workspaceDir, { recursive: true, force: true });
      actualFs.rmSync(pdHome, { recursive: true, force: true });
      actualFs.rmSync(openclawHome, { recursive: true, force: true });
    }
  });

  it('hostless migration requires process-exit stop evidence; stop failure leaves the manifest byte-for-byte unchanged', async () => {
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const workspaceDir = path.join(ISOLATED_HOME, 'migration workspace strict');
    const pdHome = path.join(ISOLATED_HOME, '.pd');
    const openclawHome = path.join(ISOLATED_HOME, '.openclaw');
    const manifestPath = path.join(pdHome, 'install.json');
    actualFs.mkdirSync(workspaceDir, { recursive: true });
    actualFs.mkdirSync(pdHome, { recursive: true });
    actualFs.mkdirSync(openclawHome, { recursive: true });
    actualFs.writeFileSync(manifestPath, JSON.stringify({
      layoutVersion: 1,
      mode: 'canonical',
      hosts: [],
      workspaces: [workspaceDir],
    }, null, 2) + '\n', 'utf8');
    actualFs.writeFileSync(path.join(openclawHome, 'principles-disciple.json'), JSON.stringify({ workspace: workspaceDir }), 'utf8');
    const manifestBefore = actualFs.readFileSync(manifestPath, 'utf8');
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: true, port: 18789, pid: 33584 });
    vi.mocked(stopOpenClawGateway).mockResolvedValue({
      ok: false,
      reason: 'stop_confirmation_timeout',
      error: 'exit could not be confirmed',
    });

    try {
      const result = await install({
        ...baseInstallOptions,
        host: 'none',
        workspaceDir: path.join(ISOLATED_HOME, 'neutral-workspace'),
        serviceHost: { intent: 'enable', source: 'explicit_flag' },
        stopGateway: true,
      }, completeNpmBundlePluginDir(), { quiet: false, nonInteractive: true });

      expect(result.success).toBe(false);
      expect(result.reason).toMatch(/^gateway_stop_failed:/);
      expect(stopOpenClawGateway).toHaveBeenCalledWith(
        { isRunning: true, port: 18789, pid: 33584 },
        { requireProcessExit: true },
      );
      expect(actualFs.readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
      expect(fs.renameSync).not.toHaveBeenCalled();
    } finally {
      actualFs.rmSync(workspaceDir, { recursive: true, force: true });
      actualFs.rmSync(pdHome, { recursive: true, force: true });
      actualFs.rmSync(openclawHome, { recursive: true, force: true });
    }
  });

  // ERR-046 / rc-9: when install fails before a backup is created, the result
  // must NOT claim "Previous install has been restored" (the old misleading
  // success-shaped message). backupDir stays null -> "not modified" branch.
  it('reports "not modified" (never "restored") when install fails before a backup is created', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: false });

    const result = await install(baseInstallOptions, completeNpmBundlePluginDir(), { quiet: true });

    expect(result.success).toBe(false);
    expect(result.reason).toMatch(/^install_failed_before_mutation:/);
    expect(result.error).toMatch(/not modified/);
    expect(result.error).not.toMatch(/has been restored/);
  });
});

// ---------------------------------------------------------------------------
// CP-6 / CP-9 (install-upgrade investigation 2026-09-05): honest failure
// semantics for a fresh install that dies mid-deployment, and early workspace
// creation.
// ---------------------------------------------------------------------------

describe('install() failure-path honesty (CP-6) and workspace creation (CP-9)', () => {
  let savedLegacyNpmInstall: string | undefined;
  let realExistsSync: (path: string) => boolean;
  // Real on-disk npm-bundle fixture (same shape the form-gate demands), so
  // the merged npm-distributed shape gate passes and the flow reaches the
  // deployment steps under test. Same pattern as the gateway pre-flight
  // suite's npmBundleFixtureDir.
  let fixtureDir: string;
  let deployedPhase = false;

  beforeEach(async () => {
    vi.clearAllMocks();
    savedLegacyNpmInstall = process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    process.env.PD_ALLOW_LEGACY_NPM_INSTALL = '1';
    setLanguage('en');
    deployedPhase = false;
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    // Legacy source/maintenance marker presence must reflect the real throwaway fixture.
    vi.mocked(fs.lstatSync).mockImplementation((value) => {
      const file = String(value);
      return /(?:principle_training_state\.json|legacy-ledger-maintenance\.json|state\.db)$/.test(file) ? actualFs.lstatSync(file) as never : undefined as never;
    });
    realExistsSync = (p: string) => actualFs.existsSync(p);
    const actualOs = await vi.importActual<typeof import('node:os')>('node:os');
    const realPath = await vi.importActual<typeof import('node:path')>('node:path');
    fixtureDir = actualFs.mkdtempSync(realPath.join(actualFs.realpathSync.native(actualOs.tmpdir()), 'pd-cp6-npm-bundle-'));
    for (const component of ['core', 'host-runtime', 'codex-adapter', 'plugin', 'pd-cli', 'console', 'install-layout', 'release-manager', 'pd-mcp-server']) {
      actualFs.mkdirSync(realPath.join(fixtureDir, component, 'dist'), { recursive: true });
      actualFs.writeFileSync(realPath.join(fixtureDir, component, 'package.json'), JSON.stringify({ name: `@principles/${component}`, version: '0.0.0' }));
    }
    actualFs.writeFileSync(realPath.join(fixtureDir, 'pd-mcp-server', 'dist', 'index.js'), 'export {};');
    actualFs.writeFileSync(realPath.join(fixtureDir, 'plugin', 'openclaw.plugin.json'), JSON.stringify({ name: 'principles-disciple', activation: { onCapabilities: ['hook'] } }));
    actualFs.mkdirSync(realPath.join(fixtureDir, 'release-manager', 'dist', 'update'), { recursive: true });
    actualFs.writeFileSync(realPath.join(fixtureDir, 'release-manager', 'dist', 'update', 'release-manager-authority.js'), 'export {};');
    actualFs.writeFileSync(realPath.join(fixtureDir, 'release-manager', 'dist', 'update', 'console-surface.js'), 'export {};');
    actualFs.mkdirSync(realPath.join(fixtureDir, 'console', 'dist', 'web'), { recursive: true });
    actualFs.writeFileSync(realPath.join(fixtureDir, 'console', 'dist', 'server.js'), 'export {};');
    actualFs.writeFileSync(realPath.join(fixtureDir, 'console', 'dist', 'web', 'index.html'), '<html></html>');
    // PRI-874: the fixture must carry the embedded product identity stamp a
    // real train payload has, or install() refuses it at the identity gate
    // before the deployment steps under test. Written through the REAL fs
    // handle ('fs' is auto-mocked here; writes through it are no-ops).
    actualFs.mkdirSync(realPath.join(fixtureDir, '_release'), { recursive: true });
    actualFs.writeFileSync(realPath.join(fixtureDir, '_release', 'product-identity.json'), productIdentityStampJson('1.74.1'));
    // Form gate + deployment source probes resolve against the REAL fixture.
    vi.mocked(fs.existsSync).mockImplementation((value) => actualFs.existsSync(String(value)));
    vi.mocked(fs.readdirSync).mockReturnValue([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(fs.existsSync).mockReset();
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(fs.readdirSync).mockReset();
    if (savedLegacyNpmInstall === undefined) delete process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
    else process.env.PD_ALLOW_LEGACY_NPM_INSTALL = savedLegacyNpmInstall;
    if (fixtureDir) {
      const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    // Legacy source/maintenance marker presence must reflect the real throwaway fixture.
    vi.mocked(fs.lstatSync).mockImplementation((value) => {
      const file = String(value);
      return /(?:principle_training_state\.json|legacy-ledger-maintenance\.json|state\.db)$/.test(file) ? actualFs.lstatSync(file) as never : undefined as never;
    });
      actualFs.rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = '';
    }
  });

  /**
   * Fresh-install destination gating on top of the real-fs delegation: the
   * runtime tree and the OpenClaw extension copy read as ABSENT until the
   * first deployment mutation flips the phase — so backupExistingInstall
   * sees a fresh machine while the catch-block cleanup sees the residue.
   * Deeper runtime probes (native-module verification) only happen after a
   * component landed, so they see the deployed phase too.
   */
  function mockFreshInstallDestinations(realExistsSync: (path: string) => boolean): void {
    deployedPhase = false;
    vi.mocked(fs.existsSync).mockImplementation((value) => {
      const s = String(value);
      // Fresh install: no install manifest on this machine.
      if (s.endsWith('install.json')) return false;
      if (/\.pd[/\\]runtime$/.test(s) || /extensions[/\\]principles-disciple$/.test(s)) return deployedPhase;
      if (/\.pd[/\\]runtime/.test(s)) return deployedPhase && realExistsSync(s);
      return realExistsSync(s);
    });
  }

  function mockPluginManifestReads(): void {
    vi.mocked(fs.readFileSync).mockImplementation((value) => {
      const filePath = String(value);
      if (filePath.endsWith('openclaw.plugin.json')) {
        return JSON.stringify({ name: 'principles-disciple', activation: { onCapabilities: ['hook'] } });
      }
      // PRI-874: the identity gate parses this stamp strictly — answer with
      // the same content the fixture carries on real disk above.
      if (filePath.endsWith(path.join('_release', 'product-identity.json'))) {
        return productIdentityStampJson('1.74.1');
      }
      if (filePath.endsWith('install.json')) throw new Error(`ENOENT: ${filePath}`);
      return JSON.stringify({ name: 'pd-cli', version: '1.74.1', openclaw: { setupEntry: './dist/bundle.js' } });
    });
  }

  function expectFreshCleanupRemovedRoots(): void {
    expect(fs.rmSync).toHaveBeenCalledWith(
      expect.stringMatching(/\.pd[/\\]runtime$/),
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(fs.rmSync).toHaveBeenCalledWith(
      expect.stringMatching(/extensions[/\\]principles-disciple$/),
      expect.objectContaining({ recursive: true, force: true }),
    );
  }

  it('cleans up deployed runtime dirs and reports truth when a FRESH install fails mid-deployment (CP-6)', async () => {
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: false });
    // Fresh install: runtime + extension destinations absent (no backup
    // safety net). The form gate passes against the real fixture; the first
    // component copy dies mid-deployment with a non-lock error.
    mockFreshInstallDestinations(realExistsSync);
    mockPluginManifestReads();
    vi.mocked(fs.cpSync).mockImplementation(() => {
      deployedPhase = true; // the copy is the mutation — targets now "on disk"
      throw new Error('EPIPE: broken pipe during copy');
    });

    const result = await install({ ...baseInstallOptions }, fixtureDir, { quiet: true });

    expect(result.success).toBe(false);
    // Truthful reason: mutation happened, fresh install, residue cleaned.
    expect(result.reason).toMatch(/^install_failed_unactivated_cleaned:/);
    expect(result.error).toMatch(/removed/);
    expect(result.error).not.toMatch(/not modified/);
    // The deployment roots this run created were removed (rc-9 observable).
    expectFreshCleanupRemovedRoots();
  });

  it('still cleans residue when a LOCK-SHAPED error fires AFTER core landed on disk (PR #1526 review P2)', async () => {
    // The old cleanup condition excluded EPERM/EACCES/EBUSY from
    // cleanUnactivatedFreshInstall on the assumption lock errors only fire
    // BEFORE any mutation. They do not: core deploys fine, then a later
    // cpSync dies with EACCES — and the old code left the residue behind a
    // "No changes were made" report. Cleanup must key on mutationStarted
    // (actual write state), not on the error class.
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: false });
    mockFreshInstallDestinations(realExistsSync);
    mockPluginManifestReads();
    // First cpSync (core deploy) succeeds — core IS on disk when the failure
    // hits; the second (host-runtime deploy) dies with a lock-shaped EACCES.
    let cpCalls = 0;
    vi.mocked(fs.cpSync).mockImplementation((_src, _dest, _options) => {
      cpCalls += 1;
      deployedPhase = true; // core landed on disk before the failure
      if (cpCalls > 1) throw new Error('EACCES: permission denied, copyfile');
    });

    const result = await install({ ...baseInstallOptions }, fixtureDir, { quiet: true });

    expect(result.success).toBe(false);
    // Truthful reason: mutation happened and residue was cleaned — NOT
    // install_aborted_lock / "No changes were made".
    expect(result.reason).toMatch(/^install_failed_unactivated_cleaned:/);
    expect(result.error).toMatch(/removed/);
    expect(result.error).not.toMatch(/not modified/);
    // The deployment roots this run created were removed (rc-9 observable).
    expectFreshCleanupRemovedRoots();
  });

  it('creates the workspace directory early, inside the unified failure boundary (CP-9 + review R1)', async () => {
    // The workspace must exist before console verification / pd runtime init
    // consume it, and its creation failure must surface as a structured
    // InstallResult instead of a bare rejection. Verified against the REAL
    // filesystem (fs-extra is not mocked; throwaway temp dirs).
    vi.mocked(checkOpenClawGateway).mockResolvedValue({ isRunning: false });
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realPath = await vi.importActual<typeof import('node:path')>('node:path');
    const realOs = await vi.importActual<typeof import('node:os')>('node:os');
    const wsRoot = realFs.mkdtempSync(realPath.join(realFs.realpathSync.native(realOs.tmpdir()), 'pd-cp9-'));
    const workspaceDir = realPath.join(wsRoot, 'ws', 'nested');
    try {
      // Deterministic mid-flow failure AFTER ensureDir: the form gate passes
      // against the real fixture, and the run then stops at the
      // release-manager authority smoke (its installed path is forced
      // absent — the module is never really imported in a test).
      vi.mocked(fs.existsSync).mockImplementation((value) => {
        const s = String(value);
        if (s.endsWith('install.json')) return false;
        if (s.includes(path.join('.pd', 'runtime', 'release-manager'))) return false;
        return realExistsSync(s);
      });
      mockPluginManifestReads();
      const result = await install({ ...baseInstallOptions, workspaceDir }, fixtureDir, { quiet: true });
      expect(result.success).toBe(false);
      expect(result.reason).not.toMatch(/^npm_bundle_incomplete:/);
      expect(realFs.existsSync(workspaceDir)).toBe(true);
    } finally {
      realFs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
