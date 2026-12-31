// One machine-scoped *service identity*, never a host's flags, context or ledger.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolvePdHome } from '@principles/install-layout';
import { getDefaultPdConfig, validatePdConfig, type PdConfig } from '@principles/core/runtime';
import { atomicWriteFileSync } from './atomic-write-file.js';

type Section = NonNullable<PdConfig['adaptiveActivation']>;
type Env = Readonly<Record<string, string | undefined>>;
export type DecisionService = Omit<Section, 'timing' | 'sendPrincipleContext' | 'replaceableActivationIds'>;
export type SharedDecisionModel =
  | { state: 'unselected' | 'invalid' }
  | { state: 'selected'; service: DecisionService };

export function decisionServiceOf(section: Section): DecisionService {
  // Fixed shape, no untrusted extras (especially no key values or workspace policies).
  const { model, catalogProvider, endpoint, apiKeyEnv, provider, responseModels } = section;
  return {
    model, ...(catalogProvider && { catalogProvider }), ...(endpoint && { endpoint }),
    ...(apiKeyEnv && { apiKeyEnv }), ...(provider && { provider }), ...(responseModels && { responseModels: [...new Set(responseModels)].sort() })
  };
}

export function decisionServiceId(service: DecisionService): string {
  return createHash('sha256').update(JSON.stringify(decisionServiceOf(service))).digest('hex');
}

function selectionPath(env: Env): string {
  const home = resolvePdHome({ env });
  if (!home.ok) throw new Error('pd_home_unavailable');
  return path.join(home.pdHome, 'decision-model.json');
}

function checked(raw: unknown): DecisionService {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['model', 'catalogProvider', 'endpoint', 'apiKeyEnv', 'provider', 'responseModels'].includes(key))) {
    throw new Error('invalid_decision_service');
  }
  const valid = validatePdConfig({ ...getDefaultPdConfig(), adaptiveActivation: raw });
  if (!valid.ok || !valid.value.adaptiveActivation) throw new Error('invalid_decision_service');
  const service = decisionServiceOf(valid.value.adaptiveActivation);
  if (service.apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(service.apiKeyEnv)) throw new Error('invalid_credential_reference');
  if (service.endpoint) {
    const url = new URL(service.endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('invalid_service_url');
  }
  return service;
}

export function readSharedDecisionModel(env: Env = process.env): SharedDecisionModel {
  try {
    const file = selectionPath(env);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'unselected' };
      throw error;
    }
    if (!stat.isFile() || stat.size > 16384) return { state: 'invalid' };
    return { state: 'selected', service: checked(JSON.parse(fs.readFileSync(file, 'utf8'))) };
  } catch { return { state: 'invalid' }; }
}

export function saveSharedDecisionModel(service: DecisionService, env: Env = process.env): void {
  const value = checked(service);
  const file = selectionPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 });
}

// Workspace consent is not a transferable invitation to send extra context
// to a new endpoint/upstream. A model change never imports another host's consent.
export function bindSharedDecisionModel(config: PdConfig, shared: SharedDecisionModel): PdConfig {
  if (shared.state !== 'selected') return config;
  const old = config.adaptiveActivation;
  const target = shared.service;
  const sameTarget = !!old && decisionServiceId(old) === decisionServiceId(target);
  return {
    ...config, adaptiveActivation: {
      ...target, ...(old?.timing && { timing: old.timing }),
      ...(old?.replaceableActivationIds && { replaceableActivationIds: old.replaceableActivationIds }),
      ...(old?.sendPrincipleContext === true && sameTarget && { sendPrincipleContext: true })
    }
  };
}

// A hook must use one selection for task-memory binding, admission and transport,
// even if another process changes Settings in the middle of that hook.
const snapshots = new WeakMap<PdConfig, SharedDecisionModel>();

export function snapshotDecisionConfig(config: PdConfig, env: Env = process.env): PdConfig {
  const shared = readSharedDecisionModel(env);
  const bound = bindSharedDecisionModel(config, shared);
  snapshots.set(bound, shared);
  return bound;
}

export function decisionSnapshotFor(config: PdConfig, env: Env): SharedDecisionModel {
  return snapshots.get(config) ?? readSharedDecisionModel(env);
}
