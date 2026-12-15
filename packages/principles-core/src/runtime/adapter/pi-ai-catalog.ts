/**
 * PRI-621 PR2 review: single owner of "which providers are in the pi-ai
 * builtin catalog". Exported as a core capability so cross-package callers
 * (pd-cli baseUrl validation) query it instead of importing pi-ai directly
 * (EP-06: a package declares the runtime deps it imports; the CLI only
 * declares @principles/core).
 */
import { getModels, getProviders } from '@earendil-works/pi-ai/compat';
import { getBuiltinClassifierModels } from '@earendil-works/pi-ai/providers/all';
import type { PromptModelCatalog, PromptModelCatalogEntry } from '../activation/prompt-budget-policy.js';

/**
 * Provider ids in the pi-ai builtin static catalog. 0.84 semantics: dynamic
 * providers registered at runtime are NOT part of this list.
 */
export function builtinPiAiProviderIds(): readonly string[] {
  return getProviders();
}

export function isBuiltinPiAiProvider(provider: string): boolean {
  return builtinPiAiProviderIds().includes(provider);
}

/** One selectable model in the console's provider picker. Catalog-derived only. */
export interface ProviderModelPreset {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  /** Transport format of this model (`openai-completions`, `anthropic-messages`, …). */
  api: string;
  /** Catalog default endpoint. Shown read-only; never persisted for preset providers. */
  baseUrl: string;
}

export interface ProviderPreset {
  id: string;
  /** Most common transport format for this provider, for display. */
  api: string;
  baseUrl: string;
  models: ProviderModelPreset[];
}

/**
 * Console provider/model presets — a READ-ONLY projection of the installed
 * pi-ai catalog (PRI-1213). There is no second truth: the console never edits
 * provider endpoints or model lists, it only selects from this projection.
 *
 * Providers whose catalog endpoint is a placeholder (`{resource}`, empty) are
 * skipped: they need account/region parameters that "pick a provider + paste a
 * key" cannot express, and they stay reachable through the advanced custom
 * endpoint path.
 */
export function listProviderPresets(): ProviderPreset[] {
  const presets: ProviderPreset[] = [];
  for (const provider of getProviders()) {
    const models = getModels(provider as never);
    if (!Array.isArray(models) || models.length === 0) continue;
    const seenModelIds = new Set<string>();
    const modelPresets: ProviderModelPreset[] = [];
    for (const model of models) {
      if (typeof model?.id !== 'string' || model.id === '') continue;
      if (seenModelIds.has(model.id)) continue;
      const baseUrl = typeof model.baseUrl === 'string' ? model.baseUrl : '';
      // Placeholder endpoints cannot be called without operator-supplied values.
      if (!/^https?:\/\//i.test(baseUrl) || baseUrl.includes('{')) continue;
      seenModelIds.add(model.id);
      modelPresets.push({
        id: model.id,
        name: typeof model.name === 'string' && model.name.trim() !== '' ? model.name : model.id,
        contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : 0,
        maxTokens: typeof model.maxTokens === 'number' ? model.maxTokens : 0,
        reasoning: model.reasoning === true,
        api: String(model.api),
        baseUrl,
      });
    }
    const [first] = modelPresets;
    if (first === undefined) continue;
    presets.push({
      id: provider,
      api: first.api,
      baseUrl: first.baseUrl,
      models: modelPresets,
    });
  }
  return presets;
}

/** Look up one catalog model, for validation/probe without trusting user input. */
export function findProviderModelPreset(
  provider: string,
  modelId: string,
): ProviderModelPreset | undefined {
  if (!isBuiltinPiAiProvider(provider)) return undefined;
  return (
    listProviderPresets()
      .find((preset) => preset.id === provider)
      ?.models.find((model) => model.id === modelId) ?? undefined
  );
}

/**
 * Adaptive Activation decision-model projection (PRI follow-up: pi-ai
 * catalog borrowing). The pi-ai builtin catalog carries classifier
 * (decision) models per provider; PD only borrows the DIRECTORY facts —
 * model ids, the standard endpoint derivation `${baseUrl}/systemone`, and
 * catalog unit prices. All request-shaping, guardrails, and arbitration
 * stay in PD (adaptive-selection.ts / adaptive-decision-protocol.ts);
 * this module never sends a request and never calls pi-ai's classify().
 */

/** The one classifier API family PD borrows from the catalog. */
const BORROWED_CLASSIFIER_API = 'typesafe-system-one';

/** One decision model projected out of the pi-ai builtin classifier catalog. */
export interface ClassifierModelProjection {
  provider: string;
  /** Exact catalog model id, e.g. `respan/span-01-lite:free`. */
  id: string;
  name: string;
  /** Always `typesafe-system-one` for projected entries. */
  api: string;
  /** Derived call endpoint: `${baseUrl}/systemone`, https-only, no placeholders. */
  endpoint: string;
  /** Catalog unit price, passed through verbatim; units are NOT asserted here. */
  cost?: { input: number; output: number };
  /** True when the catalog entry declares the `image` input modality. */
  supportsImages: boolean;
}

/**
 * Mirror of pi-ai's provider→credential env defaults, LIMITED to providers
 * that actually ship a classifier catalog. pi-ai's getApiKeyEnvVars is not
 * exported and its findEnvKeys/getEnvApiKey require the value to already
 * exist in env, so the "apiKeyEnv omitted" fallback lives here as a static
 * table instead of a runtime lookup.
 */
export const CLASSIFIER_DEFAULT_API_KEY_ENV: Readonly<Record<string, string>> = {
  // Exported for the drift-guard test: the mirror table must stay aligned
  // with the pi-ai catalog in BOTH directions (no stale names; no future
  // system-one provider missing a credential variable).
  baseten: 'BASETEN_API_KEY',
  'cloudflare-workers-ai': 'CLOUDFLARE_API_KEY',
  'github-copilot': 'COPILOT_GITHUB_TOKEN',
  openai: 'OPENAI_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  'opencode-go': 'OPENCODE_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  radius: 'RADIUS_API_KEY',
  typesafe: 'TYPESAFE_API_KEY',
  'vercel-ai-gateway': 'AI_GATEWAY_API_KEY',
};

/** Default credential env-var name for a provider with classifier models. */
export function classifierDefaultApiKeyEnv(provider: string): string | undefined {
  const key = normalizeCatalogKey(provider);
  // Object.hasOwn guards against prototype pollution ('constructor', '__proto__', etc.).
  if (!Object.hasOwn(CLASSIFIER_DEFAULT_API_KEY_ENV, key)) return undefined;
  return CLASSIFIER_DEFAULT_API_KEY_ENV[key];
}

/** Structural read of one raw catalog entry (runtime shape re-validated). */
interface RawClassifierEntry {
  id?: unknown;
  name?: unknown;
  api?: unknown;
  baseUrl?: unknown;
  input?: unknown;
  cost?: { input?: unknown; output?: unknown };
}

function projectClassifierEntry(
  provider: string,
  entry: RawClassifierEntry,
): ClassifierModelProjection | undefined {
  if (typeof entry.id !== 'string' || entry.id === '') return undefined;
  if (entry.api !== BORROWED_CLASSIFIER_API) return undefined;
  const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl : '';
  // https-only, no placeholders: the same bar listProviderPresets applies.
  if (!/^https:\/\/[^{}]+$/i.test(baseUrl) || baseUrl.includes('{')) return undefined;
  const trimmedBase = baseUrl.replace(/\/+$/, '');
  // GitHub Copilot serves classifier APIs under /v1/; trailing slash is required
  // so `new URL('systemone', ...)` appends under /v1/ instead of dropping it.
  const basePath = provider === 'github-copilot' ? 'v1/' : '';
  let endpoint: string;
  try {
    endpoint = new URL('systemone', `${trimmedBase}/${basePath}`).toString();
  } catch {
    return undefined;
  }
  const cost =
    typeof entry.cost?.input === 'number' &&
    Number.isFinite(entry.cost.input) &&
    typeof entry.cost?.output === 'number' &&
    Number.isFinite(entry.cost.output)
      ? { input: entry.cost.input, output: entry.cost.output }
      : undefined;
  const supportsImages =
    Array.isArray(entry.input) && entry.input.includes('image');
  return {
    provider,
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : entry.id,
    api: BORROWED_CLASSIFIER_API,
    endpoint,
    ...(cost !== undefined ? { cost } : {}),
    supportsImages,
  };
}

/**
 * All borrowed decision models across providers that ship a
typesafe-system-one classifier catalog. Pure synchronous generated-table
 * reads — no network, no I/O. Entries failing the https/placeholder bar or
 * the api filter are dropped, never silently repaired.
 */
// The pi-ai generated catalog is immutable at runtime (the same guarantee
// the prompt-catalog memo below relies on), so the projection is built once
// and reused; every entry still passes the projection bar at build time.
let classifierModelsMemo: ClassifierModelProjection[] | undefined;

export function listClassifierModels(): ClassifierModelProjection[] {
  if (classifierModelsMemo !== undefined) return classifierModelsMemo;
  const projected: ClassifierModelProjection[] = [];
  for (const provider of getProviders()) {
    // Runtime provider strings cannot satisfy the generated literal generics
    // (same tradeoff as getModels above); every entry is re-validated here.
    const models = getBuiltinClassifierModels(provider as never) as readonly RawClassifierEntry[];
    for (const entry of models) {
      const p = projectClassifierEntry(provider, entry);
      if (p !== undefined) projected.push(p);
    }
  }
  classifierModelsMemo = projected;
  return classifierModelsMemo;
}

/**
 * PRI-1066 exact-key normalization: host-supplied model ids reach PD as
 * arbitrary strings (hooks, configs, wrappers). Trim + case-fold is a
 * DETERMINISTIC exact-key normalization, not a fuzzy match — it only makes
 * `GLM-5.3-Flash ` and `glm-5.3-flash` resolve to the SAME catalog entry,
 * never to a different model. Provider ids are normalized the same way.
 */
function normalizeCatalogKey(value: string): string {
  return value.trim().toLowerCase();
}

/** Look up one borrowed decision model by provider + exact catalog model id. */
export function findClassifierModel(
  provider: string,
  modelId: string,
): ClassifierModelProjection | undefined {
  const normalizedProvider = normalizeCatalogKey(provider);
  const normalizedModelId = normalizeCatalogKey(modelId);
  return listClassifierModels().find(
    (entry) =>
      normalizeCatalogKey(entry.provider) === normalizedProvider &&
      normalizeCatalogKey(entry.id) === normalizedModelId,
  );
}

/**
 * Public facade exported as `pdProviderCatalog` from `@principles/core/runtime`.
 * The console gets the whole preset surface through ONE admitted symbol.
 */
export const pdProviderCatalog = {
  list: listProviderPresets,
  findModel: findProviderModelPreset,
  providerIds: builtinPiAiProviderIds,
  isBuiltinProvider: isBuiltinPiAiProvider,
  listClassifiers: listClassifierModels,
  findClassifier: findClassifierModel,
  classifierDefaultApiKeyEnv,
} as const;

/**
 * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: the production PromptModelCatalog
 * binding over the installed pi-ai static catalog (verified in-repo:
 * pure synchronous generated-JSON reads — no network, no refresh).
 *
 * The by-modelId index is built once and memoized: the generated catalog is
 * immutable at runtime, and the prompt hook must stay O(1)-ish per build.
 * Entries are validated through the policy's plausibility guard at the
 * consumer (`resolvePromptBudget`), so a malformed generated entry degrades
 * to the fallback budget instead of poisoning the injection.
 */
let promptModelCatalogMemo: PromptModelCatalog | undefined;

export function getPromptModelCatalog(): PromptModelCatalog {
  if (promptModelCatalogMemo !== undefined) return promptModelCatalogMemo;
  const byModelIdIndex = new Map<string, PromptModelCatalogEntry[]>();
  for (const provider of getProviders()) {
    // Runtime provider/model strings cannot satisfy the generated literal
    // generics of the catalog getters (same tradeoff as
    // l2-agent-loop-adapter's resolveL2Model); the results are re-validated
    // by the budget policy, never trusted blind (rc-1/rc-2).
    const models = getModels(provider as never);
    for (const model of models) {
      const entry: PromptModelCatalogEntry = {
        provider,
        modelId: model.id,
        contextWindowTokens: model.contextWindow,
      };
      const key = normalizeCatalogKey(model.id);
      const bucket = byModelIdIndex.get(key);
      if (bucket) bucket.push(entry);
      else byModelIdIndex.set(key, [entry]);
    }
  }
  promptModelCatalogMemo = {
    exact(providerId, modelId) {
      // getModel is the same generated-table read as the index; go through
      // the index so `exact` and `byModelId` can never disagree.
      const normalizedProvider = normalizeCatalogKey(providerId);
      return byModelIdIndex
        .get(normalizeCatalogKey(modelId))
        ?.find((entry) => normalizeCatalogKey(entry.provider) === normalizedProvider);
    },
    byModelId(modelId) {
      return byModelIdIndex.get(normalizeCatalogKey(modelId)) ?? [];
    },
  };
  return promptModelCatalogMemo;
}
