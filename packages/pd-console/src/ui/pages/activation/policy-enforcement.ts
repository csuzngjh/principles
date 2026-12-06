export type PolicyEnforcementStart = 'observe' | 'remind' | 'block';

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
  return value === 'observe' || value === 'remind' || value === 'block';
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
