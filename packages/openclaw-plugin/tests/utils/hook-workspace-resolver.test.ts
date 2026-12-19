import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

import {
  getExtensionRoot,
  normalizeWorkspacePath,
  resolveCanonicalWorkspaceDir,
  resolveHookWorkspaceDir,
  resolveWorkspaceDirForRuntime,
  resolveWorkspaceDirFromApi,
  setExtensionRoot,
  WorkspaceResolutionError,
} from '../../src/utils/workspace-resolver.js';
import type { OpenClawPluginApi } from '../../src/openclaw-sdk.js';
import type { CanonicalWorkspaceResult, HookWorkspaceResolutionResult } from '../../src/utils/workspace-resolver.js';

const homeDir = os.homedir();
const validWorkspace = path.join(os.tmpdir(), 'pd-test-workspace-hook-resolver');

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const noCanonical: () => null = () => null;

describe('resolveCanonicalWorkspaceDir', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.PD_WORKSPACE_DIR;
    delete process.env.OPENCLAW_WORKSPACE;
    ensureDir(validWorkspace);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('resolves from PD_WORKSPACE_DIR env var with highest priority', () => {
    process.env.PD_WORKSPACE_DIR = validWorkspace;
    process.env.OPENCLAW_WORKSPACE = '/some/other/path';
    const result = resolveCanonicalWorkspaceDir();
    expect(result).not.toBeNull();
    expect(result!.source).toBe('pd_env');
    expect(result!.workspaceDir).toBe(path.resolve(validWorkspace));
  });

  it('resolves from OPENCLAW_WORKSPACE env var when PD_WORKSPACE_DIR is not set', () => {
    process.env.OPENCLAW_WORKSPACE = validWorkspace;
    const result = resolveCanonicalWorkspaceDir();
    expect(result).not.toBeNull();
    expect(result!.source).toBe('openclaw_env');
    expect(result!.workspaceDir).toBe(path.resolve(validWorkspace));
  });

  it('prefers PD_WORKSPACE_DIR over OPENCLAW_WORKSPACE', () => {
    const altWorkspace = path.join(os.tmpdir(), 'pd-test-workspace-alt');
    ensureDir(altWorkspace);
    process.env.PD_WORKSPACE_DIR = validWorkspace;
    process.env.OPENCLAW_WORKSPACE = altWorkspace;
    const result = resolveCanonicalWorkspaceDir();
    expect(result).not.toBeNull();
    expect(result!.source).toBe('pd_env');
    expect(result!.workspaceDir).toBe(path.resolve(validWorkspace));
  });

  it('rejects home directory from PD_WORKSPACE_DIR', () => {
    process.env.PD_WORKSPACE_DIR = homeDir;
    const result = resolveCanonicalWorkspaceDir();
    if (result?.source === 'pd_env') {
      expect.fail('Should not resolve home directory from PD_WORKSPACE_DIR');
    }
  });

  it('rejects empty string from PD_WORKSPACE_DIR', () => {
    process.env.PD_WORKSPACE_DIR = '';
    const result = resolveCanonicalWorkspaceDir();
    if (result?.source === 'pd_env') {
      expect.fail('Should not resolve empty PD_WORKSPACE_DIR');
    }
  });

  it('always returns a result when PD_WORKSPACE_DIR points to a valid dir', () => {
    process.env.PD_WORKSPACE_DIR = validWorkspace;
    const result = resolveCanonicalWorkspaceDir();
    expect(result).not.toBeNull();
    expect(result!.workspaceDir).toBe(path.resolve(validWorkspace));
  });
});

describe('resolveHookWorkspaceDir — PD canonical primary', () => {
  const originalEnv = { ...process.env };
  const logger = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };

  const api = {
    runtime: {
      agent: {
        resolveAgentWorkspaceDir: vi.fn(),
      },
    },
    config: {},
    logger,
  };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.PD_WORKSPACE_DIR;
    delete process.env.OPENCLAW_WORKSPACE;
    vi.clearAllMocks();
    ensureDir(validWorkspace);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('uses PD_WORKSPACE_DIR as primary source regardless of OpenClaw context', () => {
    process.env.PD_WORKSPACE_DIR = validWorkspace;
    const result = resolveHookWorkspaceDir(
      { workspaceDir: '/some/openclaw/path', agentId: 'main' },
      api as any,
      'test',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('pd_env');
      expect(result.workspaceDir).toBe(path.resolve(validWorkspace));
    }
  });

  it('emits consistency warning when PD canonical differs from OpenClaw context', () => {
    const altWorkspace = path.join(os.tmpdir(), 'pd-test-workspace-alt-2');
    ensureDir(altWorkspace);
    process.env.PD_WORKSPACE_DIR = validWorkspace;
    const result = resolveHookWorkspaceDir(
      { workspaceDir: altWorkspace },
      api as any,
      'test',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('pd_env');
      expect(result.workspaceDir).toBe(path.resolve(validWorkspace));
      expect(result.consistencyWarning).toContain('differs from OpenClaw context');
    }
  });

  it('does not emit consistency warning when PD canonical matches OpenClaw context', () => {
    process.env.PD_WORKSPACE_DIR = validWorkspace;
    const result = resolveHookWorkspaceDir(
      { workspaceDir: validWorkspace },
      api as any,
      'test',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.consistencyWarning).toBeUndefined();
    }
  });

  it('falls back to OpenClaw context when no PD explicit config exists', () => {
    const result = resolveHookWorkspaceDir(
      { workspaceDir: validWorkspace },
      api as any,
      'test',
      { canonicalResolver: noCanonical, explicitPdResolver: noCanonical },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('openclaw_context');
      expect(result.workspaceDir).toBe(validWorkspace);
    }
  });

  it('falls back to OpenClaw API when context is also missing', () => {
    api.runtime.agent.resolveAgentWorkspaceDir.mockReturnValue(validWorkspace);
    const result = resolveHookWorkspaceDir(
      {},
      api as any,
      'test',
      { canonicalResolver: noCanonical, explicitPdResolver: noCanonical },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('openclaw_api');
      expect(result.workspaceDir).toBe(validWorkspace);
    }
  });

  it('returns structured failure with reason and nextAction when all sources fail', () => {
    api.runtime.agent.resolveAgentWorkspaceDir.mockReturnValue(homeDir);
    const result = resolveHookWorkspaceDir(
      {},
      api as any,
      'test_hook',
      { canonicalResolver: noCanonical, explicitPdResolver: noCanonical },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('workspace_dir_unresolvable');
      expect(result.nextAction).toContain('PD_WORKSPACE_DIR');
      expect(result.nextAction).toContain('principles-disciple.json');
      expect(result.message).toContain('test_hook');
    }
  });

  it('rejects home directory from OpenClaw context and falls back to API', () => {
    api.runtime.agent.resolveAgentWorkspaceDir.mockReturnValue(validWorkspace);
    const result = resolveHookWorkspaceDir(
      { workspaceDir: homeDir, agentId: 'main' },
      api as any,
      'test',
      { canonicalResolver: noCanonical, explicitPdResolver: noCanonical },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('openclaw_api');
      expect(result.workspaceDir).toBe(validWorkspace);
    }
  });

  it('ctx.workspaceDir takes priority over pd_default when no explicit PD source exists', () => {
    // canonicalResolver returns pd_default, but ctx.workspaceDir is a real workspace
    const pdDefaultResolver = (): CanonicalWorkspaceResult => ({
      workspaceDir: path.join(homeDir, '.openclaw', 'workspace'),
      source: 'pd_default',
    });
    const result = resolveHookWorkspaceDir(
      { workspaceDir: validWorkspace },
      api as any,
      'test',
      { canonicalResolver: pdDefaultResolver, explicitPdResolver: noCanonical },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('openclaw_context');
      expect(result.workspaceDir).toBe(validWorkspace);
    }
  });

  it('returns failure when API throws and no other source works', () => {
    api.runtime.agent.resolveAgentWorkspaceDir.mockImplementation(() => {
      throw new Error('API unavailable');
    });
    const result = resolveHookWorkspaceDir(
      {},
      api as any,
      'test_hook',
      { canonicalResolver: noCanonical, explicitPdResolver: noCanonical },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('workspace_dir_unresolvable');
      expect(result.nextAction).toContain('PD_WORKSPACE_DIR');
    }
  });
});

describe('resolveWorkspaceDirForRuntime — Runtime V2 Resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ensureDir(validWorkspace);
  });

  it('returns normalized workspaceDir when valid', () => {
    const result = resolveWorkspaceDirForRuntime(
      { workspaceDir: validWorkspace },
      undefined,
      'runtime-test',
    );
    expect(result).toBe(path.resolve(validWorkspace));
  });

  it('throws WorkspaceResolutionError when workspaceDir is empty', () => {
    expect(() => resolveWorkspaceDirForRuntime({ workspaceDir: '' }, undefined, 'test'))
      .toThrow(WorkspaceResolutionError);
    
    try {
      resolveWorkspaceDirForRuntime({ workspaceDir: '' }, undefined, 'test');
    } catch (e) {
      expect((e as WorkspaceResolutionError).reason).toBe('workspace_dir_missing');
      expect((e as WorkspaceResolutionError).nextAction).toContain('PD_WORKSPACE_DIR');
    }
  });

  it('throws WorkspaceResolutionError when workspaceDir is undefined', () => {
    expect(() => resolveWorkspaceDirForRuntime({}, undefined, 'test'))
      .toThrow(WorkspaceResolutionError);
  });

  it('throws WorkspaceResolutionError when workspaceDir is home directory', () => {
    expect(() => resolveWorkspaceDirForRuntime({ workspaceDir: homeDir }, undefined, 'test'))
      .toThrow(WorkspaceResolutionError);
    
    try {
      resolveWorkspaceDirForRuntime({ workspaceDir: homeDir }, undefined, 'test');
    } catch (e) {
      expect((e as WorkspaceResolutionError).reason).toBe('workspace_dir_invalid');
    }
  });
});

describe('WorkspaceResolutionError — Error Structure', () => {
  it('has correct name and properties', () => {
    const error = new WorkspaceResolutionError(
      'Test message',
      'test_reason',
      'Test next action',
    );
    expect(error.name).toBe('WorkspaceResolutionError');
    expect(error.message).toBe('Test message');
    expect(error.reason).toBe('test_reason');
    expect(error.nextAction).toBe('Test next action');
  });

  it('toJSON returns structured failure object', () => {
    const error = new WorkspaceResolutionError(
      'Test message',
      'test_reason',
      'Test next action',
    );
    const json = error.toJSON();
    expect(json.ok).toBe(false);
    expect(json.reason).toBe('test_reason');
    expect(json.message).toBe('Test message');
    expect(json.nextAction).toBe('Test next action');
  });
});

describe('Consolidated workspace-resolver helpers (Batch 3 B2)', () => {
  it('normalizeWorkspacePath normalizes POSIX/Windows paths and strips /memory and /docs suffixes', () => {
    expect(normalizeWorkspacePath('/tmp/../tmp/workspace')).toBe('/tmp/workspace');
    expect(normalizeWorkspacePath('/tmp/workspace/memory')).toBe('/tmp/workspace');
    expect(normalizeWorkspacePath('/tmp/workspace/docs')).toBe('/tmp/workspace');
    expect(normalizeWorkspacePath('C:\\Users\\demo\\workspace\\memory')).toBe('C:\\Users\\demo\\workspace');
    expect(normalizeWorkspacePath('C:\\Users\\demo\\workspace\\docs')).toBe('C:\\Users\\demo\\workspace');
  });

  it('setExtensionRoot / getExtensionRoot normalizes valid paths and ignores empty/whitespace', () => {
    setExtensionRoot('/tmp/ext/../ext-root');
    expect(getExtensionRoot()).toBe('/tmp/ext-root');
    setExtensionRoot('   ');
    expect(getExtensionRoot()).toBe('/tmp/ext-root');
    setExtensionRoot('');
    expect(getExtensionRoot()).toBe('/tmp/ext-root');
  });

  it('resolveWorkspaceDirFromApi returns undefined when api is undefined', () => {
    expect(resolveWorkspaceDirFromApi(undefined)).toBeUndefined();
  });

  it('resolveWorkspaceDirFromApi prioritizes official agent API, then config.workspaceDir, and handles missing api.runtime', () => {
    const apiWithAgent = {
      runtime: { agent: { resolveAgentWorkspaceDir: () => '/api/agent/ws' } },
      config: { workspaceDir: '/api/cfg/ws' },
    } as unknown as OpenClawPluginApi;
    expect(resolveWorkspaceDirFromApi(apiWithAgent, 'main')).toBe('/api/agent/ws');

    const apiWithConfigOnly = {
      runtime: {},
      config: { workspaceDir: '  /api/cfg/ws  ' },
    } as unknown as OpenClawPluginApi;
    expect(resolveWorkspaceDirFromApi(apiWithConfigOnly)).toBe('/api/cfg/ws');

    const apiWithoutRuntime = {
      config: { workspaceDir: '/api/cfg/no-runtime-ws' },
    } as unknown as OpenClawPluginApi;
    expect(resolveWorkspaceDirFromApi(apiWithoutRuntime)).toBe('/api/cfg/no-runtime-ws');
  });
});
