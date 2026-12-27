/**
 * Round-5 S3: the interactive runtime-profile collection must express the
 * custom-endpoint input in BOTH install modes (the non-interactive --base-url
 * flag and this interactive prompt). The @inquirer layer is scripted; the
 * validation logic itself is the ONE shared isValidHttpBaseUrl (unit-covered
 * in mvp-config.test.ts) — here we pin what the prompt COLLECTS into the
 * profile that the governance write boundary consumes.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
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
    confirmMock.mockResolvedValue(false);
    const profile = await promptRuntimeProfile();
    expect(profile).toBeUndefined();
  });
});

describe('installer user journeys', () => {
  beforeEach(() => {
    inputMock.mockReset(); selectMock.mockReset(); confirmMock.mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); setLanguage('zh'); });

  it('ordinary upgrade asks only for update confirmation when workspace and mode are selected', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    confirmMock.mockResolvedValue(true);
    const opts = await runPrompts({ language: 'zh', host: 'none', workspaceDir: process.cwd(), mode: 'smart', freshInstall: false });
    expect(opts?.host).toBe('none');
    expect(opts?.runtimeProfile).toBeUndefined();
    expect(opts?.serviceHost).toEqual({ intent: 'refresh_if_registered', source: 'policy' });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0]?.[0]).toMatchObject({ message: '继续更新？' });
    expect(log.mock.calls.flat().join('\n')).toContain('保留现有设置');
    expect(log.mock.calls.flat().join('\n')).toContain('保留现有调度器注册与启用状态');
    expect(inputMock).not.toHaveBeenCalled();
  });

  it('an upgrade can select an empty workspace without being called a first install or forced into overwrite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-empty-upgrade-'));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      selectMock.mockResolvedValueOnce('smart'); // retain the operator's choice even with an empty workspace
      confirmMock.mockResolvedValueOnce(true);
      const opts = await runPrompts({ language: 'en', host: 'none', workspaceDir: dir, freshInstall: false });
      expect(opts?.mode).toBe('smart');
      expect(opts?.freshInstall).toBe(false);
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
    selectMock.mockResolvedValueOnce('all');
    confirmMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const opts = await runPrompts({ language: 'en', workspaceDir: process.cwd(), mode: 'smart', freshInstall: true });
    expect(opts?.host).toBe('all');
    expect(opts?.serviceHost).toEqual({ intent: 'opt_out', source: 'interactive_consent' });
    expect(selectMock.mock.calls[0]?.[0]).toMatchObject({ default: 'none', choices: expect.arrayContaining([
      expect.objectContaining({ name: 'OpenClaw + Codex CLI', value: 'all', description: expect.stringContaining('not added here') }),
      expect.objectContaining({ name: 'WorkBuddy', value: 'workbuddy' }),
    ]) });
    expect(confirmMock).toHaveBeenCalledTimes(3);
    expect(confirmMock.mock.calls[1]?.[0]).toMatchObject({ message: expect.stringContaining('background scheduler') });
    expect(log.mock.calls.flat().join('\n')).toContain('No model profile requested');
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
