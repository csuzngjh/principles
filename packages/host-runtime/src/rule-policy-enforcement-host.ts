/**
 * The delivery channels a workspace can offer a rule right now
 * (SPEC-PD-RULE-POLICY-IMPACT-001 R1).
 *
 * An artifact seals the capabilities its generator saw; a hand-made artifact
 * seals none, and a host's channels can change between releases. The workspace
 * is the better witness: every host that ran here persisted its tool semantics
 * under `.pd/host-tool-semantics/`, the same provenance replay and the Console
 * already read. The union over those hosts is what an Owner may be offered — a
 * level that works on one declared host is choosable, and degrades on the
 * others exactly as the gate already reports.
 */
import type { GovernanceHostKind } from '@principles/core/runtime';
import type { PolicyEnforcementHost } from '@principles/core/runtime/internalization/rule-policy-gate';
import { loadHostToolDeclarations } from './host-tool-declaration.js';
import { rulePolicyHostCapabilities } from './rule-policy-host-defaults.js';

type HostResolutionFailure = { readonly ok: false; readonly reason: string; readonly nextAction: string };

export type PolicyEnforcementHostResolution =
  /** `host: null` — no host has declared itself in this workspace yet; the caller falls back to the artifact's snapshot. */
  | { readonly ok: true; readonly host: PolicyEnforcementHost | null }
  | HostResolutionFailure;

/** A resolution that always ends in a host: the workspace's, or the artifact's snapshot. */
export type SettledPolicyEnforcementHost = { readonly ok: true; readonly host: PolicyEnforcementHost } | HostResolutionFailure;

const GOVERNANCE_HOST_KINDS: readonly GovernanceHostKind[] = ['openclaw', 'codex', 'workbuddy'];

function isGovernanceHostKind(value: string): value is GovernanceHostKind {
  return (GOVERNANCE_HOST_KINDS as readonly string[]).includes(value);
}

/** Union of the proven delivery channels of every host that declared itself in this workspace. */
export function resolvePolicyEnforcementHost(workspaceDir: string): PolicyEnforcementHostResolution {
  const loaded = loadHostToolDeclarations(workspaceDir);
  if (!loaded.ok) {
    return loaded.reason === 'host_tool_declaration_missing'
      ? { ok: true, host: null }
      : { ok: false, reason: loaded.reason, nextAction: loaded.nextAction };
  }
  const kinds = [...new Set(loaded.declarations.map((declaration) => declaration.hostKind))].filter(isGovernanceHostKind);
  if (kinds.length === 0) return { ok: true, host: null };
  return {
    ok: true,
    host: {
      hasAdvisoryChannel: kinds.some((kind) => rulePolicyHostCapabilities(kind).hasAdvisoryChannel),
      hasTurnEndPushback: kinds.some((kind) => rulePolicyHostCapabilities(kind).hasTurnEndPushback),
    },
  };
}

/**
 * The host an Owner decision is judged against: the workspace's proven channels
 * once a host has declared itself, else the artifact's sealed snapshot. A
 * malformed declaration is returned to the caller, never quietly replaced by the snapshot.
 */
export function policyEnforcementHostFor(workspaceDir: string, sealed: PolicyEnforcementHost): SettledPolicyEnforcementHost {
  const resolved = resolvePolicyEnforcementHost(workspaceDir);
  return resolved.ok ? { ok: true, host: resolved.host ?? sealed } : resolved;
}

/**
 * The readiness-reader dependency shape: the workspace's proven channels, or
 * null when none is declared (or a declaration is malformed and is reported by
 * the tool-semantics resolver) — the artifact's snapshot then decides.
 */
export function singlePolicyEnforcementHost(workspaceDir: string) {
  const loaded = loadHostToolDeclarations(workspaceDir);
  if (!loaded.ok || loaded.declarations.length !== 1) return null;
  const kind = loaded.declarations[0]?.hostKind;
  if (!kind || !isGovernanceHostKind(kind)) return null;
  const { hasAdvisoryChannel, hasTurnEndPushback } = rulePolicyHostCapabilities(kind);
  return { kind, hasAdvisoryChannel, hasTurnEndPushback };
}

export function declaredPolicyEnforcementHost(workspaceDir: string): PolicyEnforcementHost | null {
  const resolved = resolvePolicyEnforcementHost(workspaceDir);
  return resolved.ok ? resolved.host : null;
}
