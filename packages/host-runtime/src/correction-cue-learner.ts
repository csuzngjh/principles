/**
 * Correction Cue Learner
 *
 * Persistent, learnable keyword store for correction cue detection.
 * Replaces the hardcoded cue list in detectCorrectionCue() with a
 * crash-safe JSON store that can grow over time.
 *
 * Persistence contract:
 *   - Atomic write: temp-file-then-rename (T-38-02)
 *   - Cache invalidated after every write (D-05), keyed by stateDir (EP-07)
 *   - MAX_CORRECTION_KEYWORDS is a budget: at capacity refuse new terms;
 *     no automatic retirement until independently validated.
 */

import * as fs from 'fs';
import * as path from 'path';
import type {
  CorrectionKeyword,
  CorrectionKeywordStore,
} from '@principles/core/runtime';
import {
  CORRECTION_SEED_KEYWORDS,
  MAX_CORRECTION_KEYWORDS,
} from '@principles/core/runtime';
import { atomicWriteFileSync } from './atomic-write-file.js';

const KEYWORD_STORE_FILE = 'correction_keywords.json';

const MIN_KEYWORD_WEIGHT = 0.1;
const MAX_KEYWORD_WEIGHT = 0.9;

/**
 * EP-07 / ERR-092: the store is per-stateDir, so the cache is a Map keyed by
 * the resolved directory. A single-valued slot made one workspace's store
 * flush into another workspace's file.
 */
const _correctionCueCache = new Map<string, CorrectionKeywordStore>();

function cacheKey(stateDir: string): string {
  return path.resolve(stateDir);
}

export function _resetCorrectionCueCache(): void {
  _correctionCueCache.clear();
}

/**
 * The one term-identity rule for this store. Detection compares lowercased
 * substrings, so a learned term is the same term when it matches after
 * trim + lowercase — writers and readers must not disagree (the observer
 * echoes LLM text with surrounding whitespace).
 */
function normalizeTerm(term: string): string {
  return term.trim().toLowerCase();
}

function indexOfTerm(keywords: CorrectionKeyword[], term: string): number {
  const needle = normalizeTerm(term);
  return keywords.findIndex((k) => normalizeTerm(k.term) === needle);
}

/**
 * Validate the decision-bearing fields and rebuild the row (unknown extras are
 * dropped). A missing addedAt is historical metadata, not a reason to discard a term.
 */
function normalizeStoredKeyword(raw: unknown): CorrectionKeyword | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { term, weight, source, addedAt, truePositiveCount, falsePositiveCount, hitCount, lastHitAt } =
    raw as {
      term?: unknown;
      weight?: unknown;
      source?: unknown;
      addedAt?: unknown;
      truePositiveCount?: unknown;
      falsePositiveCount?: unknown;
      hitCount?: unknown;
      lastHitAt?: unknown;
    };
  if (typeof term !== 'string' || term.trim() === '') return null;
  // weight feeds precisionFor(): an out-of-range value would hand a term the
  // high-certainty path, so the bound is part of the contract, not presentation.
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) return null;
  if (source !== 'seed' && source !== 'llm' && source !== 'user') return null;
  // Legacy counters are historical metadata only; malformed historical
  // values do not invalidate an otherwise usable static cue.
  const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

  const keyword: CorrectionKeyword = {
    term,
    weight,
    source,
    addedAt: typeof addedAt === 'string' ? addedAt : '',
  };
  if (typeof hitCount === 'number') keyword.hitCount = hitCount;
  if (isCount(truePositiveCount)) keyword.truePositiveCount = truePositiveCount;
  if (isCount(falsePositiveCount)) keyword.falsePositiveCount = falsePositiveCount;
  if (typeof lastHitAt === 'string') keyword.lastHitAt = lastHitAt;
  return keyword;
}

/** Bounded, safe one-line identity for a rejected row (rc-8). */
function previewRow(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null) return `<${typeof raw}>`;
  const { term } = raw as { term?: unknown };
  const label = typeof term === 'string' ? term.slice(0, 40) : `<${typeof term}>`;
  return `"${label}"`;
}

/**
 * Read-side guard for the persisted store (rc-1/rc-2). The file is written by
 * this module but read back as untrusted JSON, so static decision-bearing fields
 * are validated per row — the same contract as governance-signal-admission's
 * reader, not a weaker second schema beside it (EP-07).
 */
function parseStoredKeywordStore(input: unknown): CorrectionKeywordStore | null {
  if (typeof input !== 'object' || input === null) return null;
  const { keywords: rawKeywords, version, lastOptimizedAt } = input as {
    keywords?: unknown;
    version?: unknown;
    lastOptimizedAt?: unknown;
  };
  if (!Array.isArray(rawKeywords)) return null;

  const keywords: CorrectionKeyword[] = [];
  const dropped: string[] = [];
  for (const raw of rawKeywords) {
    const keyword = normalizeStoredKeyword(raw);
    if (keyword) {
      keywords.push(keyword);
    } else {
      dropped.push(previewRow(raw));
    }
  }
  if (dropped.length > 0) {
    // A row that fails the guard is already inert to detection — host-runtime
    // refuses the same fields on its read — so dropping it aligns the two
    // readers instead of discarding usable data. Names stay in the log because
    // this is the only trace of what the store no longer holds.
    console.warn(
      `[PD:CorrectionCue] ${KEYWORD_STORE_FILE}: ${dropped.length} unusable keyword row(s) ignored: ${dropped.slice(0, 3).join(' | ')}`,
    );
  }
  // version/lastOptimizedAt are bookkeeping, not decisions: rejecting a store
  // for a missing one would reset learned terms, so tolerate and re-stamp.
  return {
    keywords,
    version:
      typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : 1,
    lastOptimizedAt:
      typeof lastOptimizedAt === 'string' ? lastOptimizedAt : new Date().toISOString(),
  };
}

function createDefaultStore(): CorrectionKeywordStore {
  const now = new Date().toISOString();
  const keywords: CorrectionKeyword[] = CORRECTION_SEED_KEYWORDS.map((k) => ({
    ...k,
    source: 'seed' as const,
    addedAt: now,
  }));
  return { keywords, version: 1, lastOptimizedAt: now };
}

export function saveCorrectionKeywordStore(
  stateDir: string,
  store: CorrectionKeywordStore
): void {
  const filePath = path.join(stateDir, KEYWORD_STORE_FILE);

  fs.mkdirSync(stateDir, { recursive: true });
  atomicWriteFileSync(filePath, JSON.stringify(store, null, 2));

  _correctionCueCache.delete(cacheKey(stateDir));
}

export function loadCorrectionKeywordStore(stateDir: string): CorrectionKeywordStore {
  const key = cacheKey(stateDir);
  const cached = _correctionCueCache.get(key);
  if (cached) return cached;

  const filePath = path.join(stateDir, KEYWORD_STORE_FILE);

  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const loaded = parseStoredKeywordStore(JSON.parse(raw));
      if (loaded) {
        _correctionCueCache.set(key, loaded);
        return loaded;
      }
      console.warn(
        `[PD:CorrectionCue] ${KEYWORD_STORE_FILE} is not a valid store; replacing it with the seed store`,
      );
    } catch (err) {
      console.warn(
        `[PD:CorrectionCue] cannot parse ${KEYWORD_STORE_FILE} (${String(err)}); replacing it with the seed store`,
      );
    }
  }

  const defaultStore = createDefaultStore();
  saveCorrectionKeywordStore(stateDir, defaultStore);
  _correctionCueCache.set(key, defaultStore);
  return defaultStore;
}

// EP-07: keyed by stateDir like the store cache — one process hosts several
// workspaces (getSignalCollectorHost does the same for its hosts).
const _instances = new Map<string, CorrectionCueLearner>();

export function _resetCorrectionCueLearnerInstance(): void {
  _instances.clear();
}

export class CorrectionCueLearner {
  private readonly store: CorrectionKeywordStore;
  private readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.store = loadCorrectionKeywordStore(stateDir);
  }

  /**
   * The JSON file is a static lexicon; feedback belongs only to the SQLite
   * ledger. Keep existing history fields unchanged on explicit lexicon edits.
   * At/above the cap refuse ADD instead of retiring an existing cue.
   */
  add(keyword: Omit<CorrectionKeyword, 'addedAt'>): string[] {
    if (this.store.keywords.length >= MAX_CORRECTION_KEYWORDS) {
      throw new Error(`Correction keyword store limit reached (${MAX_CORRECTION_KEYWORDS} terms): no automatic eviction`);
    }
    this.store.keywords.push({ ...keyword, addedAt: new Date().toISOString() });
    try {
      this.flush();
    } catch (error) {
      // A failed atomic write must not leave a phantom in the live singleton.
      this.store.keywords.pop();
      throw error;
    }
    return [];
  }

  /** @returns false when the term is not in the store (caller logs the skip). */
  updateWeight(term: string, weight: number): boolean {
    const idx = indexOfTerm(this.store.keywords, term);
    const keyword = idx < 0 ? undefined : this.store.keywords[idx];
    if (!keyword) return false;

    this.store.keywords[idx] = {
      ...keyword,
      weight: Math.max(MIN_KEYWORD_WEIGHT, Math.min(MAX_KEYWORD_WEIGHT, weight)),
    };
    this.flush();
    return true;
  }

  /** @returns false when the term is not in the store (caller logs the skip). */
  remove(term: string): boolean {
    const idx = indexOfTerm(this.store.keywords, term);
    if (idx < 0) return false;

    this.store.keywords.splice(idx, 1);
    this.flush();
    return true;
  }

  /** Look a term up with the store's own identity rule (trim + lowercase). */
  find(term: string): CorrectionKeyword | undefined {
    const idx = indexOfTerm(this.store.keywords, term);
    return idx < 0 ? undefined : this.store.keywords[idx];
  }

  getStore(): CorrectionKeywordStore {
    return this.store;
  }

  getLastOptimizedAt(): string {
    return this.store.lastOptimizedAt;
  }

  /**
   * The store's only durable write: an atomic temp-file-then-rename of
   * correction_keywords.json (T-38-02). A successful flush — not a SYSTEM log
   * line — is what makes a mutation real; the audit trail emitted by
   * KeywordOptimizationService is best-effort and may be missing.
   */
  flush(): void {
    saveCorrectionKeywordStore(this.stateDir, this.store);
  }

  static get(stateDir: string): CorrectionCueLearner {
    const key = cacheKey(stateDir);
    let instance = _instances.get(key);
    if (!instance) {
      instance = new CorrectionCueLearner(stateDir);
      _instances.set(key, instance);
    }
    return instance;
  }
}
