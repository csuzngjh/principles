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
import type { PIArtifactRecord } from './pi-artifact.js';
import { hydratePITaskRecord } from './pitask-metadata.js';
import { selectTaskRevisionArtifact } from './peer-runner-contracts.js';
import type { PeerRunnerDeps } from '../runner/peer-runner-types.js';
import { extractIntentContract } from './intent-contract.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import {
  extractScribeArtifactId,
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
  directLineageArtifactIds: readonly string[],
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
 * Resolve the principle-bearing artifact from the actual reviewed Artificer
 * input, not from an Evaluator model echo. The Artificer's program-written
 * reference is preferred; its lineage supports older unbound envelopes.
 * Legacy tasks that lack either may recover a unique bearer from their
 * persisted dependency lineage. Ambiguity is never resolved by the model.
 */
export async function resolvePrincipleBearerArtifact(
  ports: Pick<RuleArtifactAssemblyPorts, 'artifactStore' | 'stateManager' | 'resolveLineageArtifactIds' | 'emitEvent'>,
  artificer: { readonly contentJson: string; readonly lineageArtifactIds: readonly string[] },
  taskId: string,
): Promise<PIArtifactRecord | null> {
  // Current revision is determined by the existing successful-task selector;
  // a retained historical artifact is not a new validation target.
  const isCurrent = async (artifact: PIArtifactRecord): Promise<boolean> => {
    if (artifact.artifactKind !== 'principle') return false;
    const task = await ports.stateManager.getTask(artifact.sourceTaskId);
    if (task === null || task.taskKind !== 'scribe' || task.status !== 'succeeded') return false;
    try {
      return selectTaskRevisionArtifact(task, [artifact], hydratePITaskRecord(task)?.revisionCount ?? 0)?.artifactId === artifact.artifactId;
    } catch { return false; }
  };
  const scribeArtifactId = extractScribeArtifactId(artificer.contentJson);
  if (scribeArtifactId !== null) {
    const scribeArtifact = await ports.artifactStore.getArtifactById(scribeArtifactId);
    if (scribeArtifact && await isCurrent(scribeArtifact)) return scribeArtifact;
    ports.emitEvent('scribe_artifact_not_principle', taskId, {
      scribeArtifactId,
      actualKind: scribeArtifact?.artifactKind ?? 'not_found',
    });
    // A named source is not interchangeable with another principle. It may
    // be missing or stale; do not guess a replacement.
    ports.emitEvent('no_principle_bearer_found', taskId, {
      scribeArtifactId, reason: 'artificer_scribe_reference_unresolvable',
      nextAction: 'restore_the_referenced_scribe_artifact',
    });
    return null;
  }

  // The particular Artificer artifact is the primary lineage authority.
  // Only historical envelopes without their own lineage use task dependencies.
  const lineageArtifactIds = artificer.lineageArtifactIds.length > 0
    ? artificer.lineageArtifactIds : (await ports.resolveLineageArtifactIds(taskId)).ids;
  const candidates = new Map<string, PIArtifactRecord>();
  for (const lineageId of lineageArtifactIds) {
    const artifact = await ports.artifactStore.getArtifactById(lineageId);
    if (artifact && hasPrincipleDraftContent(artifact.contentJson) && await isCurrent(artifact)) candidates.set(lineageId, artifact);
  }

  if (candidates.size === 0 && lineageArtifactIds.length > 0) {
    const transitiveCandidates = await resolveTransitivePrincipleCandidates(ports, taskId, lineageArtifactIds);
    for (const id of transitiveCandidates) {
      const artifact = await ports.artifactStore.getArtifactById(id);
      if (artifact && await isCurrent(artifact)) candidates.set(id, artifact);
    }
  }
  if (candidates.size === 1) return candidates.values().next().value ?? null;
  if (candidates.size > 1) {
    ports.emitEvent('principle_bearer_ambiguous', taskId, {
      candidateArtifactIds: [...candidates.keys()],
      reason: 'multiple_principle_bearing_artifacts_in_lineage',
      nextAction: 'disambiguate_principle_source_or_fix_lineage',
    });
    return null;
  }
  ports.emitEvent('no_principle_bearer_found', taskId, {
    scribeArtifactId: 'not_provided',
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
    readonly principleBearer: PIArtifactRecord | null;
    readonly taskId: string;
    readonly runId: string;
    readonly assemblyInput: RuleAssemblyInput;
    readonly lineageArtifactIds: readonly string[];
  },
): Promise<string | null> {
  const { principleBearer, taskId, runId, assemblyInput, lineageArtifactIds } = args;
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
    const authorityPrincipleId = forwarded?.identityReceipt?.principleId ?? forwarded?.sourcePrincipleId;
    if (authorityPrincipleId !== undefined && authorityPrincipleId !== policyArtifactForAssembly.content.rulePolicy.principleId) {
      throw new PDRuntimeError('input_invalid', 'Artificer RulePolicy principle does not match its authoritative Scribe identity');
    }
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
    if (principleBearer) {
      const principleArtifact = principleBearer;
      const principleBearerId = principleArtifact.artifactId;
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
