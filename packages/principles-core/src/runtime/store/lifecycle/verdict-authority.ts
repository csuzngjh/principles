/** Live authority for a specific already prepared decision at its actual effect write. */
import type { Database } from 'better-sqlite3';
import { PDRuntimeError } from '../../error-categories.js';
import { computeArtifactContentHash } from '../../internalization/owner-review.js';
import { parsePITaskMetadata, type OwnerResolutionRecord } from '../../internalization/pitask-metadata.js';
import type { LeaseFence } from './lease-fence.js';
import { assertAcquiredLeaseRun } from './lease-run-binding.js';

export interface VerdictAuthority {
  readonly fence: LeaseFence;
  readonly executionRunId: string;
  readonly sourceRunId: string;
  readonly reviewedArtifactId: string;
  readonly ownerResolutionId?: string;
}

function stale(): never { throw new PDRuntimeError('execution_failed', 'Prepared verdict no longer authorizes this effect'); }
function staleSource(): never { throw new PDRuntimeError('execution_failed', 'Prepared verdict no longer authorizes this effect', { reasonCode: 'verdict_source_stale' }); }

/** Verify the reviewed dependency still has this current artifact. Neither a
 * stale task epoch nor a historical artifact ID grants authority over a new input. */
export function assertCurrentVerdictInput(db: Database, taskId: string, artifactId: string): void {
  const task = db.prepare('SELECT diagnostic_json FROM tasks WHERE task_id = ?').get(taskId) as { diagnostic_json: string } | undefined;
  const meta = typeof task?.diagnostic_json === 'string' ? parsePITaskMetadata(task.diagnostic_json) : null;
  const row = db.prepare(`SELECT a.source_task_id, a.revision_epoch, t.status, t.diagnostic_json, t.task_kind, a.artifact_kind
    FROM pi_artifacts a JOIN tasks t ON t.task_id = a.source_task_id WHERE a.artifact_id = ?`).get(artifactId) as
    { source_task_id: string; revision_epoch: number; status: string; diagnostic_json: string; task_kind: string; artifact_kind: string } | undefined;
  if (!meta) stale();
  if (!row || !meta.dependencyTaskIds.includes(row.source_task_id) || row.status !== 'succeeded') staleSource();
  if ((row.task_kind === 'scribe' || row.task_kind === 'evaluator') && row.artifact_kind !== 'principle') stale();
  const dep = typeof row.diagnostic_json === 'string' ? parsePITaskMetadata(row.diagnostic_json) : null;
  if (!dep) stale();
  if (row.revision_epoch !== (dep.revisionCount ?? 0)) staleSource();
}

/** Run inside the receiver's existing SQLite write transaction, never as a
 * check-before-await substitute for commit authority. */
export function assertVerdictAuthority(db: Database, a: VerdictAuthority, effect?: 'approval' | 'revision' | 'repair' | 'validate'): void {
  assertAcquiredLeaseRun(db, a.fence, a.executionRunId);
  assertCurrentVerdictInput(db, a.fence.taskId, a.reviewedArtifactId);
  const row = db.prepare('SELECT diagnostic_json FROM tasks WHERE task_id = ?').get(a.fence.taskId) as { diagnostic_json: string } | undefined;
  const meta = typeof row?.diagnostic_json === 'string' ? parsePITaskMetadata(row.diagnostic_json) : null;
  if (!meta) stale();
  const epoch = meta.revisionCount ?? 0;
  const owner = (meta.ownerResolutions ?? []).filter(r => r.revisionEpoch === epoch && r.status !== 'superseded' && (r.action === 'accept_current' || r.action === 'reject_current'))
    .reduce<OwnerResolutionRecord | undefined>((latest, r) => !latest || r.decidedAt > latest.decidedAt ? r : latest, undefined);
  if (a.ownerResolutionId !== undefined) {
    if (!owner || owner.resolutionId !== a.ownerResolutionId || owner.sourceRunId !== a.sourceRunId) stale();
    const decisionArtifact = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ? AND source_task_id = ?').get(owner.sourceArtifactId, a.fence.taskId) as { content_json: string } | undefined;
    if (!decisionArtifact || computeArtifactContentHash(decisionArtifact.content_json) !== owner.sourceArtifactHash) stale();
  } else if (owner || meta.completionIntent?.sourceRunId !== a.sourceRunId || meta.completionIntent?.revisionEpoch !== epoch) stale();
  const stored = db.prepare('SELECT output_payload FROM runs WHERE task_id = ? AND run_id = ?').get(a.fence.taskId, a.sourceRunId) as { output_payload: string } | undefined;
  const reviewed = db.prepare('SELECT t.task_kind FROM pi_artifacts a JOIN tasks t ON t.task_id = a.source_task_id WHERE a.artifact_id = ?').get(a.reviewedArtifactId) as { task_kind: string } | undefined;
  if (!stored?.output_payload || !reviewed) stale();
  let output: unknown;
  try { output = JSON.parse(stored.output_payload); } catch { stale(); }
  if (!output || typeof output !== 'object') stale();
  const sourceField = reviewed.task_kind === 'scribe' ? 'sourceScribeArtifactId'
    : reviewed.task_kind === 'evaluator' ? 'sourceEvaluatorArtifactId' : 'sourceArtificerArtifactId';
  if (Reflect.get(output, sourceField) !== a.reviewedArtifactId) stale();
  const verdict = Reflect.get(output, sourceField === 'sourceArtificerArtifactId' ? 'evaluation' : 'review');
  if (!verdict || typeof verdict !== 'object' || Reflect.get(verdict, 'decision') !== (owner?.machineDecision ?? meta.completionIntent?.decision)) stale();
  const decision = owner?.effectiveDecision ?? meta.completionIntent?.decision;
  if (effect === 'approval' && decision !== 'approve_rollout') stale();
  if (effect === 'revision' && decision !== 'needs_revision') stale();
  if (effect === 'validate' && decision !== 'approved' && decision !== 'approve_rollout') stale();
  if (effect === 'repair' && decision !== 'needs_revision' && !(decision === 'approved' && meta.completionIntent?.transitionOverrideReason)) stale();
}


/** The actual candidate must still be the one reviewed, or the rule produced
 * by that reviewed Evaluator. Prompt full_chain uses its existing validated
 * Scribe lineage rule. */
export function assertVerdictApprovalCandidate(db: Database, authority: VerdictAuthority, input: { artifactId: string; channel: string }): void {
  const { artifactId, channel } = input;
  const reviewed = db.prepare(`SELECT a.source_task_id, a.revision_epoch, t.task_kind FROM pi_artifacts a
    JOIN tasks t ON t.task_id = a.source_task_id WHERE a.artifact_id = ?`).get(authority.reviewedArtifactId) as
    { source_task_id: string; revision_epoch: number; task_kind: string } | undefined;
  const candidate = db.prepare(`SELECT a.source_task_id, a.revision_epoch, a.validation_status, a.artifact_kind, t.status, t.diagnostic_json, t.task_kind
    FROM pi_artifacts a JOIN tasks t ON t.task_id = a.source_task_id WHERE a.artifact_id = ?`).get(artifactId) as
    { source_task_id: string; revision_epoch: number; validation_status: string; artifact_kind: string; status: string; diagnostic_json: string; task_kind: string } | undefined;
  if (!reviewed || !candidate || candidate.validation_status !== 'validated' || candidate.status !== 'succeeded') stale();
  const meta = typeof candidate.diagnostic_json === 'string' ? parsePITaskMetadata(candidate.diagnostic_json) : null;
  if (!meta || candidate.revision_epoch !== (meta.revisionCount ?? 0)) stale();
  if (reviewed.task_kind === 'scribe') {
    if (artifactId !== authority.reviewedArtifactId) stale();
    return;
  }
  if (channel === 'code_tool_hook') {
    if (candidate.artifact_kind !== 'rule' || candidate.source_task_id !== reviewed.source_task_id || candidate.revision_epoch !== reviewed.revision_epoch) stale();
    return;
  }
  // Legacy full_chain prompts still use a validated principle on the reviewed
  // Evaluator's actual dependency chain, not an unrelated validated artifact.
  if (candidate.artifact_kind !== 'principle' || candidate.task_kind === 'evaluator' || candidate.task_kind === 'rollout_reviewer') stale();
  const visited = new Set<string>();
  let wave = [reviewed.source_task_id];
  for (let depth = 0; depth < 5 && wave.length > 0; depth++) {
    const next: string[] = [];
    for (const id of wave) {
      if (id === candidate.source_task_id) return;
      if (visited.has(id)) continue;
      visited.add(id);
      const row = db.prepare('SELECT diagnostic_json FROM tasks WHERE task_id = ?').get(id) as { diagnostic_json: string } | undefined;
      if (typeof row?.diagnostic_json !== 'string') continue;
      next.push(...(parsePITaskMetadata(row.diagnostic_json)?.dependencyTaskIds ?? []));
    }
    wave = next;
  }
  stale();
}
