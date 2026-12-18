/**
 * Update chain (2026-11-11) — Codex Marketplace plugin.
 *
 * The gap this file pins down: a PD upgrade refreshed nothing for Codex. The
 * Marketplace installer returned "already installed" whenever the cache
 * existed, so a payload one cohort behind the release stayed behind, and
 * PLUGIN_DATA kept a runtime that trailed the payload's OWN pin. The Owner's
 * requirement is that one upgrade moves every installed host forward without
 * an uninstall/reinstall.
 *
 * Each test states the BEFORE behaviour it replaces in its name/comment, and
 * the fake command runner is the host boundary (no real `codex`, no network).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CodexHostInstaller,
  type CodexCommandResult,
  type CodexRuntimeCohort,
} from '../src/installers/codex-host-installer.js';
import { detectInstalledHosts } from '../src/installers/index.js';
import { WORKBUDDY_PLUGIN_KEY } from '../src/installers/workbuddy-host-installer.js';
import {
  buildMcpBindingFixture,
  MCP_BINDING_FIXTURES,
  validateMcpBinding,
} from '@principles/install-layout';
import type { HostInstallContext } from '@principles/core/host';

const OLD_COHORT = { codexAdapter: '0.8.7', hostRuntime: '3.2.1', core: '7.0.0', mcpServer: '0.3.3' } as const;
const NEW_COHORT = { codexAdapter: '0.8.8', hostRuntime: '3.2.2', core: '7.2.0', mcpServer: '0.3.3' } as const;
const CACHE_MARKETPLACE = 'principles';

const ctx: HostInstallContext = {
  workspaceDir: path.join(os.tmpdir(), 'pd-update-chain-ws'),
  pluginDir: path.join(os.tmpdir(), 'pd-update-chain-plugin'),
  language: 'en',
  mode: 'smart',
};

let home: string;
let codexHome: string;
let canonicalRuntimeDir: string;

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writePin(pluginRoot: string, cohort: CodexRuntimeCohort, version: string): void {
  writeJson(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), { name: 'principles-disciple', version });
  writeJson(path.join(pluginRoot, 'runtime-version.json'), cohort);
}

function writeCanonical(cohort: CodexRuntimeCohort, dir: string = canonicalRuntimeDir): void {
  const dirs = { codexAdapter: 'codex-adapter', hostRuntime: 'host-runtime', core: 'core', mcpServer: 'pd-mcp-server' } as const;
  for (const key of Object.keys(dirs) as (keyof typeof dirs)[]) {
    writeJson(path.join(dir, dirs[key], 'package.json'), { name: `@principles/${dirs[key]}`, version: cohort[key] });
  }
}

function writeRuntime(runtimeDir: string, cohort: CodexRuntimeCohort): void {
  const packages = {
    codexAdapter: '@principles/codex-adapter',
    hostRuntime: '@principles/host-runtime',
    core: '@principles/core',
    mcpServer: '@principles/pd-mcp-server',
  } as const;
  for (const key of Object.keys(packages) as (keyof typeof packages)[]) {
    writeJson(path.join(runtimeDir, 'node_modules', packages[key], 'package.json'), { name: packages[key], version: cohort[key] });
  }
  // The launcher binds the canonical server entry, so an installed-runtime
  // fixture must contain it: reporting success while the entry is missing is
  // exactly the fail-open this file guards against.
  const mcpEntryDir = path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist');
  fs.mkdirSync(mcpEntryDir, { recursive: true });
  fs.writeFileSync(path.join(mcpEntryDir, 'index.js'), 'exports.main = async () => 0;\n', 'utf8');
  // A resolvable pd-hook entry, so the REAL hook wrapper can be spawned
  // against this fixture and its resolution asserted (not just package.json).
  const adapterDir = path.join(runtimeDir, 'node_modules', '@principles', 'codex-adapter');
  writeJson(path.join(adapterDir, 'package.json'), {
    name: '@principles/codex-adapter',
    version: cohort.codexAdapter,
    exports: { './pd-hook': './dist/pd-hook.js' },
  });
  fs.mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(adapterDir, 'dist', 'pd-hook.js'),
    `process.stdout.write('PD_HOOK_RUNTIME ${cohort.codexAdapter}\\n');\nprocess.stdout.write('{}\\n');\n`, 'utf8');
}

const pdHookPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', 'plugins', 'principles-disciple', 'hooks', 'pd-hook.cjs',
);

/** Run the real hook wrapper; it resolves the adapter from PLUGIN_DATA. */
function runRealHook(): string {
  const result = spawnSync(process.execPath, [pdHookPath], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    env: { ...process.env, PLUGIN_DATA: pluginDataRoot() },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function cacheRoot(version: string, homeDir: string = codexHome): string {
  return path.join(homeDir, 'plugins', 'cache', CACHE_MARKETPLACE, 'principles-disciple', version);
}

/**
 * A REAL scripts/pd-setup.cjs stand-in for exercising the production default
 * command runner (no injected fake): materializes the payload pin into
 * --plugin-data/runtime and records the argv it received, so a test can prove
 * the arguments were not split by a command-processor command line.
 */
const PD_SETUP_STANDIN = [
  "'use strict';",
  "const fs = require('fs');",
  "const path = require('path');",
  "function val(flag) { const i = process.argv.indexOf(flag); return i === -1 ? undefined : process.argv[i + 1]; }",
  "const pluginRoot = val('--plugin-root');",
  "const dataRoot = val('--plugin-data');",
  "const pin = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'runtime-version.json'), 'utf8'));",
  "const names = { codexAdapter: '@principles/codex-adapter', hostRuntime: '@principles/host-runtime', core: '@principles/core', mcpServer: '@principles/pd-mcp-server' };",
  "for (const key of Object.keys(names)) {",
  "  const dir = path.join(dataRoot, 'runtime', 'node_modules', names[key]);",
  "  fs.mkdirSync(dir, { recursive: true });",
  "  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: names[key], version: pin[key] }));",
  "}",
  "fs.mkdirSync(dataRoot, { recursive: true });",
  "fs.writeFileSync(path.join(dataRoot, 'argv-received.json'), JSON.stringify(process.argv.slice(2)));",
  // pd-setup.cjs also writes the launcher binding beside the payload; the
  // installer now verifies it, so a stand-in that skips it would fail the run.
  "const runtimeDir = path.join(dataRoot, 'runtime');",
  "fs.writeFileSync(path.join(pluginRoot, 'mcp-binding.json'), JSON.stringify({",
  "  schemaVersion: 'pd.mcp-binding.v1',",
  "  host: 'codex',",
  "  workspaceDir: val('--workspace'),",
  "  runtimeDir,",
  "  serverEntry: path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist', 'index.js'),",
  "  versions: { mcpServer: pin.mcpServer, core: pin.core },",
  "}));",
].join('\n');

function pluginDataRoot(): string {
  return path.join(codexHome, 'plugins', 'data', `principles-disciple-${CACHE_MARKETPLACE}`);
}

/** The binding shape pd-setup.cjs writes beside the payload (Gate 4). */
function writeBinding(
  pluginRoot: string,
  runtimeDir: string,
  cohort: CodexRuntimeCohort,
  workspaceDir: string = ctx.workspaceDir,
): void {
  writeJson(path.join(pluginRoot, 'mcp-binding.json'), {
    schemaVersion: 'pd.mcp-binding.v1',
    host: 'codex',
    workspaceDir,
    runtimeDir,
    serverEntry: path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist', 'index.js'),
    versions: { mcpServer: cohort.mcpServer, core: cohort.core },
  });
}

function seedSourcePayload(version: string, cohort: CodexRuntimeCohort): string {
  const sourceRoot = path.join(home, 'marketplace-source', 'plugins', 'principles-disciple');
  writePin(sourceRoot, cohort, version);
  return sourceRoot;
}

/** Fake host boundary: performs the same cache copy `codex plugin add` does. */
function fakeHost(overrides: {
  refreshOk?: boolean;
  refreshDetail?: string;
  setupOk?: boolean;
} = {}): { runCommand: (file: string, args: readonly string[], timeoutMs: number) => CodexCommandResult; calls: string[][] } {
  const calls: string[][] = [];
  const runCommand = (file: string, args: readonly string[]): CodexCommandResult => {
    calls.push([file, ...args]);
    if (file === 'codex') {
      // Snapshot refresh (Git marketplaces only). Local marketplaces refuse it;
      // the installer treats it as best-effort, so the fake accepts it too.
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'upgrade') {
        return { ok: true };
      }
      if (overrides.refreshOk === false) return { ok: false, detail: overrides.refreshDetail ?? 'marketplace unreachable' };
      // `codex plugin add <plugin>@<marketplace>` installs the marketplace
      // source's current payload version into the cache (the host's copy).
      const source = path.join(home, 'marketplace-source', 'plugins', 'principles-disciple');
      const manifest = JSON.parse(fs.readFileSync(path.join(source, '.codex-plugin', 'plugin.json'), 'utf8')) as { version: string };
      fs.cpSync(source, cacheRoot(manifest.version), { recursive: true });
      return { ok: true };
    }
    // pd-setup.cjs: materialize the payload pin into --plugin-data/runtime.
    const dataIndex = args.indexOf('--plugin-data');
    const dataDir = dataIndex === -1 ? undefined : args[dataIndex + 1];
    if (dataDir === undefined || overrides.setupOk === false) {
      return { ok: false, detail: 'npm install failed' };
    }
    const version = path.basename(path.dirname(path.dirname(args[0] ?? '')));
    const pin = JSON.parse(fs.readFileSync(path.join(cacheRoot(version), 'runtime-version.json'), 'utf8')) as CodexRuntimeCohort;
    const rootIndex = args.indexOf('--plugin-root');
    const pluginRoot = rootIndex === -1 ? cacheRoot(version) : (args[rootIndex + 1] ?? cacheRoot(version));
    const runtimeDir = path.join(dataDir, 'runtime');
    writeRuntime(runtimeDir, pin);
    // pd-setup.cjs writes the launcher binding beside the payload; without it
    // the Codex launcher exits `binding_missing` and pd-recall is unavailable.
    writeBinding(pluginRoot, runtimeDir, pin);
    return { ok: true };
  };
  return { runCommand, calls };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-update-chain-'));
  codexHome = path.join(home, '.codex');
  canonicalRuntimeDir = path.join(home, '.pd', 'runtime');
  // The binding must record an EXISTING workspace: the launcher refuses
  // binding_workspace_missing, so a healthy-binding fixture needs the dir.
  fs.mkdirSync(ctx.workspaceDir, { recursive: true });
  // Cached payload one cohort behind the PD release + a runtime that trails
  // its OWN pin — exactly the 2026-11-11 state.
  writePin(cacheRoot('0.3.19'), OLD_COHORT, '0.3.19');
  writeCanonical(NEW_COHORT);
  writeRuntime(path.join(pluginDataRoot(), 'runtime'), OLD_COHORT);
  seedSourcePayload('0.3.20', NEW_COHORT);
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(ctx.workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Codex marketplace update chain', () => {
  it('refreshes the stale payload in place and installs the payload pin into PLUGIN_DATA', async () => {
    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });

    const result = await installer.install(ctx);

    expect(result.success).toBe(true);
    expect(result.configAction).toBe('updated');
    // BEFORE: "Codex Marketplace plugin already installed" — nothing changed.
    expect(result.reason).toContain('payload refreshed 0.3.19 → 0.3.20');
    expect(result.reason).toContain('runtime installed at the payload pin');
    expect(fs.existsSync(cacheRoot('0.3.20'))).toBe(true);
    const runtimeCore = JSON.parse(fs.readFileSync(
      path.join(pluginDataRoot(), 'runtime', 'node_modules', '@principles', 'core', 'package.json'), 'utf8',
    )) as { version: string };
    expect(runtimeCore.version).toBe(NEW_COHORT.core);

    // No uninstall/remove anywhere in the host command; the snapshot refresh
    // (Git marketplaces) runs BEFORE the in-place add.
    const upgradeIndex = host.calls.findIndex((call) => call[0] === 'codex'
      && call[1] === 'plugin' && call[2] === 'marketplace' && call[3] === 'upgrade');
    const addIndex = host.calls.findIndex((call) => call[0] === 'codex'
      && call[1] === 'plugin' && call[2] === 'add');
    expect(upgradeIndex).toBeGreaterThan(-1);
    expect(host.calls[upgradeIndex]?.slice(1)).toEqual(['plugin', 'marketplace', 'upgrade', CACHE_MARKETPLACE]);
    expect(addIndex).toBeGreaterThan(upgradeIndex);
    expect(host.calls[addIndex]?.slice(1)).toEqual(['plugin', 'add', `principles-disciple@${CACHE_MARKETPLACE}`]);
    const setupCall = host.calls.find((call) => call[0] !== 'codex');
    expect(setupCall).toContain('--skip-init');
    expect(setupCall).toContain('--plugin-data');
  });

  it('makes the REAL pd-hook resolve the runtime the upgrade installed (before: the stale one)', async () => {
    // BEFORE the reconcile the hook resolves the old PLUGIN_DATA runtime. This
    // is asserted through the real wrapper's resolution, not a config string.
    expect(runRealHook()).toContain(`PD_HOOK_RUNTIME ${OLD_COHORT.codexAdapter}`);

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    expect((await installer.install(ctx)).success).toBe(true);

    // AFTER: same hook entry, same PLUGIN_DATA root — now the new adapter.
    const after = runRealHook();
    expect(after).toContain(`PD_HOOK_RUNTIME ${NEW_COHORT.codexAdapter}`);
    expect(after).not.toContain(`PD_HOOK_RUNTIME ${OLD_COHORT.codexAdapter}`);
  });

  it('reports the stale payload explicitly when the in-place refresh cannot run (never a silent "already installed")', async () => {
    const host = fakeHost({ refreshOk: false, refreshDetail: 'codex: timed out after 120s' });
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });

    const result = await installer.install(ctx);

    expect(result.success).toBe(false);
    expect(result.manualActionRequired).toBe(true);
    expect(result.reason).toContain('is behind the PD release being installed');
    expect(result.reason).toContain('timed out after 120s');
    expect(result.nextAction).toContain('codex plugin add principles-disciple@principles');
    expect(result.nextAction).not.toContain('remove');
    // Nothing was mutated by the failed path.
    expect(fs.existsSync(cacheRoot('0.3.20'))).toBe(false);
  });

  it('names the marketplace repair when the source cannot be loaded (never repeats the failed command)', async () => {
    // The 2026-11-12 Owner case: the configured LOCAL marketplace directory was
    // deleted, so `codex plugin add` failed while LOADING the marketplace. The
    // next action must repair the source, not tell the operator to re-run the
    // command that just failed.
    const host = fakeHost({
      refreshOk: false,
      refreshDetail: 'Error: failed to load marketplace(s): marketplace root does not contain a supported manifest',
    });
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });

    const result = await installer.install(ctx);

    expect(result.success).toBe(false);
    expect(result.manualActionRequired).toBe(true);
    expect(result.nextAction).toContain('marketplace remove principles');
    expect(result.nextAction).toContain('marketplace add csuzngjh/principles');
    expect(result.nextAction).not.toContain('plugin add principles-disciple@principles');
    expect(fs.existsSync(cacheRoot('0.3.20'))).toBe(false);
  });

  it('installs a runtime that trails the payload pin even when the payload itself is current', async () => {
    // Payload already at the release, runtime still one cohort behind its pin.
    writePin(cacheRoot('0.3.19'), NEW_COHORT, '0.3.19');
    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });

    const result = await installer.install(ctx);

    expect(result.success).toBe(true);
    expect(result.configAction).toBe('updated');
    expect(result.reason).toContain('payload 0.3.19 is current');
    expect(result.reason).toContain('runtime installed at the payload pin');
    // No payload refresh was needed, so the host CLI was never called.
    expect(host.calls.some((call) => call[0] === 'codex')).toBe(false);
  });

  it('does not claim freshness when the canonical runtime is unreadable', async () => {
    // Traffic is NOT `preserved` + "already installed": freshness must be
    // stated as unverifiable so the operator is not given false comfort.
    writePin(cacheRoot('0.3.19'), OLD_COHORT, '0.3.19');
    writeRuntime(path.join(pluginDataRoot(), 'runtime'), OLD_COHORT);
    fs.mkdirSync(path.join(home, 'empty-runtime'), { recursive: true });
    const host = fakeHost();
    const installer = new CodexHostInstaller({
      codexHome,
      canonicalRuntimeDir: path.join(home, 'empty-runtime'),
      runCommand: host.runCommand,
    });

    const result = await installer.install(ctx);

    expect(result.success).toBe(true);
    expect(result.reason).toContain('freshness is unverifiable');
    expect(result.reason).not.toContain('already installed');
  });

  it('fails loudly when the Marketplace source itself is behind (refresh succeeds but cannot help)', async () => {
    // The source serves exactly the stale payload the cache already has, so
    // `codex plugin add` "succeeds" without moving anything forward. BEFORE
    // the post-refresh check this returned success + "payload refreshed
    // 0.3.19 → 0.3.19" while the host stayed behind the release.
    seedSourcePayload('0.3.19', OLD_COHORT);
    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });

    const result = await installer.install(ctx);

    expect(result.success).toBe(false);
    expect(result.manualActionRequired).toBe(true);
    expect(result.configAction).toBe('skipped');
    expect(result.reason).toContain('still behind the PD release being installed');
    expect(result.reason).toContain(`core@${OLD_COHORT.core}`);
    expect(result.reason).toContain(`core@${NEW_COHORT.core}`);
    expect(result.reason).toContain('source it serves is itself behind');
    expect(result.nextAction).toContain('git pull');
    expect(result.nextAction).not.toContain('plugin remove');
    // The refused path did not align PLUGIN_DATA: it still holds the old cohort.
    const runtimeCore = JSON.parse(fs.readFileSync(
      path.join(pluginDataRoot(), 'runtime', 'node_modules', '@principles', 'core', 'package.json'), 'utf8',
    )) as { version: string };
    expect(runtimeCore.version).toBe(OLD_COHORT.core);
  });

  it('runs pd-setup with REAL argv that survive spaces in paths (no command processor)', async () => {
    // Payload already current (pin == canonical) so no `codex` call happens;
    // only the runtime alignment runs — through the REAL default command
    // runner (no injected fake). Every path involved contains a space, which a
    // command-processor command line (args joined without quoting) would split
    // apart (2026-11-11 review P2).
    const spacedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd spaced home-'));
    try {
      const spacedCodexHome = path.join(spacedHome, '.co dex');
      const spacedCanonical = path.join(spacedHome, 'canon ical');
      const spacedData = path.join(spacedCodexHome, 'plugins', 'data', `principles-disciple-${CACHE_MARKETPLACE}`);
      const spacedCache = cacheRoot('0.3.19', spacedCodexHome);
      writePin(spacedCache, NEW_COHORT, '0.3.19');
      writeCanonical(NEW_COHORT, spacedCanonical);
      writeRuntime(path.join(spacedData, 'runtime'), OLD_COHORT);
      fs.mkdirSync(path.dirname(path.join(spacedCache, 'scripts', 'pd-setup.cjs')), { recursive: true });
      fs.writeFileSync(path.join(spacedCache, 'scripts', 'pd-setup.cjs'), PD_SETUP_STANDIN, 'utf8');

      const installer = new CodexHostInstaller({ codexHome: spacedCodexHome, canonicalRuntimeDir: spacedCanonical });
      const result = await installer.install(ctx);

      expect(result.success, result.reason).toBe(true);
      expect(result.configAction).toBe('updated');
      // The setup received the exact paths — proof there was no shell split.
      const argv = JSON.parse(fs.readFileSync(path.join(spacedData, 'argv-received.json'), 'utf8')) as string[];
      const dataIdx = argv.indexOf('--plugin-data');
      expect(dataIdx).toBeGreaterThan(-1);
      expect(argv[dataIdx + 1]).toBe(spacedData);
      // And the runtime really moved to the payload pin.
      const runtimeCore = JSON.parse(fs.readFileSync(
        path.join(spacedData, 'runtime', 'node_modules', '@principles', 'core', 'package.json'), 'utf8',
      )) as { version: string };
      expect(runtimeCore.version).toBe(NEW_COHORT.core);
    } finally {
      fs.rmSync(spacedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 120_000);

  it('repairs the MCP binding when a payload refresh deleted it but the runtime pin is unchanged', async () => {
    // Exactly the 2026-11-11 state: the cache moved to a new payload version
    // with the SAME cohort (runtime already at the pin), so "runtime trails the
    // pin" is false and the binding was never rewritten. The Codex launcher
    // then exits `binding_missing` and pd-recall never reaches tools/list.
    writePin(cacheRoot('0.3.22'), NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    expect(fs.existsSync(path.join(cacheRoot('0.3.22'), 'mcp-binding.json'))).toBe(false);

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install(ctx);

    // BEFORE: configAction 'preserved' + "runtime matches the payload pin",
    // no setup call, no binding file.
    expect(result.success, result.reason).toBe(true);
    expect(result.configAction).toBe('updated');
    expect(host.calls.some((call) => call[0] !== 'codex')).toBe(true);
    expect(result.reason).toContain('runtime matches the payload pin');
    expect(result.reason).toContain('mcp binding written beside the payload');
    const binding = JSON.parse(fs.readFileSync(path.join(cacheRoot('0.3.22'), 'mcp-binding.json'), 'utf8')) as {
      host: string; runtimeDir: string; versions: { mcpServer: string; core: string };
    };
    expect(binding.host).toBe('codex');
    expect(binding.runtimeDir).toBe(runtimeDir);
    expect(binding.versions).toEqual({ mcpServer: NEW_COHORT.mcpServer, core: NEW_COHORT.core });
  });

  it('does not run pd-setup for a payload whose binding already binds its runtime', async () => {
    writePin(cacheRoot('0.3.22'), NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    writeBinding(cacheRoot('0.3.22'), runtimeDir, NEW_COHORT);

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install(ctx);

    expect(result.success, result.reason).toBe(true);
    expect(result.configAction).toBe('preserved');
    expect(result.reason).toContain('runtime matches the payload pin');
    // Neither a host refresh nor pd-setup is warranted.
    expect(host.calls).toEqual([]);
  });

  it('treats the host-persistent PLUGIN_DATA binding as healthy after a payload refresh (PRI-1248)', async () => {
    writePin(cacheRoot('0.3.22'), NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    // Simulate a host cache rebuild: only the durable copy survived.
    writeBinding(cacheRoot('0.3.22'), runtimeDir, NEW_COHORT);
    fs.renameSync(
      path.join(cacheRoot('0.3.22'), 'mcp-binding.json'),
      path.join(pluginDataRoot(), 'mcp-binding.json'),
    );

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install(ctx);

    expect(result.success, result.reason).toBe(true);
    expect(result.configAction).toBe('preserved');
    expect(result.reason).toContain('runtime matches the payload pin');
    expect(host.calls).toEqual([]);
  });

  it('repairs a binding whose workspace belongs to another PD host (PRI-1247)', async () => {
    writePin(cacheRoot('0.3.22'), NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    const foreignWorkspace = path.join(home, 'clawd');
    fs.mkdirSync(foreignWorkspace, { recursive: true });
    writeBinding(cacheRoot('0.3.22'), runtimeDir, NEW_COHORT, foreignWorkspace);

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, homeDir: home, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install(ctx);

    expect(result.success, result.reason).toBe(true);
    expect(result.configAction).toBe('updated');
    expect(host.calls.some((call) => call[0] !== 'codex')).toBe(true);
    const repaired = JSON.parse(fs.readFileSync(path.join(cacheRoot('0.3.22'), 'mcp-binding.json'), 'utf8')) as {
      workspaceDir: string;
    };
    expect(repaired.workspaceDir).toBe(ctx.workspaceDir);
  });

  it('keeps a binding that points at ANOTHER workspace (workspaceDir is not a repair trigger)', async () => {
    // The binding records the workspace setup ran in; the install context is
    // whatever directory the upgrade happens to run from. Comparing them would
    // never converge (every workspace would look like a mismatch) and pd-setup
    // is the only writer — so a healthy runtime+binding must be left alone.
    writePin(cacheRoot('0.3.22'), NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    // The recorded workspace must EXIST (the launcher refuses
    // binding_workspace_missing), but it need not be the install context.
    fs.mkdirSync(path.join(home, 'workspace-A'), { recursive: true });
    writeBinding(cacheRoot('0.3.22'), runtimeDir, NEW_COHORT, path.join(home, 'workspace-A'));

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install({ ...ctx, workspaceDir: path.join(home, 'workspace-B') });

    expect(result.success, result.reason).toBe(true);
    expect(result.configAction).toBe('preserved');
    expect(result.reason).toContain('runtime matches the payload pin');
    expect(result.reason).not.toContain('mcp binding written beside the payload');
    expect(host.calls).toEqual([]);
    // The binding was not rewritten to the install context's workspace.
    const binding = JSON.parse(fs.readFileSync(path.join(cacheRoot('0.3.22'), 'mcp-binding.json'), 'utf8')) as {
      workspaceDir: string;
    };
    expect(binding.workspaceDir).toBe(path.join(home, 'workspace-A'));
  });

  // Table-driven from the shared declaration (@principles/install-layout): a
  // binding the launcher refuses must never count as healthy, or pd-setup is
  // skipped and pd-recall stays dead. The four required cases (missing
  // workspaceDir, missing serverEntry, relative path, non-canonical entry) are
  // in this table; `valid` is excluded because it must NOT trigger a rewrite.
  for (const fixture of MCP_BINDING_FIXTURES) {
    if (fixture.expectedReasonPrefix === null) continue;
    it(`repairs the MCP binding when ${fixture.description} (${fixture.id})`, async () => {
      const payload = cacheRoot('0.3.22');
      writePin(payload, NEW_COHORT, '0.3.22');
      const runtimeDir = path.join(pluginDataRoot(), 'runtime');
      writeRuntime(runtimeDir, NEW_COHORT);
      writeJson(path.join(payload, 'mcp-binding.json'), buildMcpBindingFixture(fixture.id, {
        host: 'codex',
        runtimeDir,
        workspaceDir: ctx.workspaceDir,
        foreignServerEntry: path.join(home, 'elsewhere', 'dist', 'index.js'),
        versions: { mcpServer: NEW_COHORT.mcpServer, core: NEW_COHORT.core },
      }));

      const host = fakeHost();
      const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
      const result = await installer.install(ctx);

      // BEFORE: the looser health check accepted this binding, so the installer
      // reported 'preserved' and the launcher failed closed on the same file.
      expect(result.success, result.reason).toBe(true);
      expect(result.configAction).toBe('updated');
      expect(result.reason).toContain('mcp binding written beside the payload');
      expect(host.calls.some((call) => call[0] !== 'codex')).toBe(true);

      // The rewritten binding is one the launcher's own gate accepts.
      const repaired: unknown = JSON.parse(fs.readFileSync(path.join(payload, 'mcp-binding.json'), 'utf8'));
      const verdict = validateMcpBinding(repaired, 'codex', process.platform);
      expect(verdict.ok, verdict.ok ? '' : verdict.reason).toBe(true);
    });
  }

  it('runs the REAL pd-setup and writes the binding the launcher requires', async () => {
    const payload = cacheRoot('0.3.22');
    writePin(payload, NEW_COHORT, '0.3.22');
    const repoPlugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'plugins', 'principles-disciple');
    fs.mkdirSync(path.join(payload, 'scripts'), { recursive: true });
    for (const file of ['pd-setup.cjs', 'pd-locate.cjs', 'native-pain-delivery-registration.cjs']) {
      fs.copyFileSync(path.join(repoPlugin, 'scripts', file), path.join(payload, 'scripts', file));
    }
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    // A marker that agrees with the bytes keeps pd-setup off the network: it
    // only has to write the binding.
    writeJson(path.join(runtimeDir, '.pd-runtime.json'), { ...NEW_COHORT, installedAt: '2026-11-11T00:00:00.000Z' });
    fs.mkdirSync(path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist', 'index.js'), '', 'utf8');

    const realSetup = (file: string, args: readonly string[]): CodexCommandResult => {
      const result = spawnSync(file, [...args], {
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
        // Isolate the setup's home so worker registration cannot touch the
        // developer's real install manifest.
        env: { ...process.env, USERPROFILE: home, HOME: home, PLUGIN_ROOT: '', PLUGIN_DATA: '', CODEX_HOME: codexHome },
      });
      return result.status === 0
        ? { ok: true }
        : { ok: false, detail: String(result.stderr || result.error?.message || 'setup failed').slice(-400) };
    };
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: realSetup });
    const installWorkspace = path.join(home, 'ws');
    fs.mkdirSync(installWorkspace, { recursive: true });
    const result = await installer.install({ ...ctx, workspaceDir: installWorkspace });

    expect(result.success, result.reason).toBe(true);
    const binding = JSON.parse(fs.readFileSync(path.join(payload, 'mcp-binding.json'), 'utf8')) as {
      schemaVersion: string; host: string; runtimeDir: string;
    };
    expect(binding.schemaVersion).toBe('pd.mcp-binding.v1');
    expect(binding.host).toBe('codex');
    expect(binding.runtimeDir).toBe(runtimeDir);
    // PRI-1248: the SAME real setup also writes the host-persistent copy that
    // survives a payload cache rebuild, and it records this host's workspace.
    const durable = JSON.parse(fs.readFileSync(path.join(pluginDataRoot(), 'mcp-binding.json'), 'utf8')) as {
      host: string; workspaceDir: string; runtimeDir: string;
    };
    expect(durable.host).toBe('codex');
    expect(durable.workspaceDir).toBe(installWorkspace);
    expect(durable.runtimeDir).toBe(runtimeDir);
  });

  it('repairs a binding whose recorded server entry no longer exists (shape is not existence)', async () => {
    // Shape-valid, canonically named, at the pin — and dead: the entry the
    // launcher resolves is gone. BEFORE: the shape-only health check called
    // this healthy, skipped pd-setup and reported 'preserved', while the
    // launcher exited server_entry_missing and pd-recall never appeared.
    const payload = cacheRoot('0.3.22');
    writePin(payload, NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    writeBinding(payload, runtimeDir, NEW_COHORT);
    fs.rmSync(path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist'), {
      recursive: true,
      force: true,
    });

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install(ctx);

    expect(result.success, result.reason).toBe(true);
    expect(result.configAction).toBe('updated');
    expect(result.reason).toContain('mcp binding written beside the payload');
    expect(host.calls.some((call) => call[0] !== 'codex')).toBe(true);
    const entry = path.join(runtimeDir, 'node_modules', '@principles', 'pd-mcp-server', 'dist', 'index.js');
    expect(fs.existsSync(entry)).toBe(true);
  });

  it('never reports success+preserved when the bound workspace is gone and setup cannot restore it', async () => {
    // pd-setup runs with --skip-init, so it cannot recreate a workspace. The
    // only honest outcome is a failure telling the operator to initialize it —
    // NOT 'preserved', which is what the shape-only check used to return while
    // the launcher exited binding_workspace_missing.
    const payload = cacheRoot('0.3.22');
    writePin(payload, NEW_COHORT, '0.3.22');
    const runtimeDir = path.join(pluginDataRoot(), 'runtime');
    writeRuntime(runtimeDir, NEW_COHORT);
    fs.rmSync(ctx.workspaceDir, { recursive: true, force: true });
    writeBinding(payload, runtimeDir, NEW_COHORT);

    const host = fakeHost();
    const installer = new CodexHostInstaller({ codexHome, canonicalRuntimeDir, runCommand: host.runCommand });
    const result = await installer.install(ctx);

    expect(result.success).toBe(false);
    expect(result.manualActionRequired).toBe(true);
    expect(host.calls.some((call) => call[0] !== 'codex')).toBe(true);
  });
});

describe('installed-host detection (upgrade coverage)', () => {
  it('detects only PD footprints, never a bare host directory', () => {
    // Start from a home with no PD footprint at all.
    fs.rmSync(path.join(codexHome, 'plugins'), { recursive: true, force: true });
    // WorkBuddy app dir without a PD registration is NOT a PD install (OD-03).
    fs.mkdirSync(path.join(home, '.workbuddy'), { recursive: true });

    // Detection resolves the workbuddy registry through ambient
    // WORKBUDDY_CONFIG_DIR — pin it to the sandbox so the planted footprint
    // is what gets judged, never a host-provided override.
    const previousConfigDir = process.env.WORKBUDDY_CONFIG_DIR;
    process.env.WORKBUDDY_CONFIG_DIR = path.join(home, '.workbuddy');
    try {
      expect(detectInstalledHosts(home, codexHome)).toEqual([]);

      fs.mkdirSync(path.join(home, '.openclaw', 'extensions', 'principles-disciple'), { recursive: true });
      writeJson(path.join(home, '.workbuddy', 'plugins', 'installed_plugins.json'), {
        schemaVersion: 2,
        plugins: { [WORKBUDDY_PLUGIN_KEY]: { version: '0.2.2' } },
      });
      // Re-seed the Codex marketplace cache (removed above).
      writePin(cacheRoot('0.3.19'), OLD_COHORT, '0.3.19');

      const detected = detectInstalledHosts(home, codexHome).map((entry) => entry.hostId).sort();
      expect(detected).toEqual(['codex', 'openclaw', 'workbuddy']);
    } finally {
      if (previousConfigDir === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
      else process.env.WORKBUDDY_CONFIG_DIR = previousConfigDir;
    }
  });

  it('detects an OpenClaw install registered in a custom OPENCLAW_STATE_DIR (Devin review #2699-0004)', () => {
    // No default-dir footprint; the extension lives ONLY in the custom state
    // dir the installer registered into. Detection must follow the same active
    // state dir, or a manifest repair drops the record and a sibling-host
    // uninstall removes the shared runtime underneath it.
    const stateDir = path.join(home, 'custom-openclaw-state');
    fs.mkdirSync(path.join(stateDir, 'extensions', 'principles-disciple'), { recursive: true });
    const previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    try {
      const detected = detectInstalledHosts(home, codexHome);
      const openclaw = detected.find((entry) => entry.hostId === 'openclaw');
      expect(openclaw, 'custom-state-dir OpenClaw install must be detected').toBeDefined();
      expect(openclaw?.evidence).toContain('custom-openclaw-state');
    } finally {
      if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previousStateDir;
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
