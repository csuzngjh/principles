import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fse from 'fs-extra';
import { activeHostTarget, deploysOpenClawPayload, setActiveHostTarget } from '../src/installer/host-target.js';
import { backupExistingInstall, restoreBackup } from '../src/installer/backup-and-rollback.js';
import { installPluginToStaging } from '../src/installer/plugin-and-shim-deployment.js';
import { planUpgradeHosts } from '../src/installer/manifest-and-hosts.js';
import { getInstalledPluginDir, getPluginExtDir, getPdRuntimeDir } from '../src/mvp-config.js';
import { type HostSelection } from '../src/installers/index.js';

let home: string;
let payload: string;
let workspaceDecoy: string;

function writePlugin(root: string, version: string): void {
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'principles-disciple', version, dependencies: { 'better-sqlite3': '^13.0.3' } }));
  fs.writeFileSync(path.join(root, 'dist', 'bundle.js'), `export const version = '${version}';\n`);
  fs.writeFileSync(path.join(root, 'openclaw.plugin.json'), JSON.stringify({ name: 'principles-disciple', version }));
}

function readVersion(root: string): string {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
}

function cover(requested: HostSelection, hosts: string[]): void {
  const plan = planUpgradeHosts(requested, hosts, []);
  setActiveHostTarget(requested, plan.refreshTargets);
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-refresh-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  // The explicit OpenClaw state root is distinct from both PD_HOME and its
  // governance workspace: deploy only to the authoritative host extension.
  vi.stubEnv('OPENCLAW_STATE_DIR', path.join(home, 'openclaw-state'));
  payload = path.join(home, 'payload');
  workspaceDecoy = path.join(home, 'workspace', '.openclaw', 'extensions', 'principles-disciple');
  writePlugin(path.join(payload, 'plugin'), '8.4.0');
  writePlugin(getInstalledPluginDir(), '8.3.1');
  writePlugin(workspaceDecoy, '7.0.0');
});

afterEach(() => {
  setActiveHostTarget('openclaw');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('existing OpenClaw physical payload follows host refresh coverage', () => {
  it.each(['none', 'codex', 'workbuddy', 'openclaw', 'all'] as const)('refreshes the existing host on %s without changing the requested target', async (requested) => {
    const ext = getPluginExtDir();
    expect(ext).toBe(path.join(home, 'openclaw-state', 'extensions', 'principles-disciple'));
    writePlugin(ext, '8.3.1');
    fs.mkdirSync(path.join(ext, 'node_modules', '@principles', 'core'), { recursive: true });
    fs.writeFileSync(path.join(ext, 'node_modules', '@principles', 'core', 'legacy.txt'), 'old materialized copy');
    cover(requested, ['openclaw', 'codex', 'workbuddy']);
    expect(activeHostTarget).toBe(requested);
    expect(deploysOpenClawPayload()).toBe(true);
    const backup = backupExistingInstall(requested, deploysOpenClawPayload());
    expect(backup.backupDir).not.toBeNull();
    expect(readVersion(backup.backupDir!)).toBe('8.3.1');
    expect(fs.existsSync(ext)).toBe(false);
    await installPluginToStaging(payload, 'en');
    expect(readVersion(ext)).toBe('8.4.0');
    expect(readVersion(getInstalledPluginDir())).toBe('8.4.0');
    expect(fs.readFileSync(path.join(ext, 'dist', 'bundle.js'))).toEqual(fs.readFileSync(path.join(getInstalledPluginDir(), 'dist', 'bundle.js')));
    expect(fs.existsSync(path.join(ext, 'node_modules', '@principles', 'core'))).toBe(false);
    expect(readVersion(workspaceDecoy)).toBe('7.0.0');
  });

  it('still refreshes the OpenClaw payload on host=none when the workspace binding cannot be re-read', async () => {
    const ext = getPluginExtDir();
    writePlugin(ext, '8.3.1');
    fs.writeFileSync(path.join(ext, 'mcp-binding.json'), '{"host":"openclaw"}\n');
    // host=none covers an already installed OpenClaw even when this run does
    // not re-bind its workspace. The payload must still move with the runtime.
    cover('none', ['openclaw']);
    expect(deploysOpenClawPayload()).toBe(true);
    const backup = backupExistingInstall('none', deploysOpenClawPayload());
    expect(backup.backupDir).not.toBeNull();
    await installPluginToStaging(payload, 'en');
    expect(readVersion(ext)).toBe('8.4.0');
    const previousBinding = path.join(backup.backupDir!, 'mcp-binding.json');
    const nextBinding = path.join(ext, 'mcp-binding.json');
    expect(fs.existsSync(previousBinding)).toBe(true);
    if (!fs.existsSync(nextBinding)) fs.copyFileSync(previousBinding, nextBinding);
    expect(fs.readFileSync(nextBinding, 'utf8')).toContain('openclaw');
  });

  it.each(['none', 'codex', 'workbuddy'] as const)('does not deploy an unselected/uncovered host on %s', async (requested) => {
    const ext = getPluginExtDir();
    writePlugin(ext, '8.3.1');
    cover(requested, ['codex']);
    expect(activeHostTarget).toBe(requested);
    expect(deploysOpenClawPayload()).toBe(false);
    const backup = backupExistingInstall(requested, deploysOpenClawPayload());
    expect(backup.backupDir).toBeNull();
    await installPluginToStaging(payload, 'en');
    expect(readVersion(ext)).toBe('8.3.1');
    expect(readVersion(getInstalledPluginDir())).toBe('8.4.0');
  });

  it.each(['corrupt', 'missing'] as const)('restores both previous trees when the extension readback is %s', async (failure) => {
    const ext = getPluginExtDir();
    writePlugin(ext, '8.3.1');
    cover('none', ['openclaw']);
    const backup = backupExistingInstall('none', deploysOpenClawPayload());
    const copy = fse.copy.bind(fse);
    vi.spyOn(fse, 'copy').mockImplementation(async (source, destination, options) => {
      await copy(source, destination, options);
      if (String(destination) !== ext) return;
      const bundle = path.join(ext, 'dist', 'bundle.js');
      if (failure === 'missing') fs.rmSync(bundle);
      else fs.writeFileSync(bundle, 'wrong bundle');
    });
    await expect(installPluginToStaging(payload, 'en')).rejects.toThrow(
      failure === 'missing' ? /ENOENT.*bundle\.js/ : /OpenClaw extension payload does not match/,
    );
    const result = restoreBackup(backup.backupDir, backup.runtimeBackupDir ?? null);
    expect(result.restored).toBe(true);
    expect(readVersion(ext)).toBe('8.3.1');
    expect(readVersion(getInstalledPluginDir())).toBe('8.3.1');
    expect(fs.readFileSync(path.join(ext, 'dist', 'bundle.js'), 'utf8')).toContain('8.3.1');
    expect(readVersion(workspaceDecoy)).toBe('7.0.0');
  });

  it('removes only a newly created extension on rollback of a runtime-only backup', async () => {
    const ext = getPluginExtDir();
    cover('none', ['openclaw']);
    const backup = backupExistingInstall('none', deploysOpenClawPayload());
    expect(backup.backupDir).toBeNull();
    expect(backup.extensionWasAbsent).toBe(true);
    expect(backup.runtimeBackupDir).not.toBeNull();
    await installPluginToStaging(payload, 'en');
    expect(readVersion(ext)).toBe('8.4.0');
    const result = restoreBackup(backup.backupDir, backup.runtimeBackupDir ?? null, backup.extensionWasAbsent === true);
    expect(result.restored).toBe(true);
    expect(fs.existsSync(ext)).toBe(false);
    expect(readVersion(getInstalledPluginDir())).toBe('8.3.1');
    expect(readVersion(workspaceDecoy)).toBe('7.0.0');
    expect(fs.existsSync(getPdRuntimeDir())).toBe(true);
  });
});
