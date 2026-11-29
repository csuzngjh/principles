import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleBeforeReset, handleBeforeCompaction, extractPainFromSessionFile } from '../../src/hooks/lifecycle';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Readable } from 'stream';

vi.mock('fs');

// Fix-A (P0 consent re-audit): extractPainFromSessionFile opens the HOST
// TRANSCRIPT — a conversation body source gated by the unified fail-closed
// authority. These characterization tests exercise the AUTHORIZED surface,
// so the authority defaults to granted here; the DENIED path has its own
// negative test (transcript must never even be opened).
const captureAuthState = vi.hoisted(() => ({ authorized: true }));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => captureAuthState.authorized
    ? { authorized: true }
    : { authorized: false, reason: 'host_flag:pluginConfig is missing or invalid — conversation hooks cannot be registered' }),
}));

describe('Lifecycle Hooks', () => {
  const workspaceDir = '/mock/workspace';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('handleBeforeReset', () => {
    it('should append summary to MEMORY.md if pain points exist', async () => {
      const mockEvent = {
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'error: something went wrong' }
        ],
        reason: 'Manual reset'
      };

      await handleBeforeReset(mockEvent, { workspaceDir });

      expect(fs.appendFileSync).toHaveBeenCalled();
      const callArgs = vi.mocked(fs.appendFileSync).mock.calls[0];
      expect(callArgs[0]).toContain('MEMORY.md');
      expect(callArgs[1]).toContain('Session Reset Summary');
      expect(callArgs[1]).toContain('1 potential pain point(s)');
    });

    it('PRI-547: reset summary must not reference the retired /reflection skill', async () => {
      const mockEvent = {
        messages: [
          { role: 'assistant', content: 'error: something went wrong' }
        ],
        reason: 'Manual reset'
      };

      await handleBeforeReset(mockEvent, { workspaceDir });

      const callArgs = vi.mocked(fs.appendFileSync).mock.calls[0];
      expect(callArgs[1]).not.toContain('/reflection');
      expect(callArgs[1]).toContain('pd console open');
    });

    it('should not write if no pain points are found', async () => {
      const mockEvent = {
        messages: [{ role: 'assistant', content: 'all good' }]
      };
      await handleBeforeReset(mockEvent, { workspaceDir });
      expect(fs.appendFileSync).not.toHaveBeenCalled();
    });
  });

  describe('handleBeforeCompaction', () => {
    it('should write checkpoint to CHECKPOINT.md', async () => {
      const mockEvent = { messageCount: 50 };
      await handleBeforeCompaction(mockEvent, { workspaceDir });
      expect(fs.appendFileSync).toHaveBeenCalled();
      const callArgs = vi.mocked(fs.appendFileSync).mock.calls[0];
      expect(callArgs[0]).toContain(path.join('memory'));
      expect(callArgs[1]).toContain('Pre-Compaction Checkpoint');
    });
  });

  describe('extractPainFromSessionFile', () => {
    const tempSessionFile = path.join(os.tmpdir(), 'test_session.jsonl');

    beforeEach(() => {
      // Create memory directories so our test can write to them without erroring
      const dailyLogDir = path.join(workspaceDir, 'memory');
      const painLogDir = path.join(dailyLogDir, 'pain');
      fs.mkdirSync(painLogDir, { recursive: true });
    });

    afterEach(() => {
      // Clean up the temp jsonl
      if (fs.existsSync(tempSessionFile)) fs.unlinkSync(tempSessionFile);
    });

    it('should extract FATAL INTERCEPT from openclawAbort', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

      const jsonlContent = [
        JSON.stringify({ role: 'user', content: 'Do something' }),
        JSON.stringify({
          role: 'assistant',
          content: 'I will modify the file directly',
          openclawAbort: { aborted: true, origin: 'rpc', runId: 'test-run-123' }
        })
      ].join('\n') + '\n';

      // Temporarily mock fs.existsSync true strictly for our file, and unmock createReadStream
      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        // We use actual fs for reading our temp file which we write actually unmocked below
        return Readable.from([jsonlContent]) as any;
      });

      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock });

      expect(loggerMock.info).toHaveBeenCalledWith(expect.stringContaining('Detected hard-abort snapshot (runId: test-run-123)'));
      expect(fs.appendFileSync).toHaveBeenCalled();

      // Check that what was appended to MEMORY contains FATAL INTERCEPT
      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const memoryWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(memoryWrite).toBeDefined();
      expect(memoryWrite![1]).toContain('[FATAL INTERCEPT]');
      expect(memoryWrite![1]).toContain('I will modify the file directly');
    });

    it('PRI-547: pre-compaction pain entry must not reference the retired /evolve-task skill', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

      const jsonlContent = [
        JSON.stringify({
          role: 'assistant',
          content: 'I will modify the file directly',
          openclawAbort: { aborted: true, origin: 'rpc', runId: 'test-run-124' }
        })
      ].join('\n') + '\n';

      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        return Readable.from([jsonlContent]) as any;
      });

      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock });

      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const dailyLogWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(dailyLogWrite).toBeDefined();
      expect(dailyLogWrite![1]).not.toContain('/evolve-task');
      expect(dailyLogWrite![1]).toContain('pd console open');
    });

    it('should extract COGNITIVE OVERLOAD from oversized placeholder', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

      const jsonlContent = [
        JSON.stringify({
          role: 'assistant',
          content: 'Reading massive file',
          __openclaw: { truncated: true, reason: 'oversized' }
        })
      ].join('\n') + '\n';

      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        return Readable.from([jsonlContent]) as any;
      });

      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock });

      expect(loggerMock.info).toHaveBeenCalledWith(expect.stringContaining('Detected oversized data truncation placeholder'));

      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const memoryWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(memoryWrite).toBeDefined();
      expect(memoryWrite![1]).toContain('[COGNITIVE OVERLOAD]');
    });

    it('should fallback to semantic guessing for i am sorry', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

      const jsonlContent = [
        JSON.stringify({
          role: 'assistant',
          content: 'I\'m sorry, but I\'m still getting an error.'
        })
      ].join('\n') + '\n';

      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        return Readable.from([jsonlContent]) as any;
      });

      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock });

      expect(loggerMock.debug).toHaveBeenCalledWith(expect.stringContaining('Detected semantic confusion string'));

      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const memoryWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(memoryWrite).toBeDefined();
      expect(memoryWrite![1]).toContain('I\'m sorry, but I\'m still getting');
    });

    it('should ignore openclawAbort when aborted is false', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const jsonlContent = [
        JSON.stringify({
          role: 'assistant',
          content: 'Normal message',
          openclawAbort: { aborted: false, origin: 'rpc', runId: 'test-run-456' }
        })
      ].join('\n') + '\n';

      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        return Readable.from([jsonlContent]) as any;
      });

      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock } as any);

      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const memoryWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(memoryWrite).toBeUndefined();
    });

    it('should ignore __openclaw when truncated is false or reason is not oversized', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const jsonlContent = [
        JSON.stringify({
          role: 'assistant',
          content: 'Normal message',
          __openclaw: { truncated: false, reason: 'oversized' }
        }),
        JSON.stringify({
          role: 'assistant',
          content: 'Normal message 2',
          __openclaw: { truncated: true, reason: 'other_reason' }
        })
      ].join('\n') + '\n';

      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        return Readable.from([jsonlContent]) as any;
      });

      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock } as any);

      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const memoryWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(memoryWrite).toBeUndefined();
    });

    it('should return early if workspaceDir is not available', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      vi.spyOn(fs, 'createReadStream');

      await extractPainFromSessionFile(tempSessionFile, { logger: loggerMock } as any);

      expect(fs.createReadStream).not.toHaveBeenCalled();
    });

    it('should log debug and return early if sessionFile does not exist', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.spyOn(fs, 'createReadStream');

      await extractPainFromSessionFile('fake_file.jsonl', { workspaceDir, logger: loggerMock } as any);

      expect(loggerMock.debug).toHaveBeenCalledWith(expect.stringContaining('Session file not found: fake_file.jsonl'));
      expect(fs.createReadStream).not.toHaveBeenCalled();
    });

    it('Fix-A/F7: unauthorized capture never opens the transcript at all', async () => {
      captureAuthState.authorized = false;
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const readStreamSpy = vi.spyOn(fs, 'createReadStream');
      try {
        await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock } as any);

        // rc-9: observable structured denial …
        expect(loggerMock.info).toHaveBeenCalledWith(expect.stringContaining('[PD:Lifecycle] transcript signal extraction skipped:'));
        // … and ZERO transcript reads, even though the file "exists".
        expect(readStreamSpy).not.toHaveBeenCalled();
        expect(fs.appendFileSync).not.toHaveBeenCalled();
      } finally {
        captureAuthState.authorized = true;
      }
    });

    it('should handle corrupted jsonl lines gracefully without throwing', async () => {
      const loggerMock = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const jsonlContent = [
        '{ invalid json ',
        JSON.stringify({ role: 'user', content: 'Normal' }),
        'also invalid json'
      ].join('\n') + '\n';

      vi.mocked(fs.existsSync).mockImplementation((p: any) => p === tempSessionFile || String(p).includes('memory'));
      vi.spyOn(fs, 'createReadStream').mockImplementation((...args: any[]) => {
        return Readable.from([jsonlContent]) as any;
      });

      // Execute without throwing
      await extractPainFromSessionFile(tempSessionFile, { workspaceDir, logger: loggerMock } as any);

      const calls = vi.mocked(fs.appendFileSync).mock.calls;
      const memoryWrite = calls.find((call: any) => String(call[0]).endsWith('.md') && !String(call[0]).includes('confusion_samples'));
      expect(memoryWrite).toBeUndefined();
    });
  });
});