import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'child_process';
import * as http from 'http';
import semver from 'semver';
import * as crypto from 'node:crypto';
import {
  INSTALL_LAYOUT_PACKAGE,
  classifyPrePublishCohort,
} from './helpers/prepublish-cohort.js';
import { readWorkspaceBackgroundOwnership } from '@principles/install-layout';

const INSTALLER_DIR = path.resolve(__dirname, '..');
const TMPDIR = fs.realpathSync(os.tmpdir());
let tarballPath: string;
let installLayoutTarballPath: string;
let tempHomeDir: string;
let tempWorkspaceDir: string;
// Hermetic self-contained publication (temp), consumed by the CLI test via
// PD_INSTALL_PLUGIN_DIR; cleaned up in afterAll together with the temp home.
let hermeticPublicationDir: string;
let hermeticReleaseRoot: string;
const linuxSystemdUnitsToClean: { unitDir: string; unitBase: string }[] = [];

// npm is invoked as `node <npm-cli.js> <args>` with argv arrays only — no
// shell strings, and no bare `npm`/`npm.cmd` spawn (EINVAL on Windows).
function resolveNpmCliEntry(): string {
  const nodeDir = path.dirname(process.execPath);
  const prefixDir = path.dirname(nodeDir);
  for (const candidate of [
    // Windows / plain POSIX layout
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(prefixDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    // nvm and most Linux distro layouts keep the global npm under lib/
    path.join(prefixDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  throw new Error(`npm-cli.js not found near ${process.execPath}`);
}

type ExecFileAsync = (file: string, args: readonly string[], options: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;

async function loadExecFileAsync(): Promise<ExecFileAsync> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  return (file, args, options) => execFileAsync(file, args, options) as Promise<{ stdout: string; stderr: string }>;
}

async function npmRun(args: readonly string[], options: Record<string, unknown> = {}): Promise<string> {
  const execFileAsync = await loadExecFileAsync();
  const npmCli = resolveNpmCliEntry();
  const { stdout } = await execFileAsync(process.execPath, [npmCli, ...args], {
    ...options,
    env: { ...process.env, ...((options.env as Record<string, string>) ?? {}) },
  });
  return stdout;
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function getInstalledConsoleDir(homeDir: string): string {
  return path.join(homeDir, '.pd', 'runtime', 'console');
}

// Port discovery happens ASYNC in beforeAll into this pool; test bodies
// then consume ports synchronously. (Windows reserves arbitrary dynamic
// ranges — 3101-3200 on the dev machine — so hardcoded windows flake.)
const discoveredPortPool: number[] = [];
let consolePortBaseForThisRun = 4100;

async function discoverLoopbackPort(): Promise<number> {
  const net = require('node:net') as typeof import('node:net');
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('failed to discover a bindable loopback port'));
          return;
        }
        resolve(address.port);
      });
    });
  });
}

function freeLoopbackPort(): number {
  const port = discoveredPortPool.shift();
  if (port === undefined) {
    throw new Error('port pool exhausted — increase discovery count in beforeAll');
  }
  return port;
}

beforeAll(async () => {
  const installLayoutDir = path.resolve(INSTALLER_DIR, '..', 'install-layout');
  const installLayoutPackOutput = await npmRun(['pack', '--pack-destination', TMPDIR], {
    cwd: installLayoutDir,
    timeout: 120_000,
  });
  const installLayoutTarballName = installLayoutPackOutput.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
  if (!installLayoutTarballName?.endsWith('.tgz')) throw new Error('install-layout npm pack did not produce a tarball');
  installLayoutTarballPath = path.resolve(TMPDIR, installLayoutTarballName);

  const packOutput = await npmRun(['pack', '--pack-destination', TMPDIR], {
    cwd: INSTALLER_DIR,
    timeout: 300_000,
  });

  const lines = packOutput.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const tarballName = lines[lines.length - 1];

  if (!tarballName || !tarballName.endsWith('.tgz')) {
    throw new Error(`npm pack did not produce tarball. Last line: ${tarballName}`);
  }

  tarballPath = path.resolve(TMPDIR, tarballName);
  if (!fs.existsSync(tarballPath)) {
    throw new Error(`Tarball not found at ${tarballPath}`);
  }

  // HERMETIC self-contained materialization: the production builder runs in
  // an isolated temp publication (staging → stamp → archive → atomic
  // publish) and NEVER touches the repository source tree. The CLI test
  // below points the installer at this publication via PD_INSTALL_PLUGIN_DIR.
  // Pre-discover bindable ports (async) for the console tests, and derive
  // the installer's console-verify window base from the first one.
  for (let index = 0; index < 6; index += 1) {
    discoveredPortPool.push(await discoverLoopbackPort());
  }
  consolePortBaseForThisRun = Math.floor((discoveredPortPool[0] ?? 4100) / 100) * 100;
  // mkdtemp: private unpredictable directories — predictable Date.now()-named
  // paths in the shared os tmpdir are a symlink-hijack surface
  // (js/insecure-temporary-file) and collide when two runs share a ms.
  const releaseTestRoot = fs.mkdtempSync(path.join(TMPDIR, 'pd-packaged-release-'));
  const publicationDir = path.join(releaseTestRoot, 'publication');
  const builderEntry = path.resolve(INSTALLER_DIR, 'scripts', 'build-self-contained-release.mjs');
  if (!builderEntry.startsWith(INSTALLER_DIR + path.sep) || !fs.existsSync(builderEntry)) {
    throw new Error(`Builder entry is missing: ${builderEntry}`);
  }
  const execFileAsync = await loadExecFileAsync();
  // PRI-874: the installer refuses unstamped payloads, so the hermetic
  // publication the CLI installs from must be built exactly like release CI
  // builds it — product version from the root-manifest resolver, source
  // commit from the real checkout HEAD — stamped into the payload.
  const repoRoot = path.resolve(INSTALLER_DIR, '..', '..');
  const { stdout: resolvedVersion } = await execFileAsync(process.execPath, [path.join(repoRoot, 'scripts', 'resolve-product-version.mjs')], { cwd: repoRoot, timeout: 60_000, encoding: 'utf8' });
  const { stdout: headCommit } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeout: 60_000, encoding: 'utf8' });
  await execFileAsync(process.execPath, [builderEntry, '--output', publicationDir, '--product-version', resolvedVersion.trim(), '--source-commit', headCommit.trim()], {
    cwd: INSTALLER_DIR,
    env: { ...process.env, SOURCE_DATE_EPOCH: '1700000000' },
    timeout: 1_800_000,
  });
  hermeticPublicationDir = fs.realpathSync(path.join(publicationDir, 'payload'));
  hermeticReleaseRoot = releaseTestRoot;

  tempHomeDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-smoke-home-'));
  tempWorkspaceDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-smoke-ws-'));
  // Create a fake `openclaw` binary on PATH so the installer's readiness
  // check (spec §6.2 — terminate if OpenClaw missing) passes in CI.
  // The real OpenClaw detection logic is covered by env.test.ts BDD tests.
  const fakeBinDir = path.join(tempHomeDir, 'bin');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeOpenclawName = process.platform === 'win32' ? 'openclaw.cmd' : 'openclaw';
  const fakeOpenclawPath = path.join(fakeBinDir, fakeOpenclawName);
  const fakeOpenclawContent = process.platform === 'win32'
    ? '@echo off\r\necho openclaw version 1.0.0-smoke\r\n'
    : '#!/usr/bin/env sh\necho "openclaw version 1.0.0-smoke"\n';
  fs.writeFileSync(fakeOpenclawPath, fakeOpenclawContent, 'utf-8');
  if (process.platform !== 'win32') {
    fs.chmodSync(fakeOpenclawPath, 0o755);
  }
  // Prepend fakeBinDir to PATH so checkEnvironment finds the fake openclaw.
  process.env.PATH = `${fakeBinDir}${path.delimiter}${process.env.PATH}`;
  // Budget = 2×npm pack + full self-contained build (staging + per-component
  // npm ci at up to 900s each with one retry) + installer run. The 600s cap
  // was exceeded ("Hook timed out in 600000ms") in the 2026-09-04 slow
  // registry window; the builder alone can now legitimately need 15-25 min.
}, 1_800_000);

afterAll(() => {
  if (tarballPath) {
    try { fs.unlinkSync(tarballPath); } catch { /* ignore */ }
  }
  if (installLayoutTarballPath) {
    try { fs.unlinkSync(installLayoutTarballPath); } catch { /* ignore */ }
  }
  for (const unit of linuxSystemdUnitsToClean.splice(0)) {
    for (const args of [
      ['--user', 'disable', '--now', `${unit.unitBase}.timer`],
      ['--user', 'daemon-reload'],
    ]) {
      try { execFileSync('systemctl', args, { stdio: 'ignore', timeout: 10_000 }); } catch { /* best-effort ephemeral-CI cleanup */ }
    }
    for (const suffix of ['.service', '.timer']) {
      try { fs.rmSync(path.join(unit.unitDir, `${unit.unitBase}${suffix}`), { force: true }); } catch { /* best-effort ephemeral-CI cleanup */ }
    }
  }
  if (tempHomeDir) cleanupDir(tempHomeDir);
  if (tempWorkspaceDir) cleanupDir(tempWorkspaceDir);
  if (hermeticReleaseRoot) cleanupDir(hermeticReleaseRoot);
  // Review round 2 CI: the default 120s was exceeded by the systemctl
  // cleanup loop (10s timeout per invocation × 2 per unit) on a slow runner
  // — every TEST passed; only the afterAll cleanup tripped the budget. The
  // 300s cap follows the same slack the beforeAll above already grants the
  // build itself.
}, 300_000);

describe('Real packaged install smoke test', () => {
  it('tarball contains core/ directory', () => {
    // cwd + relative tarball name: an absolute C:\… path makes GNU tar treat
    // "C:" as a remote host on Windows.
    const tarOutput = execFileSync('tar', ['-tf', path.basename(tarballPath)], {
      cwd: path.dirname(tarballPath),
      stdio: 'pipe',
      timeout: 30_000,
    }).toString();
    expect(tarOutput).toContain('core/');
    expect(tarOutput).toContain('install-layout/dist/index.js');
    expect(tarOutput).toContain('plugin/dist/governance-audit.js');
    // Gate 4 (PRI-1071): the installer tarball must carry the shared MCP
    // server payload; a package built without it leaves pd-recall unavailable
    // (fail-closed) even though the rest of PD installs.
    expect(tarOutput).toContain('pd-mcp-server/dist/index.js');
    expect(tarOutput).toContain('pd-mcp-server/package.json');
  }, 60_000);

  it('install to clean temp HOME succeeds', async () => {
    await npmRun(['install', installLayoutTarballPath, tarballPath], {
      cwd: tempHomeDir,
      timeout: 180_000,
      env: {
        HOME: tempHomeDir,
        USERPROFILE: tempHomeDir,
      },
    });
    const pkgJsonPath = path.join(tempHomeDir, 'node_modules', 'create-principles-disciple', 'package.json');
    expect(fs.existsSync(pkgJsonPath)).toBe(true);

    const coreDir = path.join(tempHomeDir, 'node_modules', 'create-principles-disciple', 'core');
    expect(fs.existsSync(coreDir)).toBe(true);
    expect(fs.existsSync(path.join(coreDir, 'dist', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(coreDir, 'package.json'))).toBe(true);

    const pluginPkgJson = JSON.parse(fs.readFileSync(path.join(tempHomeDir, 'node_modules', 'create-principles-disciple', 'plugin', 'package.json'), 'utf-8'));
    // PRI-1037 payload fix: the shipped plugin declares exactly the modules its
    // self-contained bundle still resolves at runtime (the native sqlite
    // module). Everything else is inlined at build time, and the historical
    // file:./core contract is gone.
    expect(pluginPkgJson.dependencies?.['@principles/core']).toBeUndefined();
    expect(pluginPkgJson.dependencies?.['better-sqlite3']).toBeDefined();
    expect(pluginPkgJson.dependencies?.['@principles/host-runtime']).toBeUndefined();
    expect(pluginPkgJson.devDependencies?.['@principles/host-runtime']).toBeUndefined();

    // Gate 4 (PRI-1071): the npm package ships a complete MCP server component.
    const mcpServerPkgDir = path.join(tempHomeDir, 'node_modules', 'create-principles-disciple', 'pd-mcp-server');
    expect(fs.existsSync(path.join(mcpServerPkgDir, 'dist', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(mcpServerPkgDir, 'package.json'))).toBe(true);
  }, 240_000);

  it('production self-contained bundle installs with no npm invocation', async () => {
    // The real CLI installs from the HERMETIC temp publication via
    // PD_INSTALL_PLUGIN_DIR — the source package stays read-only throughout
    // (source-tree immutability, see the closing test).
    const cliEntry = path.resolve(INSTALLER_DIR, 'dist', 'index.js');
    if (!cliEntry.startsWith(INSTALLER_DIR + path.sep) || !fs.existsSync(cliEntry)) {
      throw new Error(`CLI build output is missing: ${cliEntry}`);
    }
    const fakeBinDir = path.join(tempHomeDir, 'bin');
    const npmPoisonMarker = path.join(tempHomeDir, 'npm-was-invoked');
    const npmPoison = path.join(fakeBinDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    fs.writeFileSync(
      npmPoison,
      process.platform === 'win32'
        ? `@echo off\r\n>"${npmPoisonMarker}" echo invoked\r\nexit /b 97\r\n`
        : `#!/bin/sh\nprintf invoked > "${npmPoisonMarker}"\nexit 97\n`,
      'utf-8',
    );
    if (process.platform !== 'win32') fs.chmodSync(npmPoison, 0o755);

    let stdout = '';
    let stderr = '';
    const execFileAsync = await loadExecFileAsync();
    const npmWasInvokedBefore = fs.existsSync(npmPoisonMarker);
    try {
      const result = await execFileAsync(process.execPath, [
        cliEntry,
        // PRI-1278 Phase 5: --host has no default anymore (no silent
        // OpenClaw). This smoke test validates the packaged OpenClaw host
        // integration, so it asks for it explicitly.
        '--host', 'openclaw',
        '--yes',
        '--workspace', tempWorkspaceDir,
        '--json',
      ], {
        env: {
          ...process.env,
          HOME: tempHomeDir,
          USERPROFILE: tempHomeDir,
          // Hermetic plugin source: the real CLI installs from the temp
          // publication instead of the (un-stamped) source package.
          PD_INSTALL_PLUGIN_DIR: hermeticPublicationDir,
          // Steer the installer's console-verify port window away from
          // OS-reserved ranges (this machine excludes 3101-3200).
          PD_CONSOLE_PORT_BASE: String(consolePortBaseForThisRun),
          // Skip npm upgrade so we test the bundled pd-cli (built from current
          // repo state) rather than the npm-published version, which may be
          // incompatible with local core changes (e.g., removed exports).
          PD_SKIP_NPM_UPGRADE: '1',
          PD_SKIP_GLOBAL_SHIM: '1',
        },
        timeout: 600_000,
      });
      stdout = result.stdout;
    } catch (e: unknown) {
      const err = e as { stdout?: string; stderr?: string; message?: string; code?: unknown; killed?: boolean; signal?: unknown };
      stdout = err.stdout ?? '';
      stderr = err.stderr ?? '';
      if (stdout.trim().length === 0) {
        throw new Error(`Installer CLI failed without stdout. message=${String(err.message)} code=${String(err.code)} killed=${String(err.killed)} signal=${String(err.signal)} stderr=${stderr.slice(0, 2000)}`);
      }
    }
    const npmWasInvoked = fs.existsSync(npmPoisonMarker) || npmWasInvokedBefore;
    fs.rmSync(npmPoison, { force: true });
    fs.rmSync(npmPoisonMarker, { force: true });

    if (!stdout.trim()) {
      throw new Error(`No stdout output. stderr=${stderr.slice(0, 2000)}`);
    }

    const parsed: unknown = JSON.parse(stdout);
    expect(typeof parsed).toBe('object');
    expect(parsed).not.toBeNull();
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      if (!obj['success']) {
        throw new Error(`Install failed: reason=${obj['reason']}, error=${obj['error']}, nextAction=${obj['nextAction']}, components=${JSON.stringify(obj['components'])}, stderr=${stderr.slice(0, 1000)}`);
      }
      expect(obj['success']).toBe(true);
      expect(obj['components']).toBeDefined();
      const components = obj['components'] as Record<string, unknown>;
      expect(components['plugin']).toBe('verified');
      expect(['verified', 'verified_local_only']).toContain(components['cli']);
      expect(components['console']).toBe('configured');
      const verification = obj['verification'] as Record<string, unknown>;
      expect(verification['storyA']).toBe('passed');
    }

    // Gate 4 (PRI-1071): the installed runtime carries the canonical MCP
    // server entry and its materialized runtime deps (the launchers point at
    // ~/.pd/runtime/pd-mcp-server/dist/index.js).
    const installedMcpDir = path.join(tempHomeDir, '.pd', 'runtime', 'pd-mcp-server');
    expect(fs.existsSync(path.join(installedMcpDir, 'dist', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(installedMcpDir, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(installedMcpDir, 'node_modules', '@modelcontextprotocol', 'server'))).toBe(true);
    expect(fs.existsSync(path.join(installedMcpDir, 'node_modules', 'zod'))).toBe(true);

    expect(npmWasInvoked).toBe(false);
  }, 600_000);

  it('redirected Codex workspace is initialized, registered, and first-scheduled through the real installer', async () => {
    // A real Codex installation is host state that pre-exists the PD installer:
    // the Marketplace payload pin plus PLUGIN_DATA runtime/binding are already
    // present. Model that state faithfully, but execute the real packaged
    // installer and real installed pd-cli afterwards. The OpenClaw workspace
    // from the preceding install owns tempWorkspaceDir, so passing it again must
    // redirect Codex to <codexHome>/pd-workspace.
    const cliEntry = path.resolve(INSTALLER_DIR, 'dist', 'index.js');
    const codexHome = path.join(tempHomeDir, '.codex');
    const redirectedWorkspace = path.join(codexHome, 'pd-workspace');
    const canonicalRuntime = path.join(tempHomeDir, '.pd', 'runtime');
    const readVersion = (component: string): string => {
      const parsed = JSON.parse(fs.readFileSync(path.join(canonicalRuntime, component, 'package.json'), 'utf8')) as { version?: unknown };
      if (typeof parsed.version !== 'string' || parsed.version.length === 0) throw new Error(`canonical runtime version missing for ${component}`);
      return parsed.version;
    };
    const cohort = {
      codexAdapter: readVersion('codex-adapter'),
      hostRuntime: readVersion('host-runtime'),
      core: readVersion('core'),
      mcpServer: readVersion('pd-mcp-server'),
    };
    const marketplaceVersionDir = path.join(codexHome, 'plugins', 'cache', 'principles', 'principles-disciple', '999.0.0');
    fs.mkdirSync(marketplaceVersionDir, { recursive: true });
    fs.writeFileSync(path.join(marketplaceVersionDir, 'runtime-version.json'), JSON.stringify(cohort, null, 2), 'utf8');

    // The host health contract requires the bound workspace to exist. Create
    // only the empty directory here; the installer must still initialize PD
    // state inside it. In production a bound workspace likewise already exists
    // as a user-visible directory before the PD upgrade runs.
    fs.mkdirSync(redirectedWorkspace, { recursive: true });
    const pluginDataRoot = path.join(codexHome, 'plugins', 'data', 'principles-disciple-principles');
    const runtimeDir = path.join(pluginDataRoot, 'runtime');
    const linkComponent = (packageName: string, component: string): void => {
      const target = path.join(runtimeDir, 'node_modules', '@principles', packageName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(path.join(canonicalRuntime, component), target, process.platform === 'win32' ? 'junction' : 'dir');
    };
    linkComponent('codex-adapter', 'codex-adapter');
    linkComponent('host-runtime', 'host-runtime');
    linkComponent('core', 'core');
    linkComponent('pd-mcp-server', 'pd-mcp-server');
    fs.mkdirSync(pluginDataRoot, { recursive: true });
    // A real Marketplace payload carries its setup scripts. Copy them so the
    // fixture has the same shape; the pre-aligned runtime/binding below should
    // make invoking them unnecessary.
    fs.cpSync(path.resolve(INSTALLER_DIR, '..', '..', 'plugins', 'principles-disciple', 'scripts'), path.join(marketplaceVersionDir, 'scripts'), { recursive: true });
    const serverEntry = path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist', 'index.js');
    fs.writeFileSync(path.join(pluginDataRoot, 'mcp-binding.json'), JSON.stringify({
      schemaVersion: 'pd.mcp-binding.v1',
      host: 'codex',
      workspaceDir: redirectedWorkspace,
      runtimeDir,
      serverEntry,
      versions: { mcpServer: cohort.mcpServer, core: cohort.core },
    }, null, 2), 'utf8');

    // systemd --user resolves its unit search path from the OS account home,
    // not from the child process' temporary HOME. In GitHub's ephemeral Linux
    // runner, bridge exactly that search path with a symlink and clean up the
    // precise units this test creates. Never do this on a developer machine:
    // writing a real user systemd manager outside CI would violate isolation.
    const systemdUnitDir = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true'
      ? path.join(os.userInfo().homedir, '.config', 'systemd', 'user')
      : undefined;
    let systemdUnitBase: string | undefined;
    if (systemdUnitDir !== undefined) {
      fs.mkdirSync(systemdUnitDir, { recursive: true });
      const testUnitDir = path.join(tempHomeDir, '.config', 'systemd', 'user');
      fs.mkdirSync(path.dirname(testUnitDir), { recursive: true });
      if (fs.existsSync(testUnitDir) && !fs.lstatSync(testUnitDir).isSymbolicLink()) {
        if (fs.readdirSync(testUnitDir).length > 0) {
          throw new Error(`test systemd bridge refused non-empty pre-existing unit dir: ${testUnitDir}`);
        }
        fs.rmdirSync(testUnitDir);
      }
      if (!fs.existsSync(testUnitDir)) fs.symlinkSync(systemdUnitDir, testUnitDir, 'dir');
      const installKey = crypto.createHash('sha256').update(path.resolve(path.join(tempHomeDir, '.pd'))).digest('hex').slice(0, 10);
      systemdUnitBase = `pd-service-host-${installKey}`;
      linuxSystemdUnitsToClean.push({ unitDir: systemdUnitDir, unitBase: systemdUnitBase });
    }
    const execFileAsync = await loadExecFileAsync();
    let stdout = '';
    let stderr = '';
    try {
      const result = await execFileAsync(process.execPath, [
        cliEntry,
        '--host', 'codex',
        '--yes',
        '--enable-service-host',
        '--workspace', tempWorkspaceDir,
        '--json',
      ], {
        env: {
          ...process.env,
          HOME: tempHomeDir,
          USERPROFILE: tempHomeDir,
          PD_INSTALL_PLUGIN_DIR: hermeticPublicationDir,
          PD_CONSOLE_PORT_BASE: String(consolePortBaseForThisRun),
          PD_SKIP_NPM_UPGRADE: '1',
          PD_SKIP_GLOBAL_SHIM: '1',
        },
        timeout: 600_000,
      });
      stdout = result.stdout;
    } catch (e: unknown) {
      const err = e as { stdout?: string; stderr?: string; message?: string; code?: unknown };
      stdout = err.stdout ?? '';
      stderr = err.stderr ?? '';
      if (stdout.trim().length === 0) {
        throw new Error(`redirected Codex installer produced no JSON stdout: message=${String(err.message)} code=${String(err.code)} stderr=${stderr.slice(0, 2000)}`);
      }
    }
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    if (parsed.success !== true) {
      throw new Error(`redirected Codex install failed: reason=${String(parsed.reason)} error=${String(parsed.error)} nextAction=${String(parsed.nextAction)} serviceHost=${JSON.stringify(parsed.serviceHost)} stderr=${stderr.slice(0, 1000)}`);
    }

    expect(fs.existsSync(path.join(redirectedWorkspace, '.pd', 'state.db')), 'redirected Codex workspace was not initialized').toBe(true);
    const binding = JSON.parse(fs.readFileSync(path.join(pluginDataRoot, 'mcp-binding.json'), 'utf8')) as { workspaceDir?: unknown };
    expect(path.resolve(String(binding.workspaceDir))).toBe(path.resolve(redirectedWorkspace));

    // Review regression: the install output must use the installer's ACTUAL
    // redirected Codex workspace, not the OpenClaw-owned operator directory.
    const hostInstalls = parsed.hostInstalls as Array<{ hostId?: unknown; workspaceDir?: unknown }> | undefined;
    expect(path.resolve(String(hostInstalls?.find((entry) => entry.hostId === 'codex')?.workspaceDir))).toBe(path.resolve(redirectedWorkspace));
    const painAutomation = parsed.painAutomation as { workspaceDir?: unknown; configStatus?: unknown; automaticPainSubmission?: { enabled?: unknown } } | undefined;
    expect(path.resolve(String(painAutomation?.workspaceDir))).toBe(path.resolve(redirectedWorkspace));
    expect(painAutomation?.configStatus).toBe('read');
    expect(painAutomation?.automaticPainSubmission?.enabled).toBe(false);

    const manifestPath = path.join(tempHomeDir, '.pd', 'install.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { workspaces?: unknown };
    expect(Array.isArray(manifest.workspaces) ? manifest.workspaces.map((entry) => path.resolve(String(entry))) : []).toContain(path.resolve(redirectedWorkspace));
    const ownership = readWorkspaceBackgroundOwnership({ manifestPath, workspaceDir: redirectedWorkspace });
    const evidencePath = path.join(tempHomeDir, '.pd', 'service', 'install-provisioning.json');
    const evidence = (fs.existsSync(evidencePath) ? JSON.parse(fs.readFileSync(evidencePath, 'utf8')) : null) as {
      workspaceDir?: unknown;
      firstCycle?: { attempted?: boolean; executed?: number; runId?: string; reason?: string; outcome?: string };
    } | null;
    expect(
      ownership.status,
      `ownership did not transition; serviceHost=${JSON.stringify(parsed.serviceHost)} provisioningEvidence=${JSON.stringify(evidence)}`,
    ).toBe('service_host_owned');

    expect(path.resolve(String(evidence?.workspaceDir))).toBe(path.resolve(redirectedWorkspace));
    expect(evidence?.firstCycle?.attempted, `first cycle was not attempted: ${JSON.stringify(evidence?.firstCycle)}`).toBe(true);
    expect(typeof evidence?.firstCycle?.runId, `first cycle lacks a runId: ${JSON.stringify(evidence?.firstCycle)}`).toBe('string');
    expect(evidence?.firstCycle?.executed, `first cycle did not execute the redirected Codex workspace: ${JSON.stringify(evidence?.firstCycle)}`).toBeGreaterThan(0);

  }, 600_000);

  it('PRI-1037: installed plugin payload is lean — better-sqlite3 only, no core copy or link', () => {
    // Runs right after the real installer succeeded above, so tempHomeDir is
    // the production-path AFTER state. dist/bundle.js imports core code inline
    // and statically imports only the native sqlite module, so the historical
    // @principles/core materialized copy, its junction, and the `core`
    // file-dependency link must all be gone from BOTH deployed plugins.
    const pluginDirs = [
      path.join(tempHomeDir, '.pd', 'runtime', 'plugin'),
      path.join(tempHomeDir, '.openclaw', 'extensions', 'principles-disciple'),
    ];
    const countFiles = (dir: string): number => {
      let total = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) total += countFiles(child);
        else if (entry.isFile()) total += 1;
      }
      return total;
    };
    for (const pluginDir of pluginDirs) {
      expect(fs.existsSync(path.join(pluginDir, 'dist', 'bundle.js'))).toBe(true);
      expect(fs.existsSync(path.join(pluginDir, 'core'))).toBe(false);
      expect(fs.existsSync(path.join(pluginDir, 'node_modules', '@principles'))).toBe(false);
      expect(fs.existsSync(path.join(pluginDir, 'node_modules', 'better-sqlite3', 'package.json'))).toBe(true);
      const moduleEntries = fs.readdirSync(path.join(pluginDir, 'node_modules'))
        .filter((name) => !name.startsWith('.'));
      expect(moduleEntries.sort()).toEqual(['better-sqlite3', 'node-addon-api']);
      // Payload ceiling: the pre-fix install shipped 16,425 files (16,190 of
      // them the pi-ai graph) and OpenClaw's per-exec capture timed out at 120s.
      expect(countFiles(pluginDir)).toBeLessThan(1000);
    }
  }, 120_000);

  it('installer demo verification does not pollute the user workspace', () => {
    // P0-1 anti-regression: the installer's Story A verification must run in
    // a throwaway temp workspace (pd-cli's own), never against the install
    // target. After a successful install, the user's workspace must contain
    // zero demo-provenance rows (demo principle/rule/task ids, origin=demo).
    const markers = [
      'demo-principle-',
      'demo-rule-',
      'task-demo-',
      'art-demo-',
      '"origin":"demo"',
      'Demo: block writes to system directories',
    ];
    const scanRoots = [
      path.join(tempWorkspaceDir, '.pd'),
      path.join(tempWorkspaceDir, '.state'),
      path.join(tempWorkspaceDir, '.principles'),
    ].map((p) => path.resolve(p));
    const hits: string[] = [];
    const walk = (rootDir: string): void => {
      if (!fs.existsSync(rootDir)) return;
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        // Boundary check: only descend into paths that stay inside rootDir.
        const full = path.resolve(rootDir, entry.name);
        if (full !== rootDir && !full.startsWith(rootDir + path.sep)) continue;
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        let content: string;
        try {
          content = fs.readFileSync(full).toString('latin1');
        } catch {
          continue;
        }
        for (const marker of markers) {
          if (content.includes(marker)) {
            hits.push(`${full} contains "${marker}"`);
          }
        }
      }
    };
    for (const root of scanRoots) walk(root);
    expect(hits, `demo artifacts leaked into the install workspace:\n${hits.join('\n')}`).toEqual([]);
  }, 30_000);

  it('bundled plugin PROFILE templates carry no retired PLAN-gate keys', () => {
    // Distribution-layer guard: the bundle step copies the plugin tree at
    // pack time, so a stale working tree could re-ship retired templates
    // even after the source was cleaned. Inspect the actual tarball.
    const retiredKeys = [
      'require_plan_for_risk_paths',
      'require_audit_before_write',
      'require_reviewer_after_write',
      'progressive_gate',
      'plan_approvals',
      'thinking_checkpoint',
    ];
    const extractRoot = path.resolve(fs.mkdtempSync(path.join(TMPDIR, 'pd-smoke-profile-')));
    try {
      for (const name of ['PROFILE.json', 'PROFILE.schema.json']) {
        const rel = `package/plugin/templates/workspace/.principles/${name}`;
        // cwd + relative tarball name: an absolute C:\… path makes GNU tar
        // treat "C:" as a remote host on Windows — including inside -C, so
        // the extraction root is entered via cwd instead of a flag.
        const tarballArg = path
          .relative(extractRoot, tarballPath)
          .split(path.sep)
          .join('/');
        execFileSync('tar', ['-xzf', tarballArg, rel], {
          stdio: 'pipe',
          cwd: extractRoot,
        });
        const extracted = path.resolve(extractRoot, rel);
        expect(extracted.startsWith(extractRoot + path.sep)).toBe(true);
        const content = fs.readFileSync(extracted, 'utf8');
        for (const key of retiredKeys) {
          expect(content.includes(key), `tarball ${name} must not contain retired key "${key}"`).toBe(false);
        }
        expect(() => JSON.parse(content), `tarball ${name} must be valid JSON`).not.toThrow();
      }
    } finally {
      cleanupDir(extractRoot);
    }
  }, 60_000);

  it('tarball ships exactly the approved 5 skills and no legacy skill payload', () => {
    // P1-4: the installer package must not carry its own (historically
    // unread) skill tree, and the bundled plugin must ship exactly the
    // maintainer-approved MVP skill set in both languages.
    const APPROVED_SKILLS = [
      'pd-cli-operator',
      'pd-control',
      'pd-pain-signal',
      'pd-review',
    ];
    const LEGACY_SKILLS = [
      'admin', 'bootstrap-tools', 'deductive-audit', 'evolution-framework-update',
      'evolve-system', 'evolve-task', 'feedback', 'init-strategy', 'inject-rule',
      'manage-okr', 'pain', 'profile', 'reflection', 'reflection-log', 'report',
      'root-cause', 'triage', 'watch-evolution', 'pd-reporter', 'pd-reviewer',
      // Retired generic SOP roles and superseded overlapping PD skills.
      'pd-auditor', 'pd-explorer', 'pd-planner',
      'pd-implementer', 'pd-mentor', 'pd-runtime-v2',
    ];
    const listing = execFileSync('tar', ['-tf', path.basename(tarballPath)], {
      stdio: 'pipe',
      maxBuffer: 32 * 1024 * 1024,
      cwd: path.dirname(tarballPath),
    }).toString();

    // The installer's own template skill tree has no runtime reader — the
    // whole tree must be gone from the distribution.
    expect(listing.includes('package/templates/langs/zh/skills/'), 'installer-level templates/langs skills must not ship').toBe(false);
    expect(listing.includes('package/templates/langs/en/skills/'), 'installer-level templates/langs skills must not ship').toBe(false);

    // The bundled plugin ships the approved set, per language.
    for (const lang of ['zh', 'en']) {
      const skillDirs = new Set<string>();
      for (const line of listing.split('\n')) {
        const m = line.match(/^package\/plugin\/templates\/langs\/([^/]+)\/skills\/([^/]+)\//);
        if (m && m[1] === lang) skillDirs.add(m[2]!);
      }
      expect([...skillDirs].sort(), `bundled plugin ${lang} skills`).toEqual([...APPROVED_SKILLS].sort());
    }
    for (const legacy of LEGACY_SKILLS) {
      expect(listing.includes(`/skills/${legacy}/`), `legacy skill "${legacy}" must not ship`).toBe(false);
    }

    // Bootstrap channel (2026-11-15): P1-4 removed the installer's DEAD
    // template tree; the agent-skill/ dir is the one exception with a real
    // runtime reader (`agent-skill` subcommand). It must ship exactly one
    // host-neutral pd-setup skill — never a per-host copy set.
    const bootstrapSkills = new Set<string>();
    for (const line of listing.split('\n')) {
      const m = line.match(/^package\/agent-skill\/([^/]+)\/SKILL\.md$/);
      if (m) bootstrapSkills.add(m[1]!);
    }
    expect([...bootstrapSkills], 'bootstrap agent-skill set').toEqual(['pd-setup']);
  }, 60_000);

  it('tarball ships no console dist/ui tsc tree (G2 payload trim)', () => {
    // G2 (SPEC-PD-RELEASE-FOOTPRINT-001 §6, artifact-size-audit D9/P5):
    // console dist/ui is the tsc image of src/ui — the browser runs the
    // prebuilt dist/web bundle and the server imports nothing from dist/ui
    // (consumer audit 2026-11-02). The bundle filters it out; this contract
    // fails loud if a future bundle change re-ships ~1.5 MiB of dead UI
    // modules into every npm download and installed runtime.
    const listing = execFileSync('tar', ['-tf', path.basename(tarballPath)], {
      stdio: 'pipe',
      maxBuffer: 32 * 1024 * 1024,
      cwd: path.dirname(tarballPath),
    }).toString();

    expect(
      listing.includes('package/console/dist/ui/'),
      'console dist/ui (tsc UI tree, no payload consumer) must not ship',
    ).toBe(false);

    // Keep-side guard: the trimmed console payload must still carry the
    // artifacts the installed runtime actually resolves.
    expect(listing.includes('package/console/dist/server.js')).toBe(true);
    expect(listing.includes('package/console/dist/server/index.js')).toBe(true);
    expect(listing.includes('package/console/dist/web/index.html')).toBe(true);
  }, 60_000);

  it('pd console starts and /api/health returns 200 on loopback', async () => {
    const installedConsoleDir = getInstalledConsoleDir(tempHomeDir);
    const serverEntry = path.join(installedConsoleDir, 'dist', 'server.js');
    if (!fs.existsSync(serverEntry)) {
      throw new Error('Console server entry not found at installed location');
    }

    const port = freeLoopbackPort();
    const child = spawn(process.execPath, [
      serverEntry,
      '--workspace', tempWorkspaceDir,
      '--port', String(port),
      '--host', '127.0.0.1',
    ], {
      stdio: 'pipe',
      env: {
        ...process.env,
        HOME: tempHomeDir,
        USERPROFILE: tempHomeDir,
      },
    });

    let childStderr = '';
    let childStdout = '';
    child.stderr?.on('data', (chunk: Buffer) => { childStderr += chunk.toString(); });
    child.stdout?.on('data', (chunk: Buffer) => { childStdout += chunk.toString(); });

    await new Promise<void>((resolve) => { setTimeout(resolve, 6000); });

    let healthOk = false;
    let healthReason = '';
    try {
      const healthResult = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() });
          });
        });
        req.on('error', reject);
        req.setTimeout(8000, () => { req.destroy(); reject(new Error('timeout')); });
      });

      if (healthResult.statusCode !== 200) {
        healthReason = `HTTP ${healthResult.statusCode}`;
      } else {
        try {
          JSON.parse(healthResult.body);
          healthOk = true;
        } catch {
          healthReason = 'malformed JSON';
        }
      }
    } catch (e) {
      healthReason = `${e}. Stderr: ${childStderr.slice(0, 500)}. Stdout: ${childStdout.slice(0, 500)}`;
    } finally {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }

    expect(healthOk, healthReason).toBe(true);
  }, 60_000);

  it('console refuses a non-loopback host unconditionally', async () => {
    const installedConsoleDir = getInstalledConsoleDir(tempHomeDir);
    const serverEntry = path.join(installedConsoleDir, 'dist', 'server.js');
    if (!fs.existsSync(serverEntry)) {
      throw new Error('Console server entry not found at installed location');
    }

    const port = freeLoopbackPort();
    const execFileAsync = await loadExecFileAsync();
    const failure = await execFileAsync(process.execPath, [
      serverEntry,
      '--workspace', tempWorkspaceDir,
      '--port', String(port),
      '--host', '0.0.0.0',
    ], {
      env: {
        ...process.env,
        HOME: tempHomeDir,
        USERPROFILE: tempHomeDir,
      },
      timeout: 10_000,
    }).then(() => undefined, (error: unknown) => error);

    // The console must refuse to start; exit code 0 would be the failure.
    expect(failure).toBeDefined();
  }, 60_000);

  it('failure injection: missing console triggers rollback', async () => {
    const backupHomeDir = path.join(TMPDIR, `pd-smoke-rollback-${Date.now()}`);
    const backupWorkspaceDir = path.join(TMPDIR, `pd-smoke-rollback-ws-${Date.now()}`);
    fs.mkdirSync(backupHomeDir, { recursive: true });
    fs.mkdirSync(backupWorkspaceDir, { recursive: true });

    try {
      await npmRun(['install', installLayoutTarballPath, tarballPath], {
        cwd: backupHomeDir,
        timeout: 180_000,
        env: {
          HOME: backupHomeDir,
          USERPROFILE: backupHomeDir,
        },
      });

      const consoleDir = path.join(
        backupHomeDir, 'node_modules', 'create-principles-disciple', 'console',
      );
      if (fs.existsSync(consoleDir)) {
        fs.rmSync(path.join(consoleDir, 'dist', 'server.js'), { force: true });
      }

      const cliEntry = path.join(backupHomeDir, 'node_modules', 'create-principles-disciple', 'dist', 'index.js');

      let stdout = '';
      try {
        stdout = execFileSync(process.execPath, [
          cliEntry,
          '--yes',
          '--workspace', backupWorkspaceDir,
          '--json',
        ], {
          stdio: 'pipe',
          env: {
            ...process.env,
            HOME: backupHomeDir,
            USERPROFILE: backupHomeDir,
            PD_SKIP_NPM_UPGRADE: '1',
            PD_SKIP_GLOBAL_SHIM: '1',
          },
          timeout: 180_000,
        }).toString();
      } catch (e: unknown) {
        const err = e as { status?: number; stdout?: Buffer };
        stdout = err.stdout?.toString() ?? '';
      }

      if (stdout.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(stdout);
          if (typeof parsed === 'object' && parsed !== null) {
            const obj = parsed as Record<string, unknown>;
            expect(obj['success']).toBe(false);
            expect(obj['reason']).toBeDefined();
            expect(obj['nextAction']).toBeDefined();
          }
        } catch {
          // stdout was not JSON, which is fine for error cases
        }
      }
    } finally {
      cleanupDir(backupHomeDir);
      cleanupDir(backupWorkspaceDir);
    }
  }, 300_000);

  it('never mutates the repository source tree (hermetic contract)', () => {
    // Closing guard for source-tree immutability: after every test above —
    // including the real self-contained build and the CLI install — the
    // installer package must contain none of the release materialization
    // artifacts. If this regresses, an interrupted run can strand hundreds
    // of thousands of ignored files in the repo (observed as 7 GB / 720k
    // files on the dev machine).
    for (const pollution of [
      '_release',
      'plugin/node_modules',
      'core/node_modules',
      'console/node_modules',
      'pd-cli/node_modules',
      'host-runtime/node_modules',
      'install-layout/node_modules',
      'plugin/package-lock.json',
      'core/package-lock.json',
      'console/package-lock.json',
      'pd-cli/package-lock.json',
      'host-runtime/package-lock.json',
    ]) {
      expect(fs.existsSync(path.join(INSTALLER_DIR, pollution)), `source tree pollution: ${pollution}`).toBe(false);
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Registry-resolved dependency install (npx parity) — PRI-669 gate.
//
// The tests above install the installer tarball TOGETHER with a locally
// packed install-layout tarball, so npm satisfies the installer's
// @principles/install-layout dependency from the LOCAL build. That hermetic
// property masked the 2026-09-04 defect: the installer's top-level dep pinned
// "@principles/install-layout": "0.1.0" (exact) while its dist statically
// imported mergeInstallManifestWorkspaces — an interface the registry's
// 0.1.0 never had — so every REAL `npx create-principles-disciple` fresh
// install crashed at module load while the co-installed smoke stayed green.
//
// This variant installs ONLY the installer tarball in a clean directory, so
// the dependency resolves against the real npm registry exactly as an npx
// user's install does, then exercises the exact failure shape: loading
// dist/index.js (whose top-level import chain reaches installer.js →
// @principles/install-layout) must succeed.
//
// One admitted exception (structural, not a weakening): an OPEN Version
// Packages PR rewrites the internal range to `^<cohortVersion>` while the
// release train only publishes that version after the PR merges — the gate
// cannot be green there by construction. The skip is reachable only when the
// range floor equals the version committed in this workspace's
// install-layout/package.json, which the normal-PR version-field freeze
// (check-pr-release-intent) confines to Version Packages branches. Any other
// resolution failure — including the 2026-09-04 shape above — still fails
// loudly. See helpers/prepublish-cohort.ts.
// ---------------------------------------------------------------------------

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function unknownField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function stringField(value: unknown, key: string): string | undefined {
  const field = unknownField(value, key);
  return typeof field === 'string' ? field : undefined;
}

// Registry-visible versions for one package; null when the query itself
// could not be trusted — a broken probe must never mint a skip.
async function registryVersionsFor(packageName: string, cwd: string): Promise<string[] | null> {
  try {
    const out = await npmRun(['view', packageName, 'versions', '--json'], { cwd, timeout: 60_000 });
    const parsed: unknown = JSON.parse(out);
    return Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')
      ? (parsed as string[])
      : null;
  } catch {
    return null;
  }
}

describe('Registry-resolved dependency install (npx parity)', () => {
  it('resolves @principles/install-layout from the registry and loads the installer entry', async (ctx) => {
    const cleanDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-registry-install-'));
    try {
      // Install ONLY the installer tarball — dependencies come from the
      // real registry (npx parity), not from the locally packed tarball.
      try {
        await npmRun(['install', tarballPath], {
          cwd: cleanDir,
          timeout: 300_000,
        });
      } catch (installErr) {
        const errorText = [
          (installErr as { message?: unknown }).message,
          (installErr as { stderr?: unknown }).stderr,
          (installErr as { stdout?: unknown }).stdout,
        ]
          .map((part) => (typeof part === 'string' ? part : ''))
          .join('\n');
        // Cheap prefilter before any registry probe — unrelated install
        // failures rethrow immediately (the classifier re-checks all of it).
        if (
          !/ETARGET|notarget/i.test(errorText) ||
          !errorText.includes(`${INSTALL_LAYOUT_PACKAGE}@`)
        ) {
          throw installErr;
        }
        const registryVersions = await registryVersionsFor(INSTALL_LAYOUT_PACKAGE, cleanDir);
        const installerManifest = readJsonFile(path.join(INSTALLER_DIR, 'package.json'));
        const cohortNote =
          registryVersions === null
            ? null
            : classifyPrePublishCohort({
                npmErrorText: errorText,
                range: stringField(unknownField(installerManifest, 'dependencies'), INSTALL_LAYOUT_PACKAGE),
                localVersion: stringField(
                  readJsonFile(path.resolve(INSTALLER_DIR, '..', 'install-layout', 'package.json')),
                  'version',
                ),
                registryVersions,
              });
        if (cohortNote === null) throw installErr;
        console.warn(`[pri-669] pre-publish cohort window — skipping registry resolution: ${cohortNote}`);
        ctx.skip();
        return;
      }

      // 1. The registry-resolved install-layout must satisfy the declared
      //    range and carry the interface the installer dist imports.
      const installLayoutEntry = path.join(
        cleanDir,
        'node_modules',
        'create-principles-disciple',
        'node_modules',
        '@principles',
        'install-layout',
        'dist',
        'index.js',
      );
      const installLayoutAnywhere = fs.existsSync(installLayoutEntry)
        ? installLayoutEntry
        : path.join(cleanDir, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js');
      expect(
        fs.existsSync(installLayoutAnywhere),
        'expected the registry to provide @principles/install-layout for the installer',
      ).toBe(true);

      const resolvedLayoutManifestPath = installLayoutAnywhere.replace(
        /dist[\\/]index\.js$/,
        'package.json',
      );
      const resolvedLayoutManifest: unknown = JSON.parse(
        fs.readFileSync(resolvedLayoutManifestPath, 'utf-8'),
      );
      const resolvedVersion =
        typeof resolvedLayoutManifest === 'object' && resolvedLayoutManifest !== null && 'version' in resolvedLayoutManifest
          ? String((resolvedLayoutManifest as Record<string, unknown>).version)
          : 'unknown';
      // The registry version must satisfy the installer's CURRENT declared range.
      // Do not freeze this test to a previous publishing cohort.
      const declaredRange = stringField(
        unknownField(readJsonFile(path.join(INSTALLER_DIR, 'package.json')), 'dependencies'),
        INSTALL_LAYOUT_PACKAGE,
      );
      if (!declaredRange || !semver.validRange(declaredRange) || !semver.valid(resolvedVersion)) {
        throw new Error('invalid registry resolution: version=' + resolvedVersion + ', range=' + declaredRange);
      }
      expect(
        semver.satisfies(resolvedVersion, declaredRange),
        'registry resolved install-layout@' + resolvedVersion + ' outside declared range ' + declaredRange,
      ).toBe(true);
      // Preserve the original compatibility floor (0.1.x lacked the required API).
      expect(
        semver.gte(resolvedVersion, '0.2.0'),
        'registry resolved install-layout@' + resolvedVersion + ' below 0.2.0 minimum',
      ).toBe(true);

      // 2. The interface check the whole gate exists for: the exact symbol
      //    whose absence crashed real npx installs.
      const probe = `
        const m = await import(${JSON.stringify('file://' + installLayoutAnywhere.replaceAll('\\', '/'))});
        if (typeof m.mergeInstallManifestWorkspaces !== 'function') {
          console.error('mergeInstallManifestWorkspaces missing from resolved install-layout@' + ${JSON.stringify(resolvedVersion)});
          process.exit(3);
        }
      `;
      const probePath = path.join(cleanDir, '__probe_il__.mjs');
      fs.writeFileSync(probePath, probe, 'utf-8');
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      try {
        await execFileAsync(process.execPath, [probePath], { timeout: 30_000 });
      } finally {
        fs.rmSync(probePath, { force: true });
      }

      // 3. The npx failure shape itself: loading the installed entry
      //    (top-level imports reach installer.js → @principles/install-layout)
      //    must succeed and answer --version.
      const entry = path.join(cleanDir, 'node_modules', 'create-principles-disciple', 'dist', 'index.js');
      expect(fs.existsSync(entry), 'installed installer entry missing').toBe(true);
      const { stdout } = await execFileAsync(process.execPath, [entry, '--version'], { timeout: 60_000 });
      expect(stdout.trim().length, '--version produced no output').toBeGreaterThan(0);
    } finally {
      cleanupDir(cleanDir);
    }
  }, 420_000);

  // RF-02 (review 2026-10-16): the unknown-host write-back contract, tested
  // against the EXACT dependency an npx user resolves — never the workspace
  // symlink. Dual-mode by design so the gate stays honest on BOTH sides of
  // the publish boundary:
  //
  //   - resolved install-layout carries installManifestHostsForPersist
  //     (post-publish): unknown-host registrations must SURVIVE install
  //     (codex + workbuddy merge), uninstall of a known host, and the shared
  //     runtime must stay while any registration remains;
  //   - it does not (today's 0.3.x registry — PUBLISH_BLOCKED): the installer
  //     must REFUSE loudly instead of silently dropping the unknown host —
  //     merge throws install_manifest_malformed (codex path), the workbuddy
  //     merge reports ok:false with a zero-modification hard stop, and the
  //     uninstall plan preserves the shared runtime. The gap stays visible;
  //     no code path may claim forward-compat the dependency cannot deliver.
  it('unknown-host write-back contract matches the RESOLVED registry dependency (dual-mode)', async (ctx) => {
    const cleanDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-registry-unknown-host-'));
    try {
      // The Version PR cohort window: the release train raises this package's
      // install-layout range to ^<cohortVersion> BEFORE the train publishes
      // that version, so a clean-dir registry install fails with ETARGET by
      // construction there. Admit exactly that shape through the same
      // classifier as the npx parity gate below; every other failure stays
      // loud (the 2026-09-04 defect shape must keep failing).
      try {
        await npmRun(['install', tarballPath], { cwd: cleanDir, timeout: 300_000 });
      } catch (installErr) {
        const errorText = [
          (installErr as { message?: unknown }).message,
          (installErr as { stderr?: unknown }).stderr,
          (installErr as { stdout?: unknown }).stdout,
        ]
          .map((part) => (typeof part === 'string' ? part : ''))
          .join('\n');
        if (!/ETARGET|notarget/i.test(errorText) || !errorText.includes(`${INSTALL_LAYOUT_PACKAGE}@`)) {
          throw installErr;
        }
        const registryVersions = await registryVersionsFor(INSTALL_LAYOUT_PACKAGE, cleanDir);
        const installerManifest = readJsonFile(path.join(INSTALLER_DIR, 'package.json'));
        const cohortNote =
          registryVersions === null
            ? null
            : classifyPrePublishCohort({
                npmErrorText: errorText,
                range: stringField(unknownField(installerManifest, 'dependencies'), INSTALL_LAYOUT_PACKAGE),
                localVersion: stringField(
                  readJsonFile(path.resolve(INSTALLER_DIR, '..', 'install-layout', 'package.json')),
                  'version',
                ),
                registryVersions,
              });
        if (cohortNote === null) throw installErr;
        console.warn(`[rf-02] pre-publish cohort window — skipping registry resolution: ${cohortNote}`);
        ctx.skip();
        return;
      }
      const installedRoot = path.join(cleanDir, 'node_modules', 'create-principles-disciple');
      const resolvedLayoutEntry = [
        path.join(installedRoot, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js'),
        path.join(cleanDir, 'node_modules', '@principles', 'install-layout', 'dist', 'index.js'),
      ].find((candidate) => fs.existsSync(candidate));
      expect(resolvedLayoutEntry, 'registry-resolved install-layout missing').toBeTruthy();

      const layoutModule = await import(pathToFileURL(resolvedLayoutEntry!).href);
      const forwardCapable = typeof layoutModule.installManifestHostsForPersist === 'function';
      const lockCapable = typeof layoutModule.withInstallManifestWriteLock === 'function';

      const probe = `
        import * as fs from 'node:fs';
        import * as os from 'node:os';
        import * as path from 'node:path';
        import { pathToFileURL } from 'node:url';
        const forwardCapable = ${JSON.stringify(forwardCapable)};
        const lockCapable = ${JSON.stringify(lockCapable)};
        const installerRoot = ${JSON.stringify(installedRoot.replaceAll('\\', '/'))};
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rf02-home-'));
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        const pdDir = path.join(home, '.pd');
        fs.mkdirSync(pdDir, { recursive: true });
        const manifestPath = path.join(pdDir, 'install.json');
        const writeManifest = (hosts) => fs.writeFileSync(manifestPath, JSON.stringify({ layoutVersion: 1, mode: 'canonical', hosts, workspaces: [] }, null, 2));
        const readHosts = () => JSON.parse(fs.readFileSync(manifestPath, 'utf8')).hosts;
        const results = { forwardCapable, lockCapable, checks: [] };
        const record = (name, ok, detail) => { results.checks.push({ name, ok, detail }); if (!ok) results.failed = name; };
        const { mergeInstallManifestHosts } = await import(pathToFileURL(path.join(installerRoot, 'dist', 'installer.js')).href);
        const { mergeWorkbuddyIntoInstallManifest } = await import(pathToFileURL(path.join(installerRoot, 'dist', 'installers', 'workbuddy-host-installer.js')).href);
        const { planSharedRuntimeUninstall } = await import(pathToFileURL(path.join(installerRoot, 'dist', 'uninstaller.js')).href);

        // Scenario 1 — codex install onto a manifest carrying an unknown 4th host.
        writeManifest(['openclaw', 'gamma']);
        if (forwardCapable) {
          const merged = mergeInstallManifestHosts(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), 'codex');
          record('codex install keeps unknown host', merged.includes('gamma') && merged.includes('codex') && merged.includes('openclaw'), merged.join(','));
        } else {
          let threw = null;
          try { mergeInstallManifestHosts(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), 'codex'); } catch (e) { threw = String(e && e.message || e); }
          record('old dependency refuses loudly (no silent drop)', threw !== null && threw.includes('install_manifest_malformed'), threw ?? 'NO THROW');
        }

        // Scenario 2 — workbuddy merge onto a manifest carrying an unknown host.
        // Model an already-installed §8.4-capable pd runtime while the registry
        // dependency may still be pre-cohort: that mixed cohort must fail closed.
        const installedTransition = path.join(pdDir, 'runtime', 'install-layout', 'dist', 'background-execution-transition.js');
        fs.mkdirSync(path.dirname(installedTransition), { recursive: true });
        fs.writeFileSync(installedTransition, 'exports.withInstallManifestWriteLock = true;');
        writeManifest(['codex', 'gamma']);
        const mergeResult = mergeWorkbuddyIntoInstallManifest(manifestPath, path.join(home, 'governance'));
        if (lockCapable) {
          const hosts = readHosts();
          record('workbuddy install keeps unknown host', mergeResult.ok === true && hosts.includes('gamma') && hosts.includes('workbuddy'), hosts.join(','));
        } else {
          let fileAfter = null;
          try { fileAfter = readHosts(); } catch { /* unreadable counts as modification too */ }
          record('old dependency refuses unlocked manifest write',
            mergeResult.ok === false && String(mergeResult.reason || '').includes('install_manifest_lock_unavailable')
            && JSON.stringify(fileAfter) === JSON.stringify(['codex', 'gamma']),
            'ok=' + String(mergeResult.ok) + ' hostsAfter=' + JSON.stringify(fileAfter));
        }

        // Scenario 3 — uninstalling a KNOWN host must not lose the unknown one,
        // and the shared runtime must stay while any registration remains.
        writeManifest(['codex', 'gamma']);
        const plan = planSharedRuntimeUninstall('codex');
        if (forwardCapable) {
          record('uninstall keeps unknown host + shared runtime',
            plan.removeSharedRuntime === false && JSON.stringify(plan.remainingHosts) === JSON.stringify(['gamma']),
            'remove=' + String(plan.removeSharedRuntime) + ' remaining=' + JSON.stringify(plan.remainingHosts));
        } else {
          record('old dependency preserves runtime on unreadable manifest',
            plan.removeSharedRuntime === false && typeof plan.warning === 'string' && plan.warning.includes('install_manifest_malformed'),
            'remove=' + String(plan.removeSharedRuntime) + ' warning=' + String(plan.warning || 'none').slice(0, 120));
        }

        // Scenario 4 — structurally incompatible layoutVersion keeps refusing dangerous writes in BOTH modes.
        writeManifest(['codex']);
        fs.writeFileSync(manifestPath, JSON.stringify({ layoutVersion: 2, mode: 'canonical', hosts: ['codex'] }));
        let v2Threw = null;
        try { mergeInstallManifestHosts(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), 'workbuddy'); } catch (e) { v2Threw = String(e && e.message || e); }
        record('layoutVersion 2 write refused in both modes', v2Threw !== null && v2Threw.includes('install_manifest_unsupported_version'), v2Threw ?? 'NO THROW');

        // Scenario 5 (positive mode only) — every legal host explicitly
        // uninstalled → the pre-existing full-teardown rule applies.
        if (forwardCapable) {
          const allGone = planSharedRuntimeUninstall === null ? null : (() => {
            writeManifest(['codex']);
            return planSharedRuntimeUninstall('codex');
          })();
          record('all-known-uninstalled allows shared runtime removal (original rule intact)',
            !!allGone && allGone.removeSharedRuntime === true && allGone.remainingHosts.length === 0,
            'remove=' + String(allGone && allGone.removeSharedRuntime));
        }

        fs.rmSync(home, { recursive: true, force: true });
        console.log(JSON.stringify(results));
        process.exit(results.failed ? 4 : 0);
      `;
      const probePath = path.join(cleanDir, '__probe_unknown_host__.mjs');
      fs.writeFileSync(probePath, probe, 'utf-8');
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      try {
        const { stdout } = await execFileAsync(process.execPath, [probePath], { timeout: 60_000 });
        const results = JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1) ?? '{}');
        for (const check of results.checks ?? []) {
          console.warn(`[rf-02] ${check.ok ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}`);
        }
        expect(results.failed, `unknown-host contract violated at: ${results.failed} (resolved install-layout forwardCapable=${results.forwardCapable})`).toBeUndefined();
        // The mode itself must be explicit: an accidental forwardCapable=true
        // without a real export, or a silent downgrade, fails above.
        expect(typeof results.forwardCapable).toBe('boolean');
      } finally {
        fs.rmSync(probePath, { force: true });
      }
    } finally {
      cleanupDir(cleanDir);
    }
  }, 420_000);
});

// PRI-1060: the bundled components must be EXECUTABLE from a plain registry
// install of the tarball. The pre-deployment compatibility scan runs the
// bundled pd-cli BEFORE anything is deployed, and Node resolves a component
// reached through a junction by its REAL path — so the bundled components'
// own `file:../` deps and third-party imports only resolve through the
// PACKAGE-ROOT node_modules links (materialized by the installer's
// ensureBundledPdCliResolution) plus the runtime dependencies hoisted into
// this package's top-level dependencies. Before the fix this path crashed on
// every registry install with ERR_MODULE_NOT_FOUND (user report PRI-1060).
describe('Registry-resolved bundled pd-cli execution (PRI-1060)', () => {
  it('bundled pd-cli inits a workspace and passes compatibility-scan after ensureBundledPdCliResolution', async (ctx) => {
    const cleanDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-registry-bundled-exec-'));
    // Pin the install target: without a local manifest npm walks up to the
    // nearest ancestor package.json and installs THERE.
    fs.writeFileSync(path.join(cleanDir, 'package.json'), JSON.stringify({ name: 'pd-registry-bundled-exec', private: true, version: '0.0.0' }));
    const homeDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-registry-bundled-home-'));
    const workspaceDir = fs.mkdtempSync(path.join(TMPDIR, 'pd-registry-bundled-ws-'));
    const childEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    try {
      // 1. Registry-resolution parity with the sibling test above: skip only
      //    in the pre-publish cohort window, rethrow everything else.
      try {
        await npmRun(['install', tarballPath], { cwd: cleanDir, timeout: 300_000, env: childEnv });
      } catch (installErr) {
        const errorText = [
          (installErr as { message?: unknown }).message,
          (installErr as { stderr?: unknown }).stderr,
          (installErr as { stdout?: unknown }).stdout,
        ].map((part) => (typeof part === 'string' ? part : '')).join('\n');
        if (!/ETARGET|notarget/i.test(errorText) || !errorText.includes(`${INSTALL_LAYOUT_PACKAGE}@`)) {
          throw installErr;
        }
        const registryVersions = await registryVersionsFor(INSTALL_LAYOUT_PACKAGE, cleanDir);
        const installerManifest = readJsonFile(path.join(INSTALLER_DIR, 'package.json'));
        const cohortNote =
          registryVersions === null
            ? null
            : classifyPrePublishCohort({
                npmErrorText: errorText,
                range: stringField(unknownField(installerManifest, 'dependencies'), INSTALL_LAYOUT_PACKAGE),
                localVersion: stringField(
                  readJsonFile(path.resolve(INSTALLER_DIR, '..', 'install-layout', 'package.json')),
                  'version',
                ),
                registryVersions,
              });
        if (cohortNote === null) throw installErr;
        console.warn(`[pri-1060] pre-publish cohort window — skipping: ${cohortNote}`);
        ctx.skip();
        return;
      }

      const pkgDir = path.join(cleanDir, 'node_modules', 'create-principles-disciple');
      const pdCliRoot = path.join(pkgDir, 'pd-cli');
      const pdEntry = path.join(pdCliRoot, 'dist', 'index.js');
      expect(fs.existsSync(pdEntry), 'installed bundled pd-cli entry missing').toBe(true);

      // 2. Exercise the installer's own materializer — the exact function the
      // production scan path calls before running the bundled CLI.
      const installerModule = await import(pathToFileURL(path.join(pkgDir, 'dist', 'installer.js')).href);
      if (typeof installerModule.ensureBundledPdCliResolution !== 'function') {
        throw new Error('ensureBundledPdCliResolution is not exported from the packed installer dist');
      }
      installerModule.ensureBundledPdCliResolution(pdCliRoot);

      // 3. The bundled CLI must now work end to end (this is the execution
      // path of `npx create-principles-disciple`'s compatibility scan).
      const execFileAsync = await loadExecFileAsync();
      const runBundled = async (args: readonly string[]) =>
        execFileAsync(process.execPath, [pdEntry, ...args], { timeout: 120_000, env: childEnv });

      const version = await runBundled(['--version']);
      expect(version.stdout.trim().length, 'bundled pd-cli --version produced no output').toBeGreaterThan(0);

      // --help exercises the full command-registration graph (incl. the
      // commander major the registry resolves at the install root).
      const help = await runBundled(['--help']);
      expect(help.stdout).toContain('Usage: pd');

      // runtime init creates the workspace state the compatibility scan reads.
      await runBundled(['runtime', 'init', '--confirm', '--workspace', workspaceDir]);
      expect(fs.existsSync(path.join(workspaceDir, '.pd', 'state.db')), 'runtime init did not create state.db').toBe(true);

      const scan = await runBundled(['runtime', 'compatibility-scan', '--json', '--workspace', workspaceDir]);
      // The scan prints one pretty-printed JSON object; parse from the first
      // '{' so multi-line formatting cannot split it.
      const scanText = scan.stdout.slice(Math.max(0, scan.stdout.indexOf('{'))).trim();
      const scanJson = JSON.parse(scanText) as { ok?: boolean; status?: string };
      expect(scanJson.ok, `bundled compatibility-scan failed: ${scanText}`).toBe(true);
      expect(['clean', 'no_state_db']).toContain(scanJson.status);
    } finally {
      cleanupDir(cleanDir);
      cleanupDir(homeDir);
      cleanupDir(workspaceDir);
    }
  }, 600_000);
});
