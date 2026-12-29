/**
 * Round-5 S3: the interactive runtime-profile collection must express the
 * custom-endpoint input in BOTH install modes (the non-interactive --base-url
 * flag and this interactive prompt). The @inquirer layer is scripted; the
 * validation logic itself is the ONE shared isValidHttpBaseUrl (unit-covered
 * in mvp-config.test.ts) — here we pin what the prompt COLLECTS into the
 * profile that the governance write boundary consumes.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { generateConfigYamlContent } from '../src/mvp-config.js';
import { applyWorkbuddyGovernanceRuntimeProfile } from '../src/installers/workbuddy/governance-config.js';
import * as yaml from 'js-yaml';
import { setLanguage } from '../src/i18n.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const inputMock = vi.fn();
const selectMock = vi.fn();
const confirmMock = vi.fn();

vi.mock('@inquirer/prompts', () => ({
  input: (...args: unknown[]) => inputMock(...args),
  select: (...args: unknown[]) => selectMock(...args),
  confirm: (...args: unknown[]) => confirmMock(...args),
}));

const { promptRuntimeProfile, runPrompts } = await import('../src/prompts.js');

describe('round-5 S3: interactive runtime profile collects the custom endpoint', () => {
  beforeEach(() => {
    setLanguage('en');
    inputMock.mockReset();
    selectMock.mockReset();
    confirmMock.mockReset();
    confirmMock.mockResolvedValue(true);
    selectMock.mockResolvedValue('openai');
  });

  afterEach(() => setLanguage('zh'));

  it('a valid custom endpoint lands in the returned profile', async () => {
    inputMock.mockResolvedValueOnce('OPENAI_API_KEY'); // api key env
    inputMock.mockResolvedValueOnce('https://llm.example.com/v1'); // base url
    const profile = await promptRuntimeProfile();
    expect(profile).toBeDefined();
    expect(profile?.baseUrl).toBe('https://llm.example.com/v1');
    expect(profile?.provider).toBe('openai');
    expect(profile?.apiKeyEnv).toBe('OPENAI_API_KEY');
  });

  it('a blank endpoint is omitted (provider default — no empty baseUrl in the profile)', async () => {
    inputMock.mockResolvedValueOnce('OPENAI_API_KEY');
    inputMock.mockResolvedValueOnce('   ');
    const profile = await promptRuntimeProfile();
    expect(profile).toBeDefined();
    expect(profile?.baseUrl).toBeUndefined();
    expect(Object.keys(profile ?? {})).not.toContain('baseUrl');
  });

  it('the endpoint validator rejects a hostname-less URL and accepts a real endpoint (the shared validation)', async () => {
    inputMock.mockResolvedValueOnce('OPENAI_API_KEY');
    inputMock.mockResolvedValueOnce('https://llm.example.com/v1');
    await promptRuntimeProfile();
    const options = inputMock.mock.calls[1]?.[0] as { message: string; validate: (v: string) => string | boolean };
    expect(typeof options?.validate).toBe('function');
    expect(options.validate('https://')).toMatch(/valid http\(s\) URL/);
    expect(options.validate('not-a-url')).toMatch(/valid http\(s\) URL/);
    expect(options.validate('  ')).toBe(true);
    expect(options.validate('https://llm.example.com/v1')).toBe(true);
  });

  it('declining profile configuration still returns undefined (no baseUrl regression)', async () => {
    selectMock.mockResolvedValue('__skip__');
    const profile = await promptRuntimeProfile();
    expect(profile).toBeUndefined();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(inputMock).not.toHaveBeenCalled();
  });
});

describe('installer user journeys', () => {
  beforeEach(() => {
    inputMock.mockReset(); selectMock.mockReset(); confirmMock.mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); setLanguage('zh'); });

  it('ordinary upgrade asks only for update confirmation when workspace and mode are selected', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    confirmMock.mockResolvedValue(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-profile-existing-'));
    fs.mkdirSync(path.join(dir, '.pd'));
    fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), generateConfigYamlContent({ provider: 'openai', model: 'gpt-5', apiKeyEnv: 'TEST_KEY' }));
    try {
      const opts = await runPrompts({ language: 'zh', host: 'openclaw', workspaceDir: dir, mode: 'smart', freshInstall: false });
      expect(opts?.host).toBe('openclaw');
      expect(opts?.runtimeProfile).toBeUndefined();
      expect(opts?.serviceHost).toEqual({ intent: 'refresh_if_registered', source: 'policy' });
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(confirmMock.mock.calls[0]?.[0]).toMatchObject({ message: '继续更新？' });
      expect(log.mock.calls.flat().join('\n')).toContain('保留现有设置');
      expect(log.mock.calls.flat().join('\n')).toContain('保留现有调度器注册与启用状态');
      expect(inputMock).not.toHaveBeenCalled();
      expect(selectMock).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('an upgrade can select an empty workspace without being called a first install or forced into overwrite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-empty-upgrade-'));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      selectMock.mockResolvedValueOnce('smart').mockResolvedValueOnce('__skip__'); // retain the operator's choice even with an empty workspace
      confirmMock.mockResolvedValueOnce(true);
      const opts = await runPrompts({ language: 'en', host: 'none', workspaceDir: dir, freshInstall: false });
      expect(opts?.mode).toBe('smart');
      expect(opts?.freshInstall).toBe(false);
      expect(selectMock.mock.calls[1]?.[0]).toMatchObject({ message: 'Select LLM provider:' });
      expect(selectMock.mock.calls[0]?.[0]).toMatchObject({ default: 'force' }); // unchanged historical mode recommendation
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain('No existing PD core files detected in this workspace');
      expect(text).not.toContain('First-time install detected');
      expect(text).not.toContain('will copy all files');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fresh selection gives truthful pair and WorkBuddy remain explicit; scheduler still needs consent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    selectMock.mockResolvedValueOnce('all').mockResolvedValueOnce('__skip__');
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const opts = await runPrompts({ language: 'en', workspaceDir: process.cwd(), mode: 'smart', freshInstall: true });
    expect(opts?.host).toBe('all');
    expect(opts?.serviceHost).toEqual({ intent: 'opt_out', source: 'interactive_consent' });
    expect(selectMock.mock.calls[0]?.[0]).toMatchObject({ default: 'none', choices: expect.arrayContaining([
      expect.objectContaining({ name: 'OpenClaw + Codex CLI', value: 'all', description: expect.stringContaining('not added here') }),
      expect.objectContaining({ name: 'WorkBuddy', value: 'workbuddy' }),
    ]) });
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(confirmMock.mock.calls[0]?.[0]).toMatchObject({ message: expect.stringContaining('background scheduler') });
    expect(log.mock.calls.flat().join('\n')).toContain('No model profile requested');
  });

  it('preserves valid existing bindings in both split host workspaces instead of reusing one', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-hosts-'));
    try {
      vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('CODEX_HOME', path.join(home, '.codex'));
      vi.stubEnv('OPENCLAW_STATE_DIR', path.join(home, '.openclaw'));
      vi.stubEnv('WORKBUDDY_CONFIG_DIR', path.join(home, '.workbuddy'));
      vi.stubEnv('PD_WORKSPACE_DIR', undefined);
      const claw = path.join(home, '.openclaw', 'workspace');
      const codex = path.join(home, '.codex', 'pd-workspace');
      const clawYaml = generateConfigYamlContent({ provider: 'openai', model: 'gpt-5', apiKeyEnv: 'TEST_CLAW_KEY' });
      const codexYaml = generateConfigYamlContent({ provider: 'deepseek', model: 'deepseek-chat', apiKeyEnv: 'TEST_CODEX_KEY' });
      for (const [dir, config] of [[claw, clawYaml], [codex, codexYaml]] as const) {
        fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), config);
      }
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      confirmMock.mockResolvedValue(true);
      const opts = await runPrompts({ language: 'en', host: 'all', workspaceDir: claw, mode: 'smart', freshInstall: false });
      expect(opts?.runtimeProfile).toBeUndefined();
      expect(selectMock).not.toHaveBeenCalled();
      expect(confirmMock).toHaveBeenCalledTimes(1);
      const text = log.mock.calls.flat().join('\n');
      expect(text).toContain(claw);
      expect(text).toContain(codex);
      expect(fs.readFileSync(path.join(claw, '.pd', 'config.yaml'), 'utf8')).toBe(clawYaml);
      expect(fs.readFileSync(path.join(codex, '.pd', 'config.yaml'), 'utf8')).toBe(codexYaml);
      // A missing Codex profile can only be configured in its own Console;
      // the existing OpenClaw config must not receive Codex credentials.
      fs.writeFileSync(path.join(codex, '.pd', 'config.yaml'), generateConfigYamlContent());
      log.mockClear(); selectMock.mockClear(); confirmMock.mockClear();
      const missing = await runPrompts({ language: 'en', host: 'all', workspaceDir: claw, mode: 'smart', freshInstall: false });
      expect(missing?.runtimeProfile).toBeUndefined();
      expect(selectMock).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join('\n')).toContain(`Configure the model in the Console for this workspace; existing settings will not be overwritten (${codex})`);
      expect(fs.readFileSync(path.join(claw, '.pd', 'config.yaml'), 'utf8')).toBe(clawYaml);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('uses the WorkBuddy governance workspace rather than the selected project config', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-workbuddy-'));
    try {
      vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('WORKBUDDY_CONFIG_DIR', path.join(home, '.workbuddy'));
      const project = path.join(home, 'project');
      const governance = path.join(home, '.workbuddy', 'pd-workspace');
      fs.mkdirSync(path.join(project, '.pd'), { recursive: true });
      const existing = generateConfigYamlContent({ provider: 'openai', model: 'gpt-5', apiKeyEnv: 'TEST_PROJECT_KEY' });
      fs.writeFileSync(path.join(project, '.pd', 'config.yaml'), existing);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      selectMock.mockResolvedValueOnce('deepseek');
      inputMock.mockResolvedValueOnce('TEST_WORKBUDDY_KEY').mockResolvedValueOnce('');
      confirmMock.mockResolvedValueOnce(true);
      const opts = await runPrompts({ language: 'en', host: 'workbuddy', workspaceDir: project, mode: 'smart', freshInstall: false });
      expect(opts?.runtimeProfile).toMatchObject({ provider: 'deepseek', apiKeyEnv: 'TEST_WORKBUDDY_KEY' });
      expect(selectMock).toHaveBeenCalledTimes(1);
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.flat().join('\n')).toContain(governance);
      expect(fs.readFileSync(path.join(project, '.pd', 'config.yaml'), 'utf8')).toBe(existing);
      expect(fs.existsSync(governance)).toBe(false);
      fs.mkdirSync(path.join(governance, '.pd'), { recursive: true });
      fs.writeFileSync(path.join(governance, '.pd', 'config.yaml'), generateConfigYamlContent({ provider: 'deepseek', model: 'deepseek-chat', apiKeyEnv: 'TEST_WORKBUDDY_KEY' }));
      selectMock.mockClear(); confirmMock.mockResolvedValueOnce(true);
      const upgrade = await runPrompts({ language: 'en', host: 'workbuddy', workspaceDir: project, mode: 'smart', freshInstall: false });
      expect(upgrade?.runtimeProfile).toBeUndefined();
      expect(selectMock).not.toHaveBeenCalled();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('offers one choice for existing canonical blank WorkBuddy config and its real writer applies it', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-workbuddy-blank-'));
    try {
      vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('WORKBUDDY_CONFIG_DIR', path.join(home, '.workbuddy'));
      const project = path.join(home, 'project');
      const governance = path.join(home, '.workbuddy', 'pd-workspace');
      const configPath = path.join(governance, '.pd', 'config.yaml');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const blank = generateConfigYamlContent();
      fs.writeFileSync(configPath, blank);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      selectMock.mockResolvedValueOnce('deepseek');
      inputMock.mockResolvedValueOnce('TEST_MODEL_KEY').mockResolvedValueOnce('');
      confirmMock.mockResolvedValueOnce(true);
      const args = { language: 'en', host: 'workbuddy', workspaceDir: project, mode: 'smart', freshInstall: false } as const;
      const opts = await runPrompts(args);
      expect(opts?.runtimeProfile).toMatchObject({ provider: 'deepseek', apiKeyEnv: 'TEST_MODEL_KEY' });
      expect(selectMock).toHaveBeenCalledTimes(1);
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(blank); // prompt itself is read-only
      if (!opts?.runtimeProfile) throw new Error('confirmed profile missing');
      const applied = applyWorkbuddyGovernanceRuntimeProfile(governance, opts.runtimeProfile);
      expect(applied.ok).toBe(true);
      expect(yaml.load(fs.readFileSync(configPath, 'utf8'))).toMatchObject({
        runtimeProfiles: { 'pd.default': { type: 'pi-ai', provider: 'deepseek', apiKeyEnv: 'TEST_MODEL_KEY' } },
        internalAgents: { defaultRuntime: 'pd.default' },
      });
      expect(fs.existsSync(project)).toBe(false);
      // Custom, partially filled, and malformed configurations stay untouched.
      const validCustom = generateConfigYamlContent({ provider: 'openai', model: 'gpt-5', apiKeyEnv: 'TEST_CUSTOM_KEY' }).replaceAll('pd.default', 'custom');
      for (const original of [blank.replace(/provider: ['"]{2}/, 'provider: deepseek'), blank.replace('pd.default:', 'custom:'), validCustom, 'runtimeProfiles: [bad']) {
        expect(original).not.toBe(blank);
        fs.writeFileSync(configPath, original);
        selectMock.mockClear(); confirmMock.mockResolvedValueOnce(true);
        const preserved = await runPrompts(args);
        expect(preserved?.runtimeProfile).toBeUndefined();
        expect(selectMock).not.toHaveBeenCalled();
        expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('preserves existing invalid config without accepting an input that would be ignored', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-profile-invalid-'));
    try {
      fs.mkdirSync(path.join(dir, '.pd'));
      const config = generateConfigYamlContent({ provider: 'openai', model: 'gpt-5', apiKeyEnv: 'TEST_KEY', baseUrl: 'https://' });
      fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), config);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      confirmMock.mockResolvedValue(true);
      const opts = await runPrompts({ language: 'en', host: 'openclaw', workspaceDir: dir, mode: 'smart', freshInstall: false });
      expect(opts?.runtimeProfile).toBeUndefined();
      expect(selectMock).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join('\n')).toContain('Configure the model in the Console for this workspace');
      expect(fs.readFileSync(path.join(dir, '.pd', 'config.yaml'), 'utf8')).toBe(config);
      const explicit = { provider: 'deepseek', model: 'deepseek-chat', apiKeyEnv: 'TEST_KEY' };
      const edit = await runPrompts({ language: 'en', host: 'openclaw', workspaceDir: dir, mode: 'smart', freshInstall: false, runtimeProfile: explicit });
      expect(edit?.runtimeProfile).toEqual(explicit);
      expect(selectMock).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('localizes model input and validation while retaining the same collected shape', async () => {
    setLanguage('zh');
    confirmMock.mockResolvedValueOnce(true);
    selectMock.mockResolvedValueOnce('openai');
    inputMock.mockResolvedValueOnce('OPENAI_API_KEY').mockResolvedValueOnce('');
    const profile = await promptRuntimeProfile();
    expect(profile?.provider).toBe('openai');
    expect(profile?.apiKeyEnv).toBe('OPENAI_API_KEY');
    expect(selectMock.mock.calls[0]?.[0]).toMatchObject({ message: '选择模型服务商：' });
    expect(inputMock.mock.calls[0]?.[0]).toMatchObject({ message: expect.stringContaining('环境变量名称') });
    const endpoint = inputMock.mock.calls[1]?.[0] as { validate: (v: string) => string | boolean };
    expect(endpoint.validate('https://')).toContain('有效 http(s) URL');
    expect(endpoint.validate('https://llm.example.com/v1')).toBe(true);
  });
});
