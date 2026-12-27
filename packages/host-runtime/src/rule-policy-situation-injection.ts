/**
 * Situation self-assessment prompt injection (SPEC-PD-RULE-POLICY-001
 * Requirement 19.2, 19.3; design.md §19, P-1).
 *
 * While at least one RulePolicyV2 rule is live in the governance workspace,
 * every host injects the working-state guidance plus one line per live rule.
 * Shadow-only or empty rule sets inject nothing. The text itself is rendered
 * only by core's pure functions (`renderSituationGuidance` / `renderRulePolicyCard`)
 * — no host redefines a single word of it.
 *
 * The live-rule reading is the gate's own authority (`loadActivePolicies`):
 * rows the gate would not enforce (ineligible control state, digest mismatch)
 * surface here as faults, never as silently dropped rules (rc-9).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { computeFeatureFlagsFromConfig, SqliteConnection, type GovernanceHostKind } from '@principles/core/runtime';
import {
  renderRulePolicyCard,
  renderSituationGuidance,
  type PdLocale,
  type SituationGuidanceArgs,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { loadPdConfigForPlugin } from './pd-config.js';
import { loadActivePolicies, type PolicyLoadFault } from './rule-policy-active.js';
import { rulePolicyHostCapabilities } from './rule-policy-host-defaults.js';

const MAX_FAULT_WARNINGS = 5;

export type DecisionToolCapabilityStage = 'listed' | 'discoverable' | 'unavailable' | 'unknown';

export interface SituationGuidanceInjection {
  /** The verbatim P-1 guidance block, ending with one line per live rule. */
  readonly text: string;
  readonly liveCount: number;
  /** Rules the gate would not enforce; observable so a broken rule is never silent. */
  readonly faults: readonly (PolicyLoadFault & { readonly activationId: string })[];
}

/**
 * Build the injection for one workspace, or `undefined` when nothing may be
 * injected: the workspace has no governance database yet, or no live rule
 * exists (shadow-only and empty rule sets inject nothing, Requirement 19.2).
 *
 * Throws when the activation tables exist but cannot be read — the caller
 * must degrade observably (log), never treat it as "no live rules".
 */
export function buildSituationGuidanceInjection(input: {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceHostKind;
  readonly locale: PdLocale;
  /** Observed host capability stage for `pd_register_decision`. */
  readonly decisionToolCapabilityStage?: DecisionToolCapabilityStage;
  /**
   * Observability channel for load faults. Every fault is emitted exactly once
   * per call — whether or not any guidance ends up injected — because a live
   * rule the gate cannot enforce (digest mismatch, ineligible control state)
   * must never degrade silently (rc-9, PR-2976 review).
   */
  readonly warn?: (message: string) => void;
}): SituationGuidanceInjection | undefined {
  // No governance database yet: nothing has ever been activated in this
  // workspace, so there is provably nothing to inject. A database that
  // exists but cannot be read is different — it throws below and the
  // caller degrades observably, never silently.
  if (!fs.existsSync(path.join(input.workspaceDir, '.pd', 'state.db'))) return undefined;
  const connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const { active, faults } = loadActivePolicies(connection);
    for (const loadFault of faults.slice(0, MAX_FAULT_WARNINGS)) {
      input.warn?.(`[PD:RulePolicy] a policy the gate cannot enforce was loaded: reason=${loadFault.reason} nextAction=${loadFault.nextAction}`);
    }
    if (faults.length > MAX_FAULT_WARNINGS) {
      input.warn?.(`[PD:RulePolicy] ${faults.length - MAX_FAULT_WARNINGS} further policy load fault(s) suppressed; inspect the activation rows`);
    }
    const live = active.filter((policy) => policy.mode === 'live');
    if (live.length === 0) return undefined;
    const host = rulePolicyHostCapabilities(input.hostKind);
    const promptLines = live.map(
      (policy) => renderRulePolicyCard(policy.policy, policy.enforcement, host, input.locale).promptLine,
    );
    const loadedConfig = loadPdConfigForPlugin(input.workspaceDir);
    const enabledHosts = loadedConfig.ok ? loadedConfig.effective.config.decisionRegistration?.enabledHosts : undefined;
    const isDecisionHost = input.hostKind === 'codex' || input.hostKind === 'workbuddy' || input.hostKind === 'openclaw';
    const capabilityStage = input.decisionToolCapabilityStage ?? 'unknown';
    const decisionToolEnabled = isDecisionHost && Array.isArray(enabledHosts) && enabledHosts.includes(input.hostKind)
      // Only the new OpenClaw conditional hint needs this existing consent
      // here. Do not suggest registration when the live request would refuse
      // preemptively, and do not change the other hosts' guidance contract.
      && (input.hostKind !== 'openclaw' || capabilityStage !== 'unknown'
        || (loadedConfig.ok && computeFeatureFlagsFromConfig(loadedConfig.effective).flags.host_identity_minimal_metadata?.enabled === true));
    const guidanceArgs: SituationGuidanceArgs = {
      declareHint: null,
      livePromptLines: promptLines,
      locale: input.locale,
      decisionToolState: {
        capabilityStage,
        enabled: decisionToolEnabled,
        hostKind: input.hostKind,
      },
    };
    const text = renderSituationGuidance(guidanceArgs);
    return { text, liveCount: live.length, faults };
  } finally {
    connection.close();
  }
}
