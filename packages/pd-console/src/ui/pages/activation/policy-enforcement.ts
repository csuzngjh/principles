export type PolicyEnforcementStart = 'observe' | 'remind' | 'block' | 'pushback';

export type PolicyEnforcementChoice = {
  start: PolicyEnforcementStart;
  escalateAfterReminders: number | null;
  waiverQuota: number;
};

export type PolicyEnforcementSelectionInput = {
  start: string;
  escalateAfterReminders: string;
  waiverQuota: string;
};

export type PolicyEnforcementSelectionResult =
  | { complete: true; enforcement: PolicyEnforcementChoice }
  | { complete: false; enforcement: null };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPolicyEnforcementStart(value: unknown): value is PolicyEnforcementStart {
  return value === 'observe' || value === 'remind' || value === 'block' || value === 'pushback';
}

function isEscalationCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

function isWaiverQuota(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3;
}

export function isRulePolicyArtifactContent(content: Record<string, unknown> | null): boolean {
  return content !== null && isPlainRecord(content.rulePolicy) && content.rulePolicy.version === 2;
}

// A v2 policy uses canonical action categories, not a host's raw tool names.
const POLICY_IMPACT_ACTIONS = ['write', 'execute', 'agent', 'communicate', 'turn_end'] as const;
type PolicyImpactAction = typeof POLICY_IMPACT_ACTIONS[number];
type ImpactScope = { kind: 'policy'; values: PolicyImpactAction[] } | { kind: 'tools'; values: string[] };

export function readRuleImpactScope(content: Record<string, unknown> | null): ImpactScope | null {
  if (content === null) return null;
  if (Object.hasOwn(content, 'rulePolicy')) {
    const policy = content.rulePolicy;
    // The canonical v2 envelope has no legacy tool field. Don't compare two
    // vocabularies or trust the old field if a policy payload is inconsistent.
    if (Object.hasOwn(content, 'affectedTools') || !isPlainRecord(policy) || policy.version !== 2) return null;
    const actions: unknown = policy.appliesTo;
    if (!Array.isArray(actions) || actions.length === 0
      || !actions.every((action): action is PolicyImpactAction => POLICY_IMPACT_ACTIONS.some(known => known === action))
      || new Set(actions).size !== actions.length) return null;
    return { kind: 'policy', values: actions };
  }
  const tools = content.affectedTools;
  if (!Array.isArray(tools) || tools.length === 0
    || !tools.every((tool): tool is string => typeof tool === 'string' && /^[a-z0-9_.:-]{1,100}$/i.test(tool))) return null;
  return { kind: 'tools', values: [...new Set(tools)] };
}

export function readSuggestedPolicyEnforcement(content: Record<string, unknown> | null): PolicyEnforcementChoice | null {
  if (!isRulePolicyArtifactContent(content) || content === null || !isPlainRecord(content.rulePolicy) || !isPlainRecord(content.rulePolicy.suggestedEnforcement)) return null;
  const suggested = content.rulePolicy.suggestedEnforcement;
  const { start, escalateAfterReminders, waiverQuota } = suggested;
  if (!isPolicyEnforcementStart(start)) return null;
  if (escalateAfterReminders !== null && !isEscalationCount(escalateAfterReminders)) return null;
  if (!isWaiverQuota(waiverQuota)) return null;
  if (start !== 'remind' && escalateAfterReminders !== null) return null;
  return { start, escalateAfterReminders, waiverQuota };
}

export function resolvePolicyEnforcementSelection(input: PolicyEnforcementSelectionInput): PolicyEnforcementSelectionResult {
  if (!isPolicyEnforcementStart(input.start)) return { complete: false, enforcement: null };
  if (!/^[0-3]$/.test(input.waiverQuota)) return { complete: false, enforcement: null };
  const quota = Number(input.waiverQuota);
  if (input.start !== 'remind') {
    if (input.escalateAfterReminders !== '') return { complete: false, enforcement: null };
    return { complete: true, enforcement: { start: input.start, escalateAfterReminders: null, waiverQuota: quota } };
  }
  if (input.escalateAfterReminders === 'never') {
    return { complete: true, enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: quota } };
  }
  if (!/^[1-5]$/.test(input.escalateAfterReminders)) return { complete: false, enforcement: null };
  return { complete: true, enforcement: { start: 'remind', escalateAfterReminders: Number(input.escalateAfterReminders), waiverQuota: quota } };
}
