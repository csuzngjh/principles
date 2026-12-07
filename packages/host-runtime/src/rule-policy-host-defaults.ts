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
