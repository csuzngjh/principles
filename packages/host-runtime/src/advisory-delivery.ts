/**
 * Host-side reading of the gate's reminder text (SPEC-PD-RULE-POLICY-001 Requirement 12.5).
 *
 * The production gate puts the reminder of the LIVE RulePolicyV2 rules in `metadata.advisory` of
 * an allow result (never shadow, never challenger, never a RuleCode rule). Each host adapter
 * hands that text to the model through its own channel; this is the one place that validates it.
 */
import { RULE_HOST_ADVISORY_MAX } from '@principles/core/runtime/internalization/rule-policy-gate';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { SqliteConnection, type GovernanceHostKind } from '@principles/core/runtime';
import type { HostEventResult } from '@principles/core/host';

/**
 * The reminder to deliver for an allowed call, or undefined. `metadata` is untrusted at this
 * boundary (rc-1): anything but a non-blank string on an allow result is no reminder, and the
 * text is bounded to the contract length.
 */
export function liveAdvisoryOf(result: HostEventResult): string | undefined {
  if (result.decision !== 'allow') return undefined;
  const advisory: unknown = result.metadata !== undefined && Object.hasOwn(result.metadata, 'advisory') ? result.metadata.advisory : undefined;
  if (typeof advisory !== 'string' || advisory.trim().length === 0) return undefined;
  return advisory.slice(0, RULE_HOST_ADVISORY_MAX);
}

/** Exact rule ids whose complete reminder text is represented in `metadata.advisory`. */
export function liveAdvisoryRuleIdsOf(result: HostEventResult): readonly string[] {
  if (result.decision !== 'allow') return [];
  const value: unknown = result.metadata !== undefined && Object.hasOwn(result.metadata, 'advisoryRuleIds') ? result.metadata.advisoryRuleIds : undefined;
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) return [];
    ids.add(entry);
  }
  return [...ids].sort();
}

export interface PolicyAdvisoryDeliveryConfirmation {
  /** Governance workspace whose `.pd/state.db` holds the Decision_Ledger. */
  workspaceDir: string;
  /** Project identity the gate used when it wrote the decision rows. */
  projectWorkspacePath: string;
  hostKind: GovernanceHostKind;
  hostSessionId: string;
  toolCallId: string;
  /** Exact rules whose reminder text reached the host channel. */
  ruleIds: readonly string[];
}

export type PolicyAdvisoryDeliveryResult =
  | { readonly ok: true; readonly ruleIds: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Records the host-side delivery receipt for one physical tool call. Best-effort by
 * contract: a database/write failure is reported to the adapter and never thrown back
 * into the host hook. An empty `ruleIds` means no matching unconfirmed reminder existed.
 */
export function confirmPolicyAdvisoryDelivered(input: PolicyAdvisoryDeliveryConfirmation): PolicyAdvisoryDeliveryResult {
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: false, bootstrapIfMissing: false });
    const ruleIds = new SqliteDecisionLedgerStore(connection).markAdvisoryDelivered({
      hostKind: input.hostKind,
      projectWorkspacePath: input.projectWorkspacePath,
      hostSessionId: input.hostSessionId,
      toolCallId: input.toolCallId,
      ruleIds: input.ruleIds,
    });
    return { ok: true, ruleIds };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: message.replace(/\s+/g, ' ').slice(0, 300) };
  } finally {
    try {
      connection?.close();
    } catch {
      // The receipt is best-effort; close failure must not affect the host hook.
    }
  }
}
