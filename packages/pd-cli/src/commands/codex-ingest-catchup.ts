/**
 * pd codex ingest catch-up command implementation (Codex Governance Closure
 * Slice C, PRI-624; SPEC §13/§15 recovery command).
 *
 * Performs ONE bounded non-destructive catch-up pass over the workspace's
 * durable Codex checkpoints: resolves each previously-authenticated rollout
 * by exact uuid, re-authorizes the transcript path, and resumes the bounded
 * incremental ingestion from the checkpoint — then feeds any admission
 * candidates through the same Slice B admission/continuation pass the hook
 * uses. Flag-off (`codex_conversation_ingestion=false`) performs ZERO
 * transcript filesystem I/O and reports a structured skip.
 *
 * This is the manual-mode counterpart of the Companion worker's catch-up
 * step (worker cycle step 2); it creates no LLM execution.
 *
 * CLI gate compliance:
 * - cli-1: --json outputs exactly one parseable JSON object on stdout.
 * - cli-2: exit paths stop execution.
 * - cli-5/6: skipped/degraded results carry reason + nextAction; nothing is
 *   mutated on failure (the ingestion seam is transactional per rollout).
 */
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { catchUpCodexIngestion, summarizeCodexCatchUpFailures, countCodexInitialIngests, type CodexCatchUpResult } from '@principles/codex-adapter';

interface CodexIngestCatchUpOptions {
  workspace?: string;
  json?: boolean;
  maxRollouts?: number;
}

/** PRI-1377: an unresolved lineage conflict and the exact kept row it holds on. */
export interface CodexIngestCatchUpConflict {
  rolloutIdentity: string;
  recordId: number | null;
  logicalKey: string;
  ordinal: number | null;
  recordByteStart: number | null;
}

export interface CodexIngestCatchUpReport {
  generatedAt: string;
  host: 'codex';
  workspace: string;
  status: 'ok' | 'degraded' | 'skipped';
  reason?: string;
  nextAction?: string;
  rolloutsProcessed: number;
  initialIngests: number;
  remainingLagRollouts: string[];
  unexaminedRollouts: string[];
  moreLiveRoots?: true;
  degradations: string[];
  /** Present only when at least one processed rollout holds an unresolved conflict. */
  conflicts?: CodexIngestCatchUpConflict[];
  /** Present only when Codex archived at least one rollout this pass; nothing more can or will be read from them. */
  archivedRollouts?: string[];
}

function buildReport(generatedAt: string, workspace: string, result: CodexCatchUpResult): CodexIngestCatchUpReport {
  if (result.status === 'skipped') {
    return {
      generatedAt,
      host: 'codex',
      workspace,
      status: 'skipped',
      reason: result.reason,
      nextAction: result.nextAction,
      rolloutsProcessed: 0,
      initialIngests: 0,
      remainingLagRollouts: [],
      unexaminedRollouts: [],
      degradations: [],
    };
  }
  const failures = summarizeCodexCatchUpFailures(result);
  const [first] = failures;
  const conflicts: CodexIngestCatchUpConflict[] = [];
  for (const row of result.rollouts) {
    const { outcome } = row;
    if (outcome.status !== 'degraded' || outcome.conflict === undefined) continue;
    conflicts.push({
      rolloutIdentity: row.rolloutIdentity,
      recordId: outcome.conflict.existingRecordId,
      logicalKey: outcome.conflict.logicalKey,
      ordinal: outcome.conflict.ordinal,
      recordByteStart: outcome.conflict.recordByteStart,
    });
  }
  const archived = result.archivedRollouts ?? [];
  return {
    generatedAt,
    host: 'codex',
    workspace,
    status: result.status,
    rolloutsProcessed: result.rollouts.length,
    initialIngests: countCodexInitialIngests(result.rollouts),
    remainingLagRollouts: [...result.remainingLagRollouts],
    unexaminedRollouts: [...result.unexaminedRollouts],
    ...(result.moreLiveRoots ? {moreLiveRoots:true} : {}),
    degradations: failures.map(failure => failure.reason),
    ...(conflicts.length > 0 ? { conflicts } : {}),
    ...(archived.length > 0 ? { archivedRollouts: [...archived] } : {}),
    ...(first ? {reason: `catch_up:${first.reason}`,nextAction:first.nextAction} : {}),
  };
}

export async function handleCodexIngestCatchUp(options: CodexIngestCatchUpOptions): Promise<void> {
  const generatedAt = new Date().toISOString();
  const workspace = resolveWorkspaceDir(options.workspace);

  const result = await catchUpCodexIngestion({
    workspaceDir: workspace,
    env: { CODEX_HOME: process.env.CODEX_HOME },
    ...(typeof options.maxRollouts === 'number' ? { maxRollouts: options.maxRollouts } : {}),
  });

  const report = buildReport(generatedAt, workspace, result);
  if (options.json) {
    console.log(JSON.stringify(report));
    if (report.status === 'degraded') process.exitCode = 1;
    return;
  }

  const lines = [
    `Codex ingestion catch-up (${workspace})`,
    `  status:             ${report.status}`,
    `  rollouts processed: ${report.rolloutsProcessed}`,
    `  initial ingests:    ${report.initialIngests}`,
    `  remaining lag:      ${report.remainingLagRollouts.length}`,
    `  unexamined (bound): ${report.unexaminedRollouts.length}${report.moreLiveRoots ? ' + additional roots beyond page' : ''}`,
  ];
  for (const degradation of report.degradations) {
    lines.push(`  degradation: ${degradation}`);
  }
  for (const conflict of report.conflicts ?? []) {
    lines.push(`  conflict: ${conflict.rolloutIdentity} keeps record ${conflict.recordId ?? '?'} (transcript record ${conflict.ordinal ?? '?'} at byte ${conflict.recordByteStart ?? '?'})`);
  }
  if (report.archivedRollouts !== undefined) {
    lines.push(`  archived by Codex: ${report.archivedRollouts.length} (closed by the host; nothing more to read)`);
  }
  if (report.reason !== undefined) lines.push(`  reason: ${report.reason}`);
  if (report.nextAction !== undefined) lines.push(`  next action: ${report.nextAction}`);
  console.log(lines.join('\n'));
  if (report.status === 'degraded') process.exitCode = 1;
}
