import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import { logger, setQuietMode, formatInstallerBanner, terminalPresentation } from '../src/utils/logger.js';

describe('logger utilities', () => {
  let mockLog: typeof console.log;
  let originalTTY: PropertyDescriptor | undefined;

  beforeEach(() => {
    mockLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    originalTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    vi.stubEnv('CI', '');
    vi.stubEnv('NO_COLOR', undefined);
    vi.stubEnv('LANG', 'en_US.UTF-8');
    vi.stubEnv('LC_ALL', 'en_US.UTF-8');
    vi.stubEnv('WT_SESSION', 'terminal-test');
    vi.stubEnv('TERM', 'xterm-256color');
    setQuietMode(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalTTY === undefined) Reflect.deleteProperty(process.stdout, 'isTTY');
    else Object.defineProperty(process.stdout, 'isTTY', originalTTY);
    setQuietMode(false);
  });

  describe('setQuietMode', () => {
    it('disables logging when quiet mode is enabled', () => {
      setQuietMode(true);
      
      logger.info('test message');
      
      expect(mockLog).not.toHaveBeenCalled();
    });

    it('enables logging when quiet mode is disabled', () => {
      setQuietMode(false);
      
      logger.info('test message');
      
      expect(mockLog).toHaveBeenCalled();
    });
  });

  describe('logger methods', () => {
    it('info logs message with blue info icon', () => {
      logger.info('test info');
      
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('ℹ'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('test info'));
    });

    it('success logs message with green check icon', () => {
      logger.success('test success');
      
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('✔'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('test success'));
    });

    it('warn logs message with yellow warning icon', () => {
      logger.warn('test warning');
      
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('⚠'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('test warning'));
    });

    it('error logs message with red error icon', () => {
      logger.error('test error');
      
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('✖'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('test error'));
    });

    it('step logs message with a simple divider and newlines', () => {
      logger.step('test step');
      
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('─'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('test step'));
    });

    it('list logs title and entries', () => {
      logger.list('Test Title', [
        { name: 'Name1', value: 'Value1' },
        { name: 'Name2', value: 'Value2' },
      ]);
      
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('Test Title'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('Name1'));
      expect(mockLog).toHaveBeenCalledWith(expect.stringContaining('Value1'));
    });

    it('list skips output in quiet mode', () => {
      setQuietMode(true);
      
      logger.list('Test Title', [
        { name: 'Name1', value: 'Value1' },
      ]);
      
      expect(mockLog).not.toHaveBeenCalled();
    });
  });

  describe('terminal presentation', () => {
    it('uses the original gate geometry and exact brand colors only on a suitable terminal', () => {
      vi.stubEnv('COLORTERM', 'truecolor');
      expect(terminalPresentation()).toBe('truecolor');
      const banner = formatInstallerBanner('1.161.5');
      expect(banner).toContain('38;2;36;59;83');
      expect(banner).toContain('38;2;183;121;31');
      expect(banner).toContain('48;2;250;250;247');
      expect(stripVTControlCharacters(banner)).toBe(
        '  │   │  \n──┼─●─┼──  Principles Disciple (PD) - Installer 1.161.5\n  │   │  ',
      );
    });

    it.each(['pipe', 'no-color', 'dumb', 'ci', 'non-unicode'] as const)('uses plain ASCII output for %s', (condition) => {
      if (condition === 'pipe') Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      else if (condition === 'no-color') { vi.stubEnv('NO_COLOR', '1'); vi.stubEnv('FORCE_COLOR', '1'); }
      else if (condition === 'dumb') vi.stubEnv('TERM', 'dumb');
      else if (condition === 'ci') vi.stubEnv('CI', 'true');
      else {
        vi.stubEnv('LC_ALL', 'C'); vi.stubEnv('LC_CTYPE', 'C'); vi.stubEnv('LANG', 'C');
        vi.stubEnv('WT_SESSION', ''); vi.stubEnv('TERM_PROGRAM', ''); vi.stubEnv('TERM', 'vt100');
      }
      vi.stubEnv('COLORTERM', 'truecolor');
      expect(terminalPresentation()).toBe('plain');
      expect(formatInstallerBanner('1.161.5')).toBe('|--*--|  Principles Disciple (PD) - Installer 1.161.5');
      logger.success('Ready');
      logger.warn('Check workspace');
      logger.error('Install failed');
      expect(vi.mocked(mockLog).mock.calls).toEqual([['[OK] Ready'], ['[WARN] Check workspace'], ['[ERROR] Install failed']]);
    });
  });

  describe('banner', () => {
    it('contains Principles Disciple text', () => {
      expect(formatInstallerBanner()).toContain('Principles Disciple');
    });

    it('contains Installer text', () => {
      expect(formatInstallerBanner()).toContain('Installer');
    });
  });
});