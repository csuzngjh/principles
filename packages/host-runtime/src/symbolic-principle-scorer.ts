/**
 * Local Symbolic Principle Scorer — SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 3.
 *
 * Replaces external-network `adaptiveActivation` calls with a deterministic,
 * 0 ms / 0 token symbolic formula evaluated over local zero-cost features:
 *   - Stage 1 pure lexical + tool relevance (`scorePrinciplesLexically`)
 *   - Historical adoption / compliance rate (`followed / (followed + violated)`)
 *     and non-applicable / ignore rate (`not_applicable / total`) read fail-open
 *     from `idle_audit_principle_verdicts` in `trajectory.db`
 *   - Optional offline-evolved formula parameters loaded from `.pd/symbolic-scorer.json`
 *     (pure JSON coefficients — zero `eval`, zero `new Function`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { ActivatedPrinciple } from '@principles/core/runtime';
import {
  scorePrinciplesLexically,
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
  /** Minimum idle-audit verdicts before historical adoption/ignore adjusts score. */
  readonly minAuditSamples: number;
}

export const DEFAULT_SYMBOLIC_SCORER_FORMULA: SymbolicScorerFormula = Object.freeze({
  formulaId: 'symbolic-pysr-v1-default',
  version: 1,
  adoptionBonus: 0.35,
  ignorePenalty: 0.25,
  spiralRiskBoost: 0.2,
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
 * `DEFAULT_SYMBOLIC_SCORER_FORMULA` if missing or invalid.
 */
export function loadSymbolicScorerFormula(workspaceDir: string): SymbolicScorerFormula {
  const filePath = path.join(workspaceDir, '.pd', 'symbolic-scorer.json');
  try {
    if (!fs.existsSync(filePath)) return DEFAULT_SYMBOLIC_SCORER_FORMULA;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_SYMBOLIC_SCORER_FORMULA;
    }
    const record = parsed as Record<string, unknown>;
    const formulaId =
      typeof record.formulaId === 'string' && record.formulaId.trim().length > 0
        ? record.formulaId.trim().slice(0, 64)
        : DEFAULT_SYMBOLIC_SCORER_FORMULA.formulaId;
    if (record.version !== 1) return DEFAULT_SYMBOLIC_SCORER_FORMULA;
    if (
      !isFiniteInRange(record.adoptionBonus, 0, 1)
      || !isFiniteInRange(record.ignorePenalty, 0, 1)
      || !isFiniteInRange(record.spiralRiskBoost, 0, 1)
      || !isFiniteInRange(record.minAuditSamples, 1, 100)
    ) {
      return DEFAULT_SYMBOLIC_SCORER_FORMULA;
    }
    return {
      formulaId,
      version: 1,
      adoptionBonus: record.adoptionBonus,
      ignorePenalty: record.ignorePenalty,
      spiralRiskBoost: record.spiralRiskBoost,
      minAuditSamples: Math.trunc(record.minAuditSamples),
    };
  } catch {
    return DEFAULT_SYMBOLIC_SCORER_FORMULA;
  }
}

/**
 * Fail-open read of historical principle verdict counts from
 * `idle_audit_principle_verdicts` in `<workspaceDir>/.state/trajectory.db`.
 * Returns an empty map on cold start, missing DB, or missing table.
 */
export function readPrincipleAuditStatsFromTrajectory(
  workspaceDir: string,
): Map<string, PrincipleAuditStats> {
  const stats = new Map<string, PrincipleAuditStats>();
  const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  if (!fs.existsSync(dbPath)) return stats;

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tableExists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_audit_principle_verdicts'")
      .get();
    if (!tableExists) return stats;

    const rows = db.prepare(`
      SELECT
        principle_id,
        SUM(CASE WHEN verdict = 'followed' THEN 1 ELSE 0 END) AS followed_cnt,
        SUM(CASE WHEN verdict = 'violated' THEN 1 ELSE 0 END) AS violated_cnt,
        SUM(CASE WHEN verdict = 'not_applicable' THEN 1 ELSE 0 END) AS na_cnt
      FROM idle_audit_principle_verdicts
      GROUP BY principle_id
    `).all() as {
      principle_id?: unknown;
      followed_cnt?: unknown;
      violated_cnt?: unknown;
      na_cnt?: unknown;
    }[];

    for (const row of rows) {
      if (typeof row.principle_id !== 'string' || row.principle_id.length === 0) continue;
      stats.set(row.principle_id, {
        followed: typeof row.followed_cnt === 'number' ? row.followed_cnt : 0,
        violated: typeof row.violated_cnt === 'number' ? row.violated_cnt : 0,
        notApplicable: typeof row.na_cnt === 'number' ? row.na_cnt : 0,
      });
    }
  } catch {
    // Fail-open: cold-start or unreadable trajectory DB falls back to neutral stats.
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only handles.
    }
  }
  return stats;
}

/**
 * Deterministic 0 ms / 0 token symbolic principle scorer.
 *
 * Stage 1 uses pure lexical + tool relevance (`scorePrinciplesLexically`) so
 * idle/unrelated turns stay silent and short-continuation inheritance works
 * identically. Stage 2 applies the symbolic formula over historical adoption
 * rate, ignore rate, and optional session spiral risk to re-rank passing items.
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
    { relevanceThreshold, maxDynamicItems },
  );

  const spiralRisk = clamp01(input.sessionSpiralRisk ?? 0);
  const scores = new Map<string, number>();
  let usedAuditStatsCount = 0;

  for (const candidate of input.candidates) {
    const baseRel = lexical.scores.get(candidate.activationId) ?? 0;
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
    const adjusted = clamp01(
      baseRel * (1 + (formula.adoptionBonus * adoptionDelta) - (formula.ignorePenalty * ignoreRate))
      + riskTerm,
    );
    scores.set(candidate.activationId, adjusted);
  }

  return {
    scores,
    nextContinuationDepth: lexical.nextContinuationDepth,
    inheritedContinuation: lexical.inheritedContinuation,
    formulaId: formula.formulaId,
    usedAuditStatsCount,
  };
}
