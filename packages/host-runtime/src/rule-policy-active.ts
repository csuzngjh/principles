/**
 * Active RulePolicyV2 rules of a governance workspace (SPEC-PD-RULE-POLICY-001
 * Requirement 10.13, 10.14; design.md §13).
 *
 * Two consumers share one reading of "what is an active policy":
 *   - the RuleHost gate (`production-rulehost-gate.ts`) decides each tool call with them;
 *   - `pd mode declare | waive` (pd-cli) asks which follow-up questions the rules attach to
 *     each act and which rule accepts a waiver.
 *
 * `parseActivePolicy` is the single judgement of one artifact: untrusted `content_json`
 * (rc-1, rc-2) is validated by core's `validateRulePolicyV2`, the artifact's catalog versions
 * are checked against this build, and the Owner's `PolicyEnforcement` is read from the
 * activation decision, never from the artifact (design D7). A rejected artifact returns a
 * structured fault (reason + nextAction); nothing is silently skipped (rc-9).
 *
 * `loadActivePolicies` reads read-only. It applies the same enforcement-time conditions the
 * gate applies to a policy row (eligible control state, approved digest still matching);
 * rows the gate would not enforce are returned as faults, not as active policies.
 */
import { LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL } from './rule-decision-selector.js';
import {
  type SqliteActivationSafetyStore,
  verifyPiArtifactRowDigest,
  type SqliteConnection,
} from '@principles/core/runtime';
import {
  COGNITIVE_ACT_REGISTRY_VERSION,
  FACT_CATALOG_VERSION,
  validatePolicyEnforcement,
  validateRulePolicyV2,
  type PolicyEnforcement,
  type RulePolicyV2,
} from '@principles/core/runtime/internalization/rule-policy-gate';

export type PolicyMode = 'live' | 'shadow' | 'challenger';

/** `activations.action` values that arm a rule policy, and the mode each one stands for. */
export const POLICY_ACTIVATION_ACTIONS = Object.freeze({
  code_tool_hook_live_activate: 'live',
  code_tool_hook_shadow_activate: 'shadow',
  code_tool_hook_challenger_activate: 'challenger',
} as const satisfies Readonly<Record<string, PolicyMode>>);

export function policyModeOfAction(action: unknown): PolicyMode | null {
  if (typeof action !== 'string' || !Object.hasOwn(POLICY_ACTIVATION_ACTIONS, action)) return null;
  const mode: PolicyMode | undefined = Reflect.get(POLICY_ACTIVATION_ACTIONS, action);
  return mode ?? null;
}

/** The CLI and the native registration capability must ask the same live questions. */
type DecisionQuestion = ActivePolicy['policy']['obligation']['customChecks'][number];
export function liveDecisionQuestions(policies: readonly ActivePolicy[]): {
  required: Record<DecisionQuestion['act'], string[]> | undefined;
  checks: DecisionQuestion[];
} {
  type Check = ActivePolicy['policy']['obligation']['customChecks'][number];
  const checks = new Map<string, Check>();
  const ids: Record<Check['act'], string[]> = {
    clarify: [], investigate: [], weigh: [], anticipate: [], diagnose: [], scope: [], verify: [], escalate: [],
  };
  for (const entry of policies) {
    if (entry.mode !== 'live') continue;
    for (const check of entry.policy.obligation.customChecks) {
      const key = JSON.stringify([check.act, check.id]);
      const previous = checks.get(key);
      if (previous && previous.question !== check.question) throw new Error('conflicting_live_question');
      if (!previous) {
        checks.set(key, check);
        ids[check.act].push(check.id);
      }
    }
  }
  return { required: checks.size ? ids : undefined, checks: [...checks.values()] };
}

export interface ActivePolicy {
  readonly activationId: string;
  readonly artifactId: string;
  /** The id waivers, reminders and the ledger use for this rule. */
  readonly ruleId: string;
  /** First artifact id of the rule's version chain; the artifact id itself when the artifact names none. */
  readonly ruleLineageId: string;
  readonly mode: PolicyMode;
  readonly policy: RulePolicyV2;
  /** The Owner's decision, from the activation decision record. */
  readonly enforcement: PolicyEnforcement;
}

export interface PolicyLoadFault {
  readonly reason: string;
  readonly nextAction: string;
}

export type PolicyParseResult =
  | { readonly ok: true; readonly active: ActivePolicy }
  | { readonly ok: false; readonly fault: PolicyLoadFault };

export interface PolicyArtifactRef {
  readonly activationId: string;
  readonly artifactId: string;
  /** `pi_artifacts.source_rule_id`, when set. */
  readonly sourceRuleId: string | null;
  readonly mode: PolicyMode;
}

const MAX_ERRORS_IN_REASON = 3;
const MAX_FAULT_TEXT = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function bounded(text: string): string {
  return text.replace(/\s+/g, ' ').slice(0, MAX_FAULT_TEXT);
}

function fault(reason: string, nextAction: string): { readonly ok: false; readonly fault: PolicyLoadFault } {
  return { ok: false, fault: { reason: bounded(reason), nextAction: bounded(nextAction) } };
}

/** An artifact is a policy candidate when `content_json.rulePolicy` is an object with `version === 2`. */
export function isPolicyArtifactContent(content: unknown): content is Record<string, unknown> {
  if (!isRecord(content)) return false;
  const policy = ownValue(content, 'rulePolicy');
  return isRecord(policy) && ownValue(policy, 'version') === 2;
}

function readVersion(content: Record<string, unknown>, key: string): number | null {
  const value = ownValue(content, key);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function readEnforcement(enforcementJson: unknown): { readonly ok: true; readonly enforcement: PolicyEnforcement } | { readonly ok: false; readonly fault: PolicyLoadFault } {
  if (enforcementJson === null || enforcementJson === undefined) {
    return fault(
      'enforcement_missing: the activation has no Owner enforcement decision',
      'record the Owner enforcement decision for this activation (observe, remind or block) and reactivate; the policy was not evaluated',
    );
  }
  if (typeof enforcementJson !== 'string') {
    return fault('enforcement_invalid: enforcement_json is not text', 'repair the activation decision record; the policy was not evaluated');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(enforcementJson);
  } catch (error: unknown) {
    return fault(
      `enforcement_invalid: enforcement_json is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      'repair the activation decision record; the policy was not evaluated',
    );
  }
  const checked = validatePolicyEnforcement(parsed);
  if (!checked.ok) {
    const detail = checked.errors.slice(0, MAX_ERRORS_IN_REASON).map((error) => `${error.path}: ${error.message}`).join('; ');
    return fault(`enforcement_invalid: ${detail}`, 'record a valid Owner enforcement decision for this activation; the policy was not evaluated');
  }
  return { ok: true, enforcement: checked.enforcement };
}

/**
 * Judge one policy artifact. `content` must already satisfy `isPolicyArtifactContent` and have
 * passed the digest check. A catalog or act registry version above this build's is refused
 * (`catalog_version_unsupported`); a lower one is accepted because facts and acts only grow.
 */
export function parseActivePolicy(ref: PolicyArtifactRef, content: Record<string, unknown>, enforcementJson: unknown): PolicyParseResult {
  const validated = validateRulePolicyV2(ownValue(content, 'rulePolicy'));
  if (!validated.ok) {
    const detail = validated.errors.slice(0, MAX_ERRORS_IN_REASON).map((error) => `${error.path}: ${error.message}`).join('; ');
    return fault(
      `policy_artifact_invalid: ${detail}`,
      'regenerate the rule policy artifact and approve it again; the policy was not evaluated',
    );
  }
  const factCatalogVersion = readVersion(content, 'factCatalogVersion');
  const actRegistryVersion = readVersion(content, 'actRegistryVersion');
  if (factCatalogVersion === null || actRegistryVersion === null) {
    return fault(
      'policy_artifact_invalid: factCatalogVersion and actRegistryVersion must be positive integers',
      'regenerate the rule policy artifact and approve it again; the policy was not evaluated',
    );
  }
  if (factCatalogVersion > FACT_CATALOG_VERSION || actRegistryVersion > COGNITIVE_ACT_REGISTRY_VERSION) {
    return fault(
      `catalog_version_unsupported: artifact uses fact catalog ${factCatalogVersion} and act registry ${actRegistryVersion}; this build supports ${FACT_CATALOG_VERSION} and ${COGNITIVE_ACT_REGISTRY_VERSION}`,
      'update PD to a build that supports this artifact, or regenerate the rule with this build; the policy was not evaluated',
    );
  }
  const enforcement = readEnforcement(enforcementJson);
  if (!enforcement.ok) return enforcement;
  return {
    ok: true,
    active: {
      activationId: ref.activationId,
      artifactId: ref.artifactId,
      ruleId: nonEmptyString(ownValue(content, 'ruleId')) ?? ref.sourceRuleId ?? ref.artifactId,
      ruleLineageId: nonEmptyString(ownValue(content, 'ruleLineageId')) ?? ref.artifactId,
      mode: ref.mode,
      policy: validated.policy,
      enforcement: enforcement.enforcement,
    },
  };
}

// ── read-only loader (pd mode) ───────────────────────────────────────────────

export interface ActivePolicyLoad {
  readonly active: readonly ActivePolicy[];
  /** Rows that look like policies but would not be enforced, with the reason. */
  readonly faults: readonly (PolicyLoadFault & { readonly activationId: string })[];
}

const ACTIVE_POLICY_ROWS_SQL = `
  SELECT a.activation_id, a.artifact_id, a.action,
         c.enforcement AS control_enforcement,
         d.artifact_digest AS approved_artifact_digest,
         d.enforcement_json AS enforcement_json
  FROM activations a
  LEFT JOIN activation_control_states c ON a.activation_id = c.activation_id
  LEFT JOIN activation_decisions d ON d.rowid = (${LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL})
  WHERE a.channel = 'code_tool_hook' AND a.deactivated_at IS NULL
  ORDER BY a.activated_at ASC
`;

const ARTIFACT_ROW_SQL = `
  SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
         lineage_artifact_ids, validation_status, content_json, created_at, updated_at
  FROM pi_artifacts WHERE artifact_id = ?
`;

function parseContent(contentJson: string): unknown {
  try {
    return JSON.parse(contentJson);
  } catch {
    // Not JSON: not a policy artifact. The code branch of the gate reports it as invalid.
    return null;
  }
}

/**
 * Active rule policies (live, shadow and challenger) of the governance workspace behind
 * `connection`. Throws when the activation tables cannot be read: the caller must treat that as
 * "unknown", never as "no policies".
 */
export function loadActivePolicies(connection: SqliteConnection): ActivePolicyLoad {
  const db = connection.getDb();
  const rows: unknown = db.prepare(ACTIVE_POLICY_ROWS_SQL).all();
  if (!Array.isArray(rows)) throw new Error('active_policy_rows_invalid: activation query did not return rows');
  const active: ActivePolicy[] = [];
  const faults: { reason: string; nextAction: string; activationId: string }[] = [];
  for (const row of rows) {
    if (!isRecord(row)) throw new Error('active_policy_rows_invalid: activation row is not an object');
    const mode = policyModeOfAction(row.action);
    const activationId = nonEmptyString(row.activation_id);
    const artifactId = nonEmptyString(row.artifact_id);
    if (mode === null || activationId === null || artifactId === null) continue;
    const artifact: unknown = db.prepare(ARTIFACT_ROW_SQL).get(artifactId);
    if (!isRecord(artifact) || typeof artifact.content_json !== 'string') continue;
    const content = parseContent(artifact.content_json);
    if (!isPolicyArtifactContent(content)) continue;
    const refuse = (result: { fault: PolicyLoadFault }): void => {
      faults.push({ ...result.fault, activationId });
    };
    if (row.control_enforcement !== 'eligible') {
      refuse(fault(`activation_not_eligible: ${activationId}`, 'review the activation control state; the policy is not enforced'));
      continue;
    }
    const approvedDigest = typeof row.approved_artifact_digest === 'string' ? row.approved_artifact_digest : null;
    const digest = verifyPiArtifactRowDigest(artifact, artifact.content_json, approvedDigest);
    if (digest.outcome !== 'verified') {
      refuse(fault(`policy_digest_${digest.outcome}: ${activationId}`, 'the artifact does not match its Owner-approved digest; re-approve the rule; the policy is not enforced'));
      continue;
    }
    const sourceRuleId = nonEmptyString(artifact.source_rule_id);
    const parsed = parseActivePolicy({ activationId, artifactId, sourceRuleId, mode }, content, row.enforcement_json);
    if (parsed.ok) active.push(parsed.active);
    else refuse(parsed);
  }
  return { active, faults };
}

/**
 * Why a challenger cannot sample, for the gate's skip warning (rc-9): the same
 * judgement as `effectiveChallengerSourceStatus` (anything non-'current' never
 * samples), but a genuine store read failure keeps its own reason text instead
 * of collapsing into the data-state 'unavailable'. Returns null for a current
 * source. Never throws.
 */
export function challengerSourceSkipReason(safety: SqliteActivationSafetyStore, activationId: string): string | null {
  if (typeof safety.readPolicyChallengerSourceStatus !== 'function') return 'unavailable: Core cannot certify challenger sources';
  try {
    const status = safety.readPolicyChallengerSourceStatus(activationId);
    return status === 'current' ? null : status;
  } catch (error: unknown) {
    return `unavailable: source read failed (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** The decided_at of the same Owner decision the gate uses to bind this activation. */
export function readLatestOwnerDecisionDecidedAt(connection: SqliteConnection, activationId: string): string | null {
  try {
    const row: unknown = connection.getDb().prepare(`
      SELECT d.decided_at AS decided_at
      FROM activations a
      LEFT JOIN activation_decisions d ON d.rowid = (${LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL})
      WHERE a.activation_id = ?
    `).get(activationId);
    if (!isRecord(row) || typeof row.decided_at !== 'string' || row.decided_at.length === 0) return null;
    return row.decided_at;
  } catch {
    return null;
  }
}

/** Older mixed Core packages cannot certify a challenger, but must not affect live rules. */
export function effectiveChallengerSourceStatus(safety: SqliteActivationSafetyStore, activationId: string):
  'current' | 'retired' | 'unavailable' {
  const reason = challengerSourceSkipReason(safety, activationId);
  return reason === null ? 'current' : reason === 'retired' ? 'retired' : 'unavailable';
}
