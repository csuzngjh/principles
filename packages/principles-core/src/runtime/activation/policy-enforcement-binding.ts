/**
 * Owner enforcement × the artifact it binds to, judged inside the caller's
 * write transaction (SPEC-PD-RULE-POLICY-IMPACT-001 R1).
 *
 * The durable store can see the artifact but not the workspace's current
 * hosts, so it enforces the half of the rule that is intrinsic to the
 * artifact: the evaluation point. The layer that can see the hosts runs the
 * same judgement (`checkPolicyEnforcementCompatibility` with their proven
 * capabilities) before it gets here, and the runtime degrades a start whose
 * channel disappears after the decision was recorded.
 */
import type { SqliteConnection } from '../store/sqlite-connection.js';
import { policyEnforcementConstraintOf, type PolicyEnforcementConstraint } from '../internalization/rule-policy/policy-artifact.js';
import {
  checkPolicyEnforcementCompatibility,
  type EnforcementStart,
  type PolicyEnforcement,
  type PolicyEnforcementIncompatibility,
} from '../internalization/rule-policy/rule-policy.js';

type Db = ReturnType<SqliteConnection['getDb']>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * An Owner enforcement that is well-formed but cannot act where its artifact
 * is judged. `code` is stable for the route layer; `allowedStarts` is what the
 * Owner may choose instead.
 */
export class PolicyEnforcementRefusedError extends Error {
  constructor(
    readonly code: 'policy_enforcement_incompatible' | 'policy_enforcement_change_requires_reapproval',
    readonly detail: {
      readonly reason: PolicyEnforcementIncompatibility | 'approved_level_change';
      readonly allowedStarts: readonly EnforcementStart[];
      readonly message: string;
    },
  ) {
    super(`${code}: ${detail.message}`);
    this.name = 'PolicyEnforcementRefusedError';
  }
}

/**
 * The enforcement constraint of the artifact an activation binds to. Null when
 * the artifact carries no readable RulePolicyV2: the production gate refuses
 * such an artifact too, so there is nothing here that could act wrongly.
 */
export function readArtifactEnforcementConstraint(db: Db, artifactId: string): PolicyEnforcementConstraint | null {
  const row: unknown = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
  if (!isRecord(row) || typeof row.content_json !== 'string') return null;
  try {
    return policyEnforcementConstraintOf(JSON.parse(row.content_json));
  } catch {
    return null;
  }
}

/** Refuse an enforcement that has no execution branch at the artifact's evaluation point. */
export function assertEnforcementExecutable(enforcement: PolicyEnforcement, constraint: PolicyEnforcementConstraint | null): void {
  if (constraint === null) return;
  const compatibility = checkPolicyEnforcementCompatibility(enforcement.start, constraint.appliesTo);
  if (compatibility.ok) return;
  throw new PolicyEnforcementRefusedError('policy_enforcement_incompatible', {
    reason: compatibility.reason,
    allowedStarts: compatibility.allowedStarts,
    message: compatibility.message,
  });
}
