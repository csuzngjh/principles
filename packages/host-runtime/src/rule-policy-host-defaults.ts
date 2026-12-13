/**
 * Single declaration point for the host-default exempt prefixes used by the
 * RulePolicy feature (SPEC-PD-RULE-POLICY-001 D7).
 *
 * Exempt prefixes are project-relative policy keys. A trailing `/` marks a
 * directory; no trailing `/` marks one file (`MEMORY.md`). Matching is done by
 * `matchesAnyPrefix` from `@principles/core/runtime/internalization/rule-policy-paths`,
 * which ignores the trailing `/`.
 *
 * Consumers: `session-write-targets` (what counts toward the session write
 * lower bound) today, the policy compiler / card renderer in later phases.
 * They must read these defaults here instead of repeating literals, so the
 * counted set and the enforced set cannot drift apart.
 */
import type { GovernanceHostKind } from '@principles/core/runtime';
import { MODE_DECLARATION_EXEMPT_PREFIXES } from '@principles/core/runtime/internalization/rule-policy-modes';

/** Exempt on every host: mode registration must never itself be gated. */
export const BUILTIN_EXEMPT_PREFIXES: readonly string[] = Object.freeze([...MODE_DECLARATION_EXEMPT_PREFIXES]);

const HOST_EXEMPT_PREFIXES: Readonly<Record<GovernanceHostKind, readonly string[]>> = Object.freeze({
  // OpenClaw keeps its own agent memory and PD state inside the project root.
  openclaw: Object.freeze(['memory/', 'MEMORY.md', '.state/', '.principles/']),
  codex: Object.freeze([]),
  workbuddy: Object.freeze([]),
});

/** Built-in plus host-specific exempt prefixes. Returns a fresh array each call. */
export function defaultExemptPrefixes(hostKind: GovernanceHostKind): string[] {
  return [...BUILTIN_EXEMPT_PREFIXES, ...HOST_EXEMPT_PREFIXES[hostKind]];
}
export interface RulePolicyHostCapabilities {
  readonly hasDesignGate: boolean;
  readonly hasAdvisoryChannel: boolean;
  /** Turn-end pushback delivery exists on this host. */
  readonly hasTurnEndPushback: boolean;
  readonly exemptPrefixes: readonly string[];
}

const HOST_CAPABILITIES: Readonly<Record<GovernanceHostKind, Readonly<{ hasDesignGate: boolean; hasAdvisoryChannel: boolean; hasTurnEndPushback: boolean }>>> = Object.freeze({
  // Codex owns the design-gate attestation reader and a verified allowing-hook additionalContext channel.
  codex: Object.freeze({ hasDesignGate: true, hasAdvisoryChannel: true, hasTurnEndPushback: false }),
  // Audit P0 #6 (2026-12-08, verified against D:\Code\openclaw agent-loop.ts / session-tool-result-guard.ts):
  // OpenClaw's `tool_result_persist` rewrite only reaches the persisted JSONL, never the in-memory
  // `state.context.messages` of the same turn, so a staged reminder is invisible to the model while it
  // would still be counted and escalated. Owner decision: until OpenClaw offers a truly model-visible
  // non-blocking channel, OpenClaw has NO advisory channel (remind degrades to observe,
  // `advisory_channel_unavailable`); `block` enforcement is unaffected.
  openclaw: Object.freeze({ hasDesignGate: false, hasAdvisoryChannel: false, hasTurnEndPushback: true }),
  // WorkBuddy has neither a design-gate attestation entry point nor a verified PreToolUse advisory channel.
  workbuddy: Object.freeze({ hasDesignGate: false, hasAdvisoryChannel: false, hasTurnEndPushback: false }),
});

/** Built-in plus host-specific exemptions and proven host capability facts. Returns fresh array state. */
export function rulePolicyHostCapabilities(hostKind: GovernanceHostKind): RulePolicyHostCapabilities {
  const caps = HOST_CAPABILITIES[hostKind];
  return {
    hasDesignGate: caps.hasDesignGate,
    hasAdvisoryChannel: caps.hasAdvisoryChannel,
    hasTurnEndPushback: caps.hasTurnEndPushback,
    exemptPrefixes: defaultExemptPrefixes(hostKind),
  };
}

