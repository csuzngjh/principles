import { afterEach, describe, expect, it, vi } from 'vitest';
import ora from 'ora';
import { setLanguage } from '../src/i18n.js';
import { plainProgressSurface, terminalProgressSurface, narratedProgress, updateProgress } from '../src/installer/progress.js';
import { logger } from '../src/utils/logger.js';

afterEach(() => {
  setLanguage('zh');
  vi.restoreAllMocks();
});

describe('real terminal stage presentation', () => {
  it('localizes actual current stages, not a guessed percentage or old step-table index', () => {
    setLanguage('zh');
    const spinner = ora({ isEnabled: false, isSilent: true });
    const progress = terminalProgressSurface(spinner);
    const ended = vi.spyOn(spinner, 'warn');
    updateProgress(progress, 23, 'Initializing PD databases...');
    expect(spinner.text).toBe('正在初始化 PD 数据…');
    updateProgress(progress, 8, 'Installing release-manager authority module...');
    expect(spinner.text).toBe('正在准备更新管理器…');
    updateProgress(progress, 42, 'Refreshing workbuddy host binding...');
    expect(spinner.text).toBe('正在刷新 workbuddy 连接…');
    updateProgress(progress, 99, 'Unrecognized real stage');
    expect(spinner.text).toBe('Unrecognized real stage');
    progress.warn('Install partially complete — 2 manual step(s) pending (details below)');
    expect(ended).toHaveBeenCalledWith('安装仍需完成 2 项手动操作，请查看下方详情。');
  });

  it('passes real step and outcome labels to non-animated logs in English', () => {
    setLanguage('en');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const success = vi.spyOn(logger, 'success').mockImplementation(() => undefined);
    const progress = plainProgressSurface();
    updateProgress(progress, 16, 'Reconciling canonical core junction...');
    progress.fail('Install failed');
    expect(info.mock.calls).toEqual([['Installing PD...'], ['Checking shared runtime files...']]);
    expect(error).toHaveBeenCalledWith('Install failed');
    expect(success).not.toHaveBeenCalled();
  });

  it('keeps the existing narrated status contract for the Console executor', () => {
    setLanguage('zh');
    const report = vi.fn();
    const surface = narratedProgress(report);
    updateProgress(surface, 0, 'Checking built plugin...');
    expect(report).toHaveBeenCalledWith({ message: 'Checking built plugin...', percent: 3 });
  });
});
