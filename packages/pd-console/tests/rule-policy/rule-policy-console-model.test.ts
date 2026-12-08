import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RulePolicyConsoleModel } from '../../src/server/models/RulePolicyConsoleModel.js';
import type { OwnerPromotionActor } from '@principles/core/runtime';

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-policy-console-'));
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  const yaml = [
    'version: 1',
    'workspace:',
    `  default: ${dir.replace(/\\/g, '/')}`,
    '  strictness: medium',
    'runtimeProfiles:',
    '  openclaw.default:',
    '    type: openclaw',
    '    source: default',
    'internalAgents:',
    '  defaultRuntime: openclaw.default',
    '  agents:',
    '    diagnostician:',
    '      enabled: true',
    '    dreamer:',
    '      enabled: true',
    '    scribe:',
    '      enabled: true',
    'features: {}',
    '',
  ].join('\n');
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml, 'utf8');
  return dir;
}
const owner: OwnerPromotionActor = { principal: { kind: 'configured_owner', ownerId: 'owner-test' }, authentication: { method: 'local_owner_session', credentialId: 'cred-test' } };

describe('RulePolicyConsoleModel strictness', () => {
  it('refuses writes without the configured Owner identity', () => {
    const result = new RulePolicyConsoleModel(workspace(), null).updateStrictness('strict');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('owner_authentication_required');
  });
  it('writes workspace.strictness through config validation and confirms the persisted value', () => {
    const dir = workspace();
    const result = new RulePolicyConsoleModel(dir, owner).updateStrictness('strict');
    expect(result.ok).toBe(true);
    expect(readFileSync(path.join(dir, '.pd', 'config.yaml'), 'utf8')).toContain('strictness: strict');
  });
  it('rejects values outside the existing strictness key contract', () => {
    const result = new RulePolicyConsoleModel(workspace(), owner).updateStrictness('maximum');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('strictness_invalid');
  });
  it('does not treat break-glass as authority for rule governance writes', () => {
    const breakGlass: OwnerPromotionActor = { principal: { kind: 'break_glass', reason: 'emergency' }, authentication: { method: 'local_break_glass' } };
    const result = new RulePolicyConsoleModel(workspace(), breakGlass).updateStrictness('strict');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('owner_authentication_required');
  });
});

describe('RulePolicyConsoleModel mutation authorization and honest strictness state', () => {
  it('refuses every governance write without the configured Owner identity', async () => {
    const model = new RulePolicyConsoleModel(workspace(), null);
    expect(model.labelDecision({ decisionId: 'decision-1', label: 'correct_block' }).ok).toBe(false);
    expect(model.labelMissed({ sessionId: 's', toolCallId: 1, artifactId: 'a' }).ok).toBe(false);
    expect((await model.approveChallenger({ activationId: 'a', note: 'n', enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } })).ok).toBe(false);
    expect((await model.rejectChallenger({ activationId: 'a', reason: 'r' })).ok).toBe(false);
    expect((await model.rollback({ targetArtifactId: 't', currentArtifactId: 'c', note: 'n', enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } })).ok).toBe(false);
  });

  it('surfaces malformed config as unavailable instead of pretending medium is evidence', () => {
    const dir = workspace();
    writeFileSync(path.join(dir, '.pd', 'config.yaml'), 'version: [\n', 'utf8');
    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    expect(overview.strictness.status).toBe('unavailable');
    expect(overview.strictness.unavailableReason).toBeTruthy();
  });

  it('reports missing state.db in overview instead of rendering zero metrics', () => {
    const overview = new RulePolicyConsoleModel(workspace(), owner).getOverview();
    expect(overview.lineages).toEqual([]);
    expect(overview.unavailable.some((item) => item.area === 'policy activations')).toBe(true);
  });
});
