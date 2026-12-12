import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { computeEffectivePdConfig } from '@principles/core/runtime';
import { updateRuntimeProfile } from '../../src/server/config/pd-config-store.js';

let workspaceDir = '';
beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-profile-output-path-roundtrip-'));
  const config = computeEffectivePdConfig(null).config as unknown as Record<string, unknown>;
  const profiles = { ...(config.runtimeProfiles as Record<string, unknown>) };
  profiles['pd.output-path'] = {
    type: 'pi-ai', provider: 'zai', model: 'glm-5.3-flash', apiKeyEnv: 'ZAI_API_KEY',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', outputPathStrategy: 'json_mode_first',
  };
  config.runtimeProfiles = profiles;
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), yaml.dump(config), 'utf8');
});
afterEach(() => { try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* best effort */ } });

describe('runtime profile outputPathStrategy config roundtrip', () => {
  it('survives an unrelated Console config update and reads back unchanged', () => {
    const updated = updateRuntimeProfile(workspaceDir, 'pd.output-path', { timeoutMs: 600000 });
    if (!updated.ok) throw new Error(JSON.stringify(updated));
    expect(updated.profile).toMatchObject({ outputPathStrategy: 'json_mode_first' });
    const raw = yaml.load(fs.readFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), 'utf8'));
    expect(raw).toBeTypeOf('object');
    const profiles = (raw as { runtimeProfiles: Record<string, Record<string, unknown>> }).runtimeProfiles;
    expect(profiles['pd.output-path']?.outputPathStrategy).toBe('json_mode_first');
    expect(profiles['pd.output-path']?.timeoutMs).toBe(600000);
  });
});
