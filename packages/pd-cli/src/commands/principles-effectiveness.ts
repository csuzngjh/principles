/**
 * pd principles effectiveness — per-principle effectiveness evidence
 * (PRI-1295, SPEC-PD-PIPELINE-SPINE-001 §6 Phase 5).
 *
 * Usage:
 *   pd principles effectiveness --principle-id <id> [-w <path>] [--json]
 *
 * A thin shell over the core read model (`readPrincipleEffectiveness`):
 * every evidence rule, verdict and honesty note lives there. This module
 * only validates arguments, resolves the workspace and prints the report.
 *
 * CLI gate compliance:
 *   - cli-1-strict-json: --json stdout is exactly one parseable JSON object
 *     (the report); every failure goes to stderr.
 *   - cli-2-exit-stops: failure paths set process.exitCode = 1 then return.
 *   - cli-4-dry-run-confirm-mutex: N/A (read-only command, no mutation flags).
 *   - cli-5-failure-no-mutation: the handler writes no PD state at all — the
 *     core read model opens nothing but staged snapshots and readonly
 *     connections. As for every `pd` command, the CLI entry point appends its
 *     standard one-line `cli_invocation` record to the existing telemetry sink
 *     (services/cli-invocation-log.ts); that is usage telemetry, not state.
 *   - cli-6-output-next-action: every failure and every degraded report
 *     carries a reason and a next action.
 *   - cli-7-test-wiring: registered on the real `principles` command group
 *     through registerPrinciplesEffectivenessCommand, exercised by the
 *     parser-level wiring test.
 *
 * Only option names that already exist on sibling commands are used
 * (`--principle-id` as on `pd pain recall`, `-w/--workspace`, `--json`).
 */
import * as path from 'path';
import type { Command } from 'commander';
import { readPrincipleEffectiveness, type PrincipleEffectivenessReport } from '@principles/core/runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { emitResult } from '../services/cli-output.js';

export interface PrinciplesEffectivenessOptions {
  principleId?: string;
  workspace?: string;
  json?: boolean;
  followUp?: boolean;
}

function fail(input: { reason: string; message: string; nextAction: string; json: boolean }): void {
  if (input.json) {
    process.stderr.write(JSON.stringify({ ok: false, reason: input.reason, message: input.message, nextAction: input.nextAction }, null, 2) + '\n');
  } else {
    process.stderr.write(`Error: ${input.message}\nNext: ${input.nextAction}\n`);
  }
  process.exitCode = 1;
}

export function formatEffectivenessText(r: PrincipleEffectivenessReport): string {
  const lines: string[] = [];
  lines.push(`Principle:   ${r.principleId}`);
  lines.push(`Status:      ${r.status}${r.reason ? ` (${r.reason})` : ''} [read-only]`);
  lines.push(`Verdict:     ${r.verdict}`);
  lines.push(`Activations: ${String(r.activations.count)}${r.activations.firstActivatedAt
    ? ` (first ${r.activations.firstActivatedAt}, active=${String(r.activations.anyCurrentlyActive)})`
    : ''}`);
  lines.push(`Delivery:    sessions=${String(r.delivery.sessionsWithPresence)} (subagent=${String(r.delivery.subagentSessionsWithPresence)}, without-session=${String(r.delivery.presenceRowsWithoutSession)})`);
  lines.push(`             delivery records (one per session x run x activation)=${String(r.delivery.evidence.records)} complete=${String(r.delivery.evidence.complete)} maxConfirmation=${r.delivery.evidence.maxConfirmation ?? '-'}`);
  const behavior = r.behaviorEvidence;
  lines.push(`Behavior:    runtime-verified observed=${String(behavior.runtimeVerifiedObserved)} (receipt blocked=${String(behavior.receiptLedger.ruleBlocked)}, corrected=${String(behavior.receiptLedger.autoCorrectApplied)}; ledger runtime_verified=${String(behavior.interventionLedger.runtimeVerified)})`);
  lines.push(`             agent-claimed observed=${String(behavior.agentClaimedObserved)} (receipt=${String(behavior.receiptLedger.selfReported)}, ledger=${String(behavior.interventionLedger.agentClaimed)}) - never independent evidence`);
  const recurrence = r.sameAnchorPainRecurrence;
  lines.push(`Recurrence:  count=${String(recurrence.count)}${recurrence.windowFrom
    ? ` (window from ${recurrence.windowFrom})`
    : ' (not evaluated: no activation)'}, excluded-before-activation=${String(recurrence.excludedBeforeActivation)}`);
  for (const item of recurrence.items) {
    lines.push(`  ${item.occurredAt}  pain=${item.painId}  anchor=${item.anchorRef}  time=${item.timeSource}${item.hostKind ? `  host=${item.hostKind}` : ''}`);
  }
  lines.push(`             scan: tasks=${String(recurrence.scan.tasksScanned)} truncated=${String(recurrence.scan.truncated)} anchor_not_recorded=${String(recurrence.scan.anchorNotRecorded)} malformed=${String(recurrence.scan.anchorMalformed)} other=${String(recurrence.scan.otherAnchor)} unparseable=${String(recurrence.scan.unparseableDiagnosticJson)} incomplete_candidates=${String(recurrence.scan.incompleteCandidates)} (not counted)`);
  lines.push(`Missing:     ${r.missingEvidence.length > 0 ? r.missingEvidence.join(', ') : '(none)'}`);
  for (const warning of r.warnings) lines.push(`  warning: ${warning}`);
  lines.push('Semantics:');
  for (const note of r.semantics) lines.push(`  - ${note}`);
  if (r.nextAction) {
    lines.push('');
    lines.push(`Next action: ${r.nextAction}`);
  }
  return lines.join('\n');
}

function formatFollowUp(r: PrincipleEffectivenessReport): string {
  const lines: string[] = [];
  const follow = r.followUp;
  lines.push(`Follow-up:   ${follow.coverage} (${follow.reason ?? follow.sourceKind})`);
  if (follow.nextAction) lines.push(`             Next action: ${follow.nextAction}`);
  else {
    for (const name of ['firstProactive', 'firstRecurrence', 'missed', 'terminalCompliant', 'ownerReintervention', 'ruleCorrections'] as const) {
      const m = follow[name];
      lines.push(`             ${name}=${m.yes}/${m.n ?? '-'} unknown=${m.unknown}`);
    }
  }
  return lines.join('\n');
}

export async function handlePrinciplesEffectiveness(opts: PrinciplesEffectivenessOptions): Promise<void> {
  const json = opts.json === true;

  // Validate the argument first so an argument error never touches the filesystem.
  const principleId = typeof opts.principleId === 'string' ? opts.principleId.trim() : '';
  if (principleId.length === 0) {
    fail({
      reason: 'principle_id_required',
      message: '--principle-id <id> is required and must be a non-empty canonical ledger principle id',
      nextAction: "Pass the principle's canonical ledger id (a UUID), e.g. pd principles effectiveness --principle-id <uuid> --json.",
      json,
    });
    return; // cli-2-exit-stops
  }

  let workspaceDir: string;
  try {
    workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  } catch (err: unknown) {
    // resolveWorkspaceDir throws when no workspace can be determined; surface
    // it through the standard envelope instead of letting a raw exception
    // escape --json mode. The cause text is bounded (rc-8), same as the
    // sibling setup commands.
    fail({
      reason: 'workspace_unresolved',
      message: `workspace resolution failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)}`,
      nextAction: 'Pass -w <path>, set PD_WORKSPACE_DIR, or add workspace.default to .pd/config.yaml.',
      json,
    });
    return; // cli-2-exit-stops
  }

  let report: PrincipleEffectivenessReport;
  try {
    report = await readPrincipleEffectiveness(workspaceDir, principleId);
  } catch (err: unknown) {
    fail({
      reason: 'read_failed',
      message: `principle effectiveness read failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)}`,
      nextAction: 'Check the workspace state (pd health --json) and retry; this command never mutates PD state.',
      json,
    });
    return; // cli-2-exit-stops
  }

  const { followUp, ...summary } = report;
  if (opts.followUp && (report.status === 'ok' || report.status === 'degraded')) {
    emitResult({ principleId, ...followUp }, { json, formatText: () => formatFollowUp(report) });
  } else {
    emitResult(summary, { json, formatText: () => formatEffectivenessText(report) });
  }

  // ok / degraded answered the query (0); not-found and source failures exit 1.
  if (report.status !== 'ok' && report.status !== 'degraded') {
    process.exitCode = 1;
  }
}

/**
 * Register the `effectiveness` subcommand on the `principles` command group.
 * Takes the group Command so the group stays owned by registerPrinciplesCommand
 * (one `principles` command per program). Used by both the production CLI and
 * the parser-level wiring test (cli-7-test-wiring).
 */
export function registerPrinciplesEffectivenessCommand(principlesCmd: Command): Command {
  return principlesCmd
    .command('effectiveness')
    .description('Per-principle effectiveness evidence: delivery, behavior evidence and same-anchor Pain recurrence (read-only)')
    .option('--principle-id <id>', 'Canonical ledger principle id (a UUID)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--follow-up', 'Read the independent task follow-up instead of the principle summary')
    .option('--json', 'Output raw JSON (cli-1-strict-json: stdout is exactly one JSON object)')
    .action(async (opts) => {
      await handlePrinciplesEffectiveness({
        principleId: opts.principleId,
        workspace: opts.workspace,
        json: opts.json === true,
        followUp: opts.followUp === true,
      });
    });
}
