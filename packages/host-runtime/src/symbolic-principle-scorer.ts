/**
 * Local Symbolic Principle Scorer — SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 3.
 *
 * Replaces external-network `adaptiveActivation` calls with a deterministic,
 * 0 ms / 0 token symbolic formula evaluated over local zero-cost features:
 *   - Stage 1 pure lexical + tool relevance (`scorePrinciplesLexically`)
 *   - Historical adoption / compliance rate (`followed / (followed + violated)`)
 *     and non-applicable / ignore rate (`not_applicable / total`) read fail-open
 *     from `idle_audit_principle_verdicts` in `trajectory.db` (cached with TTL + mtime)
 *   - Recent session tool-failure spiral risk read fail-open from `tool_calls`
 *   - Optional offline-evolved formula parameters loaded from `.pd/symbolic-scorer.json`
 *     (pure JSON coefficients — zero `eval`, zero `new Function`, cached with TTL + mtime).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openSqliteDatabase, safeCloseSqliteDatabase } from './workspace-database.js';
import { isRecord, type ActivatedPrinciple } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  scorePrinciplesLexically,
  tokenizeToSet,
  DEFAULT_LEXICAL_SCORING_CONFIG,
} from './local-lexical-principle-scorer.js';

export interface SymbolicScorerFormula {
  readonly formulaId: string;
  readonly version: 1;
  /** Bonus multiplier for historical adoption rate above neutral 0.5. */
  readonly adoptionBonus: number;
  /** Penalty multiplier for high non-applicable / ignored rate. */
  readonly ignorePenalty: number;
  /** Additive boost for risk-relevant principles during elevated tool-failure streaks. */
  readonly spiralRiskBoost: number;
  /** Additive re-rank boost for principles overlapping authored INTENT focus text. */
  readonly intentFocusBoost: number;
  /** Minimum idle-audit verdicts before historical adoption/ignore adjusts score. */
  readonly minAuditSamples: number;
}

export const DEFAULT_SYMBOLIC_SCORER_FORMULA: SymbolicScorerFormula = Object.freeze({
  formulaId: 'symbolic-pysr-v1-default',
  version: 1,
  adoptionBonus: 0.35,
  ignorePenalty: 0.25,
  spiralRiskBoost: 0.2,
  intentFocusBoost: 0.15,
  minAuditSamples: 3,
});

export interface PrincipleAuditStats {
  readonly followed: number;
  readonly violated: number;
  readonly notApplicable: number;
}

export interface SymbolicPrincipleScoreInput {
  readonly currentInstruction: string;
  readonly candidates: readonly ActivatedPrinciple[];
  readonly recentToolNames?: readonly string[];
  readonly previousDynamicActivationIds?: readonly string[];
  readonly consecutiveContinuationDepth?: number;
  readonly alwaysOnPrincipleIds?: ReadonlySet<string>;
  /** Optional pre-loaded historical audit stats keyed by principleId. */
  readonly auditStatsByPrincipleId?: ReadonlyMap<string, PrincipleAuditStats>;
  /** Optional normalized [0, 1] session spiral risk signal. */
  readonly sessionSpiralRisk?: number;
  /** Optional authored INTENT focus text (currentStrategicFocus + nonNegotiables) for re-ranking. */
  readonly intentFocusText?: string;
}

export interface SymbolicPrincipleScoreOptions {
  readonly relevanceThreshold?: number;
  readonly maxDynamicItems?: number;
  readonly formula?: SymbolicScorerFormula;
}

export interface SymbolicPrincipleScoreResult {
  readonly scores: Map<string, number>;
  readonly nextContinuationDepth: number;
  readonly inheritedContinuation: boolean;
  readonly formulaId: string;
  readonly usedAuditStatsCount: number;
}

const RISK_PRINCIPLE_PATTERN = /(失败|报错|重试|验证|测试|回滚|检查|error|fail|retry|verify|test|rollback|guard)/iu;

const FORMULA_CACHE_TTL_MS = 30_000;
const AUDIT_CACHE_TTL_MS = 30_000;
const SPIRAL_CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 64;
const RECENT_TOOL_WINDOW = 5;

interface CachedEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
  readonly fileIdentity: string | null;
}

const formulaCache = new Map<string, CachedEntry<SymbolicScorerFormula>>();
const auditStatsCache = new Map<string, CachedEntry<Map<string, PrincipleAuditStats>>>();
const spiralRiskCache = new Map<string, CachedEntry<number>>();

function setBoundedCache<T>(map: Map<string, CachedEntry<T>>, key: string, entry: CachedEntry<T>): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, entry);
}

function safeFileIdentity(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Validates and loads an optional offline-evolved symbolic formula from
 * `<workspaceDir>/.pd/symbolic-scorer.json`. Never throws; falls back to
 * `DEFAULT_SYMBOLIC_SCORER_FORMULA` if missing or invalid. Cached by TTL + mtime.
 */
export function loadSymbolicScorerFormula(workspaceDir: string): SymbolicScorerFormula {
  const filePath = path.join(workspaceDir, '.pd', 'symbolic-scorer.json');
  const now = Date.now();
  const fileIdentity = safeFileIdentity(filePath);
  const cached = formulaCache.get(filePath);
  if (cached !== undefined && cached.fileIdentity === fileIdentity && now < cached.expiresAt) {
    return cached.value;
  }

  let resolved: SymbolicScorerFormula = DEFAULT_SYMBOLIC_SCORER_FORMULA;
  if (fileIdentity !== null) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        const record = parsed;
        const formulaId =
          typeof record.formulaId === 'string' && record.formulaId.trim().length > 0
            ? record.formulaId.trim().slice(0, 64)
            : DEFAULT_SYMBOLIC_SCORER_FORMULA.formulaId;
        const hasIntentFocusBoost =
          Object.hasOwn(record, 'intentFocusBoost') && record.intentFocusBoost !== undefined;
        const resolvedIntentFocusBoost = hasIntentFocusBoost
          ? (isFiniteInRange(record.intentFocusBoost, 0, 0.5) ? record.intentFocusBoost : null)
          : DEFAULT_SYMBOLIC_SCORER_FORMULA.intentFocusBoost;
        if (
          record.version === 1
          && isFiniteInRange(record.adoptionBonus, 0, 1)
          && isFiniteInRange(record.ignorePenalty, 0, 1)
          && isFiniteInRange(record.spiralRiskBoost, 0, 1)
          && isFiniteInRange(record.minAuditSamples, 1, 100)
          && resolvedIntentFocusBoost !== null
        ) {
          resolved = {
            formulaId,
            version: 1,
            adoptionBonus: record.adoptionBonus,
            ignorePenalty: record.ignorePenalty,
            spiralRiskBoost: record.spiralRiskBoost,
            intentFocusBoost: resolvedIntentFocusBoost,
            minAuditSamples: Math.trunc(record.minAuditSamples),
          };
        }
      }
    } catch {
      resolved = DEFAULT_SYMBOLIC_SCORER_FORMULA;
    }
  }

  setBoundedCache(formulaCache, filePath, {
    value: resolved,
    expiresAt: now + FORMULA_CACHE_TTL_MS,
    fileIdentity,
  });
  return resolved;
}

/**
 * Fail-open read of historical principle verdict counts from
 * `idle_audit_principle_verdicts` in the workspace trajectory DB.
 * Cached by TTL + file identity to keep hot-path prompt assembly near 0 ms.
 */
export function readPrincipleAuditStatsFromTrajectory(
  workspaceDir: string,
): Map<string, PrincipleAuditStats> {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  const now = Date.now();
  const fileIdentity = safeFileIdentity(dbPath);
  const cached = auditStatsCache.get(dbPath);
  if (cached !== undefined && cached.fileIdentity === fileIdentity && now < cached.expiresAt) {
    return cached.value;
  }

  const stats = new Map<string, PrincipleAuditStats>();
  if (fileIdentity === null) {
    setBoundedCache(auditStatsCache, dbPath, {
      value: stats,
      expiresAt: now + AUDIT_CACHE_TTL_MS,
      fileIdentity,
    });
    return stats;
  }

  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: 100 });
    const tableExists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_audit_principle_verdicts'")
      .get();
    if (tableExists) {
      const rawRows: unknown[] = db.prepare(`
        SELECT
          principle_id,
          SUM(CASE WHEN verdict = 'followed' THEN 1 ELSE 0 END) AS followed_cnt,
          SUM(CASE WHEN verdict = 'violated' THEN 1 ELSE 0 END) AS violated_cnt,
          SUM(CASE WHEN verdict = 'not_applicable' THEN 1 ELSE 0 END) AS na_cnt
        FROM idle_audit_principle_verdicts
        GROUP BY principle_id
      `).all();

      for (const row of rawRows) {
        if (!isRecord(row)) continue;
        if (typeof row.principle_id !== 'string' || row.principle_id.length === 0) continue;
        stats.set(row.principle_id, {
          followed: typeof row.followed_cnt === 'number' ? row.followed_cnt : 0,
          violated: typeof row.violated_cnt === 'number' ? row.violated_cnt : 0,
          notApplicable: typeof row.na_cnt === 'number' ? row.na_cnt : 0,
        });
      }
    }
  } catch {
    // Fail-open: cold-start or unreadable trajectory DB falls back to neutral stats.
  } finally {
    safeCloseSqliteDatabase(db);
  }

  setBoundedCache(auditStatsCache, dbPath, {
    value: stats,
    expiresAt: now + AUDIT_CACHE_TTL_MS,
    fileIdentity,
  });
  return stats;
}

/**
 * Fail-open read of normalized [0, 1] recent tool-failure spiral risk for the
 * active session from `tool_calls` in the workspace trajectory DB.
 * Cached by TTL + file identity.
 */
export function readSessionSpiralRiskFromTrajectory(
  workspaceDir: string,
  sessionId: string | undefined,
): number {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return 0;
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  const cacheKey = `${dbPath}\0${sessionId}`;
  const now = Date.now();
  const fileIdentity = safeFileIdentity(dbPath);
  const cached = spiralRiskCache.get(cacheKey);
  if (cached !== undefined && cached.fileIdentity === fileIdentity && now < cached.expiresAt) {
    return cached.value;
  }

  let risk = 0;
  if (fileIdentity !== null) {
    let db: ReturnType<typeof openSqliteDatabase> | undefined;
    try {
      db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: 100 });
      const tableExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'")
        .get();
      if (tableExists) {
        const rawRows: unknown[] = db.prepare(`
          SELECT outcome
          FROM tool_calls
          WHERE session_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `).all(sessionId, RECENT_TOOL_WINDOW);
        let failures = 0;
        for (const row of rawRows) {
          if (isRecord(row) && row.outcome === 'failure') failures += 1;
        }
        risk = clamp01(failures / RECENT_TOOL_WINDOW);
      }
    } catch {
      risk = 0;
    } finally {
      safeCloseSqliteDatabase(db);
    }
  }

  setBoundedCache(spiralRiskCache, cacheKey, {
    value: risk,
    expiresAt: now + SPIRAL_CACHE_TTL_MS,
    fileIdentity,
  });
  return risk;
}

/**
 * Deterministic 0 ms / 0 token symbolic principle scorer.
 *
 * Stage 1 uses pure lexical + tool relevance (`scorePrinciplesLexically`) so
 * idle/unrelated turns stay silent and short-continuation inheritance works
 * identically. Stage 2 applies the symbolic formula over historical adoption
 * rate, ignore rate, and session spiral risk to re-rank passing items.
 */
export function scorePrinciplesSymbolically(
  input: SymbolicPrincipleScoreInput,
  options?: SymbolicPrincipleScoreOptions,
): SymbolicPrincipleScoreResult {
  const formula = options?.formula ?? DEFAULT_SYMBOLIC_SCORER_FORMULA;
  const relevanceThreshold = options?.relevanceThreshold ?? DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold;
  const maxDynamicItems = options?.maxDynamicItems ?? DEFAULT_LEXICAL_SCORING_CONFIG.maxDynamicItems;

  const lexical = scorePrinciplesLexically(
    {
      currentInstruction: input.currentInstruction,
      candidates: input.candidates,
      ...(input.recentToolNames !== undefined ? { recentToolNames: input.recentToolNames } : {}),
      ...(input.previousDynamicActivationIds !== undefined
        ? { previousDynamicActivationIds: input.previousDynamicActivationIds }
        : {}),
      ...(input.consecutiveContinuationDepth !== undefined
        ? { consecutiveContinuationDepth: input.consecutiveContinuationDepth }
        : {}),
      ...(input.alwaysOnPrincipleIds !== undefined
        ? { alwaysOnPrincipleIds: input.alwaysOnPrincipleIds }
        : {}),
    },
    { relevanceThreshold, maxDynamicItems: input.candidates.length },
  );

  const spiralRisk = clamp01(input.sessionSpiralRisk ?? 0);
  const rawFocusText = typeof input.intentFocusText === 'string' ? input.intentFocusText.trim() : '';
  const focusTokens = rawFocusText.length > 0 ? tokenizeToSet(rawFocusText) : null;
  const scores = new Map<string, number>();
  let usedAuditStatsCount = 0;

  for (const candidate of input.candidates) {
    const baseRel = lexical.scores.get(candidate.activationId);
    if (baseRel === undefined) continue;
    if (baseRel <= 0) {
      scores.set(candidate.activationId, 0);
      continue;
    }

    const audit = input.auditStatsByPrincipleId?.get(candidate.principleId);
    const totalVerdicts = audit ? audit.followed + audit.violated + audit.notApplicable : 0;

    let adoptionDelta = 0;
    let ignoreRate = 0;
    if (audit && totalVerdicts >= formula.minAuditSamples) {
      usedAuditStatsCount += 1;
      const applicable = audit.followed + audit.violated;
      const adoptionRate = applicable > 0 ? audit.followed / applicable : 0.5;
      adoptionDelta = adoptionRate - 0.5;
      ignoreRate = audit.notApplicable / totalVerdicts;
    }

    const isRiskPrinciple = RISK_PRINCIPLE_PATTERN.test(candidate.text);
    const riskTerm = spiralRisk > 0 && isRiskPrinciple ? formula.spiralRiskBoost * spiralRisk : 0;
    // SPEC-PD-INTENT-ACTIVATION-V2-001 §5.3.1: apply intentFocusBoost ONLY
    // as a re-rank term on candidates that already passed relevanceThreshold.
    let intentTerm = 0;
    if (
      baseRel >= relevanceThreshold
      && formula.intentFocusBoost > 0
      && focusTokens !== null
      && focusTokens.size > 0
    ) {
      const candTokens = tokenizeToSet(candidate.text);
      let overlap = 0;
      for (const token of candTokens) {
        if (focusTokens.has(token)) overlap += 1;
      }
      if (overlap > 0) {
        const focusOverlap = overlap / Math.max(1, Math.min(8, candTokens.size));
        intentTerm = formula.intentFocusBoost * focusOverlap;
      }
    }
    const adjusted = clamp01(
      baseRel * (1 + (formula.adoptionBonus * adoptionDelta) - (formula.ignorePenalty * ignoreRate))
      + riskTerm
      + intentTerm,
    );
    const inherited = lexical.inheritedContinuation && input.previousDynamicActivationIds?.includes(candidate.activationId)
      && baseRel >= relevanceThreshold;
    scores.set(candidate.activationId, inherited ? Math.max(relevanceThreshold, adjusted) : adjusted);
  }

  // Cap the final ranking. Omit overflow instead of writing zero: a zero threshold
  // treats an explicit zero as eligible, whereas an absent score is withheld.
  const ranked = [...scores].filter(([, score]) => score >= relevanceThreshold).sort((a, b) => b[1] - a[1]);
  for (const [id] of ranked.slice(Math.max(0, maxDynamicItems))) scores.delete(id);

  return {
    scores,
    nextContinuationDepth: lexical.nextContinuationDepth,
    inheritedContinuation: lexical.inheritedContinuation,
    formulaId: formula.formulaId,
    usedAuditStatsCount,
  };
}
