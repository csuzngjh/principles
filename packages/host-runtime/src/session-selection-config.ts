/**
 * Config-driven production resolver for opt-in session-level principle
 * selection across all three hosts (OpenClaw, Codex, WorkBuddy).
 *
 * Reads `config.sessionSelection` from `.pd/config.yaml` (and optional
 * `PD_SESSION_SELECTION_MODEL` env fallback):
 *   - Explicit `enabled: false` → returns `undefined` (ordinary Native path).
 *   - No usable scorer configuration → preserve always-on pin priority without starting a scorer.
 *   - Default ON when a `model` is configured (unless `enabled: false`) → returns a
 *     workspace-scoped coordinator (backed by SQLite cross-process cache by default) +
 *     model config for either `'local_llm'` (Ollama / OpenAI-compatible) or `'decisions'`.
 *
 * Uses a bounded `Map<string, SessionPrincipleSelectionCoordinator>` keyed by
 * `(workspaceDir, configSignature)` so long-lived hosts (OpenClaw) reuse L1 RAM
 * while short-lived subprocess hosts (Codex, WorkBuddy) hydrate from L2 SQLite.
 */
import type { PdConfig } from '@principles/core/runtime';
import { hash, type AdaptiveSelectionModel } from './adaptive-selection.js';
import { DEFAULT_LOCAL_LLM_ENDPOINT } from './local-llm-principle-scorer.js';
import { SessionPrincipleSelectionCoordinator } from './session-async-principle-selection.js';

const MAX_COORDINATORS = 32;
const DEFAULT_IMPLICIT_PASSTHROUGH_MAX_ITEMS = 15;
const coordinatorPool = new Map<string, SessionPrincipleSelectionCoordinator>();

export interface ResolvedConfigSessionSelection {
  readonly backend?: 'decisions' | 'local_llm' | 'local_lexical' | 'local_symbolic';
  /** True when `local_symbolic` was activated implicitly (no explicit `backend` or `model` configured). */
  readonly isImplicitDefault?: boolean;
  readonly coordinator?: SessionPrincipleSelectionCoordinator;
  readonly model?: AdaptiveSelectionModel;
  readonly alwaysOnPrincipleIds?: ReadonlySet<string>;
  readonly relevanceThreshold?: number;
  readonly passthroughMaxItems?: number;
  readonly maxDynamicItems?: number;
  readonly requestTimeoutMs?: number;
}

function parseHttpEndpoint(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function resolveDefaultLocalLlmEndpoint(): string {
  const ollamaHost = process.env.OLLAMA_HOST?.trim();
  if (!ollamaHost) return DEFAULT_LOCAL_LLM_ENDPOINT;
  const normalized = /^https?:\/\//iu.test(ollamaHost) ? ollamaHost : `http://${ollamaHost}`;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_LOCAL_LLM_ENDPOINT;
    return new URL('/v1/chat/completions', parsed.origin).toString();
  } catch {
    return DEFAULT_LOCAL_LLM_ENDPOINT;
  }
}

function getOrCreateCoordinator(
  key: string,
  options: {
    readonly backend: 'decisions' | 'local_llm';
    readonly scorerIdentity: string;
    readonly persistentCache: boolean;
    readonly backgroundWaveTimeoutMs?: number;
  },
): SessionPrincipleSelectionCoordinator {
  const existing = coordinatorPool.get(key);
  if (existing) {
    coordinatorPool.delete(key);
    coordinatorPool.set(key, existing);
    return existing;
  }
  const coordinator = new SessionPrincipleSelectionCoordinator({
    persistentCache: options.persistentCache,
    scorerBackend: options.backend,
    scorerIdentity: options.scorerIdentity,
    topicShiftCooldownMs: 60_000,
    ...(options.backgroundWaveTimeoutMs !== undefined
      ? { backgroundWaveTimeoutMs: options.backgroundWaveTimeoutMs }
      : {}),
  });
  coordinatorPool.set(key, coordinator);
  while (coordinatorPool.size > MAX_COORDINATORS) {
    const oldest = coordinatorPool.keys().next().value;
    if (typeof oldest !== 'string') break;
    const evicted = coordinatorPool.get(oldest);
    coordinatorPool.delete(oldest);
    evicted?.abortAll();
  }
  return coordinator;
}

/** Test-only cleanup helper to abort and clear pooled coordinators. */
export function resetConfigSessionSelectionCoordinators(): void {
  for (const coordinator of coordinatorPool.values()) {
    coordinator.abortAll();
  }
  coordinatorPool.clear();
}

export function resolveSessionSelectionFromConfig(
  workspaceDir: string,
  config: PdConfig,
  filterUnscoredWorkBuddyTurn = false,
): ResolvedConfigSessionSelection | undefined {
  const cfg = config.sessionSelection;
  // Default ON: only an explicit `enabled: false` disables session selection.
  if (cfg?.enabled === false) return undefined;

  const pinOnly = cfg?.alwaysOnPrincipleIds && cfg.alwaysOnPrincipleIds.length > 0
    ? { alwaysOnPrincipleIds: new Set(cfg.alwaysOnPrincipleIds) }
    : undefined;

  const envModel = process.env.PD_SESSION_SELECTION_MODEL?.trim();
  const modelId = cfg?.model?.trim() || envModel;

  if (cfg?.backend === 'local_lexical' || cfg?.backend === 'local_symbolic') {
    return {
      backend: cfg.backend,
      relevanceThreshold: cfg.relevanceThreshold ?? 0.14,
      passthroughMaxItems: cfg.passthroughMaxItems ?? 0,
      maxDynamicItems: cfg.maxDynamicItems ?? 5,
      ...pinOnly,
    };
  }

  // Without a selector WorkBuddy would send every fitting directive even
  // for unrelated requests. Reject zero overlap only. Explicit lexical
  // configuration keeps its stricter threshold and dynamic item limit.
  if (!modelId && filterUnscoredWorkBuddyTurn && cfg?.backend === undefined && cfg?.enabled === true) {
    return {
      backend: 'local_lexical',
      relevanceThreshold: cfg.relevanceThreshold ?? Number.EPSILON,
      passthroughMaxItems: 0,
      maxDynamicItems: cfg.maxDynamicItems ?? Number.MAX_SAFE_INTEGER,
      ...pinOnly,
    };
  }

  // Zero-network default (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 3):
  // when neither an explicit external backend nor a scoring model is configured
  // (and the user did not configure pin-only alwaysOnPrincipleIds), activate
  // `local_symbolic` out of the box with scale-aware passthrough (<= 15 items
  // defer to ordinary Native / rotation packing; > 15 items score & filter).
  if (!modelId && cfg?.backend === undefined && !pinOnly) {
    return {
      backend: 'local_symbolic',
      isImplicitDefault: true,
      relevanceThreshold: cfg?.relevanceThreshold ?? 0.14,
      passthroughMaxItems: cfg?.passthroughMaxItems ?? DEFAULT_IMPLICIT_PASSTHROUGH_MAX_ITEMS,
      maxDynamicItems: cfg?.maxDynamicItems ?? 5,
    };
  }
  if (!modelId) return pinOnly;

  const apiKeyEnv = cfg?.apiKeyEnv?.trim() ?? '';
  const backend = cfg?.backend ?? (apiKeyEnv.length > 0 ? 'decisions' : 'local_llm');

  const rawEndpoint = cfg?.endpoint?.trim();
  const endpoint = rawEndpoint
    ? parseHttpEndpoint(rawEndpoint)
    : (backend === 'local_llm' ? resolveDefaultLocalLlmEndpoint() : undefined);
  if (!endpoint) return pinOnly;

  if (backend === 'decisions' && apiKeyEnv.length === 0) return pinOnly;

  const persistentCache = cfg?.persistentCache ?? true;
  const poolKey = hash(JSON.stringify([
    workspaceDir,
    backend,
    modelId,
    endpoint,
    persistentCache,
    cfg?.backgroundWaveTimeoutMs ?? null,
  ]));
  const scorerIdentity = JSON.stringify([backend, modelId, endpoint]);
  const coordinator = getOrCreateCoordinator(poolKey, {
    backend,
    scorerIdentity,
    persistentCache,
    ...(cfg?.backgroundWaveTimeoutMs !== undefined
      ? { backgroundWaveTimeoutMs: cfg.backgroundWaveTimeoutMs }
      : {}),
  });

  const model: AdaptiveSelectionModel = {
    endpoint,
    model: modelId,
    apiKeyEnv,
    ...(cfg?.provider ? { provider: cfg.provider } : {}),
  };

  return {
    coordinator,
    model,
    ...(cfg?.requestTimeoutMs !== undefined ? { requestTimeoutMs: cfg.requestTimeoutMs } : {}),
    ...pinOnly,
    ...(cfg?.relevanceThreshold !== undefined ? { relevanceThreshold: cfg.relevanceThreshold } : {}),
    ...(cfg?.passthroughMaxItems !== undefined ? { passthroughMaxItems: cfg.passthroughMaxItems } : {}),
  };
}
