/**
 * Zero-embedding, deterministic local lexical principle scorer (SPEC v0.4 §3.3).
 *
 * Pure function with zero I/O and no external dependencies. Reuses
 * `isShortContinuation` from `session-async-principle-selection.ts` so there is
 * a single source of truth for short-continuation detection.
 */
import { readLexicalSelection, writeLexicalSelection } from './session-selection-cache-store.js';
import type { ActivatedPrinciple } from '@principles/core/runtime';
import { isShortContinuation } from './session-async-principle-selection.js';

export interface ParsedTriggerPattern {
  readonly tools: readonly string[];
  readonly keywords: readonly string[];
}

export interface LexicalScoringInput {
  /** Current user prompt text for this turn. */
  readonly currentInstruction: string;
  /** Candidate activated principles for this turn (matches selectPromptDirectivesByTier). */
  readonly candidates: readonly ActivatedPrinciple[];
  /** Most recent tool call names (up to last 5 used). */
  readonly recentToolNames?: readonly string[];
  /** Dynamic activationIds included on the previous turn (score descending). */
  readonly previousDynamicActivationIds?: readonly string[];
  /** Consecutive short-continuation inheritances performed before this turn. */
  readonly consecutiveContinuationDepth?: number;
  /** Owner-pinned always-on principleIds excluded from dynamic capping and continuation counting. */
  readonly alwaysOnPrincipleIds?: ReadonlySet<string>;
}

export interface LexicalScoringConfig {
  readonly wTool: number;
  readonly wKw: number;
  readonly wLex: number;
  readonly relevanceThreshold: number;
  readonly excludedGenericTools: ReadonlySet<string>;
  readonly lexNormCap: number;
  readonly continuationInheritMax: number;
  readonly maxContinuationDepth: number;
  readonly continuationInheritScore: number;
  readonly maxDynamicItems: number;
}

export interface LexicalScoringOutput {
  readonly scores: ReadonlyMap<string, number>;
  readonly inheritedContinuation: boolean;
  readonly nextContinuationDepth: number;
}

export const DEFAULT_LEXICAL_SCORING_CONFIG: LexicalScoringConfig = {
  wTool: 0.20,
  wKw: 0.30,
  wLex: 0.50,
  relevanceThreshold: 0.14,
  excludedGenericTools: new Set([
    'read',
    'write',
    'edit',
    'exec',
    'bash',
    'sh',
    'grep',
    'glob',
    'ls',
    'find',
    'search',
    'run_command',
  ]),
  lexNormCap: 3.5,
  continuationInheritMax: 3,
  maxContinuationDepth: 3,
  continuationInheritScore: 0.15,
  maxDynamicItems: 5,
};

const MAX_RECENT_TOOLS = 5;

const STOPWORDS: ReadonlySet<string> = new Set([
  // English stopwords & chitchat fillers
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had',
  'her', 'was', 'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his',
  'how', 'its', 'may', 'new', 'now', 'old', 'see', 'two', 'who', 'did',
  'let', 'put', 'say', 'she', 'too', 'use', 'with', 'this', 'that', 'from',
  'they', 'will', 'have', 'what', 'when', 'your', 'been', 'more', 'into',
  'than', 'then', 'them', 'some', 'could', 'would', 'should', 'about',
  'which', 'their', 'there', 'where', 'here', 'just', 'also', 'very',
  'hello', 'hi', 'hey', 'thanks', 'thank', 'please', 'ok', 'okay', 'yes',
  'no', 'good', 'morning', 'afternoon', 'evening', 'night', 'bye', 'is',
  'in', 'on', 'at', 'to', 'of', 'or', 'as', 'by', 'be', 'it', 'an', 'do',
  'if', 'we', 'my', 'so', 'up', 'go', 'me', 'us', 'he', 'am',
  // Chinese 2-gram stopwords & chitchat fillers
  '你好', '您好', '早上', '上好', '下午', '晚上', '晚安', '谢谢', '感谢',
  '麻烦', '帮我', '请问', '什么', '怎么', '如何', '为什', '可以',
  '是否', '是不', '不是', '有没', '没有', '一个', '这个', '那个', '这些',
  '那些', '我们', '你们', '他们', '自己', '现在', '已经', '还是', '或者',
  '以及', '因为', '所以', '但是', '如果', '然后', '就是', '不要', '不能',
  '需要', '应该', '进行', '处理', '问题', '一下', '时候', '的话', '再见',
  '拜拜', '哈哈', '呵呵', '嗯嗯', '好的', '明白', '收到', '了解', '今天',
  '天气', '辛苦', '早安', '午安',
]);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function isTriggerDelimiter(code: number): boolean {
  return code === 0x2c || code === 0xff0c || code === 0x3b || code === 0xff1b;
}

function appendUniqueLowerTokens(segment: string, target: string[]): void {
  const len = segment.length;
  let i = 0;
  while (i < len) {
    while (i < len && isTriggerDelimiter(segment.charCodeAt(i))) i += 1;
    const start = i;
    while (i < len && !isTriggerDelimiter(segment.charCodeAt(i))) i += 1;
    if (i > start) {
      const normalized = segment.slice(start, i).trim().toLowerCase();
      if (normalized && !target.includes(normalized)) {
        target.push(normalized);
      }
    }
  }
}

/**
 * Deterministic parser for `principles.trigger_pattern` ("tool:t1,t2 | kw:k1,k2").
 * Never throws on malformed or non-string inputs.
 */
export function parseTriggerPattern(raw?: string): ParsedTriggerPattern {
  try {
    if (typeof raw !== 'string') return { tools: [], keywords: [] };
    const trimmed = raw.trim();
    if (!trimmed) return { tools: [], keywords: [] };

    const tools: string[] = [];
    const keywords: string[] = [];
    const nonEmptySegments: string[] = [];
    let hasStructuredPrefix = false;
    let start = 0;
    const len = trimmed.length;

    while (start <= len) {
      const sep = trimmed.indexOf('|', start);
      const end = sep === -1 ? len : sep;
      const segment = trimmed.slice(start, end).trim();
      start = sep === -1 ? len + 1 : sep + 1;
      if (!segment) continue;
      nonEmptySegments.push(segment);

      const c0 = segment.charCodeAt(0) | 0x20;
      if (c0 === 0x74 && segment.length >= 5 && segment.slice(0, 5).toLowerCase() === 'tool:') {
        hasStructuredPrefix = true;
        appendUniqueLowerTokens(segment.slice(5), tools);
      } else if (c0 === 0x6b && segment.length >= 3 && segment.slice(0, 3).toLowerCase() === 'kw:') {
        hasStructuredPrefix = true;
        appendUniqueLowerTokens(segment.slice(3), keywords);
      }
    }

    if (!hasStructuredPrefix) {
      for (const segment of nonEmptySegments) {
        appendUniqueLowerTokens(segment, keywords);
      }
    }
    return { tools, keywords };
  } catch {
    return { tools: [], keywords: [] };
  }
}

function isCjkCode(code: number): boolean {
  return code >= 0x4e00 && code <= 0x9fff;
}

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
}

function addTokensToSet(text: string, tokens: Set<string>): void {
  const lower = text.toLowerCase();
  const len = lower.length;
  let i = 0;

  while (i < len) {
    const code = lower.charCodeAt(i);
    if (isCjkCode(code)) {
      const start = i;
      i += 1;
      while (i < len && isCjkCode(lower.charCodeAt(i))) i += 1;
      if (i - start >= 2) {
        for (let j = start; j <= i - 2; j += 1) {
          const gram = lower.slice(j, j + 2);
          if (!STOPWORDS.has(gram)) tokens.add(gram);
        }
      }
    } else if (isAsciiAlnumCode(code)) {
      const start = i;
      i += 1;
      while (i < len && isAsciiAlnumCode(lower.charCodeAt(i))) i += 1;
      if (i - start >= 2) {
        const word = lower.slice(start, i);
        if (!STOPWORDS.has(word)) tokens.add(word);
      }
    } else {
      i += 1;
    }
  }
}

export function tokenizeToSet(text: string): Set<string> {
  const tokens = new Set<string>();
  addTokensToSet(text, tokens);
  return tokens;
}

function normalizeApplicability(applicability?: readonly string[]): string[] {
  if (!applicability || applicability.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of applicability) {
    if (typeof entry !== 'string') continue;
    const normalized = entry.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function resolveEffectiveConfig(overrides?: Partial<LexicalScoringConfig>): LexicalScoringConfig {
  if (!overrides) return DEFAULT_LEXICAL_SCORING_CONFIG;
  return {
    wTool: overrides.wTool ?? DEFAULT_LEXICAL_SCORING_CONFIG.wTool,
    wKw: overrides.wKw ?? DEFAULT_LEXICAL_SCORING_CONFIG.wKw,
    wLex: overrides.wLex ?? DEFAULT_LEXICAL_SCORING_CONFIG.wLex,
    relevanceThreshold: overrides.relevanceThreshold ?? DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold,
    excludedGenericTools: overrides.excludedGenericTools ?? DEFAULT_LEXICAL_SCORING_CONFIG.excludedGenericTools,
    lexNormCap: overrides.lexNormCap ?? DEFAULT_LEXICAL_SCORING_CONFIG.lexNormCap,
    continuationInheritMax: overrides.continuationInheritMax ?? DEFAULT_LEXICAL_SCORING_CONFIG.continuationInheritMax,
    maxContinuationDepth: overrides.maxContinuationDepth ?? DEFAULT_LEXICAL_SCORING_CONFIG.maxContinuationDepth,
    continuationInheritScore: overrides.continuationInheritScore ?? DEFAULT_LEXICAL_SCORING_CONFIG.continuationInheritScore,
    maxDynamicItems: overrides.maxDynamicItems ?? DEFAULT_LEXICAL_SCORING_CONFIG.maxDynamicItems,
  };
}

function computeRecentToolSet(
  recentToolNames: readonly string[] | undefined,
  excludedGenericTools: ReadonlySet<string>,
): Set<string> {
  const result = new Set<string>();
  if (!recentToolNames || recentToolNames.length === 0) return result;
  for (const name of recentToolNames.slice(-MAX_RECENT_TOOLS)) {
    if (typeof name !== 'string') continue;
    const normalized = name.trim().toLowerCase();
    if (!normalized || excludedGenericTools.has(normalized)) continue;
    result.add(normalized);
  }
  return result;
}

interface PreparedCandidate {
  readonly principle: ActivatedPrinciple;
  readonly index: number;
  readonly isAlwaysOn: boolean;
  readonly effectiveTools: readonly string[];
  readonly keywords: readonly string[];
  readonly tokenCount: number;
  readonly matchedQueryTokens: readonly string[];
}

// Tokenization is independent of the query/config. Rows are re-materialized by SQLite on each
// invocation, so match the values (not object identity). Keep no user prompts or durable index.
interface CandidateLexicon {
  readonly text: string; readonly pattern?: string;
  readonly applicability: readonly string[];
  readonly tools: readonly string[]; readonly keywords: readonly string[]; readonly tokens: ReadonlySet<string>;
}
const lexicons = new Map<string, CandidateLexicon>();
function lexiconFor(p: ActivatedPrinciple): CandidateLexicon {
  const app = p.applicability ?? [];
  const old = lexicons.get(p.activationId);
  if (old && old.text === p.text && old.pattern === p.triggerPattern &&
      old.applicability.length === app.length && app.every((v, i) => v === old.applicability[i])) return old;
  const parsed = parseTriggerPattern(p.triggerPattern);
  const keywords = parsed.keywords.length ? parsed.keywords : normalizeApplicability(app);
  const tokens = tokenizeToSet(p.text);
  for (const kw of keywords) addTokensToSet(kw, tokens);
  const entry = { text: p.text, pattern: p.triggerPattern, applicability: [...app], tools: parsed.tools, keywords, tokens };
  if (!old && lexicons.size >= 512) {
    const first = lexicons.keys().next();
    if (!first.done) lexicons.delete(first.value);
  }
  lexicons.set(p.activationId, entry);
  return entry;
}

function prepareCandidates(
  input: LexicalScoringInput,
  cfg: LexicalScoringConfig,
  queryTokens: ReadonlySet<string>,
): { readonly prepared: PreparedCandidate[]; readonly queryIdf: Map<string, number> } {
  const alwaysOnIds = input.alwaysOnPrincipleIds;
  const queryDf = new Map<string, number>();
  const queryTokenList = queryTokens.size > 0 ? [...queryTokens] : [];
  const prepared: PreparedCandidate[] = [];

  for (let index = 0; index < input.candidates.length; index += 1) {
    const principle = input.candidates[index];
    if (!principle) continue;
    const isAlwaysOn = alwaysOnIds !== undefined && alwaysOnIds.has(principle.principleId);
    const { tools, keywords, tokens } = lexiconFor(principle);
    const effectiveTools = tools.filter((tool) => !cfg.excludedGenericTools.has(tool));
    let matchedQueryTokens: string[] = [];
    for (let q = 0; q < queryTokenList.length; q += 1) {
      const token = queryTokenList[q];
      if (!token || !tokens.has(token)) continue;
      queryDf.set(token, (queryDf.get(token) ?? 0) + 1);
      if (matchedQueryTokens.length === 0) matchedQueryTokens = [token];
      else matchedQueryTokens.push(token);
    }
    prepared.push({
      principle,
      index,
      isAlwaysOn,
      effectiveTools,
      keywords,
      tokenCount: tokens.size,
      matchedQueryTokens,
    });
  }

  const corpusSize = input.candidates.length;
  const logNumerator = Math.log(corpusSize + 1);
  const queryIdf = new Map<string, number>();
  for (const [token, df] of queryDf) {
    queryIdf.set(token, logNumerator - Math.log(df + 1) + 1);
  }

  return { prepared, queryIdf };
}

function applyContinuationFallback(
  input: LexicalScoringInput,
  cfg: LexicalScoringConfig,
  scores: Map<string, number>,
): { readonly inheritedContinuation: boolean; readonly nextContinuationDepth: number } {
  const previousIds = input.previousDynamicActivationIds;
  const currentDepth = input.consecutiveContinuationDepth ?? 0;
  if (
    !previousIds
    || previousIds.length === 0
    || currentDepth >= cfg.maxContinuationDepth
    || !isShortContinuation(input.currentInstruction)
  ) {
    return { inheritedContinuation: false, nextContinuationDepth: 0 };
  }

  const alwaysOnIds = input.alwaysOnPrincipleIds;
  const eligibleIds = new Set(
    input.candidates
      .filter((principle) => alwaysOnIds === undefined || !alwaysOnIds.has(principle.principleId))
      .map((principle) => principle.activationId),
  );
  const seen = new Set<string>();
  const baseInheritScore = Math.max(
    cfg.continuationInheritScore,
    Math.min(1, cfg.relevanceThreshold + 0.01),
  );
  let rank = 0;
  for (const id of previousIds) {
    if (rank >= Math.min(cfg.continuationInheritMax, cfg.maxDynamicItems)) break;
    if (!eligibleIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    const inheritedScore = Math.max(
      cfg.relevanceThreshold,
      clamp01(baseInheritScore - 0.001 * rank),
    );
    scores.set(id, inheritedScore);
    rank += 1;
  }

  if (rank === 0) {
    return { inheritedContinuation: false, nextContinuationDepth: 0 };
  }
  return { inheritedContinuation: true, nextContinuationDepth: currentDepth + 1 };
}

/**
 * Pure local lexical scorer producing relevance scores in `[0, 1]` compatible
 * with `selectPromptDirectivesByTier`.
 */
export function scorePrinciplesLexically(
  input: LexicalScoringInput,
  config?: Partial<LexicalScoringConfig>,
): LexicalScoringOutput {
  const cfg = resolveEffectiveConfig(config);
  const scores = new Map<string, number>();
  if (input.candidates.length === 0) {
    return { scores, inheritedContinuation: false, nextContinuationDepth: 0 };
  }

  const lowerInstruction = input.currentInstruction.toLowerCase();
  const queryTokens = tokenizeToSet(input.currentInstruction);
  const recentTools = computeRecentToolSet(input.recentToolNames, cfg.excludedGenericTools);
  const { prepared, queryIdf } = prepareCandidates(input, cfg, queryTokens);

  const kwLexDenom = cfg.wKw + cfg.wLex;
  const wKwNoTool = kwLexDenom > 0 ? cfg.wKw / kwLexDenom : 0;
  const wLexNoTool = kwLexDenom > 0 ? cfg.wLex / kwLexDenom : 0;

  const situationalScored: { readonly activationId: string; readonly index: number; readonly score: number }[] = [];
  let anyAboveThreshold = false;

  for (const item of prepared) {
    if (item.isAlwaysOn) continue;

    let kwHits = 0;
    for (const kw of item.keywords) {
      if (lowerInstruction.includes(kw)) kwHits += 1;
    }
    const kwScore = item.keywords.length === 0
      ? 0
      : Math.min(1, kwHits / Math.min(3, item.keywords.length));

    let lexSumIdf = 0;
    for (const token of item.matchedQueryTokens) {
      lexSumIdf += queryIdf.get(token) ?? 0;
    }
    const lexScore = item.tokenCount === 0 || lexSumIdf === 0 || cfg.lexNormCap <= 0
      ? 0
      : Math.min(1, lexSumIdf / (Math.sqrt(item.tokenCount) * cfg.lexNormCap));

    let rawScore: number;
    if (item.effectiveTools.length > 0) {
      const toolScore = item.effectiveTools.some((tool) => recentTools.has(tool)) ? 1 : 0;
      rawScore = cfg.wTool * toolScore + cfg.wKw * kwScore + cfg.wLex * lexScore;
    } else {
      rawScore = wKwNoTool * kwScore + wLexNoTool * lexScore;
    }

    const score = clamp01(rawScore);
    scores.set(item.principle.activationId, score);
    if (score >= cfg.relevanceThreshold) {
      anyAboveThreshold = true;
      situationalScored.push({ activationId: item.principle.activationId, index: item.index, score });
    }
  }

  let inheritedContinuation = false;
  let nextContinuationDepth = 0;

  if (anyAboveThreshold) {
    const cap = Math.max(0, cfg.maxDynamicItems);
    if (situationalScored.length > cap) {
      situationalScored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
      for (let i = cap; i < situationalScored.length; i += 1) {
        const dropped = situationalScored[i];
        if (!dropped) continue;
        // When relevanceThreshold === 0, score 0 still passes `score >= 0` in
        // selectPromptDirectivesByTier; delete the entry so the cap is strictly
        // enforced as `unscored_while_scored_active`.
        if (cfg.relevanceThreshold === 0) {
          scores.delete(dropped.activationId);
        } else {
          scores.set(dropped.activationId, 0);
        }
      }
    }
  } else {
    ({ inheritedContinuation, nextContinuationDepth } = applyContinuationFallback(input, cfg, scores));
  }

  return { scores, inheritedContinuation, nextContinuationDepth };
}

// ── Bounded In-Memory Short-Continuation State Tracker ──────────────────────

export interface LexicalContinuationState {
  readonly lastDynamicIds: readonly string[];
  readonly continuationDepth: number;
  readonly lastRunId?: string;
}

interface InternalContinuationEntry extends LexicalContinuationState {
  readonly previousDynamicIds: readonly string[];
  readonly previousContinuationDepth: number;
}

export interface LexicalContinuationKey {
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly runId?: string;
  readonly hostKind?: string;
}

export interface RecordLexicalContinuationInput extends LexicalContinuationKey {
  readonly dynamicActivationIds: readonly string[];
  readonly nextContinuationDepth: number;
}

export const DEFAULT_MAX_CONTINUATION_SESSIONS = 128;

// In-memory fallback for anonymous, in-process invocations only.
export class LexicalContinuationTracker {
  private readonly entries = new Map<string, InternalContinuationEntry>();
  private readonly maxSessions: number;

  constructor(maxSessions: number = DEFAULT_MAX_CONTINUATION_SESSIONS) {
    this.maxSessions = Math.max(1, Math.trunc(maxSessions));
  }

  static makeSessionKey(workspaceDir: string, sessionId: string): string {
    return `${workspaceDir}\0${sessionId}`;
  }

  /**
   * Returns the prior state to feed into `scorePrinciplesLexically`.
   * When `runId` matches the last recorded run for this session, returns the
   * pre-run snapshot so retries evaluate identically.
   */
  get({ workspaceDir, sessionId, runId, hostKind }: LexicalContinuationKey): LexicalContinuationState | undefined {
    if (hostKind) return runId ? readLexicalSelection({ workspaceDir, hostKind, sessionId, runId }) : undefined;
    const key = LexicalContinuationTracker.makeSessionKey(workspaceDir, sessionId);
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    if (runId !== undefined && runId.length > 0 && existing.lastRunId === runId) {
      return {
        lastDynamicIds: existing.previousDynamicIds,
        continuationDepth: existing.previousContinuationDepth,
        lastRunId: existing.lastRunId,
      };
    }
    return {
      lastDynamicIds: existing.lastDynamicIds,
      continuationDepth: existing.continuationDepth,
      ...(existing.lastRunId !== undefined ? { lastRunId: existing.lastRunId } : {}),
    };
  }

  record(input: RecordLexicalContinuationInput): void {
    if (input.hostKind) {
      if (input.runId) writeLexicalSelection({
        workspaceDir: input.workspaceDir,
        hostKind: input.hostKind,
        sessionId: input.sessionId,
        runId: input.runId,
        ids: input.dynamicActivationIds,
        depth: input.nextContinuationDepth,
        maxSessions: this.maxSessions,
      });
      return;
    }
    const key = LexicalContinuationTracker.makeSessionKey(input.workspaceDir, input.sessionId);
    const existing = this.entries.get(key);
    const normalizedRunId = typeof input.runId === 'string' && input.runId.length > 0 ? input.runId : undefined;

    const sameRun = normalizedRunId !== undefined && existing !== undefined && existing.lastRunId === normalizedRunId;
    // Same-run re-scoring publishes the latest delivery, while the fixed
    // pre-run snapshot remains the basis for idempotent retries.
    const previousDynamicIds = sameRun ? existing.previousDynamicIds : existing?.lastDynamicIds ?? [];
    const previousContinuationDepth = sameRun ? existing.previousContinuationDepth : existing?.continuationDepth ?? 0;
    const nextDepth = Math.max(0, Math.trunc(input.nextContinuationDepth));
    const nextEntry: InternalContinuationEntry = {
      lastDynamicIds: [...input.dynamicActivationIds],
      continuationDepth: sameRun ? Math.min(nextDepth, previousContinuationDepth + 1) : nextDepth,
      ...(normalizedRunId !== undefined ? { lastRunId: normalizedRunId } : {}),
      previousDynamicIds,
      previousContinuationDepth,
    };

    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, nextEntry);
    while (this.entries.size > this.maxSessions) {
      const oldestKey = this.entries.keys().next().value;
      if (typeof oldestKey !== 'string') break;
      this.entries.delete(oldestKey);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

const defaultTracker = new LexicalContinuationTracker();

export function getDefaultLexicalContinuationTracker(): LexicalContinuationTracker {
  return defaultTracker;
}

/** Test-only helper to clear the default in-memory continuation tracker. */
export function resetLexicalContinuationTracker(): void {
  defaultTracker.clear();
}
