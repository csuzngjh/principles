import { describe, it, expect, vi } from 'vitest';

// Mock discoverWorkspaceDefault to prevent real config discovery from interfering
vi.mock('../../src/services/pd-config-loader.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    discoverWorkspaceDefault: vi.fn().mockReturnValue(null),
  };
});

import {
  validateRuntimeConfig,
} from '@principles/core/runtime';

describe('PRI-228: PD-owned config resolution cutover', () => {
  it('validateRuntimeConfig throws for openclaw-cli — the retired kind is never executable (ADR-0029)', () => {
    const config = {
      runtimeKind: 'openclaw-cli' as const,
      timeoutMs: 300_000,
      agentId: 'main',
    };
    expect(() => validateRuntimeConfig(config)).toThrow(/ADR-0029/);
  });

  // 'Cache isolation between runtime modes' (two it.skip blocks) removed
  // 2026-10-27: it exercised the openclaw-cli runtime kind, retired by
  // ADR-0029 — the skipped tests could never run again.

  describe('CLI resolveWorkspaceDir gate', () => {
    it('resolveWorkspaceDir throws when no workspace provided', async () => {
      const mod = await import('../../src/resolve-workspace.js');
      delete process.env.PD_WORKSPACE_DIR;
      expect(() => mod.resolveWorkspaceDir()).toThrow(/No workspace directory configured/);
    });

    it('resolveWorkspaceDir uses explicit workspace when provided', async () => {
      const mod = await import('../../src/resolve-workspace.js');
      const result = mod.resolveWorkspaceDir('/explicit/workspace');
      expect(result).toBe('/explicit/workspace');
    });

    it('resolveWorkspaceDir uses PD_WORKSPACE_DIR env when no explicit', async () => {
      const mod = await import('../../src/resolve-workspace.js');
      process.env.PD_WORKSPACE_DIR = '/env/workspace';
      try {
        const result = mod.resolveWorkspaceDir();
        expect(result).toBe('/env/workspace');
      } finally {
        delete process.env.PD_WORKSPACE_DIR;
      }
    });
  });
});