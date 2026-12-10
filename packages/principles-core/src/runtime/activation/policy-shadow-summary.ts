import { SqliteConnection } from '../store/sqlite-connection.js';
import { CHALLENGER_TRIAL_WINDOW_MS, evaluateChallengerTrial } from '../internalization/rule-policy/policy-challenger.js';
import type { PromotionEvidenceSnapshot } from './rulecode-owner-decision-service.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function unavailable(reason: string): PromotionEvidenceSnapshot['shadowSummary'] {
  return {
    observed: null, matched: null, wouldBlock: null, wouldAllow: null,
    requireApproval: null, autoCorrect: null, errors: null, neutralControl: null,
    firstObservedAt: null, lastObservedAt: null,
    applicableJudgments: null, triggerRate: null, unknownRate: null,
    unavailableReason: reason,
  };
}

/**
 * Read RulePolicy shadow evidence from the Decision_Ledger, shared by CLI and Console.
 *
 * RulePolicy does not use the legacy RuleCode event-log shape. Its authoritative
 * shadow evidence is the policy_decisions row set plus the applicable-judgment
 * counters written by the production policy gate. The window is the challenger
 * trial window: seven elapsed days or fifty applicable judgments, anchored at
 * activation time. Evidence is rule-scoped across hosts: policy_session_counters
 * has no host_kind column, so neither counters nor decision rows are host-filtered
 * here. This is intentional promotion semantics, not a claim of per-host proof.
 *
 * Measurement caveat: applicable judgments come from mutable per-session aggregate
 * counters, while trigger/unknown numerators come from activation-scoped decision
 * rows. Counter rows have only first/last timestamps, so a row overlapping an
 * activation or seven-day window boundary contributes its whole count; the schema
 * cannot prorate it without inventing evidence. The rates below therefore use the
 * best available durable denominator, not a claim that counter rows and decision
 * rows enumerate the same judgments. In particular, not_triggered applicable
 * judgments increment the counter but are deliberately not persisted as decision
 * rows. The legacy numeric fields are derived projections used by the existing
 * promotion evaluator; the additive rate fields make this policy-native numerator
 * and denominator visible instead of hiding the mismatch.
 */
export function readPolicyShadowSummary(input: {
  readonly workspaceDir: string;
  readonly activationId: string;
  readonly now?: string;
}): PromotionEvidenceSnapshot['shadowSummary'] {
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false });
    const db = connection.getDb();
    const activation: unknown = db.prepare('SELECT artifact_id, activated_at FROM activations WHERE activation_id = ?').get(input.activationId);
    if (!isRecord(activation) || typeof activation.artifact_id !== 'string' || typeof activation.activated_at !== 'string') {
      return unavailable('policy_shadow_activation_missing');
    }
    const artifact: unknown = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(activation.artifact_id);
    if (!isRecord(artifact) || typeof artifact.content_json !== 'string') return unavailable('policy_shadow_artifact_missing');
    let ruleId: string | null = null;
    try {
      const content: unknown = JSON.parse(artifact.content_json);
      if (isRecord(content)) {
        const { ruleId: parsedRuleId } = content;
        if (typeof parsedRuleId === 'string') ruleId = parsedRuleId;
      }
    } catch {
      return unavailable('policy_shadow_artifact_malformed');
    }
    if (ruleId === null) return unavailable('policy_shadow_rule_id_missing');

    const activatedAt = activation.activated_at;
    const now = input.now ?? new Date().toISOString();
    const activatedMs = Date.parse(activatedAt);
    const nowMs = Date.parse(now);
    const windowEndMs = Number.isFinite(activatedMs) ? Math.min(nowMs, activatedMs + CHALLENGER_TRIAL_WINDOW_MS) : nowMs;
    const windowEnd = new Date(windowEndMs).toISOString();

    const counterRows = db.prepare(`
      SELECT applicable_count, first_at, last_at FROM policy_session_counters
      WHERE rule_id = ? AND mode = 'shadow' AND last_at >= ? AND first_at <= ?
    `).all(ruleId, activatedAt, windowEnd);
    let applicable = 0;
    let firstObservedAt: string | null = null;
    let lastObservedAt: string | null = null;
    for (const row of counterRows) {
      if (!isRecord(row)) continue;
      applicable += count(row.applicable_count);
      const first = text(row.first_at);
      const last = text(row.last_at);
      if (first !== null && (firstObservedAt === null || first < firstObservedAt)) firstObservedAt = first;
      if (last !== null && (lastObservedAt === null || last > lastObservedAt)) lastObservedAt = last;
    }

    const decisionRows = db.prepare(`
      SELECT expr_result, conclusion, decided_at FROM policy_decisions
      WHERE activation_id = ? AND mode = 'shadow' AND decided_at >= ? AND decided_at <= ?
    `).all(input.activationId, activatedAt, windowEnd);
    let matched = 0;
    let unknown = 0;
    let wouldBlock = 0;
    let wouldAllow = 0;
    for (const row of decisionRows) {
      if (!isRecord(row)) continue;
      if (row.expr_result === 'true') matched += 1;
      if (row.expr_result === 'unknown' || row.conclusion === 'unknown') unknown += 1;
      if (row.conclusion === 'block') wouldBlock += 1;
      if (row.conclusion === 'satisfied' || row.conclusion === 'waived' || row.conclusion === 'observe') wouldAllow += 1;
      const at = text(row.decided_at);
      if (at !== null) {
        if (firstObservedAt === null || at < firstObservedAt) firstObservedAt = at;
        if (lastObservedAt === null || at > lastObservedAt) lastObservedAt = at;
      }
    }

    const trial = evaluateChallengerTrial({ activatedAt, now, applicableJudgments: applicable });
    const triggerRate = applicable > 0 ? matched / applicable : 0;
    const unknownRate = applicable > 0 ? unknown / applicable : 0;
    return {
      observed: applicable,
      matched,
      wouldBlock,
      wouldAllow,
      requireApproval: 0,
      autoCorrect: 0,
      errors: 0,
      neutralControl: Math.max(0, applicable - matched - unknown),
      firstObservedAt,
      lastObservedAt,
      applicableJudgments: applicable,
      triggerRate,
      unknownRate,
      trial,
    };
  } catch {
    return unavailable('policy_shadow_decision_ledger_unavailable');
  } finally {
    connection?.close();
  }
}
