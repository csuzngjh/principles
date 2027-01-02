import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DesignGateFact, RuleContextV2, ToolSemanticRegistry } from '@principles/core/runtime';
import { createWorkspaceRuleContextProvider } from '../src/workspace-rule-context-provider.js';

const MOCK_SEMANTICS: ToolSemanticRegistry = {
  resolve: () => 'write',
  resolveWritePayloadFormat: () => 'none',
  extractTargetPath: () => null,
  extractTargetPaths: () => [],
  isWriteTool: () => true,
  isReadTool: () => false,
} as unknown as ToolSemanticRegistry;

const MOCK_DESIGN_GATE: DesignGateFact = {
  version: 1,
  sourceRef: null,
  revision: null,
  requiresApproval: true,
  taskRef: null,
  specDigest: null,
  scopeRef: null,
  decisionTaskRef: null,
  decisionSpecDigest: null,
  decisionScopeRef: null,
  resolution: 'unknown',
  revoked: false,
  invalidationReason: 'declaration_unavailable',
};

function makeRequest(overrides: Partial<Parameters<ReturnType<typeof createWorkspaceRuleContextProvider>>[0]> = {}) {
  return {
    workspaceDir: path.resolve('/tmp/ws'),
    sessionId: 'sess-1',
    toolName: 'Write',
    targetPath: 'src/app.ts',
    rawPayload: { toolInput: { toolName: 'Write', params: { file_path: 'src/app.ts' } } },
    ...overrides,
  };
}

describe('workspace-rule-context-provider', () => {
  it('fails fast with session_id_invalid before invoking resolveDesignGate', () => {
    let called = false;
    const provider = createWorkspaceRuleContextProvider({
      hostKind: 'codex',
      workspaceDir: path.resolve('/tmp/ws'),
      projectDir: path.resolve('/tmp/proj'),
      requireProjectDirBeforePreToolCheck: false,
      enabled: true,
      cutoffAt: new Date('2027-01-01T00:00:00.000Z'),
      currentCallId: 'call-1',
      toolSemantics: MOCK_SEMANTICS,
      requireHostAttribution: false,
      resolveDesignGate() {
        called = true;
        return undefined;
      },
    });
    const ctx = provider(makeRequest({ sessionId: '   ' })) as RuleContextV2;
    expect(ctx.history.status).toBe('unavailable');
    expect(ctx.history.unavailableReason).toBe('session_id_invalid');
    expect(called).toBe(false);
  });

  it('preserves designGate fact when disabled (degraded path)', () => {
    const provider = createWorkspaceRuleContextProvider({
      hostKind: 'codex',
      workspaceDir: path.resolve('/tmp/ws'),
      projectDir: path.resolve('/tmp/proj'),
      requireProjectDirBeforePreToolCheck: false,
      enabled: false,
      cutoffAt: new Date('2027-01-01T00:00:00.000Z'),
      currentCallId: 'call-1',
      toolSemantics: MOCK_SEMANTICS,
      requireHostAttribution: false,
      resolveDesignGate: () => MOCK_DESIGN_GATE,
    });
    const ctx = provider(makeRequest()) as RuleContextV2;
    expect(ctx.history.unavailableReason).toBe('codex_rule_context_disabled');
    expect(ctx.facts.designGate).toEqual(MOCK_DESIGN_GATE);
  });

  it('preserves designGate fact on workspace_scope_mismatch', () => {
    const provider = createWorkspaceRuleContextProvider({
      hostKind: 'codex',
      workspaceDir: path.resolve('/tmp/ws'),
      projectDir: path.resolve('/tmp/proj'),
      requireProjectDirBeforePreToolCheck: false,
      enabled: true,
      cutoffAt: new Date('2027-01-01T00:00:00.000Z'),
      currentCallId: 'call-1',
      toolSemantics: MOCK_SEMANTICS,
      requireHostAttribution: false,
      resolveDesignGate: () => MOCK_DESIGN_GATE,
    });
    const ctx = provider(makeRequest({ workspaceDir: path.resolve('/tmp/other-ws') })) as RuleContextV2;
    expect(ctx.history.unavailableReason).toBe('workspace_scope_mismatch');
    expect(ctx.facts.designGate).toEqual(MOCK_DESIGN_GATE);
  });

  it('returns codex_pre_tool_scope_mismatch when projectDir is missing on Codex', () => {
    const provider = createWorkspaceRuleContextProvider({
      hostKind: 'codex',
      workspaceDir: path.resolve('/tmp/ws'),
      projectDir: undefined,
      requireProjectDirBeforePreToolCheck: false,
      enabled: true,
      cutoffAt: new Date('2027-01-01T00:00:00.000Z'),
      currentCallId: 'call-1',
      toolSemantics: MOCK_SEMANTICS,
      requireHostAttribution: false,
    });
    const ctx = provider(makeRequest()) as RuleContextV2;
    expect(ctx.history.unavailableReason).toBe('codex_pre_tool_scope_mismatch');
  });

  it('returns workbuddy_project_scope_unavailable when projectDir is absent and required before pre-tool check', () => {
    const provider = createWorkspaceRuleContextProvider({
      hostKind: 'workbuddy',
      workspaceDir: path.resolve('/tmp/ws'),
      projectDir: undefined,
      requireProjectDirBeforePreToolCheck: true,
      enabled: true,
      cutoffAt: new Date('2027-01-01T00:00:00.000Z'),
      currentCallId: 'call-1',
      toolSemantics: MOCK_SEMANTICS,
      requireHostAttribution: true,
    });
    const ctx = provider(makeRequest()) as RuleContextV2;
    expect(ctx.history.unavailableReason).toBe('workbuddy_project_scope_unavailable');
  });

  it('returns history_cutoff_invalid when cutoffAt is an invalid Date', () => {
    const provider = createWorkspaceRuleContextProvider({
      hostKind: 'workbuddy',
      workspaceDir: path.resolve('/tmp/ws'),
      projectDir: path.resolve('/tmp/proj'),
      requireProjectDirBeforePreToolCheck: true,
      enabled: true,
      cutoffAt: new Date('invalid'),
      currentCallId: 'call-1',
      toolSemantics: MOCK_SEMANTICS,
      requireHostAttribution: true,
    });
    const ctx = provider(makeRequest()) as RuleContextV2;
    expect(ctx.history.unavailableReason).toBe('history_cutoff_invalid');
  });
});
