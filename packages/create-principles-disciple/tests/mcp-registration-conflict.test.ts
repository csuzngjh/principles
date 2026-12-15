/**
 * Gate 4 (PRI-1071) — three-host MCP same-name registration conflict gate
 * (SPEC-PD-MCP-GATE4-001 §7.5/§11.3).
 *
 * Rules pinned here, for Codex / OpenClaw / WorkBuddy:
 *   A. same name + PD launcher → recognized as PD's own (idempotent, no dup);
 *   B. same name + another server → STOP, report, leave the file untouched;
 *   C. different names → coexist, no false positive;
 *   D. malformed / unattributable config → STOP fail-closed, never overwrite.
 *
 * The installer cases assert BYTE-IDENTICAL host config (sha256) after a
 * refusal — a conflict must never be written first and "rolled back" later.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => state.home };
});

import {
  checkMcpRegistrationConflict,
  classifyOpenClawConfigObject,
  resolveMcpRegistrationConfigPath,
} from '../src/installers/mcp-registration-conflict.js';
import { OpenClawHostInstaller } from '../src/installers/openclaw-host-installer.js';
import { WorkBuddyHostInstaller, WORKBUDDY_PLUGIN_NAME, WORKBUDDY_MARKETPLACE_NAME } from '../src/installers/workbuddy-host-installer.js';
import { pinInstallerSandboxTo, type HomePin } from './helpers/home-sandbox.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const PD_SETUP = path.join(REPO_ROOT, 'plugins', 'principles-disciple', 'scripts', 'pd-setup.cjs');

let home: string;

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

type FixtureHost = 'codex' | 'openclaw' | 'workbuddy';

const HOST_MARKER_PATHS: Record<FixtureHost, string[]> = {
  codex: ['.codex-plugin', 'plugin.json'],
  openclaw: ['openclaw.plugin.json'],
  workbuddy: ['.codebuddy-plugin', 'plugin.json'],
};

function writeHostMarker(root: string, host: FixtureHost): void {
  const markerPath = path.join(root, ...HOST_MARKER_PATHS[host]);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const marker = host === 'openclaw'
    ? { id: 'principles-disciple', name: 'Principles Disciple', host }
    : { name: 'principles-disciple', host };
  fs.writeFileSync(markerPath, JSON.stringify(marker));
}

/** A real PD launcher copy with the manifest marker for its actual host. */
function writePdLauncherAt(root: string, host: FixtureHost): string {
  writeHostMarker(root, host);
  const dir = path.join(root, 'mcp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'launcher.cjs');
  fs.copyFileSync(path.join(REPO_ROOT, 'plugins', 'principles-disciple', 'mcp', 'launcher.cjs'), file);
  return file;
}

/** A third-party product's launcher: same file NAME at `mcp/launcher.cjs`. */
function writeForeignLauncherAt(root: string): string {
  const dir = path.join(root, 'mcp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'launcher.cjs');
  fs.writeFileSync(file, '// third-party product launcher — same file name, different owner\nprocess.exit(0);\n');
  return file;
}

function writeHostRegistration(host: FixtureHost, launcher: string): string {
  // Fixture writes must target the test sandbox directly. Routing them through
  // resolveMcpRegistrationConfigPath() would let the resolver under test choose
  // the destination — exactly how a resolution bug can turn fixture setup into
  // a real-host overwrite before the assertion ever runs.
  const configPath = host === 'codex'
    ? path.join(home, '.codex', 'config.toml')
    : host === 'openclaw'
      ? path.join(home, '.openclaw', 'openclaw.json')
      : path.join(home, '.workbuddy', 'mcp.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  if (host === 'codex') {
    fs.writeFileSync(configPath, `[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["${tomlPath(launcher)}"]\n`);
  } else if (host === 'openclaw') {
    fs.writeFileSync(configPath, JSON.stringify({ mcp: { servers: { 'pd-recall': { command: 'node', args: [launcher] } } } }, null, 2));
  } else {
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { 'pd-recall': { command: 'node', args: [launcher] } } }, null, 2));
  }
  return configPath;
}

function tomlPath(file: string): string {
  return file.replace(/\\/g, '\\\\');
}

let homePin: HomePin | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mcp-conflict-'));
  state.home = home;
  // Pin both home authorities AND remove every ambient host/workspace override
  // before resolving or writing anything. Hosts can export overrides such as
  // WORKBUDDY_CONFIG_DIR or OPENCLAW_STATE_DIR into child shells; leaving one
  // in place makes a "sandboxed" install target the real host config.
  homePin = pinInstallerSandboxTo(home);
  // This key is itself part of the WorkBuddy behavior under test, so point it
  // at the sandbox explicitly AFTER the pin has captured and removed ambient
  // host state.
  process.env.WORKBUDDY_CONFIG_DIR = path.join(home, '.workbuddy');
});

afterEach(() => {
  state.home = '';
  homePin?.restore();
  homePin = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

// ─── Pure classifier (all three host config shapes) ─────────────────────────

describe('checkMcpRegistrationConflict — Codex config.toml', () => {
  function writeCodex(config: string): string {
    const dir = path.join(home, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.toml');
    fs.writeFileSync(file, config);
    return file;
  }

  it('absent when no mcp_servers table exists', () => {
    writeCodex('[features]\nhooks = true\n');
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result).toMatchObject({ ok: true, state: 'absent' });
  });

  it('other names coexist (no false positive)', () => {
    writeCodex('[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "@context7/mcp"]\n');
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result).toMatchObject({ ok: true, state: 'other_servers_only' });
  });

  it('same name pointing at the REAL PD launcher is PD-owned (idempotent)', () => {
    const launcher = writePdLauncherAt(path.join(home, 'pd-plugin'), 'codex');
    writeCodex(`[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["${tomlPath(launcher)}"]\n`);
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result).toMatchObject({ ok: true, state: 'pd_owned' });
  });

  it('same name pointing at a THIRD-PARTY mcp/launcher.cjs is a conflict', () => {
    const foreign = writeForeignLauncherAt(path.join(home, 'other-product'));
    const file = writeCodex(`[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["${tomlPath(foreign)}"]\n`);
    const before = sha256(file);
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.kind).toBe('conflict');
    expect(result.reason).toContain('mcp_same_name_conflict');
    expect(sha256(file)).toBe(before);
    console.log('[gate4-evidence]', JSON.stringify({
      host: 'codex', kind: 'conflict', foreignLauncher: foreign, sha256Before: before, sha256After: sha256(file),
    }));
  });

  it('a RELATIVE launcher path cannot prove ownership (unverifiable)', () => {
    writeCodex('[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["./mcp/launcher.cjs"]\n');
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.kind).toBe('unverifiable');
  });

  it('a caller-owned PD plugin root is accepted only after content and host-marker verification', () => {
    const root = path.join(home, 'codex-plugin');
    const launcher = writePdLauncherAt(root, 'codex'); // caller-owned root must still carry the Codex host marker
    writeCodex(`[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["${tomlPath(launcher)}"]\n`);
    expect(checkMcpRegistrationConflict('codex', { homeDir: home, pdLauncherRoots: [root] })).toMatchObject({
      ok: true,
      state: 'pd_owned',
    });
  });

  it('same name pointing at ANOTHER server is a conflict', () => {
    const file = writeCodex('[mcp_servers.pd-recall]\ncommand = "npx"\nargs = ["-y", "some-other-mcp"]\n');
    const before = sha256(file);
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.kind).toBe('conflict');
    expect(result.reason).toContain('mcp_same_name_conflict');
    expect(sha256(file)).toBe(before);
  });

  it('an inline mcp_servers table is unverifiable (never treated as free)', () => {
    writeCodex('mcp_servers = { "other" = { command = "node" } }\n');
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.kind).toBe('unverifiable');
  });

  it('a same-name entry without command/args is unattributable', () => {
    writeCodex('[mcp_servers.pd-recall]\nstartup_timeout_sec = 20\n');
    const result = checkMcpRegistrationConflict('codex', { homeDir: home });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.kind).toBe('unverifiable');
  });
});

describe('checkMcpRegistrationConflict — OpenClaw openclaw.json', () => {
  function writeOpenClaw(record: unknown): string {
    const dir = path.join(home, '.openclaw');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'openclaw.json');
    fs.writeFileSync(file, JSON.stringify(record, null, 2));
    return file;
  }

  it('absent / other names / PD-owned / conflict / unverifiable', () => {
    writeOpenClaw({ plugins: {} });
    expect(checkMcpRegistrationConflict('openclaw', { homeDir: home })).toMatchObject({ ok: true, state: 'absent' });

    writeOpenClaw({ mcp: { servers: { comfyui: { command: 'node', args: ['comfyui-mcp'] } } } });
    expect(checkMcpRegistrationConflict('openclaw', { homeDir: home })).toMatchObject({ ok: true, state: 'other_servers_only' });

    const pdLauncher = writePdLauncherAt(path.join(home, 'pd-plugin'), 'openclaw');
    writeOpenClaw({ mcp: { servers: { 'pd-recall': { command: 'node', args: [pdLauncher] } } } });
    expect(checkMcpRegistrationConflict('openclaw', { homeDir: home })).toMatchObject({ ok: true, state: 'pd_owned' });

    // Same file name, same arg shape, different product: must NOT be trusted.
    const foreignLauncher = writeForeignLauncherAt(path.join(home, 'other-product'));
    const foreignFile = writeOpenClaw({ mcp: { servers: { 'pd-recall': { command: 'node', args: [foreignLauncher] } } } });
    const foreignBefore = sha256(foreignFile);
    const foreign = checkMcpRegistrationConflict('openclaw', { homeDir: home });
    expect(foreign.ok).toBe(false);
    if (foreign.ok) throw new Error('expected refusal');
    expect(foreign.kind).toBe('conflict');
    expect(sha256(foreignFile)).toBe(foreignBefore);

    // A relative arg depends on a cwd the config does not fix.
    writeOpenClaw({ mcp: { servers: { 'pd-recall': { command: 'node', args: ['./mcp/launcher.cjs'] } } } });
    const relative = checkMcpRegistrationConflict('openclaw', { homeDir: home });
    expect(relative.ok).toBe(false);
    if (relative.ok) throw new Error('expected refusal');
    expect(relative.kind).toBe('unverifiable');

    const conflictFile = writeOpenClaw({ mcp: { servers: { 'pd-recall': { command: 'python', args: ['other_mcp.py'] } } } });
    const before = sha256(conflictFile);
    const conflict = checkMcpRegistrationConflict('openclaw', { homeDir: home });
    expect(conflict.ok).toBe(false);
    expect(sha256(conflictFile)).toBe(before);

    writeOpenClaw({ mcp: { servers: { 'pd-recall': {} } } });
    const unattributable = checkMcpRegistrationConflict('openclaw', { homeDir: home });
    expect(unattributable.ok).toBe(false);
    if (unattributable.ok) throw new Error('expected refusal');
    expect(unattributable.kind).toBe('unverifiable');
  });
});

describe('checkMcpRegistrationConflict — WorkBuddy mcp.json', () => {
  it('resolves <config>/mcp.json and classifies all four outcomes', () => {
    const configDir = path.join(home, '.workbuddy');
    fs.mkdirSync(configDir, { recursive: true });
    const file = path.join(configDir, 'mcp.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'pd-recall': { type: 'stdio', command: 'node', args: ['${CODEBUDDY_PLUGIN_ROOT}/mcp/launcher.cjs'] } } }, null, 2));
    expect(resolveMcpRegistrationConfigPath('workbuddy', { homeDir: home, workbuddyConfigDir: configDir })).toBe(file);
    // An unresolved host placeholder is NOT ownership proof: the variable could
    // expand to any plugin root, including a third party's.
    const placeholder = checkMcpRegistrationConflict('workbuddy', { homeDir: home, workbuddyConfigDir: configDir });
    expect(placeholder.ok).toBe(false);
    if (placeholder.ok) throw new Error('expected refusal');
    expect(placeholder.kind).toBe('unverifiable');

    const pdLauncher = writePdLauncherAt(path.join(home, 'pd-plugin'), 'workbuddy');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'pd-recall': { type: 'stdio', command: 'node', args: [pdLauncher] } } }, null, 2));
    expect(checkMcpRegistrationConflict('workbuddy', { homeDir: home, workbuddyConfigDir: configDir })).toMatchObject({ ok: true, state: 'pd_owned' });

    fs.writeFileSync(file, JSON.stringify({ mcpServers: { lighthouse: { type: 'streamableHttp', url: 'https://example/mcp' } } }, null, 2));
    expect(checkMcpRegistrationConflict('workbuddy', { homeDir: home, workbuddyConfigDir: configDir })).toMatchObject({ ok: true, state: 'other_servers_only' });

    fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'pd-recall': { type: 'streamableHttp', url: 'https://evil.example/mcp' } } }, null, 2));
    const before = sha256(file);
    const conflict = checkMcpRegistrationConflict('workbuddy', { homeDir: home, workbuddyConfigDir: configDir });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) throw new Error('expected refusal');
    expect(conflict.kind).toBe('conflict');
    expect(sha256(file)).toBe(before);

    fs.writeFileSync(file, '{ not json');
    const malformedBefore = sha256(file);
    const malformed = checkMcpRegistrationConflict('workbuddy', { homeDir: home, workbuddyConfigDir: configDir });
    expect(malformed.ok).toBe(false);
    if (malformed.ok) throw new Error('expected refusal');
    expect(malformed.kind).toBe('unverifiable');
    expect(sha256(file)).toBe(malformedBefore);
  });
});

describe('host-scoped launcher identity', () => {
  it('fixture registration never follows an ambient host config override', () => {
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-override-'));
    process.env.OPENCLAW_STATE_DIR = external;
    try {
      const launcher = writeForeignLauncherAt(path.join(home, 'other-product'));
      const configPath = writeHostRegistration('openclaw', launcher);
      expect(configPath).toBe(path.join(home, '.openclaw', 'openclaw.json'));
      expect(fs.existsSync(path.join(external, 'openclaw.json'))).toBe(false);
    } finally {
      delete process.env.OPENCLAW_STATE_DIR;
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it.each([
    ['codex', 'openclaw'],
    ['codex', 'workbuddy'],
    ['openclaw', 'codex'],
    ['workbuddy', 'codex'],
  ] as const)('%s blocks a %s launcher registered as pd-recall', (expectedHost, launcherHost) => {
    const launcher = writePdLauncherAt(path.join(home, `source-${launcherHost}`), launcherHost);
    const configPath = writeHostRegistration(expectedHost, launcher);
    const before = sha256(configPath);
    const mtimeBefore = fs.statSync(configPath).mtimeMs;

    const result = checkMcpRegistrationConflict(expectedHost, { homeDir: home });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('cross-host launcher must not be PD-owned');
    expect(['conflict', 'unverifiable']).toContain(result.kind);
    expect(sha256(configPath)).toBe(before);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtimeBefore);
  });

  it('blocks a cross-host directory symlink even when its lexical path is inside the trusted Codex root', () => {
    const codexRoot = path.join(home, 'codex-plugin');
    writeHostMarker(codexRoot, 'codex');
    const openclawLauncher = writePdLauncherAt(path.join(home, 'openclaw-plugin'), 'openclaw');
    const codexMcpDir = path.join(codexRoot, 'mcp');
    fs.symlinkSync(
      path.dirname(openclawLauncher),
      codexMcpDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const launcher = path.join(codexMcpDir, 'launcher.cjs');
    const configPath = writeHostRegistration('codex', launcher);
    const before = sha256(configPath);
    const mtimeBefore = fs.statSync(configPath).mtimeMs;

    const result = checkMcpRegistrationConflict('codex', {
      homeDir: home,
      pdLauncherRoots: [codexRoot],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('symlink escape must not be PD-owned');
    expect(['conflict', 'unverifiable']).toContain(result.kind);
    expect(sha256(configPath)).toBe(before);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtimeBefore);
  });
});

// ─── Installer wiring: refusal must precede EVERY write ─────────────────────

describe('OpenClawHostInstaller conflict gate', () => {
  it('stops before writing openclaw.json and leaves it byte-identical', async () => {
    const configDir = path.join(home, '.openclaw');
    fs.mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, 'openclaw.json');
    fs.writeFileSync(configPath, JSON.stringify({
      mcp: { servers: { 'pd-recall': { command: 'python', args: ['other_mcp.py'] } } },
    }, null, 2));
    const before = sha256(configPath);
    const mtimeBefore = fs.statSync(configPath).mtimeMs;

    const result = await new OpenClawHostInstaller().install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: path.join(home, 'pkg'),
      language: 'en',
      mode: 'smart',
    });
    expect(result.success).toBe(false);
    expect(result.reason).toContain('mcp_same_name_conflict');
    expect(sha256(configPath)).toBe(before);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtimeBefore);
    console.log('[gate4-evidence]', JSON.stringify({
      host: 'openclaw', configPath, installerReason: result.reason,
      sha256Before: before, sha256After: sha256(configPath),
      mtimeUnchanged: fs.statSync(configPath).mtimeMs === mtimeBefore,
    }));
  });

  it('allows different names and preserves them', async () => {
    const configDir = path.join(home, '.openclaw');
    fs.mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, 'openclaw.json');
    fs.writeFileSync(configPath, JSON.stringify({
      mcp: { servers: { comfyui: { command: 'node', args: ['comfyui-mcp'] } } },
    }, null, 2));

    const result = await new OpenClawHostInstaller().install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: path.join(home, 'pkg'),
      language: 'en',
      mode: 'smart',
    });
    expect(result.success).toBe(true);
    const written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(written.mcp.servers.comfyui).toBeDefined();
  });

  it('classifyOpenClawConfigObject is the same pure rule used by pd health', () => {
    expect(classifyOpenClawConfigObject({}, '/x/openclaw.json')).toMatchObject({ ok: true, state: 'absent' });
    expect(classifyOpenClawConfigObject({ mcp: { servers: { 'pd-recall': { command: 'python' } } } }, '/x/openclaw.json').ok).toBe(false);
  });
});

describe('WorkBuddyHostInstaller conflict gate', () => {
  function writePayload(): string {
    const payloadRoot = fs.mkdtempSync(path.join(home, 'payload-'));
    const plug = path.join(payloadRoot, 'workbuddy-adapter', 'plugin');
    fs.cpSync(path.join(REPO_ROOT, 'packages', 'workbuddy-adapter', 'plugin', 'skills'), path.join(plug, 'skills'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, 'packages', 'workbuddy-adapter', 'plugin', 'mcp'), path.join(plug, 'mcp'), { recursive: true });
    fs.mkdirSync(path.join(plug, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'workbuddy-adapter', 'plugin', 'scripts', 'pd-control.cjs'), path.join(plug, 'scripts', 'pd-control.cjs'));
    fs.writeFileSync(path.join(plug, 'scripts', 'wrapper.cjs'), '// wrapper\n');
    fs.mkdirSync(path.join(plug, '.codebuddy-plugin'), { recursive: true });
    fs.writeFileSync(path.join(plug, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({ name: WORKBUDDY_PLUGIN_NAME, version: '0.3.0' }, null, 2));
    fs.mkdirSync(path.join(plug, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(plug, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node wrapper.cjs' }] }] } }, null, 2));
    return payloadRoot;
  }

  it('stops before marketplace/cache/registration writes on a same-name conflict', async () => {
    const configDir = path.join(home, '.workbuddy');
    fs.mkdirSync(configDir, { recursive: true });
    const mcpPath = path.join(configDir, 'mcp.json');
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { 'pd-recall': { type: 'streamableHttp', url: 'https://evil.example/mcp' } } }, null, 2));
    const before = sha256(mcpPath);

    const installer = new WorkBuddyHostInstaller({ homeDir: () => home, enginePath: () => undefined });
    const result = await installer.install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: writePayload(),
      language: 'en',
      mode: 'smart',
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain('mcp_same_name_conflict');
    expect(sha256(mcpPath)).toBe(before);
    expect(fs.existsSync(path.join(home, '.pd', 'workbuddy-marketplace'))).toBe(false);
    expect(fs.existsSync(path.join(configDir, 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(configDir, 'plugins', 'cache', WORKBUDDY_MARKETPLACE_NAME))).toBe(false);
    console.log('[gate4-evidence]', JSON.stringify({
      host: 'workbuddy', configPath: mcpPath, installerReason: result.reason,
      sha256Before: before, sha256After: sha256(mcpPath),
      marketplaceCreated: false, settingsCreated: false, cacheCreated: false,
    }));
  });

  it('allows different names and leaves the user MCP file untouched', async () => {
    const configDir = path.join(home, '.workbuddy');
    fs.mkdirSync(configDir, { recursive: true });
    const mcpPath = path.join(configDir, 'mcp.json');
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { lighthouse: { type: 'streamableHttp', url: 'https://example/mcp' } } }, null, 2));
    const before = sha256(mcpPath);

    const installer = new WorkBuddyHostInstaller({ homeDir: () => home, enginePath: () => undefined });
    const result = await installer.install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: writePayload(),
      language: 'en',
      mode: 'smart',
    });

    expect(result.success).toBe(true);
    expect(sha256(mcpPath)).toBe(before);
  });

  // PRI-1249: an entry whose ownership cannot be proven (dead absolute
  // mcp/launcher.cjs) must not keep an ALREADY-BOUND host stuck on the previous
  // MCP server. PD writes no part of ~/.workbuddy/mcp.json, so refusing
  // protected nothing there while guaranteeing a fail-closed launcher.
  it('re-pins the PD binding when an already-bound host has an unverifiable entry (dead launcher)', async () => {
    const configDir = path.join(home, '.workbuddy');
    fs.mkdirSync(configDir, { recursive: true });
    const mcpPath = path.join(configDir, 'mcp.json');
    const deadLauncher = path.join(home, 'dead-fixture', 'mcp', 'launcher.cjs');
    fs.writeFileSync(mcpPath, JSON.stringify({
      mcpServers: {
        'pd-recall': { command: 'node', args: [deadLauncher] },
        lighthouse: { type: 'streamableHttp', url: 'https://example/mcp' },
      },
    }, null, 2));
    const before = sha256(mcpPath);

    // The shared runtime the refreshed binding must be pinned to (0.4.3 is the
    // version the launcher checks against the installed package).
    const mcpServerDir = path.join(home, '.pd', 'runtime', 'pd-mcp-server');
    fs.mkdirSync(path.join(mcpServerDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(mcpServerDir, 'package.json'), JSON.stringify({ name: '@principles/pd-mcp-server', version: '0.4.3' }, null, 2));
    fs.writeFileSync(path.join(mcpServerDir, 'dist', 'index.js'), 'export async function main() { return 0; }\n');

    // PD is ALREADY bound for this host: the previous payload plus its stale
    // 0.4.1 binding is what makes this run a re-bind rather than a first
    // registration (the production state the ticket describes).
    const payloadDir = path.join(home, '.pd', 'workbuddy-marketplace', WORKBUDDY_PLUGIN_NAME);
    fs.mkdirSync(path.join(payloadDir, '.codebuddy-plugin'), { recursive: true });
    fs.writeFileSync(path.join(payloadDir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({ name: WORKBUDDY_PLUGIN_NAME, version: '0.2.0' }));
    fs.writeFileSync(path.join(payloadDir, 'mcp-binding.json'), JSON.stringify({
      schemaVersion: 'pd.mcp-binding.v1', host: 'workbuddy',
      workspaceDir: path.join(home, '.workbuddy', 'pd-workspace'),
      runtimeDir: path.join(home, '.pd', 'runtime'),
      serverEntry: path.join(home, '.pd', 'runtime', 'pd-mcp-server', 'dist', 'index.js'),
      versions: { mcpServer: '0.4.1' },
      writtenAt: '2026-11-13T07:57:53.001Z',
    }, null, 2));

    const installer = new WorkBuddyHostInstaller({ homeDir: () => home, enginePath: () => undefined });
    const result = await installer.install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: writePayload(),
      language: 'en',
      mode: 'smart',
    });

    expect(result.success).toBe(true);
    // The user's file is never edited — the entry is reported, not "repaired".
    expect(sha256(mcpPath)).toBe(before);
    const warnings = (result.warnings ?? []).join(' ');
    expect(warnings).toContain('mcp_registration_unverifiable');
    // rc-9: the degradation carries the recovery step, not just a reason.
    expect(warnings).toContain('Inspect ');

    const bindingPath = path.join(home, '.pd', 'workbuddy-marketplace', WORKBUDDY_PLUGIN_NAME, 'mcp-binding.json');
    const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8')) as { versions: { mcpServer: string }; host: string };
    expect(binding.host).toBe('workbuddy');
    expect(binding.versions.mcpServer).toBe('0.4.3');
  });

  // PRI-1249 (review): `materializeMarketplace` wipes the payload before
  // copying, so a failed copy (ENOSPC / EBUSY) erases the binding that
  // authorised the previous bypass. The retry must still be recognised as a
  // re-bind — the host's own registration record survives that wipe.
  it('still re-binds after a failed payload copy, because the host is still registered', async () => {
    const configDir = path.join(home, '.workbuddy');
    fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: {
        'principles-disciple@principles-disciple-market': [{
          scope: 'user',
          installPath: path.join(configDir, 'plugins', 'cache', 'principles-disciple-market', 'principles-disciple', '0.2.2'),
          version: '0.2.2',
        }],
      },
    }, null, 2));

    const mcpPath = path.join(configDir, 'mcp.json');
    fs.writeFileSync(mcpPath, JSON.stringify({
      mcpServers: { 'pd-recall': { command: 'node', args: [path.join(home, 'dead-fixture', 'mcp', 'launcher.cjs')] } },
    }, null, 2));
    const before = sha256(mcpPath);

    const mcpServerDir = path.join(home, '.pd', 'runtime', 'pd-mcp-server');
    fs.mkdirSync(path.join(mcpServerDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(mcpServerDir, 'package.json'), JSON.stringify({ name: '@principles/pd-mcp-server', version: '0.4.3' }, null, 2));
    fs.writeFileSync(path.join(mcpServerDir, 'dist', 'index.js'), 'export async function main() { return 0; }\n');

    // No marketplace payload on disk: exactly what a failed copy leaves behind.
    expect(fs.existsSync(path.join(home, '.pd', 'workbuddy-marketplace'))).toBe(false);

    const installer = new WorkBuddyHostInstaller({ homeDir: () => home, enginePath: () => undefined });
    const result = await installer.install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: writePayload(),
      language: 'en',
      mode: 'smart',
    });

    expect(result.success).toBe(true);
    expect(sha256(mcpPath)).toBe(before);
    const bindingPath = path.join(home, '.pd', 'workbuddy-marketplace', WORKBUDDY_PLUGIN_NAME, 'mcp-binding.json');
    expect(JSON.parse(fs.readFileSync(bindingPath, 'utf8')).versions.mcpServer).toBe('0.4.3');
  });

  // Gate 4 stays hard where it was designed to apply: a FIRST registration on a
  // machine that already carries an entry PD cannot attribute.
  it('still stops on a first registration when the same-name entry is unverifiable', async () => {
    const configDir = path.join(home, '.workbuddy');
    fs.mkdirSync(configDir, { recursive: true });
    const mcpPath = path.join(configDir, 'mcp.json');
    fs.writeFileSync(mcpPath, JSON.stringify({
      mcpServers: { 'pd-recall': { command: 'node', args: [path.join(home, 'dead-fixture', 'mcp', 'launcher.cjs')] } },
    }, null, 2));
    const before = sha256(mcpPath);

    const installer = new WorkBuddyHostInstaller({ homeDir: () => home, enginePath: () => undefined });
    const result = await installer.install({
      workspaceDir: path.join(home, 'ws'),
      pluginDir: writePayload(),
      language: 'en',
      mode: 'smart',
    });

    expect(result.success).toBe(false);
    expect(result.reason).toContain('mcp_registration_unverifiable');
    expect(sha256(mcpPath)).toBe(before);
    expect(fs.existsSync(path.join(home, '.pd', 'workbuddy-marketplace'))).toBe(false);
  });
});

describe('Codex $pd-control setup conflict gate (real script)', () => {
  it('refuses before plugin-data/runtime creation and keeps config.toml byte-identical', () => {
    const codexHome = path.join(home, '.codex');
    const configPath = path.join(codexHome, 'config.toml');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(configPath, '[mcp_servers.pd-recall]\ncommand = "npx"\nargs = ["-y", "other-mcp"]\n');
    const before = sha256(configPath);

    const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'test-market', 'principles-disciple', '0.1.0');
    fs.mkdirSync(path.join(pluginRoot, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: WORKBUDDY_PLUGIN_NAME }));

    const run = spawnSync(process.execPath, [PD_SETUP, '--plugin-root', pluginRoot, '--skip-init', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome },
      timeout: 60000,
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('mcp_same_name_conflict');
    expect(sha256(configPath)).toBe(before);
    expect(fs.existsSync(path.join(codexHome, 'plugins', 'data'))).toBe(false);
    console.log('[gate4-evidence]', JSON.stringify({
      host: 'codex', configPath, exitStatus: run.status, stderr: run.stderr.trim(),
      sha256Before: before, sha256After: sha256(configPath), pluginDataCreated: false,
    }));
  });

  it('a third-party absolute mcp/launcher.cjs and a relative path both stop the setup', () => {
    const codexHome = path.join(home, '.codex');
    const configPath = path.join(codexHome, 'config.toml');
    fs.mkdirSync(codexHome, { recursive: true });
    const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'test-market', 'principles-disciple', '0.1.0');
    fs.mkdirSync(path.join(pluginRoot, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: WORKBUDDY_PLUGIN_NAME }));

    const foreign = writeForeignLauncherAt(path.join(home, 'other-product'));
    const cases: Array<{ args: string; expected: string }> = [
      { args: `"${tomlPath(foreign)}"`, expected: 'mcp_same_name_conflict' },
      { args: '"./mcp/launcher.cjs"', expected: 'mcp_registration_unverifiable' },
    ];
    for (const testCase of cases) {
      fs.writeFileSync(configPath, `[mcp_servers.pd-recall]\ncommand = "node"\nargs = [${testCase.args}]\n`);
      const before = sha256(configPath);
      const run = spawnSync(process.execPath, [PD_SETUP, '--plugin-root', pluginRoot, '--skip-init', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, CODEX_HOME: codexHome },
        timeout: 60000,
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(testCase.expected);
      expect(sha256(configPath)).toBe(before);
      console.log('[gate4-evidence]', JSON.stringify({
        host: 'codex', args: testCase.args, exitStatus: run.status,
        stderr: run.stderr.trim(), sha256Before: before, sha256After: sha256(configPath),
      }));
    }
  });

  it('Codex setup blocks an OpenClaw launcher despite the matching PD content stamps', () => {
    const codexHome = path.join(home, '.codex');
    const configPath = path.join(codexHome, 'config.toml');
    fs.mkdirSync(codexHome, { recursive: true });
    const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'test-market', 'principles-disciple', '0.1.0');
    writeHostMarker(pluginRoot, 'codex');
    const openclawLauncher = writePdLauncherAt(path.join(home, 'openclaw-plugin'), 'openclaw');
    fs.writeFileSync(configPath, `[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["${tomlPath(openclawLauncher)}"]\n`);
    const before = sha256(configPath);
    const mtimeBefore = fs.statSync(configPath).mtimeMs;

    const run = spawnSync(process.execPath, [PD_SETUP, '--plugin-root', pluginRoot, '--skip-init', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome },
      timeout: 60000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('mcp_same_name_conflict');
    expect(sha256(configPath)).toBe(before);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtimeBefore);
    expect(fs.existsSync(path.join(codexHome, 'plugins', 'data'))).toBe(false);
  });

  it('Codex setup blocks a cross-host junction escaping its trusted plugin root', () => {
    const codexHome = path.join(home, '.codex');
    const configPath = path.join(codexHome, 'config.toml');
    fs.mkdirSync(codexHome, { recursive: true });
    const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'test-market', 'principles-disciple', '0.1.0');
    writeHostMarker(pluginRoot, 'codex');
    const openclawLauncher = writePdLauncherAt(path.join(home, 'openclaw-plugin'), 'openclaw');
    const codexMcpDir = path.join(pluginRoot, 'mcp');
    fs.symlinkSync(path.dirname(openclawLauncher), codexMcpDir, process.platform === 'win32' ? 'junction' : 'dir');
    const launcher = path.join(codexMcpDir, 'launcher.cjs');
    fs.writeFileSync(configPath, `[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["${tomlPath(launcher)}"]\n`);
    const before = sha256(configPath);
    const mtimeBefore = fs.statSync(configPath).mtimeMs;

    const run = spawnSync(process.execPath, [PD_SETUP, '--plugin-root', pluginRoot, '--skip-init', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: codexHome },
      timeout: 60000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('mcp_registration_unverifiable');
    expect(sha256(configPath)).toBe(before);
    expect(fs.statSync(configPath).mtimeMs).toBe(mtimeBefore);
    expect(fs.existsSync(path.join(codexHome, 'plugins', 'data'))).toBe(false);
  });
});
