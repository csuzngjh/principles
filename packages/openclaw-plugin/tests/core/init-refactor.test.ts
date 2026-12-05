import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ensureWorkspaceTemplates } from '../../src/core/init.js';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('fs');

describe('init - Directory Refactor', () => {
    const mockLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    };

    const mockApi = {
        logger: mockLogger,
    } as any;

    // Use path.resolve for cross-platform compatibility
    const workspaceDir = path.resolve('/mock/workspace');

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.resetAllMocks();
    });

    it('should preserve the .principles layout and flatten the host core templates', () => {
        vi.mocked(fs.existsSync).mockImplementation((p) => {
            const pathStr = p.toString();
            // Source templates exist
            if (pathStr.includes('templates')) return true;
            // Destination does not exist (force creation)
            return false;
        });

        // Mock readdirSync for template directories
        vi.mocked(fs.readdirSync).mockImplementation((p) => {
            const normalizedPath = p.toString().replace(/\\/g, '/');
            if (normalizedPath.endsWith('/templates/workspace')) return ['.principles'] as any;
            if (normalizedPath.endsWith('/templates/workspace/.principles')) return ['PRINCIPLES.md', 'THINKING_OS.md'] as any;
            if (normalizedPath.endsWith('/templates/langs/en/core')) return ['AGENTS.md', 'SOUL.md'] as any;
            return [] as any;
        });

        vi.mocked(fs.statSync).mockImplementation((p) => {
            const pathStr = p.toString();
            // Precisely match directory names - must end with .principles
            // Use regex that handles both forward and backward slashes
            const isDir = /[\\\/]\.principles$/.test(pathStr);
            return {
                isDirectory: () => isDir
            } as any;
        });

        vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);

        ensureWorkspaceTemplates(mockApi, workspaceDir);

        // Verify that it created the live shared scaffold directory
        expect(fs.mkdirSync).toHaveBeenCalledWith(expect.stringContaining('.principles'), expect.anything());

        // Verify that the language-specific host core template is flattened
        expect(fs.copyFileSync).toHaveBeenCalledWith(
            expect.stringMatching(/AGENTS\.md$/),
            path.join(workspaceDir, 'AGENTS.md')
        );

        // Verify that the principle scaffold is copied to .principles
        expect(fs.copyFileSync).toHaveBeenCalledWith(
            expect.stringMatching(/PRINCIPLES\.md$/),
            path.join(workspaceDir, '.principles', 'PRINCIPLES.md')
        );
    });
});
