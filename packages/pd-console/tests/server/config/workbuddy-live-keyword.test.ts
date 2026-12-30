/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.2 / M1 — the ONE write behind
 * 「开启实时识别」. It rides the generic registered-flag PATCH; what is
 * special is its pairing and its blast radius:
 *  - an enable of workbuddy_live_keyword_pain is REFUSED while host.workbuddy
 *    is off (the Adaptive entry's precedent) — an inert "success" would show
 *    a live capability the runtime's one predicate then refuses;
 *  - the write touches ONLY this flag (source: owner, category preserved) and
 *    survives an installer run (pinned on the installer side);
 *  - and the actual switch is ONE predicate, `isWorkbuddyLiveKeywordPainActive`,
 *    for every {flag absent, true, false} × {host on, off} combination.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig, computeFeatureFlagsFromConfig } from '@principles/core/runtime';
import { isWorkbuddyLiveKeywordPainActive } from '@principles/host-runtime';
import { loadPdConfig, updateFeatureFlag } from '../../../src/server/config/pd-config-store.js';

const workspaces: string[] = [];
afterEach(() => {
  for (const dir of workspaces.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** keywordEnabled=null leaves the flag ABSENT from the config file. */
function makeWorkspace(hostEnabled: boolean, keywordEnabled: boolean | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-wb-live-'));
  workspaces.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig() as Record<string, { features: Record<string, { enabled: boolean; category?: string }> }>;
  config.features['host.workbuddy'] = { ...config.features['host.workbuddy'], enabled: hostEnabled };
  if (keywordEnabled === null) delete config.features['workbuddy_live_keyword_pain'];
  else config.features['workbuddy_live_keyword_pain'] = { ...config.features['workbuddy_live_keyword_pain'], enabled: keywordEnabled };
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), yaml.dump(config), 'utf8');
  return root;
}

const configBytes = (root: string): string => fs.readFileSync(path.join(root, '.pd', 'config.yaml'), 'utf8');
const resolvedActive = (root: string): boolean => {
  const loaded = loadPdConfig(root);
  if (!loaded.ok) throw new Error('config failed to load');
  return isWorkbuddyLiveKeywordPainActive(computeFeatureFlagsFromConfig(loaded.effective).flags);
};

describe('updateFeatureFlag — workbuddy_live_keyword_pain (§3.2 开启实时识别)', () => {
  it('enables the flag for THIS workspace, touching only that flag, and the runtime predicate sees it', () => {
    const root = makeWorkspace(true, false);
    const before = yaml.load(configBytes(root)) as { features: Record<string, unknown> };
    const result = updateFeatureFlag(root, 'workbuddy_live_keyword_pain', true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.enabled).toBe(true);
    const after = yaml.load(configBytes(root)) as { features: Record<string, { enabled?: boolean; source?: string; category?: string }> };
    expect(after.features['workbuddy_live_keyword_pain']).toMatchObject({ enabled: true, source: 'owner' });
    // Everything else the config held is unchanged.
    for (const [key, value] of Object.entries(before.features)) {
      if (key === 'workbuddy_live_keyword_pain') continue;
      expect(after.features[key], `features.${key} must be untouched`).toEqual(value);
    }
    expect(resolvedActive(root)).toBe(true);
  });

  it('REFUSES an enable while host.workbuddy is off — the file is not touched, the reason names the host gate', () => {
    const root = makeWorkspace(false, false);
    const before = configBytes(root);
    const result = updateFeatureFlag(root, 'workbuddy_live_keyword_pain', true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.statusCode).toBe(409);
    expect(result.error).toBe('workbuddy_host_disabled');
    expect(result.message).toContain('WorkBuddy integration is disabled');
    expect(configBytes(root)).toBe(before);
    expect(resolvedActive(root)).toBe(false);
  });

  it('a disable is allowed whatever the host gate says (turning recognition off is always safe)', () => {
    const root = makeWorkspace(false, true);
    const result = updateFeatureFlag(root, 'workbuddy_live_keyword_pain', false);
    expect(result.ok).toBe(true);
    expect(resolvedActive(root)).toBe(false);
  });
});

describe('the actual WorkBuddy switch — one predicate for every state (M1)', () => {
  it.each([
    ['host on, keyword absent (registry default ON)', true, null, true],
    ['host on, keyword true', true, true, true],
    ['host on, keyword false (installed default)', true, false, false],
    ['host off, keyword absent', false, null, false],
    ['host off, keyword true (explicit Owner choice, inert until the host is on)', false, true, false],
    ['host off, keyword false', false, false, false],
  ] as const)('%s → active=%s', (_name, hostEnabled, keywordEnabled, expected) => {
    const root = makeWorkspace(hostEnabled, keywordEnabled);
    expect(resolvedActive(root)).toBe(expected);
  });
});
