import { describe, expect, it } from 'vitest';
import { buildToolSemanticRegistry } from '@principles/core/runtime';
import { assessRulePolicyProductionRoute } from '../src/rule-policy-production-route.js';

const registry = (() => {
  const built = buildToolSemanticRegistry([
    { rawToolName: 'write', canonicalKind: 'write' },
    { rawToolName: 'exec', canonicalKind: 'execute' },
  ]);
  if (!built.ok) throw new Error(built.errors.join('; '));
  return built.registry;
})();

describe('assessRulePolicyProductionRoute', () => {
  it('admits an evaluable write action with a proven target', () => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'write',
      params: { file_path: '/project/src/a.ts', content: 'x' },
      projectDir: '/project',
      toolSemantics: registry,
    });
    expect(route.admitted).toBe(true);
    expect(route.reason).toBe('admitted');
    expect(route.canonicalKind).toBe('write');
    expect(route.actionTargetPresent).toBe(true);
    expect(route.action?.normalizedPath).toBe('src/a.ts');
  });

  it('passes an explicit platform through for cross-platform golden replay path keys', () => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'write',
      params: { file_path: 'D:\\project\\src\\a.ts', content: 'x' },
      projectDir: 'D:\\project',
      toolSemantics: registry,
      platform: 'win32',
    });
    expect(route.admitted).toBe(true);
    expect(route.action?.normalizedPath).toBe('src/a.ts');
  });

  it('preserves the current write-specific synthetic target behavior instead of pretending it is pathless', () => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'write',
      params: {},
      projectDir: '/project',
      toolSemantics: registry,
    });
    expect(route.admitted).toBe(true);
    expect(route.reason).toBe('admitted');
    expect(route.action?.normalizedPath).toBe('<tool:write>');
    expect(route.action?.targetEvidence).toBe('synthetic_tool_label');
  });

  it('rejects a pathless execute action after action construction', () => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'exec',
      params: {},
      projectDir: '/project',
      toolSemantics: registry,
    });
    expect(route.admitted).toBe(false);
    expect(route.reason).toBe('action_target_missing');
    expect(route.ruleHostEvaluableKind).toBe(true);
    expect(route.actionTargetPresent).toBe(false);
    expect(route.action).toBeUndefined();
  });

  it('rejects a non-evaluable kind before claiming anything about action targets', () => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'message',
      params: {},
      projectDir: '/project',
      toolSemantics: registry,
    });
    expect(route.admitted).toBe(false);
    expect(route.reason).toBe('canonical_kind_not_evaluable');
    expect(route.canonicalKind).toBe('other');
    expect(route.ruleHostEvaluableKind).toBe(false);
    expect(route.actionTargetPresent).toBeNull();
    expect(route.action).toBeUndefined();
  });
});
