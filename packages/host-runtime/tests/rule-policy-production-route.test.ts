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

  it('classifies the captured OpenClaw Code Mode single modes-write wrapper as the write it performs', () => {
    const code = `const payload = { version: 1, situation: { class: "substantial", reason: "gate intercepted command execution" }, mode: "execute-after-write check", acts: { investigate: { findings: [], existing: [], affected: [] }, verify: { checks: [], gaps: [], customAnswers: { method_check: "checked" } } } };
const w = await write({ path: ".principles/modes/execute-after-write-check-pd-post3.json", content: JSON.stringify(payload, null, 2) });
return json({ write: w });`;
    const route = assessRulePolicyProductionRoute({
      toolName: 'exec',
      params: { awaitResults: true, code, title: 'Write modes evidence JSON only' },
      projectDir: '/project',
      toolSemantics: registry,
      hostKind: 'openclaw',
      platform: 'linux',
    });
    expect(route.admitted).toBe(true);
    expect(route.canonicalKind).toBe('write');
    expect(route.action?.canonicalKind).toBe('write');
    expect(route.action?.normalizedPath).toBe('.principles/modes/execute-after-write-check-pd-post3.json');
    expect(route.action?.targetPaths).toEqual(['.principles/modes/execute-after-write-check-pd-post3.json']);
  });


  it('also classifies a single literal waiver-reason-file write under .principles/modes', () => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'exec',
      params: { code: 'const w = await write({ path: ".principles/modes/waive-rule.txt", content: "reason text" }); return json({ write: w });' },
      projectDir: '/project',
      toolSemantics: registry,
      hostKind: 'openclaw',
      platform: 'linux',
    });
    expect(route.admitted).toBe(true);
    expect(route.canonicalKind).toBe('write');
    expect(route.action?.targetPaths).toEqual(['.principles/modes/waive-rule.txt']);
  });

  it.each([
    ['nested exec', 'const w = await write({ path: ".principles/modes/a.json", content: "x" }); await exec({ command: "echo x" }); return json({ write: w });'],
    ['two writes', 'await write({ path: ".principles/modes/a.json", content: "x" }); await write({ path: ".principles/modes/b.json", content: "x" });'],
    ['outside modes', 'await write({ path: "docs/a.json", content: "x" });'],
    ['parent escape', 'await write({ path: ".principles/modes/../a.json", content: "x" });'],
    ['absolute path', 'await write({ path: "/outside/.principles/modes/a.json", content: "x" });'],
    ['dynamic path', 'const p = ".principles/modes/a.json"; await write({ path: p, content: "x" });'],
    ['shell-shaped text', 'await write({ path: ".principles/modes/a.json", content: "x" }); console.log("a | b > c");'],
    ['member access outside JSON.stringify', 'const x = process.env; await write({ path: ".principles/modes/a.json", content: "x" }); return json({ write: x });'],
    ['helper shadowing', 'const write = json; await write({ path: ".principles/modes/a.json", content: "x" });'],
    ['arrow function', 'const f = () => "x"; await write({ path: ".principles/modes/a.json", content: f() });'],
    ['template interpolation', 'const x = "x"; await write({ path: ".principles/modes/a.json", content: `${x}` });'],
  ])('does not reclassify an unsafe or unproven Code Mode wrapper: %s', (_name, code) => {
    const route = assessRulePolicyProductionRoute({
      toolName: 'exec',
      params: { code },
      projectDir: '/project',
      toolSemantics: registry,
      hostKind: 'openclaw',
      platform: 'linux',
    });
    expect(route.canonicalKind).toBe('execute');
    expect(route.action?.canonicalKind ?? 'execute').toBe('execute');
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
