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
   * with half-open UTF-16 ranges in the original input. Additive in 2A: the
   * legacy high / ambiguous / zero-hit routing above is unchanged.
   */
  readonly candidates: readonly CueCandidate[];
  /**
   * Keyword-store snapshot revision that produced `candidates`. Trace and
   * refresh only; it is not the admission rule version (§5.2).
   */
  readonly storeRevision: number;
}

/**
 * SPEC v0.3 §3.2.2 P-1 位置/引用防护。
 *
 * 关键词匹配仍是「裸子串」语义（不引入 NLP 框架），但命中能否直达 STRONG
 * 由四个确定性条件共同决定：
 * - 引号内：不单独构成 STRONG，也不作为候选上报（零命中 discovery 保留）；
 * - 第三人称转述前缀（他说 / 据说 / 文档写着…）：降级 ambiguous；
 * - 否定前置（并不是 / 没让你 / 我不是让你…）：降级 ambiguous；
 * - 假设/条件前置（如果 / 假如 / 要是 / 假设 / 万一…）：降级 ambiguous——
 *   「如果这是错的」陈述的是假设，不是 Owner 的事实断言。条件复句中条件约束
 *   整句，所以同句内（句末标点前）后置小句里的事实断言同样降级。
 *
 * 降级词表（我说的是 / 都说了）由词库 precision 负责（单一真理源），这里
 * 不重复判断。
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

const CLAUSE_BOUNDARIES = new Set([
  '。', '！', '？', '；', '\n', '，', '、', '：', ':', ';', ',', '!', '?', '.',
]);

/** 句末边界：条件语境的跨小句回溯只在本句内，不跨句。 */
const SENTENCE_BOUNDARIES = new Set(['。', '！', '？', '\n']);

const THIRD_PERSON_PREFIX = /(?:他|她|它|有人|别人|旁人|同事|朋友|领导|客户|网友|用户)(?:说|说过|称|提到|认为|表示)|(?:文档|注释|日志|报错|错误信息|README)(?:里|上面|中)?(?:说|写着|写道|提到)|(?:据说|听说)/u;

const NEGATION_ENDING = /(?:并不是|不是|没有|没|别|不|非)$/u;
/** 假设/条件标记必须位于当前小句句首：`要不是这是错的` 不构成假设语境。 */
const HYPOTHETICAL_PREFIX = /^(?:如果|假如|要是|假设|万一)/u;
const PRONOUN_ENDING = /(?:我|你|他|她|我们|你们|他们|并|也|都|就|可|但|而|却|还|又)$/u;
const NEGATION_INITIAL_TERM = /^(?:不是|没|没有|别让)/u;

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

/** 命中词所在的当前小句前缀（回溯到最近的标点/换行）。 */
function clausePrefix(text: string, index: number): string {
  let start = index;
  while (start > 0 && !CLAUSE_BOUNDARIES.has(text[start - 1] ?? '')) start -= 1;
  return text.slice(start, index);
}

function sentenceStartIndex(text: string, index: number): number {
  let start = index;
  while (start > 0 && !SENTENCE_BOUNDARIES.has(text[start - 1] ?? '')) start -= 1;
  return start;
}

function hasThirdPersonPrefix(prefix: string): boolean {
  return THIRD_PERSON_PREFIX.test(prefix);
}

function hasNegationPrefix(prefix: string, term: string): boolean {
  if (NEGATION_ENDING.test(prefix)) return true;
  // 「我不是让你」「我没让你」：否定词是命中词自身的一部分，前置人称/副词才构成否定语境。
  return PRONOUN_ENDING.test(prefix) && NEGATION_INITIAL_TERM.test(term);
}

function hasHypotheticalPrefix(prefix: string): boolean {
  return HYPOTHETICAL_PREFIX.test(prefix);
}

/**
 * 中文条件复句里，条件约束整句：同一句内、命中词之前只要有一个小句以假设/条件
 * 标记开头，命中词就处在条件语境中。只在本句内回溯（句末标点切断），所以
 * `如果方向反了。这是错的` 不受影响；`这是错的，如果要改就改`（纠正在前、
 * 条件在后）也不受影响。
 */
function hasHypotheticalClauseInSentence(text: string, index: number): boolean {
  const sentenceStart = sentenceStartIndex(text, index);
  let clauseStart = sentenceStart;
  for (let i = sentenceStart; i < index; i += 1) {
    if (!CLAUSE_BOUNDARIES.has(text[i] ?? '')) continue;
    if (hasHypotheticalPrefix(text.slice(clauseStart, i))) return true;
    clauseStart = i + 1;
  }
  return false;
}

function findOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    positions.push(index);
    from = index + needle.length;
  }
  return positions;
}

/**
 * Every occurrence start, including ones that start inside the previous
 * occurrence. Used for candidate attribution only; the legacy routing keeps
 * the non-overlapping set of findOccurrences so its P-1 classification cannot
 * move.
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

type HighHitDisposition = 'strong' | 'downgraded' | 'quoted';

function classifyHighOccurrence(
  normalizedText: string,
  term: string,
  occurrence: { index: number; quotedRanges: readonly QuotedRange[] },
): HighHitDisposition {
  const { index, quotedRanges } = occurrence;
  const end = index + term.length;
  if (isInsideQuotes(index, end, quotedRanges)) return 'quoted';
  const prefix = clausePrefix(normalizedText, index);
  if (hasThirdPersonPrefix(prefix)) return 'downgraded';
  if (hasNegationPrefix(prefix, term)) return 'downgraded';
  if (hasHypotheticalPrefix(prefix)) return 'downgraded';
  if (hasHypotheticalClauseInSentence(normalizedText, index)) return 'downgraded';
  return 'strong';
}

// ── SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1 · shared candidate detection ───────
//
// ONE scan pass produces the per-cue facts below. Two projections read them:
// the legacy high / ambiguous / zero-hit routing (unchanged in 2A) and the
// candidate attribution. Neither projection re-scans the text, so a candidate
// and the legacy result can never describe different matches.

/** The only target of the first scenario: Owner correction detection. */
export const CORRECTION_CUE_TARGET_ID = 'correction';

interface CueScanFacts {
  readonly cueId: string;
  /** Store key, verbatim — the legacy `matchedTerms` echo it. */
  readonly term: string;
  readonly precision: 'high' | 'ambiguous';
  /** high only: at least one occurrence cleared every P-1 guard. */
  readonly hasStrong: boolean;
  /** high only: at least one occurrence was downgraded by a P-1 guard. */
  readonly hasDowngraded: boolean;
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
    // The legacy routing keeps the pre-2A occurrence set (non-overlapping
    // stepping). The attribution enumerates self-overlapping occurrences as
    // well, so a repetition hidden behind a longer phrase is still attributed
    // (`xxababa` keeps `xxab` AND the later `aba`).
    const legacyStarts = new Set(findOccurrences(input.normalized, lowered));
    const candidateOccurrences = findOverlappingOccurrences(input.normalized, lowered);
    if (cue.precision === 'high') {
      let hasStrong = false;
      let hasDowngraded = false;
      // One classification per position: the attribution set is a superset of
      // the legacy set, so every position is classified once and the legacy
      // flags read only the positions the legacy routing always considered.
      // A quoted-only occurrence is not a valid hit for attribution either:
      // masking keeps positions, it only withdraws the occurrence.
      const validStarts: number[] = [];
      for (const index of candidateOccurrences) {
        const disposition = classifyHighOccurrence(input.normalized, lowered, {
          index,
          quotedRanges: input.quotedRanges,
        });
        if (disposition !== 'quoted') validStarts.push(index);
        if (!legacyStarts.has(index)) continue;
        if (disposition === 'strong') hasStrong = true;
        if (disposition === 'downgraded') hasDowngraded = true;
      }
      facts.push({ cueId: cue.cueId, term: cue.term, precision: 'high', hasStrong, hasDowngraded, validStarts, matchLength });
      continue;
    }
    const validStarts = candidateOccurrences.filter(
      (index) => !isInsideQuotes(index, index + matchLength, input.quotedRanges),
    );
    facts.push({ cueId: cue.cueId, term: cue.term, precision: 'ambiguous', hasStrong: false, hasDowngraded: false, validStarts, matchLength });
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
  let highHit: { term: string } | null = null;
  const ambiguousHits: { term: string }[] = [];

  for (const fact of facts) {
    if (fact.precision === 'high') {
      if (fact.hasStrong) {
        // 不 break，遍历所有 high 命中。
        highHit = { term: fact.term };
      } else if (fact.hasDowngraded) {
        // 第三人称/否定语境命中仍是候选，但必须经 Stage 2 确认。
        ambiguousHits.push({ term: fact.term });
      }
      // quoted-only: 不进入任何结果（引号内不单独构成信号，也不消耗候选）。
      continue;
    }
    // P2-1: quote protection applies to EVERY precision, not just high. A
    // phrase that only appears inside a quotation is not the Owner speaking;
    // at least one occurrence must be outside the paired quotes.
    if (fact.validStarts.length > 0) {
      ambiguousHits.push({ term: fact.term });
    }
  }

  if (highHit) {
    return {
      matched: true,
      matchedTerms: [highHit.term],
      matchedPrecision: 'high',
      needsLlmConfirmation: false,
      suggestedType: 'correction',
    };
  }

  if (ambiguousHits.length > 0) {
    return {
      matched: true,
      matchedTerms: ambiguousHits.map((h) => h.term),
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
 * 精度分级：
 * - 命中 high 精度词且通过 P-1 防护 → 直接判定,不走 LLM
 * - 命中 ambiguous 词 / 被 P-1 降级的 high 命中 → 仅作候选,强制过 LLM
 * - 引号内 high 命中 → 不产生候选（保留零命中 discovery 路径）
 *
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.1（2A）：同一次匹配同时给出上述既有
 * 分流和 `candidates`——固定目标 `correction` 的有效命中与原输入区间。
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
