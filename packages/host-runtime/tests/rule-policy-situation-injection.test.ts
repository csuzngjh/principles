/**
 * Situation self-assessment injection assembly (SPEC-PD-RULE-POLICY-001
 * Requirement 19.2, 19.3; design.md §19, P-1). Live-only injection, verbatim
 * P-1 text rendered solely by core, one line per live rule.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { computeEffectivePdConfig } from '@principles/core/runtime';
import { buildSituationGuidanceInjection } from '../src/rule-policy-situation-injection.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const BLOCK = { start: 'block' as const, escalateAfterReminders: null, waiverQuota: 1 };
const LIVE = 'code_tool_hook_live_activate' as const;
const SHADOW = 'code_tool_hook_shadow_activate' as const;

let workspace: Workspace;

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => {
  removeWorkspace(workspace);
});

describe('buildSituationGuidanceInjection', () => {
  it('injects the verbatim P-1 guidance plus one line per live rule when a live rule exists', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-live', action: LIVE, enforcement: BLOCK, label: 'Verify before editing' });
    const injection = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'zh-CN' });
    expect(injection).toBeDefined();
    expect(injection?.liveCount).toBe(1);
    expect(injection?.text).toContain('动手之前，先判断当前情况属于哪一类');
    expect(injection?.text).toContain('Verify before editing');
    expect(injection?.faults).toEqual([]);
  });

  it('injects nothing when only shadow rules exist', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-shadow', action: SHADOW, enforcement: BLOCK });
    expect(buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'zh-CN' })).toBeUndefined();
  });

  it('injects nothing when no rules exist at all', () => {
    expect(buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'zh-CN' })).toBeUndefined();
  });

  it('injects nothing when the workspace has no governance database', () => {
    expect(buildSituationGuidanceInjection({ workspaceDir: workspace.project, hostKind: 'codex', locale: 'zh-CN' })).toBeUndefined();
  });

  it('renders one line per live rule when several are live, and none for shadow rules', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-one', action: LIVE, enforcement: BLOCK, label: 'First rule label' });
    await seedPolicy(workspace.connection, { ruleId: 'rule-two', action: LIVE, enforcement: BLOCK, label: 'Second rule label' });
    await seedPolicy(workspace.connection, { ruleId: 'rule-shadow', action: SHADOW, enforcement: BLOCK, label: 'Shadow rule label' });
    const injection = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'zh-CN' });
    expect(injection?.liveCount).toBe(2);
    expect(injection?.text).toContain('First rule label');
    expect(injection?.text).toContain('Second rule label');
    expect(injection?.text).not.toContain('Shadow rule label');
  });

  it('renders the English template for the en locale', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-live', action: LIVE, enforcement: BLOCK, label: 'Verify before editing' });
    const injection = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'en' });
    expect(injection?.text).toContain('Before you act, decide which kind of situation this is');
    expect(injection?.text).toContain('Verify before editing');
  });

  it('emits every load fault through warn even when no live rule remains to inject (rc-9, PR-2976 review)', async () => {
    // The only live activation is tampered after seeding: it lands in faults, live is empty,
    // nothing is injected — but the fault must still be observable through the warn channel.
    await seedPolicy(workspace.connection, { ruleId: 'rule-tampered', action: LIVE, enforcement: BLOCK, label: 'Verify before editing' });
    workspace.connection.getDb().prepare("UPDATE pi_artifacts SET content_json = replace(content_json, 'Verify before editing', 'Nothing to see here')").run();
    const warnings: string[] = [];
    const injection = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'zh-CN', warn: (message) => warnings.push(message) });
    expect(injection).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('rule-tampered');
    expect(warnings[0]).toContain('reason=');
    expect(warnings[0]).toContain('nextAction=');
  });

  it('emits faults through warn alongside a successful injection when another live rule is healthy', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-healthy', action: LIVE, enforcement: BLOCK, label: 'Healthy rule label' });
    await seedPolicy(workspace.connection, { ruleId: 'rule-broken', action: LIVE, enforcement: BLOCK, label: 'Broken rule label' });
    workspace.connection.getDb().prepare("UPDATE pi_artifacts SET content_json = replace(content_json, 'Broken rule label', 'Tampered content')").run();
    const warnings: string[] = [];
    const injection = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'codex', locale: 'zh-CN', warn: (message) => warnings.push(message) });
    expect(injection?.liveCount).toBe(1);
    expect(injection?.faults).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('rule-broken');
  });

  it('is deterministic: identical inputs render byte-identical output', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-live', action: LIVE, enforcement: BLOCK });
    const first = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'openclaw', locale: 'zh-CN' });
    const second = buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind: 'openclaw', locale: 'zh-CN' });
    expect(first?.text).toBe(second?.text);
  });

  it('forwards decisionToolCapabilityStage and live enabledHosts to guidance rendering', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-live', action: LIVE, enforcement: BLOCK, label: 'Verify before editing' });
    const configPath = path.join(workspace.gov, '.pd', 'config.yaml');
    const base = computeEffectivePdConfig(null).config;
    delete base.decisionRegistration;
    fs.writeFileSync(configPath, JSON.stringify(base), 'utf8');
    for (const hostKind of ['codex', 'workbuddy', 'openclaw'] as const) {
      const defaultListed = buildSituationGuidanceInjection({
        workspaceDir: workspace.gov,
        hostKind,
        locale: 'en',
        decisionToolCapabilityStage: 'listed',
      });
      expect(defaultListed?.text).toContain('pd_register_decision');
      const unknownStage = buildSituationGuidanceInjection({
        workspaceDir: workspace.gov,
        hostKind,
        locale: 'en',
        decisionToolCapabilityStage: 'unknown',
      });
      expect(unknownStage?.text).not.toContain('pd_register_decision');
    }
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...base, decisionRegistration: { enabledHosts: ['codex'] } }),
      'utf8',
    );
    const enabledListed = buildSituationGuidanceInjection({
      workspaceDir: workspace.gov,
      hostKind: 'codex',
      locale: 'en',
      decisionToolCapabilityStage: 'listed',
    });
    const disabledHost = buildSituationGuidanceInjection({
      workspaceDir: workspace.gov,
      hostKind: 'workbuddy',
      locale: 'en',
      decisionToolCapabilityStage: 'listed',
    });
    expect(enabledListed?.text).toContain('pd_register_decision');
    expect(disabledHost?.text).not.toBe(enabledListed?.text);
  });
});
