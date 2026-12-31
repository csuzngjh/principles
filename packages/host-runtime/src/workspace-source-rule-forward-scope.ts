import { inspectForwardObservationAuthorization } from '@principles/core/runtime/forward-observation-scope';

const FORWARD_QUALITY_PURPOSE = 'pd_source_rule_independent_quality';
export const SOURCE_RULE_QUALITY_POST_CAPTURE_KIND = 'source_rule_quality_tool_completion';

type ObservationGrant = ReturnType<typeof inspectForwardObservationAuthorization>;
type SourceRuleForwardScope = {generationDigest:string;effectiveAtMs:number;expiresAtMs:number};

/** Use the grant that authorized this write, not one installed while the hook was settling. */
export function sourceRuleForwardScopeForGrant(grant: ObservationGrant, hostKind: string | undefined): SourceRuleForwardScope | null {
  if (hostKind !== 'codex' && hostKind !== 'workbuddy' && hostKind !== 'openclaw') return null;
  if (!grant.ok || !grant.generationDigest || !grant.expiresAt) return null;
  if (grant.mode !== 'real_pilot' || grant.purpose !== FORWARD_QUALITY_PURPOSE || !grant.effectiveAt) return null;
  return { generationDigest: grant.generationDigest, effectiveAtMs: Date.parse(grant.effectiveAt), expiresAtMs: Date.parse(grant.expiresAt) };
}

export function currentSourceRuleForwardScope(workspaceDir: string, hostKind: string | undefined): SourceRuleForwardScope | null {
  if (hostKind !== 'codex' && hostKind !== 'workbuddy' && hostKind !== 'openclaw') return null;
  return sourceRuleForwardScopeForGrant(inspectForwardObservationAuthorization(workspaceDir, hostKind), hostKind);
}
