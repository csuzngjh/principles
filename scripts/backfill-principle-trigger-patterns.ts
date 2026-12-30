#!/usr/bin/env node
/**
 * Offline idempotent backfill script for `principles.trigger_pattern` synonyms.
 *
 * Implements SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 v0.4 §6.2 & §7.2:
 *   - Reads active prompt-channel principles from `<workspace>/.pd/state.db`.
 *   - Selects only principles with empty `trigger_pattern` or `< 4` parsed keywords.
 *   - Generates colloquial bilingual synonyms via an injectable LLM generator
 *     (CLI default reads `<workspace>/.pd/config.yaml`, fail-closed if unavailable).
 *   - Filters stopwords, small-talk guard words, and corpus high-DF terms (`DF > dfThreshold`),
 *     preserves existing `tool:...` segments, and caps total keywords at 12.
 *   - Dry-run by default (zero DB writes); `--apply` exports a rollback snapshot JSON
 *     to `<workspace>/.tmp/trigger-pattern-backfill-snapshot-<timestamp>.json` before
 *     executing ONLY `UPDATE principles SET trigger_pattern = ? WHERE id = ?`.
 *   - Single-item LLM failures are isolated (EP-03): logged, skipped, and surfaced
 *     as `ok: false` / `partialFailure: true` / `failedCount > 0`.
 *   - `--rollback <snapshot.json>` atomically restores exact `oldTriggerPattern` values (including `NULL`).
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import * as yaml from 'js-yaml';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';

export const MAX_KEYWORDS_PER_PRINCIPLE = 12;
export const MIN_EXISTING_KEYWORDS_THRESHOLD = 4;
export const DEFAULT_MAX_CONCURRENCY = 2;
export const DEFAULT_DF_THRESHOLD = 0.20;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LOCAL_LLM_ENDPOINT = 'http://127.0.0.1:11434/v1/chat/completions';
const SQL_IN_CHUNK_SIZE = 500;

const BUILTIN_STOPWORDS: ReadonlySet<string> = new Set([
  // Chinese stopwords & overly generic filler words
  '的', '了', '和', '与', '或', '及', '在', '是', '有', '对', '为', '以', '将', '把', '被',
  '给', '让', '使', '从', '到', '向', '按', '通过', '进行', '处理', '执行', '使用', '利用',
  '需要', '应该', '必须', '可以', '可能', '如果', '否则', '因为', '所以', '但是', '而且',
  '或者', '以及', '这个', '那个', '这些', '那些', '一个', '一种', '问题', '情况', '时候',
  '方式', '方法', '内容', '信息', '结果', '注意', '确保', '避免', '不要', '不能', '我们',
  '你们', '他们', '什么', '怎么', '如何', '为什么', '哪个', '哪些', '这样', '那样', '相关',
  '操作', '步骤', '检查', '修改', '代码', '文件',
  // English stopwords & overly generic words
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one',
  'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'its', 'may', 'new', 'now', 'old',
  'see', 'two', 'who', 'did', 'let', 'put', 'say', 'she', 'too', 'use', 'with', 'this', 'that',
  'from', 'they', 'will', 'have', 'been', 'more', 'when', 'what', 'your', 'into', 'than',
  'then', 'them', 'some', 'such', 'only', 'also', 'very', 'just', 'should', 'must', 'need',
  'make', 'like', 'over', 'does', 'done', 'about', 'after', 'before', 'while', 'where',
  'which', 'would', 'could', 'there', 'their', 'these', 'those', 'always', 'never', 'every',
  'each', 'using', 'used', 'being', 'here', 'other', 'same', 'sure', 'please', 'help', 'want',
  'give', 'take', 'keep', 'good', 'well', 'know', 'think', 'file', 'code', 'check', 'change',
]);

const SMALL_TALK_GUARD_WORDS: ReadonlySet<string> = new Set([
  // Chinese small-talk terms
  '你好', '您好', '哈喽', '早安', '早上好', '中午好', '下午好', '晚上好', '晚安',
  '谢谢', '感谢', '多谢', '不客气', '拜拜', '再见', '在吗', '在不', '吃饭了吗',
  '天气', '天气怎么样', '讲个笑话', '笑话', '聊聊', '聊天', '闲聊', '辛苦了',
  '没事', '没关系', '哈哈', '哈哈哈', '呵呵', '嘿嘿', '嗯嗯', '哦哦',
  // English small-talk terms
  'hello', 'hi', 'hey', 'greetings', 'good morning', 'good afternoon', 'good evening',
  'good night', 'thanks', 'thank you', 'thx', 'bye', 'goodbye', 'see you', 'how are you',
  'whats up', "what's up", 'joke', 'weather', 'chat', 'lol', 'haha', 'hehe', 'nice',
  'cool', 'awesome', 'great', 'no worries', 'youre welcome', "you're welcome",
]);

const SYSTEM_PROMPT = [
  'You generate concise colloquial trigger keywords (Chinese and English) for an engineering behavioral principle.',
  'Return ONLY a JSON object with this exact shape: {"keywords": ["kw1", "kw2", ...]}',
  'Rules:',
  '- Provide 8 to 12 concrete, task-specific synonyms or user-phrasing triggers.',
  '- Include both Chinese and English keywords when natural.',
  '- Avoid generic stopwords (e.g. code, file, check, 代码, 文件, 检查, 处理, 修改).',
  '- Avoid small-talk words (e.g. hello, thanks, 你好, 谢谢, 闲聊).',
  '- Each keyword should be short (2-20 characters), no prose, no explanations.',
].join('\n');

export interface BackfillCliArgs {
  readonly mode: 'dry-run' | 'apply' | 'rollback';
  readonly workspaceDir: string;
  readonly rollbackPath?: string;
  readonly maxConcurrency: number;
  readonly dfThreshold: number;
}

export interface ParsedTriggerPattern {
  readonly tools: readonly string[];
  readonly keywords: readonly string[];
}

export interface PrincipleRecord {
  readonly id: string;
  readonly text: string;
  readonly triggerPattern: string | null;
}

export type KeywordRejectionReason = 'too_short' | 'stopword' | 'small_talk_guard' | 'high_df';

export interface RejectedKeywordEntry {
  readonly keyword: string;
  readonly reason: KeywordRejectionReason;
  readonly dfRatio?: number;
}

export interface FilterCandidateKeywordsInput {
  readonly candidates: readonly string[];
  readonly documentFrequencyRatio: ReadonlyMap<string, number>;
  readonly dfThreshold: number;
  readonly existingKeywords?: readonly string[];
  readonly maxKeywords?: number;
}

export interface FilterCandidateKeywordsResult {
  readonly accepted: readonly string[];
  readonly rejected: readonly RejectedKeywordEntry[];
}

export interface BackfillSnapshotEntry {
  readonly id: string;
  readonly oldTriggerPattern: string | null;
  readonly newTriggerPattern: string;
}

export interface BackfillSnapshot {
  readonly workspaceDir: string;
  readonly createdAt: string;
  readonly entries: readonly BackfillSnapshotEntry[];
}

export interface BackfillItemFailure {
  readonly id: string;
  readonly reason: string;
}

export interface BackfillItemPreview {
  readonly id: string;
  readonly oldTriggerPattern: string | null;
  readonly newTriggerPattern: string;
  readonly preservedTools: readonly string[];
  readonly existingKeywords: readonly string[];
  readonly acceptedKeywords: readonly string[];
  readonly rejectedKeywords: readonly RejectedKeywordEntry[];
  readonly wouldUpdate: boolean;
}

export interface BackfillRunOptions {
  readonly workspaceDir: string;
  readonly apply?: boolean;
  readonly maxConcurrency?: number;
  readonly dfThreshold?: number;
  readonly generateKeywords: (principle: PrincipleRecord) => Promise<string[]>;
  readonly now?: () => Date;
}

export interface BackfillRunResult {
  readonly ok: boolean;
  readonly mode: 'dry-run' | 'apply';
  readonly partialFailure: boolean;
  readonly totalActivePrinciples: number;
  readonly eligibleCount: number;
  readonly skippedCount: number;
  readonly updatedCount: number;
  readonly conflictCount: number;
  readonly failedCount: number;
  readonly snapshotPath?: string;
  readonly items: readonly BackfillItemPreview[];
  readonly failures: readonly BackfillItemFailure[];
  readonly warnings: readonly string[];
}

export interface RollbackOptions {
  readonly workspaceDir: string;
  readonly snapshotPath: string;
}

export interface RollbackResult {
  readonly ok: boolean;
  readonly restoredCount: number;
  readonly missingIds: readonly string[];
  readonly skippedModifiedIds: readonly string[];
  readonly snapshotPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase();
}

function dedupeNormalized(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const token = normalizeToken(raw);
    if (token.length === 0 || seen.has(token)) continue;
    seen.add(token);
    result.push(token);
  }
  return result;
}

function splitPatternItems(raw: string): string[] {
  return dedupeNormalized(raw.split(/[,，;；]+/u));
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { readonly value: string; readonly consumedNext: boolean } {
  const arg = argv[index] ?? '';
  const prefix = `${flag}=`;
  if (arg.startsWith(prefix)) {
    const value = arg.slice(prefix.length).trim();
    if (value.length === 0) {
      throw new Error(`Missing value for ${flag}; nextAction=provide a non-empty value for ${flag}`);
    }
    return { value, consumedNext: false };
  }
  const next = argv[index + 1];
  if (typeof next !== 'string' || next.trim().length === 0 || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}; nextAction=provide a value after ${flag}`);
  }
  return { value: next.trim(), consumedNext: true };
}

function parseMaxConcurrency(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --max-concurrency '${raw}'; nextAction=pass a finite positive integer`);
  }
  return Math.max(1, Math.floor(parsed));
}

function parseDfThreshold(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    throw new Error(`Invalid --df-threshold '${raw}'; nextAction=pass a number in (0, 1]`);
  }
  return parsed;
}

export function parseCliArgs(argv: readonly string[]): BackfillCliArgs {
  let workspaceDir: string | undefined;
  let rollbackPath: string | undefined;
  let explicitApply = false;
  let explicitDryRun = false;
  let maxConcurrency = DEFAULT_MAX_CONCURRENCY;
  let dfThreshold = DEFAULT_DF_THRESHOLD;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--apply') {
      explicitApply = true;
      continue;
    }
    if (arg === '--dry-run') {
      explicitDryRun = true;
      continue;
    }
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const parsed = readFlagValue(argv, i, '--workspace');
      workspaceDir = parsed.value;
      if (parsed.consumedNext) i += 1;
      continue;
    }
    if (arg === '--rollback' || arg.startsWith('--rollback=')) {
      const parsed = readFlagValue(argv, i, '--rollback');
      rollbackPath = parsed.value;
      if (parsed.consumedNext) i += 1;
      continue;
    }
    if (arg === '--max-concurrency' || arg.startsWith('--max-concurrency=')) {
      const parsed = readFlagValue(argv, i, '--max-concurrency');
      maxConcurrency = parseMaxConcurrency(parsed.value);
      if (parsed.consumedNext) i += 1;
      continue;
    }
    if (arg === '--df-threshold' || arg.startsWith('--df-threshold=')) {
      const parsed = readFlagValue(argv, i, '--df-threshold');
      dfThreshold = parseDfThreshold(parsed.value);
      if (parsed.consumedNext) i += 1;
      continue;
    }
    throw new Error(`Unknown CLI argument '${arg}'; nextAction=use --workspace, --dry-run, --apply, --rollback, --max-concurrency, or --df-threshold`);
  }

  if (!workspaceDir) {
    throw new Error('Missing required --workspace <dir>; nextAction=pass --workspace <path-to-workspace>');
  }
  if (explicitApply && explicitDryRun) {
    throw new Error('Cannot combine --apply and --dry-run; nextAction=choose either --dry-run or --apply');
  }
  if (rollbackPath !== undefined && (explicitApply || explicitDryRun)) {
    throw new Error('Cannot combine --rollback with --apply or --dry-run; nextAction=run --rollback by itself with --workspace');
  }

  const mode: BackfillCliArgs['mode'] = rollbackPath !== undefined
    ? 'rollback'
    : (explicitApply ? 'apply' : 'dry-run');

  return {
    mode,
    workspaceDir: path.resolve(workspaceDir),
    ...(rollbackPath !== undefined ? { rollbackPath: path.resolve(rollbackPath) } : {}),
    maxConcurrency,
    dfThreshold,
  };
}

export function parseTriggerPatternLocal(raw: string | null | undefined): ParsedTriggerPattern {
  if (typeof raw !== 'string') {
    return { tools: [], keywords: [] };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { tools: [], keywords: [] };
  }

  const tools: string[] = [];
  const keywords: string[] = [];
  let sawLabeledSegment = false;

  for (const segment of trimmed.split('|')) {
    const clean = segment.trim();
    if (clean.length === 0) continue;
    const toolMatch = /^tool\s*:(.*)$/iu.exec(clean);
    if (toolMatch) {
      sawLabeledSegment = true;
      tools.push(...splitPatternItems(toolMatch[1] ?? ''));
      continue;
    }
    const kwMatch = /^kw\s*:(.*)$/iu.exec(clean);
    if (kwMatch) {
      sawLabeledSegment = true;
      keywords.push(...splitPatternItems(kwMatch[1] ?? ''));
    }
  }

  if (!sawLabeledSegment) {
    return { tools: [], keywords: dedupeNormalized(trimmed.split('|').flatMap(splitPatternItems)) };
  }

  return {
    tools: dedupeNormalized(tools),
    keywords: dedupeNormalized(keywords),
  };
}

export function formatTriggerPattern(tools: readonly string[], keywords: readonly string[]): string {
  const normTools = dedupeNormalized(tools);
  const normKeywords = dedupeNormalized(keywords);
  const parts: string[] = [];
  if (normTools.length > 0) {
    parts.push(`tool:${normTools.join(',')}`);
  }
  if (normKeywords.length > 0) {
    parts.push(`kw:${normKeywords.join(',')}`);
  }
  return parts.join(' | ');
}

export function filterCandidateKeywords(
  input: FilterCandidateKeywordsInput,
): FilterCandidateKeywordsResult {
  const maxKeywords = Math.max(0, Math.floor(input.maxKeywords ?? MAX_KEYWORDS_PER_PRINCIPLE));
  const accepted: string[] = [];
  const seenAccepted = new Set<string>();
  const rejected: RejectedKeywordEntry[] = [];

  for (const rawExisting of input.existingKeywords ?? []) {
    if (accepted.length >= maxKeywords) break;
    const norm = normalizeToken(rawExisting);
    if (norm.length === 0 || seenAccepted.has(norm)) continue;
    seenAccepted.add(norm);
    accepted.push(norm);
  }

  const seenCandidates = new Set<string>();
  for (const rawCandidate of input.candidates.flatMap(splitPatternItems)) {
    const norm = normalizeToken(rawCandidate);
    if (norm.length === 0 || seenAccepted.has(norm) || seenCandidates.has(norm)) continue;
    seenCandidates.add(norm);

    if (norm.length < 2) {
      rejected.push({ keyword: norm, reason: 'too_short' });
      continue;
    }
    if (BUILTIN_STOPWORDS.has(norm)) {
      rejected.push({ keyword: norm, reason: 'stopword' });
      continue;
    }
    if (SMALL_TALK_GUARD_WORDS.has(norm)) {
      rejected.push({ keyword: norm, reason: 'small_talk_guard' });
      continue;
    }
    const dfRatio = input.documentFrequencyRatio.get(norm) ?? 0;
    if (dfRatio > input.dfThreshold) {
      rejected.push({ keyword: norm, reason: 'high_df', dfRatio });
      continue;
    }
    if (accepted.length < maxKeywords) {
      seenAccepted.add(norm);
      accepted.push(norm);
    }
  }

  return { accepted, rejected };
}

function extractPrincipleIdFromRow(row: {
  readonly target_ref: unknown;
  readonly source_principle_id: unknown;
  readonly content_json: unknown;
}): string | null {
  if (typeof row.source_principle_id === 'string' && row.source_principle_id.trim().length > 0) {
    return row.source_principle_id.trim();
  }
  if (typeof row.content_json === 'string' && row.content_json.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.content_json);
      if (isRecord(parsed)) {
        if (typeof parsed.principleId === 'string' && parsed.principleId.trim().length > 0) {
          return parsed.principleId.trim();
        }
        if (typeof parsed.sourcePrincipleId === 'string' && parsed.sourcePrincipleId.trim().length > 0) {
          return parsed.sourcePrincipleId.trim();
        }
      }
    } catch {
      // Malformed content_json falls through to target_ref resolution below.
    }
  }
  if (typeof row.target_ref === 'string') {
    const trimmed = row.target_ref.trim();
    if (trimmed.startsWith('ledger://')) {
      const id = trimmed.slice('ledger://'.length).trim();
      if (id.length > 0) return id;
    }
  }
  return null;
}

function loadActivePromptPrinciples(db: Database.Database): PrincipleRecord[] {
  const activationRows = db.prepare(`
    SELECT
      a.target_ref,
      p_art.source_principle_id,
      p_art.content_json,
      p_art.artifact_kind,
      p_art.validation_status
    FROM activations a
    LEFT JOIN pi_artifacts p_art ON p_art.artifact_id = a.artifact_id
    WHERE a.channel = 'prompt'
      AND a.action = 'prompt_activate'
      AND a.deactivated_at IS NULL
    ORDER BY a.activated_at ASC, a.activation_id ASC
  `).all();

  const orderedIds: string[] = [];
  const seenLowerIds = new Set<string>();
  for (const rawRow of activationRows) {
    if (!isRecord(rawRow)) continue;
    const artifactKind = rawRow.artifact_kind;
    const validationStatus = rawRow.validation_status;
    if (typeof artifactKind === 'string' && artifactKind !== 'principle') continue;
    if (typeof validationStatus === 'string' && validationStatus !== 'validated') continue;
    const principleId = extractPrincipleIdFromRow({
      target_ref: rawRow.target_ref,
      source_principle_id: rawRow.source_principle_id,
      content_json: rawRow.content_json,
    });
    if (!principleId) continue;
    const lower = principleId.toLowerCase();
    if (seenLowerIds.has(lower)) continue;
    seenLowerIds.add(lower);
    orderedIds.push(principleId);
  }

  if (orderedIds.length === 0) return [];

  const recordsByLowerId = new Map<string, PrincipleRecord>();
  for (let start = 0; start < orderedIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = orderedIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const lowerChunk = chunk.map((id) => id.toLowerCase());
    const placeholders = lowerChunk.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT id, text, trigger_pattern FROM principles WHERE lower(id) IN (${placeholders})`,
    ).all(...lowerChunk);

    for (const rawRow of rows) {
      if (!isRecord(rawRow) || typeof rawRow.id !== 'string') continue;
      const text = typeof rawRow.text === 'string' ? rawRow.text : '';
      const triggerPattern = typeof rawRow.trigger_pattern === 'string' ? rawRow.trigger_pattern : null;
      recordsByLowerId.set(rawRow.id.toLowerCase(), {
        id: rawRow.id,
        text,
        triggerPattern,
      });
    }
  }

  const orderedRecords: PrincipleRecord[] = [];
  for (const id of orderedIds) {
    const record = recordsByLowerId.get(id.toLowerCase());
    if (record) orderedRecords.push(record);
  }
  return orderedRecords;
}

function computeDocumentFrequencyRatios(
  allPrinciples: readonly PrincipleRecord[],
  generatedById: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const totalDocs = allPrinciples.length;
  const dfRatios = new Map<string, number>();
  if (totalDocs === 0) return dfRatios;

  const termPool = new Set<string>();
  const existingKwById = new Map<string, Set<string>>();

  for (const principle of allPrinciples) {
    const parsed = parseTriggerPatternLocal(principle.triggerPattern);
    const kwSet = new Set<string>(parsed.keywords);
    existingKwById.set(principle.id, kwSet);
    for (const kw of kwSet) termPool.add(kw);
    for (const cand of generatedById.get(principle.id) ?? []) {
      const norm = normalizeToken(cand);
      if (norm.length > 0) termPool.add(norm);
    }
  }

  for (const term of termPool) {
    let docCount = 0;
    for (const principle of allPrinciples) {
      const existingKws = existingKwById.get(principle.id);
      const generated = generatedById.get(principle.id) ?? [];
      const hasInExisting = existingKws?.has(term) === true;
      const hasInGenerated = generated.some((item) => normalizeToken(item) === term);
      const hasInText = term.length >= 2 && principle.text.toLowerCase().includes(term);
      if (hasInExisting || hasInGenerated || hasInText) {
        docCount += 1;
      }
    }
    dfRatios.set(term, docCount / totalDocs);
  }

  return dfRatios;
}

function formatSnapshotTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

function writeSnapshotAtomic(workspaceDir: string, snapshot: BackfillSnapshot): string {
  const tmpDir = path.join(workspaceDir, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const fileName = `trigger-pattern-backfill-snapshot-${formatSnapshotTimestamp(new Date(snapshot.createdAt))}-${randomUUID()}.json`;
  const snapshotPath = path.join(tmpDir, fileName);
  const stagingPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(stagingPath, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', flush: true });
    fs.renameSync(stagingPath, snapshotPath);
  } catch (error) {
    try {
      if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
    } catch {
      // Preserve the original write/rename failure.
    }
    throw error;
  }
  return snapshotPath;
}

interface GenerationBatchOutput {
  readonly generatedById: Map<string, string[]>;
  readonly failures: BackfillItemFailure[];
  readonly warnings: string[];
}

async function generateWithBoundedConcurrency(
  eligible: readonly PrincipleRecord[],
  maxConcurrency: number,
  generateKeywords: (principle: PrincipleRecord) => Promise<string[]>,
): Promise<GenerationBatchOutput> {
  const generatedById = new Map<string, string[]>();
  const failures: BackfillItemFailure[] = [];
  const warnings: string[] = [];
  const workerCount = Math.min(Math.max(1, Math.floor(maxConcurrency)), eligible.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= eligible.length) return;
      const principle = eligible[idx];
      if (!principle) return;
      try {
        const keywords = await generateKeywords(principle);
        generatedById.set(principle.id, Array.isArray(keywords) ? keywords.flatMap(splitPatternItems).filter((kw) => !kw.includes('|')) : []);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failures.push({ id: principle.id, reason });
        warnings.push(`trigger_pattern_llm_failed: id=${principle.id} reason=${reason}`);
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return { generatedById, failures, warnings };
}

export async function runTriggerPatternBackfill(
  options: BackfillRunOptions,
): Promise<BackfillRunResult> {
  const apply = options.apply === true;
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  const dfThreshold = options.dfThreshold ?? DEFAULT_DF_THRESHOLD;
  if (!Number.isFinite(dfThreshold) || dfThreshold <= 0 || dfThreshold > 1) {
    throw new Error(`Invalid dfThreshold '${String(dfThreshold)}'; nextAction=pass a number in (0, 1]`);
  }

  const stateDbPath = resolveStateDbPath(options.workspaceDir);
  if (!fs.existsSync(stateDbPath)) {
    throw new Error(`State database not found at '${stateDbPath}'; nextAction=verify --workspace points to an initialized PD workspace`);
  }

  const db = new Database(stateDbPath, { readonly: !apply, fileMustExist: true });
  try {
    const activePrinciples = loadActivePromptPrinciples(db);
    const eligible: PrincipleRecord[] = [];
    for (const principle of activePrinciples) {
      const parsed = parseTriggerPatternLocal(principle.triggerPattern);
      if (!principle.triggerPattern || principle.triggerPattern.trim().length === 0 || parsed.keywords.length < MIN_EXISTING_KEYWORDS_THRESHOLD) {
        eligible.push(principle);
      }
    }

    const generation = eligible.length > 0
      ? await generateWithBoundedConcurrency(eligible, maxConcurrency, options.generateKeywords)
      : { generatedById: new Map<string, string[]>(), failures: [], warnings: [] };

    const dfRatios = computeDocumentFrequencyRatios(activePrinciples, generation.generatedById);
    const items: BackfillItemPreview[] = [];
    const updates: BackfillSnapshotEntry[] = [];

    for (const principle of eligible) {
      if (!generation.generatedById.has(principle.id)) continue;
      const parsed = parseTriggerPatternLocal(principle.triggerPattern);
      const candidates = generation.generatedById.get(principle.id) ?? [];
      const filtered = filterCandidateKeywords({
        candidates,
        documentFrequencyRatio: dfRatios,
        dfThreshold,
        existingKeywords: parsed.keywords,
        maxKeywords: MAX_KEYWORDS_PER_PRINCIPLE,
      });
      const newTriggerPattern = formatTriggerPattern(parsed.tools, filtered.accepted);
      const oldPattern = principle.triggerPattern;
      const wouldUpdate = newTriggerPattern.length > 0 && newTriggerPattern !== (oldPattern ?? '');

      items.push({
        id: principle.id,
        oldTriggerPattern: oldPattern,
        newTriggerPattern,
        preservedTools: parsed.tools,
        existingKeywords: parsed.keywords,
        acceptedKeywords: filtered.accepted,
        rejectedKeywords: filtered.rejected,
        wouldUpdate,
      });

      if (wouldUpdate) {
        updates.push({
          id: principle.id,
          oldTriggerPattern: oldPattern,
          newTriggerPattern,
        });
      }
    }

    let snapshotPath: string | undefined;
    let updatedCount = 0;
    let conflictCount = 0;
    const warnings = [...generation.warnings];
    if (apply && updates.length > 0) {
      const nowDate = (options.now ?? (() => new Date()))();
      const updateStmt = db.prepare(
        'UPDATE principles SET trigger_pattern = ? WHERE id = ? AND trigger_pattern IS ?',
      );
      const applyTransaction = db.transaction((entries: readonly BackfillSnapshotEntry[]) => {
        const appliedEntries: BackfillSnapshotEntry[] = [];
        const conflictedIds: string[] = [];
        for (const entry of entries) {
          const info = updateStmt.run(entry.newTriggerPattern, entry.id, entry.oldTriggerPattern);
          if (info.changes > 0) {
            appliedEntries.push(entry);
          } else {
            conflictedIds.push(entry.id);
          }
        }
        // The rollback point must exist before SQLite commits. A filesystem
        // error throws through the transaction and undoes these staged CAS writes.
        if (appliedEntries.length > 0) {
          snapshotPath = writeSnapshotAtomic(options.workspaceDir, {
            workspaceDir: path.resolve(options.workspaceDir),
            createdAt: nowDate.toISOString(),
            entries: appliedEntries,
          });
        }
        return { appliedEntries, conflictedIds };
      });
      const outcome = applyTransaction(updates);
      updatedCount = outcome.appliedEntries.length;
      conflictCount = outcome.conflictedIds.length;
      for (const conflictedId of outcome.conflictedIds) {
        warnings.push(
          `trigger_pattern_concurrent_edit_skipped: id=${conflictedId}; nextAction=re-run backfill after inspecting manual edit`,
        );
      }

    }

    const failedCount = generation.failures.length;
    const partialFailure = failedCount > 0 || conflictCount > 0;
    return {
      ok: !partialFailure,
      mode: apply ? 'apply' : 'dry-run',
      partialFailure,
      totalActivePrinciples: activePrinciples.length,
      eligibleCount: eligible.length,
      skippedCount: activePrinciples.length - eligible.length,
      updatedCount,
      conflictCount,
      failedCount,
      ...(snapshotPath !== undefined ? { snapshotPath } : {}),
      items,
      failures: generation.failures,
      warnings,
    };
  } finally {
    db.close();
  }
}

function parseSnapshotFile(snapshotPath: string): BackfillSnapshot {
  if (!fs.existsSync(snapshotPath)) {
    throw new Error(`Rollback snapshot not found at '${snapshotPath}'; nextAction=pass a valid snapshot JSON path`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse rollback snapshot '${snapshotPath}': ${message}; nextAction=verify the snapshot file is valid JSON`);
  }
  if (!isRecord(parsed) || typeof parsed.workspaceDir !== 'string' || typeof parsed.createdAt !== 'string' || !Array.isArray(parsed.entries)) {
    throw new Error(`Malformed rollback snapshot '${snapshotPath}'; nextAction=use a snapshot created by --apply`);
  }
  const entries: BackfillSnapshotEntry[] = [];
  for (const rawEntry of parsed.entries) {
    if (!isRecord(rawEntry)) {
      throw new Error(`Malformed snapshot entry in '${snapshotPath}'; nextAction=use a snapshot created by --apply`);
    }
    const { id, oldTriggerPattern, newTriggerPattern } = rawEntry;
    if (
      typeof id !== 'string' || id.trim().length === 0
      || (oldTriggerPattern !== null && typeof oldTriggerPattern !== 'string')
      || typeof newTriggerPattern !== 'string'
    ) {
      throw new Error(`Invalid snapshot entry fields in '${snapshotPath}'; nextAction=use a snapshot created by --apply`);
    }
    entries.push({ id, oldTriggerPattern, newTriggerPattern });
  }
  return {
    workspaceDir: parsed.workspaceDir,
    createdAt: parsed.createdAt,
    entries,
  };
}

export function rollbackTriggerPatternBackfill(options: RollbackOptions): RollbackResult {
  const snapshotPath = path.resolve(options.snapshotPath);
  const snapshot = parseSnapshotFile(snapshotPath);
  if (path.relative(path.resolve(options.workspaceDir), path.resolve(snapshot.workspaceDir)) !== '') {
    throw new Error('Rollback snapshot belongs to another workspace; nextAction=use the original workspace');
  }
  const stateDbPath = resolveStateDbPath(options.workspaceDir);
  if (!fs.existsSync(stateDbPath)) {
    throw new Error(`State database not found at '${stateDbPath}'; nextAction=verify --workspace points to an initialized PD workspace`);
  }

  const db = new Database(stateDbPath, { readonly: false, fileMustExist: true });
  try {
    const selectStmt = db.prepare('SELECT trigger_pattern FROM principles WHERE id = ?');
    const updateStmt = db.prepare(
      'UPDATE principles SET trigger_pattern = ? WHERE id = ? AND trigger_pattern IS ?',
    );
    const rollbackTx = db.transaction((entries: readonly BackfillSnapshotEntry[]) => {
      let restoredCount = 0;
      const missingIds: string[] = [];
      const skippedModifiedIds: string[] = [];
      for (const entry of entries) {
        const currentRow = selectStmt.get(entry.id) as { trigger_pattern?: unknown } | undefined;
        if (!currentRow) {
          missingIds.push(entry.id);
          continue;
        }
        const currentPattern = typeof currentRow.trigger_pattern === 'string' ? currentRow.trigger_pattern : null;
        if (currentPattern !== entry.newTriggerPattern) {
          // Preserve subsequent manual edits instead of overwriting them on rollback.
          skippedModifiedIds.push(entry.id);
          continue;
        }
        const info = updateStmt.run(entry.oldTriggerPattern, entry.id, entry.newTriggerPattern);
        if (info.changes > 0) {
          restoredCount += info.changes;
        } else {
          skippedModifiedIds.push(entry.id);
        }
      }
      return { restoredCount, missingIds, skippedModifiedIds };
    });
    const outcome = rollbackTx(snapshot.entries);
    return {
      ok: outcome.missingIds.length === 0 && outcome.skippedModifiedIds.length === 0,
      restoredCount: outcome.restoredCount,
      missingIds: outcome.missingIds,
      skippedModifiedIds: outcome.skippedModifiedIds,
      snapshotPath,
    };
  } finally {
    db.close();
  }
}

interface ResolvedLlmEndpoint {
  readonly endpoint: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly timeoutMs: number;
}

function normalizeChatCompletionsUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const trimmedPath = parsed.pathname.replace(/\/+$/u, '');
    if (trimmedPath.endsWith('/chat/completions')) {
      return parsed.toString();
    }
    parsed.pathname = `${trimmedPath}/chat/completions`;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveLlmEndpointFromConfig(workspaceDir: string): ResolvedLlmEndpoint {
  const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Missing '${configPath}'; nextAction=create .pd/config.yaml with a pi-ai runtimeProfile (baseUrl, model, apiKeyEnv) or sessionSelection.backend='local_llm'`,
    );
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(fs.readFileSync(configPath, 'utf8'), { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse '${configPath}': ${message}; nextAction=fix YAML syntax in .pd/config.yaml`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid '${configPath}' root object; nextAction=configure valid PD YAML config`);
  }

  // 1. Prefer default pi-ai runtimeProfile when it has baseUrl + model + present apiKeyEnv.
  const internalAgents = isRecord(parsed.internalAgents) ? parsed.internalAgents : undefined;
  const defaultRuntimeId = typeof internalAgents?.defaultRuntime === 'string' ? internalAgents.defaultRuntime.trim() : '';
  const runtimeProfiles = isRecord(parsed.runtimeProfiles) ? parsed.runtimeProfiles : undefined;
  const defaultProfile = defaultRuntimeId && runtimeProfiles && isRecord(runtimeProfiles[defaultRuntimeId])
    ? runtimeProfiles[defaultRuntimeId]
    : undefined;
  if (defaultProfile && defaultProfile.type === 'pi-ai') {
    const model = typeof defaultProfile.model === 'string' ? defaultProfile.model.trim() : '';
    const baseUrl = typeof defaultProfile.baseUrl === 'string' ? defaultProfile.baseUrl.trim() : '';
    const apiKeyEnv = typeof defaultProfile.apiKeyEnv === 'string' ? defaultProfile.apiKeyEnv.trim() : '';
    const timeoutMs = typeof defaultProfile.timeoutMs === 'number' && Number.isFinite(defaultProfile.timeoutMs) && defaultProfile.timeoutMs > 0
      ? Math.floor(defaultProfile.timeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
    const endpoint = baseUrl ? normalizeChatCompletionsUrl(baseUrl) : null;
    if (model && endpoint && apiKeyEnv && process.env[apiKeyEnv]?.trim()) {
      return { endpoint, model, apiKeyEnv, timeoutMs };
    }
  }

  // 2. Fallback to sessionSelection when configured with local_llm + model.
  const sessionSelection = isRecord(parsed.sessionSelection) ? parsed.sessionSelection : undefined;
  const ssModel = typeof sessionSelection?.model === 'string' ? sessionSelection.model.trim() : '';
  const ssBackend = typeof sessionSelection?.backend === 'string' ? sessionSelection.backend.trim() : '';
  if (ssModel && (ssBackend === '' || ssBackend === 'local_llm')) {
    const rawEndpoint = typeof sessionSelection?.endpoint === 'string' && sessionSelection.endpoint.trim().length > 0
      ? sessionSelection.endpoint.trim()
      : DEFAULT_LOCAL_LLM_ENDPOINT;
    const endpoint = normalizeChatCompletionsUrl(rawEndpoint);
    const apiKeyEnv = typeof sessionSelection?.apiKeyEnv === 'string' ? sessionSelection.apiKeyEnv.trim() : '';
    const timeoutMs = typeof sessionSelection?.requestTimeoutMs === 'number' && Number.isFinite(sessionSelection.requestTimeoutMs) && sessionSelection.requestTimeoutMs > 0
      ? Math.floor(sessionSelection.requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;
    if (endpoint) {
      return { endpoint, model: ssModel, apiKeyEnv, timeoutMs };
    }
  }

  throw new Error(
    `No usable LLM endpoint found in '${configPath}'; nextAction=configure internalAgents.defaultRuntime pointing to a pi-ai profile with baseUrl/model/apiKeyEnv (and export the env var), or set sessionSelection.backend='local_llm' with model and endpoint`,
  );
}

function stripThinkAndFences(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/giu, '').trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(withoutThink);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : withoutThink;
}

function createDefaultLlmKeywordGenerator(
  config: ResolvedLlmEndpoint,
): (principle: PrincipleRecord) => Promise<string[]> {
  return async (principle: PrincipleRecord): Promise<string[]> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (config.apiKeyEnv.length > 0) {
      const token = process.env[config.apiKeyEnv]?.trim();
      if (token) headers.authorization = `Bearer ${token}`;
    }

    const response = await globalThis.fetch(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              id: principle.id,
              text: principle.text,
              existingTriggerPattern: principle.triggerPattern ?? '',
            }),
          },
        ],
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`LLM HTTP ${response.status} ${response.statusText}`);
    }
    const rawBody = await response.text();
    const outer: unknown = JSON.parse(rawBody);
    if (!isRecord(outer)) {
      throw new Error('LLM response body is not a JSON object');
    }
    let content: unknown;
    if (Array.isArray(outer.choices) && outer.choices.length > 0) {
      const [firstChoice] = outer.choices;
      if (isRecord(firstChoice) && isRecord(firstChoice.message)) {
        ({ content } = firstChoice.message);
      }
    } else if (isRecord(outer.message)) {
      ({ content } = outer.message);
    }
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('LLM response missing message content');
    }
    const payload: unknown = JSON.parse(stripThinkAndFences(content));
    if (!isRecord(payload) || !Array.isArray(payload.keywords)) {
      throw new Error('LLM JSON payload missing keywords array');
    }
    return payload.keywords.filter((item): item is string => typeof item === 'string');
  };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.mode === 'rollback') {
    const rollbackResult = rollbackTriggerPatternBackfill({
      workspaceDir: args.workspaceDir,
      snapshotPath: args.rollbackPath ?? '',
    });
    process.stdout.write(`${JSON.stringify(rollbackResult, null, 2)}\n`);
    if (!rollbackResult.ok) process.exitCode = 1;
    return;
  }

  const llmConfig = resolveLlmEndpointFromConfig(args.workspaceDir);
  const result = await runTriggerPatternBackfill({
    workspaceDir: args.workspaceDir,
    apply: args.mode === 'apply',
    maxConcurrency: args.maxConcurrency,
    dfThreshold: args.dfThreshold,
    generateKeywords: createDefaultLlmKeywordGenerator(llmConfig),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}

const isDirectExecution = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
})();

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ERROR: ${message}\n`);
    process.exitCode = 1;
  });
}
