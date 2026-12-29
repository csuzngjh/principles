/**
 * Client for GET /api/ingestion/chain (SPEC §7.1 — the per-host 16-stage
 * expandable pipeline chain).
 *
 * The validator is structural and strict: the fixed schemaVersion, the
 * three-host roster, ALL 16 stages in SPEC order per host, and a state from
 * the five-value vocabulary on every stage. A payload that cannot prove those
 * is rejected (ApiResponse error envelope) rather than rendered as a
 * plausible-looking healthy chain.
 */
import { request } from './api-client.js';
import type { ApiResponse } from '../types.js';
import type { HostChainHealthView, HostChainStage, HostChainStageState } from '../shared/host-chain-contract.js';
import { HOST_CHAIN_HOSTS, HOST_CHAIN_STAGE_IDS } from '../shared/host-chain-contract.js';

const STATES: readonly HostChainStageState[] = ['observed', 'not_found', 'not_collected', 'unreadable', 'absent'];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseStage(v: unknown, index: number): HostChainStage | null {
  if (!isObject(v)) return null;
  const expectedId = HOST_CHAIN_STAGE_IDS[index];
  if (expectedId === undefined || v.id !== expectedId) return null;
  const id = expectedId;
  if (typeof v.state !== 'string' || !(STATES as readonly string[]).includes(v.state)) return null;
  if (typeof v.blocking !== 'boolean') return null;
  if (v.scope !== 'host' && v.scope !== 'workspace') return null;
  if (v.lastSuccessAt !== null && typeof v.lastSuccessAt !== 'string') return null;
  if (v.evidenceRef !== null && typeof v.evidenceRef !== 'string') return null;
  for (const key of ['reasonCode', 'nextActionCode', 'unverifiedHint'] as const) {
    if (v[key] !== undefined && typeof v[key] !== 'string') return null;
  }
  return {
    id,
    state: v.state as HostChainStageState,
    lastSuccessAt: v.lastSuccessAt === undefined ? null : v.lastSuccessAt,
    evidenceRef: v.evidenceRef === undefined ? null : v.evidenceRef,
    ...(typeof v.reasonCode === 'string' ? { reasonCode: v.reasonCode } : {}),
    ...(typeof v.nextActionCode === 'string' ? { nextActionCode: v.nextActionCode } : {}),
    ...(typeof v.unverifiedHint === 'string' ? { unverifiedHint: v.unverifiedHint } : {}),
    scope: v.scope,
    blocking: v.blocking,
  };
}

export function parseHostChainView(v: unknown): HostChainHealthView | null {
  if (!isObject(v)) return null;
  if (v.schemaVersion !== 'pd.hostChain.v1') return null;
  if (typeof v.generatedAt !== 'string') return null;
  if (!isObject(v.chains)) return null;
  const chains: Record<string, unknown> = {};
  for (const host of HOST_CHAIN_HOSTS) {
    const chain = v.chains[host];
    if (!isObject(chain) || chain.hostKind !== host || !Array.isArray(chain.stages)) return null;
    if (chain.stages.length !== HOST_CHAIN_STAGE_IDS.length) return null;
    const stages: HostChainStage[] = [];
    for (let index = 0; index < chain.stages.length; index += 1) {
      const parsed = parseStage(chain.stages[index], index);
      if (parsed === null) return null;
      stages.push(parsed);
    }
    if (chain.firstBreakpoint !== null && typeof chain.firstBreakpoint !== 'number') return null;
    const firstBreakpoint = chain.firstBreakpoint === null || typeof chain.firstBreakpoint === 'number' ? chain.firstBreakpoint : null;
    chains[host] = { hostKind: host, stages, firstBreakpoint };
  }
  return { schemaVersion: 'pd.hostChain.v1', generatedAt: v.generatedAt, chains: chains as never };
}

export function fetchHostChain(): Promise<ApiResponse<HostChainHealthView>> {
  return request<HostChainHealthView>('/api/ingestion/chain', undefined, parseHostChainView);
}
