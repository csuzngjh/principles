import { Type, type Static } from '@sinclair/typebox';

// ── Unified Keyword Store (合并后的统一词库,纯数据) ──

export type TermSource = 'seed' | 'migrated' | 'owner_promoted' | 'llm_learned';

export interface UnifiedKeyword {
  term: string;
  weight: number;       // 0-1
  precision: 'high' | 'ambiguous';   // 评审意见4: 高精度 vs 歧义词
  source: TermSource;
  /**
   * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §5.2: stable identity of this cue instance,
   * assigned by the lexicon owner. Ordinary updates keep it; delete + re-add of
   * the same term gets a NEW id, so old feedback never transfers. When absent
   * (stores without an identity owner) the store key is the identity.
   */
  readonly cueId?: string;
}

export interface UnifiedKeywordStore {
  version: number;
  terms: Record<string, UnifiedKeyword>;  // key = term
}

// ── Pending Terms ──
// (PendingTerm / PendingTermStore removed in PRI-819: the "LLM learns term →
// Owner approves from pending pool" design never got a production writer or
// server routes. The live learning path is correctionObserver → keyword store
// (source='llm_learned') → governance-signal-admission → earned precision.)

// ── SignalCollector Input / Output ──

export interface SignalCollectorConfig {
  enableLlmStage: boolean;
  llmTimeoutMs: number;          // 异步超时,默认 30000
  promptTemplate: string;
  strongPainScore: number;       // STRONG 信号的 pain score,默认 70
  strongRateLimitPerHour: number; // 单 session 每小时 STRONG 上限,默认 5
  /**
   * 零命中(= 无任何关键词候选)时发起 Stage2「发现新纠正词」调用的每小时上限。
   * 未命中不代表纠正,但它是学习通道的入口;真实语料里约九成(90–93%)的消息零命中,
   * 每条都发起一次发现调用会把端点额度烧在普通消息上。歧义命中(有候选词)是
   * 确认调用,不受此限。仅 host 层执行,core 只承载配置值。
   * 0 / 未设置 = 不限制(旧行为)。
   */
  discoveryRateLimitPerHour?: number;
  /**
   * 单个 session 每小时的零命中「发现」调用上限。发现预算必须对 session 公平：
   * 一个 session 的普通消息不能耗尽其它 session 的全部预算，否则它后面的明确
   * 纠正（仍需 LLM 确认）会被别的会话的闲聊挡住。0 / 未设置 = 不限制该维度。
   */
  discoveryRateLimitPerSessionPerHour?: number;
}

export type SignalStrength = 'STRONG';
export type DetectionSource = 'keyword' | 'llm' | 'none';
export type MatchedPrecision = 'high' | 'ambiguous' | null;

export interface SignalEvidence {
  excerpt: string;
  detectedAt: string;
}

// ── Adaptive cue engine · shared detect contract ──
// SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1. This is a semantic contract, not a new
// SDK: every domain offers its valid targets to the SAME matcher. Positions are
// JavaScript UTF-16 indices of the ORIGINAL input, so masking and normalization
// must keep positions mappable.

/** One cue instance offered by a domain target. */
export interface CueTermInput {
  /** Stable identity inside the target (§5.2: ordinary updates keep it, delete + re-add gets a new one). */
  readonly cueId: string;
  readonly term: string;
  readonly precision: 'high' | 'ambiguous';
}

/** The valid targets of a domain at detection time. */
export interface CueTargetInput {
  readonly targetId: string;
  readonly terms: readonly CueTermInput[];
}

/** One attributed valid hit of a cue in the original input. */
export interface CueMatch {
  readonly cueId: string;
  /** Inclusive start, UTF-16 index in the original input. */
  readonly start: number;
  /** Exclusive end, UTF-16 index in the original input (`end > start`). */
  readonly end: number;
}

/**
 * At most one candidate per valid target. `matches` holds only the valid hits
 * that survived overlap attribution; an empty list is NOT a semantic negative —
 * it only says that no effective cue matched this input.
 */
export interface CueCandidate {
  readonly targetId: string;
  readonly matches: readonly CueMatch[];
}

export interface SignalCollectorOutput {
  isSignal: boolean;
  type: 'correction' | null;
  strength: SignalStrength | null;
  matchedTerms: string[];
  matchedPrecision: MatchedPrecision;
  detectionSource: DetectionSource;
  needsLlmConfirmation: boolean;
  llmReason?: string;
  evidence: SignalEvidence;
  /**
   * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1: the candidate attribution of the
   * keyword scan that produced this output.
   * - `undefined` — this output did not come from a keyword scan (LLM-mapped or hand-built);
   * - one entry per valid target — `matches: []` means "evaluated, no effective cue matched",
   *   never "not a correction".
   */
  readonly candidates?: readonly CueCandidate[];
  /**
   * Keyword-store snapshot revision that produced `candidates`. Trace and refresh
   * only: it is NOT the admission rule version and must never key a rate limit (§5.2).
   */
  readonly storeRevision?: number;
}

// ── TypeBox Schema (用于校验, ERR-001 防御) ──

function isValidCueCandidates(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const seenTargets = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null) return false;
    const c = candidate as Record<string, unknown>;
    if (typeof c.targetId !== 'string' || seenTargets.has(c.targetId)) return false;
    seenTargets.add(c.targetId);
    if (!Array.isArray(c.matches)) return false;
    let previousStart = -1;
    const seenCueIds = new Set<string>();
    for (const match of c.matches) {
      if (typeof match !== 'object' || match === null) return false;
      const m = match as Record<string, unknown>;
      // One contribution per cue inside a candidate (§3.1).
      if (typeof m.cueId !== 'string' || seenCueIds.has(m.cueId)) return false;
      seenCueIds.add(m.cueId);
      if (typeof m.start !== 'number' || !Number.isSafeInteger(m.start) || m.start < 0) return false;
      if (typeof m.end !== 'number' || !Number.isSafeInteger(m.end) || m.end <= m.start) return false;
      // Matches are emitted ordered by start and never overlap.
      if (m.start < previousStart) return false;
      previousStart = m.end;
    }
  }
  return true;
}

export const SignalCollectorOutputSchema = {
  validate(value: unknown): value is SignalCollectorOutput {
    if (typeof value !== 'object' || value === null) return false;
    const v = value as Record<string, unknown>;
    if (typeof v.isSignal !== 'boolean') return false;
    if (v.type !== null && v.type !== 'correction') return false;
    if (v.strength !== null && v.strength !== 'STRONG') return false;
    if (!Array.isArray(v.matchedTerms)) return false;
    if (v.matchedPrecision !== null && v.matchedPrecision !== 'high' && v.matchedPrecision !== 'ambiguous') return false;
    if (v.detectionSource !== 'keyword' && v.detectionSource !== 'llm' && v.detectionSource !== 'none') return false;
    if (typeof v.needsLlmConfirmation !== 'boolean') return false;
    const ev = v.evidence;
    if (typeof ev !== 'object' || ev === null) return false;
    const e = ev as Record<string, unknown>;
    if (typeof e.excerpt !== 'string' || typeof e.detectedAt !== 'string') return false;
    // §3.1 detect fields are optional, but a present value must be well formed:
    // a malformed candidate list would otherwise reach attribution consumers.
    if (v.candidates !== undefined && !isValidCueCandidates(v.candidates)) return false;
    if (v.storeRevision !== undefined && (typeof v.storeRevision !== 'number' || !Number.isFinite(v.storeRevision))) return false;
    return true;
  },
};

// ── LLM 输出 schema (Stage2 fetchOutput 后校验) ──

export interface LlmClassificationResult {
  is_feedback: boolean;
  type: 'correction' | 'none';
  confidence: number;   // 0-1
  reason: string;
}

export function validateLlmClassification(value: unknown): value is LlmClassificationResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.is_feedback !== 'boolean') return false;
  if (v.type !== 'correction' && v.type !== 'none') return false;
  if (typeof v.confidence !== 'number' || v.confidence < 0 || v.confidence > 1) return false;
  if (typeof v.reason !== 'string') return false;
  return true;
}

// ── Stage2 structured-output contract (signal-classification-output-v2) ──
//
// RuntimeAdapter 的 canonical 输出契约: 分类器以 outputSchemaRef 引用本 schema,
// adapter 负责 JSON extraction + schema validation (+ bounded repair),分类器直接
// 消费 validated structured payload (MVP_CORE_LOOP_CONTRACT INV-01)。
// 字段名与 LlmClassificationResult 保持一致(snake_case 即 prompt 中的字面格式)。

export const SignalClassificationOutputV2Schema = Type.Object({
  is_feedback: Type.Boolean(),
  type: Type.Union([Type.Literal('correction'), Type.Literal('none')]),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  reason: Type.String(),
});
export type SignalClassificationOutputV2 = Static<typeof SignalClassificationOutputV2Schema>;
