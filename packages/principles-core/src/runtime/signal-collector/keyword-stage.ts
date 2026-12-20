import type {
  UnifiedKeywordStore, MatchedPrecision, CueCandidate, CueMatch, CueTargetInput, CueTermInput,
} from './types.js';

export interface KeywordScanResult {
  matched: boolean;
  matchedTerms: string[];
  matchedPrecision: MatchedPrecision;
  needsLlmConfirmation: boolean;
  suggestedType: 'correction' | null;
  /**
   * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1: candidate attribution of THIS scan —
   * one entry per valid target, each holding the non-overlapping valid hits
   * with half-open UTF-16 ranges in the original input. §6.2.2：分流与归因来自
   * 同一次扫描（每个有效命中都是确认候选）。
   */
  readonly candidates: readonly CueCandidate[];
  /**
   * Keyword-store snapshot revision that produced `candidates`. Trace and
   * refresh only; it is not the admission rule version (§5.2).
   */
  readonly storeRevision: number;
}

/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换：每个词库命中现在都是候选，
 * 由宿主既有的确认路径（Stage 2 / 批量确认）裁决——不再有高精度直达 STRONG。
 *
 * 保留自 former P-1 防护：引号保护（只在成对引号内出现的命中不是 Owner 在说话；
 * 既不成为候选也不消耗发现路径）。移除：第三人称/否定/假设语法特判——它们只为
 * 把 HIGH 命中从直达通道降级而存在；直达通道消失后，这些语境由裁判（而非匹配器）
 * 判定。输入大小与宿主来源约束在宿主层，未触及。
 */
interface QuotedRange {
  start: number;
  end: number;
}

/** 成对引号：中文引号、书名式引号、反引号与 ASCII 双引号。 */
const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['`', '`'],
  ['"', '"'],
];

function findQuotedRanges(text: string): QuotedRange[] {
  const ranges: QuotedRange[] = [];
  for (const [open, close] of QUOTE_PAIRS) {
    let from = 0;
    while (from < text.length) {
      const openIndex = text.indexOf(open, from);
      if (openIndex < 0) break;
      const closeIndex = text.indexOf(close, openIndex + open.length);
      if (closeIndex < 0) break;
      ranges.push({ start: openIndex + open.length, end: closeIndex });
      from = closeIndex + close.length;
    }
  }
  return ranges;
}

function isInsideQuotes(start: number, end: number, ranges: readonly QuotedRange[]): boolean {
  return ranges.some((range) => start >= range.start && end <= range.end);
}

/**
 * Every occurrence start, including ones that start inside the previous
 * occurrence. §6.2.2：这是现在唯一的存在集——候选分流与归因读同一组位置，
 * 两者不可能描述不同的匹配。
 */
function findOverlappingOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    positions.push(index);
    from = index + 1;
  }
  return positions;
}

// ── SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1 · shared candidate detection ───────
//
// ONE scan pass produces the per-cue facts below. Two projections read them:
// the §6.2.2 candidate-only routing (every valid hit is a confirmation
// candidate) and the candidate attribution. Neither projection re-scans the
// text, so a candidate and the routing can never describe different matches.

/** The only target of the first scenario: Owner correction detection. */
export const CORRECTION_CUE_TARGET_ID = 'correction';

interface CueScanFacts {
  readonly cueId: string;
  /** Store key, verbatim — the legacy `matchedTerms` echo it. */
  readonly term: string;
  /** Start indices (normalized space) of the valid hits, ascending. */
  readonly validStarts: readonly number[];
  /** UTF-16 length of the lowercased needle, i.e. of every match. */
  readonly matchLength: number;
}

interface NormalizedInput {
  readonly normalized: string;
  readonly quotedRanges: readonly QuotedRange[];
  /** Maps a half-open normalized range to the same range in the ORIGINAL input. */
  readonly toSourceRange: (start: number, end: number) => { start: number; end: number };
}

/**
 * The pre-2A normalization (`trim().toLowerCase()`) is kept verbatim so the
 * legacy routing cannot move. What is new is the position mapping: `trim` only
 * shifts the origin, and `toLowerCase` is index-preserving except for the rare
 * code points whose lowercase form has another UTF-16 length (U+0130 `İ` →
 * `i̇`). Equal lengths take the allocation-free identity path; otherwise every
 * normalized index is mapped back to the code point that produced it. Default
 * case conversion applies every mapping per code point, so the map always has
 * exactly `normalized.length` entries — there is deliberately NO fallback here:
 * a silent identity mapping would hand back wrong positions instead of a
 * candidate a consumer can see is malformed.
 */
function normalizeInput(text: string): NormalizedInput {
  const trimmed = text.trim();
  const normalized = trimmed.toLowerCase();
  const quotedRanges = findQuotedRanges(normalized);
  const leading = text.length - text.trimStart().length;
  if (normalized.length === trimmed.length) {
    return {
      normalized,
      quotedRanges,
      toSourceRange: (start, end) => ({ start: leading + start, end: leading + end }),
    };
  }
  const sourceStart: number[] = [];
  const sourceEnd: number[] = [];
  let source = leading;
  for (const codePoint of trimmed) {
    const lowerLength = codePoint.toLowerCase().length;
    const codePointEnd = source + codePoint.length;
    for (let i = 0; i < lowerLength; i += 1) {
      sourceStart.push(source);
      sourceEnd.push(codePointEnd);
    }
    source = codePointEnd;
  }
  return {
    normalized,
    quotedRanges,
    toSourceRange: (start, end) => ({ start: sourceStart[start] as number, end: sourceEnd[end - 1] as number }),
  };
}

function scanCueTerms(input: NormalizedInput, cues: readonly CueTermInput[]): CueScanFacts[] {
  const facts: CueScanFacts[] = [];
  for (const cue of cues) {
    const lowered = cue.term.toLowerCase();
    const matchLength = lowered.length;
    // §6.2.2：所有词同样扫描——词库 precision 不再分流任何东西。存在集枚举
    // 自重叠出现（被长语遮挡的重复仍被归因：`xxababa` 保留 `xxab` 与后面的
    // `aba`）；只在引号内出现的命中不是有效命中（掩码保留位置、只撤回该次
    // 出现），引号保护对每个词一致。
    const candidateOccurrences = findOverlappingOccurrences(input.normalized, lowered);
    const validStarts = candidateOccurrences.filter(
      (index) => !isInsideQuotes(index, index + matchLength, input.quotedRanges),
    );
    facts.push({ cueId: cue.cueId, term: cue.term, validStarts, matchLength });
  }
  return facts;
}

/**
 * §3.1 attribution, per target: order the valid hits by match length (desc),
 * start (asc), then stable cue identity, and keep each non-overlapping range in
 * turn. The same cue contributes once however often it repeats; a repetition
 * whose first occurrence lost to a longer phrase may still be kept on its own.
 * Attribution never crosses targets.
 */
function attributeValidHits(
  facts: readonly CueScanFacts[],
  toSourceRange: NormalizedInput['toSourceRange'],
): CueMatch[] {
  const hits: { cueId: string; start: number; end: number; source: { start: number; end: number } }[] = [];
  for (const fact of facts) {
    for (const start of fact.validStarts) {
      const end = start + fact.matchLength;
      hits.push({ cueId: fact.cueId, start, end, source: toSourceRange(start, end) });
    }
  }
  hits.sort((a, b) =>
    (b.end - b.start) - (a.end - a.start)
    || a.start - b.start
    || (a.cueId < b.cueId ? -1 : a.cueId > b.cueId ? 1 : 0));
  const kept: CueMatch[] = [];
  const usedCues = new Set<string>();
  for (const hit of hits) {
    if (usedCues.has(hit.cueId)) continue;
    // Overlap is decided in ORIGINAL-input coordinates: a case mapping that
    // expands one code point (U+0130) can fold two distinct normalized ranges
    // onto the same original range, and the output contract is non-overlap in
    // the original input.
    const overlaps = kept.some((k) => hit.source.start < k.end && k.start < hit.source.end);
    if (overlaps) continue;
    kept.push({ cueId: hit.cueId, ...hit.source });
    usedCues.add(hit.cueId);
  }
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

/**
 * §3.1 detect — pure and domain-neutral. The production correction target and
 * any later target offer their valid cues to this one function; it is the only
 * matching/attribution path, so a second domain needs no second matcher.
 * Matching starts no model, writes nothing and creates no Pain.
 */
export function detectCueCandidates(text: string, targets: readonly CueTargetInput[]): readonly CueCandidate[] {
  const input = normalizeInput(text);
  const factsByTarget = new Map<string, readonly CueScanFacts[]>();
  for (const target of targets) {
    factsByTarget.set(target.targetId, scanCueTerms(input, target.terms));
  }
  const candidates: CueCandidate[] = [];
  for (const [targetId, facts] of factsByTarget) {
    candidates.push({ targetId, matches: attributeValidHits(facts, input.toSourceRange) });
  }
  return candidates;
}

/** The production target: every entry of the shared store, keyed by its store key. */
function correctionTarget(store: UnifiedKeywordStore): CueTargetInput {
  const terms: CueTermInput[] = [];
  for (const term of Object.keys(store.terms)) {
    if (!Object.hasOwn(store.terms, term)) continue;  // rc-5
    const kw = store.terms[term];
    if (!kw) continue;
    terms.push({ cueId: kw.cueId ?? term, term, precision: kw.precision === 'high' ? 'high' : 'ambiguous' });
  }
  return { targetId: CORRECTION_CUE_TARGET_ID, terms };
}

/**
 * The legacy routing, derived from the same scan facts. Kept apart from the
 * attribution on purpose: 2A does not let the new attribution replace the
 * high-precision, ambiguous or zero-hit split (SPEC §9, phase 2A).
 */
function projectLegacyRouting(facts: readonly CueScanFacts[]): Omit<KeywordScanResult, 'candidates' | 'storeRevision'> {
  // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2：每个有效命中都是宿主确认路径的
  // 候选——不再有高精度直达 STRONG，也不再有语法降级。引号保护已在
  // scanCueTerms 完成（只在引号内的命中到不了这里）。
  const matchedTerms: string[] = [];
  for (const fact of facts) {
    if (fact.validStarts.length > 0) matchedTerms.push(fact.term);
  }

  if (matchedTerms.length > 0) {
    return {
      matched: true,
      matchedTerms,
      matchedPrecision: 'ambiguous',
      needsLlmConfirmation: true,
      suggestedType: 'correction',
    };
  }

  return {
    matched: false,
    matchedTerms: [],
    matchedPrecision: null,
    needsLlmConfirmation: true,
    suggestedType: null,
  };
}

/**
 * Stage 1: 同步关键词快扫。零成本,纯函数。
 *
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换：每个命中都是候选——不再有
 * 高精度直达；分流结果 `matchedPrecision` 为 'ambiguous'（或 null），确认由
 * 宿主配置决定。只在引号内出现的命中仍不产生候选（零命中 discovery 保留）。
 *
 * 同一次匹配同时给出分流与 §3.1 `candidates`——固定目标 `correction` 的有效
 * 命中与原输入区间。
 */
export function scanKeywords(text: string, store: UnifiedKeywordStore): KeywordScanResult {
  const input = normalizeInput(text);
  const facts = scanCueTerms(input, correctionTarget(store).terms);
  return {
    ...projectLegacyRouting(facts),
    candidates: [{ targetId: CORRECTION_CUE_TARGET_ID, matches: attributeValidHits(facts, input.toSourceRange) }],
    storeRevision: store.version,
  };
}
