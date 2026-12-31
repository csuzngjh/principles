import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { resolvePdHome } from '@principles/install-layout';
import { loadPdConfigForPlugin } from '../src/pd-config.js';
import { resolveAdaptiveSelectionModel } from '../src/adaptive-priority-provider.js';
import { decisionServiceId, readSharedDecisionModel, saveSharedDecisionModel } from '../src/shared-decision-model.js';

const service = { model: 'same:free', endpoint: 'https://decision.test/decisions', apiKeyEnv: 'FAKE_DECISION_KEY', provider: 'one', responseModels: ['v2', 'v1'] };
let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-decision-model-'));
  env = { PD_EXPERIMENT_ROOT: root, FAKE_DECISION_KEY: 'synthetic-no-network' };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('machine-selected Decisions service', () => {
  it('takes a single immutable service snapshot per turn, binds context consent to the full identity and keeps timing local', () => {
    const config = getDefaultPdConfig();
    config.adaptiveActivation = { ...service, timing: 'sync', sendPrincipleContext: true };
    const flag = 'host.codex.adaptive_activation';
    config.features[flag].enabled = true;
    const ws = path.join(root, 'workspace');
    fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.pd', 'config.yaml'), JSON.stringify(config));
    saveSharedDecisionModel(service, env);
    const first = loadPdConfigForPlugin(ws, env).effective.config;
    saveSharedDecisionModel({ ...service, provider: 'two' }, env);
    const next = loadPdConfigForPlugin(ws, env).effective.config;
    expect(resolveAdaptiveSelectionModel(first, env, flag)).toMatchObject({ ok: true, model: { provider: 'one' }, sendPrincipleContext: true });
    expect(resolveAdaptiveSelectionModel(next, env, flag)).toMatchObject({ ok: true, model: { provider: 'two' }, sendPrincipleContext: false });
    expect(next.adaptiveActivation?.timing).toBe('sync');
    expect(decisionServiceId({ ...service, responseModels: ['v1', 'v2'] })).toBe(decisionServiceId(service));
    for (const change of [{ apiKeyEnv: 'OTHER_KEY' }, { endpoint: 'https://second.test/decisions' }, { model: 'second:free' }, { responseModels: ['v1'] }]) {
      saveSharedDecisionModel({ ...service, ...change }, env);
      expect(loadPdConfigForPlugin(ws, env).effective.config.adaptiveActivation?.sendPrincipleContext).not.toBe(true);
    }
  });
  it('cannot select a second remote on missing credentials or malformed selection; never writes workspace policies/secrets', () => {
    const config = getDefaultPdConfig();
    const flag = 'host.workbuddy.adaptive_activation';
    config.features[flag].enabled = true;
    config.adaptiveActivation = { ...service, model: 'workspace-fallback', apiKeyEnv: 'OTHER_KEY' };
    const legacyEnv = { PD_EXPERIMENT_ROOT: root, OTHER_KEY: 'other-synthetic' };
    expect(readSharedDecisionModel(env)).toEqual({ state: 'unselected' });
    saveSharedDecisionModel(service, env);
    expect(resolveAdaptiveSelectionModel(config, legacyEnv, flag)).toMatchObject({ ok: false, readiness: 'needs_setup' });
    const home = resolvePdHome({ env });
    if (!home.ok) throw new Error('invalid test home');
    const file = path.join(home.pdHome, 'decision-model.json');
    const saved = fs.readFileSync(file, 'utf8');
    expect(Object.keys(JSON.parse(saved)).sort()).toEqual(Object.keys(service).sort());
    expect(saved).not.toContain('synthetic-no-network');
    fs.writeFileSync(file, '{}');
    expect(readSharedDecisionModel(env)).toEqual({ state: 'invalid' });
    expect(resolveAdaptiveSelectionModel(config, legacyEnv, flag)).toMatchObject({ ok: false, readiness: 'needs_setup' });
  });
});
