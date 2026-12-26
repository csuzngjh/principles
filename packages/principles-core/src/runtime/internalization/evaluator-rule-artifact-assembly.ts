/**
 * RulePolicyV2 rule artifact assembly & principle-bearer resolution extracted
 * from EvaluatorRunner (PRI-1359 P2-2).
 *
 * @runner-telemetry-scope evaluator
 * Strictly acyclic: depends only on evaluator-runner-types.ts and narrow store
 * / telemetry callbacks — never on EvaluatorRunner.
 */
import type { VerdictAuthority } from '../store/lifecycle/verdict-authority.js';
import { PDRuntimeError } from '../error-categories.js';
import { verifyArtifactCandidateIdentity } from './candidate-identity.js';
import type { CandidateIdentityReceipt } from '../types/rule-candidate-binding.js';
import type { EvaluatorOutputV1, EvaluatorOutputV2 } from './evaluator-output.js';
import type { PeerRunnerDeps } from '../runner/peer-runner-types.js';
import { extractIntentContract } from './intent-contract.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import {
  hasPrincipleDraftContent,
  parseArtificerArtifactRecord,
  readDreamerArtifactIdFromScribeArtifact,
  resolveRuleSourcePrincipleId,
  type EvaluatorRunnerDeps,
  type IdentityStampFailureReason,
  type RuleAssemblyInput,
} from './evaluator-runner-types.js';

export interface RuleArtifactAssemblyPorts {
  readonly artifactStore: PeerRunnerDeps['artifactStore'];
  readonly verdictAuthority?: VerdictAuthority;
  readonly stateManager: PeerRunnerDeps['stateManager'];
  readonly ledgerIdentity: NonNullable<EvaluatorRunnerDeps['ledgerIdentity']> | null;
  readonly resolveLineageArtifactIds: (taskId: string) => Promise<{ readonly ids: string[] }>;
  readonly emitEvent: (event: string, taskId: string, payload: Record<string, unknown>) => void;
}

/**
 * Resolve principle-bearing artifacts from transitive lineage (depth 2).
 * Bounded to depth 2 to prevent unbounded traversal; cycle-safe via visited set.
 */
export async function resolveTransitivePrincipleCandidates(
  ports: Pick<RuleArtifactAssemblyPorts, 'artifactStore' | 'resolveLineageArtifactIds'>,
  evaluatorTaskId: string,
  directLineageArtifactIds: string[],
): Promise<string[]> {
  const candidates: string[] = [];
  const visited = new Set<string>([evaluatorTaskId]);

  for (const artifactId of directLineageArtifactIds) {
    if (visited.has(artifactId)) continue;
    visited.add(artifactId);

    const artifact = await ports.artifactStore.getArtifactById(artifactId);
    if (!artifact) continue;

    const { ids: deeperLineageIds } = await ports.resolveLineageArtifactIds(artifact.sourceTaskId);
    for (const deeperId of deeperLineageIds) {
      if (visited.has(deeperId)) continue;
      visited.add(deeperId);

      const deeperArtifact = await ports.artifactStore.getArtifactById(deeperId);
      if (!deeperArtifact) continue;
      if (deeperArtifact.artifactKind !== 'principle') continue;
      if (hasPrincipleDraftContent(deeperArtifact.contentJson)) {
        candidates.push(deeperId);
      }
    }
  }

  return candidates;
}

/**
 * Resolve the principle-bearing artifact that the evaluator should validate.
 *
 * Strategy 1: Use scribeArtifactId from sourceTrace.
 * Strategy 2: Search direct & transitive (depth 2) lineage for principle-kind
 *             artifacts carrying principleDraft.
 * Ambiguous candidates (> 1) → fail loud with telemetry, return null (ERR-018).
 */
export async function resolvePrincipleBearerArtifact(
  ports: Pick<RuleArtifactAssemblyPorts, 'artifactStore' | 'resolveLineageArtifactIds' | 'emitEvent'>,
  output: EvaluatorOutputV1,
  taskId: string,
): Promise<string | null> {
  const scribeArtifactId = output.sourceTrace?.scribeArtifactId;
  if (typeof scribeArtifactId === 'string' && scribeArtifactId.trim() !== '') {
    const scribeArtifact = await ports.artifactStore.getArtifactById(scribeArtifactId);
    if (scribeArtifact && scribeArtifact.artifactKind === 'principle') {
      return scribeArtifactId;
    }
    ports.emitEvent('scribe_artifact_not_principle', taskId, {
      scribeArtifactId,
      actualKind: scribeArtifact?.artifactKind ?? 'not_found',
    });
  }

  const { ids: lineageArtifactIds } = await ports.resolveLineageArtifactIds(taskId);
  const candidates: string[] = [];
  for (const lineageId of lineageArtifactIds) {
    const artifact = await ports.artifactStore.getArtifactById(lineageId);
    if (!artifact) continue;
    if (artifact.artifactKind !== 'principle') continue;
    if (hasPrincipleDraftContent(artifact.contentJson)) {
      candidates.push(lineageId);
    }
  }

  if (candidates.length === 0 && lineageArtifactIds.length > 0) {
    const transitiveCandidates = await resolveTransitivePrincipleCandidates(ports, taskId, lineageArtifactIds);
    candidates.push(...transitiveCandidates);
  }

  if (candidates.length === 1) {
    const [only] = candidates;
    return only ?? null;
  }

  if (candidates.length > 1) {
    ports.emitEvent('principle_bearer_ambiguous', taskId, {
      candidateArtifactIds: candidates,
      reason: 'multiple_principle_bearing_artifacts_in_lineage',
      nextAction: 'disambiguate_principle_source_or_fix_lineage',
    });
    return null;
  }

  ports.emitEvent('no_principle_bearer_found', taskId, {
    runId: output.taskId,
    scribeArtifactId: scribeArtifactId ?? 'not_provided',
    lineageCount: lineageArtifactIds.length,
    reason: 'no_principle_bearing_artifact_in_lineage',
    nextAction: 'verify_scribe_artifact_exists_and_has_principle_draft',
  });
  return null;
}

/**
 * Assemble and persist the declarative RulePolicyV2 rule artifact.
 */
export async function assembleEvaluatorRuleArtifact(
  ports: RuleArtifactAssemblyPorts,
  args: {
    readonly output: EvaluatorOutputV2;
    readonly taskId: string;
    readonly runId: string;
    readonly assemblyInput: RuleAssemblyInput;
    readonly lineageArtifactIds: readonly string[];
  },
): Promise<string | null> {
  const { output, taskId, runId, assemblyInput, lineageArtifactIds } = args;
  if (!assemblyInput.artificerArtifact) {
    ports.emitEvent('rule_assembly_failed', taskId, {
      runId,
      reason: 'no_artificer_artifact_in_context',
      nextAction: 'verify_buildContext_resolves_artificer_artifact',
    });
    return null;
  }

  const artificerRecord = parseArtificerArtifactRecord(assemblyInput.artificerArtifact);
  const policyArtifactForAssembly = artificerRecord === null
    ? { ok: false as const, errors: ['artificer record unavailable'] }
    : validateRulePolicyArtifactContent(artificerRecord);

  const writePolicyRuleArtifact = async (forwarded?: {
    readonly identityReceipt?: CandidateIdentityReceipt;
    readonly scribeArtifactId?: string;
    readonly dreamerArtifactId?: string;
    readonly sourcePrincipleId?: string;
  }): Promise<string | null> => {
    if (!policyArtifactForAssembly.ok) return null;
    const ruleArtifactId = `pi-rule-${taskId}-${runId}`;
    const nowIso = new Date().toISOString();
    const flattenedLineage = new Set(lineageArtifactIds);
    const pendingLineage = [...lineageArtifactIds];
    for (let depth = 0; depth < 8 && pendingLineage.length > 0; depth += 1) {
      const current = pendingLineage.splice(0, pendingLineage.length);
      for (const artifactId of current) {
        const lineageArtifact = await ports.artifactStore.getArtifactById(artifactId);
        for (const upstreamId of lineageArtifact?.lineageArtifactIds ?? []) {
          if (!flattenedLineage.has(upstreamId)) {
            flattenedLineage.add(upstreamId);
            pendingLineage.push(upstreamId);
          }
        }
      }
    }
    if (forwarded?.scribeArtifactId) flattenedLineage.add(forwarded.scribeArtifactId);
    if (forwarded?.dreamerArtifactId) flattenedLineage.add(forwarded.dreamerArtifactId);
    const assembledContent = {
      ...policyArtifactForAssembly.content,
      ...(forwarded?.identityReceipt ? { identityResolution: forwarded.identityReceipt } : {}),
      ...(forwarded?.scribeArtifactId ? { sourceTrace: {
        scribeArtifactId: forwarded.scribeArtifactId,
        ...(forwarded.dreamerArtifactId ? { dreamerArtifactId: forwarded.dreamerArtifactId } : {}),
      } } : {}),
    };
    const validatedAssembly = validateRulePolicyArtifactContent(assembledContent);
    if (!validatedAssembly.ok) {
      ports.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: `policy_rule_artifact_identity_envelope_invalid: ${validatedAssembly.errors.join('; ')}`,
        nextAction: 'repair the policy artifact identity envelope before approval or activation',
      });
      return null;
    }
    try {
      await ports.artifactStore.upsertArtifact({
        artifactId: ruleArtifactId,
        artifactKind: 'rule',
        sourceTaskId: taskId,
        sourcePrincipleId: forwarded?.sourcePrincipleId ?? validatedAssembly.content.rulePolicy.principleId,
        sourceRuleId: validatedAssembly.content.ruleId,
        lineageArtifactIds: [...flattenedLineage],
        validationStatus: 'validated',
        contentJson: JSON.stringify(validatedAssembly.content),
        createdAt: nowIso,
        updatedAt: nowIso,
      }, ports.verdictAuthority);
      return ruleArtifactId;
    } catch (error: unknown) {
      if (error instanceof PDRuntimeError && (error.category === 'lease_conflict'
        || (error.category === 'execution_failed' && error.details?.reasonCode === 'verdict_source_stale'))) throw error;
      const message = error instanceof Error ? error.message : String(error);
      ports.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: `policy_rule_artifact_write_failed: ${message}`,
        nextAction: 'task_will_retry; resume the durable completion intent with the same rule artifact id',
      });
      // The validated rule is a required completion effect. Keep the intent
      // pending on write failure; artifact_commit_failed is retryable, like
      // the evaluator's own artifact write (storage_unavailable is permanent).
      throw new PDRuntimeError('artifact_commit_failed', `Policy rule artifact write failed: ${message}`);
    }
  };

  if (policyArtifactForAssembly.ok && !ports.ledgerIdentity?.resolveForCandidate) {
    return writePolicyRuleArtifact();
  }

  let resolvedSourcePrincipleId: string | undefined;
  let identityStampReason: IdentityStampFailureReason | null = null;
  let forwardedIdentityReceipt: CandidateIdentityReceipt | undefined;
  let forwardedDreamerArtifactId: string | undefined;
  let forwardedScribeArtifactId: string | undefined;
  try {
    const principleBearerId = await resolvePrincipleBearerArtifact(ports, output, taskId);
    if (principleBearerId) {
      const principleArtifact = await ports.artifactStore.getArtifactById(principleBearerId);
      if (principleArtifact) {
        forwardedDreamerArtifactId = readDreamerArtifactIdFromScribeArtifact(principleArtifact.contentJson) ?? undefined;
        forwardedScribeArtifactId = principleArtifact.artifactId;
        if (ports.ledgerIdentity?.resolveForCandidate) {
          const identity = await verifyArtifactCandidateIdentity(principleArtifact, {
            ledger: { resolveForCandidate: ports.ledgerIdentity.resolveForCandidate },
            getArtifactById: id => ports.artifactStore.getArtifactById(id),
            getTaskDiagnosticJson: async id => (await ports.stateManager.getTask(id))?.diagnosticJson ?? null,
          });
          forwardedIdentityReceipt = {
            candidateId: identity.candidateId, basis: identity.basis, principleId: identity.principleId,
            ...(identity.bindingRevision !== undefined ? { bindingRevision: identity.bindingRevision } : {}),
            ...(identity.decisionId !== undefined ? { decisionId: identity.decisionId } : {}),
          };
        }
        const stamp = resolveRuleSourcePrincipleId(principleArtifact, ports.ledgerIdentity);
        if (stamp.ok) {
          resolvedSourcePrincipleId = stamp.principleId;
          ports.emitEvent('identity_stamp_success', taskId, {
            runId,
            principleId: stamp.principleId,
            bearerArtifactId: principleBearerId,
          });
        } else {
          identityStampReason = stamp.reason;
        }
        let parsedPrincipleContent: unknown;
        try {
          parsedPrincipleContent = JSON.parse(principleArtifact.contentJson);
        } catch {
          parsedPrincipleContent = principleArtifact.contentJson;
        }
        const contract = extractIntentContract(parsedPrincipleContent);
        if (contract === null) {
          ports.emitEvent('intent_contract_absent_on_principle', taskId, {
            principleArtifactId: principleBearerId,
            nextAction: 'pre_contract_scribe_artifact_backward_compatible',
          });
        }
      }
    }
  } catch (resolveErr) {
    ports.emitEvent('rule_principle_id_resolve_failed', taskId, {
      runId,
      reason: resolveErr instanceof Error ? resolveErr.message : String(resolveErr),
      nextAction: 'verify_scribe_artifact_lineage',
    });
  }

  if (ports.ledgerIdentity?.resolveForCandidate && !forwardedIdentityReceipt) {
    ports.emitEvent('rule_assembly_failed', taskId, {
      runId,
      reason: 'candidate_identity_unavailable',
      nextAction: 'review_current_binding_and_revise_scribe',
    });
    return null;
  }
  if (identityStampReason !== null) {
    ports.emitEvent('identity_stamp_failed', taskId, {
      runId,
      reason: identityStampReason,
      nextAction: 'verify_scribe_identity_stamp',
    });
  } else if (!resolvedSourcePrincipleId) {
    ports.emitEvent('rule_assembly_failed', taskId, {
      runId,
      reason: 'sourcePrincipleId_unresolved',
      nextAction: 'verify_scribe_artifact_lineage_before_enqueuing_rule_approval',
    });
    return null;
  }

  if (policyArtifactForAssembly.ok) {
    return writePolicyRuleArtifact({
      ...(forwardedIdentityReceipt ? { identityReceipt: forwardedIdentityReceipt } : {}),
      ...(forwardedScribeArtifactId ? { scribeArtifactId: forwardedScribeArtifactId } : {}),
      ...(forwardedDreamerArtifactId ? { dreamerArtifactId: forwardedDreamerArtifactId } : {}),
      ...(resolvedSourcePrincipleId ? { sourcePrincipleId: resolvedSourcePrincipleId } : {}),
    });
  }

  ports.emitEvent('rule_assembly_failed', taskId, {
    runId,
    reason: 'artifact_not_rule_policy',
    nextAction: 'regenerate the rule as a valid RulePolicyV2 artifact',
  });
  return null;
}
