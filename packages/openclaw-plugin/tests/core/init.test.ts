import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ensureWorkspaceTemplates } from '../../src/core/init.js';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  // Auto-mock every fs export (bare vi.mock('fs') parity) — then keep REAL
  // constants and give the P2-3 staging writer its primitives, so the atomic
  // writer produces deterministic staging paths instead of undefined ones.
  const mock: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(actual)) {
    mock[key] = vi.fn();
  }
  mock.constants = actual.constants;
  mock.mkdtempSync = vi.fn((prefix: string) => prefix + 'mock0');
  return mock as typeof import('fs');
});

describe('init', () => {
    const mockLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    };

    const mockApi = {
        logger: mockLogger,
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.resetAllMocks();
    });

    describe('ensureWorkspaceTemplates', () => {
        it('should handle missing common templates directory', () => {
            vi.mocked(fs.existsSync).mockReturnValue(false);

            ensureWorkspaceTemplates(mockApi as any, '/mock/workspace');

            // Should not throw, just skip
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        it('should log error on failure', () => {
            vi.mocked(fs.existsSync).mockImplementation(() => {
                throw new Error('Test error');
            });

            ensureWorkspaceTemplates(mockApi as any, '/mock/workspace');

            expect(mockLogger.error).toHaveBeenCalledWith(
                expect.stringContaining('Failed to initialize workspace templates')
            );
        });

        it('should warn when existing core guidance files contain legacy agent routing terms', () => {
            const workspaceDir = '/mock/workspace';

            vi.mocked(fs.existsSync).mockImplementation((p) => {
                const normalizedPath = p.toString().replace(/\\/g, '/');
                if (normalizedPath.includes('templates/workspace')) return false;
                if (normalizedPath.includes('templates/langs/en/core')) return true;
                if (normalizedPath.endsWith('/mock/workspace/AGENTS.md')) return true;
                if (normalizedPath.endsWith('/mock/workspace/TOOLS.md')) return true;
                if (normalizedPath.includes('pain')) return false;
                return false;
            });

            vi.mocked(fs.readdirSync).mockReturnValue(['AGENTS.md', 'TOOLS.md'] as any);
            vi.mocked(fs.readFileSync).mockImplementation((p) => {
                const normalizedPath = p.toString().replace(/\\/g, '/');
                if (normalizedPath.endsWith('/mock/workspace/AGENTS.md')) {
                    return 'Use pd_spawn_agent for sub-agents';
                }
                if (normalizedPath.endsWith('/mock/workspace/TOOLS.md')) {
                    return 'Use sessions_list for all agent checks';
                }
                return '';
            });

            ensureWorkspaceTemplates(mockApi as any, workspaceDir, 'en');

            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('Outdated core guidance detected')
            );
        });
    });
});
