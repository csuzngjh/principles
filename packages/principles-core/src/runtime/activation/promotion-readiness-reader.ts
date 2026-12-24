import type { ActivationStatusRecord, CanActivateResult, PIArtifactSnapshot } from './activation-types.js';
import type { OwnerPromotionRequest, PromotionEvidenceSnapshot, PromotionReadinessResult } from './rulecode-owner-decision-service.js';
import { evaluateRuleCodePromotionReadiness, projectPromotionReadinessCriteria, REQUIRED_PROMOTION_CHECK_IDS, type PromotionReadinessCheck } from './promotion-readiness-evaluator.js';
import { policyEnforcementConstraintOf, type PolicyEnforcementConstraint } from '../internalization/rule-policy/policy-artifact.js';
import type { PolicyEnforcementHost } from '../internalization/rule-policy/rule-policy.js';

export interface PromotionReadinessReaderDeps {
  listCodeToolHookActivations(): Promise<ActivationStatusRecord[]>;
  getArtifactById(artifactId: string): Promise<PIArtifactSnapshot | null>;
  computeArtifactDigest(artifact: PIArtifactSnapshot): string;
  validateProductionArtifact(artifact: PIArtifactSnapshot): Promise<CanActivateResult>;
  collectHostChecks(artifact: PIArtifactSnapshot): Promise<PromotionReadinessCheck[]>;
  buildEvidenceSnapshot(checks: PromotionReadinessCheck[], artifact?: PIArtifactSnapshot, evaluationId?: string): PromotionEvidenceSnapshot;
  newEvaluationId(): string;
  /**
   * The delivery channels the workspace's hosts have proven right now. When it
   * answers null (no host has declared itself yet) or is not wired, the
   * artifact's own sealed snapshot decides what the Owner may choose.
   */
  policyEnforcementHost?(): PolicyEnforcementHost | null;
}

type ReadinessRequest = Pick<OwnerPromotionRequest, 'activationId' | 'expectedArtifactId' | 'expectedArtifactDigest'>;

export class PromotionReadinessReader {
  constructor(private readonly deps: PromotionReadinessReaderDeps) {}

  async evaluate(request: ReadinessRequest): Promise<PromotionReadinessResult> {
    const evaluationId = this.deps.newEvaluationId();
    const matches = (await this.deps.listCodeToolHookActivations()).filter(record => record.activationId === request.activationId);
    const activation = matches.length === 1 ? matches[0] : undefined;
    if (!activation || activation.action !== 'code_tool_hook_shadow_activate' || activation.deactivatedAt !== null) {
      return this.blocked(evaluationId, request, [{ checkId: 'activation_eligibility', status: 'failed', reasonCode: matches.length > 1 ? 'activation_not_unique' : 'active_shadow_activation_required' }]);
    }
    if (activation.artifactId !== request.expectedArtifactId) {
      return this.blocked(evaluationId, request, [{ checkId: 'lineage_binding', status: 'failed', reasonCode: 'activation_artifact_mismatch' }]);
    }
    const artifact = await this.deps.getArtifactById(activation.artifactId);
    if (!artifact) {
      return this.blocked(evaluationId, request, [{ checkId: 'lineage_binding', status: 'failed', reasonCode: 'artifact_not_found' }]);
    }
    const artifactDigest = this.deps.computeArtifactDigest(artifact);
    if (artifactDigest !== request.expectedArtifactDigest) {
      return this.blocked(evaluationId, { ...request, expectedArtifactDigest: artifactDigest }, [{ checkId: 'lineage_binding', status: 'failed', reasonCode: 'artifact_digest_mismatch' }]);
    }

    const checks: PromotionReadinessCheck[] = [
      { checkId: 'activation_eligibility', status: 'passed' },
      { checkId: 'lineage_binding', status: artifact.sourceTaskId && artifact.lineageArtifactIds.length > 0 ? 'passed' : 'failed',
        ...(artifact.sourceTaskId && artifact.lineageArtifactIds.length > 0 ? {} : { reasonCode: 'artifact_lineage_missing' }) },
    ];
    const gate = await this.deps.validateProductionArtifact(artifact);
    checks.push(
      { checkId: 'production_compile_load', status: gate.ok ? 'passed' : 'failed', ...(!gate.ok ? { reasonCode: gate.reason } : {}) },
      { checkId: 'golden_trace', status: gate.ok ? 'passed' : 'failed', ...(!gate.ok ? { reasonCode: gate.reason } : {}) },
      ...await this.deps.collectHostChecks(artifact),
    );
    // Seal in the same canonical order that readiness presents. Keep every
    // duplicate in the signed input and let the evaluator reject it as before.
    const canonicalChecks = REQUIRED_PROMOTION_CHECK_IDS.flatMap(checkId => checks.filter(check => check.checkId === checkId));
    const evidenceSnapshot = this.deps.buildEvidenceSnapshot(canonicalChecks, artifact, evaluationId);
    const evaluated = evaluateRuleCodePromotionReadiness({ evaluationId, artifactId: artifact.artifactId, artifactDigest, evidenceSnapshot, checks });
    let requiresPolicyEnforcement: boolean;
    let policyEnforcement: PolicyEnforcementConstraint | undefined;
    try {
      const content: unknown = JSON.parse(artifact.contentJson);
      requiresPolicyEnforcement = content !== null && typeof content === 'object' && !Array.isArray(content)
        && Object.hasOwn(content, 'rulePolicy');
      // The workspace's proven channels win over the snapshot the generator sealed;
      // the snapshot only stands in when no host has declared itself yet.
      const constraint = policyEnforcementConstraintOf(content);
      const workspaceHost = this.deps.policyEnforcementHost?.();
      policyEnforcement = constraint === null ? undefined : (workspaceHost ? { ...constraint, host: workspaceHost } : constraint);
    } catch {
      requiresPolicyEnforcement = false;
    }
    // A persisted decision must carry the exact checks sealed by the builder,
    // not a later display projection. Non-promotable results retain their
    // evaluator diagnostics, including the shadow-health override.
    const canPersist = evaluated.status === 'ready' || evaluated.status === 'evidence_insufficient';
    return {
      ...evaluated,
      evidenceSnapshot: canPersist ? evidenceSnapshot : evaluated.evidenceSnapshot,
      requiresPolicyEnforcement,
      ...(policyEnforcement === undefined ? {} : { policyEnforcement }),
    };
  }

  private blocked(evaluationId: string, request: ReadinessRequest, checks: PromotionReadinessCheck[]): PromotionReadinessResult {
    const evidenceSnapshot = this.deps.buildEvidenceSnapshot(checks, undefined, evaluationId);
    const failedChecks = checks.map(check => ({ checkId: check.checkId, reasonCode: check.reasonCode ?? 'hard_check_failed' }));
    return {
      status: 'blocked', evaluationId, artifactId: request.expectedArtifactId,
      artifactDigest: request.expectedArtifactDigest, evidenceSnapshot,
      failedChecks,
      criteria: projectPromotionReadinessCriteria({ safetyGateResults: checks, failedChecks, evidenceSnapshot }),
    };
  }
}
