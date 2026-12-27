import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  formatHostNoneInstallLines,
  formatUpgradeHostPreviewLines,
  formatHostRefreshLines,
  formatModelProfileLine,
  formatInstallFailureLines,
  isVerifiedPartialInstall,
  humanInstallWorkspaceDirs,
  formatPainAutomationLines,
  toInstallJsonOutput,
} from '../src/index.js';
import {
  generateConfigYamlContent,
  getConfigYamlPath,
  projectPainAutomation,
  type PainAutomationProjection,
} from '../src/mvp-config.js';
import type { InstallResult } from '../src/installer.js';
import type { HostInstallResult } from '@principles/core/host';
import { setLanguage, t, type Language } from '../src/i18n.js';
import { formatInstallerBanner } from '../src/utils/logger.js';
import { planUpgradeHosts } from '../src/installer/manifest-and-hosts.js';

const tempDirs: string[] = [];

function tempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpd-install-output-ux-'));
  tempDirs.push(dir);
  return dir;
}

function writeFreshConfig(workspaceDir: string, mutate?: (config: Record<string, unknown>) => void): void {
  const parsed = yaml.load(generateConfigYamlContent()) as Record<string, unknown>;
  mutate?.(parsed);
  const configPath = getConfigYamlPath(workspaceDir);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, yaml.dump(parsed), 'utf8');
}

function baseInstallResult(workspaceDir: string, overrides: Partial<InstallResult> = {}): InstallResult {
  return {
    success: true,
    workspaceDir,
    configYamlPath: getConfigYamlPath(workspaceDir),
    templatesCount: 1,
    components: { plugin: 'verified', cli: 'verified', console: 'configured' },
    verification: { features: 'passed', runtimeChain: 'passed' },
    enabledChannels: ['prompt', 'code_tool_hook', 'defer_archive'],
    nextAction: 'pd runtime canary --json',
    ...overrides,
  };
}

function pain(output: Record<string, unknown>): PainAutomationProjection {
  return output.painAutomation as PainAutomationProjection;
}

afterEach(() => {
  setLanguage('zh');
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('toInstallJsonOutput installation UX projections', () => {
  it('keeps the existing JSON fields and adds empty hostInstalls plus default painAutomation for host=none', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir);

    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      hostAdapter: 'none',
      hostResults: [],
    }), { operatorWorkspaceDir: workspaceDir });
    const roundTripped = JSON.parse(JSON.stringify(output)) as Record<string, unknown>;

    expect(roundTripped).toMatchObject({
      success: true,
      workspace: workspaceDir,
      components: { plugin: 'verified', cli: 'verified', console: 'configured' },
      enabledChannels: ['prompt', 'code_tool_hook', 'defer_archive'],
      verification: { features: 'passed', runtimeChain: 'passed' },
      nextAction: 'pd runtime canary --json',
      hostAdapter: 'none',
      hostInstalls: [],
    });
    expect(roundTripped.hostBinding).toMatchObject({
      hostAdapter: 'none',
      state: 'no_new_host_selected',
      bound: null,
      workspaceDir,
    });
    expect((roundTripped.hostBinding as { evidence: string }).evidence).toContain('no workspace binding state was inferred');
    expect((roundTripped.hostBinding as { nextAction: string }).nextAction).toContain('npx create-principles-disciple install --host openclaw');
    expect(roundTripped.postInstall).toBeDefined();

    const projection = pain(roundTripped);
    expect(projection).toMatchObject({
      scope: 'workspace',
      workspaceDir,
      configPath: getConfigYamlPath(workspaceDir),
      configStatus: 'read',
      signalCollection: { enabled: true, source: 'registry_default' },
      automaticPainSubmission: { enabled: true, source: 'registry_default' },
      internalizationAutoConsumer: { enabled: true, source: 'registry_default' },
    });
    expect(projection.notes.join('\n')).toContain('Installer read-only projection');
  });

  it('reports an explicit workspace automatic_pain_submission enabled=true override as workspace_override', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: true };
    });

    const output = toInstallJsonOutput(baseInstallResult(workspaceDir), { operatorWorkspaceDir: workspaceDir });

    expect(pain(output).automaticPainSubmission).toMatchObject({
      enabled: true,
      source: 'workspace_override',
    });
  });

  it('reports an explicit automatic_pain_submission enabled=false override as workspace_override, not registry_default', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: false };
    });

    const projection = projectPainAutomation(workspaceDir);

    expect(projection.automaticPainSubmission).toMatchObject({
      enabled: false,
      source: 'workspace_override',
    });
  });

  it('reports missing, malformed, oversized, and non-file configs as unavailable/unknown instead of fake OFF or ON', () => {
    const missingWorkspace = tempWorkspace();
    const malformedWorkspace = tempWorkspace();
    const oversizedWorkspace = tempWorkspace();
    const nonFileWorkspace = tempWorkspace();

    const malformedPath = getConfigYamlPath(malformedWorkspace);
    fs.mkdirSync(path.dirname(malformedPath), { recursive: true });
    fs.writeFileSync(malformedPath, 'version: 1\nfeatures: [\n', 'utf8');

    const oversizedPath = getConfigYamlPath(oversizedWorkspace);
    fs.mkdirSync(path.dirname(oversizedPath), { recursive: true });
    fs.writeFileSync(oversizedPath, `# ${'x'.repeat(256 * 1024)}\n`, 'utf8');

    const nonFilePath = getConfigYamlPath(nonFileWorkspace);
    fs.mkdirSync(nonFilePath, { recursive: true });

    expect(projectPainAutomation(missingWorkspace).configStatus).toBe('missing');
    expect(projectPainAutomation(malformedWorkspace).configStatus).toBe('malformed');
    expect(projectPainAutomation(oversizedWorkspace).configStatus).toBe('too_large');
    expect(projectPainAutomation(nonFileWorkspace).configStatus).toBe('unreadable');

    for (const workspaceDir of [missingWorkspace, malformedWorkspace, oversizedWorkspace, nonFileWorkspace]) {
      const projection = projectPainAutomation(workspaceDir);
      expect(['missing', 'malformed', 'too_large', 'unreadable']).toContain(projection.configStatus);
      for (const feature of [
        projection.signalCollection,
        projection.automaticPainSubmission,
        projection.internalizationAutoConsumer,
      ]) {
        expect(feature.enabled).toBeNull();
        expect(feature.source).toBe('unavailable');
      }
      expect(projection.notes.join('\n')).toContain('no feature state was inferred');
    }
  });

  it('reports a malformed projected feature entry as unknown while leaving absent entries at registry defaults', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { enabled: 'yes' };
    });

    const projection = projectPainAutomation(workspaceDir);

    expect(projection.configStatus).toBe('read');
    expect(projection.automaticPainSubmission).toMatchObject({ enabled: null, source: 'unavailable' });
    expect(projection.signalCollection).toMatchObject({ enabled: true, source: 'registry_default' });
    expect(projection.internalizationAutoConsumer).toMatchObject({ enabled: true, source: 'registry_default' });
  });

  it('does not report a locally valid Pain slice as effective when installed-runtime full validation rejects the config', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: true };
    });
    const home = tempWorkspace();
    const cliDir = path.join(home, '.pd', 'runtime', 'pd-cli', 'dist');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'index.js'), 'process.stdout.write(JSON.stringify({status:"failed",source:"malformed",features:[]}));\n', 'utf8');
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const projection = projectPainAutomation(workspaceDir, { validateWithInstalledRuntime: true });
      expect(projection.configStatus).toBe('malformed');
      expect(projection.automaticPainSubmission).toMatchObject({ enabled: null, source: 'unavailable' });
      expect(projection.signalCollection).toMatchObject({ enabled: null, source: 'unavailable' });
      expect(projection.notes.join('\n')).toContain('full config validation rejected');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  });

  it('uses the local workspace values only after the installed-runtime witness validates the whole config', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: true };
    });
    const home = tempWorkspace();
    const cliDir = path.join(home, '.pd', 'runtime', 'pd-cli', 'dist');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'index.js'), 'process.stdout.write(JSON.stringify({status:"ok",source:"user_config",features:[]}));\n', 'utf8');
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const projection = projectPainAutomation(workspaceDir, { validateWithInstalledRuntime: true });
      expect(projection.configStatus).toBe('read');
      expect(projection.automaticPainSubmission).toMatchObject({ enabled: true, source: 'workspace_override' });
      expect(projection.notes.join('\n')).toContain('full config validation accepted');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  });

  it('marks runtime validation as unavailable rather than trusting the local slice when the installed CLI witness cannot be read', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: true };
    });
    const home = tempWorkspace();
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const projection = projectPainAutomation(workspaceDir, { validateWithInstalledRuntime: true });
      expect(projection.configStatus).toBe('validation_unavailable');
      expect(projection.automaticPainSubmission).toMatchObject({ enabled: null, source: 'unavailable' });
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  });

  it('projects host facts exactly, deduplicates manual actions, and never upgrades manual/failure results to success', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir);
    const installed: HostInstallResult = {
      success: true,
      hostId: 'openclaw',
      configPath: '/host/openclaw.json',
      configAction: 'updated',
      pluginState: { registered: true, registryReadable: true, enabled: null },
      governance: { enabled: true, explicitOptOut: false, keywordPainEnabled: true },
      reason: 'registered',
      nextAction: 'verify in the host',
      warnings: ['degraded but observable'],
    };
    const manual: HostInstallResult = {
      success: false,
      hostId: 'codex',
      configAction: 'skipped',
      manualActionRequired: true,
      reason: 'marketplace install pending',
      nextAction: 'codex plugin add principles-disciple@principles',
    };
    const failed: HostInstallResult = {
      success: false,
      hostId: 'workbuddy',
      configAction: 'skipped',
      reason: 'write failed',
      nextAction: 'repair permissions',
    };

    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      success: false,
      hostResults: [installed, manual, failed],
      manualActions: [manual],
      reason: 'Partial completion',
    }), { operatorWorkspaceDir: workspaceDir });
    const hostInstalls = output.hostInstalls as Array<Record<string, unknown>>;

    expect(hostInstalls).toHaveLength(3);
    expect(hostInstalls.filter((host) => host.hostId === 'codex')).toHaveLength(1);
    expect(hostInstalls.find((host) => host.hostId === 'codex')).toMatchObject({
      success: false,
      manualActionRequired: true,
      reason: 'marketplace install pending',
      nextAction: 'codex plugin add principles-disciple@principles',
    });
    expect(hostInstalls.find((host) => host.hostId === 'workbuddy')).toMatchObject({
      success: false,
      reason: 'write failed',
    });
    expect(hostInstalls.find((host) => host.hostId === 'openclaw')).toMatchObject({
      success: true,
      configPath: '/host/openclaw.json',
      configAction: 'updated',
      pluginState: { registered: true, registryReadable: true, enabled: null },
      governance: { enabled: true, explicitOptOut: false, keywordPainEnabled: true },
      warnings: ['degraded but observable'],
    });
    expect(output.manualActions).toEqual([{
      hostId: 'codex',
      reason: 'marketplace install pending',
      nextAction: 'codex plugin add principles-disciple@principles',
    }]);
  });

  it('projects sibling host refresh results as typed machine-readable evidence instead of hiding them in prose', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir);
    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      hostResults: [{ success: true, hostId: 'codex', configAction: 'updated', nextAction: 'verify' }],
      hostRefreshResults: [{
        success: false,
        hostId: 'openclaw',
        configAction: 'skipped',
        reason: 'existing binding could not be read: manifest corrupt',
        nextAction: 'repair the binding, then re-run the installer',
      }],
    }), { operatorWorkspaceDir: workspaceDir });

    expect(output.hostRefreshInstalls).toEqual([expect.objectContaining({
      hostId: 'openclaw',
      success: false,
      configAction: 'skipped',
      reason: 'existing binding could not be read: manifest corrupt',
      nextAction: 'repair the binding, then re-run the installer',
    })]);
  });

  it('separates no-new-host selection from binding state and reports positive binding only from refresh evidence', () => {
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir);
    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      hostAdapter: 'none',
      hostResults: [],
      hostRefreshResults: [{
        success: true,
        hostId: 'openclaw',
        workspaceDir,
        configAction: 'updated',
        nextAction: 'verify existing binding',
      }],
    }), { operatorWorkspaceDir: workspaceDir });

    expect(output.hostBinding).toMatchObject({
      state: 'no_new_host_selected',
      bound: true,
      workspaceDir,
    });
    expect((output.hostBinding as { evidence: string }).evidence).toContain('pre-existing host binding');
  });

  it('projects Pain authorization separately for divergent actual host workspaces instead of reusing the operator directory', () => {
    const workspaceDir = tempWorkspace();
    const codexWorkspace = tempWorkspace();
    writeFreshConfig(workspaceDir);
    writeFreshConfig(codexWorkspace, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: true };
    });
    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      hostAdapter: 'all',
      hostResults: [
        { success: true, hostId: 'openclaw', workspaceDir, configAction: 'updated', nextAction: 'verify' },
        { success: true, hostId: 'codex', workspaceDir: codexWorkspace, configAction: 'updated', nextAction: 'verify' },
      ],
    }), { operatorWorkspaceDir: workspaceDir });

    const byWorkspace = output.painAutomationByWorkspace as PainAutomationProjection[];
    expect(byWorkspace).toHaveLength(2);
    expect(byWorkspace.find((entry) => entry.workspaceDir === workspaceDir)?.automaticPainSubmission.enabled).toBe(true);
    expect(byWorkspace.find((entry) => entry.workspaceDir === codexWorkspace)?.automaticPainSubmission.enabled).toBe(true);
  });

  it('includes successful sibling refresh workspaces in the Pain projection without dropping the current workspace', () => {
    const workspaceDir = tempWorkspace();
    const refreshedWorkspace = tempWorkspace();
    writeFreshConfig(workspaceDir);
    writeFreshConfig(refreshedWorkspace, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: true };
    });

    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      hostResults: [{ success: true, hostId: 'openclaw', workspaceDir, configAction: 'updated', nextAction: 'verify' }],
      hostRefreshResults: [{
        success: true,
        hostId: 'workbuddy',
        workspaceDir: refreshedWorkspace,
        configAction: 'updated',
        nextAction: 'verify',
      }],
    }), { operatorWorkspaceDir: workspaceDir });

    const byWorkspace = output.painAutomationByWorkspace as PainAutomationProjection[];
    expect(byWorkspace).toHaveLength(2);
    expect(byWorkspace.find((entry) => entry.workspaceDir === workspaceDir)?.automaticPainSubmission.enabled).toBe(true);
    expect(byWorkspace.find((entry) => entry.workspaceDir === refreshedWorkspace)?.automaticPainSubmission.enabled).toBe(true);
  });

  it('keeps the primary Pain projection on the selected host workspace when a refresh also covers the operator workspace', () => {
    const workspaceDir = tempWorkspace();
    const codexWorkspace = tempWorkspace();
    writeFreshConfig(workspaceDir);
    writeFreshConfig(codexWorkspace);

    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      hostResults: [{ success: true, hostId: 'codex', workspaceDir: codexWorkspace, configAction: 'updated', nextAction: 'verify' }],
      hostRefreshResults: [{ success: true, hostId: 'openclaw', workspaceDir, configAction: 'updated', nextAction: 'verify' }],
    }), { operatorWorkspaceDir: workspaceDir });

    expect((output.painAutomation as PainAutomationProjection).workspaceDir).toBe(codexWorkspace);
    expect((output.painAutomationByWorkspace as PainAutomationProjection[]).map((entry) => entry.workspaceDir)).toEqual([codexWorkspace, workspaceDir]);
  });

  it('omits the additive runtime-use projections when the install is not committed/runtime-usable', () => {
    const workspaceDir = tempWorkspace();
    const output = toInstallJsonOutput(baseInstallResult(workspaceDir, {
      success: false,
      reason: 'pre_mutation_failure',
    }));

    expect(Object.hasOwn(output, 'hostInstalls')).toBe(false);
    expect(Object.hasOwn(output, 'painAutomation')).toBe(false);
  });
});

describe('human install output projections', () => {
  it('renders the three independent Pain rows and the OFF impact/enable path when explicitly disabled', () => {
    setLanguage('en');
    const workspaceDir = tempWorkspace();
    writeFreshConfig(workspaceDir, (config) => {
      (config.features as Record<string, unknown>).automatic_pain_submission = { category: 'quiet', enabled: false };
    });

    const text = formatPainAutomationLines(projectPainAutomation(workspaceDir)).join('\n');

    expect(text).toContain('Signal Collection');
    expect(text).toContain('Automatic Pain Submission');
    expect(text).toContain('Internalization Auto Consumer');
    expect(text).toContain('OFF (workspace override)');
    expect(text).toContain('automatic_hook observations stay observation-only');
    expect(text).toContain('no Pain submission or Diagnostician task is created');
    expect(text).toContain('automatic_pain_submission: {category: quiet, enabled: true}');
    expect(text).toContain('Console feature settings');
  });

  it('renders host=none as a truthful waiting-for-binding state with a real next command', () => {
    setLanguage('en');
    const workspaceDir = tempWorkspace();

    const text = formatHostNoneInstallLines(workspaceDir).join('\n');

    expect(text).toContain('PD core installed');
    expect(text).toContain('No new host adapter was selected or installed in this run');
    expect(text).toContain('waiting for host binding');
    expect(text).toContain(`npx create-principles-disciple install --host openclaw --workspace "${workspaceDir}"`);
    expect(text).toContain('--host codex / --host workbuddy');
  });

  it('has translations for every new user-visible key in both supported locales', () => {
    const keys = [
      'pain_automation_title',
      'pain_automation_signal_collection',
      'pain_automation_auto_submission',
      'pain_automation_internalization_consumer',
      'pain_automation_state_on',
      'pain_automation_state_off',
      'pain_automation_state_unknown',
      'pain_automation_source_registry_default',
      'pain_automation_source_workspace_override',
      'pain_automation_source_unavailable',
      'pain_automation_off_impact',
      'pain_automation_enable_hint',
      'pain_automation_unavailable_hint',
      'host_none_title',
      'host_none_core_installed',
      'host_none_no_adapter',
      'host_none_waiting',
      'host_none_next',
    ];
    for (const language of ['en', 'zh'] satisfies Language[]) {
      setLanguage(language);
      for (const key of keys) expect(t(key), `${language}:${key}`).not.toBe(key);
    }
  });
});

describe('human installer output — real state, not menu selection', () => {
  it('has a host-neutral wordmark and an ASCII mark in plain output', () => {
    const banner = formatInstallerBanner(undefined, 'plain');
    expect(banner).toContain('Principles Disciple (PD) - Installer');
    expect(banner).not.toMatch(/[🦞╔║╝]/u);
    expect(banner.split('\n')).toHaveLength(1);
  });

  it('lists all three already detected hosts in the ordinary refresh plan, not all in a fresh request', () => {
    const detected = [{ hostId: 'openclaw' as const, evidence: 'fixture-oc' },
      { hostId: 'codex' as const, evidence: 'fixture-cx' }, { hostId: 'workbuddy' as const, evidence: 'fixture-wb' }];
    expect(planUpgradeHosts('none', [], detected).refreshTargets).toEqual(['openclaw', 'codex', 'workbuddy']);
    expect(planUpgradeHosts('all', [], []).refreshTargets).toEqual([]);
    const rows = [{ hostId: 'openclaw' as const, detected: true, workspaceDir: 'C:\\PD\\OpenClaw' },
      { hostId: 'codex' as const, detected: true, workspaceDir: 'D:\\My Work\\Codex' },
      { hostId: 'workbuddy' as const, detected: false }];
    setLanguage('en');
    expect(formatUpgradeHostPreviewLines(rows)).toMatchInlineSnapshot(`
      [
        "Existing PD installation — update the hosts already connected without adding a new one by default.",
        "Existing host refresh plan (verified again during installation):",
        "  OpenClaw — PD footprint detected",
        "    Workspace: C:\\PD\\OpenClaw",
        "  Codex CLI — PD footprint detected",
        "    Workspace: D:\\My Work\\Codex",
        "  WorkBuddy — Recorded in existing installation",
        "    Host or workspace could not be verified; it will not be guessed.",
      ]
    `);
    setLanguage('zh');
    expect(formatUpgradeHostPreviewLines(rows)).toMatchInlineSnapshot(`
      [
        "检测到现有 PD 安装，默认更新已接入的宿主，不新增宿主。",
        "现有宿主更新预览（安装时将重新核实）：",
        "  OpenClaw — 检测到 PD 接入痕迹",
        "    工作区: C:\\PD\\OpenClaw",
        "  Codex CLI — 检测到 PD 接入痕迹",
        "    工作区: D:\\My Work\\Codex",
        "  WorkBuddy — 现有安装已登记",
        "    无法核实宿主或工作区，不会猜测路径。",
      ]
    `);
  });

  it('reports actual refresh results and drops the guessed neutral workspace only for routine upgrades', () => {
    const workspaceDir = tempWorkspace();
    const actual = tempWorkspace();
    const hosts: HostInstallResult[] = [
      { hostId: 'openclaw', success: true, workspaceDir: actual, configAction: 'updated', nextAction: '' },
      { hostId: 'workbuddy', success: false, configAction: 'skipped', reason: 'fixture pending', nextAction: 'retry fixture' },
    ];
    const result = baseInstallResult(workspaceDir, { hostAdapter: 'none', hostRefreshResults: hosts });
    setLanguage('en');
    expect(humanInstallWorkspaceDirs(result, workspaceDir, true)).toEqual([actual]);
    expect(humanInstallWorkspaceDirs(result, workspaceDir, false)).toEqual([workspaceDir, actual]);
    const output = formatHostRefreshLines(hosts).join('\n');
    expect(output).toContain('OpenClaw — refreshed');
    expect(output).toContain('WorkBuddy — not confirmed refreshed');
    expect(output).toContain('retry fixture');
    expect(formatHostNoneInstallLines(workspaceDir, hosts).join('\n')).not.toContain('waiting for host binding');
    expect(toInstallJsonOutput(result, { operatorWorkspaceDir: workspaceDir })).toMatchObject({ hostAdapter: 'none' });
  });

  it('reports saved rather than requested model config and never modifies the fixture', () => {
    const configured = tempWorkspace(), empty = tempWorkspace();
    writeFreshConfig(configured, raw => {
      (raw.runtimeProfiles as Record<string, unknown>)['pd.default'] = { type: 'pi-ai', provider: 'openai', model: 'fixture-model', apiKeyEnv: 'TEST_KEY' };
    });
    writeFreshConfig(empty);
    const bytes = fs.readFileSync(getConfigYamlPath(configured));
    setLanguage('en');
    expect(formatModelProfileLine(configured)).toContain('Default profile fields are present; connection not tested');
    expect(formatModelProfileLine(empty)).toContain('Default profile is not configured');
    expect(formatModelProfileLine(tempWorkspace())).toContain('Configuration could not be verified');
    setLanguage('zh');
    expect(formatModelProfileLine(configured)).toContain('默认模型配置字段已填写；尚未测试连接');
    expect(fs.readFileSync(getConfigYamlPath(configured))).toEqual(bytes);
  });

  it('does not discard the existing rollback detail when a failure also has a reason', () => {
    const result = baseInstallResult(tempWorkspace(), { success: false, reason: 'fixture reason', error: 'fixture rollback details', nextAction: 'fixture next step' });
    expect(isVerifiedPartialInstall(result)).toBe(false);
    expect(isVerifiedPartialInstall(baseInstallResult(tempWorkspace(), { success: false, hostResults: [] }))).toBe(true);
    for (const lang of ['en', 'zh'] satisfies Language[]) {
      setLanguage(lang);
      expect(formatInstallFailureLines(result).join('\n')).toContain('fixture reason');
      expect(formatInstallFailureLines(result).join('\n')).toContain('fixture rollback details');
      expect(formatInstallFailureLines(result).join('\n')).toContain('fixture next step');
      expect(t('not_ready_for_release')).not.toMatch(/seed-customer|种子用户/);
    }
  });
});
