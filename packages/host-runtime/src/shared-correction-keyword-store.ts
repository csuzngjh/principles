/**
 * Shared Correction Keyword Store — host-neutral synchronous correction
 * detector constants, seed/overlay/learned lexicon resolution, and signal
 * evaluation shared by OpenClaw, Codex, and WorkBuddy.
 *
 * Extracted from governance-signal-admission.ts (PRI-1359).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  collectSync,
  CORRECTION_SEED_KEYWORDS,
  type SignalCollectorConfig,
  type SignalCollectorOutput,
  type UnifiedKeywordStore,
} from '@principles/core/runtime';
import { assignCueIdentities } from './cue-state.js';

// ─── Shared detector constants (one truth for both hosts) ───────────────────
export const GOVERNANCE_STRONG_PAIN_SCORE = 70;
export const GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR = 5;
export const GOVERNANCE_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §5.2: the admission RULE version is defined by
 * the admission rules and changes only when their semantics change. The STRONG
 * rate-limit bucket is keyed by `root_session_id + rule_version`, so a growing
 * lexicon snapshot revision must never be passed as the rule version. The
 * initial split keeps the current value: existing limiter windows carry over.
 */
export const SHARED_CORRECTION_RULE_VERSION = 2;

/**
 * The first scenario of SPEC-PD-ADAPTIVE-CUE-ENGINE-001: Owner correction
 * detection is the domain, `correction` its single fixed target (§3.1).
 */
export const CORRECTION_CUE_DOMAIN_ID = 'owner_correction';
export const CORRECTION_CUE_TARGET_ID = 'correction';

/** Sync-only detection config: ambiguous candidates are NOT signals here (§12). */
export const SYNC_DETECTION_CONFIG: SignalCollectorConfig = {
  enableLlmStage: false,
  llmTimeoutMs: 0,
  promptTemplate: '',
  strongPainScore: GOVERNANCE_STRONG_PAIN_SCORE,
  strongRateLimitPerHour: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
};

// ─── Shared correction keyword store (host-neutral extraction) ──────────────

const KEYWORD_STORE_FILE = 'correction_keywords.json';

/** seed/owner_promoted 词进入高精度 deterministic path 的权重阈值 */
export const HIGH_PRECISION_LEARNED_WEIGHT = 0.7;

/**
 * 已验证的 Owner 纠正短语（former 高精度 overlay）。
 * §6.2.2 切换：这些词不再是路由类别——与所有种子词一样，作为候选由
 * Stage 2 / 批量确认裁决。本清单保留为共享初始种子词集的一部分。
 */
export const HIGH_PRECISION_CORRECTION_OVERLAY: readonly (readonly [string, number])[] = [
  ['这是错的', 0.9],
  ['不要自作主张', 0.9],
  ['不应该这么做', 0.9],
  // PRI-788 G3(Owner 批准清单):中文高精度纠正句式
  ['不是让你', 0.85],
  ['谁让你', 0.85],
  ['又搞错', 0.8],
];

/**
 * 口语纠正候选（former ambiguous overlay——含 2026-11-13 / 2026-12-15 事故词）。
 * §6.2.2 切换：所有种子词现在都是候选，由 Stage 2 / 批量确认裁决；本清单
 * 保留为初始种子词集的一部分。
 */
export const AMBIGUOUS_CORRECTION_OVERLAY: readonly (readonly [string, number])[] = [
  ['我说的是', 0.9],
  ['我要求的是', 0.6],
  ['你漏掉了', 0.6],
  ['不要再只', 0.6],
  ['你只给了', 0.5],
  ['都说了', 0.8],
  // 2026-11-13 真实宿主回归（P1-1）：Owner「这种没有数据支撑的激进改动我不
  // 接受。以后改配置参数前，先说明依据和影响，等我确认后再动手。」在零命中
  // 预算下被漏检。以下只作候选（precision=ambiguous），必须经 Stage2 LLM 确认，
  // 不得直达 STRONG；普通否定句仍可能被 LLM 判为 none。
  ['不接受', 0.6],
  ['我不同意', 0.6],
  ['我没让你', 0.6],
  ['没有让你', 0.6],
  ['未经确认', 0.5],
  ['先别执行', 0.6],
  ['没有依据', 0.5],
  ['这不是我要求的', 0.7],
  // 2026-12-15 生产事故词库扩充：两条真实 Owner 纠正零命中漏检——
  // 「为什么你没有使用项目要求的PR的模板，自己随意写了一套，你有去查看PR的模板
  // 要求嘛」（疑问式质问）与「我没看懂」。疑问/反问句式是中文 Owner 纠正的
  // 高频形态，但同样大量出现在普通提问中，因此全部只作 ambiguous 候选，
  // 由 Stage2 LLM 结合会话上下文判定，绝不直达 STRONG。
  ['为什么你', 0.5],
  ['你怎么', 0.5],
  ['看不懂', 0.5],
  ['没看懂', 0.5],
  ['我让你', 0.6],
  ['你有没有', 0.4],
  ['又忘', 0.6],
  ['随意', 0.4],
  ['i told you', 0.6],
  ['why did you', 0.5],
  ["you didn't", 0.5],
  ['not what i asked', 0.7],
];

interface LearnedKeywordShape {
  term: string;
  weight: number;
  source: string;
}

function isValidLearnedKeyword(v: unknown): v is LearnedKeywordShape {
  if (typeof v !== 'object' || v === null) return false;
  const k = v as Record<string, unknown>;
  if (typeof k.term !== 'string' || k.term.length === 0) return false;
  if (typeof k.weight !== 'number' || !Number.isFinite(k.weight)) return false;
  return k.source === 'seed' || k.source === 'llm' || k.source === 'user';
}

function mapLearnedSource(source: string): UnifiedKeywordStore['terms'][string]['source'] {
  if (source === 'llm') return 'llm_learned';
  if (source === 'user') return 'owner_promoted';
  return 'seed';
}

/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换：词库 precision 现在只是元数据
 * ——分流不再按它分支（每个命中都是候选），ALWAYS_AMBIGUOUS_TERMS 降级集已移除。
 * llm→ambiguous 规则保留（SPEC v0.3 §3.2.3：机器学习词永不携带高精度元数据）；
 * 权重规则保留，因为 快照摘要仍读该字段。Owner 维护的条目
 * （source 'user'）保留其权重派生元数据——切换移除的是它们的免检直通路由，
 * 不是元数据。
 */
function precisionFor(source: string, term: string, weight: number): 'high' | 'ambiguous' {
  void term; // 切换后 precision 不再依赖词条身份
  if (source === 'llm') return 'ambiguous';
  return weight >= HIGH_PRECISION_LEARNED_WEIGHT ? 'high' : 'ambiguous';
}

function projectLearnedStore(raw: unknown): { terms: UnifiedKeywordStore['terms']; learnedCount: number } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const keywords: unknown = (raw as Record<string, unknown>).keywords;
  if (!Array.isArray(keywords)) return null;
  const terms: UnifiedKeywordStore['terms'] = {};
  let learnedCount = 0;
  for (const kw of keywords) {
    if (!isValidLearnedKeyword(kw)) continue;
    const term = kw.term.trim().toLowerCase();
    if (!term || Object.hasOwn(terms, term)) continue;
    const weight = Math.max(0, Math.min(1, kw.weight));
    terms[term] = {
      term,
      weight,
      precision: precisionFor(kw.source, term, weight),
      source: mapLearnedSource(kw.source),
    };
    if (kw.source === 'llm') learnedCount += 1;
  }
  return { terms, learnedCount };
}

export function buildSharedSeedKeywordStore(): UnifiedKeywordStore {
  const terms: UnifiedKeywordStore['terms'] = {};
  for (const [term, weight] of HIGH_PRECISION_CORRECTION_OVERLAY) {
    terms[term] = { term, weight, precision: 'high', source: 'seed' };
  }
  for (const [term, weight] of AMBIGUOUS_CORRECTION_OVERLAY) {
    if (Object.hasOwn(terms, term)) continue;
    terms[term] = { term, weight, precision: 'ambiguous', source: 'seed' };
  }
  for (const kw of CORRECTION_SEED_KEYWORDS) {
    if (Object.hasOwn(terms, kw.term)) continue;
    terms[kw.term] = {
      term: kw.term,
      weight: kw.weight,
      precision: kw.weight >= HIGH_PRECISION_LEARNED_WEIGHT ? 'high' : 'ambiguous',
      source: 'seed',
    };
  }
  return { version: 2, terms };
}

function projectEffectiveStore(raw: unknown): { store: UnifiedKeywordStore; learnedCount: number } | null {
  const projected = projectLearnedStore(raw);
  if (!projected) return null;
  const store = buildSharedSeedKeywordStore();
  Object.assign(store.terms, projected.terms);
  return { store, learnedCount: projected.learnedCount };
}

/** Same production term projection without publishing identities. A learning
 * transaction already owns SQLite's writer; validation must never try to
 * acquire a second writer or create new cue identities as a side effect. */
export function readCorrectionMatcherSnapshot(workspaceDir: string): UnifiedKeywordStore {
  const file = path.resolve(workspaceDir, '.state', KEYWORD_STORE_FILE);
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error instanceof Error && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'ENOENT') return buildSharedSeedKeywordStore();
    throw error;
  }
  const snapshot = projectEffectiveStore(raw);
  if (!snapshot) throw new Error('keyword_projection_invalid');
  return snapshot.store;
}

export interface SharedCorrectionKeywordStore {
  resolve(): UnifiedKeywordStore;
  stats(): { totalTerms: number; learnedTerms: number; lastReloadedAt: string | null };
}

export interface SharedKeywordStoreOptions {
  readonly workspaceDir: string;
  /** Bounded degradation sink (rc-9); defaults to silent-with-stats. */
  readonly onDegradation?: (code: string, message: string) => void;
  readonly logger?: { debug?: (msg: string) => void };
}

/**
 * Host-neutral live keyword store (extracted from the OpenClaw-only wrapper,
 * SPEC §12): reads the per-workspace `<workspace>/.state/correction_keywords.json`
 * learner projection with mtime-based refresh, falling back to the seed store.
 * OpenClaw and Codex resolve detection through this SAME store. The store file
 * must stay a direct child of the workspace state directory (boundary guard).
 */
export function createSharedCorrectionKeywordStore(options: SharedKeywordStoreOptions): SharedCorrectionKeywordStore {
  const stateDirResolved = path.resolve(options.workspaceDir, '.state');
  const filePath = path.join(stateDirResolved, KEYWORD_STORE_FILE);
  if (!filePath.startsWith(stateDirResolved + path.sep) || path.basename(filePath) !== KEYWORD_STORE_FILE) {
    options.onDegradation?.('SIGNAL_KEYWORD_STORE_INVALID', `resolved store path escapes the workspace state directory; refusing to load (path=${filePath.slice(0, 120)})`);
    return {
      resolve: () => buildSharedSeedKeywordStore(),
      stats: () => ({ totalTerms: 0, learnedTerms: 0, lastReloadedAt: null }),
    };
  }

  let cached: UnifiedKeywordStore | null = null;
  let cachedMtimeMs: number | null = null;
  let learnedCount = 0;
  let lastReloadedAt: string | null = null;
  // §5.2 snapshot revision: published only when the EFFECTIVE term set changes
  // (add / remove / retire / restore / precision). Monotonic per store instance;
  // used for tracing and refresh only — never an admission or rate-limit key.
  let revision = 0;
  let revisionDigest: string | null = null;
  // §5.2 cue identities of the current effective term set (null = not assignable).
  let cueIdentities: Readonly<Record<string, string>> | null = null;
  const publish = (store: UnifiedKeywordStore): UnifiedKeywordStore => {
    const { terms } = store;
    const digest = createHash('sha256')
      .update(Object.keys(terms).sort().map((term) => `${term}\u0000${String(terms[term]?.precision)}\n`).join(''), 'utf8')
      .digest('hex');
    if (digest !== revisionDigest) {
      revisionDigest = digest;
      revision += 1;
    }
    // §5.2: identities are (re)assigned on every publish — i.e. on every reload
    // of the lexicon file, never on the steady-state sync path. Re-assignment is
    // idempotent, picks up an instance another process rebuilt meanwhile, and
    // retries after a transient failure; storeRevision follows the digest only.
    // A failure degrades to the store-key identity and never blocks detection.
    const assigned = assignCueIdentities({
      workspaceDir: options.workspaceDir,
      domain: CORRECTION_CUE_DOMAIN_ID,
      targetId: CORRECTION_CUE_TARGET_ID,
      terms: Object.keys(terms),
    });
    if (assigned.ok) {
      cueIdentities = assigned.ids;
    } else {
      cueIdentities = null;
      options.onDegradation?.('CUE_IDENTITY_UNAVAILABLE', assigned.reason);
    }
    if (cueIdentities === null) return { ...store, version: revision };
    const identified: UnifiedKeywordStore['terms'] = {};
    for (const [term, keyword] of Object.entries(terms)) {
      identified[term] = { ...keyword, cueId: cueIdentities[term] ?? keyword.cueId };
    }
    return { ...store, terms: identified, version: revision };
  };

  const reload = (): void => {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    } catch {
      options.onDegradation?.('SIGNAL_KEYWORD_STORE_INVALID', `cannot read ${KEYWORD_STORE_FILE}; using seed-only store (first run before the optimizer writes is normal)`);
      cached = publish(buildSharedSeedKeywordStore());
      learnedCount = 0;
      lastReloadedAt = new Date().toISOString();
      return;
    }
    const projected = projectEffectiveStore(raw);
    if (!projected) {
      options.onDegradation?.('SIGNAL_KEYWORD_STORE_INVALID', `${KEYWORD_STORE_FILE} malformed (keywords[] missing/invalid); using seed-only store`);
      cached = publish(buildSharedSeedKeywordStore());
      learnedCount = 0;
      lastReloadedAt = new Date().toISOString();
      return;
    }
    const { store } = projected;
    cached = publish(store);
    ({ learnedCount } = projected);
    lastReloadedAt = new Date().toISOString();
    options.logger?.debug?.(`[PD:Signal] keyword store reloaded: ${Object.keys(store.terms).length} terms (${learnedCount} learned)`);
  };

  return {
    resolve(): UnifiedKeywordStore {
      let mtimeMs: number | null = null;
      try {
        ({ mtimeMs } = fs.statSync(filePath));
      } catch {
        // missing file keeps mtimeMs null → seed-only reload path above
      }
      if (!cached || mtimeMs !== cachedMtimeMs) {
        reload();
        cachedMtimeMs = mtimeMs;
      }
      return cached ?? buildSharedSeedKeywordStore();
    },
    stats() {
      return {
        totalTerms: cached ? Object.keys(cached.terms).length : 0,
        learnedTerms: learnedCount,
        lastReloadedAt,
      };
    },
  };
}

// ─── Synchronous detection (shared semantics) ───────────────────────────────

export interface CorrectionDetectionResult {
  readonly output: SignalCollectorOutput;
  /** Admission rule version (§5.2): the only version that keys the rate-limit bucket. */
  readonly ruleVersion: number;
  /** Lexicon snapshot revision that produced the candidates (§5.2): trace and refresh only. */
  readonly storeRevision: number;
}

/**
 * The shared synchronous high-precision correction detection (SPEC §12):
 * one keyword store, one rule version, one STRONG classification for both
 * hosts. Codex consumes only the deterministic high-precision path — ambiguous
 * candidates are not signals in a bounded hook (LLM confirmation belongs to
 * hosts that own an async stage).
 */
export function evaluateCorrectionSignal(input: {
  workspaceDir: string;
  text: string;
  sessionId: string;
  detectedAt: string;
  store?: UnifiedKeywordStore;
  onDegradation?: (code: string, message: string) => void;
}): CorrectionDetectionResult {
  const store = input.store ?? createSharedCorrectionKeywordStore({
    workspaceDir: input.workspaceDir,
    ...(input.onDegradation ? { onDegradation: input.onDegradation } : {}),
  }).resolve();
  const output = collectSync(input.text, input.sessionId, store, SYNC_DETECTION_CONFIG, input.detectedAt);
  return { output, ruleVersion: SHARED_CORRECTION_RULE_VERSION, storeRevision: store.version };
}

/**
 * AUDIT-P3-01 (2026-10-21): WorkBuddy live-keyword 检测接入共享 live 词库
 * （`<workspace>/.state/correction_keywords.json`，seed ∪ learned，mtime 刷新，
 * 文件缺失/损坏降级 seed-only）。返回的是完整共享 store——"只允许 high 精度
 * correction 词触发自动 Pain"由 assess 的 matched 判据（isSignal && STRONG &&
 * correction && matchedPrecision==='high'）与 admitOne 的 isStrongHighPrecision
 * 门共同强制，与 OpenClaw 检测共享同一套 precision 语义（earned-high 需
 * TP≥3 且零 FP；owner_promoted/seed 需权重≥0.7）。
 */
export function resolveSharedCorrectionKeywordStoreForDetection(workspaceDir: string): UnifiedKeywordStore {
  return createSharedCorrectionKeywordStore({ workspaceDir }).resolve();
}
