/**
 * Adaptive Activation catalog borrowing — projection contract.
 *
 * PD borrows DIRECTORY facts from the pi-ai builtin classifier catalog only:
 * model ids, the standard endpoint derivation `${baseUrl}/systemone`, and
 * catalog unit prices. This test pins the projection bar:
 *   - every projected entry is `typesafe-system-one` and https-only,
 *     placeholder-free — entries failing the bar are dropped, never repaired;
 *   - lookups are exact-key normalized (same bar as the prompt catalog);
 *   - the default credential env table covers exactly the providers that
 *     ship a classifier catalog;
 *   - the public facade exposes the projection through ONE admitted symbol
 *     (`pdProviderCatalog`), so hosts never import pi-ai directly (EP-06).
 */
import { describe, expect, it } from 'vitest';
import {
  listClassifierModels,
  findClassifierModel,
  classifierDefaultApiKeyEnv,
  CLASSIFIER_DEFAULT_API_KEY_ENV,
  pdProviderCatalog,
} from '../pi-ai-catalog.js';

const HTTPS_ENDPOINT = /^https:\/\/[^{}]+$/;

describe('classifier catalog projection', () => {
  it('projects only typesafe-system-one entries with https, placeholder-free endpoints', () => {
    const entries = listClassifierModels();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.api).toBe('typesafe-system-one');
      expect(entry.endpoint).toMatch(HTTPS_ENDPOINT);
      expect(entry.endpoint.endsWith('/systemone')).toBe(true);
      expect(entry.endpoint).not.toContain('{');
      expect(entry.id).not.toBe('');
      // Cost, when present, is finite numbers passed through verbatim —
      // units are NOT asserted here (the catalog does not pin them).
      if (entry.cost !== undefined) {
        expect(Number.isFinite(entry.cost.input)).toBe(true);
        expect(Number.isFinite(entry.cost.output)).toBe(true);
      }
    }
  });

  it('ships the openrouter respan decision model with the derived endpoint', () => {
    const entry = findClassifierModel('openrouter', 'respan/span-01-lite:free');
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    expect(entry.endpoint).toBe('https://openrouter.ai/api/v1/systemone');
    expect(entry.provider).toBe('openrouter');
    expect(entry.api).toBe('typesafe-system-one');
  });

  it('derives GitHub Copilot classifier endpoints under /v1/systemone', () => {
    const copilotEntries = listClassifierModels().filter((entry) => entry.provider === 'github-copilot');
    expect(copilotEntries.length).toBeGreaterThan(0);
    for (const entry of copilotEntries) {
      expect(entry.endpoint.endsWith('/v1/systemone')).toBe(true);
    }
  });

  it('resolves differently-cased provider/model pairs to the same entry', () => {
    const canonical = findClassifierModel('openrouter', 'respan/span-01-lite:free');
    expect(canonical).toBeDefined();
    if (canonical === undefined) return;
    expect(findClassifierModel('OpenRouter', 'Respan/Span-01-Lite:free')).toEqual(canonical);
    expect(findClassifierModel(' openrouter ', ' respan/span-01-lite:free ')).toEqual(canonical);
  });

  it('never fabricates a match for an id the catalog does not contain', () => {
    expect(findClassifierModel('openrouter', 'respan/glm-9-imaginary')).toBeUndefined();
    expect(findClassifierModel('nonexistent-provider', 'respan/span-01-lite:free')).toBeUndefined();
  });

  it('maps each classifier provider to its default credential env variable', () => {
    expect(classifierDefaultApiKeyEnv('openrouter')).toBe('OPENROUTER_API_KEY');
    expect(classifierDefaultApiKeyEnv('openai')).toBe('OPENAI_API_KEY');
    expect(classifierDefaultApiKeyEnv('typesafe')).toBe('TYPESAFE_API_KEY');
    expect(classifierDefaultApiKeyEnv('vercel-ai-gateway')).toBe('AI_GATEWAY_API_KEY');
    // Exact-key normalization (trim + case-fold) matches findClassifierModel.
    expect(classifierDefaultApiKeyEnv('OpenRouter')).toBe('OPENROUTER_API_KEY');
    expect(classifierDefaultApiKeyEnv(' GitHub-Copilot ')).toBe('COPILOT_GITHUB_TOKEN');
    // Unknown providers get NO guess — the caller fails loud instead.
    expect(classifierDefaultApiKeyEnv('some-random-provider')).toBeUndefined();
    // Every projected provider has a default (the table mirrors the catalog).
    const providers = new Set(listClassifierModels().map((entry) => entry.provider));
    for (const provider of providers) {
      expect(classifierDefaultApiKeyEnv(provider)).toBeDefined();
    }
  });

  it('exposes the projection through the ONE admitted facade symbol', () => {
    expect(typeof pdProviderCatalog.listClassifiers).toBe('function');
    expect(typeof pdProviderCatalog.findClassifier).toBe('function');
    expect(typeof pdProviderCatalog.classifierDefaultApiKeyEnv).toBe('function');
    expect(pdProviderCatalog.findClassifier('openrouter', 'respan/span-01-lite:free')).toBeDefined();
  });

  it('keeps the credential-env mirror table aligned with the pi-ai catalog in BOTH directions', async () => {
    // Review P3-2: the static mirror can drift from pi-ai in three ways;
    // none of them may be silent. (a) stale/misspelled provider names in
    // the table; (b) a FUTURE pi-ai provider shipping a typesafe-system-one
    // catalog without a table entry (would fail loud at validation — but
    // this test catches the drift before it ships).
    const piCompat = await import('@earendil-works/pi-ai/compat');
    const piAll = await import('@earendil-works/pi-ai/providers/all');
    const providers = piCompat.getProviders();
    for (const key of Object.keys(CLASSIFIER_DEFAULT_API_KEY_ENV)) {
      expect(providers).toContain(key);
    }
    for (const provider of providers) {
      const models = piAll.getBuiltinClassifierModels(provider as never) as readonly { api: string }[];
      if (models.some((entry) => entry.api === 'typesafe-system-one')) {
        expect(classifierDefaultApiKeyEnv(provider)).toBeDefined();
      }
    }
  });
});