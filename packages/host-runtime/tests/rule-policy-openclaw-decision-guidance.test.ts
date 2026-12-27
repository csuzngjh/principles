import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { buildSituationGuidanceInjection } from '../src/rule-policy-situation-injection.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const LIVE = 'code_tool_hook_live_activate' as const;
const SHADOW = 'code_tool_hook_shadow_activate' as const;
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const CONDITIONAL = '若当前工具列表有决策登记工具';
let workspace: Workspace;

beforeEach(() => { workspace = createWorkspace(); });
afterEach(() => { removeWorkspace(workspace); });

function writeConfig(enabled: boolean, consent: boolean): void {
  const config = getDefaultPdConfig();
  config.decisionRegistration = { enabledHosts: enabled ? ['openclaw'] : [] };
  config.features.host_identity_minimal_metadata.enabled = consent;
  fs.writeFileSync(path.join(workspace.gov, '.pd', 'config.yaml'), JSON.stringify(config));
}

const inject = (hostKind: 'openclaw' | 'codex' | 'workbuddy' = 'openclaw', decisionToolCapabilityStage: 'unknown' | 'unavailable' = 'unknown') =>
  buildSituationGuidanceInjection({ workspaceDir: workspace.gov, hostKind, locale: 'zh-CN', decisionToolCapabilityStage });

describe('OpenClaw conditional decision registration guidance', () => {
  it('uses the real live rule and existing consent; respects opt-out, revocation and unavailable tools', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-live', action: LIVE, enforcement: REMIND });
    writeConfig(true, true);
    const guidance = inject();
    expect(guidance?.liveCount).toBe(1);
    expect(guidance?.text).toContain(CONDITIONAL);
    expect(guidance?.text).toContain('例行任务无需登记');
    expect(guidance?.text).not.toContain('pd_register_decision');
    expect(inject('openclaw', 'unavailable')?.text).not.toContain(CONDITIONAL);

    writeConfig(false, true);
    expect(inject()?.text).not.toContain(CONDITIONAL);
    writeConfig(true, false);
    expect(inject()?.text).not.toContain(CONDITIONAL);
    fs.writeFileSync(path.join(workspace.gov, '.pd', 'config.yaml'), ':::INVALID_YAML[[[');
    expect(inject()?.text).not.toContain(CONDITIONAL);
  });

  it('does not inject when no eligible live rule or bound database exists', async () => {
    writeConfig(true, true);
    expect(inject()).toBeUndefined();
    await seedPolicy(workspace.connection, { ruleId: 'rule-shadow', action: SHADOW, enforcement: REMIND });
    expect(inject()).toBeUndefined();
    expect(buildSituationGuidanceInjection({
      workspaceDir: workspace.project, hostKind: 'openclaw', locale: 'zh-CN', decisionToolCapabilityStage: 'unknown',
    })).toBeUndefined();
  });
});
