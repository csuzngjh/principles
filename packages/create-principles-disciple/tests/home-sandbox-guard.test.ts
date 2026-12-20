/**
 * Red-proof for the real-home write sentinel (2026-11-19).
 *
 * The sentinel only earns its keep if it actually fails when a fixture leaks —
 * a guard that can never go red is documentation, not a control. These cases
 * pin HOME+USERPROFILE to a temp dir (the "watched home"), write into it, and
 * require the guard to throw with the offending path named.
 *
 * The real user profile is never touched: the watched home is the sandbox
 * itself, and the package-wide setup sentinel snapshots the actual profile
 * before this file runs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assertRealHomeStateUnchanged,
  INSTALLER_SANDBOX_ENV_KEYS,
  pinHomeTo,
  pinInstallerSandboxTo,
  snapshotRealHomeState,
  type HomePin,
} from './helpers/home-sandbox.js';

describe('real-home write sentinel', () => {
  let watchedHome: string;
  let homePin: HomePin;

  beforeEach(() => {
    watchedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-home-guard-'));
    homePin = pinHomeTo(watchedHome);
    fs.mkdirSync(path.join(watchedHome, '.pd'), { recursive: true });
  });

  afterEach(() => {
    homePin.restore();
    fs.rmSync(watchedHome, { recursive: true, force: true });
  });

  it('stays silent when only sandbox-internal paths are written', () => {
    const before = snapshotRealHomeState();
    fs.mkdirSync(path.join(watchedHome, 'project'), { recursive: true });
    expect(() => assertRealHomeStateUnchanged(before, 'sandbox-only writes')).not.toThrow();
  });

  it('fails and names the record when a fixture writes active.json', () => {
    const before = snapshotRealHomeState();
    fs.writeFileSync(
      path.join(watchedHome, '.pd', 'active.json'),
      `${JSON.stringify({ productVersion: '1.230.2' }, null, 2)}\n`,
    );
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/Real-home write detected/);
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/active\.json/);
  });

  it('fails when a transaction journal appears in the watched home', () => {
    const before = snapshotRealHomeState();
    fs.mkdirSync(path.join(watchedHome, '.pd', 'transactions'), { recursive: true });
    fs.writeFileSync(path.join(watchedHome, '.pd', 'transactions', 'install-1.jsonl'), '{}\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/transactions/);
  });

  it('fails when a new top-level backup entry appears in the watched backup boundary', () => {
    const before = snapshotRealHomeState();
    fs.mkdirSync(path.join(watchedHome, '.pd', 'backups', 'principles-disciple.backup.1'), { recursive: true });
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/backups/);
  });

  it('fails when a new top-level component appears in the watched runtime boundary', () => {
    const before = snapshotRealHomeState();
    fs.mkdirSync(path.join(watchedHome, '.pd', 'runtime', 'fixture-component'), { recursive: true });
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/runtime/);
  });

  it('fails when the installed runtime MCP binding is rewritten', () => {
    const binding = path.join(watchedHome, '.pd', 'runtime', 'plugin', 'mcp-binding.json');
    fs.mkdirSync(path.dirname(binding), { recursive: true });
    fs.writeFileSync(binding, '{"workspace":"real-workspace"}\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(binding, '{"workspace":"vitest-temp-workspace"}\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/mcp-binding\.json/);
  });

  it('fails when an install manifest changes', () => {
    const manifest = path.join(watchedHome, '.pd', 'install.json');
    fs.writeFileSync(manifest, '{}\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(manifest, `${JSON.stringify({ layoutVersion: 1, hosts: ['openclaw'], workspaces: [] })}\n`);
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/install\.json/);
  });

  // ── OpenClaw host-file coverage (2026-12-15 owner-machine incident) ────
  // Fixture writes replaced the real ~/.openclaw/openclaw.json wholesale and
  // pointed ~/.openclaw/principles-disciple.json at a deleted vitest workspace.
  // Those host files are guarded directly rather than relying on incidental
  // coverage of the extension directory.

  it('fails and names openclaw.json when a fixture overwrites the OpenClaw host config', () => {
    const hostConfig = path.join(watchedHome, '.openclaw', 'openclaw.json');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, `${JSON.stringify({ gateway: {}, mcp: {} }, null, 2)}\n`);
    const before = snapshotRealHomeState();
    fs.writeFileSync(hostConfig, `${JSON.stringify({ mcp: { servers: { 'pd-recall': {} } } }, null, 2)}\n`);
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/openclaw\.json/);
  });

  it('fails and names principles-disciple.json when a fixture overwrites the workspace declaration', () => {
    const declaration = path.join(watchedHome, '.openclaw', 'principles-disciple.json');
    fs.mkdirSync(path.dirname(declaration), { recursive: true });
    fs.writeFileSync(declaration, `${JSON.stringify({ workspace: 'real-workspace' }, null, 2)}\n`);
    const before = snapshotRealHomeState();
    fs.writeFileSync(declaration, `${JSON.stringify({ workspace: 'vitest-temp-workspace' }, null, 2)}\n`);
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/principles-disciple\.json/);
  });

  it('fails on an openclaw.json write under an ambient OPENCLAW_STATE_DIR outside every home', () => {
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-external-'));
    const previous = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = external;
    try {
      const before = snapshotRealHomeState();
      fs.writeFileSync(path.join(external, 'openclaw.json'), '{}\n');
      expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/openclaw\.json/);
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
      else process.env.OPENCLAW_STATE_DIR = previous;
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it('fails on a write to an explicit OPENCLAW_CONFIG_PATH outside every home', () => {
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-explicit-'));
    const explicitConfig = path.join(external, 'custom-openclaw-config.json');
    const previous = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = explicitConfig;
    try {
      fs.writeFileSync(explicitConfig, '{}\n');
      const before = snapshotRealHomeState();
      fs.writeFileSync(explicitConfig, '{"mcp":{}}\n');
      expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/custom-openclaw-config\.json/);
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
      else process.env.OPENCLAW_CONFIG_PATH = previous;
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it('fails on a write to the host-effective profile config selected by OPENCLAW_PROFILE', () => {
    const profileConfig = path.join(watchedHome, '.openclaw-client-a', 'openclaw.json');
    const previous = process.env.OPENCLAW_PROFILE;
    process.env.OPENCLAW_PROFILE = 'client-a';
    try {
      fs.mkdirSync(path.dirname(profileConfig), { recursive: true });
      fs.writeFileSync(profileConfig, '{}\n');
      const before = snapshotRealHomeState();
      fs.writeFileSync(profileConfig, '{"mcp":{}}\n');
      expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/openclaw\.json/);
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_PROFILE;
      else process.env.OPENCLAW_PROFILE = previous;
    }
  });

  it('fails on a write under OPENCLAW_HOME interpreted as the host home substitute', () => {
    const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-openclaw-home-root-'));
    const hostConfig = path.join(hostHome, '.openclaw', 'openclaw.json');
    const previous = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = hostHome;
    try {
      fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
      fs.writeFileSync(hostConfig, '{}\n');
      const before = snapshotRealHomeState();
      fs.writeFileSync(hostConfig, '{"mcp":{}}\n');
      expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/openclaw\.json/);
    } finally {
      if (previous === undefined) delete process.env.OPENCLAW_HOME;
      else process.env.OPENCLAW_HOME = previous;
      fs.rmSync(hostHome, { recursive: true, force: true });
    }
  });

  it('fails when a file inside the guarded OpenClaw extension payload is rewritten under the same name', () => {
    const payloadFile = path.join(watchedHome, '.openclaw', 'extensions', 'principles-disciple', 'dist', 'payload.js');
    fs.mkdirSync(path.dirname(payloadFile), { recursive: true });
    fs.writeFileSync(payloadFile, 'original payload\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(payloadFile, 'rewritten payload\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/extensions[\\/]principles-disciple/);
  });

  it('fails when the WorkBuddy PD marketplace cache payload is rewritten under the same name', () => {
    const payloadFile = path.join(
      watchedHome,
      '.workbuddy',
      'plugins',
      'cache',
      'principles-disciple-market',
      'principles-disciple',
      'payload.js',
    );
    fs.mkdirSync(path.dirname(payloadFile), { recursive: true });
    fs.writeFileSync(payloadFile, 'original payload\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(payloadFile, 'rewritten payload\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/principles-disciple-market/);
  });

  it('fails when the PD-home WorkBuddy marketplace payload is rewritten under the same name', () => {
    const payloadFile = path.join(
      watchedHome,
      '.pd',
      'workbuddy-marketplace',
      'principles-disciple',
      'payload.js',
    );
    fs.mkdirSync(path.dirname(payloadFile), { recursive: true });
    fs.writeFileSync(payloadFile, 'original payload\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(payloadFile, 'rewritten payload\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/workbuddy-marketplace/);
  });

  it('does not fail on WorkBuddy runtime in-use markers inside the marketplace cache', () => {
    const payloadRoot = path.join(
      watchedHome,
      '.workbuddy',
      'plugins',
      'cache',
      'principles-disciple-market',
      'principles-disciple',
      '0.2.2',
    );
    fs.mkdirSync(payloadRoot, { recursive: true });
    const before = snapshotRealHomeState();
    const marker = path.join(payloadRoot, '.in_use', String(process.pid));
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, `${JSON.stringify({ pid: process.pid })}\n`);
    expect(() => assertRealHomeStateUnchanged(before, 'host in-use marker churn')).not.toThrow();
  });

  it('fails and names config.toml when a fixture overwrites the Codex host config', () => {
    const hostConfig = path.join(watchedHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, '[features]\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(hostConfig, '[mcp_servers.pd-recall]\ncommand = "node"\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.toml/);
  });

  const realisticCodexConfig = [
    'model = "gpt-original"',
    '',
    '[features]',
    'unified_exec = true',
    '',
    '[mcp_servers.context7]',
    'url = "https://mcp.context7.com/mcp"',
    '',
    '[mcp_servers.exa]',
    'url = "https://mcp.exa.ai/mcp"',
    '',
    '[projects.real-project]',
    'trust_level = "trusted"',
    '',
    '[[skills.config]]',
    'name = "existing-skill"',
    'enabled = true',
    '',
  ].join('\n');

  it('does not fail when the live Codex host rewrites values or appends entries under the existing config structure', () => {
    const hostConfig = path.join(watchedHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, realisticCodexConfig);
    const before = snapshotRealHomeState();
    fs.writeFileSync(
      hostConfig,
      realisticCodexConfig
        .replace('gpt-original', 'gpt-live-host-update')
        .concat('[[skills.config]]\nname = "host-added-skill"\nenabled = false\n'),
    );
    expect(() => assertRealHomeStateUnchanged(before, 'live Codex host rewrite')).not.toThrow();
  });

  it('still fails when a fixture merges an MCP registration into an otherwise live-looking Codex config', () => {
    const hostConfig = path.join(watchedHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, realisticCodexConfig);
    const before = snapshotRealHomeState();
    fs.writeFileSync(
      hostConfig,
      realisticCodexConfig.concat('[mcp_servers.pd-recall]\ncommand = "node"\nargs = ["launcher.cjs"]\n'),
    );
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.toml/);
  });

  it('still fails when a small fixture replaces a structured Codex config', () => {
    const hostConfig = path.join(watchedHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, realisticCodexConfig);
    const before = snapshotRealHomeState();
    fs.writeFileSync(hostConfig, '[features]\n[mcp_servers.pd-recall]\ncommand = "node"\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.toml/);
  });

  it('fails when a rewritten Codex config introduces test-artifact paths even if the table structure survives', () => {
    const hostConfig = path.join(watchedHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, realisticCodexConfig);
    const before = snapshotRealHomeState();
    fs.writeFileSync(
      hostConfig,
      realisticCodexConfig.replace(
        'url = "https://mcp.context7.com/mcp"',
        'command = "D:\\\\Code\\\\.pd-tmp\\\\principles\\\\test-runs\\\\vitest-20261215-fixture\\\\launcher.cjs"',
      ),
    );
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.toml/);
  });

  it('fails and names mcp.json when a fixture rewrites WorkBuddy MCP content in place', () => {
    const hostConfig = path.join(watchedHome, '.workbuddy', 'mcp.json');
    fs.mkdirSync(path.dirname(hostConfig), { recursive: true });
    fs.writeFileSync(hostConfig, '{"mcpServers":{}}\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(hostConfig, '{"mcpServers":{"pd-recall":{"command":"node"}}}\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/mcp\.json/);
  });

  // ── WorkBuddy governance workspace coverage (2026-11-22 incident) ──────
  // The watched home doubles as the "real" profile: pinning makes
  // `<watchedHome>/.workbuddy/pd-workspace/...` a guarded target.

  const governanceFile = (...segs: string[]) =>
    path.join(watchedHome, '.workbuddy', 'pd-workspace', ...segs);

  it('fails and names config.yaml when a fixture overwrites the governance config', () => {
    fs.mkdirSync(path.dirname(governanceFile('.pd', 'config.yaml')), { recursive: true });
    fs.writeFileSync(governanceFile('.pd', 'config.yaml'), 'version: 1\n');
    const before = snapshotRealHomeState();
    fs.writeFileSync(governanceFile('.pd', 'config.yaml'), 'version: 1\nfeatures: {}\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.yaml/);
  });

  it('fails when trajectory.db is overwritten by a non-SQLite fixture', () => {
    fs.mkdirSync(path.dirname(governanceFile('.state', 'trajectory.db')), { recursive: true });
    const sqliteBytes = Buffer.alloc(100);
    Buffer.from('SQLite format 3\0', 'utf8').copy(sqliteBytes, 0);
    fs.writeFileSync(governanceFile('.state', 'trajectory.db'), sqliteBytes);
    const before = snapshotRealHomeState();
    fs.writeFileSync(governanceFile('.state', 'trajectory.db'), 'overwritten');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/trajectory\.db/);
  });

  it('does not fail on ordinary SQLite content churn while the stable header is unchanged', () => {
    fs.mkdirSync(path.dirname(governanceFile('.state', 'trajectory.db')), { recursive: true });
    const sqliteBytes = Buffer.alloc(100);
    Buffer.from('SQLite format 3\0', 'utf8').copy(sqliteBytes, 0);
    fs.writeFileSync(governanceFile('.state', 'trajectory.db'), sqliteBytes);
    const before = snapshotRealHomeState();
    sqliteBytes[24] = 1;
    fs.writeFileSync(governanceFile('.state', 'trajectory.db'), sqliteBytes);
    expect(() => assertRealHomeStateUnchanged(before, 'sqlite live-write churn')).not.toThrow();
  });

  it('fails when a replacement SQLite database changes the stable schema/identity header', () => {
    fs.mkdirSync(path.dirname(governanceFile('.state', 'trajectory.db')), { recursive: true });
    const sqliteBytes = Buffer.alloc(100);
    Buffer.from('SQLite format 3\0', 'utf8').copy(sqliteBytes, 0);
    fs.writeFileSync(governanceFile('.state', 'trajectory.db'), sqliteBytes);
    const before = snapshotRealHomeState();
    sqliteBytes[40] = 1;
    fs.writeFileSync(governanceFile('.state', 'trajectory.db'), sqliteBytes);
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/trajectory\.db/);
  });

  it('fails when a guarded file is deleted', () => {
    fs.mkdirSync(path.dirname(governanceFile('.pd', 'config.yaml')), { recursive: true });
    fs.writeFileSync(governanceFile('.pd', 'config.yaml'), 'version: 1\n');
    const before = snapshotRealHomeState();
    fs.rmSync(governanceFile('.pd', 'config.yaml'));
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.yaml/);
  });

  it('fails when an unexpected directory appears under the config root', () => {
    const before = snapshotRealHomeState();
    fs.mkdirSync(path.join(watchedHome, '.workbuddy', 'sneaky-fixture'), { recursive: true });
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/\.workbuddy/);
  });

  it('does not fail on live-daemon telemetry churn inside the governance workspace', () => {
    fs.mkdirSync(governanceFile('.pd'), { recursive: true });
    const before = snapshotRealHomeState();
    fs.mkdirSync(governanceFile('.pd', 'telemetry'), { recursive: true });
    fs.writeFileSync(governanceFile('.pd', 'telemetry', 'runtime.jsonl'), '{"event":"host"}\n');
    expect(() => assertRealHomeStateUnchanged(before, 'host telemetry churn')).not.toThrow();
  });

  it('does not fail when sqlite hot journals appear or disappear', () => {
    fs.mkdirSync(governanceFile('.state'), { recursive: true });
    const before = snapshotRealHomeState();
    fs.writeFileSync(governanceFile('.state', 'state.db-wal'), 'hot journal bytes');
    fs.writeFileSync(path.join(watchedHome, '.workbuddy', 'workbuddy.db-wal'), 'host hot journal bytes');
    expect(() => assertRealHomeStateUnchanged(before, 'sqlite hot journals')).not.toThrow();
  });

  it('still fails when an unexpected non-runtime file appears inside the governance workspace', () => {
    fs.mkdirSync(governanceFile('.pd'), { recursive: true });
    const before = snapshotRealHomeState();
    fs.writeFileSync(governanceFile('fixture-leak.txt'), 'installer fixture escaped\n');
    expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/fixture-leak|pd-workspace|\.workbuddy/);
  });

  it('pinInstallerSandboxTo removes ambient workspace/host overrides while pinned and restores their raw values', () => {
    const outer = new Map<string, string | undefined>();
    const absentKey = 'PD_EXPERIMENT_ROOT';
    let pin: HomePin | undefined;
    try {
      for (const key of INSTALLER_SANDBOX_ENV_KEYS) {
        outer.set(key, process.env[key]);
        if (key === absentKey) delete process.env[key];
        else process.env[key] = path.join(watchedHome, `ambient-${key}`);
      }

      pin = pinInstallerSandboxTo(watchedHome);
      for (const key of INSTALLER_SANDBOX_ENV_KEYS) {
        if (key === 'XDG_CACHE_HOME') {
          expect(process.env[key], 'XDG_CACHE_HOME must stay inside the sandbox').toBe(path.join(watchedHome, '.cache'));
        } else {
          expect(process.env[key], `${key} must not leak into the sandbox`).toBeUndefined();
        }
      }

      pin.restore();
      pin = undefined;
      for (const key of INSTALLER_SANDBOX_ENV_KEYS) {
        if (key === absentKey) expect(process.env[key]).toBeUndefined();
        else expect(process.env[key]).toBe(path.join(watchedHome, `ambient-${key}`));
      }
    } finally {
      pin?.restore();
      for (const [key, value] of outer) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('fails on a write under an ambient WORKBUDDY_CONFIG_DIR outside every home', () => {
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-wb-external-'));
    const previous = process.env.WORKBUDDY_CONFIG_DIR;
    process.env.WORKBUDDY_CONFIG_DIR = external;
    try {
      const before = snapshotRealHomeState();
      fs.mkdirSync(path.join(external, 'pd-workspace', '.pd'), { recursive: true });
      fs.writeFileSync(path.join(external, 'pd-workspace', '.pd', 'config.yaml'), 'version: 1\n');
      expect(() => assertRealHomeStateUnchanged(before, 'simulated leak')).toThrow(/config\.yaml/);
    } finally {
      if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
      else process.env.WORKBUDDY_CONFIG_DIR = previous;
      fs.rmSync(external, { recursive: true, force: true });
    }
  });
});
